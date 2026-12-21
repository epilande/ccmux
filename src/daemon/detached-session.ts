import { tmuxArgv, tmuxBatchArgs } from "../lib/tmux-exec";
import { isKillableDaemonPid, isProcessAlive } from "./lifecycle";

/**
 * Session option holding the pid of the daemon that created the session, so
 * another daemon on the same tmux server can tell a running invoke from an
 * orphan. Set in the same tmux command that creates the session, so a sweep
 * never sees one without it.
 */
const OWNER_PID_OPTION = "@ccmux_owner_pid";

/**
 * Create a detached tmux session for ccmux invocations.
 * Returns the pane id of the new session's only pane, or null on failure.
 */
export async function createDetachedTmuxSession(
  sessionName: string,
  cwd: string,
): Promise<{ paneId: string } | null> {
  try {
    const proc = Bun.spawn(
      tmuxArgv(
        ...tmuxBatchArgs([
          [
            "new-session",
            "-d",
            "-s",
            sessionName,
            "-c",
            cwd,
            "-P",
            "-F",
            "#{pane_id}",
          ],
          [
            "set-option",
            "-q",
            "-t",
            `=${sessionName}:`,
            OWNER_PID_OPTION,
            String(process.pid),
          ],
        ]),
      ),
      { stdout: "pipe", stderr: "pipe" },
    );
    const output = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0) return null;
    const paneId = output.trim();
    if (!paneId) return null;
    return { paneId };
  } catch {
    return null;
  }
}

/**
 * Sweep orphan `ccmux-invoke-*` tmux sessions left behind by a daemon
 * that exited mid-invocation (SIGKILL, crash, OOM). The detached agent
 * inside would otherwise keep running and burn the user's subscription
 * quota until they noticed it in `tmux ls`. A session whose owner is
 * still a live ccmux daemon (one on another port) is left alone; one with
 * no owner recorded is an orphan. Returns the number of sessions killed;
 * errors are swallowed (best-effort cleanup).
 */
export async function sweepOrphanInvokeSessions(): Promise<number> {
  try {
    const list = Bun.spawn(
      tmuxArgv("list-sessions", "-F", `#{${OWNER_PID_OPTION}} #{session_name}`),
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(list.stdout).text();
    await list.exited;
    const orphans: string[] = [];
    for (const line of out.split("\n")) {
      const separator = line.indexOf(" ");
      const name = line.slice(separator + 1).trim();
      if (!name.startsWith("ccmux-invoke-")) continue;
      const owner = parseInt(line.slice(0, separator), 10);
      if (isProcessAlive(owner) && (await isKillableDaemonPid(owner))) continue;
      orphans.push(name);
    }
    await Promise.all(orphans.map((name) => killTmuxSession(name)));
    return orphans.length;
  } catch {
    return 0;
  }
}

/**
 * Kill a tmux session by name. Errors are swallowed (session may already
 * be gone). No-op if the session does not exist.
 */
export async function killTmuxSession(sessionName: string): Promise<void> {
  try {
    const proc = Bun.spawn(tmuxArgv("kill-session", "-t", sessionName), {
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;
  } catch {
    /* swallow */
  }
}
