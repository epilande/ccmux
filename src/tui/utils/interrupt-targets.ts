import type { EnrichedSession } from "../../types";
import { bulkRestartable } from "./invoke-actions";

/**
 * Why a row the picker's `i` was pointed at gets no interrupt. The first
 * three are read off the row before anything is sent; `just sent` is the
 * double-tap guard (here and in the daemon), and `failed` is any other
 * refusal the daemon answers with.
 */
export type InterruptSkip =
  | "not working"
  | "just sent"
  | "invoke"
  | "no pane"
  | "failed";

/** The order skips are listed in a toast: the common ones first. */
const SKIP_ORDER: readonly InterruptSkip[] = [
  "not working",
  "just sent",
  "invoke",
  "no pane",
  "failed",
];

/**
 * Whether `i` leaves this row out, and why, or `null` when it is one to
 * interrupt. The rows `bulkRestartable` keeps are the rows with a pane of
 * their own to type into: an invoke-driven row is unwound with `x`, never
 * interrupted, and a background or subprocess row has no pane. Of those,
 * only a `working` row is interrupted. The daemon re-checks all of it; this
 * copy is what lets the toast say why before anything is sent.
 */
export function interruptSkipReason(
  session: Pick<
    EnrichedSession,
    "originInvocationId" | "tmuxPane" | "trackingMode" | "status"
  >,
): InterruptSkip | null {
  if (!bulkRestartable(session)) {
    return session.originInvocationId ? "invoke" : "no pane";
  }
  return session.status === "working" ? null : "not working";
}

/** How the daemon's refusal `reason` reads in the toast. */
export function interruptSkipFromRefusal(
  reason: string | undefined,
): InterruptSkip {
  switch (reason) {
    case "not-working":
      return "not working";
    case "cooldown":
      return "just sent";
    case "invoke":
      return "invoke";
    case "no-pane":
      return "no pane";
    default:
      return "failed";
  }
}

export type InterruptSkips = Partial<Record<InterruptSkip, number>>;

/**
 * The toast for one `i`: how many rows were interrupted and why the rest
 * were not. `full` names every reason; `short` is what a narrow card gets
 * instead of a wrapped line, keeping the counts.
 *
 * One target reads without counts (`Nothing to interrupt (not working)`),
 * since "1 not working" says nothing more about the only row there is.
 */
export function interruptSummary(
  sent: number,
  skips: InterruptSkips,
): { full: string; short: string } {
  const present = SKIP_ORDER.filter((skip) => (skips[skip] ?? 0) > 0);
  const skipped = present.reduce((sum, skip) => sum + (skips[skip] ?? 0), 0);
  if (skipped === 0) {
    const text = `Interrupted ${sent} session${sent === 1 ? "" : "s"}`;
    return { full: text, short: text };
  }
  const counted = present.map((skip) => `${skips[skip]} ${skip}`).join(", ");
  if (sent === 0) {
    const reasons = skipped === 1 ? present.join(", ") : counted;
    return {
      full: `Nothing to interrupt (${reasons})`,
      short: `Nothing to interrupt (${skipped} skipped)`,
    };
  }
  return {
    full: `Interrupted ${sent} · ${counted}`,
    short: `Interrupted ${sent} · skipped ${skipped}`,
  };
}

/** The fit a toast is drawn with: the full text when the card holds it on
 *  one line, else the short one. */
export function fitInterruptSummary(summary: {
  full: string;
  short: string;
}): (width: number) => string {
  return (width) => (summary.full.length <= width ? summary.full : summary.short);
}
