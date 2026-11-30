import { statSync } from "fs";
import { stat } from "fs/promises";
import { createLogTreeWatcher, type LogTreeWatcher } from "./log-tree-watcher";
import { WATCHER_DEBOUNCE_MS } from "../lib/config";
import { extractEncodedProjectPath, readTranscriptCwd } from "./parser";
import { discoverAgentProcesses } from "./processes";
import { listTmuxPanes, normalizeTty } from "./pane-discovery";
import { findPaneForNewSession, findPaneByMarker } from "./session-pane-match";
import { lazyProcessTree, ProcessTree } from "./process-tree";
import { CLAUDE_AGENT_DEF } from "../lib/agents";
import {
  getSessionTimestampsIn,
  readClaudeHistory,
} from "./adapters/claude/history";
import {
  getSessionPidMarker,
  getMarkerPidSnapshot,
  type SessionPidMarker,
} from "./session-markers";
import {
  decideInitialClaudeBatch,
  decideReplaceHeuristic,
  encodeProjectPath,
  encodingDriftWarning,
  type InitialBatchItem,
  type ReplaceableSessionSlice,
} from "./binder";
import type { SessionManager } from "./sessions";
import type { Session, SessionState } from "../types/session";
import type { LogAdapter, RuntimeMode } from "./log-adapter";

/**
 * Interval between stat-polls for adapters that declare `pollsLog`.
 *
 * Cost is one `fs.stat` per tracked session of that agent per second —
 * microseconds each, and only for sessions the daemon has already linked to
 * a log file. The price paid for it is latency: a status flip derived from a
 * log append lands at worst this interval plus `WATCHER_DEBOUNCE_MS` after
 * the write.
 */
const LOG_POLL_INTERVAL_MS = 1000;

/**
 * The wait-establishment stamp a log adapter should gate on, read from the
 * agent's own hook marker rather than from the store.
 *
 * Only a marker that (a) exists for this session, (b) belongs to this
 * session's agent, and (c) currently records a WAITING state
 * (`waiting_permission`, or `waiting_question` per issue #137) with a
 * usable numeric `state_timestamp` (float SECONDS, from jq's `now`) yields a
 * value; every other shape is `undefined`, which sends the adapter back to
 * its `statusChangedAt` fallback.
 */
function markerWaitEstablishedAt(session: Session): string | undefined {
  const marker = getSessionPidMarker(session.nativeSessionId ?? session.id);
  if (!marker || marker.agent_type !== session.agentType) return undefined;
  if (
    marker.state !== "waiting_permission" &&
    marker.state !== "waiting_question"
  )
    return undefined;
  const seconds = marker.state_timestamp;
  if (typeof seconds !== "number" || !Number.isFinite(seconds))
    return undefined;
  const stampedAt = new Date(seconds * 1000);
  if (Number.isNaN(stampedAt.getTime())) return undefined;
  return stampedAt.toISOString();
}

/**
 * Extract SessionState from a Session object
 */
function sessionToState(session: Session): SessionState {
  return {
    status: session.status,
    attentionType: session.attentionType,
    pendingTool: session.pendingTool,
    inPlanMode: session.inPlanMode,
    statusChangedAt: session.statusChangedAt ?? undefined,
    waitEstablishedAt: markerWaitEstablishedAt(session),
    cwd: session.cwd,
    project: session.project,
    lastActivityAt: session.lastActivityAt ?? undefined,
    lastUserInputAt: session.lastUserInputAt ?? undefined,
    hasActiveSubagent: session.subagents.length > 0,
    version: session.version ?? undefined,
    gitBranch: session.gitBranch ?? undefined,
    lastPrompt: session.lastPrompt ?? undefined,
    prompts: session.prompts,
  };
}

/**
 * Generic agent log watcher. Owns the chokidar lifecycle and offset
 * bookkeeping; delegates parsing and state derivation to a `LogAdapter`.
 *
 * A single `LogWatcher` instance is bound to one adapter. The daemon
 * constructs one instance per registered agent.
 *
 * Claude's hook-backed session creation flow lives here (not in
 * `ClaudeHookAdapter`) by design: it manages watcher-owned FD/offset state
 * (`fileOffsets`, `watchedFiles`, `knownLogPaths`) that doesn't belong on
 * the adapter. The `HookAdapter` seam is the delegation in
 * `handleMarkerAdded`/`handleMarkerRemoved`, which Claude's adapter calls
 * back into.
 */
export class LogWatcher {
  private watcher: LogTreeWatcher | null = null;
  private adapter: LogAdapter;
  private sessionManager: SessionManager;
  private runtimeMode: RuntimeMode = "claude-with-hooks";
  private fileOffsets: Map<string, number> = new Map();
  private debounceTimers: Map<string, Timer> = new Map();
  private isInitialScan = true;
  private initialScanQueue: string[] = [];
  /** Track when files were last processed to prevent race with stale timeout scan */
  private lastProcessedAt: Map<string, number> = new Map();
  /** Actively watched .jsonl file paths (files we have FDs for) */
  private watchedFiles: Set<string> = new Set();
  /** All discovered sessionId → logPath mappings (for re-watch via markers) */
  private knownLogPaths: Map<string, string> = new Map();
  /** Sessions already warned about encoding drift (warn once). */
  private encodingDriftWarned: Set<string> = new Set();
  /** Last unbound-rebind attempt per session (cooldown bookkeeping). */
  private rebindAttemptAt: Map<string, number> = new Map();
  /** The read in flight per transcript path; see `processFile`. */
  private fileReads: Map<
    string,
    { again: string | null; done: Promise<void> }
  > = new Map();
  /**
   * Timer for the NEXT stat-poll pass, non-null only while an adapter with
   * `pollsLog` runs and no pass is currently in flight (the loop
   * self-schedules, so the two states are exclusive).
   */
  private pollTimer: Timer | null = null;
  /**
   * The in-flight poll pass, awaited by `stop()` so a pass suspended on a
   * `stat` can never dispatch into timers that have already been swept.
   */
  private pollInFlight: Promise<void> | null = null;
  /** Set by `stop()`, cleared by `startPolling()`; gates the pass mid-flight. */
  private pollStopped = false;
  /** Min interval between rebind attempts for an unbound session. */
  private static readonly REBIND_COOLDOWN_MS = 30_000;
  /** Resolver for the ready promise */
  private readyResolve: (() => void) | null = null;
  /** Promise that resolves when initial file processing is complete */
  public readonly ready: Promise<void>;

  constructor(adapter: LogAdapter, sessionManager: SessionManager) {
    this.adapter = adapter;
    this.sessionManager = sessionManager;
    this.ready = new Promise((resolve) => {
      this.readyResolve = resolve;
    });
  }

  /**
   * Update runtime mode. Currently only affects Claude paths (hook-backed
   * processing gated off in `claude-no-hooks`). The adapter is notified so it
   * can react as well.
   */
  setRuntimeMode(mode: RuntimeMode): void {
    this.runtimeMode = mode;
    this.adapter.setRuntimeMode?.(mode);
  }

  /**
   * Check if a session was recently processed by the watcher.
   * Used to prevent race condition with stale timeout scan.
   */
  isRecentlyProcessed(sessionId: string, thresholdMs = 1000): boolean {
    const lastTime = this.lastProcessedAt.get(sessionId);
    return lastTime !== undefined && Date.now() - lastTime < thresholdMs;
  }

  private rememberDiscoveredLogPath(
    sessionId: string,
    path: string,
    options: { watchFile?: boolean } = {},
  ): void {
    this.knownLogPaths.set(sessionId, path);
    if (options.watchFile !== false) {
      this.watchedFiles.add(path);
    }
  }

  private scheduleProcessFile(path: string, sessionId: string): void {
    const existingTimer = this.debounceTimers.get(path);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      this.debounceTimers.delete(path);
      void this.processFile(path, sessionId);
    }, WATCHER_DEBOUNCE_MS);

    this.debounceTimers.set(path, timer);
  }

  /**
   * Unwatch a .jsonl file to release its FD while keeping directory watches active
   */
  private unwatchFile(path: string): void {
    this.watcher?.unwatch(path);
    this.watchedFiles.delete(path);
    this.fileOffsets.delete(path);
  }

  /**
   * Re-watch a previously unwatched .jsonl file (e.g. resumed session via marker)
   */
  private rewatchFile(path: string): void {
    this.watcher?.add(path);
    this.watchedFiles.add(path);
  }

  /**
   * Reconcile a newly-created marker with this watcher's session state.
   * Called by HookAdapter.onMarkerAdded via ctx.getLogWatcher(...).
   *
   * For Claude: re-arms watching on a known log path so the session's
   * next jsonl write is picked up immediately. No-op for non-Claude
   * adapters and for the Claude no-hooks runtime mode.
   */
  /**
   * Whether this watcher's log tree is the one that discovered `sessionId`
   * (its transcript lives under this watcher's `logDirGlob`). With multiple
   * Claude config dirs, marker events route to the owning watcher so the
   * tree holding the transcript is the one that re-arms / tears down.
   */
  ownsSession(sessionId: string): boolean {
    return this.knownLogPaths.has(sessionId);
  }

  handleMarkerAdded(marker: SessionPidMarker): void {
    if (this.adapter.agentType !== "claude") return;
    if (this.runtimeMode === "claude-no-hooks") return;

    const logPath = this.knownLogPaths.get(marker.session_id);
    if (logPath && !this.watchedFiles.has(logPath)) {
      this.rewatchFile(logPath);
      void this.handleAdd(logPath);
    }
  }

  /**
   * Reconcile a deleted marker with this watcher's session state.
   * Called by HookAdapter.onMarkerRemoved via ctx.getLogWatcher(...).
   */
  handleMarkerRemoved(marker: SessionPidMarker): void {
    if (this.adapter.agentType !== "claude") return;
    if (this.runtimeMode === "claude-no-hooks") return;

    const session = this.sessionManager.getSession(marker.session_id);
    if (!session) return;
    if (session.logPath) this.unwatchFile(session.logPath);
    this.lastProcessedAt.delete(marker.session_id);
    this.adapter.onSessionRemoved?.(marker.session_id);
    this.sessionManager.removeSession(marker.session_id);
  }

  /**
   * Start watching for log file changes.
   *
   * Note: We watch the adapter's log directory directly instead of using
   * glob patterns (chokidar-style globs don't work correctly in Bun, and
   * the native tree watcher has no glob support at all).
   */
  start(): void {
    this.watcher = createLogTreeWatcher(
      this.adapter.logDirGlob,
      this.adapter.watchDepth,
    );

    this.watcher.on("add", (path) => {
      if (!path.endsWith(".jsonl")) return;

      if (this.isInitialScan) {
        this.initialScanQueue.push(path);
      } else {
        void this.handleAdd(path);
      }
    });

    this.watcher.on("ready", () => {
      void this.processInitialBatch();
    });

    this.watcher.on("change", (path) => {
      if (!path.endsWith(".jsonl")) return;
      this.handleChange(path);
    });
    this.watcher.on("unlink", (path) => {
      if (!path.endsWith(".jsonl")) return;
      this.handleUnlink(path);
    });
    this.watcher.on("error", (error) => {
      console.error("Watcher error:", error);
    });

    if (this.adapter.pollsLog) {
      this.startPolling();
    }

    // Adapter-private lifecycle (e.g. Claude subagent chokidar).
    this.adapter.start?.();
  }

  /**
   * Arm the stat-poll loop for adapters whose appends `fs.watch` cannot see
   * (see `LogAdapter.pollsLog`). Idempotent: a second `start()` reuses the
   * live scheduler instead of leaking one, whether the next pass is armed
   * (`pollTimer`) or the current one is still running (`pollInFlight`).
   * Re-arming after a `stop()` is supported: the stopped flag is cleared here.
   */
  private startPolling(): void {
    if (this.pollTimer || this.pollInFlight) return;
    this.pollStopped = false;
    this.schedulePoll();
  }

  /**
   * Arm the next pass. Self-scheduling rather than `setInterval`: the next
   * timer is armed only once the current pass has settled, so a slow pass can
   * never overlap its successor.
   */
  private schedulePoll(): void {
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      const pass = this.runPollPass();
      this.pollInFlight = pass;
      void pass.then(() => {
        if (this.pollInFlight === pass) this.pollInFlight = null;
        if (!this.pollStopped) this.schedulePoll();
      });
    }, LOG_POLL_INTERVAL_MS);
  }

  /**
   * One pass, with failures contained: `stop()` awaits this promise, so it
   * must settle rather than reject.
   */
  private async runPollPass(): Promise<void> {
    try {
      await this.pollOnce();
    } catch (error) {
      console.error("Log poll error:", error);
    }
  }

  /**
   * One poll pass: stat every linked log file of this adapter's agent and
   * dispatch the grown ones through the same debounce path a real change
   * event uses, so polled and event-driven feeds stay one code path.
   *
   * A path with no recorded offset counts as changed: that is a session the
   * daemon just linked, and the first pass is what catches it up.
   *
   * Every `stat` is an await point a `stop()` can land in the middle of, so
   * the stopped flag is re-checked around each one — a dispatch after the
   * shutdown sweep would leave a debounce timer nobody clears.
   */
  private async pollOnce(): Promise<void> {
    for (const session of this.sessionManager.getSessions()) {
      if (this.pollStopped) return;
      if (session.agentType !== this.adapter.agentType) continue;
      const path = session.logPath;
      if (!path) continue;

      let size: number;
      try {
        size = (await stat(path)).size;
      } catch {
        // Rotated, deleted, or momentarily unreadable — the next pass retries.
        continue;
      }
      if (this.pollStopped) return;

      const offset = this.fileOffsets.get(path);
      if (offset !== undefined && size <= offset) continue;

      this.scheduleProcessFile(path, session.id);
    }
  }

  async stop(): Promise<void> {
    this.isInitialScan = false;
    this.initialScanQueue = [];

    // Order matters: the flag and the pending timer go first, then the pass
    // already running is drained, and only THEN does the debounce sweep at
    // the bottom of this method run — a pass that outlived it would re-arm a
    // timer against a watcher that is already down.
    this.pollStopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pollInFlight) {
      await this.pollInFlight;
      this.pollInFlight = null;
    }

    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }

    await this.adapter.stop?.();

    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.fileOffsets.clear();
    this.lastProcessedAt.clear();
    this.watchedFiles.clear();
    this.knownLogPaths.clear();
  }

  /**
   * Process all files discovered during initial scan with a single batch of
   * subprocess calls. Uses process start time correlation when multiple
   * processes share the same cwd.
   */
  private async processInitialBatch(): Promise<void> {
    const paths = this.initialScanQueue;
    this.initialScanQueue = [];
    this.isInitialScan = false;

    if (paths.length === 0) {
      this.readyResolve?.();
      return;
    }

    if (this.runtimeMode === "claude-no-hooks") {
      this.readyResolve?.();
      return;
    }

    if (this.adapter.agentType === "claude") {
      await this.processInitialHookBackedBatch(paths);
    }

    this.readyResolve?.();
  }

  /**
   * Snapshot the sessions the binder's replace/batch decisions inspect.
   * `hasMarker` carries the replace-guard semantic: marker exists AND has
   * a usable pid.
   */
  private buildReplaceableSlices(): ReplaceableSessionSlice[] {
    return this.sessionManager.getSessions().map((s) => ({
      id: s.id,
      agentType: s.agentType,
      cwd: s.cwd,
      encodedCwd: s.cwd ? encodeProjectPath(s.cwd) : null,
      tmuxPane: s.tmuxPane,
      logPath: s.logPath,
      hasMarker: !!getSessionPidMarker(s.id)?.pid,
    }));
  }

  private async processInitialHookBackedBatch(paths: string[]): Promise<void> {
    // One tree for the whole batch (this runs once, at watcher start): it is
    // what lets a transcript whose agent sits behind a pty-allocating wrapper
    // reach its pane at all, since the agent's tty belongs to no pane.
    const [claudeProcs, panes, processTree] = await Promise.all([
      discoverAgentProcesses([CLAUDE_AGENT_DEF]),
      listTmuxPanes(),
      ProcessTree.build(),
    ]);

    // Gather the observation: one item per discovered path (unresolvable
    // ones included — see InitialBatchItem), stat'd once for the sort.
    const items: InitialBatchItem[] = paths.map((path) => {
      const sessionId = this.adapter.resolveSessionIdFromPath(path);
      if (sessionId) {
        // Track all discovered paths for potential re-watch via markers
        this.rememberDiscoveredLogPath(sessionId, path);
      }
      let mtimeMs: number | null = null;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        mtimeMs = null;
      }
      return {
        path,
        sessionId,
        encodedProjectPath: extractEncodedProjectPath(path),
        mtimeMs,
      };
    });

    const historyEntries = readClaudeHistory();
    // Memoized: the binder may consult the same transcript twice (encoded
    // pre-filter miss, then pool entry); one bounded head read per path.
    const transcriptCwdMemo = new Map<string, string | null>();
    const markerPidBySessionId = getMarkerPidSnapshot();
    const { actions, warnings } = decideInitialClaudeBatch(items, {
      processes: claudeProcs,
      panes,
      processTree,
      sessions: this.buildReplaceableSlices(),
      markerPidBySessionId,
      getSessionTimestamps: (sessionId, projectPath) =>
        getSessionTimestampsIn(historyEntries, sessionId, projectPath),
      getTranscriptCwd: (path) => {
        let cwd = transcriptCwdMemo.get(path);
        if (cwd === undefined) {
          cwd = readTranscriptCwd(path);
          transcriptCwdMemo.set(path, cwd);
        }
        return cwd;
      },
    });

    for (const warning of warnings) {
      console.warn(`[binder] ${warning}`);
    }

    for (const action of actions) {
      switch (action.type) {
        case "process-existing":
          this.fileOffsets.set(action.path, 0);
          await this.processFile(action.path, action.sessionId);
          break;
        case "create":
          this.sessionManager.createSession(
            action.sessionId,
            action.path,
            "claude",
            action.cwd,
          );
          this.sessionManager.setTmuxPane(action.sessionId, action.paneId);
          this.sessionManager.setPid(action.sessionId, action.pid);
          this.fileOffsets.set(action.path, 0);
          await this.processFile(action.path, action.sessionId);
          break;
        case "create-unbound":
          // Visibly unbound: the session is real, but the
          // evidence could not distinguish its pane from a runner-up's.
          // No pane, no pid; a marker or a later unambiguous
          // rebind attaches it.
          this.sessionManager.createSession(
            action.sessionId,
            action.path,
            "claude",
            action.cwd,
          );
          this.fileOffsets.set(action.path, 0);
          await this.processFile(action.path, action.sessionId);
          break;
        case "replace":
          await this.applyReplace(action);
          break;
      }
    }

    // Unwatch files that didn't become active sessions to reduce FDs.
    //
    // The marker watcher is already live, so a SessionStart marker can land
    // while the actions above are awaited (e.g. /clear during daemon boot).
    // `handleMarkerAdded` skips a path that is still watched, so unwatching
    // it here would leave that session untracked until a daemon restart. A
    // marker the binder never saw goes through the add path instead, which
    // binds it by that marker. Markers the binder did see keep its verdict.
    // That add is awaited, so iterate a snapshot and re-check each path when
    // its turn comes. No await sits between a path's checks and its unwatch,
    // so a marker arriving after finds the path unwatched and re-arms it.
    for (const path of [...this.watchedFiles]) {
      if (this.fileOffsets.has(path) || !this.watchedFiles.has(path)) continue;
      const sessionId = this.adapter.resolveSessionIdFromPath(path);
      if (
        sessionId &&
        !markerPidBySessionId.has(sessionId) &&
        getSessionPidMarker(sessionId)
      ) {
        await this.handleAdd(path);
        continue;
      }
      this.unwatchFile(path);
    }
  }

  /**
   * Replace a heuristically-matched session with a marker-backed one.
   * The decision (which session, whether at all) is the binder's
   * `decideReplaceHeuristic`; this wrapper feeds it the live session
   * snapshot and applies the outcome. Returns true if replaced.
   */
  private async replaceHeuristicSession(
    encodedProjectPath: string,
    sessionId: string,
    path: string,
    markerPid: number,
    transcriptCwd: string | null,
  ): Promise<boolean> {
    const decision = decideReplaceHeuristic(
      this.buildReplaceableSlices(),
      encodedProjectPath,
    );
    if (!decision) return false;

    await this.applyReplace({
      removeSessionId: decision.removeSessionId,
      removeLogPath: decision.removeLogPath,
      sessionId,
      path,
      paneId: decision.paneId,
      pid: markerPid,
      cwd: transcriptCwd,
    });
    return true;
  }

  /** Apply a replace decision: swap the heuristic session for the marker-backed one. */
  private async applyReplace(action: {
    removeSessionId: string;
    removeLogPath: string;
    sessionId: string;
    path: string;
    paneId: string;
    pid: number;
    /** The session's real cwd; see {@link InitialBatchAction}. */
    cwd: string | null;
  }): Promise<void> {
    this.adapter.onSessionRemoved?.(action.removeSessionId);
    this.sessionManager.removeSession(action.removeSessionId);
    this.rebindAttemptAt.delete(action.removeSessionId);
    this.encodingDriftWarned.delete(action.removeSessionId);
    this.unwatchFile(action.removeLogPath);

    this.sessionManager.createSession(
      action.sessionId,
      action.path,
      "claude",
      action.cwd,
    );
    this.sessionManager.setTmuxPane(action.sessionId, action.paneId);
    this.sessionManager.setPid(action.sessionId, action.pid);
    this.fileOffsets.set(action.path, 0);
    await this.processFile(action.path, action.sessionId);
  }

  /**
   * Handle new log file added.
   * - Claude with hooks: full hook-backed session creation flow.
   * - Claude no-hooks:   no-op (pane tracking owns session creation).
   * - Other agents:      dispatch to processFile only when the daemon has
   *                      already linked the rollout file to a pane-tracked
   *                      session via `setNativeSessionId` + `setLogPath`.
   */
  private async handleAdd(path: string): Promise<void> {
    const nativeId = this.adapter.resolveSessionIdFromPath(path);
    if (!nativeId) return;

    if (this.adapter.agentType !== "claude") {
      await this.dispatchByNativeSessionId(nativeId, path);
      return;
    }

    if (this.runtimeMode === "claude-no-hooks") return;

    this.rememberDiscoveredLogPath(nativeId, path);

    await this.handleHookBackedClaudeAdd(nativeId, path);
  }

  /**
   * Look up the ccmux session associated with a log file by `nativeSessionId`
   * and feed the file through `processFile`. Used by non-Claude adapters whose
   * session creation/linking is owned by the daemon, not the watcher.
   */
  private async dispatchByNativeSessionId(
    nativeId: string,
    path: string,
  ): Promise<void> {
    const session = this.sessionManager.getSessionByNativeSessionId(nativeId);
    if (!session) return;
    this.rememberDiscoveredLogPath(session.id, path);
    if (!this.fileOffsets.has(path)) {
      this.fileOffsets.set(path, 0);
    }
    await this.processFile(path, session.id);
  }

  /**
   * Process a specific path now, used by the daemon after linking a
   * pane-tracked session to a newly-discovered rollout file. Resets the
   * offset so the file reads from the start.
   */
  async processPath(path: string): Promise<void> {
    const nativeId = this.adapter.resolveSessionIdFromPath(path);
    if (!nativeId) return;
    this.fileOffsets.delete(path);
    await this.dispatchByNativeSessionId(nativeId, path);
  }

  /**
   * Create or update a session from a new log file.
   * Priority:
   * 1. Marker file (authoritative when hooks are configured)
   * 2. Assignment-gated start-time correlation (binder ladder 2:
   *    direction/tolerance eligibility, ambiguity refusal)
   *
   * An ambiguous correlation creates the session visibly UNBOUND (no pane,
   * no pid) instead of binding a guess; a marker or a later
   * unambiguous rebind attempt (see `handleHookBackedClaudeChange`)
   * attaches it.
   */
  private async handleHookBackedClaudeAdd(
    sessionId: string,
    path: string,
  ): Promise<void> {
    if (this.sessionManager.hasSession(sessionId)) {
      this.fileOffsets.set(path, 0);
      await this.processFile(path, sessionId);
      return;
    }

    const encodedProjectPath = extractEncodedProjectPath(path);
    if (!encodedProjectPath) {
      this.unwatchFile(path);
      return;
    }

    const marker = getSessionPidMarker(sessionId);
    // Read up front rather than only on the fallback path below: the
    // marker-claimed branch is the one that USED to create the session with a
    // decoded project dir name, so a hyphenated cwd came out corrupted
    // precisely when hooks were installed (issue #156). Claude's marker
    // carries no cwd, so the transcript is the authoritative source here.
    const transcriptCwd = readTranscriptCwd(path);
    // One tree across both resolvers below (built only if one of them
    // actually reaches its ancestry pass).
    const getProcessTree = lazyProcessTree();
    const paneInfo = await findPaneByMarker(sessionId, getProcessTree);

    // Several adds can be in flight for one transcript: a change event starts
    // one per write until the session exists, and the marker re-arm and the
    // retry below start more. All of them passed the check at the top before
    // awaiting, so each create re-checks with no await in between, and only
    // the first add to resume creates the session.
    if (paneInfo) {
      // The marker's pane is authoritative, so it applies to a session a
      // sibling created first, and binds one the ambiguous arm left unbound.
      if (!this.sessionManager.hasSession(sessionId)) {
        this.sessionManager.createSession(
          sessionId,
          path,
          "claude",
          transcriptCwd,
        );
      }
      this.sessionManager.setTmuxPane(sessionId, paneInfo.paneId);
      const processPid = await this.findProcessPidForPane(paneInfo.paneId);
      this.sessionManager.setPid(sessionId, marker?.pid ?? processPid ?? null);
      this.fileOffsets.set(path, 0);
      await this.processFile(path, sessionId);
      return;
    }

    this.warnOnEncodingDrift(sessionId, transcriptCwd, encodedProjectPath);

    const decision = await findPaneForNewSession(
      this.sessionManager,
      encodedProjectPath,
      sessionId,
      transcriptCwd,
      getProcessTree,
    );

    // A sibling created the session while this add awaited. Its binding
    // stands: this add's start-time guess must not rebind it, the replace
    // arm must not evict another session for it, and its transcript must
    // stay watched.
    if (this.sessionManager.hasSession(sessionId)) {
      this.fileOffsets.set(path, 0);
      await this.processFile(path, sessionId);
      return;
    }

    if (decision.kind === "bound") {
      this.sessionManager.createSession(
        sessionId,
        path,
        "claude",
        transcriptCwd,
      );
      this.sessionManager.setTmuxPane(sessionId, decision.pane.paneId);
      this.sessionManager.setPid(sessionId, decision.pid);
      this.fileOffsets.set(path, 0);
      await this.processFile(path, sessionId);
      return;
    }

    if (decision.kind === "ambiguous") {
      this.sessionManager.createSession(
        sessionId,
        path,
        "claude",
        transcriptCwd,
      );
      this.fileOffsets.set(path, 0);
      await this.processFile(path, sessionId);
      return;
    }

    // No eligible pane. Only replace an existing heuristic-matched session
    // when the new session has an authoritative marker claim.
    if (marker?.pid) {
      const replaced = await this.replaceHeuristicSession(
        encodedProjectPath,
        sessionId,
        path,
        marker.pid,
        transcriptCwd,
      );
      if (replaced) return;
    }

    // The marker can land while the awaits above are in flight. On /clear,
    // Claude writes the new transcript ~100ms before its SessionStart hook
    // writes the marker, and the pre-clear session still holds the pane, so
    // the start-time fallback finds nothing. `handleMarkerAdded` skips a
    // path that is still watched, so unwatching here would leave the session
    // untracked until a daemon restart. Retry once with the marker instead.
    // It retries at most once: the re-entered call reads `marker` before its
    // first await, so this check is false there. No await sits between this
    // check and the unwatch, so a marker arriving after it finds the path
    // unwatched and re-arms it the normal way.
    if (!marker && getSessionPidMarker(sessionId)) {
      await this.handleHookBackedClaudeAdd(sessionId, path);
      return;
    }
    // A sibling can still create the session during the replace await above.
    // Unwatching would freeze that session's transcript.
    if (this.sessionManager.hasSession(sessionId)) return;
    this.unwatchFile(path);
  }

  /** Encoding-drift canary, warned at most once per session. */
  private warnOnEncodingDrift(
    sessionId: string,
    transcriptCwd: string | null,
    encodedProjectPath: string,
  ): void {
    if (!transcriptCwd || this.encodingDriftWarned.has(sessionId)) return;
    const drift = encodingDriftWarning(transcriptCwd, encodedProjectPath);
    if (drift) {
      this.encodingDriftWarned.add(sessionId);
      console.warn(`[binder] ${sessionId}: ${drift}`);
    }
  }

  /**
   * Re-attempt pane resolution for a session that exists but is unbound
   * (created via the ambiguity arm, or soft-evicted). Runs off transcript
   * activity with a cooldown so a working session retries at most every
   * `REBIND_COOLDOWN_MS`: when the evidence has since become unambiguous
   * (e.g. the competing panes exited, or a marker appeared), the row heals
   * without waiting for a daemon restart.
   */
  private async tryRebindUnboundClaudeSession(
    sessionId: string,
    path: string,
  ): Promise<void> {
    const encodedProjectPath = extractEncodedProjectPath(path);
    if (!encodedProjectPath) return;

    const marker = getSessionPidMarker(sessionId);
    // This pass runs every REBIND_COOLDOWN_MS for every unbound Claude
    // session, so the two resolvers below share ONE tree rather than each
    // spawning its own `ps`.
    const getProcessTree = lazyProcessTree();
    const paneInfo = await findPaneByMarker(sessionId, getProcessTree);
    if (paneInfo) {
      this.sessionManager.setTmuxPane(sessionId, paneInfo.paneId);
      const processPid = await this.findProcessPidForPane(paneInfo.paneId);
      this.sessionManager.setPid(sessionId, marker?.pid ?? processPid ?? null);
      return;
    }

    const decision = await findPaneForNewSession(
      this.sessionManager,
      encodedProjectPath,
      sessionId,
      readTranscriptCwd(path),
      getProcessTree,
    );
    if (decision.kind === "bound") {
      this.sessionManager.setTmuxPane(sessionId, decision.pane.paneId);
      this.sessionManager.setPid(sessionId, decision.pid);
    }
  }

  /** Resolves the Claude process (not just any pane process) by matching pane TTY. */
  private async findProcessPidForPane(paneId: string): Promise<number | null> {
    const panes = await listTmuxPanes();
    const pane = panes.find((p) => p.paneId === paneId);
    if (!pane?.tty) return null;

    const claudeProcesses = await discoverAgentProcesses([CLAUDE_AGENT_DEF]);
    const normalizedPaneTty = normalizeTty(pane.tty);
    const process = claudeProcesses.find(
      (p) => normalizeTty(p.tty) === normalizedPaneTty,
    );
    return process?.pid ?? null;
  }

  /**
   * Handle log file changed.
   * - Claude with hooks: hook-backed change handler.
   * - Claude no-hooks:   no-op (pane tracking owns updates).
   * - Other agents:      schedule processFile if the daemon has linked the
   *                      file to a session.
   */
  private handleChange(path: string): void {
    const nativeId = this.adapter.resolveSessionIdFromPath(path);
    if (!nativeId) return;

    if (this.adapter.agentType !== "claude") {
      const session = this.sessionManager.getSessionByNativeSessionId(nativeId);
      if (!session) return;
      this.scheduleProcessFile(path, session.id);
      return;
    }

    if (this.runtimeMode === "claude-no-hooks") return;

    this.handleHookBackedClaudeChange(nativeId, path);
  }

  private handleHookBackedClaudeChange(sessionId: string, path: string): void {
    if (!this.sessionManager.hasSession(sessionId)) {
      void this.handleAdd(path);
      return;
    }

    const session = this.sessionManager.getSession(sessionId);
    if (session && session.tmuxPane === null) {
      const last = this.rebindAttemptAt.get(sessionId) ?? 0;
      const now = Date.now();
      if (now - last >= LogWatcher.REBIND_COOLDOWN_MS) {
        this.rebindAttemptAt.set(sessionId, now);
        void this.tryRebindUnboundClaudeSession(sessionId, path);
      }
    }

    this.scheduleProcessFile(path, sessionId);
  }

  /**
   * Handle log file removed.
   *
   * For non-Claude agents and Claude no-hooks, only the per-file caches are
   * cleared. SessionManager removal is owned by `cleanupStaleSessions` (PID
   * liveness). Hook-backed Claude removes the session here because hooks
   * provide an authoritative session-end signal via the marker file as well.
   */
  private handleUnlink(path: string): void {
    const nativeId = this.adapter.resolveSessionIdFromPath(path);
    if (!nativeId) return;

    this.fileOffsets.delete(path);
    this.watchedFiles.delete(path);

    if (this.adapter.agentType !== "claude") {
      const session = this.sessionManager.getSessionByNativeSessionId(nativeId);
      if (session) {
        this.knownLogPaths.delete(session.id);
        this.lastProcessedAt.delete(session.id);
      }
      return;
    }

    this.knownLogPaths.delete(nativeId);
    this.lastProcessedAt.delete(nativeId);
    this.rebindAttemptAt.delete(nativeId);
    this.encodingDriftWarned.delete(nativeId);
    if (this.runtimeMode === "claude-no-hooks") return;
    this.adapter.onSessionRemoved?.(nativeId);
    this.sessionManager.removeSession(nativeId);
  }

  /**
   * Process a log file and update session state via the adapter, one read
   * per transcript at a time.
   *
   * Reads of one file must not overlap. Several adds can each reset its
   * offset to 0 and start a full seed, and a change event can start a read
   * while another is in flight. Each read writes its state and offset when it
   * finishes, so a slow seed that finishes last would put an older state and
   * an earlier offset over a newer read's, and nothing reads the skipped
   * bytes again until the file next changes. A Claude row seeded mid-tool
   * then sits at `working` under the stale-pane loop's pending-tool veto.
   *
   * A request that arrives during a read joins it: the read runs once more
   * when it finishes (with the latest request's session id), and every
   * caller's promise settles after that pass, so an awaiting caller still
   * sees a read that started after its call.
   */
  private processFile(path: string, sessionId: string): Promise<void> {
    const inFlight = this.fileReads.get(path);
    if (inFlight) {
      inFlight.again = sessionId;
      return inFlight.done;
    }
    const read: { again: string | null; done: Promise<void> } = {
      again: null,
      done: Promise.resolve(),
    };
    this.fileReads.set(path, read);
    read.done = (async () => {
      try {
        let next: string | null = sessionId;
        let caughtUp = false;
        while (next !== null) {
          const id: string = next;
          read.again = null;
          const grew = await this.readFile(path, id);
          // One catch-up per run, so a file whose seed cannot reach its end
          // (no complete line yet) does not re-seed in a loop.
          const catchUp = grew && !caughtUp;
          if (catchUp) caughtUp = true;
          next = read.again ?? (catchUp ? id : null);
        }
      } finally {
        this.fileReads.delete(path);
      }
    })();
    return read.done;
  }

  /**
   * One read of a log file. Answers true when a full seed ended short of the
   * file's current size: bytes appended while it read sit past its offset,
   * and no change event may follow to read them, so the caller reads again.
   */
  private async readFile(path: string, sessionId: string): Promise<boolean> {
    const offset = this.fileOffsets.get(path) || 0;

    if (offset === 0) {
      const { state, newOffset, failed } =
        await this.adapter.deriveFullState(path);
      // A failed read is not a derivation: it must neither clobber the live
      // state nor record an offset (0 against a non-empty file re-arms this
      // full derive on every poll pass). Leaving the offset unset is what
      // makes the next pass retry the read.
      if (failed) return false;
      this.sessionManager.updateSession(sessionId, state);
      this.fileOffsets.set(path, newOffset);
      this.adapter.onSessionStateUpdated?.(sessionId, state);
      this.lastProcessedAt.set(sessionId, Date.now());
      let size = 0;
      try {
        size = Bun.file(path).size;
      } catch {
        // Unreadable now: nothing to catch up on.
      }
      return size > newOffset;
    }

    const session = this.sessionManager.getSession(sessionId);
    if (!session) return false;

    const currentState = sessionToState(session);
    const {
      state: newState,
      newOffset,
      hasNewEntries,
    } = await this.adapter.deriveIncrementalState(path, offset, currentState);

    this.fileOffsets.set(path, newOffset);

    if (newState.status !== session.status || hasNewEntries) {
      this.sessionManager.updateSession(sessionId, newState);
    }

    this.adapter.onSessionStateUpdated?.(sessionId, newState);
    this.lastProcessedAt.set(sessionId, Date.now());
    return false;
  }
}
