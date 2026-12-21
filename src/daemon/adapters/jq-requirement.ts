import { existsSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { CCMUX_DIR } from "../../lib/config";
import type { HookAdapter } from "../hook-adapter";

/**
 * The bash hook scripts (Claude, Codex, Cursor, Copilot, Antigravity) parse
 * their payload and write markers with jq. Removing it is not a small change:
 * they need safe JSON escaping of arbitrary prompt text, an in-place merge of
 * an existing marker, and jq's fractional `now` (marker stamps must order
 * after a log entry written in the same second). Nothing else is guaranteed
 * on a hook's PATH, so instead every surface checks for jq and says so.
 *
 * Without jq a hook writes no marker. For Claude that hides the session
 * outright: installed hooks switch the daemon to `claude-with-hooks`, which
 * drops Claude panes from pane tracking.
 */

export const JQ_INSTALL_HINT =
  "Install jq (macOS: brew install jq; Debian/Ubuntu: sudo apt install jq; Fedora: sudo dnf install jq; Arch: sudo pacman -S jq)";

/**
 * Breadcrumb a hook writes into the ccmux dir when it runs without jq. The
 * hook's PATH is the agent's, not the shell's that ran `ccmux setup`, so this
 * is the only signal from where the failure actually happens. Lives beside
 * `session-pids/`, never inside it, so the marker watcher never sees it.
 */
export const JQ_MISSING_FILE = "hook-jq-missing";

/**
 * Bash guard for the top of a hook script, after `MARKERS_DIR` is set. When
 * jq is missing it writes the breadcrumb (one line: ISO time and agent) to
 * the parent of `MARKERS_DIR`, which is the ccmux dir both for scripts that
 * resolve `$CCMUX_HOME` at runtime and for ones with the dir baked in, then
 * runs `onMissing`. `onMissing` must end the script and must respect the
 * agent's hook contract (Codex and Cursor read exit 2 plus stderr as Deny).
 */
export function renderJqGuard(agent: string, onMissing: string): string {
  return `if ! command -v jq >/dev/null 2>&1; then
  # No jq means no marker. Leave a breadcrumb for \`ccmux setup --status\`
  # and the daemon rather than no-opping silently. stderr is silenced before
  # the file opens, so an unwritable ccmux dir still prints nothing.
  mkdir -p "\${MARKERS_DIR%/*}" 2>/dev/null
  printf '%s %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${agent}" 2>/dev/null > "\${MARKERS_DIR%/*}/${JQ_MISSING_FILE}"
  ${onMissing}
fi`;
}

export function isJqOnPath(
  which: (cmd: string) => string | null = Bun.which,
): boolean {
  return which("jq") !== null;
}

export interface JqMissingReport {
  at: string;
  agent: string;
}

export function readJqMissingReport(
  ccmuxDir: string = CCMUX_DIR,
): JqMissingReport | null {
  const path = join(ccmuxDir, JQ_MISSING_FILE);
  if (!existsSync(path)) return null;
  try {
    const [at = "", agent = ""] = readFileSync(path, "utf-8")
      .trim()
      .split(/\s+/);
    return { at: at || "an unknown time", agent: agent || "ccmux" };
  } catch {
    return null;
  }
}

/** Best-effort: a breadcrumb that cannot be removed is only a stale notice. */
export function clearJqMissingReport(ccmuxDir: string = CCMUX_DIR): void {
  try {
    rmSync(join(ccmuxDir, JQ_MISSING_FILE), { force: true });
  } catch {
    // Leave it; `setup --status` will keep reporting it.
  }
}

/**
 * Agent types `ccmux setup` must refuse to install: they need jq, jq is not
 * on PATH, and they were not already skipped for a missing executable.
 */
export function findJqBlockedAgents(
  adapters: HookAdapter[],
  skip: Set<string>,
  which: (cmd: string) => string | null = Bun.which,
): Set<string> {
  if (isJqOnPath(which)) return new Set();
  return new Set(
    adapters
      .filter((a) => a.requiresJq && !skip.has(a.agentType))
      .map((a) => a.agentType),
  );
}

export function jqBlockedInstallMessage(agentType: string): string {
  // Only Claude's installed hooks turn off pane tracking.
  const hidden =
    agentType === "claude" ? " and Claude sessions disappear from ccmux" : "";
  return `jq not found on PATH. ccmux's ${agentType} hooks need jq to write session markers; installed without it they write nothing${hidden}. ${JQ_INSTALL_HINT}, then rerun \`ccmux setup\`.`;
}

/**
 * Advisory lines for installed jq-dependent hooks: jq missing from this
 * process's PATH, and any breadcrumb a hook left. Shared by
 * `ccmux setup --status` and the daemon's startup warnings.
 */
export function describeJqProblems(
  adapters: HookAdapter[],
  options: {
    which?: (cmd: string) => string | null;
    ccmuxDir?: string;
  } = {},
): string[] {
  const installed = adapters
    .filter((a) => a.requiresJq && a.isInstalled())
    .map((a) => a.agentType);
  if (installed.length === 0) return [];

  const lines: string[] = [];
  const jqHere = isJqOnPath(options.which);
  if (!jqHere) {
    // The hooks run with the agent's PATH, which can differ from this one.
    const hidden = installed.includes("claude")
      ? ", and Claude sessions disappear from ccmux"
      : "";
    lines.push(
      `jq not found on PATH: if your agents' PATH lacks it too, the ${installed.join(", ")} hooks write no session markers${hidden}. ${JQ_INSTALL_HINT}.`,
    );
  }
  const report = readJqMissingReport(options.ccmuxDir);
  if (report) {
    lines.push(
      `The ${report.agent} hooks ran without jq on their PATH (last at ${report.at}) and wrote no session marker. ${jqHere ? "jq is on this PATH, so make sure your agents' PATH has it too, then" : "Once jq is installed,"} rerun \`ccmux setup\` to clear this notice.`,
    );
  }
  return lines;
}
