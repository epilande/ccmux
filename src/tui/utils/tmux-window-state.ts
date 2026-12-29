import { PANE_FIELD_SEP } from "../../lib/tmux-format";
import { tmuxArgv } from "../../lib/tmux-exec";
import { readOwnTty } from "../../lib/tty";

/**
 * Live tmux state of the window hosting this process's own pane.
 *
 * A `null` field means "could not be determined" (no `TMUX_PANE`, tmux errored,
 * output unparseable). There is no single right fail-safe direction for that —
 * the width persister refuses to persist on unknown, the visibility gate stays
 * visible on unknown — so each consumer decides for itself.
 */
export interface WindowState {
  windowWidth: number | null;
  windowActive: boolean | null;
  sessionAttached: boolean | null;
}

export const UNKNOWN_WINDOW_STATE: WindowState = {
  windowWidth: null,
  windowActive: null,
  sessionAttached: null,
};

/**
 * Parse the three fields out of a `display-message` line. Split from the spawn
 * so the field decoding (notably `session_attached` being a client *count*,
 * not a flag) is unit-testable without tmux.
 */
export function parseWindowState(output: string): WindowState {
  const parts = output.trim().split(PANE_FIELD_SEP);
  if (parts.length < 3) return UNKNOWN_WINDOW_STATE;
  const width = Number.parseInt(parts[0], 10);
  const active = Number.parseInt(parts[1], 10);
  // session_attached is a count of attached clients (>0 means attached).
  const attached = Number.parseInt(parts[2], 10);
  return {
    windowWidth: Number.isInteger(width) ? width : null,
    windowActive: Number.isInteger(active) ? active === 1 : null,
    sessionAttached: Number.isInteger(attached) ? attached > 0 : null,
  };
}

/**
 * One `tmux display-message` for everything a sidebar needs to know about its
 * own window. The width persister (drag vs. window-resize gating) and the
 * visibility gate (background-work suppression) share this one implementation,
 * so each query is a single spawn returning all three fields. They do not
 * share results: each caller pays for its own spawn when it asks.
 */
export async function fetchWindowState(): Promise<WindowState> {
  const pane = process.env.TMUX_PANE;
  if (!pane) return UNKNOWN_WINDOW_STATE;
  try {
    const format = [
      "#{window_width}",
      "#{window_active}",
      "#{session_attached}",
    ].join(PANE_FIELD_SEP);
    const proc = Bun.spawn(
      tmuxArgv("display-message", "-p", "-t", pane, format),
      { stdout: "pipe", stderr: "ignore" },
    );
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return parseWindowState(out);
  } catch {
    return UNKNOWN_WINDOW_STATE;
  }
}

/**
 * Decode `pane_tty` and `window_active_clients` for a process on `ownTty`.
 * Unknown unless the pane is really ours, and on a tmux without the second
 * format, which expands to nothing.
 */
export function parseOwnWindowViewed(
  output: string,
  ownTty: string,
): WindowState {
  const [paneTty, clients] = output.trim().split(PANE_FIELD_SEP);
  if (paneTty !== ownTty || !clients) return UNKNOWN_WINDOW_STATE;
  return { ...UNKNOWN_WINDOW_STATE, windowActive: Number(clients) > 0 };
}

let ownTty: Promise<string | null> | undefined;

/**
 * Whether any client is viewing this process's window, for the picker.
 *
 * Differs from {@link fetchWindowState} in two ways the picker needs:
 *
 * - `TMUX_PANE` is not trusted. A popup has no pane, and can inherit one that
 *   is somewhere else entirely, so it counts only when our terminal is its.
 * - `window_active` answers for one session. A window shared by grouped
 *   sessions can be on screen in another, so its clients are counted instead.
 */
export async function fetchOwnWindowViewed(): Promise<WindowState> {
  const pane = process.env.TMUX_PANE;
  if (!pane) return UNKNOWN_WINDOW_STATE;
  const tty = await (ownTty ??= readOwnTty());
  if (!tty) return UNKNOWN_WINDOW_STATE;
  try {
    const format = ["#{pane_tty}", "#{window_active_clients}"].join(
      PANE_FIELD_SEP,
    );
    const proc = Bun.spawn(
      tmuxArgv("display-message", "-p", "-t", pane, format),
      { stdout: "pipe", stderr: "ignore" },
    );
    return parseOwnWindowViewed(await new Response(proc.stdout).text(), tty);
  } catch {
    return UNKNOWN_WINDOW_STATE;
  }
}
