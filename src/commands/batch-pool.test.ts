import { describe, expect, it } from "bun:test";
import type {
  SessionStreamHandlers,
  StreamedSession,
} from "../lib/session-stream";
import type { SessionStatus } from "../types/session";
import {
  runPool,
  type LaunchResult,
  type PoolOptions,
  type PoolTimings,
} from "./batch-pool";

/** Give-ups far off unless a test asks for one, so none fires by accident. */
const SLOW: PoolTimings = {
  sessionMs: 60_000,
  firstTurnMs: 60_000,
  goneMs: 60_000,
  unreadIdleMs: 60_000,
  reconnectMs: 60_000,
  retryMs: 1,
};

/** Let every queued microtask and 0ms timer run. */
const settle = () => Bun.sleep(5);

/** A pool over a scripted daemon: unit `i` spawns into pane `%i`. */
function harness(
  count: number,
  options: Partial<Omit<PoolOptions, "timings">> & {
    timings?: Partial<PoolTimings>;
    launch?: (i: number) => LaunchResult | Promise<LaunchResult>;
    startsWorking?: boolean;
  } = {},
) {
  const launched: number[] = [];
  const stop = new AbortController();
  let handlers: SessionStreamHandlers | null = null;
  let drop: (error: Error) => void = () => {};
  let connections = 0;
  let refuse = false;
  /** Rows carry the status before, as the daemon's do. */
  const last = new Map<number, SessionStatus>();
  const { launch, startsWorking = true, timings, ...rest } = options;
  const done = runPool({
    units: Array.from({ length: count }, (_, i) => ({
      startsWorking,
      launch: async () => {
        launched.push(i);
        return (await launch?.(i)) ?? { ok: true, paneId: `%${i}` };
      },
    })),
    stream: (h, signal) => {
      connections++;
      if (refuse) return Promise.reject(new Error("refused"));
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      handlers = h;
      drop = reject;
      signal.addEventListener("abort", () => resolve());
      h.onInit([]);
      return promise;
    },
    signal: stop.signal,
    timings: { ...SLOW, ...timings },
    ...rest,
  });
  const row = (
    i: number,
    status: SessionStatus,
    extra: Partial<StreamedSession> = {},
  ): StreamedSession => ({
    id: `s${i}`,
    status,
    tmuxPane: `%${i}`,
    previousStatus: null,
    ...extra,
  });
  return {
    launched,
    done,
    stop,
    row,
    connections: () => connections,
    init: (rows: StreamedSession[]) => handlers?.onInit(rows),
    say: async (
      i: number,
      status: SessionStatus,
      extra?: Partial<StreamedSession>,
    ) => {
      const previousStatus = last.get(i) ?? null;
      last.set(i, status);
      handlers?.onSession(row(i, status, { previousStatus, ...extra }));
      await settle();
    },
    remove: async (id: string) => {
      handlers?.onRemoved(id);
      await settle();
    },
    drop: async (error = "gone", refuseNext = false) => {
      refuse = refuseNext;
      drop(new Error(error));
      await settle();
    },
    states: async () => (await done).units.map((unit) => unit.state),
  };
}

describe("runPool: slots", () => {
  it("launches everything when nothing limits it", async () => {
    const h = harness(3);
    await settle();
    expect(h.launched).toEqual([0, 1, 2]);
    for (const i of [0, 1, 2]) await h.say(i, "working");
    expect(await h.states()).toEqual(["working", "working", "working"]);
  });

  // The spawn answers before the session exists, and the session is idle
  // before its first turn: neither may read as a finished unit.
  it("holds a slot from the launch, through the idle before the first turn", async () => {
    const h = harness(2, { maxConcurrent: 1 });
    await settle();
    expect(h.launched).toEqual([0]);
    await h.say(0, "idle");
    expect(h.launched).toEqual([0]);
    await h.say(0, "working");
    expect(h.launched).toEqual([0]);
    await h.say(0, "idle");
    expect(h.launched).toEqual([0, 1]);
    await h.say(1, "working");
    expect(await h.states()).toEqual(["idle", "working"]);
  });

  it("frees a slot when a session waits for the user", async () => {
    const h = harness(3, { maxConcurrent: 1 });
    await settle();
    await h.say(0, "working");
    await h.say(0, "waiting");
    expect(h.launched).toEqual([0, 1]);
    // Straight to a prompt, never seen working.
    await h.say(1, "waiting");
    expect(h.launched).toEqual([0, 1, 2]);
    await h.say(2, "working");
    expect(await h.states()).toEqual(["waiting", "waiting", "working"]);
  });

  it("counts an answered session again before launching more", async () => {
    const h = harness(3, { maxConcurrent: 1 });
    await settle();
    await h.say(0, "waiting");
    await h.say(0, "working");
    await h.say(1, "working");
    await h.say(1, "idle");
    expect(h.launched).toEqual([0, 1]);
    await h.say(0, "idle");
    expect(h.launched).toEqual([0, 1, 2]);
    await h.say(2, "working");
    await h.done;
  });

  it("frees a slot when a turn came and went unseen", async () => {
    const h = harness(2, { maxConcurrent: 1 });
    await settle();
    await h.say(0, "idle", { previousStatus: "working" });
    expect(h.launched).toEqual([0, 1]);
    h.stop.abort();
    await h.done;
  });

  it("frees a slot when the session ends, but not when its id is replaced", async () => {
    const h = harness(2, { maxConcurrent: 1, timings: { goneMs: 40 } });
    await settle();
    await h.say(0, "working");
    await h.remove("s0");
    await h.say(0, "working", { id: "better-id" });
    await Bun.sleep(60);
    expect(h.launched).toEqual([0]);
    await h.remove("better-id");
    await Bun.sleep(60);
    expect(h.launched).toEqual([0, 1]);
    await h.say(1, "working");
    expect((await h.done).units[0]).toEqual({
      state: "ended",
      paneId: "%0",
      sessionId: "better-id",
    });
  });

  it("gives up on a pane that never shows a session", async () => {
    const h = harness(2, { timings: { sessionMs: 20 } });
    expect(await h.states()).toEqual(["no session", "no session"]);
  });

  it("gives up on a session that never starts its first turn", async () => {
    const h = harness(1, { timings: { firstTurnMs: 20 } });
    await settle();
    await h.say(0, "idle");
    expect(await h.states()).toEqual(["idle"]);
  });

  it("does not wait for a turn from a session with no prompt", async () => {
    const h = harness(1, { startsWorking: false });
    await settle();
    await h.say(0, "idle");
    expect(await h.states()).toEqual(["idle"]);
  });

  it("stays until nothing works with wait", async () => {
    const h = harness(1, { wait: true });
    await settle();
    await h.say(0, "working");
    const early = await Promise.race([h.done, Bun.sleep(20)]);
    expect(early).toBeUndefined();
    await h.say(0, "idle");
    expect(await h.states()).toEqual(["idle"]);
  });
});

describe("runPool: failures and stopping", () => {
  it("reports a failed launch and carries on", async () => {
    const h = harness(2, {
      maxConcurrent: 1,
      launch: (i) =>
        i === 0 ? { ok: false, error: "no" } : { ok: true, paneId: "%1" },
    });
    await settle();
    await h.say(1, "working");
    const result = await h.done;
    expect(result.fatal).toBeUndefined();
    expect(result.units[0]).toMatchObject({ state: "failed", error: "no" });
    expect(result.units[1].state).toBe("working");
  });

  it("stops at a failure every later unit would repeat", async () => {
    const h = harness(3, {
      launch: () => ({ ok: false, error: "too old", fatal: true }),
    });
    expect(await h.states()).toEqual(["failed", "not started", "not started"]);
    expect((await h.done).fatal).toBe("too old");
  });

  it("stops launching when cancelled and leaves the rest reported", async () => {
    const h = harness(3, { maxConcurrent: 1 });
    await settle();
    await h.say(0, "working");
    h.stop.abort();
    expect(await h.states()).toEqual(["working", "not started", "not started"]);
    expect(h.launched).toEqual([0]);
  });

  it("finishes the spawn in flight when cancelled, so its pane is known", async () => {
    const answer = Promise.withResolvers<LaunchResult>();
    const h = harness(2, { launch: () => answer.promise });
    await settle();
    h.stop.abort();
    await settle();
    answer.resolve({ ok: true, paneId: "%7" });
    const { units } = await h.done;
    expect(units[0]).toMatchObject({ state: "starting", paneId: "%7" });
    expect(units[1].state).toBe("not started");
  });

  it("reconnects, and catches up on what it missed", async () => {
    const h = harness(2, { maxConcurrent: 1 });
    await settle();
    await h.say(0, "working");
    await h.drop();
    expect(h.connections()).toBe(2);
    h.init([h.row(0, "idle", { previousStatus: "working" })]);
    await settle();
    expect(h.launched).toEqual([0, 1]);
    await h.say(1, "working");
    await h.done;
  });

  // A restarted daemon lists every session as idle before it has read them.
  it("does not take a restarted daemon's first idle for the end of a turn", async () => {
    const h = harness(2, { maxConcurrent: 1, timings: { unreadIdleMs: 40 } });
    await settle();
    await h.say(0, "working");
    await h.drop();
    h.init([h.row(0, "idle")]);
    await settle();
    await h.say(0, "working");
    await Bun.sleep(60);
    expect(h.launched).toEqual([0]);
    // Still idle after a while: it finished while the daemon was away.
    await h.say(0, "idle", { previousStatus: null });
    expect(h.launched).toEqual([0]);
    await Bun.sleep(60);
    expect(h.launched).toEqual([0, 1]);
    await h.say(1, "working");
    await h.done;
  });

  it("does not give up on a session while the daemon is away", async () => {
    const h = harness(1, { timings: { firstTurnMs: 20, reconnectMs: 60 } });
    await settle();
    await h.say(0, "idle");
    await h.drop("reset", true);
    const result = await h.done;
    expect(result.fatal).toBe("Lost the daemon: refused");
    expect(result.units[0].state).toBe("starting");
  });

  it("gives up on a daemon that stays away", async () => {
    const h = harness(2, { maxConcurrent: 1, timings: { reconnectMs: 20 } });
    await settle();
    await h.say(0, "working");
    await h.drop("reset", true);
    const result = await h.done;
    expect(result.fatal).toBe("Lost the daemon: refused");
    expect(result.units.map((u) => u.state)).toEqual([
      "working",
      "not started",
    ]);
  });
});
