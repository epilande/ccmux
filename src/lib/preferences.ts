import type { WorktreeConfig } from "./worktree-layout";
import { mkdirSync, readFileSync } from "fs";
import { dirname } from "path";
import { PREFS_FILE } from "./config";
import type { IconStyle } from "./icons";
import type { InterruptSpec } from "./interrupt";
import type { AttentionType, SessionStatus } from "../types/session";

/** How sessions are grouped in the TUI */
export type GroupBy = "project" | "cwd" | "session" | "window" | "none";

export const DEFAULT_GROUP_BY: GroupBy = "project";

export const VALID_GROUP_BY: GroupBy[] = [
  "project",
  "cwd",
  "session",
  "window",
  "none",
];

export interface TerminalRuleConfig {
  matchAny?: string[];
  matchAll?: string[];
  status: SessionStatus;
  attentionType?: AttentionType;
  pendingTool?: string | null;
}

interface InvokeModeConfig {
  args: string[];
  resumeArgs?: string[];
  output: { kind: "stdout" | "tmpfile" | "opencode-json" };
}

export interface AgentConfig {
  processMatch?: string;
  commandPatterns?: string[];
  versionCommand?: string;
  versionPatterns?: string[];
  terminalRules?: TerminalRuleConfig[];
  errorRules?: {
    match: string;
    kind: "rate_limit" | "agent_error";
    message?: string;
  }[];
  resumeCommand?: string;
  /**
   * Command template for spawning with an initial prompt (`{prompt}`
   * placeholder, which must be single-quoted; optional `{bin}` resolves
   * to the launcher binary). See `AgentDef.promptCommand`. Without it,
   * `ccmux spawn --prompt` is refused for this agent.
   */
  promptCommand?: string;
  /**
   * Command template for forking a session: continue its history in a new
   * session without touching the original. Must name the source with either
   * `{path}` (its transcript file, which must be single-quoted) or `{id}`
   * (its native session id); optional `{bin}` resolves to the launcher
   * binary. See `AgentDef.forkCommand`. Without it, fork is refused for this
   * agent and the picker's Fork menu item stays hidden. Only set this once
   * you have checked that resuming a LIVE session does not disturb it.
   */
  forkCommand?: string;
  /**
   * The agent's model flag (`"--model"`), spliced after the launcher binary
   * by `ccmux spawn --model`. See `AgentDef.modelFlag`. Without it, a model
   * spawn is refused for this agent.
   */
  modelFlag?: string;
  /**
   * The tmux keys that interrupt this agent's running turn (`{"keys":
   * ["Escape"]}`), sent by the picker's `i` and `POST /sessions/:id/interrupt`
   * only while the row is `working`. Keys must be tmux key names. An optional
   * `prelude` (`{"whenPaneShows": "...", "keys": [...]}`) is sent first when
   * the pane's footer shows that text. See `AgentDef.interrupt`. Without it,
   * interrupt is refused for this agent.
   */
  interrupt?: InterruptSpec;
  sessionFilePattern?: string;
  executable?: string;
  invokeMode?: InvokeModeConfig;
  /**
   * Override the regex used to detect when the agent's interactive TUI is
   * ready for input on the `ccmux invoke` tmux path. Accepts a literal
   * regex string (`"❯\\s"`) or slash-delimited form (`"/^[>❯]\\s/"`).
   * Currently consulted only for the built-in `claude` agent.
   */
  readyPattern?: string;
  hooks?: {
    markerDir?: string;
    type?: string;
  };
  /**
   * Named tmux keys sent to answer a permission prompt from a notification
   * Approve/Deny button (see `AgentDef.notificationActions`). Honored both when
   * overriding a built-in agent by name (whole-map replace, never a per-key
   * merge with the built-in defaults) and on a from-scratch custom agent.
   * `answerPrelude`
   * keys are sent before the reply text on the inline reply action (e.g. to
   * cancel a picker that ignores typed input). `replyOnQuestion`/`replyOnFinished`
   * opt `question` and `finished` (idle) waits into an inline Reply.
   * `permissionReplyPrelude` opts `permission` notifications into a Reply that
   * denies the pending tool (keys cancel the prompt before the reply text).
   * `planApprove`/`planDeny`/`planReplyPrelude` are the ExitPlanMode analogues
   * of `approve`/`deny`/`permissionReplyPrelude`. `unsafeReplyPattern` is a
   * regex (string form, parsed like `readyPattern`) matching reply text the
   * delivery path must refuse for this agent (composer triggers a leading
   * space cannot defuse; see `AgentDef.notificationActions`).
   * `approvalKeysVerifiedThroughMajor` is the newest major version the
   * `approve`/`deny` keys are known to be safe on; like `unsafeReplyPattern`
   * it carries over from the built-in when an override omits it.
   */
  notificationActions?: {
    approve?: string[];
    deny?: string[];
    answerPrelude?: string[];
    permissionReplyPrelude?: string[];
    planApprove?: string[];
    planDeny?: string[];
    planReplyPrelude?: string[];
    replyOnQuestion?: boolean;
    replyOnFinished?: boolean;
    unsafeReplyPattern?: string;
    approvalKeysVerifiedThroughMajor?: number;
  };
  /**
   * Set when this custom agent's permission marker can actually cover an
   * interactive question picker (like Claude's AskUserQuestion), so the
   * reconciler relabels the marker as a `question` wait when the pane shows a
   * question terminal rule instead. See `AgentDef.ambiguousPermissionMarker`.
   */
  ambiguousPermissionMarker?: boolean;
}

export const BREAKPOINT_NAMES = ["xs", "sm", "md", "lg", "xl"] as const;
type BreakpointName = (typeof BREAKPOINT_NAMES)[number];

/** Simple value or responsive object with named breakpoint keys (mobile-first cascade) */
export type Responsive<T> =
  | T
  | ({ default?: T } & { [K in BreakpointName]?: T });

/** Render modes for fields that have multiple display variants */
export type StatusMode = "full" | "short" | "icon";

/**
 * How the last-prompt subtitle is displayed.
 * - `inline`: prompt rides row 1, single-line per session (picker default).
 *   The narrow sidebar has no room for this, so it falls back to `row2`.
 * - `row2`: prompt on its own row below the identity line (two lines).
 * - `off`: prompt hidden entirely (and row 2 dropped wholesale with it).
 * Cycled at runtime by the `p` key; a config default lives in `promptDisplay`.
 */
export const VALID_PROMPT_DISPLAYS = ["inline", "row2", "off"] as const;
export type PromptDisplay = (typeof VALID_PROMPT_DISPLAYS)[number];

/** Prompt display mode applied when neither config nor runtime state sets one. */
export const DEFAULT_PROMPT_DISPLAY: PromptDisplay = "inline";

/**
 * How harvested hunk review comments are delivered back to the agent.
 * - `confirm`: show a confirmation dialog before sending (default).
 * - `auto`: send immediately with no dialog.
 * - `fill`: fill the composer without submitting.
 */
export const VALID_REVIEW_HANDBACK = ["auto", "confirm", "fill"] as const;
export type ReviewHandback = (typeof VALID_REVIEW_HANDBACK)[number];

/** All field identifiers placeable in a row's left or right side */
export const COLUMN_FIELDS = [
  "index",
  "status",
  "project",
  "agent",
  "version",
  "pane",
  "window",
  "time",
  "prompt",
  "cwd",
  "branch",
  "pr",
  "summary",
] as const;
export type ColumnField = (typeof COLUMN_FIELDS)[number];

/**
 * One column entry. Shorthand string `"<field>"` or `"<field>:<mode>"`,
 * or object form for responsive mode overrides.
 */
export interface ColumnEntryObject {
  field: ColumnField;
  mode?: Responsive<string>;
}
export type ColumnEntry = string | ColumnEntryObject;

/** A row side is an array of entries, optionally responsive across breakpoints */
export type RowSide = Responsive<ColumnEntry[]>;

export interface RowConfig {
  left?: RowSide;
  right?: RowSide;
}

export interface ColumnsConfig {
  row1?: RowConfig;
  row2?: RowConfig;
}

export type BreakpointConfig = Partial<Record<BreakpointName, number>>;

interface SidebarConfig {
  width?: number; // default DEFAULT_SIDEBAR_WIDTH
  position?: "left" | "right"; // default "left"
  columns?: ColumnsConfig;
  /** Sidebar override for {@link Preferences.promptLines}. */
  promptLines?: number;
}

/** Upper bound for `promptLines`: past this a single row crowds out the list. */
export const MAX_PROMPT_LINES = 10;

export const DEFAULT_SIDEBAR_WIDTH = 30;

export const VALID_NOTIFICATION_BACKENDS = [
  "auto",
  "ccmux-notifier",
  "osascript",
  "notify-send",
  "dbus",
  "osc",
  "command",
] as const;

export const VALID_NOTIFICATION_EVENTS = ["waiting", "finished"] as const;

/**
 * Desktop notification settings. Defaults (documented per-field below) live
 * in the consumers (`src/commands/notify.ts`, `src/daemon/notifier.ts`), not
 * here, matching the rest of this file's convention.
 */
export interface NotificationsConfig {
  /** default false (opt-in) */
  enabled?: boolean;
  /** default both; edge-triggered status transitions to notify on */
  events?: Array<(typeof VALID_NOTIFICATION_EVENTS)[number]>;
  /** default false; `true` maps to the platform default sound name */
  sound?: boolean | string;
  /** debounce (ms) for the "finished" event only; default 1000 */
  delayMs?: number;
  /** default "auto" (platform-appropriate ladder). An unrecognized value (the
   * file is hand-edited) is ignored and falls back to the auto ladder, with a
   * one-line warning, rather than disabling notifications. */
  backend?: (typeof VALID_NOTIFICATION_BACKENDS)[number];
  /** shell command run when backend is "command" */
  command?: string;
}

export interface StatusBarConfig {
  /** Default true; false disables publishing. Settings require a daemon restart. */
  enabled?: boolean;
  /** Opt-in working spinner on tmux 3.8+; requires #{E:@ccmux_state_mark}. */
  animateWorking?: boolean;
  /** Override the shared iconStyle glyphs (dot defaults: ■ / ●). */
  waitingIcon?: string;
  unreadIcon?: string;
  /** tmux foreground colors (defaults red / green); empty inherits the surrounding style. */
  waitingColor?: string;
  unreadColor?: string;
}

export function isStatusBarIcon(value: unknown): value is string {
  return typeof value === "string" && !/[#\x00-\x1f\x7f]/.test(value);
}

export function isStatusBarColor(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (/^colour\d+$/.test(value)) return Number(value.slice(6)) <= 255;
  return /^(?:|#[0-9a-fA-F]{6}|default|gr[ae]y|(?:bright)?(?:black|red|green|yellow|blue|magenta|cyan|white))$/.test(
    value,
  );
}

export const DEFAULT_BREAKPOINTS: Required<BreakpointConfig> = {
  xs: 40,
  sm: 60,
  md: 80,
  lg: 100,
  xl: 120,
};

/**
 * The 14 semantic palette colors. Agent/status/PR colors derive from these, so
 * they follow the theme for free. Values are `#rrggbb` hex strings.
 */
export interface SemanticColors {
  rosewater: string;
  text: string;
  subtext: string;
  overlay: string;
  surface: string;
  base: string;
  border: string;
  red: string;
  peach: string;
  yellow: string;
  green: string;
  teal: string;
  blue: string;
  mauve: string;
}

/**
 * The 16 ANSI terminal colors used to render captured pane output in the
 * preview (the basic 8 plus their bright variants). Values are `#rrggbb` hex.
 */
export interface Ansi16 {
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

/** A fully resolved theme palette (semantic + ANSI). */
export interface ThemePalette {
  semantic: SemanticColors;
  ansi: Ansi16;
}

/**
 * Theme selection. Either a built-in theme name, or an object naming a built-in
 * `base` plus optional per-key overrides deep-merged over it. Mirrors the
 * simple-or-object union used by `columns`. `base` defaults to the default
 * theme. Override keys are the 14 semantic keys and the 16 ANSI keys.
 */
export type ThemeConfig =
  | string
  | {
      base?: string;
      colors?: Partial<SemanticColors>;
      ansi?: Partial<Ansi16>;
    };

/**
 * When the picker draws a column-header line above the session list.
 * `auto` (the default) shows it in every grouping; `always` currently does
 * the same and pins it, and `never` turns it off. The terminal-width gate
 * (`md` and up) applies to both.
 */
export type ColumnHeaderMode = "auto" | "always" | "never";
export const VALID_COLUMN_HEADER_MODES: readonly ColumnHeaderMode[] = [
  "auto",
  "always",
  "never",
];
export const DEFAULT_COLUMN_HEADER: ColumnHeaderMode = "auto";

export interface Preferences {
  /** Idle hours before rows fade; 0 disables. Default 24. */
  ageFade?: { after?: number };
  /**
   * Column-header line above the picker's session list (default "auto":
   * every grouping, on a terminal at the `md` breakpoint or wider).
   * Labels come from the resolved `columns` layout, so they follow reorders
   * and breakpoints; only fixed-position cells get one (the fixed-width
   * cells and the first flexible cell).
   */
  columnHeader?: ColumnHeaderMode;
  /** Show and refresh GitHub facts in session headers (default true). */
  headerFacts?: { pr?: boolean };
  /**
   * `exclude`: repos ccmux never asks GitHub about in the background, as
   * paths or globs matched against the main checkout root (default none).
   * Their sessions and worktrees still show, without PR badges, and PRs &
   * issues lists nothing for them. See `src/lib/github-exclude.ts`.
   */
  github?: { exclude?: string[] };
  showPreview?: boolean;
  /** Draw the picker's row of view tabs (default true). Off, `h`/`l` do
   *  nothing and `W`/`N` still open the other two views. */
  showTabs?: boolean;
  iconStyle?: IconStyle;
  previewWidth?: number;
  command?: string;
  agents?: Record<string, AgentConfig>;
  /**
   * Additional Claude Code config directories to watch beyond the default
   * `~/.claude`. Each entry contributes its `<dir>/projects` session tree,
   * letting a single ccmux instance surface sessions from multiple Claude
   * accounts started via `CLAUDE_CONFIG_DIR` (e.g. `~/.claude` +
   * `~/.claude-personal`). The default `~/.claude` is always watched. Paths
   * may start with `~`. See `resolveClaudeProjectDirs`.
   */
  additionalClaudeConfigDirs?: string[];
  /** Worktree directory path template; branch names are unaffected. */
  worktree?: WorktreeConfig;
  columns?: ColumnsConfig;
  breakpoints?: BreakpointConfig;
  /** Default prompt display mode (default "inline"). The runtime `p`-key
   *  toggle (persisted in UIState) overrides this. */
  promptDisplay?: PromptDisplay;
  /**
   * Render the last prompt as a wrapped block of up to this many lines,
   * below the row's other lines (default 0, off).
   *
   * The `prompt` COLUMN is one truncated line; this is the same text given
   * room to be read. They are the same content, so turning this on removes
   * `prompt` from the rows rather than showing it twice.
   */
  promptLines?: number;
  /** Pin waiting sessions in a `needs attention` band at the top of the list (default true) */
  attentionBand?: boolean;
  /** Search pane content in TUI search (default true) */
  searchPaneContent?: boolean;
  /** Lines of pane content to scan in TUI search (default 100) */
  searchPaneLines?: number;
  /** Search live transcripts (Claude/Codex) via the daemon (default true) */
  searchTranscript?: boolean;
  /** Group sessions by (default "project") */
  groupBy?: GroupBy;
  /** Keep picker open after switching sessions (default false) */
  persistent?: boolean;
  /** Hunk review note delivery: confirm first (default), send automatically, or fill without submitting. */
  reviewHandback?: ReviewHandback;
  /**
   * Surface Claude Code background agents (`claude --bg` / the agent view)
   * as rows (default true; only an explicit `false` disables). Gated
   * daemon-side: off means the roster/jobs watchers never start, so the
   * feature costs nothing when disabled. Self-gating when on: with no
   * background agents dispatched, zero rows appear.
   */
  backgroundAgents?: boolean;
  /** Sidebar mode configuration */
  sidebar?: SidebarConfig;
  /** Desktop notification settings (default: disabled). See {@link NotificationsConfig}. */
  notifications?: NotificationsConfig;
  /** Publish session counts and attention marks as tmux user options. */
  statusBar?: StatusBarConfig;
  /**
   * The tmux server ccmux tracks: a socket path (leading "/", passed as `-S`)
   * or a socket label (anything else, passed as `-L`). Unset means today's
   * ambient resolution (`$TMUX`, else tmux's default socket). Overridden by
   * `CCMUX_TMUX_SOCKET`. ccmux tracks exactly one server; see
   * `src/lib/tmux-socket.ts`.
   */
  tmuxSocket?: string;
  /**
   * TUI color theme, resolved once at launch (no in-TUI toggle). A built-in
   * name (e.g. `"catppuccin-latte"`) or an object with a `base` plus per-key
   * `colors`/`ansi` overrides. An unknown base falls back to the default theme;
   * an invalid hex value or unknown override key is dropped (base value kept),
   * each with a warning. See `resolveTheme` in `src/tui/theme.ts`.
   */
  theme?: ThemeConfig;
}

/** `ccmux.json` exists but can't be used, so writing would discard it. */
export class PreferencesFileError extends Error {
  constructor(readonly reason: string) {
    super(
      `Cannot update ${PREFS_FILE}: ${reason}\n` +
        "The file was left unchanged. Fix it, then try again.",
    );
    this.name = "PreferencesFileError";
  }
}

/**
 * Returns empty object only if the file doesn't exist.
 * @throws {PreferencesFileError} if it is unreadable or not a JSON object
 */
export async function readPreferencesFile(): Promise<Preferences> {
  let parsed: unknown;
  try {
    parsed = await Bun.file(PREFS_FILE).json();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new PreferencesFileError(
      err instanceof Error ? err.message : String(err),
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PreferencesFileError("expected a JSON object at the top level");
  }
  return parsed;
}

/**
 * Returns empty object if file doesn't exist or is malformed
 */
export async function getPreferences(): Promise<Preferences> {
  try {
    return await readPreferencesFile();
  } catch {
    // Ignore malformed file
    return {};
  }
}

/**
 * Synchronous preferences read for the few callers that can't be async
 * (e.g. `HookAdapter.isInstalled`). Returns an empty object if the file is
 * missing or malformed, matching {@link getPreferences}.
 */
export function getPreferencesSync(): Preferences {
  try {
    const parsed: unknown = JSON.parse(readFileSync(PREFS_FILE, "utf-8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      return parsed;
  } catch {
    // Missing or malformed: no preferences.
  }
  return {};
}

/**
 * Merge updates into the preferences file.
 *
 * Reads strictly, unlike {@link getPreferences}: treating a broken file as
 * empty here would replace all of the user's settings with `updates`.
 * @throws {PreferencesFileError} if the existing file can't be read or parsed
 */
export async function setPreferences(
  updates: Partial<Preferences>,
): Promise<void> {
  const current = await readPreferencesFile();
  const merged = { ...current, ...updates };
  mkdirSync(dirname(PREFS_FILE), { recursive: true });
  await Bun.write(PREFS_FILE, JSON.stringify(merged, null, 2) + "\n");
}
