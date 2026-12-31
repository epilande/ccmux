import { Command } from "commander";
import { resolve } from "path";
import {
  startDaemon,
  stopDaemon,
  stopDaemonByPort,
  stopForRestart,
  isDaemonRunning,
  isDaemonRunningAsync,
  getDaemonPid,
  findDaemonPidByPort,
  waitForDaemon,
  spawnDaemonBackground,
} from "../daemon";
import {
  DAEMON_PORT,
  DAEMON_HOST,
  LOG_FILE,
  getDaemonUrl,
} from "../lib/config";
import {
  printDaemonHealth,
  probeDaemon,
  refreshSidebarsAfterUpgrade,
} from "./shared";
import { daemonBody } from "../lib/daemon-json";
import {
  BUILD_IDENTITY,
  IS_TRANSIENT_SOURCE_RUN,
  classifyDaemonBuild,
  parseBuildIdentity,
  type BuildIdentity,
} from "../lib/build-identity";
import { socketRecoveryHint } from "../lib/tmux-socket";
import type { TmuxSocketError } from "../types";

/**
 * Apply `--socket`/`--label` by exporting `CCMUX_TMUX_SOCKET`, which is what
 * both a foreground daemon and a `-b` one read (the backgrounded child
 * inherits this environment; a flag on this process would not reach it).
 * `--socket` is resolved to an absolute path because the env encoding reads a
 * leading "/" as "this is a path, not a label". It resolves against
 * `CCMUX_CALLER_PWD` (the real invocation directory `bin/ccmux` preserves
 * before cd'ing into the package root), so a relative path means what the user
 * typed rather than something inside the ccmux install.
 */
function applySocketFlags(options: { socket?: string; label?: string }): void {
  if (options.socket && options.label) {
    console.error("Use either --socket or --label, not both");
    process.exit(1);
  }
  if (options.label) {
    if (options.label.startsWith("/")) {
      console.error("--label takes a socket name; use --socket for a path");
      process.exit(1);
    }
    process.env.CCMUX_TMUX_SOCKET = options.label;
    return;
  }
  if (options.socket) {
    process.env.CCMUX_TMUX_SOCKET = resolve(
      process.env.CCMUX_CALLER_PWD ?? process.cwd(),
      options.socket,
    );
  }
}

/**
 * The tmux server the RUNNING daemon tracks, read from it rather than
 * re-resolved here: `ccmux daemon status` is a client process and may not share
 * the daemon's environment or config at all.
 */
async function printTmuxServer(): Promise<void> {
  try {
    const response = await fetch(`${getDaemonUrl()}/server-info`);
    if (!response.ok) return;
    const info = await daemonBody<{
      socketPath: string | null;
      socketError?: TmuxSocketError | null;
      build?: unknown;
      orphanedBuild?: unknown;
    }>(response, "server info");
    if (info.socketPath) {
      console.log(`tmux socket: ${info.socketPath}`);
    } else {
      const error = info.socketError ?? null;
      console.log(
        `tmux socket: unreachable${error?.attemptedSocket ? ` at ${error.attemptedSocket}` : ""}` +
          (error ? ` (${error.message})` : ""),
      );
      const hint = error ? socketRecoveryHint(error) : null;
      if (hint) console.log(`  ${hint.reason}\n    ${hint.command}`);
    }
    for (const line of buildStatusLines(
      info.build,
      info.orphanedBuild,
      BUILD_IDENTITY,
      IS_TRANSIENT_SOURCE_RUN,
    )) {
      console.log(line);
    }
  } catch {
    // The health line below already covers an unreachable daemon.
  }
}

/**
 * The daemon's build next to this CLI's, and the verdict the auto-start path
 * would reach (`classifyDaemonBuild`). A daemon predating the field prints
 * as `none`, which is outdated by definition. One whose binary was removed
 * publishes no build either, but names the one it withheld
 * (`orphanedBuild`), which is printed instead.
 */
export function buildStatusLines(
  daemonBuild: unknown,
  orphanedBuild: unknown,
  cli: BuildIdentity,
  transientSourceRun: boolean,
): string[] {
  const daemon = parseBuildIdentity(daemonBuild);
  const orphan = daemon ? null : parseBuildIdentity(orphanedBuild);
  const describe = (b: BuildIdentity) =>
    `${b.version} ${b.artifact}${b.stamp ? ` (${b.stamp})` : ""}`;
  const lines = [
    `Daemon build: ${
      daemon
        ? describe(daemon)
        : orphan
          ? `${describe(orphan)}, binary removed`
          : "none (predates build identity)"
    }`,
    `CLI build: ${describe(cli)}`,
  ];
  const verdict = classifyDaemonBuild(daemonBuild, cli);
  if (verdict === "current") {
    lines.push("Build: current");
  } else if (verdict === "foreign") {
    const reason =
      daemon && daemon.version !== cli.version
        ? `daemon ${daemon.version} is newer than this CLI ${cli.version}`
        : `same version ${cli.version}, different install`;
    lines.push(
      `Build: foreign (${reason}); left alone, run ccmux daemon restart to switch`,
    );
  } else {
    const version = daemon?.version ?? orphan?.version ?? "unknown";
    const head = `Build: OUTDATED (daemon ${version}, cli ${cli.version}); `;
    lines.push(
      transientSourceRun
        ? head +
            "deferred, this CLI runs from source beside a built bundle; " +
            "the next launch from the bundle replaces it, or run ccmux daemon restart"
        : head +
            "replaced automatically when idle, or run ccmux daemon restart",
    );
  }
  return lines;
}

export function createDaemonCommand(): Command {
  const daemon = new Command("daemon").description("Manage the daemon process");

  daemon
    .command("start")
    .description("Start the daemon")
    .option("-b, --background", "Run in background")
    .option("--foreground", "Keep stdio on the TTY (skip log-file redirect)")
    .option("--socket <path>", "tmux socket path to track (tmux -S)")
    .option("--label <name>", "tmux socket label to track (tmux -L)")
    .action(async (options) => {
      applySocketFlags(options);

      if (isDaemonRunning()) {
        const pid = getDaemonPid();
        console.log(`Daemon is already running (PID: ${pid})`);
        process.exit(1);
      }

      // Detect orphaned daemon holding the port
      if (await isDaemonRunningAsync()) {
        console.log(
          "Detected orphaned daemon via health check, stopping it...",
        );
        await stopDaemonByPort();
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      if (options.background) {
        spawnDaemonBackground();

        if (await waitForDaemon()) {
          const pid = getDaemonPid();
          console.log(`Daemon started in background (PID: ${pid})`);
        } else {
          console.error("Failed to start daemon");
          process.exit(1);
        }
      } else {
        if (options.foreground) process.env.CCMUX_DAEMON_FOREGROUND = "1";
        console.log(`Starting daemon on ${DAEMON_HOST}:${DAEMON_PORT}...`);
        if (!options.foreground) console.log(`Logs → ${LOG_FILE}`);
        await startDaemon();
      }
    });

  daemon
    .command("stop")
    .description("Stop the daemon")
    .action(async () => {
      // Signals the pid file's process only once it is confirmed to be the
      // daemon on THIS port; one it cannot confirm is left for a manual kill.
      const result = await stopDaemon();
      if (result.kind === "stopped") {
        console.log("Daemon stopped");
        return;
      }
      if (result.kind === "unconfirmed") {
        console.error(
          `The pid file names process ${result.pid}, which could not be confirmed ` +
            `as the ccmux daemon on port ${DAEMON_PORT}, so it was not signalled. ` +
            "It may be starting, stuck, or serving another port (without `lsof` " +
            "or `ss` on PATH, a slow or older daemon cannot be confirmed either). " +
            `If it is the one to stop, run: kill ${result.pid}`,
        );
        process.exit(1);
      }

      // No pid file daemon: check health endpoint for orphaned daemon
      if (await isDaemonRunningAsync()) {
        console.log(
          "Detected orphaned daemon via health check, stopping it...",
        );
        const stopped = await stopDaemonByPort();
        if (stopped) {
          console.log("Daemon stopped");
        } else {
          console.error("Failed to stop orphaned daemon");
          process.exit(1);
        }
        return;
      }

      console.log("Daemon is not running");
      process.exit(1);
    });

  daemon
    .command("restart")
    .description("Restart the daemon")
    .action(async () => {
      const isRunningPid = isDaemonRunning();
      const isRunningHealth = await isDaemonRunningAsync();
      // Read before the stop: this is what an outdated but busy daemon's
      // warning says to run, so it can be the command that ends an upgrade.
      const { olderVersion } = await probeDaemon();

      if (isRunningPid || isRunningHealth) {
        console.log("Stopping daemon...");
        if (!isRunningPid && isRunningHealth) {
          console.log("(Detected orphaned daemon via health check)");
        }
        // A daemon still serving after the stop would make the spawn below
        // a second daemon that dies on bind. Refuse, and leave its pid file
        // for `daemon stop`, which goes by it.
        if ((await stopForRestart()) === "still-running") {
          console.error(
            `Could not stop the daemon: the process listening on port ${DAEMON_PORT} ` +
              "could not be found (needs `lsof` or `ss` on PATH), or it is not " +
              "a ccmux daemon. Run `ccmux daemon stop`, then `ccmux daemon start`.",
          );
          process.exit(1);
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      spawnDaemonBackground();

      if (await waitForDaemon()) {
        const pid = getDaemonPid();
        console.log(`Daemon restarted in background (PID: ${pid})`);
        if (olderVersion) await refreshSidebarsAfterUpgrade();
      } else {
        console.error("Failed to restart daemon");
        process.exit(1);
      }
    });

  daemon
    .command("status")
    .description("Show daemon status")
    .action(async () => {
      // Use the async check so a live daemon with a missing or corrupt PID
      // file (detected via the `/health` endpoint) is still reported as
      // running, matching `daemon start` / `daemon stop` detection.
      if (!(await isDaemonRunningAsync())) {
        console.log("Daemon: stopped");
        return;
      }

      // Prefer the PID file; fall back to the port listener when the PID
      // file is missing (orphaned daemon).
      const pid = getDaemonPid() ?? (await findDaemonPidByPort());
      console.log(`Daemon: running (PID: ${pid ?? "unknown"})`);
      await printTmuxServer();
      await printDaemonHealth();
    });

  return daemon;
}
