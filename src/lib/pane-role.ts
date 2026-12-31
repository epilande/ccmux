/**
 * Which tmux panes are ccmux's own (a sidebar, a persistent picker).
 *
 * The pane TITLE never decides this. Any program can rewrite its title and any
 * pane can be given one, so matching on it orphaned a renamed sidebar and
 * killed an ordinary pane titled `ccmux-sidebar` (issue #305). Two things
 * decide instead, either being enough:
 *
 * 1. `@ccmux_role`, a pane option the surface sets on its own pane at boot. An
 *    option outlives both its process and a `respawn-pane`, so the value also
 *    names the two processes it is true for and is ignored once either is gone.
 * 2. `pane_start_command`, for a pane whose whole command IS the surface. tmux
 *    rewrites it on respawn and the pane closes with the process, so an exact
 *    match is proof. It covers sidebars started by a build from before the
 *    option existed, and one still in its boot delay.
 *
 * A surface typed into a shell by an older build has neither and reads as an
 * ordinary pane. That is the safe direction: ccmux never kills a pane it is
 * not sure of.
 */

import { isProcessAlive } from "../daemon/lifecycle";
import { PICKER_PANE_TITLE, SIDEBAR_PANE_TITLE } from "./config";
import { tmuxArgv } from "./tmux-exec";
import { readOwnTty } from "./tty";

export type PaneRole = "sidebar" | "picker";

/** Pane option holding `<role>:<surface pid>:<pane pid>`. Needs tmux 3.0a. */
export const PANE_ROLE_OPTION = "@ccmux_role";

/**
 * The `-F` fields {@link parsePaneRole} reads. They go LAST in a format: the
 * start command is free text and may contain the field separator.
 */
export const PANE_ROLE_FIELDS = [
  `#{${PANE_ROLE_OPTION}}`,
  "#{pane_pid}",
  "#{pane_start_command}",
] as const;

// Valid both as a JS regex and as a POSIX ERE (the resize hook runs the sidebar
// one inside tmux), and free of `'`, `,` and `}`, which would end the hook's
// quoting or its format. tmux 3.2+ wraps the command in double quotes. Anchored
// at both ends, with no character that could chain a second command.
const LAUNCH_PREFIX = `^"?(sleep [0-9.]+ && )?(exec )?(env CCMUX_PORT=[0-9]+ )?([A-Za-z0-9_.~+@/-]*/)?ccmux `;
const SIDEBAR_START_COMMAND = `${LAUNCH_PREFIX}sidebar( --(width|position) [a-z0-9]+)*"?$`;
// `--persistent` must be spelled out: a one-shot picker is not a ccmux pane.
const PICKER_START_COMMAND = `${LAUNCH_PREFIX}picker( --[a-z-]+( [A-Za-z0-9_.][A-Za-z0-9_./-]*)?)* --persistent( --[a-z-]+( [A-Za-z0-9_.][A-Za-z0-9_./-]*)?)*"?$`;

const SIDEBAR_START_RE = new RegExp(SIDEBAR_START_COMMAND);
const PICKER_START_RE = new RegExp(PICKER_START_COMMAND);
const MARKER_RE = /^(sidebar|picker):([1-9]\d*):(\d+)$/;

/**
 * The same sidebar test as a tmux format, for the resize hook, which must not
 * start a process. It cannot see whether the surface is still alive, which is
 * why a surface also clears its option on exit.
 */
export const SIDEBAR_PANE_CONDITION =
  `#{||:#{m:sidebar:*:#{pane_pid},#{${PANE_ROLE_OPTION}}},` +
  `#{m/r:${SIDEBAR_START_COMMAND},#{pane_start_command}}}`;

/**
 * How a pane whose whole command is `ccmux sidebar` was launched: the
 * `[env CCMUX_PORT=n ][dir/]ccmux` part, and its `--width`. Null for any other
 * command, a sidebar typed into a shell included, whose pane process is that
 * shell.
 */
export function parseSidebarLaunch(
  startCommand: string,
): { launcher: string; width: number | null } | null {
  const match = SIDEBAR_START_RE.exec(startCommand);
  if (!match) return null;
  const [, , , port = "", dir = ""] = match;
  const width = / --width (\d+)/.exec(startCommand);
  return {
    launcher: `${port}${dir}ccmux`,
    width: width ? Number(width[1]) : null,
  };
}

/**
 * The pid of the surface that marked this pane, or null. It is the pane's own
 * process only when the launch command `exec`ed it.
 */
export function parseSurfacePid(fields: readonly string[]): number | null {
  const [marker, panePid] = fields;
  const [, , surfacePid, markedPanePid] = MARKER_RE.exec(marker) ?? [];
  return surfacePid && markedPanePid === panePid ? Number(surfacePid) : null;
}

/** Read the values of {@link PANE_ROLE_FIELDS}, split on the separator. */
export function parsePaneRole(fields: readonly string[]): PaneRole | null {
  // More than three means some value held the separator. That can be one before
  // these (a path, a title), which would shift its own text in as the marker.
  if (fields.length !== PANE_ROLE_FIELDS.length) return null;
  const [marker, panePid, startCommand] = fields;
  const [, role, surfacePid, markedPanePid] = MARKER_RE.exec(marker) ?? [];
  if (role && markedPanePid === panePid && isProcessAlive(Number(surfacePid))) {
    return role as PaneRole;
  }

  if (SIDEBAR_START_RE.test(startCommand)) return "sidebar";
  if (PICKER_START_RE.test(startCommand)) return "picker";
  return null;
}

const PANE_TITLES: Record<PaneRole, string> = {
  sidebar: SIDEBAR_PANE_TITLE,
  picker: PICKER_PANE_TITLE,
};

/**
 * Mark this process's own pane as a ccmux surface until the process exits.
 *
 * `TMUX_PANE` alone does not say which pane that is: a terminal nested in the
 * pane (an editor's, `script`) inherits it, and so does a popup when the tmux
 * server was itself started from a pane. Only a surface whose own terminal is
 * the pane's may mark it, or the toggle would kill the program around it.
 */
export async function claimOwnPane(role: PaneRole): Promise<void> {
  const paneId = process.env.TMUX_PANE;
  if (!paneId) return;

  try {
    // Read first rather than `set-option -F`: tmux 3.0a expands that against
    // the active pane instead of the `-t` one.
    const proc = Bun.spawn(
      tmuxArgv(
        "display-message",
        "-p",
        "-t",
        paneId,
        "#{pane_pid} #{pane_tty}",
      ),
      { stdout: "pipe", stderr: "ignore" },
    );
    const [ownTty, pane] = await Promise.all([
      readOwnTty(),
      new Response(proc.stdout).text(),
    ]);
    const [panePid, paneTty] = pane.trim().split(" ");
    if (!panePid || !ownTty || ownTty !== paneTty) return;

    // Titles are for display, and for an older build toggling this pane.
    Bun.spawn(tmuxArgv("select-pane", "-t", paneId, "-T", PANE_TITLES[role]));

    const owner = `${role}:${process.pid}`;
    process.on("exit", () => {
      // Only our own marker: after a respawn the pane may carry the next one's.
      Bun.spawnSync(
        tmuxArgv(
          "if-shell",
          "-F",
          "-t",
          paneId,
          `#{m:${owner}:*,#{${PANE_ROLE_OPTION}}}`,
          `set-option -p -u -t ${paneId} ${PANE_ROLE_OPTION}`,
        ),
        { stdout: "ignore", stderr: "ignore", timeout: 500 },
      );
    });

    // stderr is ignored because tmux before 3.0a has no `-p` and would print
    // its usage over the TUI.
    await Bun.spawn(
      tmuxArgv(
        "set-option",
        "-p",
        "-t",
        paneId,
        PANE_ROLE_OPTION,
        `${owner}:${panePid}`,
      ),
      { stdout: "ignore", stderr: "ignore" },
    ).exited;
  } catch {
    // tmux went away mid-boot; an unmarked pane reads as an ordinary one.
  }
}
