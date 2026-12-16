import { realpathSync } from "fs";
import { join, resolve } from "path";
import { homedir } from "os";

/**
 * Claude Code's own directory (read-only by ccmux)
 */
export const CLAUDE_DIR = join(homedir(), ".claude");
export const PROJECTS_DIR = join(CLAUDE_DIR, "projects");

/**
 * The home directory with symlinks resolved.
 *
 * Anything compared against a path git produced has to be realpath'd first:
 * `git rev-parse --path-format=absolute` resolves symlinks, so on a machine
 * where `$HOME` is a link (`/home/me` -> `/mnt/data/me`, a relocated macOS
 * home) a raw `homedir()` never compares equal to git's answer and every
 * "is this $HOME" guard silently stops firing. Falls back to the unresolved
 * value when the path cannot be resolved, since a home directory that does not
 * exist is not a reason to throw at startup.
 *
 * Takes the raw home as an argument so the resolution itself is testable.
 */
export function resolvedHomeDir(home: string = homedir()): string {
  try {
    return realpathSync(home);
  } catch {
    return home;
  }
}

/** Expand a leading `~` / `~/` to the user's home directory. */
function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Resolve the set of Claude *config* directories ccmux should treat as
 * active (the dirs that hold `settings.json`, `hooks/`, and `projects/`).
 *
 * A user running a second account via `CLAUDE_CONFIG_DIR=~/.claude-personal
 * claude` keeps its state under a *different* config dir that the default
 * single-root code never touches. This returns every config dir so one
 * ccmux instance can watch — and install hooks into — them all, the same
 * way it already fans out across multiple agents.
 *
 * Sources, in order: the default `~/.claude` (always first), the
 * `CLAUDE_CONFIG_DIR` env var (matches Claude's own resolution), then the
 * `additionalClaudeConfigDirs` preference. Paths may start with `~`. The result is
 * absolute and de-duplicated, order-preserving, so the default behavior is
 * unchanged when nothing extra is configured.
 */
export function resolveClaudeConfigDirs(configDirs?: string[]): string[] {
  const dirs = [CLAUDE_DIR];
  const extraConfigDirs = [
    ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : []),
    // `configDirs` comes from unvalidated ccmux.json; a bare string (e.g.
    // `"additionalClaudeConfigDirs": "~/.claude-personal"`) would otherwise spread into
    // single characters and have hooks written into `~`, `/`, and cwd. Only
    // accept an array of strings.
    ...(Array.isArray(configDirs)
      ? configDirs.filter((d) => typeof d === "string")
      : []),
  ];
  for (const dir of extraConfigDirs) {
    if (!dir) continue;
    dirs.push(resolve(expandHome(dir)));
  }
  return [...new Set(dirs)];
}

/**
 * Resolve the set of Claude `projects` directories ccmux should watch — the
 * `projects` subdir of every configured Claude config dir. Claude Code
 * writes session transcripts to `$CLAUDE_CONFIG_DIR/projects`; watching all
 * of them lets one ccmux instance surface sessions from multiple accounts.
 * See {@link resolveClaudeConfigDirs}.
 */
export function resolveClaudeProjectDirs(configDirs?: string[]): string[] {
  return resolveClaudeConfigDirs(configDirs).map((dir) =>
    join(dir, "projects"),
  );
}

/**
 * Claude Code's background/background-agent state, written by Claude's own
 * supervisor daemon (read-only by ccmux; never written). Derived from
 * `CLAUDE_DIR` to match how the rest of the code resolves Claude paths.
 * - `roster.json`: authoritative live membership (`proto:1`, `workers{}`).
 * - `jobs/<short>/state.json`: per-session status transitions.
 */
export const DAEMON_ROSTER = join(CLAUDE_DIR, "daemon", "roster.json");
export const JOBS_DIR = join(CLAUDE_DIR, "jobs");

/**
 * Codex CLI's own directory. Read-only except during `ccmux setup --agent codex`,
 * which writes hook scripts + toggles the codex hooks feature flag in `config.toml`
 * (recognizes both the pre-0.124 `codex_hooks` and the 0.124+ `hooks` name).
 * Honors `CODEX_HOME` to match Codex's own resolution.
 */
export const CODEX_DIR = process.env.CODEX_HOME ?? join(homedir(), ".codex");
export const CODEX_HOOKS_DIR = join(CODEX_DIR, "hooks");
export const CODEX_HOOKS_FILE = join(CODEX_DIR, "hooks.json");
export const CODEX_CONFIG_FILE = join(CODEX_DIR, "config.toml");

/**
 * OpenCode's own directory. Read-only except during
 * `ccmux setup --agent opencode`, which drops a bundled JS plugin into
 * the auto-discovered plugin dir. Honors `XDG_CONFIG_HOME` to match
 * OpenCode's own resolution.
 */
export const OPENCODE_CONFIG_DIR = join(
  process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
  "opencode",
);
export const OPENCODE_PLUGIN_DIR = join(OPENCODE_CONFIG_DIR, "plugin");
export const OPENCODE_PLUGIN_FILE = join(OPENCODE_PLUGIN_DIR, "ccmux.js");
/**
 * OpenCode 2 discovers TUI plugins only as directories under `plugins/`
 * (plural) holding a `tui.js` entry. OpenCode 1 never loads it: it only
 * globs loose `{plugin,plugins}/*.{js,ts}` files.
 */
export const OPENCODE_TUI_PLUGIN_DIR = join(
  OPENCODE_CONFIG_DIR,
  "plugins",
  "ccmux",
);
export const OPENCODE_TUI_PLUGIN_FILE = join(OPENCODE_TUI_PLUGIN_DIR, "tui.js");

/**
 * OpenCode's SQLite state database (message/part history), read-only via
 * `bun:sqlite`. Unlike `OPENCODE_CONFIG_DIR` above, this is unconditional
 * `~/.local/share/opencode/opencode.db` — the transcript research (per
 * `session-handoff-plan.md`, verified 2026-08-03) found this exact path with
 * no XDG override in play; do not "improve" this to honor `XDG_DATA_HOME`
 * without re-verifying against a real install.
 */
export const OPENCODE_DB_FILE = join(
  homedir(),
  ".local",
  "share",
  "opencode",
  "opencode.db",
);

/**
 * Cursor CLI's own directory. Read-only except during
 * `ccmux setup --agent cursor`, which writes hook scripts and merges
 * entries into `hooks.json`. Cursor does not respect XDG overrides; it
 * always reads `~/.cursor/` (source: `cursor-agent --help` references
 * `~/.cursor/worktrees/...`, and env dumps from live hook invocations
 * showed no XDG-controlled relocation).
 */
export const CURSOR_DIR = join(homedir(), ".cursor");
export const CURSOR_HOOKS_DIR = join(CURSOR_DIR, "hooks");
export const CURSOR_HOOKS_FILE = join(CURSOR_DIR, "hooks.json");

/**
 * pi's own directory. Read-only except during `ccmux setup --agent pi`,
 * which drops a bundled JS extension into the auto-discovered extensions
 * dir. Honors Pi's `PI_CODING_AGENT_DIR` override.
 */
export function getPiAgentDir(agentDir: string | undefined): string {
  return agentDir ? expandHome(agentDir) : join(homedir(), ".pi", "agent");
}

export const PI_AGENT_DIR = getPiAgentDir(process.env.PI_CODING_AGENT_DIR);
export const PI_EXTENSION_DIR = join(PI_AGENT_DIR, "extensions");
export const PI_EXTENSION_FILE = join(PI_EXTENSION_DIR, "ccmux.js");

/**
 * oh-my-pi's own directory. Read-only except during `ccmux setup --agent omp`,
 * which drops a bundled JS extension into the auto-discovered extensions dir.
 * The `PI_CONFIG_DIR` join below is deliberately BUG-COMPATIBLE with omp,
 * which joins the env value verbatim, so do NOT "fix" this to `resolve()`:
 * that would write the extension somewhere omp never reads. Pi's path is
 * resolved separately above. Further omp relocations (profile dirs, XDG state)
 * are deliberately not modeled; evidence in
 * docs/agent-adapters.md#omp-specific-caveats.
 */
export const OMP_AGENT_DIR = join(
  homedir(),
  process.env.PI_CONFIG_DIR || ".omp",
  "agent",
);
export const OMP_EXTENSION_DIR = join(OMP_AGENT_DIR, "extensions");
export const OMP_EXTENSION_FILE = join(OMP_EXTENSION_DIR, "ccmux.js");

/**
 * Gemini CLI's per-project transcript root. No hooks and no marker exist for
 * Gemini, so there is no `transcript_path` to consume — the transcript
 * reader discovers a session's chat log itself from `cwd` alone: each
 * subdirectory here is one project, named after the project's cwd BASENAME
 * with numeric dedupe on collision (`ccmux`, `ccmux2`, `epilande-1`, ...),
 * so the directory name is never trusted directly. A `.project_root`
 * sidecar file inside each holds that project's real absolute cwd (verified
 * 2026-08-03); `chats/session-<ts>-<hex>.json` holds the transcript itself.
 */
export const GEMINI_TMP_DIR = join(homedir(), ".gemini", "tmp");

/**
 * GitHub Copilot CLI's own directory. Read-only except during
 * `ccmux setup --agent copilot`, which drops a single hooks JSON file plus
 * its marker script into the auto-discovered `hooks/` dir. Copilot resolves
 * this dir as `~/.copilot` by default; a `COPILOT_HOME` env var can relocate
 * it (the marker script honors it for the transcript path, but these
 * constants — install target and log-watch root — assume the default).
 * `session-state/<uuid>/events.jsonl` holds the real-time event log.
 */
export const COPILOT_DIR = join(homedir(), ".copilot");
export const COPILOT_SESSION_STATE_DIR = join(COPILOT_DIR, "session-state");

/**
 * ccmux's own config/state directory
 */
export const CCMUX_DIR =
  process.env.CCMUX_HOME ?? join(homedir(), ".config", "ccmux");

export const LOG_FILE = join(CCMUX_DIR, "ccmux.log");
export const PREFS_FILE = join(CCMUX_DIR, "ccmux.json");
export const STATE_FILE = join(CCMUX_DIR, "state.json");
export const MARKERS_DIR = join(CCMUX_DIR, "session-pids");

const CCMUX_PANE_PREFIX = "ccmux-";
export const SIDEBAR_PANE_TITLE = "ccmux-sidebar";
export const PICKER_PANE_TITLE = "ccmux-picker";

export function isCcmuxPane(paneTitle: string | null): boolean {
  return paneTitle?.startsWith(CCMUX_PANE_PREFIX) ?? false;
}

// Re-reads `CCMUX_HOME` at call time rather than reusing the import-frozen
// `CCMUX_DIR`, so the lifecycle/stop tests can redirect the pid file to a temp
// dir by setting `CCMUX_HOME` after this module is imported. Do NOT collapse to
// `return CCMUX_DIR`: that writes test pid files into the real ~/.config/ccmux.
function getCcmuxDirPath(): string {
  return process.env.CCMUX_HOME ?? CCMUX_DIR;
}

/**
 * The pid file name for a daemon on `port`. The default port keeps the
 * historical `ccmux.pid`, so an existing install needs no migration; any other
 * port (`CCMUX_PORT`) gets its own `ccmux-<port>.pid`. One shared file let
 * `CCMUX_PORT=2270 ccmux daemon stop` read, and kill, the daemon on 2269.
 */
export function pidFileName(port: number): string {
  return port === DEFAULT_DAEMON_PORT ? "ccmux.pid" : `ccmux-${port}.pid`;
}

export function getPidFilePath(port: number = DAEMON_PORT): string {
  return join(getCcmuxDirPath(), pidFileName(port));
}

/**
 * Daemon configuration
 */
/**
 * Parse a `CCMUX_PORT`-style value to a valid TCP port, or null. Rejects unset,
 * empty, non-numeric, non-integer, and out-of-range (<=0, >65535) values so a
 * malformed override falls back to the default instead of silently misbinding:
 * `Number("-1")` would otherwise have Bun.serve bind a random ephemeral port and
 * `"70000"` clamp, both leaving the daemon up but unreachable. Shared with
 * `ccmuxPortEnvPrefix` in commands/sidebar.ts so both validate identically.
 */
export function parseCcmuxPort(raw: string | undefined): number | null {
  if (!raw) return null;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

// Default 2269 spells "CCMX" on a phone keypad. `CCMUX_PORT` overrides it so an
// isolated daemon (e.g. recording a demo) can run beside the real one; an unset,
// empty, non-numeric, or out-of-range value falls back to the default.
export const DEFAULT_DAEMON_PORT = 2269;
export const DAEMON_PORT =
  parseCcmuxPort(process.env.CCMUX_PORT) ?? DEFAULT_DAEMON_PORT;
/** This process's daemon pid file, under the import-frozen `CCMUX_DIR`. */
export const PID_FILE = join(CCMUX_DIR, pidFileName(DAEMON_PORT));
export const DAEMON_HOST = "127.0.0.1";

/**
 * Interval configuration
 */
export const SCAN_INTERVAL_MS = 5000;
/**
 * Consecutive failed scans before the daemon is considered degraded. At that
 * point the reconciler has been serving a frozen, boot-time session list for
 * `SCAN_DEGRADED_THRESHOLD * SCAN_INTERVAL_MS` with no visible sign of trouble
 * (issue #46), so cross this once to surface it on the wire instead of logging
 * a per-scan line forever.
 */
export const SCAN_DEGRADED_THRESHOLD = 10;
export const WATCHER_DEBOUNCE_MS = 200;
export const HEARTBEAT_INTERVAL_MS = 15000;
export const HEALTH_CHECK_TIMEOUT_MS = 100;
/**
 * Second, longer `/health` budget, used ONLY after the first probe timed out.
 *
 * A daemon roughly half a second into boot has already bound the port (the
 * Server starts at the top of `Daemon.start()`) but is still migrating
 * sessions and replaying markers, so it accepts the connection and answers
 * later than 100ms. Reading that as "not running" makes the caller print
 * "Starting daemon..." and SIGTERM a perfectly healthy listener. A timeout
 * means something ACCEPTED, so it is worth waiting for; a refused connection
 * is not retried at all and the no-daemon path stays as fast as it was.
 */
export const HEALTH_RETRY_TIMEOUT_MS = 1000;
/**
 * Budget for the best-effort `/server-info` read that follows a successful
 * `/health` probe on the auto-start path. Longer than the liveness probe
 * because a slow answer here must never evict a live daemon: on timeout the
 * caller treats the build as current.
 */
export const DAEMON_INFO_TIMEOUT_MS = 1000;

/**
 * Pane activity threshold — pane silent longer than this means not actively working
 */
export const PANE_IDLE_THRESHOLD_MS = 30_000;

/**
 * How long a `waiting_permission` marker is trusted without question before
 * the pane is allowed to contradict it (see `showsIdleClaudeComposer`). Not a
 * timeout: nothing expires here, and a prompt the user leaves up for an hour
 * keeps its `waiting` row because the pane keeps showing it. The grace only
 * covers the gap between a hook writing the marker and the pane finishing the
 * draw of the prompt that hook is about, which is sub-second. 30s is
 * generous insurance against a slow redraw, and it also bounds how early the
 * (already per-tick) pane capture starts contributing a downgrade.
 */
export const STALE_PERMISSION_GRACE_MS = 30_000;

/**
 * Subagent staleness threshold — a subagent still at `working` whose log has
 * been silent longer than this counts as finished. Needed because background
 * teammates (`Agent` tool, `taskKind: in_process_teammate`) never write a
 * final `end_turn` to their transcripts, so silence is the only completion
 * signal. Deliberately longer than PANE_IDLE_THRESHOLD_MS: a subagent inside
 * one long tool call (e.g. a multi-minute Bash run) appends nothing while
 * still genuinely working, and a false idle here re-surfaces the "done while
 * subagents work" bug this threshold exists to fix.
 */
export const SUBAGENT_STALE_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * Zombie session threshold — soft-evicted sessions (no pane, no PID) older than this are removed
 */
export const ZOMBIE_STALE_MS = 5 * 60 * 1000;

/**
 * Background staleness threshold — a background worker still at
 * `working`/`active` with no `firstTerminalAt` and no `linkScanPath` past
 * this age is rendered `idle` (covers a worker frozen at working for weeks);
 * within the window it stays `working` (preserves the genuine just-launched
 * 1-2s case). See `deriveBackgroundState`.
 */
export const BACKGROUND_FRESH_THRESHOLD_MS = 10_000;

/**
 * Maximum text length for the daemon's `POST /sessions/:id/send` endpoint
 * when delivery goes through `send-keys -l` (single-line, argv-bound: the
 * text is a literal shell argument, so it stays well under OS argv limits).
 * The review hand-back prompt cap (`MAX_REVIEW_PROMPT_CHARS`) derives from
 * this so the client never builds a prompt the daemon rejects.
 *
 * Text containing a newline, or exceeding this cap, instead goes through
 * the `tmux load-buffer`/`paste-buffer` path (stdin-fed, not argv-bound),
 * which is capped separately and much higher by
 * {@link MAX_SEND_PASTE_CHARS}.
 */
export const MAX_SEND_TEXT_CHARS = 10_000;

/**
 * Maximum text length accepted via the paste path (see
 * {@link MAX_SEND_TEXT_CHARS}): `tmux load-buffer` feeds the payload over
 * stdin, so it isn't argv-bound and can safely take a much larger cap. This
 * is what governs multiline sends and single-line sends over
 * `MAX_SEND_TEXT_CHARS`.
 */
export const MAX_SEND_PASTE_CHARS = 65_536;

/**
 * Log parsing configuration
 */
export const MAX_LOG_ENTRIES = 100;

/**
 * Per-session prompt index caps. The daemon keeps the last N user prompts
 * (each truncated) in memory so TUI search can match any prompt, not just
 * the most recent one, bounded so the index can't grow without limit.
 */
export const MAX_SESSION_PROMPTS = 20; // last N prompts kept in memory / SSE
export const MAX_PROMPT_CHARS = 240; // per-prompt truncation
export const MAX_PROMPTS_TOTAL_BYTES = 4096; // drop-oldest ceiling

/**
 * Get daemon URL
 */
export function getDaemonUrl(): string {
  return `http://${DAEMON_HOST}:${DAEMON_PORT}`;
}
