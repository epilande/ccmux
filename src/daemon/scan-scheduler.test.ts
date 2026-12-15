import { describe, expect, it } from "bun:test";
import { ScanScheduler, SightingRuns } from "./scan-scheduler";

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

describe("SightingRuns", () => {
  function runs() {
    let now = 0;
    const ledger = new SightingRuns(5_000, () => now);
    return { ledger, at: (ms: number) => (now = ms) };
  }

  it("confirms a sighting only once its unbroken run spans the interval", () => {
    // Scans every 1.3s while an interrupt is pending: the second sighting
    // comes 1.3s after the first, and must not confirm a removal yet.
    const { ledger, at } = runs();
    const confirmedAt: number[] = [];
    for (let t = 0; t <= 6_500; t += 1_300) {
      at(t);
      if (ledger.confirmable().has("remove:s1")) confirmedAt.push(t);
      ledger.record(["remove:s1"]);
    }
    expect(confirmedAt).toEqual([5_200, 6_500]);
  });

  it("confirms on the second sighting at the regular cadence", () => {
    const { ledger, at } = runs();
    ledger.record(["remove:s1"]);
    at(5_000);
    expect(ledger.confirmable()).toEqual(new Set(["remove:s1"]));
  });

  // The review's probe: two one-scan misses 5.2s apart, the pid seen on
  // every scan between, removed a live session's marker while the cleanup
  // ran only every 5s and so never saw it come back.
  it("ends a run on any scan that does not see it, so two isolated misses never add up", () => {
    const { ledger, at } = runs();
    const seenOn = new Set([1_300, 2_600, 3_900]);
    const confirmedAt: number[] = [];
    for (let t = 0; t <= 5_200; t += 1_300) {
      at(t);
      if (ledger.confirmable().has("reap:s1")) confirmedAt.push(t);
      ledger.record(seenOn.has(t) ? [] : ["reap:s1"]);
    }
    expect(confirmedAt).toEqual([]);
  });

  it("keeps each key's run separately", () => {
    const { ledger, at } = runs();
    ledger.record(["a"]);
    at(3_000);
    ledger.record(["a", "b"]);
    at(5_000);
    expect(ledger.confirmable()).toEqual(new Set(["a"]));
  });
});
