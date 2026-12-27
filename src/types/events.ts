import type { EnrichedSession } from "./session";
import type { InvokeErrorKind, FinishedInvocationStatus } from "./invocation";

/**
 * SSE event types
 */
export type SSEEventType =
  | "init"
  | "session_created"
  | "session_updated"
  | "session_removed"
  | "active_pane"
  | "sidebar_state"
  | "invocation_started"
  | "invocation_finished"
  | "daemon_health"
  | "ordinary_tmux_sessions"
  | "heartbeat";

/**
 * Daemon scan-health snapshot carried on the wire. `degraded` flips true once
 * scans have failed `SCAN_DEGRADED_THRESHOLD` times in a row; `reason` +
 * `since` describe the streak so a client can render why and when.
 * Defined here (not in daemon code) to keep this wire type a leaf the daemon
 * imports, never the reverse.
 */
export type DaemonHealth =
  | { degraded: false }
  | { degraded: true; reason: string; since: string };

/**
 * Why the daemon could not reach its tmux server, carried on `GET /server-info`
 * next to `socketPath`. `attemptedSocket` is the socket that WOULD have been
 * used (configured override, else `$TMUX`, else tmux's default), so a client
 * can name it. Additive: a daemon predating the field omits it and clients must
 * read a missing field as null.
 */
export interface TmuxSocketError {
  attemptedSocket: string | null;
  message: string;
  /**
   * Set when the socket FILE is gone but a tmux server still holds it open
   * (`orphaned-tmux-server.ts`): the server is alive and recoverable with
   * SIGUSR1, which is what this pid is for. Additive: absent means unknown,
   * which reads the same as "no orphaned server".
   */
  orphanedServerPid?: number | null;
}

/**
 * A tmux session with no agent in any of its panes. Deliberately only what a
 * row shows and what a switch needs: with no cwd, title or pane content on the
 * wire, none of them can decide what a search matches.
 */
export interface OrdinaryTmuxSession {
  /** The tmux session id (`$N`), which a switch targets. */
  id: string;
  name: string;
}

/**
 * Minimal projection of a daemon `InvocationRecord` carried in the `init`
 * event so the board can reconcile its invoke state synchronously on every
 * (re)connect (`store.reconcileInvocations`). Embedded in `init` rather than
 * fetched separately so reconciliation is atomic with session hydration:
 * SSE events are processed in order, so any `invocation_started` broadcast
 * after the snapshot is applied strictly after reconcile, with no window in
 * which a just-started worker's row could be pruned as "unknown".
 */
export interface InvocationSnapshotEntry {
  invocationId: string;
  status: "running" | FinishedInvocationStatus;
}

/**
 * Base SSE event structure
 */
export interface BaseSSEEvent {
  type: SSEEventType;
  timestamp: string;
}

/**
 * Init event - sent on connection with all current sessions plus a snapshot
 * of active + recently-finished invocations for reconnect reconciliation.
 */
export interface InitEvent extends BaseSSEEvent {
  type: "init";
  sessions: EnrichedSession[];
  activePaneId: string | null;
  invocations: InvocationSnapshotEntry[];
  /**
   * Scan-health at connect time so a client joining mid-degradation renders the
   * warning immediately, without waiting for the next `daemon_health` event.
   */
  health: DaemonHealth;
  /** Tmux sessions with no agent in them. Additive: an older daemon omits it. */
  ordinaryTmuxSessions?: OrdinaryTmuxSession[];
}

/**
 * Session created event
 */
export interface SessionCreatedEvent extends BaseSSEEvent {
  type: "session_created";
  session: EnrichedSession;
}

/**
 * Session updated event
 */
export interface SessionUpdatedEvent extends BaseSSEEvent {
  type: "session_updated";
  session: EnrichedSession;
}

/**
 * Session removed event
 */
export interface SessionRemovedEvent extends BaseSSEEvent {
  type: "session_removed";
  sessionId: string;
}

/**
 * Active pane event - broadcast when the focused tmux pane changes
 */
export interface ActivePaneEvent extends BaseSSEEvent {
  type: "active_pane";
  sessionId: string | null;
  paneId: string;
}

/**
 * Sidebar state event - syncs selection across sidebar instances
 */
export interface SidebarStateEvent extends BaseSSEEvent {
  type: "sidebar_state";
  selectedSessionId: string | null;
  /** Key of the selected group header or ordinary tmux session row */
  selectedHeaderKey?: string | null;
  /** Vertical scroll offset of the originating sidebar so peers stay aligned */
  scrollTop?: number;
  /** Monotonic version counter for stale echo detection */
  version?: number;
  /** Originating sidebar instance UUID so peer sidebars never drop lower local counters */
  senderId?: string;
}

/**
 * Invocation started event - a `ccmux invoke` worker began executing.
 *
 * Flat top-level fields (like every other SSE event; a nested `data` key
 * would collide with the SSE frame's own `data:` line). Carries no
 * `sessionId`/`paneId`: those are unknowable at admission (a fresh Claude
 * invoke has no detached session yet), and the Claude linkage arrives via
 * the enrich-time name-match on `session_created`. The board synthesizes a
 * paneless row from this event for subprocess invokes; Claude invokes are
 * skipped here (they render as their real detached session).
 */
export interface InvocationStartedEvent extends BaseSSEEvent {
  type: "invocation_started";
  invocationId: string;
  /** Agent NAME (e.g. "claude", "codex"). */
  agent: string;
  cwd: string;
  /** ISO timestamp of admission; the source for the live board age. */
  startedAt: string;
  /**
   * The cwd's git-aware project name, worktree flag, main checkout root and
   * own checkout root, resolved daemon-side (`deriveProjectInfo`) because
   * the fabricated board row for a subprocess invoke has no daemon session
   * to be enriched from, and the resolution walks the filesystem, which must
   * stay out of the TUI process. Optional only so a board talking to an
   * older daemon still renders (it falls back to the cwd basename); the
   * daemon always sends all four.
   */
  project?: string;
  isWorktree?: boolean;
  mainRepoRoot?: string | null;
  worktreeRoot?: string | null;
}

/**
 * Invocation finished event - a worker reached a terminal state.
 */
export interface InvocationFinishedEvent extends BaseSSEEvent {
  type: "invocation_finished";
  invocationId: string;
  /** Agent NAME (e.g. "claude", "codex"). */
  agent: string;
  status: FinishedInvocationStatus;
  durationMs?: number;
  /** Failure kind, set for `failed` records. */
  kind?: InvokeErrorKind;
}

/**
 * Daemon health event - broadcast on each degraded/recovered transition so
 * connected clients flip their banner without polling.
 */
export interface DaemonHealthEvent extends BaseSSEEvent {
  type: "daemon_health";
  health: DaemonHealth;
}

/**
 * Ordinary tmux sessions event - the whole list, sent when it changes.
 */
export interface OrdinaryTmuxSessionsEvent extends BaseSSEEvent {
  type: "ordinary_tmux_sessions";
  sessions: OrdinaryTmuxSession[];
}

/**
 * Heartbeat event
 */
export interface HeartbeatEvent extends BaseSSEEvent {
  type: "heartbeat";
}

/**
 * Union of all SSE events
 */
export type SSEEvent =
  | InitEvent
  | SessionCreatedEvent
  | SessionUpdatedEvent
  | SessionRemovedEvent
  | ActivePaneEvent
  | SidebarStateEvent
  | InvocationStartedEvent
  | InvocationFinishedEvent
  | DaemonHealthEvent
  | OrdinaryTmuxSessionsEvent
  | HeartbeatEvent;
