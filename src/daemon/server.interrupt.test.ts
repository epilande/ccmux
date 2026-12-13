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
    sendOk?: boolean;
  } = {},
) {
  const agents = options.agents ?? BUILTIN_AGENTS;
  let now = 1_000_000;
  const manager = new SessionManager(() => now);
  const requestScanSoon = mock((_delayMs: number) => {});
  const paneCache = new Map<string, TmuxPane>();
  const sent: { pane: string; key: string; at: number }[] = [];
  const sendKeyToPane = mock(async (paneId: string, key: string) => {
    sent.push({ pane: paneId, key, at: performance.now() });
    return options.sendOk ?? true;
  });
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
    });
    addSession("s1", "opencode", "working");

    await interrupt("s1");

    expect(sent).toHaveLength(2);
    expect(sent[1]!.at - sent[0]!.at).toBeGreaterThanOrEqual(100);
  });

  it("sends Claude's prelude Escape first when vim mode is in INSERT", async () => {
    const { addSession, interrupt, sent, capturePane } = createServer({
      capture: "answer...\n❯ \n  -- INSERT -- ⏵⏵ auto mode on\n",
    });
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
    const { addSession, interrupt } = createServer({ sendOk: false });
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

  it("is kept when a send fails: a key may already have landed", async () => {
    const { addSession, manager, interrupt, requestScanSoon } = createServer({
      sendOk: false,
    });
    addSession("s1", "claude", "working");

    expect((await interrupt("s1")).body.reason).toBe("send-failed");
    expect(manager.isInterruptPending("s1")).toBe(true);
    expect((await interrupt("s1")).body.reason).toBe("cooldown");
    expect(requestScanSoon).toHaveBeenCalledTimes(1);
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
  it("stops a multi-key sequence once the turn has ended on an earlier key", async () => {
    const { addSession, manager, interrupt, sent, sendKeyToPane } =
      createServer({ foreground: "opencode" });
    addSession("s1", "opencode", "working");
    // The first Escape ends the turn (the agent idles inside the 150ms gap),
    // so the second would land on the idle composer.
    sendKeyToPane.mockImplementation(async (paneId: string, key: string) => {
      sent.push({ pane: paneId, key, at: performance.now() });
      manager.updateSession("s1", { status: "idle" });
      return true;
    });

    const { status, body } = await interrupt("s1");

    expect(status).toBe(200);
    expect(body.keys).toEqual(["Escape"]);
    expect(sent.map((s) => s.key)).toEqual(["Escape"]);
    expect(manager.getSession("s1")?.endReason).toBe("interrupted");
  });

  it("sends the whole sequence while the row stays working", async () => {
    const { addSession, interrupt, sent } = createServer({
      foreground: "opencode",
    });
    addSession("s1", "opencode", "working");

    expect((await interrupt("s1")).body.keys).toEqual(["Escape", "Escape"]);
    expect(sent).toHaveLength(2);
  });
});
