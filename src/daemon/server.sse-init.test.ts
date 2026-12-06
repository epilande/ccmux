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
};

/** One daemon process: its own manager and server, as after a restart. The
 *  enrichment is stubbed so nothing shells out to git or tmux. */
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
  return { events, waitFor, close };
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
});
