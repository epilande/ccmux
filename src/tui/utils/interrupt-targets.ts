import type { EnrichedSession } from "../../types";
import { bulkRestartable } from "./invoke-actions";

/**
 * Why a row the picker's `i` was pointed at gets no interrupt. The first
 * three are read off the row before anything is sent; `just sent` is the
 * daemon's double-tap refusal, `scrolled` its refusal of a pane in
 * copy-mode, and `failed` is any other refusal.
 */
export type InterruptSkip =
  | "not working"
  | "invoke"
  | "no pane"
  | "just sent"
  | "scrolled"
  | "failed";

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

const REFUSALS: Record<string, InterruptSkip> = {
  "not-working": "not working",
  cooldown: "just sent",
  invoke: "invoke",
  "no-pane": "no pane",
  "pane-in-mode": "scrolled",
};

/** How the daemon's refusal `reason` reads in the toast. */
export function interruptSkipFromRefusal(
  reason: string | undefined,
): InterruptSkip {
  return (reason && REFUSALS[reason]) || "failed";
}

/**
 * The one toast an `i` ends in: how many rows were interrupted, and the
 * skipped rows' reason when they share one (`Interrupted 2 · 1 not
 * working`), else their count (`Interrupted 1 · 3 skipped`). A lone target
 * reads without a count: `Nothing to interrupt (not working)`.
 */
export function interruptToast(
  sent: number,
  skips: readonly InterruptSkip[],
): string {
  if (skips.length === 0) {
    return `Interrupted ${sent} session${sent === 1 ? "" : "s"}`;
  }
  if (sent === 0 && skips.length === 1) {
    return `Nothing to interrupt (${skips[0]})`;
  }
  const why =
    new Set(skips).size === 1
      ? `${skips.length} ${skips[0]}`
      : `${skips.length} skipped`;
  return sent === 0
    ? `Nothing to interrupt (${why})`
    : `Interrupted ${sent} · ${why}`;
}
