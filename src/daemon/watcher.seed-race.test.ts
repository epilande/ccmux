import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import * as parser from "./parser";
import { SessionManager } from "./sessions";
import { LogWatcher } from "./watcher";
import { ClaudeLogAdapter } from "./adapters/claude/log-adapter";

/**
 * A transcript's reads must not overlap. Several adds can each reset its
 * offset to 0 and start a full seed, and a change event can start a read
 * while one is in flight. A slow seed that finishes last would write its
 * older state and offset over a newer read's, and with no further write to
 * the file nothing reads the skipped bytes again: a `working` row with a
 * pending tool then sits under the stale-pane loop's veto until the next
 * turn.
 */

type WatcherInternals = {
  processFile(path: string, sessionId: string): Promise<void>;
  fileOffsets: Map<string, number>;
};

const SESSION_ID = "33333333-3333-4333-8333-333333333333";

const ts = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
const line = (entry: object) => `${JSON.stringify(entry)}\n`;
const prompt = () =>
  line({
    type: "user",
    uuid: "u0",
    parentUuid: null,
    timestamp: ts(10_000),
    message: { role: "user", content: "run the build" },
  });
const toolUse = () =>
  line({
    type: "assistant",
    uuid: "a1",
    parentUuid: "u0",
    timestamp: ts(8_000),
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [
        { type: "tool_use", id: "t1", name: "Bash", input: { command: "x" } },
      ],
    },
  });
const turnEnd = () =>
  line({
    type: "user",
    uuid: "u1",
    parentUuid: "a1",
    timestamp: ts(5_000),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
    },
  }) +
  line({
    type: "assistant",
    uuid: "a2",
    parentUuid: "u1",
    timestamp: ts(4_000),
    message: {
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Build is green." }],
    },
  }) +
  line({
    type: "system",
    uuid: "s1",
    parentUuid: "a2",
    timestamp: ts(3_000),
    subtype: "turn_duration",
    durationMs: 7_000,
  });

/** Poll until `check` passes; false (not a throw) on timeout. */
async function settle(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

describe("LogWatcher: reads of one transcript", () => {
  let projectsDir: string;
  let path: string;
  let sessionManager: SessionManager;
  let watcher: WatcherInternals;
  let tailRead: ReturnType<typeof spyOn<typeof parser, "readLogTailWithOffset">>;
  const realReadTail = parser.readLogTailWithOffset;

  beforeEach(() => {
    projectsDir = mkdtempSync(join(tmpdir(), "ccmux-seed-race-"));
    mkdirSync(join(projectsDir, "-repo-a"));
    path = join(projectsDir, "-repo-a", `${SESSION_ID}.jsonl`);
    writeFileSync(path, prompt() + toolUse());
    sessionManager = new SessionManager();
    sessionManager.createSession(SESSION_ID, path, "claude", "/repo/a");
    watcher = new LogWatcher(
      new ClaudeLogAdapter(sessionManager, projectsDir),
      sessionManager,
    ) as unknown as WatcherInternals;
  });

  afterEach(() => {
    tailRead?.mockRestore();
    rmSync(projectsDir, { recursive: true, force: true });
  });

  it("does not let a slow seed overwrite a newer read", async () => {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => (releaseSlow = resolve));
    let calls = 0;
    tailRead = spyOn(parser, "readLogTailWithOffset").mockImplementation(
      async (p, n, m) => {
        const tail = await realReadTail(p, n, m);
        if (++calls === 1) await slowGate; // the first seed stalls after its read
        return tail;
      },
    );

    watcher.fileOffsets.set(path, 0);
    const slow = watcher.processFile(path, SESSION_ID);
    await settle(() => calls === 1, 1000);

    // The turn ends while the first seed is stalled, and a second add
    // re-arms the seed.
    appendFileSync(path, turnEnd());
    watcher.fileOffsets.set(path, 0);
    const fresh = watcher.processFile(path, SESSION_ID);
    // Let an overlapping second seed finish first, as a fast one would: it
    // records the whole file. A serialized read never gets here before the
    // first seed is released, and the wait just times out.
    await settle(() => watcher.fileOffsets.get(path) === Bun.file(path).size, 300);

    releaseSlow();
    await Promise.all([slow, fresh]);

    const session = sessionManager.getSession(SESSION_ID)!;
    expect(session.status).toBe("idle");
    expect(session.pendingTool).toBeNull();
    expect(watcher.fileOffsets.get(path)).toBe(Bun.file(path).size);
  });

  it("catches up on entries appended while the seed read", async () => {
    let appended = false;
    tailRead = spyOn(parser, "readLogTailWithOffset").mockImplementation(
      async (p, n, m) => {
        const tail = await realReadTail(p, n, m);
        if (!appended) {
          appended = true;
          appendFileSync(path, turnEnd());
        }
        return tail;
      },
    );

    watcher.fileOffsets.set(path, 0);
    await watcher.processFile(path, SESSION_ID);

    // No change event follows: the seed itself must notice the growth.
    const session = sessionManager.getSession(SESSION_ID)!;
    expect(session.status).toBe("idle");
    expect(session.pendingTool).toBeNull();
    expect(watcher.fileOffsets.get(path)).toBe(Bun.file(path).size);
  });
});
