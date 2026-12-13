import type { InvocationStatus } from "./invocation";

/**
 * Session status types
 */
export type SessionStatus = "working" | "waiting" | "idle";

/**
 * Why a session's turn last ended, when it was not the agent finishing on its
 * own: `"interrupted"` means the user stopped it through ccmux (the picker's
 * `i`, `POST /sessions/:id/interrupt`). Set on the drop to idle and cleared
 * by the next status edge.
 */
export type SessionEndReason = "interrupted";

/**
 * How ccmux identifies and tracks a live session.
 * - `native`: tracked by native agent session id (Claude/Codex via hooks).
 * - `pane`: tracked by tmux pane identity (process + terminal scanning).
 * - `background`: a Claude Code background/background agent (dispatched via
 *   `claude --bg` / the agent view). Paneless: it has a PID, cwd, and a JSONL
 *   transcript but no tmux pane. Sourced entirely from Claude's own
 *   `roster.json` / `state.json`, not from any ccmux hook or pane scan.
 */
export type SessionTrackingMode = "native" | "pane" | "background";

/**
 * A linked artifact a background agent produced, from `state.json`
 * `children[]`. `kind: "pr"` is the only value observed so far; kept open.
 */
export interface BackgroundChild {
  id: string;
  href: string;
  kind: string;
}

/**
 * An open PR for the branch a session's cwd is sitting on, resolved via
 * `gh pr list --head` by the daemon's PRResolver. Agent-agnostic, unlike
 * `backgroundChildren`, which is Claude's authoritative "PRs this
 * background agent created".
 */
export interface BranchPR {
  /** A previously successful repository lookup failed on refresh. */
  stale?: boolean;
  id: string;
  href: string;
  /**
   * PR review verdict (`gh pr list --json reviewDecision`). Note it is
   * `null` on branches without REQUIRED reviews even when approvals exist,
   * so it is NOT a reliable "approved" signal on unprotected repos. Absent
   * (not just null) on background-agent PRs, which carry no state.
   */
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  /**
   * CI rollup (`gh pr list --json statusCheckRollup`) folded daemon-side to
   * one signal, matching gh's PR-status rollup verdict (what `gh pr view` /
   * `gh pr status` show; see `foldChecks`). `"none"` = no checks are
   * configured (deliberately NOT the same as `"passing"`). Absent on
   * background-agent PRs.
   */
  ciStatus?: "passing" | "failing" | "pending" | "none" | null;
}

/**
 * A background agent's in-flight progress snapshot, from `state.json`
 * `inFlight`. Every field optional: the schema is undocumented (research
 * preview), so we surface what we find.
 */
export interface BackgroundInFlight {
  tasks?: number;
  queued?: number;
  kinds?: string[];
}

/**
 * Attention type - what kind of user attention is needed
 */
export type AttentionType = "permission" | "question" | "plan_approval" | null;

/**
 * Inbox-style attention state, orthogonal to session status.
 * Tracks whether the user has seen session results.
 * - null: nothing new (normal state)
 * - "unread": session finished while user was away, result not yet seen
 * - "read": user just acknowledged the result (brief visual confirmation, then clears)
 */
export type AttentionState = "unread" | "read" | null;

/**
 * Subagent state for tracking Task tool spawned agents
 */
export interface SubagentState {
  /** Subagent ID (extracted from log filename) */
  agentId: string;
  /** Current subagent status */
  status: SessionStatus;
  /** Type of attention needed (if waiting) */
  attentionType: AttentionType;
  /** Name of pending tool awaiting approval */
  pendingTool: string | null;
  /** Last activity timestamp */
  lastActivityAt: string | null;
  /**
   * Spawn timestamp (first entry in the subagent's transcript). Null when
   * the head read failed, in which case the preview renders no duration.
   */
  startedAt: string | null;
  /**
   * The isolated worktree this subagent runs in (Claude's Agent tool with
   * `isolation: "worktree"`), or null for one working in its parent's
   * checkout.
   *
   * A subagent is not a session — it has no pid, no pane and no cwd of its
   * own on the parent row — so this is the ONLY thing that can attribute its
   * work to a directory. Without it an `agent-*` worktree with three
   * teammates in it reads as abandoned: it sorts as dead in the Worktrees
   * panel, the prune scan's "an agent is working here" gate never fires for
   * it, and Enter offers to spawn into a worktree that is already occupied.
   *
   * OPTIONAL rather than required-with-null only to spare a dozen existing
   * fixtures a mechanical edit; the one producer
   * (`log-adapter.handleSubagentChange`) always sets it explicitly, and
   * `capStaleSubagents` carries it through by spread. Tighten to
   * `worktreePath: string | null` when those fixtures are next touched.
   */
  worktreePath?: string | null;
}

/**
 * Session interface representing an agent session
 */
export interface Session {
  /** Unique tracked session ID (native or pane-scoped, depending on runtime mode) */
  id: string;
  /** Agent runtime type (claude/codex/gemini/custom) */
  agentType: string;
  /** How this session is tracked (see {@link SessionTrackingMode}) */
  trackingMode: SessionTrackingMode;
  /** Native agent session ID used by resume commands when available */
  nativeSessionId?: string;
  /** Project name derived from cwd */
  project: string;
  /** Working directory of the session */
  cwd: string;
  /** Path to the session log file */
  logPath: string | null;
  /** Current session status */
  status: SessionStatus;
  /** Type of attention needed (if waiting) */
  attentionType: AttentionType;
  /** Name of pending tool awaiting approval */
  pendingTool: string | null;
  /** Whether session is in plan mode */
  inPlanMode: boolean;
  /** tmux pane ID (e.g., "%0") - immutable identifier */
  tmuxPane: string | null;
  /** Last update timestamp */
  updatedAt: Date;
  /** Last activity timestamp from log entries (for stale detection) */
  lastActivityAt: string | null;
  /** Last user input timestamp (for stable sorting) */
  lastUserInputAt: string | null;
  /** Active subagents spawned by Task tool */
  subagents: SubagentState[];
  /** Git branch for the session's cwd */
  gitBranch: string | null;
  /** Agent version */
  version: string | null;
  /** PID of the agent process (null if no process is running) */
  pid: number | null;
  /** ISO timestamp of last status transition */
  statusChangedAt: string | null;
  /**
   * Monotonic per-session counter, bumped whenever the attention identity
   * (`attentionType` or `pendingTool`) changes. Complements `statusChangedAt`:
   * a waiting->waiting swap (one wait resolves, a new same-type wait begins)
   * keeps `status` unchanged, so `statusChangedAt` can't catch it, but the
   * generation still advances. A notification-action press echoes the
   * generation it fired for and must match the session's current value, so a
   * press against a superseded wait is rejected instead of answered blind.
   */
  attentionGeneration: number;
  /** Status before the last transition */
  previousStatus: SessionStatus | null;
  /**
   * Set on an `idle` edge that ended a turn ccmux typed the stopping key
   * into (see `SessionManager.attributeInterrupt`), so that edge reads as the
   * stop the user asked for rather than a finish: no Finished notification
   * and no unread mark. Absent or null on every other edge; the next status
   * edge clears it.
   */
  endReason?: SessionEndReason | null;
  /** Inbox-style attention state (null/unread/read), orthogonal to status */
  attentionState: AttentionState;
  /** ISO timestamp of when the user last viewed this session */
  lastSeenAt: string | null;
  /** Last user prompt text */
  lastPrompt: string | null;
  /**
   * Recent user prompts, oldest to newest, capped in count and total bytes
   * (see MAX_SESSION_PROMPTS / MAX_PROMPTS_TOTAL_BYTES). Always present
   * (defaults to `[]`); the newest entry mirrors `lastPrompt`. Powers
   * whole-session search over every prompt, not just the last.
   */
  prompts: string[];
  /**
   * Background-only: the Haiku-class one-line `detail` (falls back to
   * `name`) from `state.json`. Rendered as the row subtitle / peek heading.
   * Distinct from `lastPrompt`, which holds the raw `intent`.
   */
  backgroundDetail?: string;
  /**
   * Background-only: the longer `output.result` text from `state.json`
   * (present once a turn completes). Rendered in the peek panel.
   */
  backgroundResult?: string;
  /**
   * Background-only: linked artifacts (e.g. PRs) from `state.json`
   * `children[]`. Drives the PR column and the peek's PR links.
   */
  backgroundChildren?: BackgroundChild[];
  /**
   * Background-only: live progress (`state.json` `inFlight`) while the
   * agent is working. Rendered as the peek's progress line. An empty
   * object means "none" (mirrors `backgroundChildren`'s `[]`).
   */
  backgroundInFlight?: BackgroundInFlight;
  /**
   * True when this row's `waiting[permission]` folds MORE THAN ONE
   * concurrently-waiting server-side session into a single ccmux Session
   * (only OpenCode aggregates this way today; see `aggregateOpenCodeMarkers`).
   * A notification-action keystroke lands on whichever dialog the pane
   * currently renders, which may belong to a different server-side session
   * than the notification described, and the staleness tokens can't catch it
   * (same ccmux session, same edge). The notifier suppresses Approve/Deny/Reply
   * while this is true so a press can never approve the wrong session's tool.
   * Undefined/absent for every non-aggregating agent (treated as "not
   * ambiguous").
   */
  ambiguousWait?: boolean;
}

/**
 * Internal session state used by status machine
 */
export interface SessionState {
  status: SessionStatus;
  attentionType: AttentionType;
  pendingTool: string | null;
  inPlanMode: boolean;
  cwd?: string;
  project?: string;
  /** Store-stamped time the session's status last changed, fed INTO log
   * adapters via `sessionToState` as read-only context (the Codex adapter
   * reads it as the wait-establishment time for its stale-output gate).
   * Never applied on the way back: `updateSession` ignores it and stamps
   * its own on every status change. */
  statusChangedAt?: string;
  /** Precise wait-establishment time taken from the agent's own hook marker
   * (`state_timestamp`), fed INTO log adapters via `sessionToState` as
   * read-only context exactly like `statusChangedAt`, and never applied on
   * the way back. Preferred over `statusChangedAt` by the Codex stale-output
   * gate for two reasons: the marker is restamped on EVERY PermissionRequest
   * (while `statusChangedAt` only moves on a status EDGE, so a
   * waiting->waiting swap leaves it pointing at the first wait), and it is
   * stamped by the agent at request time, carrying no daemon observation
   * lag. Absent when no waiting marker exists (e.g. hookless terminal-overlay
   * waits). */
  waitEstablishedAt?: string;
  /** Last activity timestamp from log entries (for stale detection) */
  lastActivityAt?: string;
  /** Last user input timestamp (for stable sorting) */
  lastUserInputAt?: string;
  /** Set by a log adapter on the agent's own record that a turn ran to its
   * end (Claude's `turn_duration`, `stop_hook_summary`, a `Stop` progress or
   * `result` entry; Codex's `task_complete`), and cleared by anything that
   * starts work again. Read only on the idle edge it arrives with: such an
   * end outranks an interrupt tag (`SessionManager.updateSession`), since
   * the keys went out but the turn had already finished on its own. Never
   * stored on the session. */
  turnCompleted?: boolean;
  /** Whether a Task tool (subagent) is currently running */
  hasActiveSubagent?: boolean;
  /** Tool use IDs waiting for permission (for parallel tool call tracking) */
  pendingToolIds?: string[];
  /** Task tool use IDs currently pending (for tracking when subagents complete) */
  pendingTaskIds?: string[];
  /** Agent version from log entries */
  version?: string;
  /** Git branch from log entries */
  gitBranch?: string;
  /** Last user prompt text. `null` is the explicit "clear" signal that
   * SessionManager.updateSession honors; `undefined` means "leave alone". */
  lastPrompt?: string | null;
  /** Recent user prompts (oldest to newest), already capped by
   * `appendPrompt`. `undefined` means "leave alone"; a defined array
   * replaces the session's prompts wholesale (the fold is a full re-derive,
   * not a merge). Mirrors the `lastPrompt` non-clear convention. */
  prompts?: string[];
  /** Background-only: row subtitle from `state.json` `detail`/`name`.
   * Non-null (undefined = "leave alone") to mirror `Session.backgroundDetail`
   * so `Partial<SessionState>` stays assignable to `Partial<Session>`. */
  backgroundDetail?: string;
  /** Background-only: peek text from `state.json` `output.result`. */
  backgroundResult?: string;
  /** Background-only: linked artifacts from `state.json` `children[]`. */
  backgroundChildren?: BackgroundChild[];
  /** Background-only: live progress from `state.json` `inFlight`. */
  backgroundInFlight?: BackgroundInFlight;
  /** True when the fold aggregates >1 concurrently-waiting server-side
   * session into this row (see `Session.ambiguousWait`). Emitted by
   * `aggregateOpenCodeMarkers` on every fold (true or false) so the notifier's
   * button suppression tracks the live waiting-marker count. */
  ambiguousWait?: boolean;
}

/**
 * Process info from pgrep/ps
 */
export interface ProcessInfo {
  pid: number;
  command: string;
  /** Agent runtime type detected from process command */
  agentType: string;
  /** TTY device (e.g., "ttys061") */
  tty: string | null;
  /** Working directory of the process */
  cwd: string | null;
  /** Process start time as Unix timestamp in milliseconds */
  startTime: number | null;
}

/**
 * Session with computed tmuxTarget for API responses
 * tmuxTarget is derived from paneId using the daemon's pane cache
 */
export interface EnrichedSession extends Session {
  /** tmux target for switching (e.g., "session:window.pane") - computed from paneId */
  tmuxTarget: string | null;
  /** The pane's current working directory (preferred over log-derived cwd) */
  paneCwd: string | null;
  /**
   * The tmux pane title, raw. Kept on the wire beside the normalized
   * {@link summary} below: it is what `ccmux show --json` has to show anyone
   * working out what a new agent's rule should match.
   */
  paneTitle: string | null;
  /**
   * The agent's own summary of what this session is doing, normalized, or
   * null when this agent writes none.
   *
   * Six built-in agents keep a generated summary in {@link paneTitle}, each
   * behind its own decoration (a status glyph, a spinner frame, an appended
   * app name); the rest write their cwd, their own run state, or a static app
   * name. `summaryFromPaneTitle` (`lib/pane-summary.ts`) is the per-agent rule
   * that tells those apart, and the DAEMON is what runs it: clients render
   * this field and never re-derive it, so the rule table, the SSE broadcast
   * decision and the `summary` column can never disagree about what a title
   * means.
   */
  summary: string | null;
  /** Whether the session's cwd is a linked git worktree */
  isWorktree: boolean;
  /**
   * Root of the main checkout the session's repo hangs off — the same path
   * for a worktree and for the main checkout itself, and also correct for a
   * submodule checkout and a `--separate-git-dir` repo (both resolve via
   * `--show-toplevel`). `null` when the cwd is not in a repo, or is a
   * worktree of a bare repo, which has no main checkout to point at. Gives
   * a worktree row its repo identity, and is the key worktree management
   * keys off.
   */
  mainRepoRoot: string | null;
  /**
   * Root of the checkout this session sits in: the worktree's own directory
   * for a worktree, the main checkout otherwise, `null` outside a repo.
   * This is what NAMES a worktree — the cwd's basename does not, since a
   * pane that has `cd`'d into `…/worktrees/parking/src/tui` would otherwise
   * be labeled as a worktree called `tui`.
   */
  worktreeRoot: string | null;
  /**
   * The `ccmux invoke` invocation id that spawned this session, when it
   * runs inside a `ccmux-invoke-<id>` detached tmux session (the Claude
   * invoke path). Derived at enrich time from the pane's `sessionName`,
   * never persisted on the stored `Session` (keeps `SessionManager`
   * invocation-unaware). `null` for every normal user-opened session.
   */
  originInvocationId: string | null;
  /**
   * Lifecycle state of a client-synthesized subprocess invoke row (the
   * board fabricates these from `invocation_started`/`invocation_finished`
   * SSE events for paneless workers). `undefined` for real sessions,
   * including Claude invoke sessions (which render through the normal
   * status machine and carry only `originInvocationId`). Drives the
   * invoke-specific status glyph (running spinner / ✓ / ✗ / ⊘).
   */
  originInvocationStatus?: InvocationStatus;
  /**
   * Open PRs for the branch the session's cwd is on (gh-derived, cached by
   * the daemon's PRResolver; enrich-time only, never persisted). `null`
   * when unknown, gh is unavailable, or the branch is a default branch.
   * The TUI's `pr` field falls back to this when `backgroundChildren` has
   * no PR entries.
   */
  branchPRs?: BranchPR[] | null;
  /**
   * A handoff (`POST /handoff`) addressed at this session while it was
   * mid-turn, waiting for it to go idle. Enrich-time only, read from the
   * daemon's `HandoffQueue`, never persisted on the stored `Session`.
   *
   * Optional and additive on purpose: a TUI older than this field simply
   * doesn't render it. Absent for every session with nothing queued, which is
   * almost all of them.
   */
  pendingHandoff?: PendingHandoffSummary;
}

/** What a client needs to say "a handoff from X is waiting for this row".
 *  The payload itself is deliberately NOT on the wire: it is a prompt for the
 *  target agent, not content for a session list. */
export interface PendingHandoffSummary {
  fromSessionId: string;
  /** ISO 8601, like every other timestamp on the wire. */
  queuedAt: string;
}

/**
 * Tmux pane info
 */
export interface TmuxPane {
  paneId: string;
  /** Stable window ID, independent of session names and window renumbering. */
  windowId?: string;
  panePid: number;
  sessionName: string;
  windowIndex: number;
  paneIndex: number;
  target: string;
  /** TTY device for this pane (e.g., "/dev/ttys061") */
  tty: string | null;
  /** Pane start time (Unix timestamp in seconds) */
  startTime: number | null;
  /**
   * Last window activity timestamp (Unix timestamp in seconds). tmux
   * exposes activity at window scope, not pane scope; this advances
   * whenever ANY pane in the same tmux window writes output.
   */
  windowActivity: number | null;
  /** Pane title (set by agent to show status) */
  paneTitle: string | null;
  /** Current foreground command in this pane */
  currentCommand: string | null;
  /** Current working directory of the pane */
  currentPath: string | null;
}
