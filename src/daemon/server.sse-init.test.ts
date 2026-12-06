/**
 * The `init` handshake on `GET /events`, across a daemon restart.
 *
 * `init` carries a snapshot that takes a while to enrich (git, PR lookups),
 * longest on a just-restarted daemon whose caches are cold, which is exactly
 * when every sidebar reconnects at once and the first scans are still
 * creating rows. A change broadcast while that enrichment runs must reach the
 * client AFTER the snapshot it postdates: the client replaces its whole list
 * on `init`, so a `session_created` delivered first is wiped by the older
 * snapshot and, because `session_updated` ignores an unknown id, never comes
 * back. A `session_removed` delivered first is undone the same way, leaving a
 * ghost row.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonServer } from "./server";
import { SessionManager } from "./sessions";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";
import { BUILTIN_AGENTS } from "../lib/agents";
import { createTUIStore } from "../tui/store";
import { dispatchSSEEvent, type SSECallbacks } from "../tui/utils/sse";
import { mockEnrichedSession } from "../tui/components/test-helpers";
import type { SSEEvent } from "../types";
import type { EnrichedSession, Session } from "../types/session";

type Internals = {
  handleRequest(req: Request): Promise<Response>;
  enrichSession(session: Readonly<Session>): Promise<EnrichedSession>;
  enrichSessions(sessions: Session[]): Promise<EnrichedSession[]>;
  broadcastEvent(event: SSEEvent): void;
  readGitInfo(cwd: string, signal: AbortSignal): Promise<unknown>;
  getGitInfo(cwd: string): Promise<unknown>;
  requireGitInfo(cwd: string): Promise<{ ok: boolean }>;
  onBranchPRsChanged(cwd: string, branch: string): Promise<void>;
  getPaneCache(): Map<string, unknown>;
  gitInfoTimeoutMs: number;
  initBacklogLimit: number;
  sseClients: Map<string, unknown>;
};

/** One daemon process: its own manager and server, as after a restart. The
 *  enrichment is stubbed so nothing shells out to git or tmux, unless a test
 *  asks for the real one (and stubs the git read underneath it instead). */
function startDaemon({ realEnrich = false } = {}) {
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
  if (realEnrich) return { manager, internals };
  internals.enrichSession = async (s) =>
    mockEnrichedSession({
      id: s.id,
      nativeSessionId: s.id,
      logPath: s.logPath,
      project: s.project,
    });
  return { manager, internals };
}

/** A visible row: a native session with a transcript, no pane needed. */
function addRow(manager: SessionManager, id: string): void {
  manager.createSession(id, `/tmp/ccmux-sse-init/${id}.jsonl`);
}

/** Let the session manager's async `change` fan-out finish, so a row created
 *  before a connect is broadcast before it rather than into its window. */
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

/** Hold `init`'s enrichment open until the returned release is called. */
function holdInit(internals: Internals): () => void {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const enrichSessions = internals.enrichSessions.bind(internals);
  internals.enrichSessions = async (sessions) => {
    await gate;
    return enrichSessions(sessions);
  };
  return release;
}

/** Record every broadcast, so a test can wait until one has actually gone
 *  out (the session manager's `change` fan-out is async). */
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
    return {
      branch: cwd === paneA.currentPath ? "old" : "new",
      isWorktree: false,
      mainRepoRoot: cwd,
      worktreeRoot: cwd,
    };
  };
  return { paneA, paneB, panes, releaseA };
}

/** What a sidebar shows for one row, after `init` and everything replayed. */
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

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("GET /events init ordering across a daemon restart", () => {
  it("delivers changes made while init is enriching after init, so no row is dropped or left behind", async () => {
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

    // The restarted daemon. Its boot scan has found `steady` and a row that
    // is about to end; `late` is still undiscovered when the sidebar
    // reconnects.
    const after = startDaemon();
    addRow(after.manager, "steady");
    addRow(after.manager, "ending");
    await settle();

    // Hold the init snapshot's enrichment open, the way a cold git/PR cache
    // does, until the scan's changes have actually been broadcast.
    let releaseInit!: () => void;
    const initGate = new Promise<void>((r) => (releaseInit = r));
    const enrichSessions = after.internals.enrichSessions.bind(after.internals);
    after.internals.enrichSessions = async (sessions) => {
      await initGate;
      return enrichSessions(sessions);
    };
    const broadcast = after.internals.broadcastEvent.bind(after.internals);
    const broadcasted: SSEEvent["type"][] = [];
    after.internals.broadcastEvent = (event) => {
      broadcasted.push(event.type);
      broadcast(event);
    };

    const second = await connect(after.internals);
    cleanups.push(second.close);

    // The scan, mid-init: `late` is discovered and `ending` goes away.
    addRow(after.manager, "late");
    after.manager.removeSession("ending");
    const deadline = Date.now() + 2_000;
    while (
      !(
        broadcasted.includes("session_created") &&
        broadcasted.includes("session_removed")
      ) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(broadcasted).toContain("session_created");
    expect(broadcasted).toContain("session_removed");

    // A heartbeat is not held: it reaches the client while init is still
    // enriching, so a slow enrichment cannot idle the connection out.
    after.internals.broadcastEvent({
      type: "heartbeat",
      timestamp: "2024-01-15T12:00:00Z",
    });
    expect((await second.waitFor(1)).map((e) => e.type)).toEqual(["heartbeat"]);

    releaseInit();
    const changes = broadcasted.filter((type) => type !== "heartbeat");
    const events = (await second.waitFor(2 + changes.length)).slice(1);
    // `init` first, then every change the scan made, in broadcast order.
    expect(events.map((e) => e.type)).toEqual(["init", ...changes]);

    view.apply(events);
    expect(view.rows()).toEqual(["late", "steady"]);
  });
  it("drops a create whose row was removed while the create was still enriching, so init is not followed by a ghost", async () => {
    const view = sidebar();
    const daemon = startDaemon();
    addRow(daemon.manager, "steady");
    await settle();

    // `flash`'s own create enrichment is held across its removal: the
    // removal has no await, so it is broadcast first.
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => (releaseCreate = r));
    const enrich = daemon.internals.enrichSession.bind(daemon.internals);
    daemon.internals.enrichSession = async (s) => {
      if (s.id === "flash") await createGate;
      return enrich(s);
    };
    const releaseInit = holdInit(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);

    const client = await connect(daemon.internals);
    cleanups.push(client.close);

    addRow(daemon.manager, "flash");
    daemon.manager.removeSession("flash");
    await until(() => sent.some((e) => e.type === "session_removed"));
    releaseCreate();
    await settle();
    releaseInit();
    await client.waitFor(2);
    await settle();

    // The snapshot never had `flash`; its removal is harmless after init,
    // and its stale create must not follow it.
    expect(client.events.map((e) => e.type)).toEqual([
      "init",
      "session_removed",
    ]);
    view.apply(client.events);
    expect(view.rows()).toEqual(["steady"]);
  });

  it("still delivers a row that was removed and created again while its first create was enriching", async () => {
    const view = sidebar();
    const daemon = startDaemon();
    addRow(daemon.manager, "steady");
    await settle();

    // Only the FIRST incarnation's create enrichment is held.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => (releaseFirst = r));
    let flashCalls = 0;
    const enrich = daemon.internals.enrichSession.bind(daemon.internals);
    daemon.internals.enrichSession = async (s) => {
      if (s.id === "flash" && ++flashCalls === 1) await firstGate;
      return enrich(s);
    };
    const releaseInit = holdInit(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);

    const client = await connect(daemon.internals);
    cleanups.push(client.close);

    addRow(daemon.manager, "flash");
    daemon.manager.removeSession("flash");
    addRow(daemon.manager, "flash");
    await until(() => sent.some((e) => e.type === "session_created"));
    releaseFirst();
    await settle();
    releaseInit();
    await client.waitFor(3);
    await settle();

    // One create, the new incarnation's; the stale first one is dropped.
    expect(client.events.map((e) => e.type)).toEqual([
      "init",
      "session_removed",
      "session_created",
    ]);
    view.apply(client.events);
    expect(view.rows()).toEqual(["flash", "steady"]);
  });

  it("sends init without git facts when git never answers, instead of holding it forever", async () => {
    const daemon = startDaemon({ realEnrich: true });
    daemon.internals.gitInfoTimeoutMs = 50;
    const signals: AbortSignal[] = [];
    daemon.internals.readGitInfo = (_cwd, signal) => {
      signals.push(signal);
      // A git that never exits. Like the real read, this one lets go once
      // the deadline aborts it, a moment after rather than in the same tick.
      return new Promise((_, reject) =>
        signal.addEventListener(
          "abort",
          () => setTimeout(() => reject(new Error("git read aborted")), 0),
          { once: true },
        ),
      );
    };
    addRow(daemon.manager, "steady");
    await settle();

    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    const [init] = await client.waitFor(1);

    expect(init?.type).toBe("init");
    if (init?.type !== "init") return;
    expect(init.sessions.map((s) => s.id)).toEqual(["steady"]);
    expect(init.sessions[0]?.gitBranch).toBeNull();
    // The stuck read was told to give up (the real one kills its git).
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);

    // The fallback is cached like any other answer, so the next event for
    // this cwd does not wait out the timeout again.
    const reads = signals.length;
    const second = await connect(daemon.internals);
    cleanups.push(second.close);
    expect((await second.waitFor(1))[0]?.type).toBe("init");
    expect(signals.length).toBe(reads);
  });

  // A real git, through a wrapper whose child inherits its stdout and
  // outlives it, which is what an fsmonitor or credential helper does. Killing
  // git does not close that pipe, so a read still waiting on it would hold a
  // reader per lookup until the child exits, and a decision path that asks
  // git again after a timeout would add one every time.
  it("lets go of a timed-out git's stdout before asking git again", async () => {
    const bin = mkdtempSync(join(tmpdir(), "ccmux-git-stall-"));
    const pids = join(bin, "pids");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nsleep 3 &\necho $! >> "${pids}"\nwait\n`,
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    const daemon = startDaemon({ realEnrich: true });
    daemon.internals.gitInfoTimeoutMs = 60;
    const read = daemon.internals.readGitInfo.bind(daemon.internals);
    let reading = 0;
    daemon.internals.readGitInfo = async (cwd, signal) => {
      reading++;
      try {
        return await read(cwd, signal);
      } finally {
        reading--;
      }
    };
    try {
      const started = Date.now();
      await daemon.internals.getGitInfo(bin);
      const outstanding = [reading];
      for (let retry = 0; retry < 3; retry++) {
        expect((await daemon.internals.requireGitInfo(bin)).ok).toBe(false);
        outstanding.push(reading);
      }
      expect(outstanding).toEqual([0, 0, 0, 0]);
      // Each one gave up at its deadline, not when the child let go.
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      process.env.PATH = path;
      // Absent if the stub never ran, which must not mask the real failure.
      const children = existsSync(pids) ? readFileSync(pids, "utf8") : "";
      for (const pid of children.split("\n")) {
        if (!pid) continue;
        try {
          process.kill(Number(pid));
        } catch {
          // Already gone.
        }
      }
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("ends the stream of a client whose init backlog overflows, so it reconnects instead of buffering without bound", async () => {
    const daemon = startDaemon();
    daemon.internals.initBacklogLimit = 3;
    addRow(daemon.manager, "steady");
    await settle();
    const releaseInit = holdInit(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);

    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    expect(daemon.internals.sseClients.size).toBe(1);

    // Heartbeats are not backlog: they never count toward the limit.
    for (let i = 0; i < 5; i++) {
      daemon.internals.broadcastEvent({
        type: "heartbeat",
        timestamp: "2024-01-15T12:00:00Z",
      });
    }
    for (const id of ["a", "b", "c"]) addRow(daemon.manager, id);
    await until(
      () => sent.filter((e) => e.type === "session_created").length === 3,
    );
    expect(daemon.internals.sseClients.size).toBe(1);

    addRow(daemon.manager, "d");
    await until(() => daemon.internals.sseClients.size === 0);
    await client.ended;

    // Nothing is written once init lands for a client that is gone.
    const before = client.events.length;
    releaseInit();
    await settle();
    expect(client.events.length).toBe(before);
    expect(client.events.every((e) => e.type === "heartbeat")).toBe(true);
  });
  it("drops an update whose row moved to another pane while it was enriching", async () => {
    const daemon = startDaemon({ realEnrich: true });
    const { paneB, releaseA } = twoPanes(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);
    addRow(daemon.manager, "moving");
    await settle();

    // Bound to A (its git read held), then to B, whose update lands first.
    daemon.manager.setTmuxPane("moving", "%1");
    daemon.manager.setTmuxPane("moving", "%2");
    await until(() =>
      sent.some(
        (e) =>
          e.type === "session_updated" && e.session.tmuxTarget === paneB.target,
      ),
    );

    const releaseInit = holdInit(daemon.internals);
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    releaseA();
    await settle();
    releaseInit();
    await client.waitFor(1);
    await settle();

    // A's late result is older than B's: it is not sent at all.
    expect(
      sent.some(
        (e) =>
          e.type === "session_updated" && e.session.tmuxTarget === "work:a.0",
      ),
    ).toBe(false);
    expect(client.events.map((e) => e.type)).toEqual(["init"]);
    expect(shownRow(client.events, "moving")).toEqual({
      pane: "%2",
      target: "work:b.0",
      branch: "new",
    });
  });

  it("does not replay a result its init snapshot already superseded", async () => {
    const daemon = startDaemon({ realEnrich: true });
    const { paneB, panes, releaseA } = twoPanes(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);
    addRow(daemon.manager, "row");
    await settle();

    // Bound to pane A, whose git read is held; then the pane itself moves
    // to B's directory. Nothing about the SESSION changes, so no event says
    // the held result is stale, but the snapshot taken next reads B.
    daemon.manager.setTmuxPane("row", "%1");
    panes.set("%1", { ...paneB, paneId: "%1" });

    const releaseInit = holdInit(daemon.internals);
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    releaseA();
    await until(() =>
      sent.some(
        (e) => e.type === "session_updated" && e.session.gitBranch === "old",
      ),
    );
    releaseInit();
    await client.waitFor(1);
    await settle();

    // Live clients get it (it is the row's latest event); this client's
    // snapshot is newer, so it is not replayed after it.
    expect(client.events.map((e) => e.type)).toEqual(["init"]);
    expect(shownRow(client.events, "row")).toEqual({
      pane: "%1",
      target: "work:b.0",
      branch: "new",
    });
  });

  // The same held result, landing once the client is live instead of while
  // its `init` is pending: one rule decides both, so it is not sent here
  // either. A client whose snapshot predates the result still gets it, since
  // it is newer than anything that client has seen.
  it("does not send a result its snapshot superseded to a client that already has init", async () => {
    const daemon = startDaemon({ realEnrich: true });
    const { paneB, panes, releaseA } = twoPanes(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);
    addRow(daemon.manager, "row");
    await settle();
    const older = await connect(daemon.internals);
    cleanups.push(older.close);
    await older.waitFor(1);

    daemon.manager.setTmuxPane("row", "%1");
    panes.set("%1", { ...paneB, paneId: "%1" });

    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);
    expect(shownRow(client.events, "row")?.branch).toBe("new");
    releaseA();
    await until(() =>
      sent.some(
        (e) => e.type === "session_updated" && e.session.gitBranch === "old",
      ),
    );
    await settle();

    expect(client.events.map((e) => e.type)).toEqual(["init"]);
    expect(shownRow(client.events, "row")).toEqual({
      pane: "%1",
      target: "work:b.0",
      branch: "new",
    });
    expect(shownRow(older.events, "row")).toEqual({
      pane: "%1",
      target: "work:a.0",
      branch: "old",
    });
  });

  it("does not count a frame it will never replay toward a waiting client's backlog", async () => {
    const daemon = startDaemon({ realEnrich: true });
    daemon.internals.initBacklogLimit = 1;
    const { paneB, panes, releaseA } = twoPanes(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);
    addRow(daemon.manager, "row");
    addRow(daemon.manager, "other");
    await settle();

    daemon.manager.setTmuxPane("row", "%1");
    panes.set("%1", { ...paneB, paneId: "%1" });
    const releaseInit = holdInit(daemon.internals);
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    releaseA();
    await until(() =>
      sent.some(
        (e) => e.type === "session_updated" && e.session.gitBranch === "old",
      ),
    );
    // The one change this client will replay fills its backlog exactly.
    daemon.manager.updateSession("other", { status: "working" });
    await until(() =>
      sent.some(
        (e) => e.type === "session_updated" && e.session.id === "other",
      ),
    );
    expect(daemon.internals.sseClients.size).toBe(1);

    releaseInit();
    await client.waitFor(2);
    await settle();
    expect(
      client.events.map((e) => ("session" in e ? e.session.id : e.type)),
    ).toEqual(["init", "other"]);
  });

  // A PR refresh is the one frame that does not take its row's stamp when
  // its enrichment starts (it may end up sending nothing). Once it goes out,
  // though, an older result for the row must not follow it to live clients.
  it("drops a result older than a PR refresh that already went out for its row", async () => {
    const daemon = startDaemon({ realEnrich: true });
    const { paneB, panes, releaseA } = twoPanes(daemon.internals);
    const sent = recordBroadcasts(daemon.internals);
    addRow(daemon.manager, "row");
    await settle();
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);

    // An update enriching against pane A (its git read held); the pane then
    // moves to B's directory with no session event, and a PR change for B
    // refreshes the row before A's read returns.
    daemon.manager.setTmuxPane("row", "%1");
    panes.set("%1", { ...paneB, paneId: "%1" });
    await daemon.internals.onBranchPRsChanged(paneB.currentPath, "new");
    expect(
      sent.some(
        (e) => e.type === "session_updated" && e.session.gitBranch === "new",
      ),
    ).toBe(true);
    releaseA();
    await settle();
    await settle();

    expect(
      sent.some(
        (e) => e.type === "session_updated" && e.session.gitBranch === "old",
      ),
    ).toBe(false);
    expect(shownRow(client.events, "row")).toEqual({
      pane: "%1",
      target: "work:b.0",
      branch: "new",
    });
  });

  it("introduces a row with its update when that update overtakes the row's create", async () => {
    const view = sidebar();
    const daemon = startDaemon();
    addRow(daemon.manager, "steady");
    await settle();
    const client = await connect(daemon.internals);
    cleanups.push(client.close);
    await client.waitFor(1);

    // The create's enrichment is held; the update that follows is not.
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => (releaseCreate = r));
    let lateCalls = 0;
    const enrich = daemon.internals.enrichSession.bind(daemon.internals);
    daemon.internals.enrichSession = async (s) => {
      if (s.id === "late" && ++lateCalls === 1) await createGate;
      return enrich(s);
    };
    const sent = recordBroadcasts(daemon.internals);
    addRow(daemon.manager, "late");
    daemon.manager.updateSession("late", { status: "working" });
    await until(() =>
      sent.some((e) => "session" in e && e.session.id === "late"),
    );
    releaseCreate();
    await settle();

    const forLate = client.events
      .slice(1)
      .filter((e) => "session" in e && e.session.id === "late");
    // One frame, and a create: the client has never seen this row, so an
    // update for it would be ignored, and the held create is now stale.
    expect(forLate.map((e) => e.type)).toEqual(["session_created"]);
    view.apply(client.events);
    expect(view.rows()).toEqual(["late", "steady"]);
  });
});
