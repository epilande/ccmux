/**
 * Running a planned batch: spawn units one at a time, holding the next back
 * while `maxConcurrent` agents are already working.
 *
 * What occupies a slot is subtler than "is it working". `POST /spawn` answers
 * as soon as the command is typed into the pane; the session shows up later
 * and is `idle` before its first turn. Reading the state alone would free
 * every slot at once, so a unit also holds its slot while it is STARTING:
 * from the launch until it is seen working, blocks on the user, or runs out
 * of time to do either.
 *
 * A slot is held by a unit working NOW. One that was waiting and gets
 * answered counts again, which can put the batch over its limit for a while;
 * nothing new launches until it is back under.
 *
 * Units are tracked by PANE. That is what a spawn returns, and a session's id
 * can be replaced under it (a heuristic match by a hook-backed one, `/clear`).
 */

import {
  mayBeUnread,
  UNREAD_IDLE_MS,
  type SessionStream,
  type StreamedSession,
} from "../lib/session-stream";
import type { SessionStatus } from "../types/session";

export type LaunchResult =
  | { ok: true; paneId: string }
  /** `fatal` stops the batch: the next unit would fail the same way. */
  | { ok: false; error: string; fatal?: boolean };

export type UnitState =
  | "not started"
  | "failed"
  /** Spawned, its agent not seen working yet. */
  | "starting"
  /** Spawned, but no session ever showed up in its pane. */
  | "no session"
  /** Its session was there and is gone. */
  | "ended"
  | SessionStatus;

export interface UnitReport {
  state: UnitState;
  paneId: string | null;
  sessionId: string | null;
  error?: string;
}

export interface PoolTimings {
  /** How long a spawned pane may take to show a session. */
  sessionMs: number;
  /** How long a session may sit idle before its first turn is given up on. */
  firstTurnMs: number;
  /** How long a session may be gone before it counts as ended. Longer than a
   *  restarted daemon needs to find its sessions again. */
  goneMs: number;
  /** How long a working session may read `idle` without a turn behind it. */
  unreadIdleMs: number;
  /** How long to keep trying to reach the daemon, and how often. */
  reconnectMs: number;
  retryMs: number;
}

export const POOL_TIMINGS: PoolTimings = {
  sessionMs: 60_000,
  firstTurnMs: 20_000,
  goneMs: 10_000,
  unreadIdleMs: UNREAD_IDLE_MS,
  reconnectMs: 30_000,
  retryMs: 1_000,
};

export interface PoolUnit {
  /** False when the agent starts with nothing to do, so never works. */
  startsWorking: boolean;
  launch(): Promise<LaunchResult>;
}

export interface PoolOptions {
  units: PoolUnit[];
  maxConcurrent?: number;
  /** Stay until no unit is working, not just until all have started. */
  wait?: boolean;
  stream: SessionStream;
  /** Aborting it stops launching and returns; sessions are left running. */
  signal: AbortSignal;
  onLaunched?(index: number, result: LaunchResult): void;
  timings?: PoolTimings;
}

export interface PoolResult {
  units: UnitReport[];
  /** Why the batch stopped early, other than being cancelled. */
  fatal?: string;
}

interface Tracked extends UnitReport {
  startsWorking: boolean;
  /** Pending give-up: start, first turn, gone, or an unread idle. */
  timer?: Timer;
  timerFor?: "session" | "firstTurn" | "gone" | "unread";
}

export async function runPool(options: PoolOptions): Promise<PoolResult> {
  const { units, signal } = options;
  const limit = options.maxConcurrent ?? Infinity;
  const timings = options.timings ?? POOL_TIMINGS;
  const tracked: Tracked[] = units.map((unit) => ({
    state: "not started",
    paneId: null,
    sessionId: null,
    startsWorking: unit.startsWorking,
  }));
  const sessions = new Map<string, StreamedSession>();
  let connected = false;
  let fatal: string | undefined;

  let wake: () => void = () => {};
  const changed = () => wake();
  /** Resolves once `ready` holds, or the batch is stopped. */
  const until = async (ready: () => boolean): Promise<void> => {
    while (!signal.aborted && fatal === undefined && !ready()) {
      const next = Promise.withResolvers<void>();
      wake = next.resolve;
      await next.promise;
    }
  };

  const clearTimer = (unit: Tracked) => {
    clearTimeout(unit.timer);
    unit.timer = undefined;
    unit.timerFor = undefined;
  };
  /** One timer per unit. Re-arming for the same reason keeps the deadline. */
  const giveUpAfter = (
    unit: Tracked,
    reason: NonNullable<Tracked["timerFor"]>,
    ms: number,
    state: UnitState,
  ) => {
    if (unit.timerFor === reason) return;
    clearTimer(unit);
    unit.timerFor = reason;
    unit.timer = setTimeout(() => {
      clearTimer(unit);
      unit.state = state;
      changed();
    }, ms);
  };

  /** Bring one unit up to date with the sessions as last heard. */
  const refresh = (unit: Tracked) => {
    // Silence from a daemon that is away says nothing about a session.
    if (unit.paneId === null || !connected) return;
    const session = [...sessions.values()].find(
      (s) => s.tmuxPane === unit.paneId,
    );
    if (!session) {
      if (unit.sessionId !== null && unit.state !== "ended") {
        giveUpAfter(unit, "gone", timings.goneMs, "ended");
      } else if (unit.state === "starting") {
        giveUpAfter(unit, "session", timings.sessionMs, "no session");
      }
      return;
    }
    unit.sessionId = session.id;
    if (unit.state === "working" && mayBeUnread(session)) {
      giveUpAfter(unit, "unread", timings.unreadIdleMs, "idle");
      return;
    }
    const started =
      unit.state !== "starting" ||
      !unit.startsWorking ||
      session.status !== "idle" ||
      // Its first turn came and went between two events.
      session.previousStatus === "working";
    if (started) {
      clearTimer(unit);
      unit.state = session.status;
    } else {
      giveUpAfter(unit, "firstTurn", timings.firstTurnMs, "idle");
    }
  };
  const refreshAll = () => {
    for (const unit of tracked) refresh(unit);
    changed();
  };

  const following = new AbortController();
  const follow = async () => {
    let lostAt = Date.now();
    while (!following.signal.aborted) {
      let reason = "the connection closed";
      try {
        await options.stream(
          {
            onInit(rows) {
              connected = true;
              sessions.clear();
              for (const row of rows) sessions.set(row.id, row);
              refreshAll();
            },
            onSession(session) {
              sessions.set(session.id, session);
              refreshAll();
            },
            onRemoved(sessionId) {
              sessions.delete(sessionId);
              refreshAll();
            },
          },
          following.signal,
        );
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      if (following.signal.aborted) return;
      if (connected) lostAt = Date.now();
      connected = false;
      // `onInit` arms them again.
      for (const unit of tracked) clearTimer(unit);
      if (Date.now() - lostAt >= timings.reconnectMs) {
        fatal = `Lost the daemon: ${reason}`;
        changed();
        return;
      }
      await Bun.sleep(timings.retryMs);
    }
  };

  signal.addEventListener("abort", changed);
  void follow();

  const starting = () => tracked.some((unit) => unit.state === "starting");
  const occupied = () =>
    tracked.filter(
      (unit) => unit.state === "starting" || unit.state === "working",
    ).length;

  try {
    for (const [i, unit] of units.entries()) {
      // Connected as well as under the limit: without the stream nothing
      // ever leaves `working`, and a daemon that is down cannot spawn.
      await until(() => connected && occupied() < limit);
      if (signal.aborted || fatal !== undefined) break;
      // Never abandoned part-way: the daemon may already have made the
      // worktree, and the report has to say which pane it went to.
      const result = await unit.launch();
      if (result.ok) {
        tracked[i].state = "starting";
        tracked[i].paneId = result.paneId;
        refresh(tracked[i]);
      } else {
        tracked[i].state = "failed";
        tracked[i].error = result.error;
        if (result.fatal) fatal = result.error;
      }
      options.onLaunched?.(i, result);
    }
    await until(() => (options.wait ? occupied() === 0 : !starting()));
  } finally {
    signal.removeEventListener("abort", changed);
    following.abort();
    for (const unit of tracked) clearTimer(unit);
  }

  return {
    units: tracked.map(({ state, paneId, sessionId, error }) => ({
      state,
      paneId,
      sessionId,
      ...(error !== undefined ? { error } : {}),
    })),
    ...(fatal !== undefined ? { fatal } : {}),
  };
}
