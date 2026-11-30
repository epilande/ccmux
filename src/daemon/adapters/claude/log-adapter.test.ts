import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ClaudeLogAdapter } from "./log-adapter";
import { SessionManager } from "../../sessions";
import * as parser from "../../parser";
import type { SessionState } from "../../../types/session";
import { deriveStateFromEntries } from "../../status-machine";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const ENCODED_PROJECT = "-Users-test-proj";

function parentState(overrides: Partial<SessionState> = {}): SessionState {
  return {
    status: "idle",
    attentionType: null,
    pendingTool: null,
    inPlanMode: false,
    ...overrides,
  };
}

/**
 * A subagent transcript whose tail derives `working`: a tool_use followed
 * by its tool_result (all pending tools resolved → working).
 */
function workingLogContent(timestamp: string): string {
  const toolUse = JSON.stringify({
    type: "assistant",
    uuid: "a1",
    parentUuid: null,
    timestamp,
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: {} }],
    },
  });
  const toolResult = JSON.stringify({
    type: "user",
    uuid: "u1",
    parentUuid: "a1",
    timestamp,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }],
    },
  });
  return `${toolUse}\n${toolResult}\n`;
}

/** A transcript whose entries carry a cwd, as Claude Code writes them. */
function workingLogWithCwd(timestamp: string, cwd: string): string {
  return workingLogContent(timestamp)
    .trimEnd()
    .split("\n")
    .map((line) => JSON.stringify({ ...JSON.parse(line), cwd }))
    .join("\n")
    .concat("\n");
}

/** Poll until `check` passes or the timeout elapses (chokidar is async). */
async function waitFor(
  check: () => boolean,
  timeoutMs = 3000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

describe("ClaudeLogAdapter subagent watching", () => {
  let projectsDir: string;
  let subagentDir: string;
  let manager: SessionManager;
  let adapter: ClaudeLogAdapter;

  const watchedDirs = () =>
    (adapter as unknown as { watchedSubagentDirs: Set<string> })
      .watchedSubagentDirs;

  beforeEach(() => {
    projectsDir = mkdtempSync(join(tmpdir(), "ccmux-subagent-test-"));
    const projectDir = join(projectsDir, ENCODED_PROJECT);
    subagentDir = join(projectDir, SESSION_ID, "subagents");
    mkdirSync(subagentDir, { recursive: true });

    manager = new SessionManager();
    manager.createSession(
      SESSION_ID,
      join(projectDir, `${SESSION_ID}.jsonl`),
      "claude",
    );

    adapter = new ClaudeLogAdapter(manager, projectsDir);
  });

  afterEach(async () => {
    await adapter.stop();
    rmSync(projectsDir, { recursive: true, force: true });
  });

  it("attaches on subagents-dir activity without hasActiveSubagent and populates working subagents", async () => {
    // Background teammates: the parent log has no Task bookkeeping, only
    // the actively-written subagent file signals their existence.
    const file = join(subagentDir, "agent-aabc123.jsonl");
    writeFileSync(file, workingLogContent(new Date().toISOString()));

    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ hasActiveSubagent: false }),
    );

    expect(watchedDirs().has(subagentDir)).toBe(true);
    const populated = await waitFor(
      () => manager.getSession(SESSION_ID)!.subagents.length === 1,
    );
    expect(populated).toBe(true);
    const sub = manager.getSession(SESSION_ID)!.subagents[0];
    expect(sub.agentId).toBe("aabc123");
    expect(sub.status).toBe("working");
  });

  it("records startedAt from the first transcript entry (runtime since spawn)", async () => {
    // Fresh timestamps so the stale-seed cap keeps the working subagent;
    // the spawn (head) is earlier than the latest (tail) write.
    const now = Date.now();
    const spawn = new Date(now - 5 * 60_000).toISOString();
    const latest = new Date(now).toISOString();
    const head = JSON.stringify({
      type: "user",
      uuid: "head",
      parentUuid: null,
      timestamp: spawn,
      message: { role: "user", content: "go" },
    });
    const file = join(subagentDir, "agent-astarted.jsonl");
    writeFileSync(file, `${head}\n${workingLogContent(latest)}`);

    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ hasActiveSubagent: false }),
    );

    const populated = await waitFor(
      () => manager.getSession(SESSION_ID)!.subagents.length === 1,
    );
    expect(populated).toBe(true);
    const sub = manager.getSession(SESSION_ID)!.subagents[0];
    expect(sub.startedAt).toBe(spawn);
    expect(sub.lastActivityAt).toBe(latest);
  });

  it("tracks named teammate files (agent-a<name>-<hex>.jsonl)", async () => {
    // Teammates embed the agent name in the filename; the extraction regex
    // must accept more than bare hex (regression: named teammates were
    // silently ignored).
    const file = join(
      subagentDir,
      "agent-areviewer-functionality-962e7b6779826138.jsonl",
    );
    writeFileSync(file, workingLogContent(new Date().toISOString()));

    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ hasActiveSubagent: false }),
    );

    const populated = await waitFor(
      () => manager.getSession(SESSION_ID)!.subagents.length === 1,
    );
    expect(populated).toBe(true);
    expect(manager.getSession(SESSION_ID)!.subagents[0].agentId).toBe(
      "areviewer-functionality-962e7b6779826138",
    );
  });

  it("attaches via onReconcileTick when the parent log has gone quiet", async () => {
    // Regression from live e2e: teammates spawn, the parent ends its turn,
    // and no further parent parses ever fire — the reconciler tick must
    // pick up the active dir on its own.
    const file = join(subagentDir, "agent-asleeper-one-8c2e4613a97d4ec9.jsonl");
    writeFileSync(file, workingLogContent(new Date().toISOString()));

    adapter.onReconcileTick(manager.getSession(SESSION_ID)!);

    expect(watchedDirs().has(subagentDir)).toBe(true);
    const populated = await waitFor(
      () => manager.getSession(SESSION_ID)!.subagents.length === 1,
    );
    expect(populated).toBe(true);
    expect(manager.getSession(SESSION_ID)!.subagents[0].status).toBe("working");
  });

  it("does not attach when subagent files are older than the staleness threshold", () => {
    const file = join(subagentDir, "agent-aabc123.jsonl");
    writeFileSync(file, workingLogContent(new Date().toISOString()));
    const oldTime = new Date(Date.now() - 10 * 60_000);
    utimesSync(file, oldTime, oldTime);

    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ hasActiveSubagent: false }),
    );

    expect(watchedDirs().has(subagentDir)).toBe(false);
  });

  it("still attaches via hasActiveSubagent (blocking Task path)", () => {
    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ status: "working", hasActiveSubagent: true }),
    );

    expect(watchedDirs().has(subagentDir)).toBe(true);
  });

  it("caps a stale working seed to idle so finished logs don't resurrect", async () => {
    // Fresh mtime (attach probe passes) but old entry timestamps: seeding
    // must cap the derived `working` to idle, and updateSubagent filters
    // idle entries out, so the array stays empty.
    const file = join(subagentDir, "agent-aabc123.jsonl");
    const oldTimestamp = new Date(Date.now() - 10 * 60_000).toISOString();
    writeFileSync(file, workingLogContent(oldTimestamp));

    const seenStatuses: string[] = [];
    const originalUpdate = manager.updateSubagent.bind(manager);
    manager.updateSubagent = (sessionId, subagent) => {
      seenStatuses.push(subagent.status);
      return originalUpdate(sessionId, subagent);
    };

    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ hasActiveSubagent: false }),
    );

    expect(watchedDirs().has(subagentDir)).toBe(true);
    const seeded = await waitFor(() => seenStatuses.length > 0);
    expect(seeded).toBe(true);
    expect(seenStatuses).toEqual(["idle"]);
    expect(manager.getSession(SESSION_ID)!.subagents).toHaveLength(0);
  });

  it("does not tear down while live subagents remain, even when the parent reads idle", async () => {
    const file = join(subagentDir, "agent-aabc123.jsonl");
    writeFileSync(file, workingLogContent(new Date().toISOString()));

    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ hasActiveSubagent: false }),
    );
    await waitFor(() => manager.getSession(SESSION_ID)!.subagents.length === 1);

    // Parent goes idle (teammate mode: lead sits at its prompt).
    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ status: "idle", hasActiveSubagent: false }),
    );

    expect(watchedDirs().has(subagentDir)).toBe(true);
    expect(manager.getSession(SESSION_ID)!.subagents).toHaveLength(1);
  });

  it("tears down once subagents are gone and the dir is inactive", () => {
    // Attach via the blocking-Task flag so the activity probe result is
    // not cached as active (the flag short-circuits the probe).
    const file = join(subagentDir, "agent-aabc123.jsonl");
    writeFileSync(file, workingLogContent(new Date().toISOString()));
    const oldTime = new Date(Date.now() - 10 * 60_000);
    utimesSync(file, oldTime, oldTime);

    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ status: "working", hasActiveSubagent: true }),
    );
    expect(watchedDirs().has(subagentDir)).toBe(true);

    adapter.onSessionStateUpdated(
      SESSION_ID,
      parentState({ status: "idle", hasActiveSubagent: false }),
    );

    expect(watchedDirs().has(subagentDir)).toBe(false);
  });
});

/**
 * Worktree attribution for subagents.
 *
 * A subagent is not a session — no pid, no pane, no cwd of its own on the
 * parent row — so this is the only thing that can tie an isolated teammate's
 * work to the directory it happens in.
 */
describe("ClaudeLogAdapter subagent worktree attribution", () => {
  let projectsDir: string;
  let subagentDir: string;
  let manager: SessionManager;
  let adapter: ClaudeLogAdapter;

  async function firstSubagent() {
    await waitFor(() => manager.getSession(SESSION_ID)!.subagents.length === 1);
    return manager.getSession(SESSION_ID)!.subagents[0];
  }

  beforeEach(() => {
    projectsDir = mkdtempSync(join(tmpdir(), "ccmux-subagent-wt-"));
    const projectDir = join(projectsDir, ENCODED_PROJECT);
    subagentDir = join(projectDir, SESSION_ID, "subagents");
    mkdirSync(subagentDir, { recursive: true });
    manager = new SessionManager();
    manager.createSession(
      SESSION_ID,
      join(projectDir, `${SESSION_ID}.jsonl`),
      "claude",
    );
    adapter = new ClaudeLogAdapter(manager, projectsDir);
  });

  afterEach(async () => {
    await adapter.stop();
    rmSync(projectsDir, { recursive: true, force: true });
  });

  it("reads the worktree from the sibling meta.json", async () => {
    const worktree = "/Users/test/proj/.claude/worktrees/agent-aabc123";
    writeFileSync(
      join(subagentDir, "agent-aabc123.jsonl"),
      workingLogWithCwd(new Date().toISOString(), worktree),
    );
    // The shape Claude Code writes, extra fields included.
    writeFileSync(
      join(subagentDir, "agent-aabc123.meta.json"),
      JSON.stringify({
        agentType: "general-purpose",
        worktreePath: worktree,
        worktreeBranch: "worktree-agent-aabc123",
        name: "mutation-tester",
        description: "Mutation-test the guards",
      }),
    );

    adapter.onSessionStateUpdated(SESSION_ID, parentState());

    expect((await firstSubagent()).worktreePath).toBe(worktree);
  });

  // The meta file is newer than some transcripts on disk, so the head's cwd
  // has to carry those.
  it("falls back to the transcript head cwd when no meta file exists", async () => {
    const worktree = "/Users/test/proj/.claude/worktrees/agent-adef456";
    writeFileSync(
      join(subagentDir, "agent-adef456.jsonl"),
      workingLogWithCwd(new Date().toISOString(), worktree),
    );

    adapter.onSessionStateUpdated(SESSION_ID, parentState());

    expect((await firstSubagent()).worktreePath).toBe(worktree);
  });

  // An ordinary Task subagent runs in the parent's own checkout. Adopting
  // that would attribute it to the main-checkout row the parent is already
  // on, duplicating the orchestrator there and flipping that row's Enter
  // from "spawn" to "jump".
  it("stays null for a subagent working in the parent's own checkout", async () => {
    writeFileSync(
      join(subagentDir, "agent-a999.jsonl"),
      workingLogWithCwd(new Date().toISOString(), "/Users/test/proj"),
    );
    writeFileSync(
      join(subagentDir, "agent-a999.meta.json"),
      JSON.stringify({ agentType: "general-purpose", description: "review" }),
    );

    adapter.onSessionStateUpdated(SESSION_ID, parentState());

    expect((await firstSubagent()).worktreePath).toBeNull();
  });

  it("survives a malformed meta file by falling through to the head", async () => {
    const worktree = "/Users/test/proj/.claude/worktrees/agent-abad";
    writeFileSync(
      join(subagentDir, "agent-abad.jsonl"),
      workingLogWithCwd(new Date().toISOString(), worktree),
    );
    writeFileSync(join(subagentDir, "agent-abad.meta.json"), "{not json");

    adapter.onSessionStateUpdated(SESSION_ID, parentState());

    expect((await firstSubagent()).worktreePath).toBe(worktree);
  });
});

/**
 * The head facts are read from the transcript itself, synchronously, on the
 * daemon's own loop — so a subagent that keeps appending must stop paying for
 * them. A worktree-less subagent is the common case (no `worktreePath` in the
 * meta file, a head cwd that is the parent's own checkout), and its answer is
 * null forever: without a settled flag the retry never ends.
 */
describe("ClaudeLogAdapter subagent head reads", () => {
  let projectsDir: string;
  let subagentDir: string;
  let manager: SessionManager;
  let adapter: ClaudeLogAdapter;
  let headReads: ReturnType<typeof spyOn<typeof parser, "readFirstEntryFacts">>;

  /**
   * One watcher event, delivered by hand. The counts under test are per
   * event, so waiting on chokidar would only add coalescing to the thing
   * being counted — this is exactly what its `add`/`change` handlers do.
   */
  const deliverChange = (file: string): Promise<void> =>
    (
      adapter as unknown as {
        handleSubagentChange(path: string): Promise<void>;
      }
    ).handleSubagentChange(file);

  beforeEach(() => {
    projectsDir = mkdtempSync(join(tmpdir(), "ccmux-subagent-head-"));
    const projectDir = join(projectsDir, ENCODED_PROJECT);
    subagentDir = join(projectDir, SESSION_ID, "subagents");
    mkdirSync(subagentDir, { recursive: true });
    manager = new SessionManager();
    manager.createSession(
      SESSION_ID,
      join(projectDir, `${SESSION_ID}.jsonl`),
      "claude",
    );
    adapter = new ClaudeLogAdapter(manager, projectsDir);
    headReads = spyOn(parser, "readFirstEntryFacts");
  });

  afterEach(async () => {
    headReads.mockRestore();
    await adapter.stop();
    rmSync(projectsDir, { recursive: true, force: true });
  });

  /** One more turn on disk, then the event that turn would produce. */
  async function appendTurn(file: string): Promise<void> {
    appendFileSync(file, workingLogContent(new Date().toISOString()));
    await deliverChange(file);
  }

  it("reads the head once for a subagent that is in no worktree", async () => {
    // The ~98% case: a meta file without `worktreePath`, and a head cwd that
    // is the parent's own checkout, so `worktreePath` stays null for good.
    const file = join(subagentDir, "agent-aplain.jsonl");
    writeFileSync(
      file,
      workingLogWithCwd(new Date().toISOString(), "/Users/test/proj"),
    );
    writeFileSync(
      join(subagentDir, "agent-aplain.meta.json"),
      JSON.stringify({ agentType: "general-purpose", description: "review" }),
    );

    await deliverChange(file);
    expect(headReads).toHaveBeenCalledTimes(1);

    await appendTurn(file);
    await appendTurn(file);
    await appendTurn(file);

    expect(headReads).toHaveBeenCalledTimes(1);
    const sub = manager.getSession(SESSION_ID)!.subagents[0];
    expect(sub.agentId).toBe("aplain");
    expect(sub.worktreePath).toBeNull();
  });

  it("keeps retrying until the head is actually readable", async () => {
    // A transcript that exists before its first line is flushed: the read has
    // to come back for the cwd, and stop once it has it.
    const worktree = "/Users/test/proj/.claude/worktrees/agent-alate";
    const file = join(subagentDir, "agent-alate.jsonl");
    writeFileSync(file, "");

    await deliverChange(file);
    expect(headReads).toHaveBeenCalledTimes(1);
    expect(manager.getSession(SESSION_ID)!.subagents).toHaveLength(0);

    appendFileSync(file, workingLogWithCwd(new Date().toISOString(), worktree));
    await deliverChange(file);

    expect(headReads).toHaveBeenCalledTimes(2);
    expect(manager.getSession(SESSION_ID)!.subagents[0].worktreePath).toBe(
      worktree,
    );

    await appendTurn(file);
    await appendTurn(file);

    expect(headReads).toHaveBeenCalledTimes(2);
  });
});

// The seed's offset must come from the same read as its entries. An offset
// from a later stat skips anything appended in between, and one past a
// half-written trailing line loses that line for good.
describe("ClaudeLogAdapter seed offset", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccmux-seed-offset-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const ts = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
  const line = (entry: object) => `${JSON.stringify(entry)}\n`;
  const prompt = line({
    type: "user",
    uuid: "u0",
    parentUuid: null,
    timestamp: ts(10_000),
    message: { role: "user", content: "run the tests" },
  });
  const toolUse = line({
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
  const toolResult = line({
    type: "user",
    uuid: "u1",
    parentUuid: "a1",
    timestamp: ts(5_000),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
    },
  });
  const endTurn = line({
    type: "assistant",
    uuid: "a2",
    parentUuid: "u1",
    timestamp: ts(4_000),
    message: {
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "All green." }],
    },
  });
  const turnDuration = line({
    type: "system",
    uuid: "s1",
    parentUuid: "a2",
    timestamp: ts(3_000),
    subtype: "turn_duration",
    durationMs: 7_000,
  });

  it("parses entries appended between the tail read and the offset stat", async () => {
    const path = join(dir, `${SESSION_ID}.jsonl`);
    writeFileSync(path, prompt + toolUse);
    const realReadTail = parser.readLogTailWithOffset;
    const tailRead = spyOn(parser, "readLogTailWithOffset").mockImplementation(
      async (p, n, m) => {
        const tail = await realReadTail(p, n, m);
        appendFileSync(path, toolResult + endTurn + turnDuration);
        return tail;
      },
    );
    try {
      const adapter = new ClaudeLogAdapter(new SessionManager(), dir);
      const { state, newOffset } = await adapter.deriveFullState(path);
      // The append really landed after the read: the seed saw only the
      // tool_use, and the catch-up read is what brings in the rest.
      expect(tailRead).toHaveBeenCalledTimes(1);
      expect(state.pendingTool).toBe("Bash");
      expect(newOffset).toBe(Buffer.byteLength(prompt + toolUse));
      const next = await adapter.deriveIncrementalState(path, newOffset, state);
      expect(next.hasNewEntries).toBe(true);
      const got = next.state;

      const truth = deriveStateFromEntries(
        parser.parseLogEntries(prompt + toolUse + toolResult + endTurn + turnDuration),
      );
      expect(truth.status).toBe("idle");
      expect(truth.pendingTool).toBeNull();
      expect({ status: got.status, pendingTool: got.pendingTool }).toEqual({
        status: truth.status,
        pendingTool: truth.pendingTool,
      });
    } finally {
      tailRead.mockRestore();
    }
  });

  it("does not drop a tail line that was half-written at seed time", async () => {
    const path = join(dir, `${SESSION_ID}.jsonl`);
    const cut = Math.floor(toolResult.length / 2);
    writeFileSync(path, prompt + toolUse + toolResult.slice(0, cut));
    const adapter = new ClaudeLogAdapter(new SessionManager(), dir);
    const { state, newOffset } = await adapter.deriveFullState(path);

    appendFileSync(path, toolResult.slice(cut));
    const next = await adapter.deriveIncrementalState(path, newOffset, state);

    const truth = deriveStateFromEntries(
      parser.parseLogEntries(prompt + toolUse + toolResult),
    );
    expect(truth.status).toBe("working");
    expect(truth.pendingTool).toBeNull();
    expect({
      status: next.state.status,
      pendingTool: next.state.pendingTool,
    }).toEqual({ status: truth.status, pendingTool: truth.pendingTool });
  });
});
