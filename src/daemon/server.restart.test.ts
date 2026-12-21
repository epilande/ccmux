/**
 * `POST /sessions/:id/restart`: every refusal that can be decided before the
 * SIGTERM is decided before it, and the resume command is typed only once the
 * old agent is gone and its pane is back at a shell.
 *
 * Like `server.kill.test.ts`, these drive REAL child processes (a `sleep`, a
 * SIGTERM-immune `bash`) so "not killed" and "typed after exit" are proved
 * against the real process table. Nothing here reaches tmux: the pane ids are
 * fake, and the foreground probe, copy-mode probe and send are injected.
 */

import { afterEach, describe, it, expect, mock } from "bun:test";
import { DaemonServer } from "./server";
import { SessionManager } from "./sessions";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";
import { BUILTIN_AGENTS } from "../lib/agents";
import type { TmuxPane } from "../types/session";

type Internals = {
  handleRestartSession(
    sessionId: string,
    headers: Record<string, string>,
  ): Promise<Response>;
};

const LOG_PATH = "/Users/test/.claude/projects/-Users-test-proj/s1.jsonl";
const CODEX_ID = "019a0000-0000-7000-8000-000000000001";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Every child a test starts, killed afterwards whatever the test did. */
const children: Bun.Subprocess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (isAlive(child.pid)) child.kill("SIGKILL");
    await child.exited;
  }
});

function spawnSleep(): Bun.Subprocess {
  const child = Bun.spawn(["sleep", "30"]);
  children.push(child);
  return child;
}

/** A child that ignores SIGTERM; resolves once the trap is installed. */
async function spawnTermImmune(): Promise<Bun.Subprocess> {
  const child = Bun.spawn(
    ["bash", "-c", 'trap "" TERM; echo ready; sleep 30'],
    { stdout: "pipe" },
  );
  children.push(child);
  const reader = child.stdout.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain("ready");
  reader.releaseLock();
  return child;
}

/**
 * `foreground` answers the pane-command probe. By default the pane shows the
 * agent while `agentPid` is alive and a shell once it is gone, which is what
 * tmux reports for an agent launched from a shell prompt.
 */
function createServer(opts: {
  agentPid?: () => number | null;
  foreground?: () => string | null;
  inMode?: () => boolean;
}) {
  const manager = new SessionManager();
  const paneCache = new Map<string, TmuxPane>();
  const sends: { pane: string; text: string; agentAlive: boolean | null }[] =
    [];
  const foreground =
    opts.foreground ??
    (() => {
      const pid = opts.agentPid?.() ?? null;
      return pid !== null && isAlive(pid) ? "claude" : "zsh";
    });
  const server = new DaemonServer(
    manager,
    () => paneCache,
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
    {
      sendLiteralToPane: mock(async (pane: string, text: string) => {
        const pid = opts.agentPid?.() ?? null;
        sends.push({
          pane,
          text,
          agentAlive: pid === null ? null : isAlive(pid),
        });
        return true;
      }),
      sendPromptToPane: mock(async () => true),
      getPaneCommand: mock(async () => foreground()),
      isPaneInMode: mock(async () => opts.inMode?.() ?? false),
    },
    null,
    null,
  );
  return {
    manager,
    internals: server as unknown as Internals,
    sends,
    paneCache,
  };
}

async function restart(internals: Internals, id: string) {
  const response = await internals.handleRestartSession(id, {});
  const body = (await response.json()) as { error?: string; success?: true };
  return { status: response.status, body };
}

describe("restart refuses before killing what it cannot resume", () => {
  it("leaves a pane-tracked Claude row with no native id running", async () => {
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
    });
    const session = manager.createPaneTrackedSession({
      agentType: "claude",
      paneId: "%41",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });
    expect(session.nativeSessionId).toBeUndefined();

    const { status, body } = await restart(internals, session.id);

    expect(status).toBe(400);
    expect(body.error).toBe(
      "Session has no native Claude session ID to resume; restart refused and nothing was killed",
    );
    // No signal reached it: still alive well after the call returned, and
    // nothing (least of all a bare `claude`) was typed into its pane.
    await Bun.sleep(150);
    expect(isAlive(child.pid)).toBe(true);
    expect(sends).toEqual([]);
  });

  it("leaves a pane-tracked {id}-template row with no native id running", async () => {
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
    });
    const session = manager.createPaneTrackedSession({
      agentType: "cursor",
      paneId: "%42",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });

    const { status, body } = await restart(internals, session.id);

    expect(status).toBe(400);
    expect(body.error).toContain("no native");
    expect(body.error).toContain("nothing was killed");
    await Bun.sleep(150);
    expect(isAlive(child.pid)).toBe(true);
    // Before the fix this typed `cursor-agent --resume cursor_pane42`.
    expect(sends).toEqual([]);
  });

  it("refuses an agent with no resume command instead of typing claude into it", async () => {
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
    });
    const session = manager.createPaneTrackedSession({
      agentType: "gemini",
      paneId: "%43",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });
    manager.setNativeSessionId(session.id, "gemini-native-1");

    const { status, body } = await restart(internals, session.id);

    expect(status).toBe(400);
    expect(body.error).toBe(
      "Agent 'gemini' has no resume command; set 'agents.gemini.resumeCommand' in ccmux.json to restart it",
    );
    await Bun.sleep(150);
    expect(isAlive(child.pid)).toBe(true);
    expect(sends).toEqual([]);
  });

  it("leaves an agent that is its pane's own process running", async () => {
    const child = spawnSleep();
    const { manager, internals, sends, paneCache } = createServer({
      agentPid: () => child.pid,
    });
    const session = manager.createPaneTrackedSession({
      agentType: "codex",
      paneId: "%52",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });
    manager.setNativeSessionId(session.id, CODEX_ID);
    paneCache.set("%52", { paneId: "%52", panePid: child.pid } as TmuxPane);

    const { status, body } = await restart(internals, session.id);

    expect(status).toBe(400);
    expect(body.error).toContain("pane's own command");
    await Bun.sleep(150);
    expect(isAlive(child.pid)).toBe(true);
    expect(sends).toEqual([]);
  });

  it("leaves an agent running when a launcher is its pane's own process", async () => {
    // npm's Copilot: `node` spawns the tracked binary and exits with it.
    const launcher = Bun.spawn(
      [
        process.execPath,
        "-e",
        'const c = Bun.spawn(["sleep", "30"]); console.log(c.pid); await c.exited;',
      ],
      { stdout: "pipe" },
    );
    children.push(launcher);
    const { value } = await launcher.stdout.getReader().read();
    const agentPid = Number(new TextDecoder().decode(value));
    const { manager, internals, sends, paneCache } = createServer({
      agentPid: () => agentPid,
    });
    const session = manager.createPaneTrackedSession({
      agentType: "copilot",
      paneId: "%53",
      cwd: "/Users/test/proj",
      pid: agentPid,
    });
    manager.setNativeSessionId(session.id, "copilot-native-1");
    paneCache.set("%53", { paneId: "%53", panePid: launcher.pid } as TmuxPane);

    try {
      const { status, body } = await restart(internals, session.id);

      expect(status).toBe(400);
      expect(body.error).toContain("pane's own command");
      expect(isAlive(agentPid)).toBe(true);
      expect(sends).toEqual([]);
    } finally {
      if (isAlive(agentPid)) process.kill(agentPid, "SIGKILL");
    }
  });

  it("leaves the agent running when its pane is in copy-mode", async () => {
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
      inMode: () => true,
    });
    const session = manager.createPaneTrackedSession({
      agentType: "codex",
      paneId: "%51",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });
    manager.setNativeSessionId(session.id, CODEX_ID);

    const { status, body } = await restart(internals, session.id);

    expect(status).toBe(409);
    expect(body.error).toContain("copy-mode");
    await Bun.sleep(150);
    expect(isAlive(child.pid)).toBe(true);
    expect(sends).toEqual([]);
  });
});

describe("restart types the resume command only after the agent exits", () => {
  it("kills, waits for the exit, then resumes by native id", async () => {
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
    });
    const session = manager.createPaneTrackedSession({
      agentType: "codex",
      paneId: "%44",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });
    manager.setNativeSessionId(session.id, CODEX_ID);

    const { status, body } = await restart(internals, session.id);

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(sends).toEqual([
      { pane: "%44", text: `codex resume ${CODEX_ID}`, agentAlive: false },
    ]);
  });

  it(
    "sends nothing when the agent survives SIGTERM",
    async () => {
      const child = await spawnTermImmune();
      const { manager, internals, sends } = createServer({
        agentPid: () => child.pid,
      });
      const session = manager.createPaneTrackedSession({
        agentType: "codex",
        paneId: "%45",
        cwd: "/Users/test/proj",
        pid: child.pid,
      });
      manager.setNativeSessionId(session.id, CODEX_ID);

      const { status, body } = await restart(internals, session.id);

      expect(status).toBe(409);
      expect(body.error).toBe(
        `Process ${child.pid} did not exit within 5s of SIGTERM; resume command not sent (run \`codex resume ${CODEX_ID}\` once it exits)`,
      );
      expect(isAlive(child.pid)).toBe(true);
      expect(sends).toEqual([]);
    },
    { timeout: 10_000 },
  );

  it("sends nothing into a live agent when the row has no pid to kill", async () => {
    const { manager, internals, sends } = createServer({
      // Claude Code reports its version as the pane command.
      foreground: () => "2.1.0",
    });
    manager.createSession("s1", LOG_PATH, "claude");
    manager.setTmuxPane("s1", "%46");

    const { status, body } = await restart(internals, "s1");

    expect(status).toBe(409);
    expect(body.error).toBe(
      'Pane foreground is "2.1.0", not a shell, and the session has no pid to stop; nothing was killed',
    );
    expect(sends).toEqual([]);
  });

  it("names the resume command when the pane is not at a shell after the kill", async () => {
    // The agent is gone at this point, so the refusal must say how to resume.
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
      foreground: () => "vim",
    });
    const session = manager.createPaneTrackedSession({
      agentType: "codex",
      paneId: "%48",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });
    manager.setNativeSessionId(session.id, CODEX_ID);

    const { status, body } = await restart(internals, session.id);

    expect(status).toBe(409);
    expect(body.error).toBe(
      'Agent exited but the pane foreground is "vim", not a shell; ' +
        `resume command not sent (run \`codex resume ${CODEX_ID}\` to resume)`,
    );
    expect(isAlive(child.pid)).toBe(false);
    expect(sends).toEqual([]);
  });

  it("names the resume command when the pane enters copy-mode during the wait", async () => {
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
      inMode: () => !isAlive(child.pid),
    });
    const session = manager.createPaneTrackedSession({
      agentType: "codex",
      paneId: "%54",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });
    manager.setNativeSessionId(session.id, CODEX_ID);

    const { status, body } = await restart(internals, session.id);

    expect(status).toBe(409);
    expect(body.error).toBe(
      `Pane is in copy-mode; resume command not sent (run \`codex resume ${CODEX_ID}\` to resume)`,
    );
    expect(sends).toEqual([]);
  });

  it("resumes at a tcsh prompt", async () => {
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
      foreground: () => (isAlive(child.pid) ? "codex" : "tcsh"),
    });
    const session = manager.createPaneTrackedSession({
      agentType: "codex",
      paneId: "%49",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });
    manager.setNativeSessionId(session.id, CODEX_ID);

    const { status } = await restart(internals, session.id);

    expect(status).toBe(200);
    expect(sends).toHaveLength(1);
  });

  it("refuses a second restart while the first is running", async () => {
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
    });
    const session = manager.createPaneTrackedSession({
      agentType: "codex",
      paneId: "%50",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });
    manager.setNativeSessionId(session.id, CODEX_ID);

    const results = await Promise.all([
      restart(internals, session.id),
      restart(internals, session.id),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(sends).toHaveLength(1);
    // The slot is released: a later restart is not refused.
    expect((await restart(internals, session.id)).status).toBe(200);
  });

  it("resumes an id-less template without a native id", async () => {
    // `opencode --continue` resumes the cwd's latest session by itself, so a
    // missing native id is no reason to refuse.
    const child = spawnSleep();
    const { manager, internals, sends } = createServer({
      agentPid: () => child.pid,
    });
    const session = manager.createPaneTrackedSession({
      agentType: "opencode",
      paneId: "%47",
      cwd: "/Users/test/proj",
      pid: child.pid,
    });

    const { status } = await restart(internals, session.id);

    expect(status).toBe(200);
    expect(sends).toEqual([
      { pane: "%47", text: "opencode --continue", agentAlive: false },
    ]);
  });
});
