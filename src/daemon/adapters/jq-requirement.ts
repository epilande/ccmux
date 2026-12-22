import type { HookAdapter } from "../hook-adapter";

/**
 * The bash hook scripts (Claude, Codex, Cursor, Copilot, Antigravity) parse
 * their payload and write markers with jq. Without it a hook writes no
 * marker. For Claude that hides the session outright: installed hooks switch
 * the daemon to `claude-with-hooks`, which drops Claude panes from pane
 * tracking. So `ccmux setup` refuses to install these hooks without jq, and
 * `--status` plus the daemon's startup warnings report it.
 */

const JQ_INSTALL_HINT =
  "Install jq (macOS: brew install jq; Debian/Ubuntu: sudo apt install jq; Fedora: sudo dnf install jq; Arch: sudo pacman -S jq)";

/**
 * Agent types `ccmux setup` must refuse to install: they need jq, jq is not
 * on PATH, and they were not already skipped for a missing executable.
 */
export function findJqBlockedAgents(
  adapters: HookAdapter[],
  skip: Set<string>,
  which: (cmd: string) => string | null = Bun.which,
): Set<string> {
  if (which("jq") !== null) return new Set();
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
 * Advisory lines for installed jq-dependent hooks when jq is missing from
 * this process's PATH. Shared by `ccmux setup --status` and the daemon's
 * startup warnings.
 */
export function describeJqProblems(
  adapters: HookAdapter[],
  which: (cmd: string) => string | null = Bun.which,
): string[] {
  if (which("jq") !== null) return [];
  const installed = adapters
    .filter((a) => a.requiresJq && a.isInstalled())
    .map((a) => a.agentType);
  if (installed.length === 0) return [];
  // The hooks run with the agent's PATH, which can differ from this one.
  const hidden = installed.includes("claude")
    ? ", and Claude sessions disappear from ccmux"
    : "";
  return [
    `jq not found on PATH: if your agents' PATH lacks it too, the ${installed.join(", ")} hooks write no session markers${hidden}. ${JQ_INSTALL_HINT}.`,
  ];
}
