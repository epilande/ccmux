import { describe, expect, it } from "bun:test";
import { MinIntervalGate, ScanScheduler } from "./scan-scheduler";

/** A scheduler on a fake clock and timer list, with a scan the test can hold
 *  open to model one in flight. */
function setup(nextDelayMs = () => 5_000) {
  let now = 0;
  const timers: { id: number; fn: () => void; due: number }[] = [];
  let nextId = 1;
  let scans = 0;
  let hold: { release: () => void } | null = null;

  const scheduler = new ScanScheduler({
    scan: async () => {
      scans++;
      if (hold) {
        await new Promise<void>((resolve) => {
          hold!.release = resolve;
        });
      }
    },
    nextDelayMs,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.push({ id, fn, due: now + ms });
      return id;
    },
    clearTimer: (handle) => {
      const index = timers.findIndex((t) => t.id === handle);
      if (index >= 0) timers.splice(index, 1);
    },
  });

  return {
    scheduler,
    get scans() {
      return scans;
    },
    /** Due times of the pending timers. */
    due: () => timers.map((t) => t.due),
    /** Move the clock to `at` and fire whatever is due by then. */
    async advanceTo(at: number) {
      now = at;
      for (const timer of timers.filter((t) => t.due <= at)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.fn();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    holdScans() {
      hold = { release: () => {} };
    },
    async releaseScan() {
      const pending = hold;
      hold = null;
      pending?.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

describe("ScanScheduler", () => {
  it("scans on the interval, scheduling each next scan once the last ends", async () => {
    const h = setup();
    h.scheduler.start(5_000);
    expect(h.due()).toEqual([5_000]);

    await h.advanceTo(5_000);
    expect(h.scans).toBe(1);
    expect(h.due()).toEqual([10_000]);
  });

  it("pulls the next scan forward on request", async () => {
    const h = setup();
    h.scheduler.start(5_000);
    await h.advanceTo(1_000);

    h.scheduler.requestSoon(1_300);
    expect(h.due()).toEqual([2_300]);
    await h.advanceTo(2_300);
    expect(h.scans).toBe(1);
  });

  it("shares one scan between requests in the same window", async () => {
    const h = setup();
    h.scheduler.start(5_000);

    h.scheduler.requestSoon(1_300);
    h.scheduler.requestSoon(1_300);
    h.scheduler.requestSoon(3_000);
    expect(h.due()).toEqual([1_300]);
  });

  it("never pushes a scan already due sooner further out", async () => {
    const h = setup();
    h.scheduler.start(500);
    h.scheduler.requestSoon(1_300);
    expect(h.due()).toEqual([500]);
  });

  it("never starts a scan beside one in flight; that scan reschedules as it ends", async () => {
    let pending = true;
    const h = setup(() => (pending ? 1_300 : 5_000));
    h.scheduler.start(5_000);
    h.holdScans();
    await h.advanceTo(5_000);
    expect(h.scans).toBe(1);

    h.scheduler.requestSoon(1_300);
    expect(h.due()).toEqual([]);

    await h.releaseScan();
    // The interrupt is still pending, so the next scan comes on the short
    // interval, and the long one resumes once it is not.
    expect(h.due()).toEqual([6_300]);
    pending = false;
    await h.advanceTo(6_300);
    expect(h.due()).toEqual([11_300]);
  });

  it("stops scheduling once stopped, and ignores requests", async () => {
    const h = setup();
    h.scheduler.start(5_000);
    h.scheduler.stop();
    expect(h.due()).toEqual([]);
    h.scheduler.requestSoon(1_300);
    expect(h.due()).toEqual([]);
  });

  it("keeps scanning after a scan throws", async () => {
    let calls = 0;
    const timers: { fn: () => void; ms: number }[] = [];
    const scheduler = new ScanScheduler({
      scan: async () => {
        calls++;
        throw new Error("boom");
      },
      nextDelayMs: () => 5_000,
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      clearTimer: () => {},
    });
    const error = console.error;
    console.error = () => {};
    try {
      scheduler.start(5_000);
      timers.shift()!.fn();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(calls).toBe(1);
      expect(timers.map((t) => t.ms)).toEqual([5_000]);
    } finally {
      console.error = error;
      scheduler.stop();
    }
  });
});

describe("MinIntervalGate", () => {
  it("holds destructive cleanup to the 5s cadence while scans run every 1.3s", () => {
    // A live pid process discovery misses once (macOS lsof) is proposed on
    // one cleanup run and confirmed on the next: with interrupt-paced scans
    // that next run must still be 5s away, not 1.3s.
    let now = 0;
    const gate = new MinIntervalGate(5_000, () => now);
    const ran: number[] = [];
    for (now = 0; now <= 11_700; now += 1_300) {
      if (gate.tryRun()) ran.push(now);
    }
    expect(ran).toEqual([0, 5_200, 10_400]);
  });

  it("runs on every scan at the normal cadence", () => {
    let now = 0;
    const gate = new MinIntervalGate(5_000, () => now);
    const ran: number[] = [];
    for (now = 0; now <= 20_000; now += 5_000) {
      if (gate.tryRun()) ran.push(now);
    }
    expect(ran).toEqual([0, 5_000, 10_000, 15_000, 20_000]);
  });
});
