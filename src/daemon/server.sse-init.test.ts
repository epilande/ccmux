/**
 * Session frames on `GET /events`, across a daemon restart and the git
 * lookups behind it.
 *
 * The client replaces its whole list on `init`, so a change sent ahead of
 * it is wiped by the older snapshot: a `session_created` never comes back,
 * since `session_updated` ignores an unknown id, and a `session_removed` is
 * undone, leaving a ghost row. Frames whose content was read across a git
 * lookup reached clients in lookup-completion order, and could pair one
 * pane's id with another pane's target and branch.
 *
 * Every frame is now projected from current state in the tick it is sent,
 * and git only warms a cache whose answers re-broadcast the rows they
 * change. These tests drive git's timing through its one seam,
 * `readGitInfo`, and fold the real stream through the TUI's own reducer.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { DaemonServer } from "./server";
import { SessionManager } from "./sessions";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";
import { PRResolver } from "./pr-resolver";
import { projectCache } from "./project-derivation";
import { BUILTIN_AGENTS } from "../lib/agents";
import { createTUIStore } from "../tui/store";
import { dispatchSSEEvent, type SSECallbacks } from "../tui/utils/sse";
import type { SSEEvent } from "../types";
import type { EnrichedSession, TmuxPane } from "../types/session";

type Internals = {
  handleRequest(req: Request): Promise<Response>;
  broadcastEvent(event: SSEEvent): void;
  readGitInfo(cwd: string): Promise<unknown>;
  onBranchPRsChanged(cwd: string, branch: string): void;
  getPaneCache(): Map<string, unknown>;
  initPrefetchMs: number;
  sseClients: Map<string, unknown>;
};

/** git's answer for a directory that is no repository. */
const NOT_A_REPO = {
  branch: null,
  isWorktree: false,
  mainRepoRoot: null,
  worktreeRoot: null,
};

/** The caches and sources a projection reads, for the S2 tests. */
type SourceInternals = {
  getGitInfo(cwd: string): Promise<unknown>;
  gitInfoCache: Map<string, { expiresAt: number }>;
  prResolver: PRResolver;
  headerPR: boolean;
};

/** git's answer in these tests: a repo rooted at the cwd, on `branch`. */
function gitAnswer(cwd: string, branch: string) {
  return { branch, isWorktree: false, mainRepoRoot: cwd, worktreeRoot: cwd };
}

/** One daemon process: its own manager and server, as after a restart. git
 *  answers at once for every cwd unless a test replaces `readGitInfo`, so
 *  nothing shells out. A test that passes a manager already holding
 *  sessions gets a server that never saw them created. */
function startDaemon(manager = new SessionManager()) {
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
  internals.readGitInfo = async (cwd) => gitAnswer(cwd, "main");
  return { manager, internals };
}

/** A visible row: a native session with a transcript, no pane needed. Its
 *  cwd is derived from the transcript path unless one is given. */
function addRow(manager: SessionManager, id: string, cwd?: string): void {
  manager.createSession(id, `/tmp/ccmux-sse-init/${id}.jsonl`, "claude", cwd);
}

/** Let pending git answers and the stream pump run. */
const settle = () => new Promise((r) => setTimeout(r, 10));

/** Open `GET /events` and collect its `data:` frames as they arrive. */
async function connect(internals: Internals) {
  const response = await internals.handleRequest(
    new Request("http://localhost/events"),
  );
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: SSEEvent[] = [];
  let buffer = "";
  const pump = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer +=
        typeof value === "string"
          ? value
          : decoder.decode(value as Uint8Array, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        if (frame.startsWith("data: ")) {
          events.push(JSON.parse(frame.slice(6)) as SSEEvent);
        }
      }
    }
  })().catch(() => {});
  const waitFor = async (count: number) => {
    const deadline = Date.now() + 2_000;
    while (events.length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    return events;
  };
  const close = async () => {
    await reader.cancel().catch(() => {});
    await pump;
  };
  return { events, waitFor, close, ended: pump };
}

/** The TUI's own store, wired to the SSE callbacks the way `App.tsx` wires
 *  them, so the test asserts on what a sidebar would actually draw. */
function sidebar() {
  const store = createTUIStore({ onPersistState: () => {} });
  const callbacks: SSECallbacks = {
    onInit: (sessions) => store.actions.setSessions(sessions),
    onSessionCreated: (s) => store.actions.addSession(s),
    onSessionUpdated: (s) => store.actions.updateSession(s),
    onSessionRemoved: (id) => store.actions.removeSession(id),
    onConnectionStateChange: () => {},
    onError: () => {},
  };
  return {
    apply: (events: SSEEvent[]) => {
      for (const event of events) dispatchSSEEvent(event, callbacks);
    },
    rows: () => store.state.sessions.map((s) => s.id).sort(),
  };
}

/** Hold git's answer for `cwd` (for every cwd when omitted) until the
 *  returned release is called. */
function holdGit(internals: Internals, cwd?: string): () => void {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const read = internals.readGitInfo.bind(internals);
  internals.readGitInfo = async (dir) => {
    if (cwd === undefined || dir === cwd) await gate;
    return read(dir);
  };
  return release;
}

/** Record every broadcast, so a test can wait until one has actually gone
 *  out and see what it carried. */
function recordBroadcasts(internals: Internals): SSEEvent[] {
  const sent: SSEEvent[] = [];
  const broadcast = internals.broadcastEvent.bind(internals);
  internals.broadcastEvent = (event) => {
    sent.push(event);
    broadcast(event);
  };
  return sent;
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(check()).toBe(true);
}

/** Two panes in two directories whose git answers differ, with the git read
 *  for pane A's directory held until released. */
function twoPanes(internals: Internals) {
  const paneA = {
    paneId: "%1",
    currentPath: "/tmp/ccmux-sse-a",
    target: "work:a.0",
  };
  const paneB = {
    paneId: "%2",
    currentPath: "/tmp/ccmux-sse-b",
    target: "work:b.0",
  };
  const panes = new Map<string, unknown>([
    ["%1", paneA],
    ["%2", paneB],
  ]);
  internals.getPaneCache = () => panes;
  let releaseA!: () => void;
  const gateA = new Promise<void>((r) => (releaseA = r));
  internals.readGitInfo = async (cwd) => {
    if (cwd === paneA.currentPath) await gateA;
    return gitAnswer(cwd, cwd === paneA.currentPath ? "old" : "new");
  };
  return { paneA, paneB, panes, releaseA };
}

/** What a sidebar shows for one row, after `init` and everything since. */
function shownRow(events: SSEEvent[], id: string) {
  const store = createTUIStore({ onPersistState: () => {} });
  const callbacks: SSECallbacks = {
    onInit: (sessions) => store.actions.setSessions(sessions),
    onSessionCreated: (s) => store.actions.addSession(s),
    onSessionUpdated: (s) => store.actions.updateSession(s),
    onSessionRemoved: (rowId) => store.actions.removeSession(rowId),
    onConnectionStateChange: () => {},
    onError: () => {},
  };
  for (const event of events) dispatchSSEEvent(event, callbacks);
  const row = store.state.sessions.find((s) => s.id === id);
  return (
    row && {
      pane: row.tmuxPane,
      target: row.tmuxTarget,
      branch: row.gitBranch,
    }
  );
}

/** The project a sidebar shows for one row, after everything since `init`. */
function shownProject(events: SSEEvent[], id: string) {
  const store = createTUIStore({ onPersistState: () => {} });
  for (const event of events) {
    dispatchSSEEvent(event, {
      onInit: (sessions) => store.actions.setSessions(sessions),
      onSessionCreated: (s) => store.actions.addSession(s),
      onSessionUpdated: (s) => store.actions.updateSession(s),
      onSessionRemoved: (rowId) => store.actions.removeSession(rowId),
      onConnectionStateChange: () => {},
      onError: () => {},
    });
  }
  return store.state.sessions.find((s) => s.id === id)?.project;
}

/** Every session row a stream carried, init rows included. */
function rowsSent(events: SSEEvent[]): EnrichedSession[] {
  return events.flatMap((e) =>
    e.type === "init"
      ? e.sessions
      : e.type === "session_created" || e.type === "session_updated"
        ? [e.session]
        : [],
  );
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("GET /events init ordering across a daemon restart", () => {
  it("folds changes made while init waits for git into init, so no row is dropped or left behind", async () => {
    const view = sidebar();

    // The daemon before the restart: the sidebar is connected and showing
    // both rows.
    const before = startDaemon();
    addRow(before.manager, "steady");
    addRow(before.manager, "late");
    await settle();
    const first = await connect(before.internals);
    cleanups.push(first.close);
    view.apply(await first.waitFor(1));
    expect(view.rows()).toEqual(["late", "steady"]);
    await first.close();

    // The restarted daemon, its git cache cold and git slow. Its boot scan
    // has found `steady` and a row that is about to end; `late` is still
    // undiscovered when the sidebar reconnects.
    const after = startDaemon();
    after.internals.initPrefetchMs = 5_000;
    const releaseGit = holdGit(after.internals);
    addRow(after.manager, "steady");
    addRow(after.manager, "ending");
    await settle();
    const sent = recordBroadcasts(after.internals);
    const second = await connect(after.internals);
    cleanups.push(second.close);

    // The scan, while init waits for git: `late` is discovered and `ending`
    // goes away. Both go out at once, to the clients already registered, and
    // this one is not yet: nothing reaches it ahead of its init.
    addRow(after.manager, "late");
    after.manager.removeSession("ending");
    expect(sent.map((e) => e.type)).toEqual([
      "session_created",
      "session_removed",
    ]);
    await settle();
    expect(second.events).toEqual([]);

    releaseGit();
    await second.waitFor(1);
    await settle();
    expect(second.events.map((e) => e.type)).toEqual(["init"]);
    const restarted = sidebar();
    restarted.apply(second.events);
    expect(restarted.rows()).toEqual(["late", "steady"]);
  });

  // Ledger row 1: on main a create awaited git while its removal did not,
  // so the removal went out first and the create resurrected the row.
  it("sends a row's create and its removal in the order they happened, so no ghost is left", async () => {
    const view = sidebar();
    const daemon = startDaemon();
    addRow(daemon.manager, "steady");
    await settle();
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);

    // `flash` lives where git has never answered, and its git is slow.
    const releaseFlash = holdGit(daemon.internals, "/tmp/ccmux-sse-flash");
    addRow(daemon.manager, "flash", "/tmp/ccmux-sse-flash");
    daemon.manager.removeSession("flash");
    releaseFlash();
    await settle();

    expect(client.events.map((e) => e.type)).toEqual([
      "init",
      "session_created",
      "session_removed",
    ]);
    view.apply(client.events);
    expect(view.rows()).toEqual(["steady"]);
  });

  it("delivers a row removed and created again under the same id while its git is slow", async () => {
    const view = sidebar();
    const daemon = startDaemon();
    addRow(daemon.manager, "steady");
    await settle();
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);

    const releaseFlash = holdGit(daemon.internals, "/tmp/ccmux-sse-flash");
    addRow(daemon.manager, "flash", "/tmp/ccmux-sse-flash");
    daemon.manager.removeSession("flash");
    addRow(daemon.manager, "flash", "/tmp/ccmux-sse-flash");
    releaseFlash();
    await settle();

    expect(client.events.map((e) => e.type).slice(0, 4)).toEqual([
      "init",
      "session_created",
      "session_removed",
      "session_created",
    ]);
    view.apply(client.events);
    expect(view.rows()).toEqual(["flash", "steady"]);
  });

  // Ledger row 2: main's init waited on git with no bound, and the round-one
  // fix bounded it with a git timeout whose fallback leaked into decisions.
  // Now only init waits, and only this long.
  it("sends init at the prefetch bound when git does not answer, and fills the row in when it does", async () => {
    const daemon = startDaemon();
    daemon.internals.initPrefetchMs = 30;
    const releaseGit = holdGit(daemon.internals);
    addRow(daemon.manager, "steady", "/tmp/ccmux-sse-slow");
    await settle();

    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    const [init] = await client.waitFor(1);
    expect(init?.type).toBe("init");
    if (init?.type !== "init") return;
    expect(init.sessions.map((s) => s.id)).toEqual(["steady"]);
    // The session's own facts until git answers.
    expect(init.sessions[0]?.gitBranch).toBeNull();
    expect(init.sessions[0]?.worktreeRoot).toBeNull();

    releaseGit();
    await until(() => client.events.length >= 2);
    const filled = client.events[1];
    expect(filled?.type).toBe("session_updated");
    if (filled?.type !== "session_updated") return;
    expect(filled.session.gitBranch).toBe("main");
    expect(filled.session.worktreeRoot).toBe("/tmp/ccmux-sse-slow");
  });

  it("never registers a client that leaves while init waits for git", async () => {
    const daemon = startDaemon();
    daemon.internals.initPrefetchMs = 5_000;
    const releaseGit = holdGit(daemon.internals);
    addRow(daemon.manager, "steady", "/tmp/ccmux-sse-slow");
    await settle();

    const client = await connect(daemon.internals);
    await settle();
    await client.close();
    releaseGit();
    await settle();

    expect(daemon.internals.sseClients.size).toBe(0);
    expect(client.events).toEqual([]);
  });

  // Ledger row 3: an update for pane A, still waiting on A's git, landed
  // after the row's move to pane B and put A's target and branch back.
  it("sends nothing stale when a row moves on while its old cwd's git is slow", async () => {
    const daemon = startDaemon();
    const { releaseA } = twoPanes(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);
    addRow(daemon.manager, "moving");
    await settle();
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);

    daemon.manager.setTmuxPane("moving", "%1");
    daemon.manager.setTmuxPane("moving", "%2");
    await until(() =>
      sent.some(
        (e) => e.type === "session_updated" && e.session.gitBranch === "new",
      ),
    );
    releaseA();
    await settle();

    // Each row sent pairs its pane with that pane's own target, and A's
    // answer, landing after the move, sends nothing at all.
    for (const row of rowsSent(client.events)) {
      if (row.tmuxPane === "%1") expect(row.tmuxTarget).toBe("work:a.0");
      if (row.tmuxPane === "%2") expect(row.tmuxTarget).toBe("work:b.0");
      expect(row.gitBranch).not.toBe("old");
    }
    expect(shownRow(client.events, "moving")).toEqual({
      pane: "%2",
      target: "work:b.0",
      branch: "new",
    });
  });

  // Ledger row 6: a result enriched before a client's snapshot overwrote it
  // once the client was live.
  it("never sends a row's old directory's answer after its pane has moved, to a new client or an old one", async () => {
    const daemon = startDaemon();
    const { paneB, panes, releaseA } = twoPanes(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);
    addRow(daemon.manager, "row");
    await settle();
    const older = await connect(daemon.internals);
    cleanups.push(older.close);
    await older.waitFor(1);

    // Bound to pane A, whose git is held; then the pane itself moves to B's
    // directory. Nothing about the SESSION changes.
    daemon.manager.setTmuxPane("row", "%1");
    panes.set("%1", { ...paneB, paneId: "%1" });

    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);
    releaseA();
    await settle();

    expect(
      sent.some(
        (e) => e.type === "session_updated" && e.session.gitBranch === "old",
      ),
    ).toBe(false);
    const there = { pane: "%1", target: "work:b.0", branch: "new" };
    expect(shownRow(client.events, "row")).toEqual(there);
    // B's answer re-sent the row, so the older client caught up as well.
    expect(shownRow(older.events, "row")).toEqual(there);
  });

  // Ledger row 9: a frame built before a PR refresh was published after it.
  it("keeps a PR refresh from being followed by an older frame for its row", async () => {
    const daemon = startDaemon();
    const { paneB, panes, releaseA } = twoPanes(daemon.internals);
    addRow(daemon.manager, "row");
    await settle();
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);

    daemon.manager.setTmuxPane("row", "%1");
    panes.set("%1", { ...paneB, paneId: "%1" });
    daemon.manager.updateSession("row", { status: "working" });
    await settle();
    daemon.internals.onBranchPRsChanged(paneB.currentPath, "new");
    releaseA();
    await settle();

    const branches = rowsSent(client.events)
      .filter((row) => row.id === "row")
      .map((row) => row.gitBranch);
    expect(branches).not.toContain("old");
    expect(branches.at(-1)).toBe("new");
    expect(shownRow(client.events, "row")).toEqual({
      pane: "%1",
      target: "work:b.0",
      branch: "new",
    });
  });

  // Ledger row 10: init carried pane B's id with pane A's target and branch.
  it("sends init with one coherent pane identity when the pane moves while init waits for git", async () => {
    const daemon = startDaemon();
    daemon.internals.initPrefetchMs = 5_000;
    const { releaseA } = twoPanes(daemon.internals);
    addRow(daemon.manager, "moving");
    daemon.manager.setTmuxPane("moving", "%1");
    await settle();

    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await settle();
    expect(client.events).toEqual([]);
    daemon.manager.setTmuxPane("moving", "%2");
    releaseA();
    await client.waitFor(1);
    await settle();

    const init = shownRow(client.events.slice(0, 1), "moving");
    expect(init?.pane).toBe("%2");
    expect(init?.target).toBe("work:b.0");
    expect(init?.branch).not.toBe("old");
    expect(shownRow(client.events, "moving")).toEqual({
      pane: "%2",
      target: "work:b.0",
      branch: "new",
    });
  });

  // The prune scan and the fork base wait on the same lookup that warms the
  // cache, and re-sending rows rides on its answer. A send that throws must
  // not read to them as "not a repository".
  it("still hands git's answer to a waiting caller when re-sending its rows throws", async () => {
    const daemon = startDaemon();
    const internals = daemon.internals as Internals & {
      getGitInfo(cwd: string): Promise<{ branch: string | null }>;
      gitInfoCache: Map<string, { expiresAt: number }>;
    };
    addRow(daemon.manager, "row", "/tmp/ccmux-sse-throw");
    await settle();
    internals.gitInfoCache.get("/tmp/ccmux-sse-throw")!.expiresAt = 0;
    internals.readGitInfo = async (cwd) => gitAnswer(cwd, "feature");
    internals.broadcastEvent = () => {
      throw new Error("client went away mid-send");
    };
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const info = await internals.getGitInfo("/tmp/ccmux-sse-throw");
      expect(info.branch).toBe("feature");
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  // S2. The reviewer's probe: git once said this pane's directory is not a
  // repository, that answer has expired, and the fresh read is held. The
  // frame for the row must come from memory alone, with no filesystem walk
  // for its project and no `gh` lookup for a branch git has not confirmed on
  // the stack that sends it. Asking git again starts there, as on main.
  it("sends a row from memory alone, with no project walk or gh lookup on the sending stack", async () => {
    const daemon = startDaemon();
    const internals = daemon.internals as Internals & SourceInternals;
    const paneCwd = "/tmp/ccmux-sse-s2/pane";
    internals.getPaneCache = () =>
      new Map([
        ["%9", { paneId: "%9", currentPath: paneCwd, target: "work:9.0" }],
      ]);
    internals.readGitInfo = async () => NOT_A_REPO;
    addRow(daemon.manager, "row", "/tmp/ccmux-sse-s2/log");
    daemon.manager.setTmuxPane("row", "%9");
    await internals.getGitInfo(paneCwd);
    await settle();
    // Its project never walked, and git's answer expired.
    projectCache.delete(paneCwd);
    internals.gitInfoCache.get(paneCwd)!.expiresAt = 0;

    let reads = 0;
    let answer!: (info: unknown) => void;
    internals.readGitInfo = () => {
      reads++;
      return new Promise((resolve) => (answer = resolve));
    };
    const lookups: string[] = [];
    internals.prResolver = new PRResolver({
      lookup: async (_cwd, branch) => {
        lookups.push(branch);
        return null;
      },
      ghMissing: () => false,
    });
    internals.headerPR = true;
    const sent = recordBroadcasts(internals);

    daemon.manager.updateSession("row", {
      status: "working",
      gitBranch: "from-the-log",
    });

    // Everything checked here ran on the stack that sent the frame.
    expect(sent.at(-1)?.type).toBe("session_updated");
    expect(projectCache.has(paneCwd)).toBe(false);
    expect(lookups).toEqual([]);
    expect(reads).toBe(1);

    // While git has not answered, nothing walks or asks gh about the log's
    // branch, however long it takes.
    await settle();
    expect(reads).toBe(1);
    expect(projectCache.has(paneCwd)).toBe(false);
    expect(lookups).toEqual([]);

    // git answers, and the PR lookup runs for the branch it confirmed.
    answer(gitAnswer(paneCwd, "confirmed-feature"));
    await settle();
    expect(lookups).toEqual(["confirmed-feature"]);
  });

  // The walk itself is main's, for a directory git has answered is no
  // repository: it still names the row, just never on a sending stack.
  it("names a row in a non-repo directory by its walk once git says so, then re-sends it", async () => {
    const daemon = startDaemon();
    const internals = daemon.internals as Internals & SourceInternals;
    const paneCwd = "/tmp/ccmux-sse-s2-walk/scratch";
    internals.getPaneCache = () =>
      new Map([
        ["%9", { paneId: "%9", currentPath: paneCwd, target: "work:9.0" }],
      ]);
    projectCache.delete(paneCwd);
    const answers = new Map<string, (info: unknown) => void>();
    internals.readGitInfo = (cwd) =>
      new Promise((resolve) => answers.set(cwd, resolve));
    const sent = recordBroadcasts(internals);
    addRow(daemon.manager, "row", "/tmp/ccmux-sse-s2-walk/log");
    daemon.manager.setTmuxPane("row", "%9");
    await settle();
    const shown = () =>
      rowsSent(sent)
        .filter((row) => row.id === "row")
        .at(-1)?.project;
    expect(shown()).toBe("log");

    answers.get(paneCwd)!(NOT_A_REPO);
    await settle();
    expect(projectCache.get(paneCwd)?.project).toBe("scratch");
    expect(shown()).toBe("scratch");
  });

  // git can answer for a directory before any visible row lives there (a
  // prefetch, an HTTP read). A row that arrives while that answer is fresh
  // is still named by the walk, just never on the stack that sends it.
  it("names a row that arrives in a directory git has already answered is no repository", async () => {
    const daemon = startDaemon();
    const internals = daemon.internals as Internals & SourceInternals;
    const paneCwd = "/tmp/ccmux-sse-s2-late/scratch";
    internals.getPaneCache = () =>
      new Map([
        ["%9", { paneId: "%9", currentPath: paneCwd, target: "work:9.0" }],
      ]);
    internals.readGitInfo = async () => NOT_A_REPO;
    await internals.getGitInfo(paneCwd);
    projectCache.delete(paneCwd);
    const sent = recordBroadcasts(internals);
    addRow(daemon.manager, "row", "/tmp/ccmux-sse-s2-late/log");
    daemon.manager.setTmuxPane("row", "%9");
    const shown = () =>
      rowsSent(sent)
        .filter((row) => row.id === "row")
        .at(-1)?.project;

    // The frame that brought it into the directory carries its own project,
    // and nothing walked on that stack.
    expect(shown()).toBe("log");
    expect(projectCache.has(paneCwd)).toBe(false);

    await settle();
    expect(shown()).toBe("scratch");
  });

  // S3. Every session shares one project cache, and a session's creation
  // fills it for its own directory. When that lands in the same turn as a
  // row that was sent with its fallback project, the walk scheduled for the
  // row finds the cache already filled, and the row must still be re-sent.
  it("names both rows when a second session fills the project cache in the same turn", async () => {
    const daemon = startDaemon();
    const internals = daemon.internals as Internals & SourceInternals;
    const paneCwd = "/tmp/ccmux-sse-race/pane-cwd";
    internals.getPaneCache = () =>
      new Map([
        ["%9", { paneId: "%9", currentPath: paneCwd, target: "work:9.0" }],
      ]);
    internals.readGitInfo = async () => NOT_A_REPO;
    await internals.getGitInfo(paneCwd);
    projectCache.delete(paneCwd);
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);

    addRow(daemon.manager, "first", "/tmp/ccmux-sse-race/log-cwd");
    daemon.manager.setTmuxPane("first", "%9");
    addRow(daemon.manager, "second", paneCwd);
    await settle();

    expect(shownProject(client.events, "first")).toBe("pane-cwd");
    expect(shownProject(client.events, "second")).toBe("pane-cwd");
  });

  // The same race with git's answer expired: no walk is scheduled for a
  // stale answer, and the refresh comes back with the same "not a
  // repository". Comparing that answer with the one before it says nothing
  // changed; the row was sent with its fallback project all the same.
  it("re-sends a row whose project was named while its git refresh was out", async () => {
    const daemon = startDaemon();
    const internals = daemon.internals as Internals & SourceInternals;
    const paneCwd = "/tmp/ccmux-sse-race-stale/pane-cwd";
    internals.getPaneCache = () =>
      new Map([
        ["%9", { paneId: "%9", currentPath: paneCwd, target: "work:9.0" }],
      ]);
    internals.readGitInfo = async () => NOT_A_REPO;
    await internals.getGitInfo(paneCwd);
    projectCache.delete(paneCwd);
    internals.gitInfoCache.get(paneCwd)!.expiresAt = 0;
    const answers = new Map<string, (info: unknown) => void>();
    internals.readGitInfo = (cwd) =>
      new Promise((resolve) => answers.set(cwd, resolve));
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);

    addRow(daemon.manager, "first", "/tmp/ccmux-sse-race-stale/log-cwd");
    daemon.manager.setTmuxPane("first", "%9");
    addRow(daemon.manager, "second", paneCwd);
    answers.get(paneCwd)!(NOT_A_REPO);
    await settle();

    expect(shownProject(client.events, "first")).toBe("pane-cwd");
  });

  // A row whose first frame is `init` (its session existed before the
  // server, as after a restart) has had nothing broadcast for it, and is
  // still renamed when the walk names its directory.
  it("renames a row a client first saw in init once the walk names its directory", async () => {
    const paneCwd = "/tmp/ccmux-sse-init-first/pane-cwd";
    const manager = new SessionManager();
    addRow(manager, "row", "/tmp/ccmux-sse-init-first/log-cwd");
    manager.setTmuxPane("row", "%9");
    const daemon = startDaemon(manager);
    const internals = daemon.internals as Internals & SourceInternals;
    internals.getPaneCache = () =>
      new Map([
        ["%9", { paneId: "%9", currentPath: paneCwd, target: "work:9.0" }],
      ]);
    internals.readGitInfo = async () => NOT_A_REPO;
    projectCache.delete(paneCwd);

    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);
    await settle();

    expect(shownProject(client.events.slice(0, 1), "row")).toBe("log-cwd");
    expect(shownProject(client.events, "row")).toBe("pane-cwd");
  });

  // Two directories can resolve to the same project name. A client that saw
  // the row under that name and a client whose `init` carried the row's
  // fallback disagree, while the record of what was last broadcast agrees
  // with the walk's answer: the second client must still be corrected.
  it("corrects a second client whose init carried a fallback the first client never saw", async () => {
    const daemon = startDaemon();
    const internals = daemon.internals as Internals & SourceInternals;
    const oldCwd = "/tmp/ccmux-sse-same/old/shared";
    const newCwd = "/tmp/ccmux-sse-same/new/shared";
    const pane = { paneId: "%9", currentPath: oldCwd, target: "work:9.0" };
    internals.getPaneCache = () => new Map([["%9", pane]]);
    internals.readGitInfo = async () => NOT_A_REPO;
    projectCache.delete(oldCwd);
    projectCache.delete(newCwd);
    addRow(daemon.manager, "row", "/tmp/ccmux-sse-same/log-cwd");
    daemon.manager.setTmuxPane("row", "%9");
    const first = await connect(daemon.internals);
    cleanups.push(first.close);
    await first.waitFor(1);
    await settle();
    expect(shownProject(first.events, "row")).toBe("shared");

    // git answers for the new directory while no row lives there, so
    // nothing walks it; then the pane itself moves there, with no session
    // event, and a second client connects.
    await internals.getGitInfo(newCwd);
    await settle();
    expect(projectCache.has(newCwd)).toBe(false);
    pane.currentPath = newCwd;
    const second = await connect(daemon.internals);
    cleanups.push(second.close);
    await second.waitFor(1);
    await settle();

    expect(shownProject(second.events.slice(0, 1), "row")).toBe("log-cwd");
    expect(shownProject(second.events, "row")).toBe("shared");
    expect(shownProject(first.events, "row")).toBe("shared");
  });

  // `GET /worktrees` reads git for every session but shows no PRs, so the
  // git lookups it starts must not start PR lookups either. A row the daemon
  // sends is what asks for PRs, once git answers it.
  it("starts PR lookups for the rows it sends, never for a local-only worktree read", async () => {
    const daemon = startDaemon();
    const internals = daemon.internals as Internals & SourceInternals;
    const cwd = "/tmp/ccmux-sse-local/repo";
    internals.readGitInfo = async (dir) => gitAnswer(dir, "confirmed-feature");
    addRow(daemon.manager, "row", cwd);
    await settle();
    const lookups: string[] = [];
    internals.prResolver = new PRResolver({
      lookup: async (_cwd, branch) => {
        lookups.push(branch);
        return null;
      },
      ghMissing: () => false,
    });
    internals.headerPR = true;

    const readWorktrees = async () => {
      internals.gitInfoCache.get(cwd)!.expiresAt = 0;
      const response = await internals.handleRequest(
        new Request(
          `http://localhost/worktrees?cwd=${encodeURIComponent(cwd)}`,
        ),
      );
      expect(response.status).toBe(200);
      await settle();
    };
    await readWorktrees();
    expect(lookups).toEqual([]);

    // Not even when the answer it fetched changes, and the row is re-sent
    // for that: the re-send asks for no PRs on the read's behalf.
    const sent = recordBroadcasts(internals);
    internals.readGitInfo = async (dir) => gitAnswer(dir, "renamed-feature");
    await readWorktrees();
    expect(
      sent.some(
        (e) =>
          e.type === "session_updated" &&
          e.session.gitBranch === "renamed-feature",
      ),
    ).toBe(true);
    expect(lookups).toEqual([]);

    // The row's own next frame asks.
    internals.gitInfoCache.get(cwd)!.expiresAt = 0;
    daemon.manager.updateSession("row", { status: "working" });
    await settle();
    expect(lookups).toEqual(["renamed-feature"]);
  });

  it("sends a new row's create before any update to it", async () => {
    const view = sidebar();
    const daemon = startDaemon();
    addRow(daemon.manager, "steady");
    await settle();
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);

    const releaseLate = holdGit(daemon.internals, "/tmp/ccmux-sse-late");
    addRow(daemon.manager, "late", "/tmp/ccmux-sse-late");
    daemon.manager.updateSession("late", { status: "working" });
    releaseLate();
    await settle();

    const forLate = client.events
      .slice(1)
      .filter((e) => "session" in e && e.session.id === "late");
    expect(forLate[0]?.type).toBe("session_created");
    expect(forLate.slice(1).every((e) => e.type === "session_updated")).toBe(
      true,
    );
    view.apply(client.events);
    expect(view.rows()).toEqual(["late", "steady"]);
  });
});

/**
 * The invariant behind every case above, checked across interleavings
 * rather than one reproduction at a time: a session frame is a projection of
 * the daemon's state at the moment it is put on the wire. A frame that mixes
 * two points in time (one pane's id with another's target), or that is
 * older than what the daemon already knows (a branch git has since
 * replaced), breaks it. So does a client that ends up with a different row
 * set, or different rows, from the daemon once every git read has landed.
 *
 * The expected row is computed straight from the session, the pane cache and
 * the git cache, not through the server's own projection, so the check
 * cannot pass by comparing a function with itself.
 */
describe("SSE frames across random interleavings", () => {
  type GitAnswer = {
    branch: string | null;
    isWorktree: boolean;
    mainRepoRoot: string | null;
    worktreeRoot: string | null;
  };
  type PropInternals = Internals & {
    gitInfoCache: Map<string, { info: GitAnswer; expiresAt: number }>;
    sendFrame(controller: unknown, frame: string): void;
    initPrefetchMs: number;
  };
  type Row = {
    pane: string | null;
    target: string | null;
    branch: string | null;
    worktreeRoot: string | null;
    status: string;
  };

  /** mulberry32: small, seedable, good enough to pick ops. */
  function rng(seed: number) {
    let a = seed >>> 0;
    const next = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(next() * items.length)]!;
    return { next, pick };
  }

  const IDS = ["r0", "r1", "r2", "r3"] as const;
  const STATUSES = ["idle", "working", "waiting"] as const;
  const PANES = new Map<
    string,
    { paneId: string; currentPath: string; target: string }
  >([
    ["%1", { paneId: "%1", currentPath: "/tmp/prop/a", target: "w:1.0" }],
    ["%2", { paneId: "%2", currentPath: "/tmp/prop/a", target: "w:2.0" }],
    ["%3", { paneId: "%3", currentPath: "/tmp/prop/b", target: "w:3.0" }],
    ["%4", { paneId: "%4", currentPath: "/tmp/prop/c", target: "w:4.0" }],
  ]);
  const HOME_CWD = "/tmp/prop/home";

  async function run(seed: number) {
    const { next, pick } = rng(seed);
    const daemon = startDaemon();
    const internals = daemon.internals as unknown as PropInternals;
    const manager = daemon.manager;
    internals.getPaneCache = () => PANES;
    internals.initPrefetchMs = 0;

    // git, one deferred read per spawn, answered in whatever order the ops pick.
    const pending: { cwd: string; resolve: (info: GitAnswer) => void }[] = [];
    const version = new Map<string, number>();
    internals.readGitInfo = (cwd: string) =>
      new Promise<GitAnswer>((resolve) => pending.push({ cwd, resolve }));
    const answer = (index: number) => {
      const [read] = pending.splice(index, 1);
      if (!read) return;
      // Sometimes the same answer again, which must change nothing.
      const n = (version.get(read.cwd) ?? 0) + (next() < 0.75 ? 1 : 0);
      version.set(read.cwd, n);
      read.resolve({
        branch: `${read.cwd.split("/").pop()}#${n}`,
        isWorktree: false,
        mainRepoRoot: read.cwd,
        worktreeRoot: read.cwd,
      });
    };

    const expected = (id: string): Row | null => {
      const session = manager.getSession(id);
      if (!session) return null;
      const pane = session.tmuxPane ? PANES.get(session.tmuxPane) : undefined;
      const git = internals.gitInfoCache.get(pane?.currentPath ?? session.cwd);
      return {
        pane: session.tmuxPane,
        target: pane?.target ?? null,
        branch: git?.info.branch ?? session.gitBranch,
        worktreeRoot: git?.info.worktreeRoot ?? null,
        status: session.status,
      };
    };
    const rowOf = (s: EnrichedSession): Row => ({
      pane: s.tmuxPane,
      target: s.tmuxTarget,
      branch: s.gitBranch,
      worktreeRoot: s.worktreeRoot,
      status: s.status,
    });

    // Every frame, init included, checked as it goes on the wire.
    const ops: string[] = [];
    const violations: string[] = [];
    const send = internals.sendFrame.bind(internals);
    internals.sendFrame = (controller, frame) => {
      const event = JSON.parse(frame.slice("data: ".length)) as SSEEvent;
      const rows =
        event.type === "init"
          ? event.sessions
          : event.type === "session_created" || event.type === "session_updated"
            ? [event.session]
            : [];
      for (const row of rows) {
        const want = expected(row.id);
        const got = rowOf(row);
        if (JSON.stringify(want) !== JSON.stringify(got)) {
          violations.push(
            `after op ${ops.length} (${ops.at(-1) ?? "start"}): ${event.type} ${row.id} sent ${JSON.stringify(got)}, state is ${JSON.stringify(want)}`,
          );
        }
      }
      send(controller, frame);
    };

    const clients: Awaited<ReturnType<typeof connect>>[] = [];
    const yieldOnce = () => new Promise((r) => setTimeout(r, 0));

    for (let step = 0; step < 40; step++) {
      const id = pick(IDS);
      const present = manager.getSession(id) !== undefined;
      const roll = next();
      if (roll < 0.14) {
        if (present) {
          ops.push(`remove ${id}`);
          manager.removeSession(id);
        } else {
          ops.push(`create ${id}`);
          manager.createSession(
            id,
            `/tmp/prop/logs/${id}.jsonl`,
            "claude",
            HOME_CWD,
          );
        }
      } else if (roll < 0.3 && present) {
        const status = pick(STATUSES);
        ops.push(`status ${id} ${status}`);
        manager.updateSession(id, { status });
      } else if (roll < 0.46 && present) {
        const pane = pick([...PANES.keys(), null]);
        ops.push(`move ${id} ${pane}`);
        manager.setTmuxPane(id, pane);
      } else if (roll < 0.66 && pending.length > 0) {
        const index = Math.floor(next() * pending.length);
        ops.push(`git answers ${pending[index]!.cwd}`);
        answer(index);
      } else if (roll < 0.72 && internals.gitInfoCache.size > 0) {
        const cwd = pick([...internals.gitInfoCache.keys()]);
        ops.push(`git cache expires ${cwd}`);
        internals.gitInfoCache.get(cwd)!.expiresAt = 0;
      } else if (roll < 0.8 && present) {
        const row = expected(id)!;
        const session = manager.getSession(id)!;
        const cwd = session.tmuxPane
          ? PANES.get(session.tmuxPane)!.currentPath
          : session.cwd;
        ops.push(`PR refresh ${cwd} ${row.branch}`);
        void internals.onBranchPRsChanged(cwd, row.branch ?? "");
      } else if (roll < 0.86 && clients.length < 2) {
        ops.push("connect");
        const client = await connect(internals);
        cleanups.push(client.close);
        clients.push(client);
      } else {
        ops.push("yield");
        await yieldOnce();
      }
    }

    // Let every git read land, including the refreshes that landing triggers.
    for (let round = 0; round < 50; round++) {
      while (pending.length > 0) answer(0);
      await yieldOnce();
      if (pending.length === 0) {
        await yieldOnce();
        if (pending.length === 0) break;
      }
    }
    await settle();

    const failures = [...violations];
    const want = Object.fromEntries(
      manager.getSessions().map((s) => [s.id, expected(s.id)]),
    );
    clients.forEach((client, n) => {
      const store = createTUIStore({ onPersistState: () => {} });
      for (const event of client.events) {
        dispatchSSEEvent(event, {
          onInit: (sessions) => store.actions.setSessions(sessions),
          onSessionCreated: (s) => store.actions.addSession(s),
          onSessionUpdated: (s) => store.actions.updateSession(s),
          onSessionRemoved: (rowId) => store.actions.removeSession(rowId),
          onConnectionStateChange: () => {},
          onError: () => {},
        });
      }
      const got = Object.fromEntries(
        store.state.sessions.map((s) => [s.id, rowOf(s)]),
      );
      const canonical = (rows: Record<string, unknown>) =>
        JSON.stringify(
          Object.entries(rows).sort(([a], [b]) => a.localeCompare(b)),
        );
      if (canonical(got) !== canonical(want)) {
        failures.push(
          `client ${n} ends with ${JSON.stringify(got)}, daemon has ${JSON.stringify(want)}`,
        );
      }
    });
    return { failures, ops };
  }

  it("never puts a mixed or older row on the wire, and every client converges", async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const { failures, ops } = await run(seed);
      if (failures.length > 0) {
        throw new Error(
          `seed ${seed} failed:\n${failures.slice(0, 5).join("\n")}\nops: ${ops.join("; ")}`,
        );
      }
      while (cleanups.length) await cleanups.pop()!();
    }
  }, 30_000);
});

describe("ordinary tmux sessions", () => {
  const pane = (
    paneId: string,
    sessionId: string,
    sessionName: string,
  ): TmuxPane => ({
    paneId,
    panePid: 1,
    sessionName,
    sessionId,
    windowIndex: 0,
    paneIndex: 0,
    target: `${sessionName}:0.0`,
    tty: null,
    startTime: null,
    windowActivity: null,
    paneTitle: "a title",
    currentCommand: "zsh",
    currentPath: "/tmp/ccmux-sse-ordinary",
  });
  type Scanned = {
    noteTmuxScan(panes: TmuxPane[], agentPaneIds: string[]): void;
  };
  const lists = (events: SSEEvent[]) =>
    events.flatMap((e) =>
      e.type === "init"
        ? [e.ordinaryTmuxSessions]
        : e.type === "ordinary_tmux_sessions"
          ? [e.sessions]
          : [],
    );

  it("sends the list on init, then only when it changes, names and ids alone", async () => {
    const { internals } = startDaemon();
    const server = internals as unknown as Scanned;
    const docs = pane("%1", "$1", "docs");
    const app = pane("%2", "$2", "app");
    server.noteTmuxScan([docs, app], ["%2"]);
    const client = await connect(internals);
    await client.waitFor(1);
    server.noteTmuxScan([docs, app], ["%2"]);
    // The agent in `app` has no row yet; its process alone keeps it out.
    server.noteTmuxScan([docs, app, pane("%3", "$3", "builds")], ["%2"]);
    await client.waitFor(2);
    await settle();
    expect(lists(client.events)).toEqual([
      [{ id: "$1", name: "docs" }],
      [
        { id: "$3", name: "builds" },
        { id: "$1", name: "docs" },
      ],
    ]);
    await client.close();
  });

  it("drops a session as soon as an agent is bound to one of its panes", () => {
    const { manager, internals } = startDaemon();
    const sent = recordBroadcasts(internals);
    (internals as unknown as Scanned).noteTmuxScan(
      [pane("%1", "$1", "docs")],
      [],
    );
    addRow(manager, "a", "/tmp/ccmux-sse-ordinary");
    manager.setTmuxPane("a", "%1");
    expect(lists(sent)).toEqual([[{ id: "$1", name: "docs" }], []]);
  });

  it("never lists a Claude invoke's own tmux session", () => {
    const { internals } = startDaemon();
    const sent = recordBroadcasts(internals);
    (internals as unknown as Scanned).noteTmuxScan(
      [pane("%1", "$1", `ccmux-invoke-inv_${"a".repeat(32)}`)],
      [],
    );
    expect(lists(sent)).toEqual([]);
  });
});
