/**
 * `github.exclude` at the daemon: each place that would have asked `gh`
 * about an excluded repo, and the one that still must (the prune scan).
 *
 * The per-session lookups are driven through the server's own seams, with
 * git's answers and the PR lookup stubbed so nothing shells out. The routes
 * run against a real repository in a temp dir, because resolving `repo=` to
 * a main checkout is git's own answer.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DaemonServer } from "./server";
import { SessionManager } from "./sessions";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";
import { PRResolver } from "./pr-resolver";
import { BUILTIN_AGENTS } from "../lib/agents";
import { PREFS_FILE } from "../lib/config";
import {
  compileGithubExclude,
  type GithubExclude,
} from "../lib/github-exclude";
import * as preferences from "../lib/preferences";
import type { Preferences } from "../lib/preferences";
import type { SSEEvent } from "../types";
import type { BranchPR, EnrichedSession } from "../types/session";

type Internals = {
  handleRequest(req: Request): Promise<Response>;
  broadcastEvent(event: SSEEvent): void;
  readGitInfo(cwd: string): Promise<unknown>;
  getGitInfo(cwd: string): Promise<unknown>;
  sweepBranchPRs(): void;
  loadGithubExclude(preferences: Preferences): void;
  onBranchPRsChanged(cwd: string, branch: string): void;
  githubExclude: GithubExclude;
  prResolver: PRResolver;
  headerPR: boolean;
  prListCache: { entries: Map<string, unknown> };
  issueListCache: { entries: Map<string, unknown> };
};

/** No symlinks: the fake roots below are their own realpath. */
const exclude = (...entries: string[]) =>
  compileGithubExclude(entries, { home: "/home/me", realpath: (p) => p });

/** Where each fake cwd lives. `GITLAB_WORKTREE` is a linked worktree OUTSIDE
 *  its main checkout, so only the main root can say it is excluded. */
const GITHUB = "/repos/api";
const GITLAB = "/repos/gitlab-api";
const GITLAB_WORKTREE = "/worktrees/gitlab-api-feature";
const ROOTS: Record<string, string> = {
  [GITHUB]: GITHUB,
  [GITLAB]: GITLAB,
  [GITLAB_WORKTREE]: GITLAB,
};
const PR: BranchPR = {
  id: "7",
  href: "https://github.com/o/r/pull/7",
  reviewDecision: null,
  ciStatus: "passing",
};

function startDaemon() {
  const manager = new SessionManager();
  const server = new DaemonServer(
    manager,
    () => new Map(),
    (agentType: string) => BUILTIN_AGENTS.find((a) => a.name === agentType),
    new AttentionTracker(5_000),
    new InvocationManager(
      manager,
      new InvocationRegistry(
        stubInvoker("claude-interactive"),
        stubInvoker("subprocess"),
      ),
    ),
    () => null,
  );
  const internals = server as unknown as Internals;
  internals.readGitInfo = async (cwd) => ({
    branch: "feature",
    isWorktree: ROOTS[cwd] !== cwd,
    mainRepoRoot: ROOTS[cwd] ?? null,
    worktreeRoot: cwd,
  });
  /** Every cwd `gh pr list --head` would have run in. */
  const lookups: string[] = [];
  const resolver = () =>
    new PRResolver({
      lookup: async (cwd) => {
        lookups.push(cwd);
        return [PR];
      },
      onChange: (cwd, branch) => internals.onBranchPRsChanged(cwd, branch),
      ghMissing: () => false,
    });
  internals.prResolver = resolver();
  internals.headerPR = true;
  const sent: SSEEvent[] = [];
  const broadcast = internals.broadcastEvent.bind(internals);
  internals.broadcastEvent = (event) => {
    sent.push(event);
    broadcast(event);
  };
  /** The last row sent for a session. */
  const row = (id: string): EnrichedSession | undefined =>
    sent
      .flatMap((e) =>
        e.type === "session_created" || e.type === "session_updated"
          ? [e.session]
          : [],
      )
      .filter((session) => session.id === id)
      .at(-1);
  return { manager, internals, lookups, sent, row, resolver };
}

/** A visible row in `cwd`: a native session with a transcript. */
function addRow(manager: SessionManager, id: string, cwd: string): void {
  manager.createSession(
    id,
    `/tmp/ccmux-github-exclude/${id}.jsonl`,
    "claude",
    cwd,
  );
}

/** Let git answers, the scheduled refreshes and the lookups land. */
const settle = () => new Promise((r) => setTimeout(r, 15));

/** Three rows, one per cwd, with git answered for each. */
async function threeRows(daemon: ReturnType<typeof startDaemon>) {
  addRow(daemon.manager, "github", GITHUB);
  addRow(daemon.manager, "gitlab", GITLAB);
  addRow(daemon.manager, "gitlab-worktree", GITLAB_WORKTREE);
  await settle();
}

describe("per-session PR lookups for a repo in github.exclude", () => {
  it("are never started, for its main checkout or a worktree elsewhere", async () => {
    const daemon = startDaemon();
    daemon.internals.githubExclude = exclude("/repos/gitlab-*");
    await threeRows(daemon);
    // An organic event on every row, which is what re-reads its PRs.
    for (const id of ["github", "gitlab", "gitlab-worktree"]) {
      daemon.manager.updateSession(id, { status: "working" });
    }
    await settle();
    expect(daemon.lookups).toEqual([GITHUB]);
    expect(daemon.row("github")?.branchPRs).toEqual([PR]);
    // The rows are still sent, without a badge.
    expect(daemon.row("gitlab")?.branchPRs ?? []).toEqual([]);
    expect(daemon.row("gitlab-worktree")?.branchPRs ?? []).toEqual([]);
    expect(daemon.row("gitlab")?.mainRepoRoot).toBe(GITLAB);
  });

  it("are skipped by the sweep", async () => {
    const daemon = startDaemon();
    daemon.internals.githubExclude = exclude("/repos/gitlab-*");
    await threeRows(daemon);
    daemon.lookups.length = 0;
    // Every cached answer expires, as it has by the time a sweep runs.
    daemon.internals.prResolver = daemon.resolver();
    daemon.internals.sweepBranchPRs();
    await settle();
    expect(daemon.lookups).toEqual([GITHUB]);
  });

  it("are not started when the edit lands before a scheduled one runs", async () => {
    const daemon = startDaemon();
    await threeRows(daemon);
    daemon.lookups.length = 0;
    daemon.internals.prResolver = daemon.resolver();
    for (const id of ["github", "gitlab"])
      daemon.manager.updateSession(id, { status: "working" });
    // Same tick: both lookups are scheduled and neither has started.
    expect(daemon.lookups).toEqual([]);
    daemon.internals.githubExclude = exclude("/repos/gitlab-*");
    await settle();
    expect(daemon.lookups).toEqual([GITHUB]);
  });

  it("are all started with nothing excluded", async () => {
    const daemon = startDaemon();
    await threeRows(daemon);
    expect([...daemon.lookups].sort()).toEqual(
      [GITHUB, GITLAB, GITLAB_WORKTREE].sort(),
    );
    expect(daemon.row("gitlab")?.branchPRs).toEqual([PR]);
  });

  it("wait for git when the repo is not known yet", async () => {
    const daemon = startDaemon();
    daemon.internals.githubExclude = exclude("/repos/gitlab-*");
    // git never answers: which repo this cwd is in stays unknown.
    daemon.internals.readGitInfo = () => new Promise(() => {});
    addRow(daemon.manager, "github", GITHUB);
    // The transcript names a branch, which is all a lookup needs.
    daemon.manager.updateSession("github", { gitBranch: "from-the-log" });
    await settle();
    daemon.internals.sweepBranchPRs();
    await settle();
    expect(daemon.lookups).toEqual([]);

    // With nothing excluded the sweep does not wait, as before the setting.
    const plain = startDaemon();
    plain.internals.readGitInfo = () => new Promise(() => {});
    addRow(plain.manager, "github", GITHUB);
    plain.manager.updateSession("github", { gitBranch: "from-the-log" });
    await settle();
    plain.internals.sweepBranchPRs();
    await settle();
    expect(plain.lookups).toEqual([GITHUB]);
  });

  it("are not started by a read of the session list either", async () => {
    const daemon = startDaemon();
    daemon.internals.githubExclude = exclude("/repos/gitlab-*");
    await threeRows(daemon);
    daemon.lookups.length = 0;
    daemon.internals.prResolver = daemon.resolver();
    const response = await daemon.internals.handleRequest(
      new Request("http://localhost/sessions"),
    );
    const { sessions } = (await response.json()) as {
      sessions: EnrichedSession[];
    };
    await settle();
    expect(sessions.map((session) => session.id).sort()).toEqual([
      "github",
      "gitlab",
      "gitlab-worktree",
    ]);
    expect(daemon.lookups).toEqual([GITHUB]);
  });

  it("leave the badge off a row whose PR the prune scan looked up", async () => {
    const daemon = startDaemon();
    daemon.internals.githubExclude = exclude("/repos/gitlab-*");
    await threeRows(daemon);
    // The prune scan asks through the resolver directly, and is answered:
    // its safety checks need the PR state, excluded or not.
    daemon.internals.prResolver.get(GITLAB, "feature");
    await settle();
    expect(daemon.lookups).toContain(GITLAB);
    expect(daemon.internals.prResolver.peek(GITLAB, "feature")).toEqual([PR]);
    // The answer it cached is not drawn on the session.
    daemon.manager.updateSession("gitlab", { status: "working" });
    expect(daemon.row("gitlab")?.branchPRs ?? []).toEqual([]);
  });
});

describe("an edit to github.exclude", () => {
  it("re-sends every row, without its badge once excluded and with it once not", async () => {
    const daemon = startDaemon();
    await threeRows(daemon);
    expect(daemon.row("gitlab")?.branchPRs).toEqual([PR]);

    daemon.sent.length = 0;
    daemon.internals.loadGithubExclude({
      github: { exclude: ["/repos/gitlab-*"] },
    });
    expect(daemon.row("gitlab")?.branchPRs ?? []).toEqual([]);
    expect(daemon.row("gitlab-worktree")?.branchPRs ?? []).toEqual([]);
    expect(daemon.row("github")?.branchPRs).toEqual([PR]);

    // The same value again is not an edit.
    daemon.sent.length = 0;
    daemon.internals.loadGithubExclude({
      github: { exclude: ["/repos/gitlab-*"] },
    });
    expect(daemon.sent).toEqual([]);

    daemon.internals.loadGithubExclude({});
    expect(daemon.row("gitlab")?.branchPRs).toEqual([PR]);
  });

  it("reports an unusable value once, and excludes nothing for it", async () => {
    const daemon = startDaemon();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const broken = {
        github: { exclude: "/repos/gitlab-api" },
      } as unknown as Preferences;
      daemon.internals.loadGithubExclude(broken);
      daemon.internals.loadGithubExclude(broken);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringMatching(/^ccmux: github\.exclude: expected a JSON array/),
      ]);
      expect(daemon.internals.githubExclude.matches(GITLAB)).toBe(false);

      warn.mockClear();
      daemon.internals.loadGithubExclude({
        github: { exclude: ["gitlab-api", "/repos/gitlab-api"] },
      });
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        'ccmux: github.exclude: ignoring entry "gitlab-api": must be absolute or start with ~/ or **/',
      ]);
      // The entry beside the bad one still applies.
      expect(daemon.internals.githubExclude.matches(GITLAB)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the last valid list while ccmux.json can't be parsed", async () => {
    // The test preload's temp home, never the developer's own file.
    expect(PREFS_FILE).toStartWith(process.env.CCMUX_TEST_HOME!);
    const daemon = startDaemon();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    /** Which repos a session read asks about with `content` on disk. */
    const askedWith = async (content: string) => {
      writeFileSync(PREFS_FILE, content);
      daemon.lookups.length = 0;
      daemon.internals.prResolver = daemon.resolver();
      const response = await daemon.internals.handleRequest(
        new Request("http://localhost/sessions"),
      );
      expect(response.status).toBe(200);
      await settle();
      return [...new Set(daemon.lookups)].sort();
    };
    const valid = '{ "github": { "exclude": ["/repos/gitlab-*"] } }';
    const broken = '{ "github": { "exclude": ["/repos/gitlab-*"] },, }';
    try {
      await threeRows(daemon);
      expect(await askedWith(valid)).toEqual([GITHUB]);
      expect(await askedWith(broken)).toEqual([GITHUB]);
      expect(await askedWith(broken)).toEqual([GITHUB]);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringMatching(
          /^ccmux: github\.exclude: cannot read .*ccmux\.json: .*JSON.*; keeping the last valid list$/,
        ),
      ]);

      // Broken again after a fix is a new problem to report.
      await askedWith(valid);
      await askedWith(broken);
      expect(warn).toHaveBeenCalledTimes(2);

      // A file that parses without the list does clear it.
      expect(await askedWith("{}")).toEqual(
        [GITHUB, GITLAB, GITLAB_WORKTREE].sort(),
      );
    } finally {
      warn.mockRestore();
      rmSync(PREFS_FILE, { force: true });
    }
  });

  it("reaches a session read the daemon has not loaded it for yet", async () => {
    for (const path of ["/sessions", "/sessions/gitlab", "/events"]) {
      const daemon = startDaemon();
      await threeRows(daemon);
      daemon.lookups.length = 0;
      daemon.internals.prResolver = daemon.resolver();
      const read = spyOn(preferences, "readPreferencesFile").mockResolvedValue({
        github: { exclude: ["/repos/gitlab-*"] },
      });
      try {
        const response = await daemon.internals.handleRequest(
          new Request(`http://localhost${path}`),
        );
        await settle();
        await response.body?.cancel();
        expect(daemon.lookups).not.toContain(GITLAB);
        expect(daemon.lookups).not.toContain(GITLAB_WORKTREE);
      } finally {
        read.mockRestore();
      }
    }
  });
});

describe("the list routes for a repo in github.exclude", () => {
  let dir: string;
  let repo: string;

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "ccmux-github-exclude-")));
    repo = join(dir, "gitlab-api");
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", "-C", repo, ...args]);
      if (result.exitCode !== 0)
        throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    };
    git("init", "-q", "-b", "main");
    // A host `gh` cannot answer for: without the setting this is the error
    // PRs & issues shows, and it costs a `gh` call to find out.
    git("remote", "add", "origin", "git@gitlab.example.test:o/r.git");
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("answer that it is excluded, without asking gh", async () => {
    const { internals } = startDaemon();
    internals.githubExclude = compileGithubExclude([join(dir, "gitlab-*")], {
      home: "/home/me",
    });
    const repoParam = `repo=${encodeURIComponent(repo)}`;
    for (const path of ["/prs", "/issues"]) {
      const response = await internals.handleRequest(
        new Request(`http://localhost${path}?refresh=1&${repoParam}`),
      );
      expect(await response.json()).toEqual({
        repos: [],
        errors: [
          {
            repoRoot: repo,
            repoName: "gitlab-api",
            error: "Excluded by github.exclude",
            excluded: true,
          },
        ],
      });
    }
    // The cache registers an entry before it calls `gh`, so none here means
    // none was started.
    expect(internals.prListCache.entries.size).toBe(0);
    expect(internals.issueListCache.entries.size).toBe(0);

    const facts = async () => {
      const response = await internals.handleRequest(
        new Request(
          `http://localhost/repo-facts?sources=1&counts=1&${repoParam}`,
        ),
      );
      const body = (await response.json()) as {
        repos: Record<string, unknown>[];
      };
      return body.repos[0];
    };
    const deadline = Date.now() + 4_000;
    while (!(await facts())?.excluded && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    const settled = await facts();
    expect(settled?.excluded).toMatchObject({ value: true, stale: false });
    expect(settled).not.toHaveProperty("counts");
    expect(settled).not.toHaveProperty("noRemote");
    expect(settled).not.toHaveProperty("branchPRs");
    expect(internals.prListCache.entries.size).toBe(0);
  });

  it("apply an edit the daemon has not loaded yet", async () => {
    const { internals } = startDaemon();
    const read = spyOn(preferences, "readPreferencesFile").mockResolvedValue({
      github: { exclude: [join(dir, "gitlab-*")] },
    });
    try {
      for (const path of ["/prs", "/issues"]) {
        const response = await internals.handleRequest(
          new Request(
            `http://localhost${path}?repo=${encodeURIComponent(repo)}`,
          ),
        );
        const body = (await response.json()) as { errors: unknown[] };
        expect(body.errors).toEqual([
          expect.objectContaining({ repoRoot: repo, excluded: true }),
        ]);
      }
      expect(internals.prListCache.entries.size).toBe(0);
      expect(internals.issueListCache.entries.size).toBe(0);
    } finally {
      read.mockRestore();
    }
  });
});
