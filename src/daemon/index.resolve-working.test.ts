import { describe, expect, it, mock, spyOn } from "bun:test";
import { join } from "path";
import { tmpdir } from "os";

/** Redirect STATE_FILE to a temp dir so tests don't touch real ~/.config/ccmux/state.json */
const tempRoot = join(
  tmpdir(),
  `ccmux-resolve-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
);
process.env.CCMUX_HOME = tempRoot;

const actualConfig = await import("../lib/config");
mock.module("../lib/config", () => ({
  ...actualConfig,
  STATE_FILE: join(tempRoot, "state.json"),
}));

import { Daemon } from "./index";
import { SessionManager } from "./sessions";
import * as paneIo from "./pane-io";
import { reconcileAll } from "./state-reconciler";
import { Notifier } from "./notifier";
import type { NotificationPayload } from "../lib/notify";
import type { ProcessInfo, TmuxPane } from "../types/session";

function fakePane(overrides: Partial<TmuxPane> = {}): TmuxPane {
  return {
    paneId: "%1",
    panePid: 1000,
    sessionName: "ccmux",
    windowIndex: 2,
    paneIndex: 1,
    target: "ccmux:2.1",
    tty: "ttys001",
    startTime: null,
    windowActivity: null,
    paneTitle: "✳ Claude Code",
    currentCommand: "2.1.50",
    currentPath: "/Users/test/proj",
    ...overrides,
  };
}

/**
 * Run `fn` with the pane showing an idle Claude prompt: Claude up, nothing in
 * flight, which `detectPaneState` reads as `active`. Stubbed rather than
 * captured: a real `capture-pane -t %1` reads whatever pane %1 is on the
 * machine running the tests, and fails outright where no tmux is running.
 */
async function withIdlePromptPane(fn: () => Promise<void>): Promise<void> {
  const capture = spyOn(paneIo, "tryCapturePane").mockResolvedValue("❯ \n");
  try {
    await fn();
    expect(capture).toHaveBeenCalled();
  } finally {
    capture.mockRestore();
  }
}

function fakeClaudeProcess(pid: number): ProcessInfo {
  return {
    pid,
    command: "claude",
    agentType: "claude",
    tty: "ttys001",
    cwd: "/Users/test/proj",
    startTime: Date.now() - 60_000,
  };
}

function createStaleClaudeSession(
  manager: SessionManager,
  status: "working" | "waiting",
): string {
  const sessionId = "session-1";
  manager.createSession(
    sessionId,
    "/Users/test/.claude/projects/-Users-test-proj/session-1.jsonl",
    "claude",
  );
  manager.setTmuxPane(sessionId, "%1");
  manager.setPid(sessionId, 12345);
  manager.updateSession(sessionId, {
    status,
    attentionType: status === "waiting" ? "permission" : null,
    pendingTool: status === "waiting" ? "Bash" : null,
    lastActivityAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  });
  return sessionId;
}

function makeDeps(sessionManager: SessionManager) {
  return {
    sessionManager,
    watcher: { isRecentlyProcessed: () => false },
    hookManager: {
      getMarkerForSession: () => null,
      getMarkersByAgentAndPid: () => [],
    },
    agents: [],
    logAdapters: new Map(),
    now: Date.now,
    getLogFileMtime: () => 0,
  };
}

describe("reconcileAll: native Claude state resolution", () => {
  it("does not downgrade waiting sessions to idle from pane heuristics", async () => {
    const daemon = new Daemon();
    const sessionManager = (
      daemon as unknown as { sessionManager: SessionManager }
    ).sessionManager;
    const sessionId = createStaleClaudeSession(sessionManager, "waiting");

    await reconcileAll(makeDeps(sessionManager), {
      processes: [fakeClaudeProcess(12345)],
      panes: [fakePane()],
      processTree: { findShellDescendants: () => [] },
    });

    const session = sessionManager.getSession(sessionId)!;
    expect(session.status).toBe("waiting");
    expect(session.attentionType).toBe("permission");
  });

  it("still downgrades stale working sessions when pane indicates not working", async () => {
    const daemon = new Daemon();
    const sessionManager = (
      daemon as unknown as { sessionManager: SessionManager }
    ).sessionManager;
    const sessionId = createStaleClaudeSession(sessionManager, "working");

    await withIdlePromptPane(() =>
      reconcileAll(makeDeps(sessionManager), {
        processes: [fakeClaudeProcess(12345)],
        panes: [fakePane()],
        processTree: { findShellDescendants: () => [] },
      }),
    );

    const session = sessionManager.getSession(sessionId)!;
    expect(session.status).toBe("idle");
    expect(session.attentionType).toBeNull();
  });

  // The reported bug, end to end through the real `detectPaneState`: a tmux
  // server whose socket file was deleted keeps the agent alive while every
  // tmux call fails. The scan sees no panes, the binder only PROPOSES the
  // unbind, so this first reconcile still holds the pane and asks tmux for
  // it. That failed read used to classify as `active` and end the turn.
  it("keeps a stale working session working when tmux cannot capture its pane", async () => {
    const daemon = new Daemon();
    const sessionManager = (
      daemon as unknown as { sessionManager: SessionManager }
    ).sessionManager;
    const sessionId = createStaleClaudeSession(sessionManager, "working");

    const capture = spyOn(paneIo, "tryCapturePane").mockResolvedValue(null);
    try {
      await reconcileAll(makeDeps(sessionManager), {
        processes: [fakeClaudeProcess(12345)],
        panes: [],
        processTree: { findShellDescendants: () => [] },
      });
      expect(capture).toHaveBeenCalled();
    } finally {
      capture.mockRestore();
    }

    expect(sessionManager.getSession(sessionId)!.status).toBe("working");
  });

  // The outage's other half: once capture works again, the turn's real end
  // still has to notify, and only once. Fake timers, so the finished debounce
  // fires on demand.
  it("fires one finished notification when capture recovers after an outage", async () => {
    const daemon = new Daemon();
    const sessionManager = (
      daemon as unknown as { sessionManager: SessionManager }
    ).sessionManager;
    const sessionId = createStaleClaudeSession(sessionManager, "working");

    const delivered: NotificationPayload[] = [];
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    let clock = 0;
    const notifier = new Notifier({
      sessionManager,
      getActivePaneId: async () => null,
      isTerminalFrontmost: async () => false,
      getPrefs: async () => ({
        notifications: { enabled: true, events: ["waiting", "finished"] },
      }),
      buildContext: async () => ({ body: null }),
      buildFinishedContext: async () => null,
      deliver: async (payload) => {
        delivered.push(payload);
      },
      now: () => clock,
      setTimer: (fn) => {
        timers.set(nextTimer, fn);
        return nextTimer++;
      },
      clearTimer: (handle) => timers.delete(handle as number),
    });
    notifier.start();
    clock = 60_000; // past the startup grace window
    const fireTimers = async () => {
      const due = [...timers.values()];
      timers.clear();
      for (const fn of due) fn();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const scan = (panes: TmuxPane[]) =>
      reconcileAll(makeDeps(sessionManager), {
        processes: [fakeClaudeProcess(12345)],
        panes,
        processTree: { findShellDescendants: () => [] },
      });

    try {
      const outage = spyOn(paneIo, "tryCapturePane").mockResolvedValue(null);
      try {
        await scan([]);
        await scan([]);
      } finally {
        outage.mockRestore();
      }
      await fireTimers();
      expect(sessionManager.getSession(sessionId)!.status).toBe("working");
      expect(delivered).toHaveLength(0);

      // Restored, and Claude has reached its idle prompt.
      await withIdlePromptPane(async () => {
        await scan([fakePane()]);
        await scan([fakePane()]);
      });
      expect(sessionManager.getSession(sessionId)!.status).toBe("idle");
      await fireTimers();
      expect(delivered.map((p) => p.event)).toEqual(["finished"]);
    } finally {
      notifier.stop();
    }
  });

  it("downgrades working sessions with no lastActivityAt when pane indicates not working", async () => {
    const daemon = new Daemon();
    const sessionManager = (
      daemon as unknown as { sessionManager: SessionManager }
    ).sessionManager;

    const sessionId = "session-1";
    sessionManager.createSession(
      sessionId,
      "/Users/test/.claude/projects/-Users-test-proj/session-1.jsonl",
      "claude",
    );
    sessionManager.setTmuxPane(sessionId, "%1");
    sessionManager.setPid(sessionId, 12345);
    sessionManager.updateSession(sessionId, {
      status: "working",
      attentionType: null,
      pendingTool: null,
      lastActivityAt: undefined,
    });

    await withIdlePromptPane(() =>
      reconcileAll(makeDeps(sessionManager), {
        processes: [fakeClaudeProcess(12345)],
        panes: [fakePane()],
        processTree: { findShellDescendants: () => [] },
      }),
    );

    const session = sessionManager.getSession(sessionId)!;
    expect(session.status).toBe("idle");
    expect(session.attentionType).toBeNull();
  });

  it("preserves Bash execution upgrades through status reconciliation", async () => {
    const daemon = new Daemon();
    const sessionManager = (
      daemon as unknown as { sessionManager: SessionManager }
    ).sessionManager;

    const pane = fakePane({
      paneTitle: "⠂ Claude Code",
      currentCommand: "claude",
    });

    const sessionId = "session-1";
    sessionManager.createSession(
      sessionId,
      "/Users/test/.claude/projects/-Users-test-proj/session-1.jsonl",
      "claude",
    );
    sessionManager.setTmuxPane(sessionId, "%1");
    sessionManager.setPid(sessionId, 12345);
    sessionManager.updateSession(sessionId, {
      status: "waiting",
      attentionType: "permission",
      pendingTool: "Bash",
      lastActivityAt: new Date().toISOString(),
    });

    await reconcileAll(makeDeps(sessionManager), {
      processes: [fakeClaudeProcess(12345)],
      panes: [pane],
      processTree: { findShellDescendants: () => [99999] },
    });

    const session = sessionManager.getSession(sessionId)!;
    expect(session.status).toBe("working");
    expect(session.attentionType).toBeNull();
  });
});
