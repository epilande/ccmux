/**
 * Where a session IS, for the two decisions that act on it: which worktrees
 * prune may offer, and which commit a fork into a new worktree starts from.
 *
 * A file of its own because every case here drives REAL git against fixture
 * repos (some through a `git` on PATH that hangs on purpose), and
 * `server.test.ts` is already contended.
 *
 * The invariants under test:
 *
 * - Prune offers a worktree only when there is physical path evidence that no
 *   live session is inside it. git's answer for a session's cwd is not that
 *   evidence: it is null for a deleted directory, and missing for a git that
 *   never answers.
 * - A session whose location cannot be established holds every worktree, in
 *   every repo, an explicitly scoped one included.
 * - A git that does not answer fails closed for the repo it hangs in, and
 *   never stalls the scan of any other.
 * - A fork with no explicit base starts from the source's own HEAD, or is
 *   refused. It never quietly starts from the destination's default branch
 *   because the source could not be read.
 */

import {
  describe,
  it,
  expect,
  mock,
  afterEach,
  beforeEach,
  spyOn,
} from "bun:test";
import { join as joinPath } from "path";
import { tmpdir as osTmpdir } from "os";

// Same redirect as server.test.ts: nothing here should reach the developer's
// real ~/.config/ccmux.
const placementTestHome = joinPath(
  osTmpdir(),
  `ccmux-placement-test-${process.pid}-${Date.now()}`,
);
process.env.CCMUX_HOME = placementTestHome;
const actualCcmuxConfig = await import("../lib/config");
mock.module("../lib/config", () => ({
  ...actualCcmuxConfig,
  STATE_FILE: joinPath(placementTestHome, "state.json"),
}));

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import * as fs from "fs";
import * as fsp from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { DaemonServer } from "./server";
import { withRepoLock } from "./worktree-create";
import { SessionManager } from "./sessions";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";
import { BUILTIN_AGENTS, type AgentDef } from "../lib/agents";
import type { TmuxPane } from "../types/session";

type Internals = {
  handleRequest(req: Request): Promise<Response>;
  getGitInfo(cwd: string): Promise<{ mainRepoRoot: string | null }>;
  /** Cleared to stand in for the fetch freshness window passing. */
  worktreeFetchedAt: Map<string, number>;
  /** Shortened here so a hang is observed in milliseconds, not seconds. */
  pruneDeadlines: {
    locate: number;
    repoLookup: number;
    git: number;
    fetch: number;
    repo: number;
  };
};

const pathForkAgent: AgentDef = {
  ...BUILTIN_AGENTS.find((a) => a.name === "claude")!,
  name: "pathy",
  executable: "pathy",
  promptCommand: "{bin} '{prompt}'",
  forkCommand: "{bin} --resume '{path}' --fork-session",
};

/** Claude's id form: resumes by session id, which only resolves inside the
 *  source's repository, so its destination is checked first. */
const idForkAgent: AgentDef = {
  ...pathForkAgent,
  name: "forky",
  executable: "forky",
  forkCommand: "{bin} --resume {id} --fork-session",
};

function createServer() {
  const manager = new SessionManager();
  const paneCache = new Map<string, TmuxPane>();
  const server = new DaemonServer(
    manager,
    () => paneCache,
    (name: string) =>
      name === pathForkAgent.name
        ? pathForkAgent
        : name === idForkAgent.name
          ? idForkAgent
          : BUILTIN_AGENTS.find((a) => a.name === name),
    new AttentionTracker(5_000),
    new InvocationManager(
      manager,
      new InvocationRegistry(
        stubInvoker("claude-interactive"),
        stubInvoker("subprocess"),
      ),
    ),
    () => null,
    {
      sendLiteralToPane: mock(async () => true),
      sendPromptToPane: mock(async () => true),
    },
    null,
    null,
  );
  return { manager, internals: server as unknown as Internals };
}

/** Hermetic in both directions; see the same constant in server.test.ts. */
const GIT_FIXTURE_ENV: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "ccmux test",
  GIT_AUTHOR_EMAIL: "test@ccmux.invalid",
  GIT_COMMITTER_NAME: "ccmux test",
  GIT_COMMITTER_EMAIL: "test@ccmux.invalid",
};

function fixtureGit(cwd: string, ...args: string[]): void {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: GIT_FIXTURE_ENV,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `fixture setup failed: git ${args.join(" ")}: ${proc.stderr.toString().trim()}`,
    );
  }
}

function gitOut(cwd: string, args: string[]): string {
  return Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: GIT_FIXTURE_ENV,
    stdout: "pipe",
    stderr: "pipe",
  })
    .stdout.toString()
    .trim();
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-placement-"));
});

/**
 * Undo for everything a test patched (`Bun.spawn`, `fs` spies) and the hung
 * processes it started, drained after every test whatever it threw, so a
 * patch can never leak into the next test. Each undo runs once: a test's own
 * `finally` may run it first.
 */
const cleanups: Array<() => void> = [];

function onCleanup(undo: () => void): () => void {
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    undo();
  };
  cleanups.push(once);
  return once;
}

/**
 * Patch `Bun.spawn` so `rewrite` can replace a call's argv (a hang, a delay,
 * a gate) or return null to leave it alone. Every process started from a
 * rewritten argv is killed by the returned undo, which also puts `Bun.spawn`
 * back; the undo is registered with `onCleanup` as well.
 */
function patchSpawn(
  rewrite: (spawned: string[]) => string[] | null,
): () => void {
  const original = Bun.spawn;
  const started: Array<{ kill: (signal?: NodeJS.Signals) => void }> = [];
  Bun.spawn = ((spawned: string[], opts?: unknown) => {
    const replaced = rewrite(spawned);
    const proc = (original as (a: string[], b?: unknown) => unknown)(
      replaced ?? spawned,
      opts,
    );
    if (replaced) {
      started.push(proc as { kill: (signal?: NodeJS.Signals) => void });
    }
    return proc;
  }) as unknown as typeof Bun.spawn;
  return onCleanup(() => {
    Bun.spawn = original;
    for (const proc of started) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  rmSync(root, { recursive: true, force: true });
});

/**
 * A repo under `root/<name>` with one linked worktree whose branch is merged
 * into main: removable on local evidence alone, so the only thing that can
 * keep it off the candidate list is a session holding it.
 */
function prunableRepo(name: string): { repo: string; worktree: string } {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  fixtureGit(root, "init", "-q", "--initial-branch=main", repo);
  writeFileSync(join(repo, "README.md"), "hi\n");
  fixtureGit(repo, "add", "README.md");
  fixtureGit(repo, "commit", "-q", "-m", "init");
  const worktree = join(root, `${name}-wt`);
  fixtureGit(repo, "worktree", "add", "-q", "-b", "feat/done", worktree);
  writeFileSync(join(worktree, "a.txt"), "a\n");
  fixtureGit(worktree, "add", "-A");
  fixtureGit(worktree, "commit", "-q", "-m", "work");
  fixtureGit(repo, "merge", "-q", "--no-ff", "-m", "merge", "feat/done");
  return { repo, worktree };
}

/** A paneless agent working in `cwd`: nothing but the scan can hold for it,
 *  since the run's last-moment pane check has no pane to look at. */
function workingBackgroundAgent(
  manager: SessionManager,
  cwd: string,
  daemonShort = "held",
): void {
  manager.createBackgroundSession({
    daemonShort,
    pid: null,
    cwd,
    logPath: null,
    version: null,
    status: "working",
    attentionType: null,
    pendingTool: null,
    lastPrompt: null,
    lastActivityAt: null,
  });
}

interface Scan {
  candidates: Array<{ path: string }>;
  skipped: Array<{ path: string; reason: string }>;
}

async function scan(internals: Internals, query = ""): Promise<Scan> {
  const res = await internals.handleRequest(
    new Request(`http://127.0.0.1:2269/worktrees/prune-candidates${query}`),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Scan;
}

function scoped(repo: string): string {
  return `?repo=${encodeURIComponent(repo)}`;
}

async function dryRun(
  internals: Internals,
  body: Record<string, unknown>,
): Promise<Response> {
  return internals.handleRequest(
    new Request("http://127.0.0.1:2269/worktrees/prune", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, dryRun: true }),
    }),
  );
}

const PENDING = Symbol("pending");

/** `promise`, or PENDING if it has not settled within `ms`. */
async function within<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | typeof PENDING> {
  return Promise.race([
    promise,
    Bun.sleep(ms).then((): typeof PENDING => PENDING),
  ]);
}

/** Whether `ready()` turned true within `ms`, checked every 10ms: waits
 *  for a condition, never stands in for one. */
async function until(ready: () => boolean, ms: number): Promise<boolean> {
  const by = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > by) return false;
    await Bun.sleep(10);
  }
  return true;
}

function candidatePaths(result: Scan): string[] {
  return result.candidates.map((c) => c.path);
}

describe("prune occupancy: where an agent is", () => {
  it("holds a worktree whose agent's directory was deleted under a symlink to it", async () => {
    const { repo, worktree } = prunableRepo("repo");
    const alias = join(root, "alias");
    symlinkSync(worktree, alias);
    const { manager, internals } = createServer();
    // `build` never existed: git exits nonzero for this cwd, and the alias
    // spelling never string-matches the canonical worktree path.
    workingBackgroundAgent(manager, join(alias, "build"));

    const result = await scan(internals, scoped(repo));

    expect(candidatePaths(result)).not.toContain(realpathSync(worktree));
    expect(result.skipped).toContainEqual(
      expect.objectContaining({
        path: realpathSync(worktree),
        reason: "an agent is working here",
      }),
    );
    const res = await dryRun(internals, { paths: [worktree], repo });
    expect(res.status).toBe(409);
    expect(existsSync(worktree)).toBe(true);
  });

  // `wt/subdir/link -> ../deleted`, reached through `alias -> wt/subdir`,
  // after `wt/deleted` is gone: the link's `..` is `wt`, so the agent is in
  // the worktree, though the alias's own parent is not.
  it("holds a worktree an agent reached through a relative link that now dangles", async () => {
    const { repo, worktree } = prunableRepo("repo");
    mkdirSync(join(worktree, "subdir"));
    mkdirSync(join(worktree, "deleted"));
    symlinkSync("../deleted", join(worktree, "subdir", "link"));
    const alias = join(root, "alias");
    symlinkSync(join(worktree, "subdir"), alias);
    rmSync(join(worktree, "deleted"), { recursive: true });
    const { manager, internals } = createServer();
    workingBackgroundAgent(manager, join(alias, "link", "deeper"));

    const result = await scan(internals, scoped(repo));

    expect(candidatePaths(result)).not.toContain(realpathSync(worktree));
  });

  it("holds a worktree whose agent's own directory inside it was deleted", async () => {
    const { repo, worktree } = prunableRepo("repo");
    const { manager, internals } = createServer();
    workingBackgroundAgent(manager, join(worktree, "gone", "deeper"));

    const result = await scan(internals, scoped(repo));

    expect(candidatePaths(result)).not.toContain(realpathSync(worktree));
    expect(result.skipped).toContainEqual(
      expect.objectContaining({
        path: realpathSync(worktree),
        reason: "an agent is working here",
      }),
    );
  });

  // The other side of the same rule: a deleted directory whose surviving
  // ancestor is outside every worktree places the agent there, and holds
  // nothing.
  it("still offers a worktree when the agent's deleted directory was elsewhere", async () => {
    const { repo, worktree } = prunableRepo("repo");
    const { manager, internals } = createServer();
    workingBackgroundAgent(manager, join(root, "scratch", "gone"));

    const result = await scan(internals, scoped(repo));

    expect(candidatePaths(result)).toContain(realpathSync(worktree));
  });

  // A symlink loop cannot be resolved at all, so no path says where the
  // agent is. Nothing anywhere can be proved free of it, so nothing is
  // offered, not even in a repo the request explicitly scoped to.
  it("holds every worktree, an explicitly scoped repo's too, while an agent cannot be located", async () => {
    const { repo, worktree } = prunableRepo("repo");
    const loop = join(root, "loop");
    symlinkSync(loop, loop);
    const { manager, internals } = createServer();
    workingBackgroundAgent(manager, join(loop, "inside"));

    const result = await scan(internals, scoped(repo));

    expect(result.candidates).toHaveLength(0);
    expect(result.skipped).toContainEqual(
      expect.objectContaining({
        path: realpathSync(worktree),
        reason: expect.stringContaining("cannot tell where"),
      }),
    );
    const res = await dryRun(internals, { paths: [worktree], repo });
    expect(res.status).toBe(409);
    expect(existsSync(worktree)).toBe(true);
  });
});

/**
 * Make every `git -C <dir under dir> ...` the daemon spawns hang, or only the
 * listed subcommands there, by spawning a real `sleep` in its place: a real
 * process, so the pipes stay open and a kill is a real kill, exactly as with
 * a git stuck on a dead mount. Intercepted at `Bun.spawn` because that is the
 * one place every git call passes through: a `git` put first on PATH does not
 * reach a spawn without an explicit `env`, which resolves against the PATH
 * the process started with.
 */
function hangGitUnder(dir: string, subcommands: string[] = []): () => void {
  return patchSpawn((spawned) => {
    const [bin, flag, cwd, subcommand] = spawned;
    const hangs =
      bin === "git" &&
      flag === "-C" &&
      typeof cwd === "string" &&
      (cwd === dir || cwd.startsWith(`${dir}/`)) &&
      (subcommands.length === 0 || subcommands.includes(subcommand ?? ""));
    return hangs ? ["sleep", "20"] : null;
  });
}

/** Shorten only the deadline a test exercises: the rest keep their real
 *  values, so a slow machine cannot drop a healthy repo's answer. */
function shortDeadline(
  internals: Internals,
  deadline: Partial<Internals["pruneDeadlines"]>,
): void {
  internals.pruneDeadlines = { ...internals.pruneDeadlines, ...deadline };
}

describe("prune: a git that does not answer", () => {
  it("does not stall a scoped scan of another repo while an agent's repo hangs", async () => {
    const hung = prunableRepo("hung");
    const healthy = prunableRepo("healthy");
    const { manager, internals } = createServer();
    shortDeadline(internals, { repoLookup: 300 });
    // Hung before the agent arrives: creating it starts the git lookup a
    // scan would otherwise find already answered in the cache.
    const restore = hangGitUnder(hung.repo);
    workingBackgroundAgent(manager, hung.repo);
    try {
      const result = await within(scan(internals, scoped(healthy.repo)), 4_000);

      expect(result).not.toBe(PENDING);
      expect(candidatePaths(result as Scan)).toContain(
        realpathSync(healthy.worktree),
      );
      const res = await within(
        dryRun(internals, {
          paths: [healthy.worktree],
          repo: healthy.repo,
        }),
        4_000,
      );
      expect(res).not.toBe(PENDING);
      expect((res as Response).status).toBe(200);
    } finally {
      restore();
    }
  });

  // A scope names its repo outright, so the session lookups that bring
  // repos into an UNSCOPED scan have nothing to add, and a scoped scan must
  // not wait on them at all, however long their own deadline is.
  it("does not wait on the session repo lookups for a scoped scan", async () => {
    const hung = prunableRepo("hung");
    const healthy = prunableRepo("healthy");
    const { manager, internals } = createServer();
    // Far past this test's own guard: waiting on it at all is the failure.
    shortDeadline(internals, { repoLookup: 60_000 });
    let restore = () => {};
    try {
      restore = hangGitUnder(hung.repo);
      workingBackgroundAgent(manager, hung.repo);

      const result = await within(scan(internals, scoped(healthy.repo)), 5_000);
      expect(result).not.toBe(PENDING);
      expect(candidatePaths(result as Scan)).toContain(
        realpathSync(healthy.worktree),
      );
      const res = await within(
        dryRun(internals, { paths: [healthy.worktree], repo: healthy.repo }),
        5_000,
      );
      expect(res).not.toBe(PENDING);
      expect((res as Response).status).toBe(200);
    } finally {
      restore();
    }
  });

  // Both repos are in scope (an agent sits in each main checkout), and git
  // hangs only on the hung repo's dirty check, deep in classification. That
  // repo answers nothing, and the other answers as if it were alone.
  it("drops a repo whose classification hangs without holding up another", async () => {
    const hung = prunableRepo("hung");
    const healthy = prunableRepo("healthy");
    const { manager, internals } = createServer();
    shortDeadline(internals, { git: 1_500 });
    workingBackgroundAgent(manager, hung.repo, "in-hung");
    workingBackgroundAgent(manager, healthy.repo, "in-healthy");
    const baseline = await scan(internals);
    expect(candidatePaths(baseline)).toEqual(
      expect.arrayContaining([
        realpathSync(hung.worktree),
        realpathSync(healthy.worktree),
      ]),
    );

    const restore = hangGitUnder(hung.worktree, ["status"]);
    try {
      const result = await within(scan(internals), 8_000);

      expect(result).not.toBe(PENDING);
      const paths = candidatePaths(result as Scan);
      expect(paths).toContain(realpathSync(healthy.worktree));
      expect(paths).not.toContain(realpathSync(hung.worktree));
    } finally {
      restore();
    }
  });

  // The fetch writes refs, so it is waited on for a while and never killed.
  // Past the wait, the scan goes ahead on the refs it already has.
  it("does not wait out a hung fetch", async () => {
    const { repo, worktree } = prunableRepo("repo");
    const { manager, internals } = createServer();
    shortDeadline(internals, { fetch: 300 });
    workingBackgroundAgent(manager, repo);
    const restore = hangGitUnder(repo, ["fetch"]);
    try {
      const result = await within(scan(internals), 4_000);

      expect(result).not.toBe(PENDING);
      expect(candidatePaths(result as Scan)).toContain(realpathSync(worktree));
    } finally {
      restore();
    }
  });
});

/**
 * A mount under `dir` that has stopped answering, for every filesystem read
 * of a path there: a synchronous read blocks the thread for `blockMs` (as a
 * stalled syscall blocks the daemon's event loop, timers and all), and an
 * asynchronous one never settles. Returns the restore.
 */
function stallMountUnder(dir: string, blockMs: number): () => void {
  const under = (path: unknown): boolean =>
    typeof path === "string" && (path === dir || path.startsWith(dir));
  const block = (): void => {
    const until = Date.now() + blockMs;
    while (Date.now() < until) {
      // A syscall that does not return.
    }
  };
  const never = new Promise<never>(() => {});
  const spies: Array<{ mockRestore(): void }> = [];
  const realNative = fs.realpathSync.native;
  spies.push(
    spyOn(fs.realpathSync, "native").mockImplementation(((path: string) => {
      if (under(path)) block();
      return realNative(path);
    }) as typeof fs.realpathSync.native),
  );
  for (const name of [
    "existsSync",
    "readFileSync",
    "lstatSync",
    "statSync",
  ] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    spies.push(
      spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
        if (under(args[0])) block();
        return real(...args);
      }) as never),
    );
  }
  for (const name of [
    "realpath",
    "lstat",
    "stat",
    "readFile",
    "access",
    "readlink",
  ] as const) {
    const real = fsp[name] as (...args: unknown[]) => Promise<unknown>;
    spies.push(
      spyOn(fsp, name).mockImplementation(((...args: unknown[]) =>
        under(args[0]) ? never : real(...args)) as never),
    );
  }
  return onCleanup(() => {
    for (const spy of spies) spy.mockRestore();
  });
}

describe("prune: a mount that stops answering", () => {
  // The stalled repo is in scope through the caller's cwd, with no agent in
  // it: an agent there could not be placed, and would rightly hold
  // everything.
  it("withholds the stalled repo without blocking a healthy one, or the daemon", async () => {
    const stalled = prunableRepo("stalled");
    const healthy = prunableRepo("healthy");
    const { manager, internals } = createServer();
    shortDeadline(internals, { locate: 300, repo: 800 });
    workingBackgroundAgent(manager, healthy.repo);
    const query = `?cwd=${encodeURIComponent(stalled.repo)}`;
    expect(candidatePaths(await scan(internals, query))).toEqual(
      expect.arrayContaining([
        realpathSync(stalled.worktree),
        realpathSync(healthy.worktree),
      ]),
    );

    const restore = stallMountUnder(join(root, "stalled"), 1_500);
    try {
      const started = Date.now();
      const pending = scan(internals, query);
      // `/health` every 50ms for as long as the scan runs, timed from when
      // each one was due: a thread blocked on the filesystem shows up here
      // as a probe that ran late, whatever the scan does about it.
      let scanning = true;
      let worstHealthMs = 0;
      const probing = (async () => {
        while (scanning) {
          const due = Date.now() + 50;
          await Bun.sleep(50);
          await internals.handleRequest(
            new Request("http://127.0.0.1:2269/health"),
          );
          worstHealthMs = Math.max(worstHealthMs, Date.now() - due);
        }
      })();
      const result = await within(pending, 5_000);
      const scanMs = Date.now() - started;
      scanning = false;
      await probing;

      expect(worstHealthMs).toBeLessThan(500);
      expect(scanMs).toBeLessThan(3_000);
      expect(result).not.toBe(PENDING);
      const paths = candidatePaths(result as Scan);
      expect(paths).toContain(realpathSync(healthy.worktree));
      expect(paths).not.toContain(realpathSync(stalled.worktree));
    } finally {
      restore();
    }
  });
});

describe("prune: a fetch that does not finish", () => {
  // A fetch writes refs, so it is never killed. A later scan that finds it
  // still running waits on that one, instead of starting a second writer.
  it("never runs two fetches for one repo at once", async () => {
    const { repo } = prunableRepo("repo");
    const { manager, internals } = createServer();
    shortDeadline(internals, { fetch: 1_500 });
    workingBackgroundAgent(manager, repo);
    let fetches = 0;
    let unpatch = () => {};
    try {
      unpatch = patchSpawn((spawned) => {
        const fetching = spawned[0] === "git" && spawned[3] === "fetch";
        if (fetching) fetches++;
        return fetching ? ["sleep", "20"] : null;
      });
      await scan(internals);
      // The freshness window has passed; the first fetch has not.
      internals.worktreeFetchedAt.clear();
      await scan(internals);
      // Inside the new window: the hung fetch is not waited on again.
      const started = Date.now();
      await scan(internals);

      expect(fetches).toBe(1);
      expect(Date.now() - started).toBeLessThan(1_200);
    } finally {
      unpatch();
    }
  });
});

describe("fork base: a source that cannot be read", () => {
  /** A linked worktree with a commit main does not have, and a `{path}`-form
   *  fork source sitting in it. */
  function forkSource(sourceCwd?: string, agentType = "pathy") {
    const repo = join(root, "repo");
    mkdirSync(repo);
    fixtureGit(root, "init", "-q", "--initial-branch=main", repo);
    fixtureGit(repo, "commit", "-q", "--allow-empty", "-m", "init");
    const linked = join(repo, "trees", "feature");
    fixtureGit(repo, "worktree", "add", "-q", "-b", "feature", linked);
    fixtureGit(linked, "commit", "-q", "--allow-empty", "-m", "source only");
    const { manager, internals } = createServer();
    const source = manager.createPaneTrackedSession({
      agentType,
      paneId: "%3",
      cwd: sourceCwd ?? linked,
      pid: 4242,
      nativeSessionId: "src-sid",
    });
    const transcript = join(root, "src-sid.jsonl");
    writeFileSync(transcript, "{}\n");
    manager.setLogPath(source.id, transcript);
    return { repo, linked, internals, source };
  }

  /** tmux stubbed, real git left alone; `argv` records every tmux call. */
  function withTmuxOnly() {
    const original = Bun.spawn;
    const argv: string[][] = [];
    Bun.spawn = ((spawned: string[], opts?: unknown) => {
      if (spawned[0] !== "tmux") {
        return (original as (a: string[], b?: unknown) => unknown)(
          spawned,
          opts,
        );
      }
      argv.push(spawned);
      const out = spawned[1] === "display-message" ? "@9 $3\n" : "%99\n";
      return {
        exited: Promise.resolve(0),
        stdout: new Blob([out]).stream(),
        stderr: new Blob([""]).stream(),
      };
    }) as unknown as typeof Bun.spawn;
    return {
      argv,
      restore: onCleanup(() => {
        Bun.spawn = original;
      }),
    };
  }

  function namedFork(sourceId: string, repo: string, base?: string) {
    return new Request("http://localhost/spawn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fork: sourceId,
        cwd: repo,
        worktree: { name: "named-fork", ...(base ? { base } : {}) },
        detach: true,
      }),
    });
  }

  // `chmod 000` keeps nobody out but root, so as root these prove nothing.
  const asRoot = process.getuid?.() === 0;

  for (const cache of ["cold", "warm"] as const) {
    it.skipIf(asRoot)(
      `refuses a named fork rather than cutting it from main (${cache} git cache)`,
      async () => {
        const { repo, linked, internals, source } = forkSource();
        if (cache === "warm") {
          expect((await internals.getGitInfo(linked)).mainRepoRoot).toBe(repo);
        }
        chmodSync(linked, 0o000);
        const { argv, restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(namedFork(source.id, repo));
          const body = (await res.json()) as { error?: string };

          expect(res.status).toBe(400);
          expect(body.error).toContain(linked);
          expect(body.error).toContain("--base");
          expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
          expect(gitOut(repo, ["branch", "--list", "named-fork"])).toBe("");
          expect(argv).toHaveLength(0);
        } finally {
          restore();
          chmodSync(linked, 0o755);
        }
      },
    );
  }

  // The refusal is about the IMPLICIT base only: one the caller names needs
  // nothing read from the source.
  it.skipIf(asRoot)(
    "still forks from an unreadable source when the base is explicit",
    async () => {
      const { repo, linked, internals, source } = forkSource();
      chmodSync(linked, 0o000);
      const { restore } = withTmuxOnly();
      try {
        const res = await internals.handleRequest(
          namedFork(source.id, repo, "main"),
        );

        expect(res.status).toBe(200);
      } finally {
        restore();
        chmodSync(linked, 0o755);
      }
    },
  );

  // The source's directory is gone, and its path happens to contain the
  // phrase git uses for "outside any repository". That is git failing to
  // enter it, not git placing it outside, so the fork must not quietly
  // start from the destination's default branch.
  it("refuses a named fork whose deleted source path contains git's outside-repo phrase", async () => {
    const { repo, internals, source } = forkSource(
      join(root, "not a git repository", "gone"),
    );
    mkdirSync(join(root, "not a git repository"));
    const { argv, restore } = withTmuxOnly();
    try {
      const res = await internals.handleRequest(namedFork(source.id, repo));
      const body = (await res.json()) as { error?: string };

      expect(res.status).toBe(400);
      expect(body.error).toContain("--base");
      expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  /** Every git call the daemon makes in `dir` runs `bash -c <script>`
   *  instead: a hang (`exec sleep 20`) or a delay before the real git. */
  function gitIn(dir: string, script: string): () => void {
    return patchSpawn((spawned) => {
      const [bin, flag, cwd] = spawned;
      const hit = bin === "git" && flag === "-C" && cwd === dir;
      return hit ? ["bash", "-c", script, "git", ...spawned.slice(1)] : null;
    });
  }

  /** The daemon's request handler behind a real listener, so a timeout or
   *  a client hanging up happens on a real socket. */
  function listen(internals: Internals) {
    let last: Request | null = null;
    let handling: Promise<unknown> = Promise.resolve();
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        last = req;
        const answer = internals.handleRequest(req);
        handling = answer.catch(() => {});
        return answer;
      },
    });
    return {
      url: `http://127.0.0.1:${server.port}/spawn`,
      stop: () => server.stop(true),
      /** Settles once the handler has finished with the last request,
       *  whatever it answered, and whether or not anyone was listening. */
      handled: () => handling,
      /** Whether the server has seen the last request's caller hang up,
       *  waiting up to `ms` for it to notice. */
      sawHangUp: async (ms: number): Promise<boolean> => {
        const signal = (last as Request | null)?.signal;
        if (!signal) return false;
        if (signal.aborted) return true;
        return Promise.race([
          new Promise<boolean>((resolve) =>
            signal.addEventListener("abort", () => resolve(true), {
              once: true,
            }),
          ),
          Bun.sleep(ms).then(() => false),
        ]);
      },
    };
  }

  // Name and base are both given, so nothing needs reading from the source,
  // and a source whose git hangs must cost the fork nothing.
  it("does not read the source when the fork names both the worktree and the base", async () => {
    const { repo, linked, internals, source } = forkSource();
    const unhang = gitIn(linked, "exec sleep 20");
    const { restore } = withTmuxOnly();
    try {
      const res = await within(
        internals.handleRequest(namedFork(source.id, repo, "main")),
        4_000,
      );

      expect(res).not.toBe(PENDING);
      expect((res as Response).status).toBe(200);
    } finally {
      restore();
      unhang();
    }
  });

  // The refusal is only useful if it reaches the caller: the source reads
  // share one budget that leaves time to answer inside the picker's 15s.
  it("answers a hung source with the refusal over a real socket, in time", async () => {
    const { repo, linked, internals, source } = forkSource();
    (
      internals as unknown as { forkSourceBudgetMs: number }
    ).forkSourceBudgetMs = 600;
    const unhang = gitIn(linked, "exec sleep 20");
    const { argv, restore } = withTmuxOnly();
    const daemon = listen(internals);
    try {
      const started = Date.now();
      const res = await fetch(daemon.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fork: source.id,
          cwd: repo,
          worktree: { name: "named-fork" },
          detach: true,
        }),
        signal: AbortSignal.timeout(5_000),
      });
      const body = (await res.json()) as { error?: string };

      expect(Date.now() - started).toBeLessThan(3_000);
      expect(res.status).toBe(400);
      expect(body.error).toContain(linked);
      expect(body.error).toContain("--base");
      expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
      expect(argv).toHaveLength(0);
    } finally {
      daemon.stop();
      restore();
      unhang();
    }
  });

  // A caller that gave up while the source was being read gets nothing
  // created on its behalf after it left.
  it("creates nothing once the caller has hung up", async () => {
    const { repo, linked, internals, source } = forkSource();
    // The source's git waits for `go` before answering, and says when it
    // has been asked, so the order is the test's to set: the caller leaves
    // while the read is pending, the server sees that, then git answers.
    const started = join(root, "source-read-started");
    const go = join(root, "source-read-go");
    const gated = gitIn(
      linked,
      `touch '${started}'; while [ ! -e '${go}' ]; do sleep 0.02; done; exec git "$@"`,
    );
    const { argv, restore } = withTmuxOnly();
    const daemon = listen(internals);
    try {
      const caller = new AbortController();
      const sent = fetch(daemon.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fork: source.id,
          cwd: repo,
          worktree: { name: "named-fork" },
          detach: true,
        }),
        signal: caller.signal,
      }).catch(() => null);
      expect(await until(() => existsSync(started), 5_000)).toBe(true);
      caller.abort();
      await sent;
      expect(await daemon.sawHangUp(3_000)).toBe(true);
      writeFileSync(go, "");
      await daemon.handled();

      expect(existsSync(join(repo, ".claude", "worktrees", "named-fork"))).toBe(
        false,
      );
      expect(gitOut(repo, ["branch", "--list", "named-fork"])).toBe("");
      expect(argv).toHaveLength(0);
    } finally {
      writeFileSync(go, "");
      daemon.stop();
      restore();
      gated();
    }
  });

  // A linked worktree whose admin dir is gone is a broken checkout of this
  // repository, not a directory outside every repository. Older git words
  // it "not a git repository: <gitdir>", which must not read as outside.
  it("refuses a named fork from a worktree whose admin dir is gone", async () => {
    const { repo, internals, source } = forkSource();
    rmSync(join(repo, ".git", "worktrees", "feature"), { recursive: true });
    const { argv, restore } = withTmuxOnly();
    try {
      const res = await internals.handleRequest(namedFork(source.id, repo));

      expect(res.status).toBe(400);
      expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  /** Every git call the daemon makes with `-C <dir>` whose arguments pass
   *  `when` runs `bash -c <script>` instead (a hang, or a delay before the
   *  real git). */
  function gitWhen(
    dir: string,
    when: (args: string[]) => boolean,
    script: string,
  ): () => void {
    return patchSpawn((spawned) => {
      const [bin, flag, cwd] = spawned;
      const hit =
        bin === "git" && flag === "-C" && cwd === dir && when(spawned.slice(3));
      return hit ? ["bash", "-c", script, "git", ...spawned.slice(1)] : null;
    });
  }

  function setBudget(internals: Internals, ms: number): void {
    (
      internals as unknown as { forkSourceBudgetMs: number }
    ).forkSourceBudgetMs = ms;
  }

  async function postFork(
    url: string,
    body: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<{ status: number; body: { error?: string } } | "timed out"> {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return {
        status: res.status,
        body: (await res.json()) as { error?: string },
      };
    } catch {
      return "timed out";
    }
  }

  // A name is given and the base is not, and git places the source in
  // ANOTHER repository: the base is the destination's default whatever the
  // source's HEAD says, so a HEAD read that is slow must not turn the fork
  // into a refusal.
  it("starts a named fork into another repository from its default, however slow the source's HEAD", async () => {
    const { linked, internals, source } = forkSource();
    const other = join(root, "other");
    fixtureGit(root, "init", "-q", "--initial-branch=main", other);
    fixtureGit(other, "commit", "-q", "--allow-empty", "-m", "other init");
    setBudget(internals, 600);
    const slowHead = gitWhen(
      linked,
      (args) => !args.includes("--git-common-dir"),
      'sleep 1.5; exec git "$@"',
    );
    const { restore } = withTmuxOnly();
    const daemon = listen(internals);
    try {
      const res = await postFork(
        daemon.url,
        {
          fork: source.id,
          cwd: other,
          worktree: { name: "named-fork" },
          detach: true,
        },
        5_000,
      );

      expect(res).not.toBe("timed out");
      expect((res as { status: number }).status).toBe(200);
      expect(
        gitOut(join(other, ".claude", "worktrees", "named-fork"), [
          "rev-parse",
          "HEAD",
        ]),
      ).toBe(gitOut(other, ["rev-parse", "HEAD"]));
    } finally {
      daemon.stop();
      restore();
      slowHead();
    }
  });

  // The picker sends no cwd, so the destination is the source's own
  // checkout, looked up before anything else. With nothing cached for it,
  // that lookup is the first read the fork's budget has to cover.
  it("answers the picker's fork in time when the destination lookup hangs on a cold cache", async () => {
    const { linked, internals, source } = forkSource();
    setBudget(internals, 600);
    // Creating the session already asked git about its cwd; settle that,
    // then forget it, as an expired entry would be.
    await internals.getGitInfo(linked);
    (
      internals as unknown as { gitInfoCache: Map<string, unknown> }
    ).gitInfoCache.delete(linked);
    const hang = gitWhen(
      linked,
      (args) => args.includes("--show-toplevel"),
      "exec sleep 20",
    );
    const { argv, restore } = withTmuxOnly();
    const daemon = listen(internals);
    try {
      const res = await postFork(
        daemon.url,
        { fork: source.id, worktree: { name: "named-fork" }, detach: true },
        3_000,
      );

      expect(res).not.toBe("timed out");
      expect((res as { status: number }).status).toBe(400);
      expect((res as { body: { error?: string } }).body.error).toContain(
        "--base",
      );
      expect(argv).toHaveLength(0);
    } finally {
      daemon.stop();
      restore();
      hang();
    }
  });

  // git answered; resolving the common dir it named is the step that hangs.
  // It is part of placing the source, so it is under the same budget.
  it("answers in time when resolving the source's common dir hangs", async () => {
    const { repo, internals, source } = forkSource();
    setBudget(internals, 600);
    const commonDir = join(repo, ".git");
    const realRealpath = fsp.realpath;
    const { argv, restore } = withTmuxOnly();
    const daemon = listen(internals);
    let stall: { mockRestore(): void } = { mockRestore: () => {} };
    try {
      const spy = spyOn(fsp, "realpath").mockImplementation(((
        ...args: Parameters<typeof fsp.realpath>
      ) =>
        args[0] === commonDir
          ? new Promise(() => {})
          : realRealpath(...args)) as typeof fsp.realpath);
      stall = spy;
      onCleanup(() => spy.mockRestore());
      const res = await postFork(
        daemon.url,
        {
          fork: source.id,
          cwd: repo,
          worktree: { name: "named-fork" },
          detach: true,
        },
        3_000,
      );

      expect(res).not.toBe("timed out");
      expect((res as { status: number }).status).toBe(400);
      expect((res as { body: { error?: string } }).body.error).toContain(
        "--base",
      );
      expect(argv).toHaveLength(0);
    } finally {
      daemon.stop();
      restore();
      stall.mockRestore();
    }
  });

  // The handler's own check passes, then the worktree engine waits for the
  // repo lock. A caller that hangs up while queued there gets nothing made
  // once the lock frees.
  it("creates nothing for a fork its caller left while it was queued behind the repo lock", async () => {
    const { repo, internals, source } = forkSource();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = withRepoLock(repo, () => gate);
    const { argv, restore } = withTmuxOnly();
    const daemon = listen(internals);
    try {
      const res = await postFork(
        daemon.url,
        {
          fork: source.id,
          cwd: repo,
          worktree: { name: "named-fork", base: "main" },
          detach: true,
        },
        400,
      );
      expect(res).toBe("timed out");
      // Released only once the server knows the caller is gone: a socket's
      // close reaches it a moment after the client's abort (later on macOS
      // than on Linux), and a lock that frees inside that moment is a race
      // no handler can see, not the queued wait this is about.
      expect(await daemon.sawHangUp(3_000)).toBe(true);
      release();
      await held;
      await daemon.handled();

      expect(gitOut(repo, ["branch", "--list", "named-fork"])).toBe("");
      expect(existsSync(join(repo, ".claude", "worktrees", "named-fork"))).toBe(
        false,
      );
      expect(argv).toHaveLength(0);
    } finally {
      release();
      daemon.stop();
      restore();
    }
  });

  // An id-form fork into a sibling checkout first asks git whether the two
  // are one repository. With nothing cached for the source, that is a git
  // read the fork's budget has to cover, even with a name and base given.
  it("answers an id-form fork in time when the same-repo check's lookup hangs", async () => {
    const { repo, linked, internals, source } = forkSource(undefined, "forky");
    setBudget(internals, 600);
    await internals.getGitInfo(linked);
    (
      internals as unknown as { gitInfoCache: Map<string, unknown> }
    ).gitInfoCache.delete(linked);
    const hang = gitWhen(
      linked,
      (args) => args.includes("--show-toplevel"),
      "exec sleep 20",
    );
    const { argv, restore } = withTmuxOnly();
    const daemon = listen(internals);
    try {
      const res = await postFork(
        daemon.url,
        {
          fork: source.id,
          cwd: repo,
          worktree: { name: "named-fork", base: "main" },
          detach: true,
        },
        3_000,
      );

      expect(res).not.toBe("timed out");
      expect((res as { status: number }).status).toBe(400);
      expect((res as { body: { error?: string } }).body.error).toContain(
        linked,
      );
      expect(argv).toHaveLength(0);
    } finally {
      daemon.stop();
      restore();
      hang();
    }
  });

  // An explicit name can REOPEN a checkout instead of creating one. Nothing
  // is written then, so a caller that left while it was being opened gets no
  // pane either.
  it("starts no pane for a reopened worktree whose caller left while it was opened", async () => {
    const { repo, internals, source } = forkSource();
    const existing = join(repo, ".claude", "worktrees", "named-fork");
    fixtureGit(repo, "worktree", "add", "-q", "-b", "named-fork", existing);
    // The reopen reads the checkout's branch; that read waits for `go`, and
    // says when it has been asked.
    const started = join(root, "reopen-started");
    const go = join(root, "reopen-go");
    const gated = gitWhen(
      existing,
      () => true,
      `touch '${started}'; while [ ! -e '${go}' ]; do sleep 0.02; done; exec git "$@"`,
    );
    const { argv, restore } = withTmuxOnly();
    const daemon = listen(internals);
    try {
      const caller = new AbortController();
      const sent = fetch(daemon.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fork: source.id,
          cwd: repo,
          worktree: { name: "named-fork", base: "main" },
          detach: true,
        }),
        signal: caller.signal,
      }).catch(() => null);
      expect(await until(() => existsSync(started), 5_000)).toBe(true);
      caller.abort();
      await sent;
      expect(await daemon.sawHangUp(3_000)).toBe(true);
      writeFileSync(go, "");
      await daemon.handled();

      expect(argv).toHaveLength(0);
    } finally {
      writeFileSync(go, "");
      daemon.stop();
      restore();
      gated();
    }
  });

  // The id-form check reads the destination to compare repositories, and
  // the worktree block needs the same answer: one read for the request, not
  // a second one paid for out of what is left of the budget.
  it("reads an id-form fork's cold destination once, not again for the worktree", async () => {
    const { repo, internals, source } = forkSource(undefined, "forky");
    let destinationReads = 0;
    let uncount = () => {};
    let restore = () => {};
    try {
      uncount = patchSpawn((spawned) => {
        if (
          spawned[0] === "git" &&
          spawned[1] === "-C" &&
          spawned[2] === repo &&
          spawned.includes("--show-toplevel")
        ) {
          destinationReads++;
        }
        return null;
      });
      ({ restore } = withTmuxOnly());
      const res = await internals.handleRequest(
        namedFork(source.id, repo, "main"),
      );

      expect(res.status).toBe(200);
      expect(destinationReads).toBe(1);
    } finally {
      restore();
      uncount();
    }
  });

  // The budget is for the fork's git reads. A path-form fork has no
  // same-repo check, so its first is the destination lookup, and a slow
  // tmux placement probe in front of it must not spend the budget.
  it("starts a path-form fork's budget after the tmux placement probe, at its first git read", async () => {
    const { repo, internals, source } = forkSource();
    const { argv, restore } = withTmuxOnly();
    const budgeted = internals as unknown as {
      forkBudget: () => unknown;
    };
    const realBudget = budgeted.forkBudget.bind(internals);
    budgeted.forkBudget = () => {
      argv.push(["budget"]);
      return realBudget();
    };
    try {
      const res = await internals.handleRequest(
        new Request("http://localhost/spawn", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fork: source.id,
            cwd: repo,
            worktree: { name: "named-fork", base: "main" },
            split: "h",
            target: "%3",
            detach: true,
          }),
        }),
      );

      expect(res.status).toBe(200);
      const order = argv.map((call) =>
        call[0] === "budget" ? "budget" : call[1],
      );
      expect(order.indexOf("display-message")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("budget")).toBeGreaterThan(
        order.indexOf("display-message"),
      );
    } finally {
      restore();
    }
  });

  it("cuts a named fork from the source's HEAD when it can be read", async () => {
    const { repo, linked, internals, source } = forkSource();
    const expected = gitOut(linked, ["rev-parse", "HEAD"]);
    const { restore } = withTmuxOnly();
    try {
      const res = await internals.handleRequest(namedFork(source.id, repo));
      const body = (await res.json()) as {
        worktree: { path: string; base?: string };
      };

      expect(res.status).toBe(200);
      expect(body.worktree.base).toBe("feature");
      expect(gitOut(body.worktree.path, ["rev-parse", "HEAD"])).toBe(expected);
    } finally {
      restore();
    }
  });
});
