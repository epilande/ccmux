/**
 * Restart every open sidebar in place (`ccmux sidebar --restart`, and
 * automatically when a command replaces a daemon of an older version).
 *
 * A sidebar is a long-lived process, so after an upgrade it keeps drawing the
 * old build until its pane runs something new. `respawn-pane -k` does that
 * without touching the layout: the pane keeps its id, size, zoom and focus, and
 * a window without a sidebar never gains one. The toggle cannot do this: it
 * fills every gap or closes everything.
 */

import { appendFileSync, existsSync } from "fs";
import { homedir } from "os";
import { getProcessCommand, isProcessAlive } from "../daemon/lifecycle";
import { LOG_FILE } from "../lib/config";
import {
  PANE_ROLE_FIELDS,
  parsePaneRole,
  parseSidebarLaunch,
  parseSurfacePid,
} from "../lib/pane-role";
import { DEFAULT_SIDEBAR_WIDTH, getPreferences } from "../lib/preferences";
import { tmuxArgv } from "../lib/tmux-exec";
import { PANE_FIELD_SEP } from "../lib/tmux-format";
import {
  SPAWN_BASE_DELAY_S,
  sidebarSpawnCmd,
  spawnDelaySeconds,
} from "./sidebar";

/** A stuck tmux server must not hang the command that triggered a restart. */
const TMUX_TIMEOUT_MS = 5000;

/** How long a replaced sidebar gets to exit by itself. */
const EXIT_GRACE_MS = 500;

const PANE_FIELDS = [
  "#{pane_id}",
  "#{pane_dead}",
  "#{pane_width}",
  "#{window_panes}",
  // Whether this pane is the zoomed one; the others keep their real width.
  "#{&&:#{window_zoomed_flag},#{pane_active}}",
  "#{&&:#{window_active},#{!=:#{session_attached},0}}",
  ...PANE_ROLE_FIELDS,
] as const;

interface SidebarPane {
  paneId: string;
  /** The pane's process, and the sidebar when that is a child of it. */
  pids: number[];
  /** See `parseSidebarLaunch`. */
  launcher: string;
  /** Width to restart at; null means the configured one. */
  width: number | null;
  /** In the active window of an attached session. */
  visible: boolean;
}

interface SidebarListing {
  panes: SidebarPane[];
  /** Sidebars typed into a shell. A respawn would kill that shell. */
  inShell: number;
}

/**
 * Pick the sidebars to restart out of a {@link PANE_FIELDS} listing. `ownPid`
 * is this process: a new window's sidebar can be what replaced the daemon, and
 * it is already current.
 */
export function parseSidebarPanes(
  output: string,
  ownPid: number = process.pid,
): SidebarListing {
  const panes = new Map<string, SidebarPane>();
  const shells = new Set<string>();
  for (const line of output.split("\n")) {
    const [paneId, dead, paneWidth, windowPanes, zoomed, visible, ...role] =
      line.split(PANE_FIELD_SEP);
    // A dead pane (`remain-on-exit`) is a sidebar the user already quit.
    if (!paneId || dead === "1" || parsePaneRole(role) !== "sidebar") continue;
    const [, panePid, startCommand] = role;
    const pids = [...new Set([Number(panePid), parseSurfacePid(role) ?? 0])]
      // A signal to 0 or below reaches whole process groups.
      .filter((pid) => pid > 0);
    if (pids.includes(ownPid)) continue;

    const launch = parseSidebarLaunch(startCommand);
    if (!launch) {
      shells.add(paneId);
      continue;
    }
    // A window shared by a session group is listed once per session.
    const seen = panes.get(paneId);
    if (seen) {
      seen.visible ||= visible === "1";
      continue;
    }
    // Zoomed or alone, the pane fills its window, which says nothing about the
    // width the sidebar goes back to.
    const fillsWindow = zoomed === "1" || windowPanes === "1";
    panes.set(paneId, {
      paneId,
      pids,
      launcher: launch.launcher,
      width: fillsWindow ? launch.width : Number(paneWidth),
      visible: visible === "1",
    });
  }
  return { panes: [...panes.values()], inShell: shells.size };
}

export type TmuxRunner = (
  ...args: string[]
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const runTmux: TmuxRunner = async (...args) => {
  const proc = Bun.spawn(tmuxArgv(...args), {
    // `--socket` sets `$TMUX`, and by default Bun passes on the environment
    // this process started with.
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: TMUX_TIMEOUT_MS,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
};

const NO_SERVER_RE =
  /no server running|No such file or directory|Connection refused/;

/**
 * The open sidebars. No tmux, or no server running, is simply none, unless
 * `requireServer` says the caller named one.
 */
async function listSidebars({
  tmux,
  requireServer,
}: Pick<
  SidebarRestartDeps,
  "tmux" | "requireServer"
>): Promise<SidebarListing> {
  const none: SidebarListing = { panes: [], inShell: 0 };
  let listing: Awaited<ReturnType<TmuxRunner>>;
  try {
    listing = await tmux(
      "list-panes",
      "-a",
      "-F",
      PANE_FIELDS.join(PANE_FIELD_SEP),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return none;
    throw err;
  }
  if (listing.exitCode === 0) return parseSidebarPanes(listing.stdout);
  if (!requireServer && NO_SERVER_RE.test(listing.stderr)) return none;
  throw new Error(
    `Could not list tmux panes: ${listing.stderr || `exit ${listing.exitCode}`}`,
  );
}

/**
 * Whether a launcher still resolves. `respawn-pane -k` kills the old sidebar
 * first, so a command that is not there would close the pane instead of
 * restarting it. tmux runs it with this process's PATH.
 */
function launcherExists(launcher: string): boolean {
  const command = (launcher.split(" ").at(-1) ?? "").replace(
    /^~(?=\/)/,
    homedir(),
  );
  if (command.startsWith("/")) return existsSync(command);
  if (command.includes("/")) return true;
  return Bun.which(command) !== null;
}

/**
 * Make sure the replaced sidebars are gone. Losing its pane sends one a SIGHUP,
 * on which OpenTUI tears down the renderer without exiting, so some live on
 * unseen, still connected to the daemon and using CPU. SIGKILL because their
 * SIGTERM handler does the same; the state file is written by rename, so there
 * is nothing to cut short.
 */
async function reapSidebars(pids: readonly number[]): Promise<void> {
  const deadline = Date.now() + EXIT_GRACE_MS;
  // Narrowed as they go: a pid seen dead may be someone else's a moment later.
  let alive = pids.filter(isProcessAlive);
  while (alive.length > 0 && Date.now() < deadline) {
    await Bun.sleep(25);
    alive = alive.filter(isProcessAlive);
  }
  for (const pid of alive) {
    if (!(await getProcessCommand(pid))?.includes("sidebar")) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Exited in between.
    }
  }
}

interface SidebarRestartResult {
  restarted: number;
  inShell: number;
  failures: string[];
}

interface SidebarRestartDeps {
  tmux: TmuxRunner;
  launcherExists: (launcher: string) => boolean;
  configuredWidth: () => Promise<number>;
  reap: (pids: readonly number[]) => Promise<void>;
  log: (line: string) => void;
  /** Runs before the restart, only when there is something to restart. */
  prepare?: () => Promise<void>;
  /** Fail when the tmux server cannot be reached, instead of finding none. */
  requireServer?: boolean;
}

const defaultDeps: SidebarRestartDeps = {
  tmux: runTmux,
  launcherExists,
  configuredWidth: async () =>
    (await getPreferences()).sidebar?.width ?? DEFAULT_SIDEBAR_WIDTH,
  reap: reapSidebars,
  log: (line) => {
    try {
      appendFileSync(LOG_FILE, `[sidebar-restart] ${line}\n`);
    } catch {
      // Nowhere left to report it, and the caller must not fail over it.
    }
  },
};

/** Restart the open sidebars. Never throws; failures are logged and returned. */
export async function restartSidebars(
  overrides: Partial<SidebarRestartDeps> = {},
): Promise<SidebarRestartResult> {
  const deps = { ...defaultDeps, ...overrides };
  const result: SidebarRestartResult = {
    restarted: 0,
    inShell: 0,
    failures: [],
  };
  try {
    let listing = await listSidebars(deps);
    if (deps.prepare && listing.panes.length > 0) {
      await deps.prepare();
      // It can take seconds, long enough for panes to close or change.
      listing = await listSidebars(deps);
    }
    const { panes, inShell } = listing;
    result.inShell = inShell;
    const configuredWidth = panes.some((pane) => pane.width === null)
      ? await deps.configuredWidth()
      : DEFAULT_SIDEBAR_WIDTH;

    // Booting them all at once would starve the ones on screen, see
    // `spawnDelaySeconds`.
    let background = 0;
    const commands = panes.map((pane) => ({
      ...pane,
      command: sidebarSpawnCmd(
        pane.visible ? SPAWN_BASE_DELAY_S : spawnDelaySeconds(background++),
        pane.width ?? configuredWidth,
        pane.launcher,
      ),
    }));

    const replaced: number[] = [];
    await Promise.all(
      commands.map(async ({ paneId, pids, launcher, command }) => {
        if (!deps.launcherExists(launcher)) {
          result.failures.push(
            `Could not restart sidebar ${paneId}: ${launcher} not found`,
          );
          return;
        }
        // Caught here, so one that throws cannot skip the reaping below.
        const { exitCode, stderr } = await deps
          .tmux("respawn-pane", "-k", "-t", paneId, command)
          .catch((err) => ({ exitCode: 1, stderr: String(err) }));
        if (exitCode === 0) {
          result.restarted++;
          replaced.push(...pids);
        }
        // Closed since the listing: nothing left to restart.
        else if (!/can't find pane/.test(stderr)) {
          result.failures.push(
            `Could not restart sidebar ${paneId}: ${stderr || `exit ${exitCode}`}`,
          );
        }
      }),
    );
    if (replaced.length > 0) await deps.reap(replaced);
  } catch (err) {
    result.failures.push(err instanceof Error ? err.message : String(err));
  }
  for (const failure of result.failures) deps.log(failure);
  return result;
}
