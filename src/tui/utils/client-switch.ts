import {
  resolvePinnedTmuxClientTty,
  type ClientTtyRefusal,
} from "../../lib/tmux-client";
import { PANE_ROLE_FIELDS, parsePaneRole } from "../../lib/pane-role";
import { tmuxArgv } from "../../lib/tmux-exec";
import { PANE_FIELD_SEP } from "../../lib/tmux-format";

/**
 * True, or why nobody moved. The refusals come straight from the resolver so
 * the toast can name the actual problem: a broken `--client-tty` capture, a
 * popup on a session two terminals share, a popup whose client could not be
 * worked out, and a plain "no client here" are four different things to tell a
 * user.
 */
export type SwitchToPaneResult = true | "switch-failed" | ClientTtyRefusal;

export async function switchToPane(
  target: string,
): Promise<SwitchToPaneResult> {
  const resolved = await resolvePinnedTmuxClientTty();
  if (resolved.tty === null) return resolved.refusal;

  try {
    const proc = Bun.spawn(
      tmuxArgv("switch-client", "-c", resolved.tty, "-t", target),
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const exitCode = await proc.exited;
    return exitCode === 0 ? true : "switch-failed";
  } catch {
    return "switch-failed";
  }
}

const SESSION_PANE_FIELDS = [
  "#{window_active}",
  "#{window_last_flag}",
  "#{pane_active}",
  "#{pane_last}",
  "#{window_id}.#{pane_id}",
  ...PANE_ROLE_FIELDS,
];

/**
 * The `@window.%pane` to select when going to a tmux session, from
 * `list-panes -s` output in {@link SESSION_PANE_FIELDS}.
 *
 * Null leaves the session where it is: its active pane is a working one, or
 * ccmux's own panes are all it has. Otherwise the pane used before ccmux's in
 * the same window comes first, then any other one there, and only then another
 * window (the last one used, if it has a working pane), on its own active pane.
 */
export function workingPaneTarget(output: string): string | null {
  let best: string | null = null;
  let bestRank = 0;
  for (const line of output.split("\n")) {
    const [window, lastWindow, active, last, target, ...role] =
      line.split(PANE_FIELD_SEP);
    if (!target || parsePaneRole(role)) continue;
    if (window === "1" && active === "1") return null;
    const rank =
      (window === "1" ? 8 : lastWindow === "1" ? 4 : 0) +
      (active === "1" ? 3 : last === "1" ? 2 : 1);
    if (rank > bestRank) [best, bestRank] = [target, rank];
  }
  return best;
}

/**
 * Switch to a tmux session (`$N`) and land where the user would work: on its
 * current window and pane, unless that pane is ccmux's own (a sidebar the
 * session was last left from).
 */
export async function switchToSession(id: string): Promise<SwitchToPaneResult> {
  let pane: string | null = null;
  try {
    const proc = Bun.spawn(
      tmuxArgv(
        "list-panes",
        "-s",
        "-t",
        id,
        "-F",
        SESSION_PANE_FIELDS.join(PANE_FIELD_SEP),
      ),
      { stdout: "pipe", stderr: "ignore" },
    );
    const output = await new Response(proc.stdout).text();
    if ((await proc.exited) === 0) pane = workingPaneTarget(output);
  } catch {
    // The switch below says what is wrong.
  }
  // The session is part of the target: a pane id alone could resolve to
  // another session that shares the window.
  return switchToPane(pane ? `${id}:${pane}` : id);
}
