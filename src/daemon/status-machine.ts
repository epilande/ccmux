import type {
  LogEntry,
  AssistantLogEntry,
  UserLogEntry,
  ProgressLogEntry,
  ResultLogEntry,
  SummaryLogEntry,
  SystemLogEntry,
  QueueOperationLogEntry,
  ToolUseBlock,
  ToolResultContent,
} from "../types";
import type {
  SessionState,
  Session,
  SessionStatus,
  AttentionType,
} from "../types/session";
import {
  MAX_SESSION_PROMPTS,
  MAX_PROMPT_CHARS,
  MAX_PROMPTS_TOTAL_BYTES,
} from "../lib/config";
import { deriveProject } from "./project-derivation";
import { classifyClaudeUserEntry } from "./adapters/claude/user-entry";

/**
 * Append a user prompt to the capped prompt index. Trims and truncates the
 * text, pushes it as the newest entry, then drops oldest entries until both
 * the count (MAX_SESSION_PROMPTS) and total UTF-8 byte (MAX_PROMPTS_TOTAL_BYTES)
 * ceilings hold. Empty/whitespace-only text (or a non-string, e.g. a
 * JSON-valid log entry with `content: null`) is a no-op: the existing array is
 * returned unchanged (same reference) so callers detect "nothing to append".
 * Returns a new array on a real append.
 */
export function appendPrompt(
  prompts: string[] | undefined,
  text: string,
): string[] {
  const existing = prompts ?? [];
  // Defensive: a malformed but JSON-valid log entry can deliver a non-string
  // here; returning unchanged keeps the daemon's incremental read from
  // throwing (an unhandled rejection under `void this.processFile`).
  if (typeof text !== "string") return existing;
  const trimmed = text.trim();
  if (trimmed.length === 0) return existing;

  let entry = trimmed;
  if (entry.length > MAX_PROMPT_CHARS) {
    let cut = MAX_PROMPT_CHARS;
    // Don't slice a surrogate pair in half (would leave a lone surrogate).
    const code = entry.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    entry = entry.slice(0, cut);
  }

  const next = [...existing, entry];
  // Drop oldest until within the count cap.
  while (next.length > MAX_SESSION_PROMPTS) {
    next.shift();
  }
  // Drop oldest until within the total-bytes cap (keep at least the newest).
  let totalBytes = next.reduce(
    (sum, p) => sum + Buffer.byteLength(p, "utf-8"),
    0,
  );
  while (next.length > 1 && totalBytes > MAX_PROMPTS_TOTAL_BYTES) {
    const dropped = next.shift()!;
    totalBytes -= Buffer.byteLength(dropped, "utf-8");
  }
  return next;
}

/**
 * Initial session state
 */
export function createInitialState(): SessionState {
  return {
    status: "idle",
    attentionType: null,
    pendingTool: null,
    inPlanMode: false,
    hasActiveSubagent: false,
    pendingToolIds: undefined,
    pendingTaskIds: undefined,
    lastUserInputAt: undefined,
  };
}

/**
 * Process a log entry and return the new session state
 */
export function processEntry(
  entry: LogEntry,
  currentState: SessionState,
): SessionState {
  let next = processEntryByType(entry, currentState);
  // `turnCompleted` speaks for the turn that just ended, so anything that
  // starts work again outdates it.
  if (next.status !== "idle" && next.turnCompleted !== undefined) {
    next = { ...next, turnCompleted: undefined };
  }
  // Claude writes some entries with no `timestamp` (`mode`, `last-prompt`,
  // `ai-title`, `file-history-snapshot`, ...), and on a first turn they land
  // right after the prompt. The cascade reads `lastActivityAt` as the log's
  // freshness, so erasing it there scores the log at 0 and lets a marker's
  // idle from before the prompt win mid-turn.
  if (entry.timestamp === undefined) {
    return { ...next, lastActivityAt: currentState.lastActivityAt };
  }
  return next;
}

function processEntryByType(
  entry: LogEntry,
  currentState: SessionState,
): SessionState {
  switch (entry.type) {
    case "progress":
      return processProgressEntry(entry, currentState);
    case "result":
      return processResultEntry(entry, currentState);
    case "assistant":
      return processAssistantEntry(entry, currentState);
    case "user":
      return processUserEntry(entry, currentState);
    case "system":
      return processSystemEntry(entry, currentState);
    case "summary":
      return processSummaryEntry(entry, currentState);
    case "queue-operation":
      return processQueueOperationEntry(entry, currentState);
    case "unknown":
      return { ...currentState, lastActivityAt: entry.timestamp };
    default: {
      const exhaustive: never = entry;
      return exhaustive;
    }
  }
}

/**
 * Process a progress entry (SessionStart, SessionEnd, Stop, bash_progress)
 */
function processProgressEntry(
  entry: ProgressLogEntry,
  currentState: SessionState,
): SessionState {
  if (entry.data?.type === "bash_progress") {
    // Don't clear waiting state for non-Bash tools
    if (
      currentState.status === "waiting" &&
      currentState.pendingTool !== "Bash"
    ) {
      return { ...currentState, lastActivityAt: entry.timestamp };
    }
    return {
      ...currentState,
      status: "working",
      attentionType: null,
      pendingTool: "Bash",
      lastActivityAt: entry.timestamp,
    };
  }

  switch (entry.progress?.type) {
    case "SessionStart":
      return {
        ...createInitialState(),
        status: "idle",
        lastActivityAt: entry.timestamp,
      };
    case "SessionEnd":
    case "Stop":
      return {
        ...currentState,
        status: "idle",
        attentionType: null,
        pendingTool: null,
        pendingToolIds: undefined,
        pendingTaskIds: undefined,
        hasActiveSubagent: false,
        lastActivityAt: entry.timestamp,
        ...(entry.progress.type === "Stop" ? { turnCompleted: true } : {}),
      };
    default:
      return { ...currentState, lastActivityAt: entry.timestamp };
  }
}

/**
 * Process a result entry (turn completed)
 */
function processResultEntry(
  entry: ResultLogEntry,
  currentState: SessionState,
): SessionState {
  return {
    ...currentState,
    status: "idle",
    attentionType: null,
    pendingTool: null,
    pendingToolIds: undefined,
    pendingTaskIds: undefined,
    hasActiveSubagent: false,
    lastActivityAt: entry.timestamp,
    turnCompleted: true,
  };
}

/**
 * Process an assistant entry (tool calls, responses)
 */
function processAssistantEntry(
  entry: AssistantLogEntry,
  currentState: SessionState,
): SessionState {
  const { content } = entry.message;
  let newState = {
    ...currentState,
    lastActivityAt: entry.timestamp,
    version: entry.version || currentState.version,
    gitBranch: entry.gitBranch || currentState.gitBranch,
  };

  const toolUses = content.filter(
    (block): block is ToolUseBlock => block.type === "tool_use",
  );

  if (toolUses.length > 0) {
    const taskToolIds: string[] = [];
    let hasExitPlanMode = false;
    let exitPlanModeId: string | undefined;
    let hasAskUserQuestion = false;
    let askUserQuestionId: string | undefined;

    for (const tool of toolUses) {
      if (tool.name === "EnterPlanMode") {
        newState.inPlanMode = true;
      }

      if (tool.name === "ExitPlanMode") {
        hasExitPlanMode = true;
        exitPlanModeId = tool.id;
      }

      if (tool.name === "AskUserQuestion") {
        hasAskUserQuestion = true;
        askUserQuestionId = tool.id;
      }

      if (tool.name === "Task") {
        taskToolIds.push(tool.id);
      }
    }

    // Merge task IDs once (shared across all branches below)
    const existingTaskIds = currentState.pendingTaskIds || [];
    const mergedTaskIds = [...existingTaskIds, ...taskToolIds];
    const taskFields = {
      pendingTaskIds: mergedTaskIds.length > 0 ? mergedTaskIds : undefined,
      hasActiveSubagent:
        mergedTaskIds.length > 0 ? true : currentState.hasActiveSubagent,
    };

    // No log-derived permission waiting: a tool_use that would require
    // permission is NOT surfaced as `waiting` here. Claude Code defers writing
    // a permission-gated tool_use to the transcript until AFTER the user
    // resolves the prompt (verified against Claude Code 2.1.214), so a
    // tool_use we can see has already been approved and is executing — deriving
    // `waiting` from it only phantom-fires under auto-accept/bypass modes,
    // where the tool runs with no prompt on screen. Genuine prompts reach the
    // row through the Notification-hook marker instead. See the fuller
    // rationale on `getEffectiveStatus` below. An unresolved tool_use falls
    // through to the working-state logic.

    // ExitPlanMode → waiting for plan approval
    if (hasExitPlanMode) {
      return {
        ...newState,
        status: "waiting",
        attentionType: "plan_approval",
        pendingTool: "ExitPlanMode",
        pendingToolIds: [exitPlanModeId!],
        ...taskFields,
      };
    }

    // AskUserQuestion → waiting for user answer
    if (hasAskUserQuestion) {
      return {
        ...newState,
        status: "waiting",
        attentionType: "question",
        pendingTool: "AskUserQuestion",
        pendingToolIds: [askUserQuestionId!],
        ...taskFields,
      };
    }

    // Task tools → working with subagent
    if (taskToolIds.length > 0) {
      return {
        ...newState,
        status: "working",
        attentionType: null,
        pendingTool: "Task",
        hasActiveSubagent: true,
        pendingTaskIds: mergedTaskIds,
      };
    }

    // A tool_use arriving while a plan/question wait is still pending
    // (pendingToolIds tracks the ExitPlanMode/AskUserQuestion tool) must not
    // clear that wait; carry the pending IDs forward until their tool_result
    // resolves them in `processUserEntry`.
    const existingPendingIds = currentState.pendingToolIds || [];
    if (existingPendingIds.length > 0) {
      return { ...newState, pendingToolIds: existingPendingIds };
    }

    return {
      ...newState,
      status: "working",
      attentionType: null,
      pendingTool: toolUses[0].name,
    };
  }

  // Claude Code writes one transcript entry per content block and stamps each
  // with the message's FINAL stop_reason, so a `thinking` block's entry can
  // carry `end_turn` while the `text` block that answers is still being
  // generated (it can land seconds later, under the same `message.id`).
  // Ending the turn there idles the row early, marks it unread, and fires
  // "Finished" before there is a reply. So a thinking-only entry is never
  // terminal; the entry after it is. None of ~280 sampled split messages
  // ended on thinking alone, and one that did would still resolve:
  // `turn_duration` (`processSystemEntry`) in interactive sessions,
  // otherwise the reconciler's stale-pane sweep, the dead-process check, or
  // the no-PID mtime net (`resolveDeadProcessState`).
  const thinkingOnly =
    content.length > 0 &&
    content.every(
      (block) =>
        block.type === "thinking" || block.type === "redacted_thinking",
    );

  // `stop_sequence` is terminal like `end_turn`: the model stopped at a
  // configured stop string, so the turn is over. Background agents commonly
  // end their transcripts with it (observed live), and treating it as
  // terminal makes their completion instant instead of waiting out the
  // silence-based stale sweep.
  //
  // It is also the model's own record that the turn ran to its end
  // (`turnCompleted`): an interrupted turn's last entry carries no
  // `stop_reason` (checked on 2.1.346), and this entry can be read, and idle
  // the row, before the `turn_duration` that follows it.
  if (
    !thinkingOnly &&
    (entry.message.stop_reason === "end_turn" ||
      entry.message.stop_reason === "stop_sequence")
  ) {
    return {
      ...newState,
      turnCompleted: true,
      status: "idle",
      attentionType: null,
      pendingTool: null,
      pendingToolIds: undefined,
      pendingTaskIds: undefined,
      hasActiveSubagent: false,
    };
  }

  // Streaming content - preserve current status
  return newState;
}

/**
 * Process a user entry (tool results, messages)
 */
function processUserEntry(
  entry: UserLogEntry,
  currentState: SessionState,
): SessionState {
  const { content } = entry.message;

  const cwd = entry.cwd || currentState.cwd;
  const project = cwd
    ? deriveProject(cwd, currentState.project ?? "unknown")
    : currentState.project;
  const version = entry.version || currentState.version;
  const gitBranch = entry.gitBranch || currentState.gitBranch;

  // Claude's own bookkeeping (a local command like `/clear` or `/model`,
  // isMeta context) runs no turn, so it moves neither the status nor the
  // prompt index. Nor `lastActivityAt`: the cascade reads it as the log's
  // freshness, and bumping it for an entry that says nothing about status
  // would let a stale log status outrank a newer marker.
  const kind = classifyClaudeUserEntry(entry);
  if (kind === "bookkeeping") {
    return { ...currentState, cwd, project, version, gitBranch };
  }

  // An interrupt ends the turn the way `turn_duration` does, and nothing
  // else would say so: Claude fires no Stop hook for it, and the entry is a
  // text array the branch below would read as tool results resuming the
  // turn. Without this the row stays `working` until the stale-pane check
  // catches up, which lets the picker's `i` send a second key into the
  // composer the first one returned it to.
  if (kind === "interrupt") {
    return {
      ...currentState,
      turnCompleted: undefined,
      status: "idle",
      attentionType: null,
      pendingTool: null,
      pendingToolIds: undefined,
      pendingTaskIds: undefined,
      hasActiveSubagent: false,
      cwd,
      project,
      version,
      gitBranch,
      lastActivityAt: entry.timestamp,
    };
  }

  // When user provides input after ExitPlanMode, exit plan mode
  const inPlanMode =
    kind !== "injected" && currentState.pendingTool === "ExitPlanMode"
      ? false
      : currentState.inPlanMode;

  // Tool results resume the turn they interrupted. An injected message is
  // handled the same way with no results: it starts a turn (which may be all
  // thinking and text, so nothing else would mark it working), but it is not
  // user input and must not clear a plan/question wait.
  if (Array.isArray(content) || kind === "injected") {
    // Extract tool_use_ids from the results
    const resultIds = Array.isArray(content)
      ? (content as ToolResultContent[])
          .filter((c) => c.type === "tool_result" && c.tool_use_id)
          .map((c) => c.tool_use_id)
      : [];

    // Remove resolved tool IDs from pending list
    let remainingPendingIds = currentState.pendingToolIds || [];
    if (resultIds.length > 0 && remainingPendingIds.length > 0) {
      remainingPendingIds = remainingPendingIds.filter(
        (id) => !resultIds.includes(id),
      );
    }

    // Check if any completed tools were Task tools
    const pendingTaskIds = currentState.pendingTaskIds || [];
    const remainingTaskIds = pendingTaskIds.filter(
      (id) => !resultIds.includes(id),
    );

    // Clear hasActiveSubagent only when ALL Task tools have completed
    const hasActiveSubagent = remainingTaskIds.length > 0;

    // If there are still pending plan/question waits (ExitPlanMode /
    // AskUserQuestion tool IDs), stay in waiting state
    if (remainingPendingIds.length > 0) {
      return {
        ...currentState,
        pendingToolIds: remainingPendingIds,
        pendingTaskIds:
          remainingTaskIds.length > 0 ? remainingTaskIds : undefined,
        inPlanMode,
        hasActiveSubagent,
        cwd,
        project,
        version,
        gitBranch,
        lastActivityAt: entry.timestamp,
      };
    }

    // All pending tools resolved - Claude is working again
    return {
      ...currentState,
      status: "working",
      attentionType: null,
      pendingTool: null,
      pendingToolIds: undefined,
      pendingTaskIds:
        remainingTaskIds.length > 0 ? remainingTaskIds : undefined,
      inPlanMode,
      hasActiveSubagent,
      cwd,
      project,
      version,
      gitBranch,
      lastActivityAt: entry.timestamp,
    };
  }

  // User message - Claude will start working. A prompt-type slash command
  // lands here too; its markup is the prompt the TUI reduces to `/name args`.
  // Also clear hasActiveSubagent on new user message (session reset)
  // Track lastUserInputAt for stable sorting (only actual user input, not tool results)
  return {
    ...currentState,
    status: "working",
    attentionType: null,
    pendingTool: null,
    pendingToolIds: undefined,
    inPlanMode,
    hasActiveSubagent: false,
    cwd,
    project,
    version,
    gitBranch,
    lastActivityAt: entry.timestamp,
    lastUserInputAt: entry.timestamp,
    lastPrompt: content as string,
    prompts: appendPrompt(currentState.prompts, content as string),
  };
}

/**
 * Process a system entry (turn_duration, stop_hook_summary, etc.)
 */
function processSystemEntry(
  entry: SystemLogEntry,
  currentState: SessionState,
): SessionState {
  // A Stop hook that blocks writes its summary right AFTER the "Stop hook
  // feedback" entry that starts Claude's continuation, so that summary must
  // not end the turn. It can't say it blocked (a hook that merely failed
  // lists `hookErrors` too), but a failed hook's summary follows the end_turn
  // that already ended the turn, so skipping every summary with errors is
  // safe.
  const hasHookErrors =
    Array.isArray(entry.hookErrors) && entry.hookErrors.length > 0;
  if (
    entry.subtype === "turn_duration" ||
    (entry.subtype === "stop_hook_summary" && !hasHookErrors)
  ) {
    return {
      ...currentState,
      status: "idle",
      attentionType: null,
      pendingTool: null,
      pendingToolIds: undefined,
      pendingTaskIds: undefined,
      hasActiveSubagent: false,
      lastActivityAt: entry.timestamp,
      // Written only when a turn runs to its end: an interrupt leaves its
      // own record and no `turn_duration` (Claude Code 2.1.346).
      turnCompleted: true,
    };
  }
  return { ...currentState, lastActivityAt: entry.timestamp };
}

/**
 * Process a summary entry (conversation summary/end)
 */
function processSummaryEntry(
  entry: SummaryLogEntry,
  currentState: SessionState,
): SessionState {
  return {
    ...currentState,
    status: "idle",
    attentionType: null,
    pendingTool: null,
    pendingToolIds: undefined,
    pendingTaskIds: undefined,
    hasActiveSubagent: false,
    inPlanMode: false,
    lastActivityAt: entry.timestamp,
  };
}

/**
 * Process a queue-operation entry (user input enqueue/dequeue)
 */
function processQueueOperationEntry(
  entry: QueueOperationLogEntry,
  currentState: SessionState,
): SessionState {
  if (entry.operation === "enqueue") {
    return {
      ...currentState,
      status: "working",
      attentionType: null,
      pendingTool: null,
      pendingToolIds: undefined,
      lastActivityAt: entry.timestamp,
    };
  }
  return { ...currentState, lastActivityAt: entry.timestamp };
}

/**
 * Apply log entries to a state, returning the new state
 * Used for both initial state derivation and incremental updates
 */
export function applyEntriesToState(
  currentState: SessionState,
  entries: LogEntry[],
): SessionState {
  let state = currentState;

  for (const entry of entries) {
    try {
      state = processEntry(entry, state);
    } catch {
      // Skip malformed entries
    }
  }

  return state;
}

/**
 * Process multiple log entries to derive current state from scratch
 */
export function deriveStateFromEntries(entries: LogEntry[]): SessionState {
  return applyEntriesToState(createInitialState(), entries);
}

/**
 * Effective status result including subagent information
 */
interface EffectiveStatus {
  status: SessionStatus;
  attentionType: AttentionType;
  fromSubagent: boolean;
}

/**
 * Get the effective status of a session, considering subagent states.
 *
 * Active subagents (working OR waiting) lift an idle parent to `working`:
 * a lead sitting at its prompt while its agents run must never render as
 * idle/"done", because the session's work provably isn't finished. The
 * parent reading `idle` is the NORMAL background-agent state, not an
 * anomaly: the `Agent` tool acks instantly and the lead genuinely ends its
 * turn while its agents keep working in their own logs.
 *
 * Neither a subagent's `waiting` nor a MAIN transcript's unresolved
 * tool_use is surfaced as permission-waiting from the log. The signal is
 * log-derived, and a tool mid-execution and a genuine approval prompt are
 * indistinguishable in the transcript: Claude Code defers writing a
 * permission-gated tool_use until AFTER the user resolves the prompt
 * (verified against Claude Code 2.1.214), so any tool_use we can read has
 * already been approved and is running. Deriving `waiting` from it only
 * phantom-fires under auto-accept/`--dangerously-skip-permissions`/
 * `defaultMode: "auto"` (a tool executes with no prompt on screen), and
 * would false-alarm on every long Bash run under bypassPermissions.
 * Genuine prompts reach the row through the higher-fidelity signals: for
 * native Claude sessions the `Notification` hook fires and the marker
 * becomes `waiting_permission`; for pane-tracked sessions the terminal
 * detector reads the prompt off the pane. `processAssistantEntry` was the
 * main-transcript source of this permission inference and no longer derives
 * it (a would-require-permission tool_use is `working`), extending the
 * decision made earlier for subagents. ExitPlanMode/AskUserQuestion still
 * derive their own `waiting` from the main transcript, but only as a
 * best-effort, when-flushed signal: their tool_use is often NOT in the JSONL
 * during the wait (AskUserQuestion's is absent, ExitPlanMode's is frequently
 * deferred — see docs/agent-adapters.md), so the marker/pane path is the
 * authoritative source for those too; the log inference just catches the
 * cases where the entry is present. This intentionally includes `question`
 * (AskUserQuestion) for subagents: a subagent's prompt is answered in the
 * lead's pane, where the parent's own signals already turn the row red.
 *
 * Staleness is bounded by the reconciler: idle subagents self-evict via
 * updateSubagent, and silent active ones are downgraded by the stale
 * sweep (SUBAGENT_STALE_TIMEOUT_MS).
 */
export function getEffectiveStatus(session: Session): EffectiveStatus {
  if (
    session.status === "idle" &&
    session.subagents.some(
      (sub) => sub.status === "working" || sub.status === "waiting",
    )
  ) {
    return { status: "working", attentionType: null, fromSubagent: true };
  }

  return {
    status: session.status,
    attentionType: session.attentionType,
    fromSubagent: false,
  };
}

/** Safety net timeout for sessions without a known PID (10 minutes) */
const NO_PID_SAFETY_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Resolve state for a "working" session based on PID liveness.
 * Replaces time-based stale timeout with process liveness checks.
 *
 * @param state - Current session state
 * @param isProcessAlive - true if PID is alive, false if dead, null if no PID known
 * @param logFileMtimeMs - Log file mtime in ms (safety net for no-PID
 *   sessions). `null` means a log is linked but missing or unreadable (it
 *   will never append again), which counts as silent past any timeout;
 *   `undefined` means no log is linked, so there is no mtime signal at all.
 */
export function resolveDeadProcessState(
  state: SessionState,
  isProcessAlive: boolean | null,
  logFileMtimeMs?: number | null,
): SessionState {
  // Only act on "working" sessions
  if (state.status !== "working") {
    return state;
  }

  // Process is alive → trust log-derived state
  if (isProcessAlive === true) {
    return state;
  }

  // Process is dead → reset to idle (crashed without end-of-turn entry)
  if (isProcessAlive === false) {
    return {
      ...state,
      status: "idle",
      attentionType: null,
      pendingTool: null,
      pendingToolIds: undefined,
      pendingTaskIds: undefined,
      hasActiveSubagent: false,
    };
  }

  // No PID known → use log file mtime as safety net. A missing/unreadable
  // log (`null`) will never append again, so it is silent past any timeout.
  if (logFileMtimeMs !== undefined) {
    const elapsed =
      logFileMtimeMs === null
        ? Number.POSITIVE_INFINITY
        : Date.now() - logFileMtimeMs;
    if (elapsed > NO_PID_SAFETY_TIMEOUT_MS) {
      return {
        ...state,
        status: "idle",
        attentionType: null,
        pendingTool: null,
        pendingToolIds: undefined,
        pendingTaskIds: undefined,
        hasActiveSubagent: false,
      };
    }
  }

  return state;
}
