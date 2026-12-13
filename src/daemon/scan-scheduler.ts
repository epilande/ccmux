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
 * Holds an action to one run per `intervalMs`, however often the scans that
 * reach it come. The daemon's destructive cleanup (stale sessions, dead
 * markers) confirms a removal on its second consecutive sighting, a hedge
 * sized for scans `SCAN_INTERVAL_MS` apart: a live pid that process
 * discovery misses for a moment (macOS lsof) is back by the next scan. A
 * pending interrupt's short scan interval would shrink that window to about
 * a second, so the cleanup runs through this gate and keeps its own cadence.
 */
export class MinIntervalGate {
  private lastRunAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly intervalMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** True, counting this as a run, once `intervalMs` has passed since the
   *  last counted run (and always the first time). */
  tryRun(): boolean {
    const now = this.now();
    if (now - this.lastRunAt < this.intervalMs) return false;
    this.lastRunAt = now;
    return true;
  }
}
