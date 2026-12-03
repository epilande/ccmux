import { describe, expect, it } from "bun:test";
import {
  ClaudeNativeBusy,
  NATIVE_BUSY_MAX_AGE_MS,
  parseClaudeNativeAgents,
  readClaudeNativeAgents,
} from "./claude-native-busy";
import { ProcessTree } from "./process-tree";
import type { ProcessInfo, Session, TmuxPane } from "../types/session";

const uuid = "2eb02976-404c-4c55-97ff-a8ca4376fda1";
const now = 1700000100000;
const row = {
  pid: 42,
  sessionId: uuid,
  startedAt: now - 10000,
  kind: "interactive",
  status: "busy",
};
const processInfo: ProcessInfo = {
  pid: 42,
  command: "claude",
  agentType: "claude",
  tty: "/dev/pts/1",
  cwd: "/repo",
  startTime: row.startedAt + 500,
};
const pane: TmuxPane = {
  paneId: "%1",
  panePid: 40,
  sessionName: "work",
  windowIndex: 8,
  paneIndex: 0,
  target: "work:8.0",
  tty: "/dev/pts/1",
  startTime: null,
  windowActivity: null,
  paneTitle: null,
  currentCommand: "claude",
  currentPath: "/repo",
};
const tree = ProcessTree.fromPsOutput(
  "PID PPID COMM\n40 1 fish\n42 40 claude\n",
);
function session(overrides: Partial<Session> = {}): Session {
  return {
    id: uuid,
    nativeSessionId: uuid,
    agentType: "claude",
    trackingMode: "native",
    project: "repo",
    cwd: "/repo",
    logPath: null,
    status: "idle",
    attentionType: null,
    pendingTool: null,
    inPlanMode: false,
    tmuxPane: "%1",
    updatedAt: new Date(now),
    lastActivityAt: null,
    lastUserInputAt: null,
    subagents: [],
    gitBranch: null,
    version: null,
    pid: 42,
    statusChangedAt: null,
    attentionGeneration: 3,
    previousStatus: null,
    attentionState: null,
    lastSeenAt: null,
    lastPrompt: null,
    prompts: [],
    ...overrides,
  };
}
function source() {
  const busy = new ClaudeNativeBusy();
  busy.update([row], [processInfo], [pane], tree, now);
  return busy;
}

describe("verified native Claude busy", () => {
  it("overlays an idle session without mutating tracked state", () => {
    const tracked = session();
    const before = structuredClone(tracked);
    expect(source().isBusy(tracked, now)).toBe(true);
    expect(tracked).toEqual(before);
  });
  it("preserves waiting, pending tools and attention", () => {
    for (const overrides of [
      { status: "waiting" },
      { pendingTool: "Bash" },
      { attentionType: "permission" },
      { attentionState: "unread" },
      { attentionState: "read" },
      { agentType: "codex" },
      { trackingMode: "background" },
    ] as Partial<Session>[])
      expect(source().isBusy(session(overrides), now)).toBe(false);
  });
  it("requires exact UUID PID and pane", () => {
    for (const overrides of [
      { nativeSessionId: "other" },
      { pid: 43 },
      { tmuxPane: "%2" },
    ])
      expect(source().isBusy(session(overrides), now)).toBe(false);
  });
  it("rejects reused PID, missing process, ambiguous UUID and wrong ancestry", () => {
    const busy = new ClaudeNativeBusy();
    busy.update(
      [row],
      [{ ...processInfo, startTime: row.startedAt + 5000 }],
      [pane],
      tree,
      now,
    );
    expect(busy.isBusy(session(), now)).toBe(false);
    busy.update([row], [], [pane], tree, now);
    expect(busy.isBusy(session(), now)).toBe(false);
    busy.update([row, row], [processInfo], [pane], tree, now);
    expect(busy.isBusy(session(), now)).toBe(false);
    busy.update([row], [processInfo], [{ ...pane, panePid: 50 }], tree, now);
    expect(busy.isBusy(session(), now)).toBe(false);
    busy.update(
      [row],
      [{ ...processInfo, startTime: null }],
      [pane],
      tree,
      now,
    );
    expect(busy.isBusy(session(), now)).toBe(false);
  });
  it("drops busy on idle, reader failure, expiry and conversation change in same PID", () => {
    const busy = source();
    expect(busy.isBusy(session(), now + NATIVE_BUSY_MAX_AGE_MS + 1)).toBe(
      false,
    );
    busy.update([{ ...row, status: "idle" }], [processInfo], [pane], tree, now);
    expect(busy.isBusy(session(), now)).toBe(false);
    busy.update([row], [processInfo], [pane], tree, now);
    expect(busy.isBusy(session(), now)).toBe(true);
    busy.update(null, [processInfo], [pane], tree, now);
    expect(busy.isBusy(session(), now)).toBe(false);
    busy.update(
      [{ ...row, sessionId: "4777f40c-1975-41fc-975e-d7b0691acb64" }],
      [processInfo],
      [pane],
      tree,
      now,
    );
    expect(busy.isBusy(session(), now)).toBe(false);
  });
});

describe("native reader", () => {
  it("rejects malformed and unsupported schemas", () => {
    for (const input of [
      "oops",
      "{}",
      "[{}]",
      JSON.stringify([{ ...row, pid: "42" }]),
    ])
      expect(parseClaudeNativeAgents(input)).toBe(null);
    expect(parseClaudeNativeAgents(JSON.stringify([row]))).toEqual([row]);
  });
  it("reads the real subprocess path and fails closed on error, timeout and oversized stdout", async () => {
    expect(
      await readClaudeNativeAgents([
        process.execPath,
        "-e",
        `console.log(${JSON.stringify(JSON.stringify([row]))})`,
      ]),
    ).toEqual([row]);
    expect(
      await readClaudeNativeAgents([process.execPath, "-e", "process.exit(1)"]),
    ).toBe(null);
    expect(
      await readClaudeNativeAgents(
        [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        40,
      ),
    ).toBe(null);
    expect(
      await readClaudeNativeAgents([
        process.execPath,
        "-e",
        'process.stdout.write("x".repeat(1100000))',
      ]),
    ).toBe(null);
  });
});
