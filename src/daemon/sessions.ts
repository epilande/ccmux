import { EventEmitter } from "events";
import type {
  AttentionState,
  AttentionType,
  Session,
  SessionState,
  SessionStatus,
  SubagentState,
  BackgroundChild,
  BackgroundInFlight,
} from "../types/session";
import { decodeProjectPath, extractProjectInfo } from "./parser";
import { appendPrompt } from "./status-machine";
import { getSessionPidMarker } from "./session-markers";
import { deriveProject } from "./project-derivation";
import { encodeProjectPath, findSoftEvictTargets } from "./binder/primitives";
import { worktreeCheckoutRoot } from "../lib/worktree-paths";
import { INTERRUPT_TAG_TTL_MS } from "../lib/interrupt";
import type { KeySendOutcome } from "./pane-io";

interface PaneTrackedSessionInput {
  agentType: string;
  paneId: string;
  cwd: string;
  pid: number | null;
  nativeSessionId?: string;
}

/**
 * Derive a pane-tracked session's stable id from its pane + agent type.
 * `createPaneTrackedSession` uses this to find/create the row. Kept
 * module-private: the id scheme is `SessionManager`'s implementation detail,
 * not something callers should depend on (see
 * `SessionManager.getResolvedNativeSessionId`, which looks up by pane
 * without exposing it).
 */
function derivePaneTrackedSessionId(paneId: string, agentType: string): string {
  const paneNumberMatch = paneId.match(/^%(\d+)$/);
  const paneToken = paneNumberMatch ? `pane${paneNumberMatch[1]}` : "pane";
  return `${agentType}_${paneToken}`;
}

/**
 * Inputs for a Claude background (background-agent) session. Identity fields
 * follow the background-source rules: `daemonShort` is the stable
 * dedup key (`Session.id`), `nativeSessionId` is `state.json.resumeSessionId`,
 * and `logPath` is `state.json.linkScanPath` VERBATIM (never reconstructed).
 */
interface BackgroundSessionInput {
  daemonShort: string;
  pid: number | null;
  cwd: string;
  nativeSessionId?: string;
  logPath: string | null;
  version: string | null;
  status: SessionStatus;
  attentionType: AttentionType;
  pendingTool: string | null;
  backgroundDetail?: string;
  backgroundResult?: string;
  backgroundChildren?: BackgroundChild[];
  backgroundInFlight?: BackgroundInFlight;
  lastPrompt: string | null;
  lastActivityAt: string | null;
}

/**
 * Structural equality for `backgroundChildren`. Treats `undefined` and `[]`
 * as equal so a never-set field doesn't churn into an empty array.
 */
function backgroundChildrenEqual(
  a: BackgroundChild[] | undefined,
  b: BackgroundChild[] | undefined,
): boolean {
  const aLen = a?.length ?? 0;
  const bLen = b?.length ?? 0;
  if (aLen !== bLen) return false;
  for (let i = 0; i < aLen; i++) {
    if (
      a![i].id !== b![i].id ||
      a![i].href !== b![i].href ||
      a![i].kind !== b![i].kind
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Structural equality for `backgroundInFlight`. Treats `undefined` and `{}`
 * as equal so a never-set field doesn't churn into an empty object.
 */
function backgroundInFlightEqual(
  a: BackgroundInFlight | undefined,
  b: BackgroundInFlight | undefined,
): boolean {
  if (a?.tasks !== b?.tasks || a?.queued !== b?.queued) return false;
  const aKinds = a?.kinds ?? [];
  const bKinds = b?.kinds ?? [];
  if (aKinds.length !== bKinds.length) return false;
  return aKinds.every((kind, i) => kind === bKinds[i]);
}

/** Shallow element-wise equality for two string arrays. */
function arraysShallowEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isPaneTrackedSession(session: Session): boolean {
  return session.trackingMode === "pane";
}

export function isPaneTrackedClaudeSession(session: Session): boolean {
  return session.agentType === "claude" && session.trackingMode === "pane";
}

export function isBackgroundSession(session: Session): boolean {
  return session.trackingMode === "background";
}

/**
 * Whether a session should be surfaced to clients. Pane-tracked/native
 * sessions are visible once they have a tmux pane; background
 * (background-agent) sessions are paneless by nature and visible from
 * creation (their `created` event IS their visible moment). Shared by the
 * server's session lists and the tmux status bar so a count never names a
 * session the picker hides.
 */
export function isVisibleSession(
  s: Readonly<Pick<Session, "tmuxPane" | "trackingMode" | "logPath">>,
): boolean {
  return (
    s.tmuxPane !== null ||
    s.trackingMode === "background" ||
    // Transcript-backed native sessions are visible even without a pane:
    // when the binder refuses to guess (ambiguous
    // evidence) the row must be VISIBLY unbound, not hidden — an unbound
    // row self-corrects (marker arrival, rebind attempt) or is reaped by
    // the zombie cleanup, and hiding it would just re-disguise the
    // refusal as a missing session. Pane-tracked sessions keep the
    // pane-gated promotion: their existence IS their pane.
    (s.trackingMode === "native" && s.logPath !== null)
  );
}

/**
 * Whether a cwd read out of a log entry may replace the session's current
 * one.
 *
 * It may, except in one case: an orchestrator must not adopt a TEAMMATE's
 * worktree as its own. Claude Code writes entries into the parent's
 * transcript carrying the isolated worktree's cwd while the Agent tool works
 * there, and the last one wins — so a lead sitting at the repo root ends up
 * reporting `…/.claude/worktrees/agent-ae470…` as its directory (observed
 * live: the session's pane was at the repo root while its cwd named a
 * teammate's worktree). Everything keyed off cwd goes with it: the project
 * name, the worktree row the session is attributed to, and the grouping.
 *
 * A transcript marker would be better and there is none. The entries that
 * carry a teammate's cwd are `isSidechain: false` with no `agentId` — they
 * are ordinary parent entries, indistinguishable in shape from the ones that
 * name the parent's own directory. (The subagent's OWN transcript does carry
 * both fields, but it lives in a separate file and never feeds this path.)
 * So the rule is about paths, deliberately and narrowly:
 *
 * - only ever REFUSES a move INTO an agent worktree, never out of one;
 * - only when the session already HAS a cwd, so a first observation still
 *   lands (a session genuinely started inside one is unaffected);
 * - and never when the session is already inside that same worktree, so a
 *   session that really does live there keeps tracking its own subdirectories
 *   (this very session is one);
 * - and never when `current` is the LOSSY DECODE of `next` (issue #156).
 *   `decodeProjectPath` turns every `-` in the encoded project dir back into
 *   `/`, so a session in `…/worktrees/add-tags` can start life holding
 *   `…/worktrees/add/tags` — which prefix-matches nothing, so the refusal
 *   would make that corruption PERMANENT, and permanent in exactly the place
 *   the guard is about.
 *
 *   The test is the round trip, not encode-equality. Encoding maps every
 *   non-alphanumeric to `-`, so it is many-to-one over punctuation and
 *   `…/add_tags` encodes the same as `…/add-tags` — equal encodes would let
 *   a session in one adopt a drifted entry naming its sibling. Asking
 *   whether `current` is exactly what decoding `next`'s encoded form
 *   produces admits the corruption this heals and nothing else.
 */
export function adoptsLoggedCwd(current: string | null, next: string): boolean {
  const target = worktreeCheckoutRoot(next);
  if (!target || !current) return true;
  if (current === target || current.startsWith(`${target}/`)) return true;
  return decodeProjectPath(encodeProjectPath(next)) === current;
}

/**
 * Stable identifier to use for marker-cache lookups, resume commands, and
 * display. Pane-tracked sessions begin life with a synthetic `session.id`
 * (e.g. `codex_pane963`) and receive a real UUID in `nativeSessionId` once
 * the hook-driven enrichment handoff completes. Callers that need a stable
 * identity across that handoff must prefer `nativeSessionId`.
 *
 * Note: this is NOT for user-facing "(unresolved)" display. Callers that
 * want a placeholder when `nativeSessionId` is absent should handle that
 * separately (see `src/commands/debug.ts`).
 */
export function getMarkerKey(session: Session): string {
  return session.nativeSessionId ?? session.id;
}

type SessionEventType = "created" | "updated" | "removed";

/**
 * One session's interrupt tag (`SessionManager.markInterruptSending`). Live
 * for {@link INTERRUPT_TAG_TTL_MS} from `at`, the time the interrupt's first
 * key went out. Bounded so that keys which missed cannot hold a session
 * forever.
 */
interface InterruptTag {
  at: number;
  /** The key that stops the turn went out: the turn's next drop to idle is
   *  the user's stop, not a finish. Without it the tag is only the guard
   *  against a second interrupt. */
  attributed: boolean;
  /** The stopping key is on its way and tmux has not said whether it got
   *  there. A drop to idle meanwhile is held until it does
   *  (`settleInterruptDelivery`): a key that never left stopped nothing. */
  deliveryPending?: boolean;
}

export interface SessionEvent {
  type: SessionEventType;
  session?: Session;
  sessionId?: string;
}

/**
 * Outcome of {@link SessionManager.setNativeSessionId}. A plain boolean
 * conflated two very different "false" cases; callers need to tell them apart:
 * - `"set"`      — the id was newly assigned to this session.
 * - `"noop"`     — nothing changed because the session is gone OR it already
 *                  holds this exact id (a benign re-fire, e.g. a resumed
 *                  marker). Callers treat this as success and proceed.
 * - `"conflict"` — another live session already owns this id, so it was NOT
 *                  assigned. Callers MUST skip any follow-on enrichment that
 *                  assumes this session owns the id (log path, transcript
 *                  processing, marker-derived state); proceeding would strand
 *                  that enrichment on the wrong row and block marker routing.
 */
export type SetNativeSessionIdResult = "set" | "noop" | "conflict";

/**
 * Session manager - maintains in-memory session state
 */
export class SessionManager extends EventEmitter {
  private sessions: Map<string, Session> = new Map();

  /**
   * The interrupt tag of each session ccmux is typing, or just typed,
   * interrupt keys into, keyed by session id. Two things with one lifetime
   * (see {@link InterruptTag}): the duplicate guard, and the attribution of
   * the turn's end to the user's stop. Both end with the turn they were set
   * on: its drop to idle consumes the tag, and a prompt newer than the tag
   * drops it even when no idle was ever seen in between. Not on `Session`:
   * it is the daemon's own bookkeeping, and what clients need from it is the
   * `endReason` it leaves.
   */
  private interruptTags: Map<string, InterruptTag> = new Map();

  /**
   * Updates held back while a session's stopping key is in flight, keyed by
   * session id: the drop to idle that arrived first, and every update after
   * it, in order. Whether that drop is the user's stop or a finish turns on
   * whether the key got there, and the edge's effects (`endReason`, which
   * the notifier and attention read as it is emitted) cannot be taken back.
   * Held for one `tmux send-keys`, released by `settleInterruptDelivery`.
   */
  private heldUpdates: Map<string, Partial<SessionState>[]> = new Map();

  /** @param now The clock the interrupt tag's expiry reads. */
  constructor(private readonly now: () => number = Date.now) {
    super();
  }

  /**
   * How recently `setNativeSessionId` must have landed for
   * `getResolvedNativeSessionId` to hand back its cached value instead of
   * telling the caller to re-resolve (issue #55 follow-up). Bounds how long
   * a stale pane-tracked cache (no hooks installed, `/new` opened a
   * different session file under the same pid) can point at a dead session
   * before the daemon's periodic lsof re-resolves it.
   */
  private static readonly NATIVE_SESSION_ID_CACHE_TTL_MS = 60_000;

  /**
   * Last time each pane-tracked session's `nativeSessionId` was (re-)set by
   * `setNativeSessionId`, keyed by session id. Populated by both resolution
   * paths that call that setter: the daemon's per-tick lsof resolution and
   * marker-backed hook adapters. Read by `getResolvedNativeSessionId` to
   * bound how long the lsof-skip cache (issue #55) may go unrefreshed.
   */
  private nativeSessionResolvedAt: Map<string, number> = new Map();

  /**
   * Bumped on every real `attentionState` change, keyed by session id. Lets
   * an async decision taken against one attention state (a finish verdict
   * waiting on tmux) tell that an acknowledgment landed in the meantime,
   * even one that came and decayed back to the same value. Not on `Session`
   * because no client reads it.
   */
  private attentionRevisions: Map<string, number> = new Map();

  /**
   * Bumped on every `status` edge, keyed by session id: the edge identity
   * for listeners that must see each transition exactly once. Unlike
   * `statusChangedAt`, two edges in the same millisecond never share it.
   */
  private statusRevisions: Map<string, number> = new Map();

  /**
   * Clear a pane-tracked session's per-run enrichment (status, activity,
   * log path, optionally native id). Used when the underlying process
   * changes so the row does not carry the previous run's identity — for
   * every pane-tracked agent, not just Claude (a codex/cursor/
   * pi/opencode relaunch in the same pane must not inherit the dead run's
   * `nativeSessionId`/`logPath` and keep showing its transcript).
   */
  private resetPaneTrackedSessionState(
    session: Session,
    options: {
      clearNativeSessionId?: boolean;
      clearLogPath?: boolean;
    } = {},
  ): boolean {
    if (!isPaneTrackedSession(session)) {
      return false;
    }

    let changed = false;

    // A reset is an edge with no previous status, so it outdates any finish
    // of the previous run still being decided without reading as one.
    if (session.status !== "idle" || session.statusChangedAt !== null) {
      this.bumpStatusRevision(session.id);
    }
    // A replaced agent is not the turn an interrupt was sent to.
    this.interruptTags.delete(session.id);
    this.heldUpdates.delete(session.id);
    if (session.endReason != null) {
      session.endReason = null;
      changed = true;
    }
    if (session.status !== "idle") {
      session.status = "idle";
      changed = true;
    }
    if (session.attentionType !== null) {
      session.attentionType = null;
      changed = true;
    }
    if (session.pendingTool !== null) {
      session.pendingTool = null;
      changed = true;
    }
    if (session.inPlanMode) {
      session.inPlanMode = false;
      changed = true;
    }
    if (session.lastActivityAt !== null) {
      session.lastActivityAt = null;
      changed = true;
    }
    if (session.lastUserInputAt !== null) {
      session.lastUserInputAt = null;
      changed = true;
    }
    if (session.subagents.length > 0) {
      session.subagents = [];
      changed = true;
    }
    if (session.gitBranch !== null) {
      session.gitBranch = null;
      changed = true;
    }
    if (options.clearLogPath !== false && session.logPath !== null) {
      session.logPath = null;
      changed = true;
    }
    if (options.clearNativeSessionId && session.nativeSessionId !== undefined) {
      session.nativeSessionId = undefined;
      changed = true;
    }
    if (session.previousStatus !== null) {
      session.previousStatus = null;
      changed = true;
    }
    if (session.statusChangedAt !== null) {
      session.statusChangedAt = null;
      changed = true;
    }
    if (session.lastPrompt !== null) {
      session.lastPrompt = null;
      changed = true;
    }
    if (session.prompts.length > 0) {
      // Drop the dead run's prompt history so the reused row isn't searchable
      // by the previous session's prompts.
      session.prompts = [];
      changed = true;
    }

    return changed;
  }

  /**
   * Create a new session from a log file path.
   *
   * `knownCwd` is the session's REAL working directory when the caller has
   * one (the transcript's own `cwd` field, the bound pane's process cwd, a
   * migration binding). Without it the cwd is derived from the log path, and
   * for Claude that derivation is a guess: the project dir name encodes `/`
   * as `-`, so `decodeProjectPath` cannot tell a hyphen that was in a
   * directory name from a separator and turns `notes-cli` into `notes/cli`
   * (issue #156). Every caller that CAN know passes it, so the guess is the
   * last resort rather than the default.
   *
   * An id that already exists is returned untouched, with no event. Creating
   * over it would swap a bound, possibly working session for a fresh unbound
   * idle one and emit a second `created`, which the TUI used to append as a
   * frozen duplicate row. Racing adds for one transcript did exactly that;
   * the watcher re-checks before creating, and this keeps every other caller
   * from doing it again.
   */
  createSession(
    sessionId: string,
    logPath: string,
    agentType: string = "claude",
    knownCwd?: string | null,
  ): Session {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;

    const derived = extractProjectInfo(logPath);
    const cwd = knownCwd || derived.cwd;
    const project = knownCwd
      ? deriveProject(knownCwd, derived.project)
      : derived.project;

    const session: Session = {
      id: sessionId,
      agentType,
      trackingMode: "native",
      nativeSessionId: sessionId,
      project,
      cwd,
      logPath,
      status: "idle",
      attentionType: null,
      pendingTool: null,
      inPlanMode: false,
      tmuxPane: null,
      updatedAt: new Date(),
      lastActivityAt: null,
      lastUserInputAt: null,
      subagents: [],
      gitBranch: null,
      version: null,
      pid: null,
      statusChangedAt: null,
      attentionGeneration: 0,
      previousStatus: null,
      attentionState: null,
      lastSeenAt: null,
      lastPrompt: null,
      prompts: [],
    };

    this.sessions.set(sessionId, session);
    this.emit("change", { type: "created", session } as SessionEvent);

    return session;
  }

  /**
   * Create a process-only pane-tracked session for pane-tracked agents.
   */
  createPaneTrackedSession(input: PaneTrackedSessionInput): Session {
    const sessionId = derivePaneTrackedSessionId(input.paneId, input.agentType);
    const project = deriveProject(input.cwd, input.agentType);

    const existing = this.sessions.get(sessionId);
    if (existing) {
      let changed = false;
      const pidChanged = existing.pid !== input.pid;

      // Pane reuse: a different process in this pane means a new run —
      // clear the previous run's identity for ALL pane-tracked agents,
      // not just Claude. The new run's own marker / rollout
      // link re-enriches it. Gated on pidChanged ONLY: a new run always
      // has a new pid, while a cwd-only change with the same pid is the
      // same run (a chdir, or a transient lsof miss making the caller fall
      // back to `pane.currentPath`) — resetting identity there would
      // flicker a live session's nativeSessionId/logPath.
      if (pidChanged) {
        if (
          this.resetPaneTrackedSessionState(existing, {
            clearNativeSessionId: true,
          })
        ) {
          changed = true;
        }
      }

      if (existing.cwd !== input.cwd) {
        existing.cwd = input.cwd;
        existing.project = project;
        changed = true;
      }
      if (existing.tmuxPane !== input.paneId) {
        existing.tmuxPane = input.paneId;
        changed = true;
      }
      if (existing.pid !== input.pid) {
        existing.pid = input.pid;
        // Force version refresh when the underlying process changes.
        existing.version = null;
        changed = true;
      }
      if (
        input.nativeSessionId &&
        existing.nativeSessionId !== input.nativeSessionId
      ) {
        // Pane-reuse path: a new agent process on the same pane reports a
        // new nativeSessionId, so we overwrite. Unlike `setNativeSessionId`
        // this does NOT refuse duplicates because the pane key already
        // scopes the write; a cross-pane collision here would surface as
        // an undefined `resolveSessionForMarkerEvent` result (pinned by
        // the defensive resolver test in sessions.test.ts).
        existing.nativeSessionId = input.nativeSessionId;
        changed = true;
      }
      if (changed) {
        existing.updatedAt = new Date();
        this.emit("change", {
          type: "updated",
          session: existing,
        } as SessionEvent);
      }
      return existing;
    }

    const session: Session = {
      id: sessionId,
      agentType: input.agentType,
      trackingMode: "pane",
      nativeSessionId: input.nativeSessionId,
      project,
      cwd: input.cwd,
      logPath: null,
      status: "idle",
      attentionType: null,
      pendingTool: null,
      inPlanMode: false,
      tmuxPane: input.paneId,
      updatedAt: new Date(),
      lastActivityAt: null,
      lastUserInputAt: null,
      subagents: [],
      gitBranch: null,
      version: null,
      pid: input.pid,
      statusChangedAt: null,
      attentionGeneration: 0,
      previousStatus: null,
      attentionState: null,
      lastSeenAt: null,
      lastPrompt: null,
      prompts: [],
    };

    this.sessions.set(session.id, session);
    this.emit("change", { type: "created", session } as SessionEvent);
    return session;
  }

  /**
   * Create a Claude background (background-agent) session. Paneless by
   * nature: `tmuxPane` is always null. Keyed by `daemonShort`. The
   * `claude-background` source is the sole authority for these rows; updates
   * flow through `updateSession` + the dedicated setters, and removal happens
   * only when the short drops from `roster.workers`.
   */
  createBackgroundSession(input: BackgroundSessionInput): Session {
    const project = deriveProject(input.cwd, "claude");

    const session: Session = {
      id: input.daemonShort,
      agentType: "claude",
      trackingMode: "background",
      nativeSessionId: input.nativeSessionId,
      project,
      cwd: input.cwd,
      logPath: input.logPath,
      status: input.status,
      attentionType: input.attentionType,
      pendingTool: input.pendingTool,
      inPlanMode: false,
      tmuxPane: null,
      updatedAt: new Date(),
      lastActivityAt: input.lastActivityAt,
      lastUserInputAt: null,
      subagents: [],
      gitBranch: null,
      version: input.version,
      pid: input.pid,
      statusChangedAt: null,
      attentionGeneration: 0,
      previousStatus: null,
      attentionState: null,
      lastSeenAt: null,
      lastPrompt: input.lastPrompt,
      prompts: input.lastPrompt ? [input.lastPrompt] : [],
      backgroundDetail: input.backgroundDetail,
      backgroundResult: input.backgroundResult,
      backgroundChildren: input.backgroundChildren,
      backgroundInFlight: input.backgroundInFlight,
    };

    this.sessions.set(session.id, session);
    this.emit("change", { type: "created", session } as SessionEvent);
    return session;
  }

  /**
   * Update a session with new state
   */
  updateSession(sessionId: string, state: Partial<SessionState>): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    // Queued behind a held drop to idle, to keep the order they came in.
    const held = this.heldUpdates.get(sessionId);
    if (held) {
      held.push(state);
      return true;
    }

    let changed = false;

    // A prompt sent after the tag was set starts a new turn, which the tag
    // was never meant for, whether or not the end of the stopped turn was
    // ever seen (an early Claude stop writes no record, and the next prompt
    // can land before the scan that would have idled the row). Checked
    // ahead of the status edge: an idle in the same update is that new
    // turn's end.
    if (this.promptOutdatesInterruptTag(sessionId, state.lastUserInputAt)) {
      this.interruptTags.delete(sessionId);
    }

    const statusChanged =
      state.status !== undefined && state.status !== session.status;
    if (statusChanged) {
      const endsTurn =
        state.status === "idle" &&
        (session.status === "working" || session.status === "waiting");
      // The stopping key is still on its way: hold the edge until tmux says
      // whether it landed, rather than call it either way now.
      if (endsTurn && this.liveInterruptTag(sessionId)?.deliveryPending) {
        this.heldUpdates.set(sessionId, [state]);
        return true;
      }
      // An agent's own record that the turn finished normally (Claude's
      // `turn_duration`, Codex's `task_complete`) outranks the tag: the keys
      // went out, but the turn had ended on its own.
      const stoppedByUser =
        endsTurn &&
        this.consumeInterruptTag(sessionId) &&
        state.turnCompleted !== true;
      if (stoppedByUser) {
        session.endReason = "interrupted";
      } else if (session.endReason != null) {
        session.endReason = null;
      }
      session.previousStatus = session.status;
      session.statusChangedAt = new Date().toISOString();
      session.status = state.status!;
      this.bumpStatusRevision(sessionId);
      changed = true;
    }

    const attentionChanged =
      state.attentionType !== undefined &&
      state.attentionType !== session.attentionType;
    if (attentionChanged) {
      session.attentionType = state.attentionType!;
      changed = true;
    }

    let pendingToolChanged = false;
    if (
      state.pendingTool !== undefined &&
      state.pendingTool !== session.pendingTool
    ) {
      session.pendingTool = state.pendingTool;
      pendingToolChanged = true;
      changed = true;
    }

    // Advance the attention generation once per call when the attention
    // identity changed. This is the ONLY site that bumps it (see the field
    // doc on Session). A waiting->waiting swap that keeps `status` unchanged
    // is invisible to `statusChangedAt` but flips `attentionType`/`pendingTool`,
    // so the generation moves and a press against the resolved wait is rejected.
    // A single +1 covers both fields changing in one call.
    if (attentionChanged || pendingToolChanged) {
      session.attentionGeneration += 1;
      changed = true;
    }

    if (
      state.inPlanMode !== undefined &&
      state.inPlanMode !== session.inPlanMode
    ) {
      session.inPlanMode = state.inPlanMode;
      changed = true;
    }

    // Aggregating agents (OpenCode) emit this on every fold so the notifier's
    // button suppression tracks the live waiting-marker count. Honor an explicit
    // `false` (count dropped back to one) as well as `true`.
    if (
      state.ambiguousWait !== undefined &&
      state.ambiguousWait !== session.ambiguousWait
    ) {
      session.ambiguousWait = state.ambiguousWait;
      changed = true;
    }

    // Update cwd/project if provided from log entries (more accurate than
    // decoded path), unless the update is an orchestrator drifting into a
    // teammate's worktree — see `adoptsLoggedCwd`.
    if (
      state.cwd &&
      state.cwd !== session.cwd &&
      adoptsLoggedCwd(session.cwd, state.cwd)
    ) {
      session.cwd = state.cwd;
      session.project = deriveProject(state.cwd, session.project);
      changed = true;
    }

    if (state.version && state.version !== session.version) {
      session.version = state.version;
      changed = true;
    }

    if (state.gitBranch && state.gitBranch !== session.gitBranch) {
      session.gitBranch = state.gitBranch;
      changed = true;
    }

    // Update lastActivityAt: use provided value, or auto-set on status/attentionType change
    // Only auto-set when caller didn't explicitly include lastActivityAt in the update
    const hasExplicitActivityAt = "lastActivityAt" in state;
    const effectiveLastActivityAt = hasExplicitActivityAt
      ? state.lastActivityAt
      : statusChanged || attentionChanged
        ? new Date().toISOString()
        : undefined;
    if (
      effectiveLastActivityAt !== undefined &&
      effectiveLastActivityAt !== session.lastActivityAt
    ) {
      session.lastActivityAt = effectiveLastActivityAt ?? null;
      changed = true;
    }

    // Update lastUserInputAt if provided
    if (
      state.lastUserInputAt !== undefined &&
      state.lastUserInputAt !== session.lastUserInputAt
    ) {
      session.lastUserInputAt = state.lastUserInputAt ?? null;
      changed = true;
    }

    if (
      state.lastPrompt !== undefined &&
      state.lastPrompt !== session.lastPrompt
    ) {
      session.lastPrompt = state.lastPrompt ?? null;
      changed = true;
      // Marker-driven agents (Cursor/Pi/OpenCode) update `lastPrompt` without
      // maintaining the prompt index (`state.prompts` stays undefined), so
      // append here to keep their prompt history searchable. Claude/Codex set
      // `state.prompts` alongside `lastPrompt` (the replace branch below owns
      // their index), so this is skipped for them: no double-append. The
      // enclosing guard (lastPrompt actually changed) also dedups a marker
      // re-firing the same prompt.
      if (state.prompts === undefined && typeof state.lastPrompt === "string") {
        const appended = appendPrompt(session.prompts, state.lastPrompt);
        // OpenCode aggregated rows flip `lastPrompt` between sibling sessions
        // on any status event (newest-by-activity wins), re-delivering an older
        // prompt that the "changed" guard alone can't catch. When a real append
        // happened, drop any earlier copy of the just-added entry so a repeat
        // refreshes recency instead of filling the capped index with
        // [pa,pb,pa,pb,...] dupes that evict distinct history. `appendPrompt`
        // returns the same reference on a no-op, so guard on identity to avoid
        // pruning a legitimate pre-existing duplicate.
        if (appended !== session.prompts) {
          const newest = appended[appended.length - 1];
          session.prompts = appended.filter(
            (p, i) => i === appended.length - 1 || p !== newest,
          );
        } else {
          session.prompts = appended;
        }
      }
    }

    // `appendPrompt` produces the full capped array, so this is a wholesale
    // replace, not a merge.
    if (
      state.prompts !== undefined &&
      !arraysShallowEqual(state.prompts, session.prompts)
    ) {
      session.prompts = state.prompts;
      changed = true;
    }

    if (
      state.backgroundDetail !== undefined &&
      state.backgroundDetail !== session.backgroundDetail
    ) {
      session.backgroundDetail = state.backgroundDetail;
      changed = true;
    }

    if (
      state.backgroundResult !== undefined &&
      state.backgroundResult !== session.backgroundResult
    ) {
      session.backgroundResult = state.backgroundResult;
      changed = true;
    }

    if (
      state.backgroundChildren !== undefined &&
      !backgroundChildrenEqual(
        state.backgroundChildren,
        session.backgroundChildren,
      )
    ) {
      session.backgroundChildren = state.backgroundChildren;
      changed = true;
    }

    if (
      state.backgroundInFlight !== undefined &&
      !backgroundInFlightEqual(
        state.backgroundInFlight,
        session.backgroundInFlight,
      )
    ) {
      session.backgroundInFlight = state.backgroundInFlight;
      changed = true;
    }

    if (changed) {
      session.updatedAt = new Date();
      this.emit("change", { type: "updated", session } as SessionEvent);
    }

    return changed;
  }

  /**
   * Set the attention state of a session (unread/read/null).
   */
  setAttentionState(
    sessionId: string,
    attentionState: AttentionState,
  ): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.attentionState === attentionState) return false;

    session.attentionState = attentionState;
    this.attentionRevisions.set(
      sessionId,
      this.getAttentionRevision(sessionId) + 1,
    );
    if (attentionState === "read" || attentionState === null) {
      session.lastSeenAt = new Date().toISOString();
    }
    session.updatedAt = new Date();
    this.emit("change", { type: "updated", session } as SessionEvent);
    return true;
  }

  getAttentionRevision(sessionId: string): number {
    return this.attentionRevisions.get(sessionId) ?? 0;
  }

  getStatusRevision(sessionId: string): number {
    return this.statusRevisions.get(sessionId) ?? 0;
  }

  private bumpStatusRevision(sessionId: string): void {
    this.statusRevisions.set(sessionId, this.getStatusRevision(sessionId) + 1);
  }

  /**
   * Set a session's interrupt tag, unattributed, as the interrupt route
   * types its first key: from here a second interrupt is refused (a key that
   * lands does not flip the row to idle at once, so a double-tap would pass
   * the `working` gate again and hit the composer). The turn's end is not
   * the user's stop yet; {@link attributeInterrupt} says so once the key
   * that stops it goes out. Emits nothing: no client-visible field changes
   * until the turn's end.
   */
  markInterruptSending(sessionId: string): void {
    if (!this.sessions.has(sessionId)) return;
    this.interruptTags.set(sessionId, { at: this.now(), attributed: false });
  }

  /**
   * Attribute the session's coming end of turn to the user's stop, as the
   * route types the key that actually stops it (the last of the sequence:
   * Claude's prelude only leaves vim INSERT, OpenCode's first Escape only
   * arms its interrupt). Until the tag is consumed or expires, the
   * reconciler checks the pane without waiting out its 30s activity guard,
   * the daemon scans every `INTERRUPT_RESCAN_MS`, and the next drop to idle
   * is stamped `endReason: "interrupted"`. Provisional until the route calls
   * {@link settleInterruptDelivery} with the key's send result: a drop to
   * idle in between is held until then. A no-op without a live tag.
   */
  attributeInterrupt(sessionId: string): void {
    const tag = this.liveInterruptTag(sessionId);
    if (tag) {
      tag.attributed = true;
      tag.deliveryPending = true;
    }
  }

  /**
   * Settle the attribution {@link attributeInterrupt} made provisionally,
   * once tmux says what became of the stopping key, then apply any updates
   * held meanwhile. A key that got there, or may have (`unknown`), keeps it.
   * One that definitely never left withdraws it (see
   * {@link withdrawInterrupt}, with `keepGuard` true when an earlier key of
   * the interrupt did land), so a drop to idle that came in while it was on
   * its way is the finish it is.
   */
  settleInterruptDelivery(
    sessionId: string,
    outcome: KeySendOutcome,
    keepGuard: boolean,
  ): void {
    const tag = this.interruptTags.get(sessionId);
    if (tag) tag.deliveryPending = false;
    if (outcome === "not-sent") this.withdrawInterrupt(sessionId, keepGuard);
    const held = this.heldUpdates.get(sessionId);
    if (!held) return;
    this.heldUpdates.delete(sessionId);
    for (const update of held) this.updateSession(sessionId, update);
  }

  /**
   * Take back what a failed key claimed: the attribution, since the stopping
   * key definitely never reached the pane, and with `keepGuard: false` the
   * whole tag, when no key of the interrupt reached it either.
   */
  withdrawInterrupt(sessionId: string, keepGuard: boolean): void {
    if (!keepGuard) {
      this.interruptTags.delete(sessionId);
      return;
    }
    const tag = this.liveInterruptTag(sessionId);
    if (tag) tag.attributed = false;
  }

  /** Whether a session holds a live interrupt tag, attributed or not: the
   *  interrupt route's duplicate guard. */
  isInterruptPending(sessionId: string): boolean {
    return this.liveInterruptTag(sessionId) !== null;
  }

  /** Whether a session's coming end of turn is attributed to the user's
   *  stop (see {@link attributeInterrupt}). */
  isInterruptAttributed(sessionId: string): boolean {
    return this.liveInterruptTag(sessionId)?.attributed === true;
  }

  /** Whether any session holds a live attributed tag: the daemon scans on a
   *  short interval while one does (`INTERRUPT_RESCAN_MS`). */
  hasAttributedInterrupts(): boolean {
    for (const sessionId of [...this.interruptTags.keys()]) {
      if (this.isInterruptAttributed(sessionId)) return true;
    }
    return false;
  }

  /** A session's tag while it is live. Expired tags are dropped here, so a
   *  lookup is also the sweep. */
  private liveInterruptTag(sessionId: string): InterruptTag | null {
    const tag = this.interruptTags.get(sessionId);
    if (!tag) return null;
    if (this.now() - tag.at < INTERRUPT_TAG_TTL_MS) return tag;
    this.interruptTags.delete(sessionId);
    return null;
  }

  /** Read and clear a session's interrupt tag: true when it was live and
   *  attributed. */
  private consumeInterruptTag(sessionId: string): boolean {
    const attributed = this.isInterruptAttributed(sessionId);
    this.interruptTags.delete(sessionId);
    return attributed;
  }

  /**
   * Whether an update's `lastUserInputAt` is a prompt sent after the
   * session's tag was set. Compared by time, not by change: the log entry of
   * the very prompt being stopped can be read only after the keys went out
   * (the watcher's 1s debounce), and it must not drop the tag. Both clocks
   * are this machine's (the agent stamps its log, the daemon its tag).
   */
  private promptOutdatesInterruptTag(
    sessionId: string,
    lastUserInputAt: string | null | undefined,
  ): boolean {
    if (!lastUserInputAt) return false;
    const tag = this.interruptTags.get(sessionId);
    if (!tag) return false;
    const promptAt = Date.parse(lastUserInputAt);
    return Number.isFinite(promptAt) && promptAt > tag.at;
  }

  /**
   * Mark a session as seen by the user (unread -> read).
   */
  markSeen(sessionId: string): boolean {
    return this.setAttentionState(sessionId, "read");
  }

  /**
   * Update or add a subagent for a session.
   * Removes stale idle subagents and clears all if every subagent is idle.
   */
  updateSubagent(sessionId: string, subagent: SubagentState): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    const idx = session.subagents.findIndex(
      (s) => s.agentId === subagent.agentId,
    );
    if (idx >= 0) {
      session.subagents[idx] = subagent;
    } else {
      session.subagents.push(subagent);
    }

    // Remove idle subagents immediately — they've finished their work
    session.subagents = session.subagents.filter((s) => s.status !== "idle");

    session.updatedAt = new Date();
    this.emit("change", { type: "updated", session } as SessionEvent);
    return true;
  }

  /**
   * Clear all subagents for a session
   */
  clearSubagents(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.subagents.length === 0) return false;

    session.subagents = [];
    session.updatedAt = new Date();
    this.emit("change", { type: "updated", session } as SessionEvent);
    return true;
  }

  /**
   * Set tmux pane association for a session
   * Dedupes by removing other sessions with the same cwd+paneId
   */
  setTmuxPane(sessionId: string, paneId: string | null): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    if (session.tmuxPane === paneId) {
      return false;
    }

    if (paneId !== null) {
      // Rule shared with the binder's working-model simulations
      // (`binder/primitives.ts`) so the three sites can't drift.
      for (const other of findSoftEvictTargets(
        this.sessions.values(),
        session,
        paneId,
      )) {
        // Soft-evict: clear pane/pid so it can re-match later
        other.tmuxPane = null;
        other.pid = null;
        other.updatedAt = new Date();
        this.emit("change", {
          type: "updated",
          session: other,
        } as SessionEvent);
      }
    }

    session.tmuxPane = paneId;
    session.updatedAt = new Date();
    this.emit("change", { type: "updated", session } as SessionEvent);

    return true;
  }

  /**
   * Set the PID of the agent process for a session
   */
  setPid(sessionId: string, pid: number | null): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    if (session.pid === pid) return false;

    session.pid = pid;
    session.updatedAt = new Date();
    this.emit("change", { type: "updated", session } as SessionEvent);

    return true;
  }

  /**
   * Set native session ID used by resume commands and log enrichment.
   *
   * Refuses to assign a `nativeSessionId` already in use by a different
   * session. `resolveSessionForMarkerEvent` returns undefined for the
   * duplicate case (see the defensive test in sessions.test.ts), so a
   * silent overwrite here would leave the resolver unable to route
   * marker events to either session.
   *
   * `reclaim: true` is for marker-backed (authoritative) callers only:
   * when the current owner is a pane-tracked session that
   * merely *holds* the id (its own `id` differs — a heuristic grab, e.g.
   * the codex rollout fallback picking the wrong same-cwd rollout), the id
   * is stripped from that session — along with the log path and derived
   * state that rode in on it — and assigned here, so marker events and
   * enrichment re-route to the true owner instead of being refused
   * forever. A session whose primary key IS the id (native rows) is never
   * stripped; that conflict still refuses.
   */
  setNativeSessionId(
    sessionId: string,
    nativeSessionId: string,
    options: { reclaim?: boolean } = {},
  ): SetNativeSessionIdResult {
    const session = this.sessions.get(sessionId);
    if (!session || session.nativeSessionId === nativeSessionId) {
      // Missing session, or an idempotent re-assignment (e.g. a resumed
      // marker re-firing). Benign: nothing to change, and callers should
      // proceed with their follow-on enrichment as normal. A matching
      // re-assignment still confirms the id is current, so refresh the
      // resolution timestamp for the lsof-skip cache.
      if (session) {
        this.nativeSessionResolvedAt.set(sessionId, Date.now());
      }
      return "noop";
    }
    for (const other of this.sessions.values()) {
      if (other.id !== sessionId && other.nativeSessionId === nativeSessionId) {
        const reclaimable =
          options.reclaim === true &&
          isPaneTrackedSession(other) &&
          other.id !== nativeSessionId;
        if (!reclaimable) {
          // Another live session already owns this id. Refuse (a silent
          // overwrite would leave `resolveSessionForMarkerEvent` unable to
          // route marker events to either session) and surface it.
          console.warn(
            `setNativeSessionId: "${nativeSessionId}" already owned by session ` +
              `${other.id}; refusing to reassign to ${sessionId}`,
          );
          return "conflict";
        }
        // Authoritative reclaim: strip the heuristic holder's claim and the
        // enrichment that came with it (its log path / state belong to this
        // id, hence to the new owner). The holder re-links from its own
        // evidence on subsequent scans.
        console.warn(
          `setNativeSessionId: reclaiming "${nativeSessionId}" from session ` +
            `${other.id} for ${sessionId} (marker-backed re-derivation)`,
        );
        if (
          this.resetPaneTrackedSessionState(other, {
            clearNativeSessionId: true,
          })
        ) {
          other.updatedAt = new Date();
          this.emit("change", { type: "updated", session: other });
        }
      }
    }
    session.nativeSessionId = nativeSessionId;
    session.updatedAt = new Date();
    this.nativeSessionResolvedAt.set(sessionId, Date.now());
    this.emit("change", { type: "updated", session } as SessionEvent);
    return "set";
  }

  setLogPath(sessionId: string, logPath: string | null): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.logPath === logPath) {
      return false;
    }
    session.logPath = logPath;
    session.updatedAt = new Date();
    this.emit("change", { type: "updated", session } as SessionEvent);
    return true;
  }

  /**
   * Remove a session
   */
  removeSession(sessionId: string): boolean {
    const existed = this.sessions.delete(sessionId);
    this.attentionRevisions.delete(sessionId);
    this.statusRevisions.delete(sessionId);
    this.interruptTags.delete(sessionId);
    this.heldUpdates.delete(sessionId);
    if (existed) {
      this.emit("change", { type: "removed", sessionId } as SessionEvent);
    }
    return existed;
  }

  /**
   * Get a session by ID. Pure storage read — the per-tick + per-event
   * reconcile path in `state-reconciler.ts` keeps `status`, `attentionType`,
   * and `pendingTool` correct via the cascade evaluator.
   *
   * Returns a live reference to the stored `Session`, typed `Readonly` so
   * the compiler enforces the contract that state writes must go through
   * `updateSession` (and the dedicated setters) so listeners see a coherent
   * change event.
   */
  getSession(sessionId: string): Readonly<Session> | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Return the pane-tracked session's already-resolved `nativeSessionId` for
   * this exact process, or `undefined` if there is none to reuse (no
   * existing row, a pane hand-off to a different pid, not yet resolved, or
   * the resolution is older than `NATIVE_SESSION_ID_CACHE_TTL_MS`). Lets
   * `createOrUpdatePaneTrackedSessions` skip its per-tick lsof spawn (issue
   * #55) without depending on the pane-tracked id scheme itself.
   *
   * The TTL bound matters for agents whose hooks aren't installed (the
   * pane-tracked fallback): if the same pid opens a new chat/session file
   * (e.g. `/new`), an unbounded cache would keep pointing at the dead
   * session forever, since nothing else re-derives `nativeSessionId` for an
   * already-resolved row. Re-resolving periodically heals that within one
   * TTL window instead of requiring hooks to be installed.
   */
  getResolvedNativeSessionId(
    paneId: string,
    agentType: string,
    pid: number | null,
  ): string | undefined {
    const sessionId = derivePaneTrackedSessionId(paneId, agentType);
    const existing = this.sessions.get(sessionId);
    if (existing?.pid !== pid) return undefined;
    const resolvedAt = this.nativeSessionResolvedAt.get(sessionId);
    if (
      resolvedAt === undefined ||
      Date.now() - resolvedAt >= SessionManager.NATIVE_SESSION_ID_CACHE_TTL_MS
    ) {
      return undefined;
    }
    return existing.nativeSessionId;
  }

  /**
   * Get all sessions. Same purity and live-reference guarantees as
   * `getSession`: the array is freshly built per call, but each entry is
   * the stored `Session`, typed `Readonly` to forbid mutation.
   */
  getSessions(): Readonly<Session>[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Check if a session exists
   */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  getSessionByNativeSessionId(
    nativeSessionId: string,
  ): Readonly<Session> | undefined {
    const matches = this.getSessions().filter(
      (session) => session.nativeSessionId === nativeSessionId,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  /**
   * Resolve the session a marker file event refers to. Marker files carry
   * the agent's native session id (Claude UUID, Codex rollout id, Cursor
   * conversation id, OpenCode `ses_xxx`); pane-tracked agents store that
   * id under `nativeSessionId` while keying the session record by
   * `${agentType}_pane${num}`, so `getSessionByNativeSessionId` is the
   * authoritative lookup for them. Native Claude / Codex have
   * `session.id === nativeSessionId === marker.session_id`, so the same
   * lookup also finds them in steady state.
   *
   * The `getSession` fallback is defensive: it covers the (currently
   * unreachable) future case where a native session is created without
   * `nativeSessionId` populated, and the (also unreachable) collision
   * case where a marker `session_id` happens to equal a `${agentType}_
   * pane${num}` synthetic id. Both lookups return undefined for the
   * duplicate-nativeSessionId case, which is intentional.
   *
   * OpenCode aggregates N markers into one ccmux session, so non-winning
   * sibling marker `session_id`s miss this resolver. The OpenCode adapter
   * closes that by intercepting at `HookAdapter.onMarkerChanged`, which
   * runs BEFORE the daemon's generic `notifyMarkerChanged` callback and
   * re-aggregates by server PID rather than by marker id.
   */
  resolveSessionForMarkerEvent(
    sessionId: string,
  ): Readonly<Session> | undefined {
    return (
      this.getSessionByNativeSessionId(sessionId) ?? this.getSession(sessionId)
    );
  }

  /**
   * Get sessions by working directory.
   */
  getSessionsByCwd(cwd: string, agentType?: string): Readonly<Session>[] {
    return this.getSessions().filter((session) => {
      if (session.cwd !== cwd) return false;
      if (agentType && session.agentType !== agentType) return false;
      return true;
    });
  }

  /**
   * Dedupe sessions by agentType+cwd+paneId, keeping only the most recently updated
   */
  dedupe(
    getMarker: (
      id: string,
    ) =>
      | import("./session-markers").SessionPidMarker
      | null = getSessionPidMarker,
  ): number {
    const groups = new Map<string, Session[]>();

    for (const session of this.sessions.values()) {
      if (session.tmuxPane === null) continue;
      const key = `${session.agentType}|${session.cwd}|${session.tmuxPane}`;
      const group = groups.get(key) || [];
      group.push(session);
      groups.set(key, group);
    }

    let evicted = 0;

    for (const group of groups.values()) {
      if (group.length <= 1) continue;

      // Marker-backed sessions win regardless of updatedAt
      group.sort((a, b) => {
        const aMarker = getMarker(a.id);
        const bMarker = getMarker(b.id);
        if (aMarker && !bMarker) return -1;
        if (!aMarker && bMarker) return 1;
        return b.updatedAt.getTime() - a.updatedAt.getTime();
      });

      // Soft-evict losers instead of deleting
      for (let i = 1; i < group.length; i++) {
        group[i].tmuxPane = null;
        group[i].pid = null;
        group[i].updatedAt = new Date();
        this.emit("change", {
          type: "updated",
          session: group[i],
        } as SessionEvent);
        evicted++;
      }
    }

    return evicted;
  }

  /**
   * Clear all sessions
   */
  clear(): void {
    const sessionIds = Array.from(this.sessions.keys());
    this.sessions.clear();
    for (const sessionId of sessionIds) {
      this.emit("change", { type: "removed", sessionId } as SessionEvent);
    }
  }
}
