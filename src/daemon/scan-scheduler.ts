/**
 * Drives the daemon's periodic scan: one scan at a time, each next one
 * scheduled only once the last has finished, at the delay `nextDelayMs`
 * gives (the 5s `SCAN_INTERVAL_MS`, or `INTERRUPT_RESCAN_MS` while an
 * interrupt is pending).
 *
 * `requestSoon` pulls the next scan forward, for a caller that knows the
 * panes are about to change (the interrupt route, after typing its keys). It
 * never starts a scan beside one in flight: the in-flight scan reschedules
 * when it ends, through `nextDelayMs`, which is where a pending interrupt's
 * short interval comes from. Several requests in one window share one scan.
 */

export interface ScanSchedulerDeps {
  scan: () => Promise<void>;
  /** The delay to the next scan, read as each scan ends. */
  nextDelayMs: () => number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class ScanScheduler {
  private timer: unknown = null;
  /** When the scheduled scan fires; `Infinity` with none scheduled. */
  private dueAt = Number.POSITIVE_INFINITY;
  private inFlight = false;
  private stopped = true;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: ScanSchedulerDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      deps.clearTimer ??
      ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Schedule the first scan `delayMs` from now. */
  start(delayMs: number): void {
    this.stopped = false;
    this.schedule(delayMs);
  }

  stop(): void {
    this.stopped = true;
    this.cancel();
  }

  /**
   * Make the next scan start within `delayMs`. A no-op when one is already
   * due by then, when a scan is in flight (it reschedules as it ends), and
   * once stopped.
   */
  requestSoon(delayMs: number): void {
    if (this.stopped || this.inFlight) return;
    if (this.dueAt <= this.now() + delayMs) return;
    this.schedule(delayMs);
  }

  private schedule(delayMs: number): void {
    this.cancel();
    this.dueAt = this.now() + delayMs;
    this.timer = this.setTimer(() => void this.run(), delayMs);
  }

  private cancel(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.dueAt = Number.POSITIVE_INFINITY;
  }

  private async run(): Promise<void> {
    this.timer = null;
    this.dueAt = Number.POSITIVE_INFINITY;
    this.inFlight = true;
    try {
      await this.deps.scan();
    } catch (error) {
      // The daemon's scan records its own failures; this only keeps a throw
      // from ending the loop.
      console.error("ScanScheduler: scan threw", error);
    } finally {
      this.inFlight = false;
    }
    if (!this.stopped) this.schedule(this.deps.nextDelayMs());
  }
}

/**
 * Two-sighting hysteresis on a clock, for the daemon's destructive cleanup
 * (stale sessions, dead markers). Both confirm a removal on a second sighting,
 * a hedge sized for scans `SCAN_INTERVAL_MS` apart: a live pid that process
 * discovery misses for a moment (macOS lsof) is back by the next scan. A
 * pending interrupt's short scan interval would shrink that window to about
 * a second, so a sighting confirms only once its run is `minSpanMs` old.
 *
 * A run is unbroken sightings on every scan. The cleanups still run on every
 * scan, so a scan that sees the pid again ends the run at once; counting only
 * the scans spaced `minSpanMs` apart would miss that recovery, and two
 * one-scan misses 5s apart, with the pid seen on every scan between, would
 * read as one dead process.
 */
export class SightingRuns {
  /** Each key's first sighting in its current run. */
  private readonly runStart = new Map<string, number>();

  constructor(
    private readonly minSpanMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** The keys a sighting on this scan may confirm: those whose run began at
   *  least `minSpanMs` ago. */
  confirmable(): Set<string> {
    const cutoff = this.now() - this.minSpanMs;
    const keys = new Set<string>();
    for (const [key, startedAt] of this.runStart) {
      if (startedAt <= cutoff) keys.add(key);
    }
    return keys;
  }

  /** Record this scan's unconfirmed sightings: a key seen again keeps its
   *  run, a new one starts one, and any other ends its run (it recovered, or
   *  was confirmed and acted on). */
  record(sightings: Iterable<string>): void {
    const now = this.now();
    const next = new Map<string, number>();
    for (const key of sightings) next.set(key, this.runStart.get(key) ?? now);
    this.runStart.clear();
    for (const [key, startedAt] of next) this.runStart.set(key, startedAt);
  }
}
