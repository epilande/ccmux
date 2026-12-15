/**
 * `POST /sessions/:id/interrupt`: the gates the daemon re-checks against its
 * own state before typing an agent's interrupt keys into a pane, the keys it
 * types per agent, and the interrupt tag that keeps a double-tap from
 * reaching an idle composer. Every pane effect is injected through
 * `PaneSendDeps`, so nothing here touches tmux.
 */

import { describe, it, expect, mock } from "bun:test";
import { DaemonServer } from "./server";
import { SessionManager } from "./sessions";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";
import { BUILTIN_AGENTS } from "../lib/agents";
import type { AgentDef } from "../lib/agents";
import { INTERRUPT_RESCAN_MS, INTERRUPT_TAG_TTL_MS } from "../lib/interrupt";
import type { SessionStatus, TmuxPane } from "../types/session";
import type { KeySendOutcome } from "./pane-io";
import { OPENCODE_SIDEBAR_IDLE } from "./opencode-pane-test-captures";

type Internals = {
  handleInterruptSession(
    sessionId: string,
    headers: Record<string, string>,
  ): Promise<Response>;
};

type Body = {
  success?: boolean;
  keys?: string[];
  reason?: string;
  error?: string;
};

const LOG_PATH = "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl";

/** OpenCode's footer while a turn runs: what lets its second Escape go. */
const OPENCODE_WORKING = "  ⬝⬝⬝■■■■  esc interrupt";
/** OpenCode's footer once its first Escape has armed the interrupt. */
const OPENCODE_ARMED = "  ⬝⬝⬝■■■■  esc again to interrupt";
/** Claude in vim INSERT mid-turn, and after the prelude Escape left it. */
const CLAUDE_INSERT = "answer...\n────────────\n❯ \n────────────\n  -- INSERT -- ⏵⏵ auto mode on\n";
/** Claude's idle composer in vim NORMAL mode, the turn's summary above it. */
const CLAUDE_NORMAL_IDLE =
  "answer.\n✻ Baked for 1s\n────────────\n❯ \n────────────\n  -- NORMAL -- ⏵⏵ auto mode on\n";
const CLAUDE_NORMAL_WORKING =
  "answer...\n────────────\n❯ \n────────────\n  ⏵⏵ auto mode on · esc to interrupt\n";

function pane(paneId: string, sessionName = "main"): TmuxPane {
  return {
    paneId,
    panePid: 1,
    sessionName,
    windowIndex: 0,
    paneIndex: 0,
    target: `${sessionName}:0.0`,
    tty: null,
    startTime: null,
    windowActivity: null,
    paneTitle: null,
    currentCommand: null,
    currentPath: null,
  };
}

function createServer(
  options: {
    agents?: AgentDef[];
    foreground?: string | null;
    capture?: string;
    send?: KeySendOutcome;
  } = {},
) {
  const agents = options.agents ?? BUILTIN_AGENTS;
  let now = 1_000_000;
  const manager = new SessionManager(() => now);
  const requestScanSoon = mock((_delayMs: number) => {});
  const paneCache = new Map<string, TmuxPane>();
  const sent: { pane: string; key: string; at: number }[] = [];
  const sendKeyToPane = mock(
    async (paneId: string, key: string): Promise<KeySendOutcome> => {
      sent.push({ pane: paneId, key, at: performance.now() });
      return options.send ?? "sent";
    },
  );
  const capturePane = mock(async () => options.capture ?? "");
  const getPaneCommand = mock(async () =>
    options.foreground === undefined ? "claude" : options.foreground,
  );
  const server = new DaemonServer(
    manager,
    () => paneCache,
    (agentType: string) => agents.find((a) => a.name === agentType),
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
      getPaneCommand,
      capturePane,
      sendKeyToPane,
    },
    null,
    null,
    undefined,
    requestScanSoon,
  );
  const internals = server as unknown as Internals;

  /** A row of `agentType` on pane `%5` in `status`. */
  function addSession(
    id: string,
    agentType: string,
    status: SessionStatus,
    paneId: string | null = "%5",
  ) {
    manager.createSession(id, LOG_PATH, agentType);
    if (paneId) {
      manager.setTmuxPane(id, paneId);
      if (!paneCache.has(paneId)) paneCache.set(paneId, pane(paneId));
    }
    manager.updateSession(id, { status });
  }

  async function interrupt(id: string) {
    const response = await internals.handleInterruptSession(id, {});
    return { status: response.status, body: (await response.json()) as Body };
  }

  return {
    manager,
    paneCache,
    sent,
    capturePane,
    getPaneCommand,
    sendKeyToPane,
    requestScanSoon,
    addSession,
    interrupt,
    advance: (ms: number) => (now += ms),
  };
}

describe("POST /sessions/:id/interrupt: keys per agent", () => {
  it.each([
    ["claude", ["Escape"]],
    ["codex", ["Escape"]],
    ["cursor", ["C-c"]],
    ["opencode", ["Escape", "Escape"]],
    ["pi", ["Escape"]],
    ["omp", ["Escape"]],
    ["antigravity", ["Escape"]],
    ["gemini", ["Escape"]],
    ["copilot", ["C-c"]],
  ])("types %s's keys into its own pane", async (agentType, keys) => {
    const { addSession, interrupt, sent } = createServer({
      foreground: agentType,
      capture: agentType === "opencode" ? OPENCODE_WORKING : "",
    });
    addSession("s1", agentType, "working");

    const { status, body } = await interrupt("s1");

    expect(status).toBe(200);
    expect(body).toEqual({ success: true, keys });
    expect(sent.map((s) => s.key)).toEqual(keys);
    expect(sent.every((s) => s.pane === "%5")).toBe(true);
  });

  it("spaces two keys apart, so OpenCode counts two presses", async () => {
    const { addSession, interrupt, sent } = createServer({
      foreground: "opencode",
      capture: OPENCODE_ARMED,
    });
    addSession("s1", "opencode", "working");

    await interrupt("s1");

    expect(sent).toHaveLength(2);
    expect(sent[1]!.at - sent[0]!.at).toBeGreaterThanOrEqual(100);
  });

  it("sends Claude's prelude Escape first when vim mode is in INSERT", async () => {
    const { addSession, interrupt, sent, capturePane } = createServer();
    capturePane.mockImplementation(async () =>
      sent.length === 0 ? CLAUDE_INSERT : CLAUDE_NORMAL_WORKING,
    );
    addSession("s1", "claude", "working");

    const { body } = await interrupt("s1");

    expect(capturePane).toHaveBeenCalled();
    expect(body.keys).toEqual(["Escape", "Escape"]);
    expect(sent.map((s) => s.key)).toEqual(["Escape", "Escape"]);
  });

  it("sends Claude one Escape outside INSERT", async () => {
    const { addSession, interrupt, sent } = createServer({
      capture: "answer...\n❯ \n  ⏵⏵ auto mode on · esc to interrupt\n",
    });
    addSession("s1", "claude", "working");

    await interrupt("s1");

    expect(sent.map((s) => s.key)).toEqual(["Escape"]);
  });

  it("takes no capture for an agent without a prelude", async () => {
    const { addSession, interrupt, capturePane } = createServer({
      foreground: "codex",
    });
    addSession("s1", "codex", "working");

    await interrupt("s1");

    expect(capturePane).not.toHaveBeenCalled();
  });

  it("uses a configured override's keys", async () => {
    const codex = BUILTIN_AGENTS.find((a) => a.name === "codex")!;
    const { addSession, interrupt, sent } = createServer({
      agents: [{ ...codex, interrupt: { keys: ["C-c"] } }],
      foreground: "codex",
    });
    addSession("s1", "codex", "working");

    await interrupt("s1");

    expect(sent.map((s) => s.key)).toEqual(["C-c"]);
  });
});

describe("POST /sessions/:id/interrupt: refusals", () => {
  it("404s an unknown session", async () => {
    const { interrupt, sent } = createServer();
    const { status, body } = await interrupt("nope");
    expect(status).toBe(404);
    expect(body.reason).toBe("not-found");
    expect(sent).toHaveLength(0);
  });

  it.each(["idle", "waiting"] as const)(
    "refuses a %s session: Escape there is a Deny or a cleared draft",
    async (state) => {
      const { addSession, interrupt, sent } = createServer();
      addSession("s1", "claude", state);
      const { status, body } = await interrupt("s1");
      expect(status).toBe(409);
      expect(body.reason).toBe("not-working");
      expect(sent).toHaveLength(0);
    },
  );

  it("refuses a session with no pane", async () => {
    const { addSession, interrupt, sent } = createServer();
    addSession("s1", "claude", "working", null);
    const { status, body } = await interrupt("s1");
    expect(status).toBe(400);
    expect(body.reason).toBe("no-pane");
    expect(sent).toHaveLength(0);
  });

  it("refuses a background row, even one carrying a pane id", async () => {
    const { manager, interrupt, sent } = createServer();
    manager.createBackgroundSession({
      daemonShort: "bg1",
      pid: null,
      cwd: "/tmp",
      logPath: null,
      version: null,
      status: "working",
      attentionType: null,
      pendingTool: null,
      lastPrompt: null,
      lastActivityAt: null,
    });
    // Defense in depth: the background mode alone refuses, pane or not.
    manager.setTmuxPane("bg1", "%5");
    const { status, body } = await interrupt("bg1");
    expect(status).toBe(400);
    expect(body.reason).toBe("no-pane");
    expect(sent).toHaveLength(0);
  });

  it("refuses an invoke-driven row instead of interrupting its run", async () => {
    const { addSession, paneCache, interrupt, sent } = createServer();
    paneCache.set("%9", pane("%9", "ccmux-invoke-inv_abcd1234"));
    addSession("s1", "claude", "working", "%9");
    const { status, body } = await interrupt("s1");
    expect(status).toBe(409);
    expect(body.reason).toBe("invoke");
    expect(sent).toHaveLength(0);
  });

  it("refuses an agent with no interrupt keys", async () => {
    const claude = BUILTIN_AGENTS.find((a) => a.name === "claude")!;
    const { addSession, interrupt, sent } = createServer({
      agents: [{ ...claude, interrupt: undefined }],
    });
    addSession("s1", "claude", "working");
    const { status, body } = await interrupt("s1");
    expect(status).toBe(400);
    expect(body.reason).toBe("no-interrupt-key");
    expect(sent).toHaveLength(0);
  });

  it.each([["zsh"], [null]])(
    "refuses a pane whose foreground is %p, failing closed",
    async (foreground) => {
      const { addSession, interrupt, sent } = createServer({ foreground });
      addSession("s1", "claude", "working");
      const { status, body } = await interrupt("s1");
      expect(status).toBe(409);
      expect(body.reason).toBe("not-at-agent");
      expect(sent).toHaveLength(0);
    },
  );

  it("re-reads the status after its awaits, so a turn that ended meanwhile gets nothing", async () => {
    const { addSession, manager, capturePane, interrupt, sent } = createServer({
      capture: "  -- INSERT --",
    });
    addSession("s1", "claude", "working");
    // The turn ends while the daemon captures the pane for Claude's prelude.
    capturePane.mockImplementation(async () => {
      manager.updateSession("s1", { status: "idle" });
      return "  -- INSERT --";
    });

    const { status, body } = await interrupt("s1");

    expect(status).toBe(409);
    expect(body.reason).toBe("not-working");
    expect(sent).toHaveLength(0);
  });

  it("reports a failed send", async () => {
    const { addSession, interrupt } = createServer({ send: "not-sent" });
    addSession("s1", "claude", "working");
    const { status, body } = await interrupt("s1");
    expect(status).toBe(500);
    expect(body.reason).toBe("send-failed");
  });
});

describe("POST /sessions/:id/interrupt: the interrupt tag", () => {
  it("tags the session and asks for a scan once the keys are typed", async () => {
    const { addSession, manager, interrupt, requestScanSoon } = createServer();
    addSession("s1", "claude", "working");

    expect((await interrupt("s1")).status).toBe(200);

    expect(manager.isInterruptPending("s1")).toBe(true);
    expect(manager.isInterruptAttributed("s1")).toBe(true);
    expect(requestScanSoon).toHaveBeenCalledWith(INTERRUPT_RESCAN_MS);
  });

  it("refuses a second interrupt while the row is tagged", async () => {
    const { addSession, interrupt, sent, advance } = createServer();
    addSession("s1", "claude", "working");

    expect((await interrupt("s1")).status).toBe(200);
    // The row still reads working: the agent's next marker has not landed.
    advance(INTERRUPT_TAG_TTL_MS - 1);
    const second = await interrupt("s1");

    expect(second.status).toBe(429);
    expect(second.body.reason).toBe("cooldown");
    expect(sent).toHaveLength(1);
  });

  it("takes the next interrupt once the tag has expired", async () => {
    const { addSession, interrupt, sent, advance } = createServer();
    addSession("s1", "claude", "working");

    await interrupt("s1");
    advance(INTERRUPT_TAG_TTL_MS);
    expect((await interrupt("s1")).status).toBe(200);
    expect(sent).toHaveLength(2);
  });

  it("is consumed by the row's drop to idle, so the next turn can be stopped at once", async () => {
    const { addSession, manager, interrupt, sent } = createServer();
    addSession("s1", "claude", "working");

    await interrupt("s1");
    manager.updateSession("s1", { status: "idle" });
    expect(manager.getSession("s1")?.endReason).toBe("interrupted");
    expect((await interrupt("s1")).body.reason).toBe("not-working");

    manager.updateSession("s1", { status: "working" });
    expect((await interrupt("s1")).status).toBe(200);
    expect(sent).toHaveLength(2);
  });

  it("is withdrawn when the only key definitely never left, so a finish still notifies", async () => {
    const { addSession, manager, interrupt, sendKeyToPane, sent } =
      createServer({ send: "not-sent" });
    addSession("s1", "claude", "working");

    expect((await interrupt("s1")).body.reason).toBe("send-failed");
    expect(manager.isInterruptPending("s1")).toBe(false);
    // A natural finish now is a finish.
    manager.updateSession("s1", { status: "idle" });
    expect(manager.getSession("s1")?.endReason ?? null).toBeNull();
    // And a retry on the next turn is not refused.
    manager.updateSession("s1", { status: "working" });
    sendKeyToPane.mockImplementation(async (paneId: string, key: string) => {
      sent.push({ pane: paneId, key, at: performance.now() });
      return "sent";
    });
    expect((await interrupt("s1")).status).toBe(200);
  });

  it("keeps only the guard when the stopping key failed after an earlier one landed", async () => {
    const { addSession, manager, interrupt, sendKeyToPane, sent } =
      createServer({ foreground: "opencode", capture: OPENCODE_ARMED });
    addSession("s1", "opencode", "working");
    sendKeyToPane.mockImplementation(async (paneId: string, key: string) => {
      sent.push({ pane: paneId, key, at: performance.now() });
      return sent.length === 1 ? "sent" : "not-sent";
    });

    expect((await interrupt("s1")).body.reason).toBe("send-failed");
    expect(manager.isInterruptPending("s1")).toBe(true);
    expect(manager.isInterruptAttributed("s1")).toBe(false);
    expect((await interrupt("s1")).body.reason).toBe("cooldown");
  });

  // The review's probe: the row idled while the stopping key was on its
  // way, and tmux then said it never left. That idle is the turn's finish.
  it("reads an idle that came in while a failed stopping key was on its way as a finish", async () => {
    const { addSession, manager, interrupt, sendKeyToPane } = createServer();
    addSession("s1", "claude", "working");
    sendKeyToPane.mockImplementation(async () => {
      manager.updateSession("s1", { status: "idle" });
      return "not-sent";
    });

    expect((await interrupt("s1")).status).toBe(500);
    expect(manager.getSession("s1")?.status).toBe("idle");
    expect(manager.getSession("s1")?.endReason ?? null).toBeNull();
  });

  it("still reads an idle that came in while the stopping key landed as the stop", async () => {
    const { addSession, manager, interrupt, sendKeyToPane } = createServer();
    addSession("s1", "claude", "working");
    sendKeyToPane.mockImplementation(async () => {
      manager.updateSession("s1", { status: "idle" });
      return "sent";
    });

    expect((await interrupt("s1")).status).toBe(200);
    expect(manager.getSession("s1")?.endReason).toBe("interrupted");
  });

  it("releases what the session held when the send throws", async () => {
    const { addSession, manager, interrupt, sendKeyToPane } = createServer();
    addSession("s1", "claude", "working");
    sendKeyToPane.mockImplementation(async () => {
      manager.updateSession("s1", { status: "idle" });
      throw new Error("spawn exploded");
    });

    await expect(interrupt("s1")).rejects.toThrow("spawn exploded");
    expect(manager.getSession("s1")?.status).toBe("idle");
  });

  it("is kept whole when a key's fate is unknown: it may have landed", async () => {
    const { addSession, manager, interrupt, requestScanSoon } = createServer({
      send: "unknown",
    });
    addSession("s1", "claude", "working");

    expect((await interrupt("s1")).body.reason).toBe("send-failed");
    expect(manager.isInterruptAttributed("s1")).toBe(true);
    expect((await interrupt("s1")).body.reason).toBe("cooldown");
    expect(requestScanSoon).toHaveBeenCalledTimes(1);
  });

  it("is dropped by a new prompt though the row never went idle, so that turn can be stopped", async () => {
    // An early Claude stop writes no record; the next prompt lands before
    // the scan that would idle the row.
    const { addSession, manager, interrupt, sent } = createServer();
    addSession("s1", "claude", "working");

    expect((await interrupt("s1")).status).toBe(200);
    // Sent after the tag (the manager's clock), before the next press.
    manager.updateSession("s1", { lastUserInputAt: new Date().toISOString() });

    expect(manager.isInterruptPending("s1")).toBe(false);
    expect((await interrupt("s1")).status).toBe(200);
    expect(sent).toHaveLength(2);
  });

  it("is per session: another row is not held back", async () => {
    const { addSession, interrupt, sent } = createServer();
    addSession("s1", "claude", "working", "%5");
    addSession("s2", "claude", "working", "%6");

    expect((await interrupt("s1")).status).toBe(200);
    expect((await interrupt("s2")).status).toBe(200);
    expect(sent.map((s) => s.pane)).toEqual(["%5", "%6"]);
  });

  it("lets only one of two racing requests through", async () => {
    const { addSession, interrupt, sent } = createServer();
    addSession("s1", "claude", "working");

    const [a, b] = await Promise.all([interrupt("s1"), interrupt("s1")]);

    expect([a.status, b.status].sort()).toEqual([200, 429]);
    expect(sent).toHaveLength(1);
  });

  it("sets no tag when nothing was typed, so the next press can retry", async () => {
    let foreground: string | null = "zsh";
    const { addSession, manager, interrupt, getPaneCommand, sent, requestScanSoon } =
      createServer();
    getPaneCommand.mockImplementation(async () => foreground);
    addSession("s1", "claude", "working");

    expect((await interrupt("s1")).body.reason).toBe("not-at-agent");
    expect(manager.isInterruptPending("s1")).toBe(false);
    expect(requestScanSoon).not.toHaveBeenCalled();
    foreground = "claude";
    expect((await interrupt("s1")).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("sets no tag for a refusal at the gates", async () => {
    const { addSession, manager, interrupt } = createServer();
    addSession("s1", "claude", "idle");

    expect((await interrupt("s1")).status).toBe(409);
    expect(manager.isInterruptPending("s1")).toBe(false);
    manager.updateSession("s1", { status: "working" });
    expect((await interrupt("s1")).status).toBe(200);
  });
});

describe("POST /sessions/:id/interrupt: between keys", () => {
  /** An OpenCode row whose first key runs `afterFirst` (what happens in
   *  the agent and the store inside the 150ms gap). */
  function opencode(afterFirst: (manager: SessionManager) => void, capture = OPENCODE_ARMED) {
    const harness = createServer({ foreground: "opencode", capture });
    const { addSession, manager, sent, sendKeyToPane } = harness;
    addSession("s1", "opencode", "working");
    const attributedAt: boolean[] = [];
    sendKeyToPane.mockImplementation(async (paneId: string, key: string) => {
      attributedAt.push(manager.isInterruptAttributed("s1"));
      sent.push({ pane: paneId, key, at: performance.now() });
      if (sent.length === 1) afterFirst(manager);
      return "sent";
    });
    return { ...harness, attributedAt };
  }

  it("stops once the row has seen the turn end, and does not call it a stop", async () => {
    // OpenCode's first Escape only arms its interrupt: a turn that idles in
    // the gap finished on its own.
    const { manager, interrupt, sent } = opencode((m) =>
      m.updateSession("s1", { status: "idle" }),
    );

    const { status, body } = await interrupt("s1");

    expect(status).toBe(409);
    expect(body.reason).toBe("not-working");
    expect(sent.map((s) => s.key)).toEqual(["Escape"]);
    expect(manager.getSession("s1")?.endReason ?? null).toBeNull();
  });

  it("stops on fresh pane evidence while the row still lags at working", async () => {
    // The store has not seen the finish (no scan yet); the pane has.
    const { manager, interrupt, sent, capturePane } = opencode(
      () => {},
      "  ctrl+p commands",
    );

    const { status, body } = await interrupt("s1");

    expect(status).toBe(409);
    expect(body.reason).toBe("not-working");
    expect(sent).toHaveLength(1);
    // Read off the visible screen, not the history above it, twice.
    expect(capturePane).toHaveBeenCalledTimes(2);
    expect(capturePane).toHaveBeenLastCalledWith("%5", 0);
    // The arming Escape stopped nothing: no stop to settle, no guard.
    expect(manager.isInterruptPending("s1")).toBe(false);
    manager.updateSession("s1", { status: "idle" });
    expect(manager.getSession("s1")?.endReason ?? null).toBeNull();
  });

  it("stops at a wide OpenCode gone idle with its sidebar on the composer edge's row", async () => {
    // The captured idle screen: its answer has its own `────` rule and quotes
    // `esc interrupt`, and the sidebar's text shares the edge's row.
    const { interrupt, sent } = opencode(() => {}, OPENCODE_SIDEBAR_IDLE);

    const { status, body } = await interrupt("s1");

    expect(status).toBe(409);
    expect(body.reason).toBe("not-working");
    expect(sent.map((s) => s.key)).toEqual(["Escape"]);
  });

  it("reads the screen once more when the redraw trails the previous key", async () => {
    const { interrupt, sent, capturePane, attributedAt } = opencode(() => {});
    let reads = 0;
    capturePane.mockImplementation(async () =>
      ++reads === 1 ? "  ctrl+p commands" : OPENCODE_ARMED,
    );

    expect((await interrupt("s1")).body.keys).toEqual(["Escape", "Escape"]);
    expect(sent).toHaveLength(2);
    expect(attributedAt).toEqual([false, true]);
  });

  it("sends the stopping key while the pane shows the interrupt armed, and only then attributes", async () => {
    const { manager, interrupt, sent, attributedAt } = opencode(() => {});

    expect((await interrupt("s1")).body.keys).toEqual(["Escape", "Escape"]);
    expect(sent).toHaveLength(2);
    expect(attributedAt).toEqual([false, true]);
    manager.updateSession("s1", { status: "idle" });
    expect(manager.getSession("s1")?.endReason).toBe("interrupted");
  });

  it("stops when the turn ended and a new one started in the same pane", async () => {
    // working -> idle -> working between the keys: the row reads working on
    // the same pane, but it is not the turn the gates passed.
    const { interrupt, sent } = opencode((m) => {
      m.updateSession("s1", { status: "idle" });
      m.updateSession("s1", { status: "working" });
    });

    expect((await interrupt("s1")).body.reason).toBe("not-working");
    expect(sent).toHaveLength(1);
  });

  it("stops when a new prompt arrived without the row leaving working", async () => {
    const { interrupt, sent } = opencode((m) =>
      m.updateSession("s1", {
        lastUserInputAt: new Date(Date.now() + 1_000).toISOString(),
      }),
    );

    expect((await interrupt("s1")).body.reason).toBe("not-working");
    expect(sent).toHaveLength(1);
  });

  it("sends Claude's stopping Escape after the prelude only while the pane still shows the turn", async () => {
    const { addSession, manager, interrupt, sent, capturePane, sendKeyToPane } =
      createServer();
    addSession("s1", "claude", "working");
    const attributedAt: boolean[] = [];
    sendKeyToPane.mockImplementation(async (paneId: string, key: string) => {
      attributedAt.push(manager.isInterruptAttributed("s1"));
      sent.push({ pane: paneId, key, at: performance.now() });
      return "sent";
    });
    // The prelude left INSERT, and the turn finished on its own meanwhile:
    // the composer is idle, NORMAL mode, nothing running.
    capturePane.mockImplementation(async () =>
      sent.length === 0
        ? CLAUDE_INSERT
        : "answer.\n────────────\n❯ \n────────────\n  ⏵⏵ auto mode on\n",
    );

    const { body } = await interrupt("s1");

    expect(body.reason).toBe("not-working");
    expect(attributedAt).toEqual([false]);
    manager.updateSession("s1", { status: "idle" });
    expect(manager.getSession("s1")?.endReason ?? null).toBeNull();
  });

  /** A Claude row whose first request is cut short: its prelude Escape
   *  leaves INSERT and the turn finishes on its own in the gap, while the
   *  row keeps reading `working` (no record, the stale-pane check waits). */
  async function cutShortClaude() {
    const harness = createServer();
    const { addSession, manager, interrupt, sent, capturePane } = harness;
    addSession("s1", "claude", "working");
    let screen = CLAUDE_INSERT;
    capturePane.mockImplementation(async () => screen);
    harness.sendKeyToPane.mockImplementation(async (paneId: string, key: string) => {
      sent.push({ pane: paneId, key, at: performance.now() });
      screen = CLAUDE_NORMAL_IDLE;
      return "sent";
    });
    expect((await interrupt("s1")).body.reason).toBe("not-working");
    expect(sent).toHaveLength(1);
    expect(manager.getSession("s1")?.status).toBe("working");
    return { ...harness, setScreen: (next: string) => (screen = next) };
  }

  // The review's trace: the retry 8s later typed Escape into the idle
  // NORMAL-mode composer.
  it("sends a retry on a cut-short turn nothing while the pane shows that turn over", async () => {
    const { interrupt, sent, advance, requestScanSoon } = await cutShortClaude();
    advance(8_000);

    const { status, body } = await interrupt("s1");

    expect(status).toBe(409);
    expect(body.reason).toBe("not-working");
    expect(sent).toHaveLength(1);
    // Both refusals ask the row to catch up.
    expect(requestScanSoon).toHaveBeenCalledTimes(2);
  });

  it("lets a retry on a cut-short turn through when the pane shows it still running", async () => {
    const { interrupt, sent, setScreen } = await cutShortClaude();
    setScreen(CLAUDE_NORMAL_WORKING);

    expect((await interrupt("s1")).body.keys).toEqual(["Escape"]);
    expect(sent).toHaveLength(2);
  });

  it("asks no pane evidence before the first key once the cut-short turn is gone", async () => {
    // working -> idle -> working: a new turn, whose screen the first read
    // need not prove (Claude in INSERT shows nothing while it streams).
    const { manager, interrupt, sent, setScreen } = await cutShortClaude();
    manager.updateSession("s1", { status: "idle" });
    manager.updateSession("s1", { status: "working" });
    setScreen(CLAUDE_NORMAL_IDLE);

    expect((await interrupt("s1")).body.keys).toEqual(["Escape"]);
    expect(sent).toHaveLength(2);
  });

  it("goes on the row alone for an agent with no working pane rule", async () => {
    const custom: AgentDef = {
      ...BUILTIN_AGENTS.find((a) => a.name === "codex")!,
      name: "custom",
      terminalRules: [],
      interrupt: { keys: ["Escape", "Escape"] },
    };
    const { addSession, interrupt, sent } = createServer({
      agents: [custom],
      foreground: "custom",
    });
    addSession("s1", "custom", "working");

    expect((await interrupt("s1")).body.keys).toEqual(["Escape", "Escape"]);
    expect(sent).toHaveLength(2);
  });
});
