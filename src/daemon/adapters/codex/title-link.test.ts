import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

/**
 * The Codex title link pass: a row follows the thread its pane's title names,
 * ahead of the marker pass and the rollout fallback (issues #302 and #303).
 */
const tempRoot = join(
  tmpdir(),
  `ccmux-codex-title-link-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
);
const markersDir = join(tempRoot, "markers");
const sessionsDir = join(tempRoot, "sessions");

process.env.CCMUX_HOME = tempRoot;
const actualConfig = await import("../../../lib/config");
mock.module("../../../lib/config", () => ({
  ...actualConfig,
  MARKERS_DIR: markersDir,
  STATE_FILE: join(tempRoot, "state.json"),
}));

import { Daemon } from "../../index";
import { HookManager } from "../../hook-manager";
import { refreshMarkerCache } from "../../session-markers";
import { SessionManager } from "../../sessions";
import type { ProcessInfo, Session, TmuxPane } from "../../../types/session";
import { codexEventMsg, codexSessionMeta, jsonl } from "./test-helpers";

const A = "01a29cce-8f4c-7080-96d6-ec6ce1f29aaa";
const B = "01a29ccf-1b2d-7413-8a05-4be0c7d31bbb";
const CWD = "/Users/test/proj";
const TTY = "/dev/ttys042";

interface Internals {
  sessionManager: SessionManager;
  hookManager: HookManager;
  codexAdapter: { logDirGlob: string };
  linkCodexSessions(
    processes: ProcessInfo[],
    panes: TmuxPane[],
    processStartTimeByPid: ReadonlyMap<number, number | null>,
  ): Promise<void>;
}

/** Codex's title with the `thread-id` item, cut the way Codex cuts it. */
const titled = (id: string) => `some work | proj | ${id.slice(0, 29)}...`;

function pane(paneId: string, paneTitle: string, tty = TTY): TmuxPane {
  return {
    paneId,
    panePid: 0,
    sessionName: "ccmux",
    windowIndex: 0,
    paneIndex: 0,
    target: `ccmux:0.${paneId.replace("%", "")}`,
    tty,
    startTime: null,
    windowActivity: null,
    paneTitle,
    currentCommand: "codex",
    currentPath: CWD,
  };
}

function writeRollout(
  id: string,
  options: { meta?: object; events?: object[] } = {},
): string {
  const dir = join(sessionsDir, "2026", "04", "01");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-04-01T12-00-00-${id}.jsonl`);
  writeFileSync(
    path,
    jsonl(
      codexSessionMeta({ id, cwd: CWD, ...options.meta }),
      ...(options.events ?? [
        codexEventMsg("2026-04-01T12:00:01Z", { type: "task_started" }),
        codexEventMsg("2026-04-01T12:00:02Z", { type: "task_complete" }),
      ]),
    ),
  );
  return path;
}

function writeMarker(id: string, timestamp: number) {
  mkdirSync(markersDir, { recursive: true });
  writeFileSync(
    join(markersDir, `codex-${id}.json`),
    JSON.stringify({
      agent_type: "codex",
      pid: 100,
      tty: "ttys042",
      session_id: id,
      transcript_path: `/tmp/marker-${id}.jsonl`,
      timestamp,
    }),
  );
  refreshMarkerCache();
}

describe("Daemon Codex title link pass", () => {
  let internals: Internals;
  let panes: TmuxPane[];

  const row = (paneId: string): Session =>
    internals.sessionManager
      .getSessions()
      .find((s) => s.tmuxPane === paneId) as Session;

  function addRow(paneId: string, holds?: string): Session {
    const session = internals.sessionManager.createPaneTrackedSession({
      agentType: "codex",
      paneId,
      pid: 100,
      cwd: CWD,
    });
    if (holds) {
      internals.sessionManager.setNativeSessionId(session.id, holds);
      internals.sessionManager.setLogPath(session.id, `/tmp/old-${holds}`);
    }
    return session;
  }

  const scan = () =>
    internals.linkCodexSessions(
      [
        {
          pid: 100,
          agentType: "codex",
          cwd: CWD,
          tty: "ttys042",
          startTime: Date.parse("2026-04-01T11:59:59Z"),
          command: "codex",
        } as ProcessInfo,
      ],
      panes,
      new Map(),
    );

  beforeEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
    mkdirSync(sessionsDir, { recursive: true });
    refreshMarkerCache();
    internals = new Daemon() as unknown as Internals;
    internals.codexAdapter.logDirGlob = sessionsDir;
    internals.hookManager.setContext({
      ...internals.hookManager.getContext()!,
      listPanes: async () => panes,
    });
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
    refreshMarkerCache();
  });

  it.each(["working", "waiting"] as const)(
    "moves a row that is %s on its old thread to the titled one",
    async (status) => {
      const session = addRow("%7", A);
      internals.sessionManager.updateSession(session.id, {
        status,
        attentionType: status === "waiting" ? "permission" : null,
        pendingTool: status === "waiting" ? "Bash" : null,
      });
      const log = writeRollout(B);
      panes = [pane("%7", titled(B))];

      await scan();

      expect(row("%7")).toMatchObject({
        nativeSessionId: B,
        logPath: log,
        status: "idle",
        attentionType: null,
        pendingTool: null,
      });
    },
  );

  it("takes the new thread's own status", async () => {
    addRow("%7", A);
    writeRollout(B, {
      events: [codexEventMsg("2026-04-01T12:00:01Z", { type: "task_started" })],
    });
    panes = [pane("%7", titled(B))];
    await scan();
    expect(row("%7").status).toBe("working");
  });

  it("waits on the old thread until the titled one has a rollout", async () => {
    addRow("%7", A);
    writeRollout(A);
    // Another thread this pane ran, whose marker must not win meanwhile.
    writeMarker("019a3c2e-7b41-7d10-9f3e-2c5b8a6d4e1f", 5);
    panes = [pane("%7", titled(B))];

    await scan();
    expect(row("%7").nativeSessionId).toBe(A);

    writeRollout(B);
    await scan();
    expect(row("%7").nativeSessionId).toBe(B);
  });

  it("follows a resume back to a thread whose marker already exists (#303)", async () => {
    addRow("%7", B);
    const log = writeRollout(A);
    writeRollout(B);
    writeMarker(A, 1);
    writeMarker(B, 2);
    panes = [pane("%7", titled(A))];

    await scan();
    await scan();

    expect(row("%7").nativeSessionId).toBe(A);
    expect(row("%7").logPath).toBe(log);
  });

  it("holds a resumed thread that never got a marker (#303)", async () => {
    addRow("%7", B);
    writeRollout(A);
    writeRollout(B);
    writeMarker(B, 2);
    panes = [pane("%7", titled(A))];

    const seen: (string | undefined)[] = [];
    internals.sessionManager.on("change", () =>
      seen.push(row("%7").nativeSessionId),
    );
    await scan();
    await scan();

    expect(new Set(seen)).toEqual(new Set([A]));
  });

  it("still links from the marker when the title has no id", async () => {
    addRow("%7", B);
    writeRollout(B);
    writeMarker(A, 1);
    panes = [pane("%7", "some work | proj")];
    await scan();
    expect(row("%7").nativeSessionId).toBe(A);
  });

  it("links from the titled thread's own marker, not a fresher one", async () => {
    addRow("%7");
    writeMarker(A, 1);
    writeMarker("019a3c2e-7b41-7d10-9f3e-2c5b8a6d4e1f", 5);
    panes = [pane("%7", titled(A))];
    await scan();
    expect(row("%7").nativeSessionId).toBe(A);
  });

  it("still falls back to the rollout guess when the titled one is missing", async () => {
    addRow("%7");
    writeRollout(A);
    panes = [pane("%7", titled(B))];
    await scan();
    expect(row("%7").nativeSessionId).toBe(A);
  });

  it("binds two panes started together in one directory", async () => {
    addRow("%7");
    addRow("%8");
    // Same cwd and start time: a tie the rollout guess refuses.
    writeRollout(A);
    writeRollout(B);
    panes = [pane("%7", titled(B)), pane("%8", titled(A), "/dev/ttys043")];
    await scan();
    expect(row("%7").nativeSessionId).toBe(B);
    expect(row("%8").nativeSessionId).toBe(A);
  });

  it("swaps two rows that hold each other's thread", async () => {
    addRow("%7", A);
    addRow("%8", B);
    writeRollout(A);
    writeRollout(B);
    panes = [pane("%7", titled(B)), pane("%8", titled(A), "/dev/ttys043")];
    await scan();
    expect(row("%7").nativeSessionId).toBe(B);
    expect(row("%8").nativeSessionId).toBe(A);
  });

  it("doesn't trade a thread back and forth with a pane that left it", async () => {
    // %7 ran A, then `/new` with no message yet. %8 resumed A.
    addRow("%7", A);
    addRow("%8");
    writeRollout(A);
    writeMarker(A, 1);
    panes = [pane("%7", titled(B)), pane("%8", titled(A), "/dev/ttys043")];

    for (let i = 0; i < 3; i++) {
      await scan();
      expect(row("%8").nativeSessionId).toBe(A);
      expect(row("%7").nativeSessionId).toBeUndefined();
    }
  });

  it("doesn't follow the title to a subagent's thread", async () => {
    addRow("%7", A);
    writeRollout(B, {
      meta: { thread_source: "subagent", parent_thread_id: A },
    });
    panes = [pane("%7", titled(B))];
    await scan();
    expect(row("%7").nativeSessionId).toBe(A);
  });
});
