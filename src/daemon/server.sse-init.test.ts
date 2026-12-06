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
import { afterEach, describe, expect, it } from "bun:test";
import { DaemonServer } from "./server";
import { SessionManager } from "./sessions";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";
import { BUILTIN_AGENTS } from "../lib/agents";
import { createTUIStore } from "../tui/store";
import { dispatchSSEEvent, type SSECallbacks } from "../tui/utils/sse";
import type { SSEEvent } from "../types";
import type { EnrichedSession } from "../types/session";

type Internals = {
  handleRequest(req: Request): Promise<Response>;
  broadcastEvent(event: SSEEvent): void;
  readGitInfo(cwd: string): Promise<unknown>;
  onBranchPRsChanged(cwd: string, branch: string): void;
  getPaneCache(): Map<string, unknown>;
  initPrefetchMs: number;
  sseClients: Map<string, unknown>;
};

/** git's answer in these tests: a repo rooted at the cwd, on `branch`. */
function gitAnswer(cwd: string, branch: string) {
  return { branch, isWorktree: false, mainRepoRoot: cwd, worktreeRoot: cwd };
}

/** One daemon process: its own manager and server, as after a restart. git
 *  answers at once for every cwd unless a test replaces `readGitInfo`, so
 *  nothing shells out. */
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
