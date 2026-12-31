import { Command } from "commander";
import { isAbsolute } from "node:path";
import { setPreferencesOrExit } from "./shared";
import {
  getPreferences,
  VALID_COLUMN_HEADER_MODES,
  VALID_GROUP_BY,
  VALID_PROMPT_DISPLAYS,
  VALID_REVIEW_HANDBACK,
  BREAKPOINT_NAMES,
  COLUMN_FIELDS,
  MAX_PROMPT_LINES,
  PreferencesFileError,
  VALID_NOTIFICATION_BACKENDS,
  VALID_NOTIFICATION_EVENTS,
  isStatusBarColor,
  isStatusBarIcon,
  type BreakpointConfig,
  type ColumnsConfig,
  type ColumnEntry,
  type NotificationsConfig,
  type StatusBarConfig,
  type Preferences,
  type RowConfig,
} from "../lib/preferences";
import {
  DEFAULT_WORKTREE_PATH,
  isWorktreePathTemplate,
} from "../lib/worktree-layout";
import { GITHUB_EXCLUDE_SHAPE, isGithubExclude } from "../lib/github-exclude";
import { VALID_ICON_STYLES, type IconStyle } from "../lib/icons";
import { BUILTIN_THEME_NAMES, DEFAULT_THEME_NAME } from "../tui/themes";
import { resolveThemeVerbose } from "../tui/theme";

const BOOLEAN_CHOICES = ["true", "false"] as const;

export const KNOWN_KEYS: Record<
  string,
  {
    validate: (v: string) => boolean;
    parse: (v: string) => unknown;
    description: string;
    /** Printed after a successful set (e.g. "takes effect on restart"). */
    note?: string;
    /** The complete value set, when it is enumerable (shell completion). */
    choices?: readonly string[];
  }
> = {
  iconStyle: {
    validate: (v) => VALID_ICON_STYLES.includes(v as IconStyle),
    parse: (v) => v as IconStyle,
    description: `Icon style (${VALID_ICON_STYLES.join(", ")})`,
    choices: VALID_ICON_STYLES,
  },
  showPreview: {
    validate: (v) => v === "true" || v === "false",
    parse: (v) => v === "true",
    description: "Show preview panel in picker (true, false)",
    choices: BOOLEAN_CHOICES,
  },
  showTabs: {
    validate: (v) => v === "true" || v === "false",
    parse: (v) => v === "true",
    description:
      "Show the row of view tabs in picker; W and N open the views either way (true, false; default true)",
    choices: BOOLEAN_CHOICES,
  },
  previewWidth: {
    validate: (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n >= 20 && n <= 80;
    },
    parse: (v) => Number(v),
    description: "Preview panel width percentage (20–80, default 40)",
  },
  command: {
    validate: (v) => v.trim().length > 0,
    parse: (v) => v.trim(),
    description: "CLI command for session restart (e.g., c, claude)",
  },
  groupBy: {
    validate: (v) => (VALID_GROUP_BY as readonly string[]).includes(v),
    parse: (v) => v,
    description: `Group sessions by (${VALID_GROUP_BY.join(", ")})`,
    choices: VALID_GROUP_BY,
  },
  promptDisplay: {
    validate: (v) => (VALID_PROMPT_DISPLAYS as readonly string[]).includes(v),
    parse: (v) => v,
    description: `Prompt display mode (${VALID_PROMPT_DISPLAYS.join(", ")}; default inline)`,
    choices: VALID_PROMPT_DISPLAYS,
  },
  columnHeader: {
    validate: (v) => (VALID_COLUMN_HEADER_MODES as readonly string[]).includes(v),
    parse: (v) => v,
    description: `Column-header line above the picker list (${VALID_COLUMN_HEADER_MODES.join(", ")}; default auto = every grouping)`,
    choices: VALID_COLUMN_HEADER_MODES,
  },
  promptLines: {
    validate: (v) => isPromptLines(v),
    parse: (v) => Number(v),
    description: `Wrapped prompt block height in lines (0-${MAX_PROMPT_LINES}; 0 disables, the default). Replaces the one-line \`prompt\` column.`,
  },
  backgroundAgents: {
    validate: (v) => v === "true" || v === "false",
    parse: (v) => v === "true",
    description:
      "Show Claude background agents as rows (true, false; default true, daemon restart required)",
    note: "Takes effect after a daemon restart (ccmux daemon restart)",
    choices: BOOLEAN_CHOICES,
  },
  additionalClaudeConfigDirs: {
    validate: (v) => {
      try {
        const parsed = JSON.parse(v);
        return (
          Array.isArray(parsed) &&
          parsed.every(
            (d) =>
              typeof d === "string" && (isAbsolute(d) || d.startsWith("~/")),
          )
        );
      } catch {
        return false;
      }
    },
    parse: (v) => JSON.parse(v) as string[],
    description:
      "Additional Claude config dirs to watch, as a JSON array of absolute or ~/-prefixed paths (e.g. '[\"~/.claude-personal\"]')",
    note: "Run `ccmux setup --agent claude` to install hooks into the new dirs, then restart the daemon (ccmux daemon restart)",
  },
  attentionBand: {
    validate: (v) => v === "true" || v === "false",
    parse: (v) => v === "true",
    description:
      "Pin waiting sessions in a `needs attention` band at the top of the list (true, false; default true)",
    choices: BOOLEAN_CHOICES,
  },
  searchPaneContent: {
    validate: (v) => v === "true" || v === "false",
    parse: (v) => v === "true",
    description:
      "Search pane content in TUI search (true, false; default true)",
    choices: BOOLEAN_CHOICES,
  },
  searchPaneLines: {
    validate: (v) => {
      const n = Number(v);
      return Number.isInteger(n) && n >= 10 && n <= 500;
    },
    parse: (v) => Number(v),
    description:
      "Lines of pane content to scan in TUI search (10–500, default 100)",
  },
  searchTranscript: {
    validate: (v) => v === "true" || v === "false",
    parse: (v) => v === "true",
    description:
      "Search live Claude/Codex transcripts via the daemon (true, false; default true)",
    choices: BOOLEAN_CHOICES,
  },
  persistent: {
    validate: (v) => v === "true" || v === "false",
    parse: (v) => v === "true",
    description:
      "Keep picker open after switching sessions (true, false; default false)",
    choices: BOOLEAN_CHOICES,
  },
  reviewHandback: {
    validate: (v) => (VALID_REVIEW_HANDBACK as readonly string[]).includes(v),
    parse: (v) => v,
    description: `Hunk review note delivery (${VALID_REVIEW_HANDBACK.join(", ")}; default confirm)`,
    choices: VALID_REVIEW_HANDBACK,
  },
  tmuxSocket: {
    validate: (v) => v.trim().length > 0,
    parse: (v) => v.trim(),
    description:
      "tmux server to track: a socket path (leading /) or a socket label (e.g. work)",
    note: "Takes effect after a daemon restart (ccmux daemon restart)",
  },
  theme: {
    validate: (v) => BUILTIN_THEME_NAMES.includes(v),
    parse: (v) => v,
    description: `TUI theme (${BUILTIN_THEME_NAMES.join(", ")}; default ${DEFAULT_THEME_NAME})`,
    note: "Takes effect on next picker/sidebar launch. For per-key overrides, edit theme as an object in ccmux.json (see ccmux config themes).",
    choices: BUILTIN_THEME_NAMES,
  },
};

/** Shared by the top-level `promptLines` key and the `sidebar.` override. */
function isPromptLines(v: string): boolean {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= MAX_PROMPT_LINES;
}

/**
 * Every `config set` key and completion key: the flat KNOWN_KEYS plus dotted
 * sidebar, notifications, statusBar, and worktree leaves. The `columns.<row>.<side>` and
 * `breakpoints.<name>` families are open-ended and left to shell guesswork.
 */
export function completableConfigKeys(): string[] {
  return [
    ...Object.keys(KNOWN_KEYS),
    "ageFade.after",
    "github.exclude",
    "headerFacts.pr",
    "sidebar.width",
    "sidebar.position",
    "sidebar.promptLines",
    "notifications.enabled",
    "notifications.events",
    "notifications.sound",
    "notifications.delayMs",
    "notifications.backend",
    "notifications.command",
    "statusBar.enabled",
    "statusBar.animateWorking",
    "statusBar.waitingIcon",
    "statusBar.unreadIcon",
    "statusBar.waitingColor",
    "statusBar.unreadColor",
    "worktree.path",
  ];
}

/** The enumerable value set for a config key, or null when it is free-form. */
export function configValueChoices(key: string): readonly string[] | null {
  const known = KNOWN_KEYS[key]?.choices;
  if (known) return known;
  switch (key) {
    case "sidebar.position":
      return ["left", "right"];
    case "notifications.enabled":
    case "statusBar.enabled":
    case "statusBar.animateWorking":
    case "notifications.sound":
      return BOOLEAN_CHOICES;
    case "notifications.backend":
      return VALID_NOTIFICATION_BACKENDS;
    case "notifications.events":
      return VALID_NOTIFICATION_EVENTS;
    case "worktree.path":
      return null;
    default:
      return null;
  }
}

const ROW_NAMES = ["row1", "row2"] as const;
const SIDE_NAMES = ["left", "right"] as const;

function isBreakpointName(
  key: string,
): key is (typeof BREAKPOINT_NAMES)[number] {
  return (BREAKPOINT_NAMES as readonly string[]).includes(key);
}

function isRowName(key: string): key is (typeof ROW_NAMES)[number] {
  return (ROW_NAMES as readonly string[]).includes(key);
}

function isSideName(key: string): key is (typeof SIDE_NAMES)[number] {
  return (SIDE_NAMES as readonly string[]).includes(key);
}

/**
 * Parse a comma-separated entry list like "index,status:icon,project".
 * Each entry is `<field>` or `<field>:<mode>`. Returns null on invalid input.
 */
function parseEntryList(value: string): ColumnEntry[] | null {
  const parts = value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0 && value.trim().length > 0) return null;
  for (const p of parts) {
    const colonIdx = p.indexOf(":");
    const fieldStr = colonIdx === -1 ? p : p.slice(0, colonIdx);
    if (!COLUMN_FIELDS.includes(fieldStr as (typeof COLUMN_FIELDS)[number])) {
      return null;
    }
  }
  return parts;
}

export function getNestedValue(prefs: Preferences, parts: string[]): unknown {
  let current: unknown = prefs;
  for (const part of parts) {
    if (
      current === null ||
      current === undefined ||
      typeof current !== "object"
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** Flatten an object into dotted-key notation for display */
export function flattenObject(
  obj: Record<string, unknown>,
  prefix: string = "",
): [string, unknown][] {
  const entries: [string, unknown][] = [];
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      entries.push(...flattenObject(value as Record<string, unknown>, fullKey));
    } else {
      entries.push([fullKey, JSON.stringify(value)]);
    }
  }
  return entries;
}

function setColumnsRowSide(
  prefs: Preferences,
  rowKey: (typeof ROW_NAMES)[number],
  sideKey: (typeof SIDE_NAMES)[number],
  entries: ColumnEntry[],
): ColumnsConfig {
  const columns: ColumnsConfig = { ...(prefs.columns ?? {}) };
  const row: RowConfig = { ...(columns[rowKey] ?? {}) };
  row[sideKey] = entries;
  columns[rowKey] = row;
  return columns;
}

export function createConfigCommand(): Command {
  const cmd = new Command("config").description("Manage preferences");

  cmd
    .command("set")
    .description("Set a preference")
    .argument("<key>", "Preference key")
    .argument("<value>", "Preference value")
    .action(async (key: string, value: string) => {
      const parts = key.split(".");

      if (parts.length === 1) {
        const spec = KNOWN_KEYS[key];
        if (!spec) {
          console.error(`Unknown key: ${key}`);
          console.error(
            `Valid keys: ${Object.keys(KNOWN_KEYS).join(", ")}, columns.<row>.<side>, breakpoints.<name>, ageFade.after, github.exclude, sidebar.<key>, notifications.<key>, statusBar.<key>, worktree.path`,
          );
          process.exit(1);
        }
        if (!spec.validate(value)) {
          console.error(`Invalid value for ${key}: ${value}`);
          console.error(`  ${spec.description}`);
          process.exit(1);
        }
        await setPreferencesOrExit({ [key]: spec.parse(value) });
        console.log(`${key} = ${value}`);
        if (spec.note) console.log(spec.note);
        return;
      }

      if (key === "headerFacts.pr") {
        if (value !== "true" && value !== "false") {
          console.error("headerFacts.pr must be true or false");
          process.exit(1);
        }
        await setPreferencesOrExit({ headerFacts: { pr: value === "true" } });
        console.log(`${key} = ${value}`);
        return;
      }
      if (key === "github.exclude") {
        let exclude: unknown;
        try {
          exclude = JSON.parse(value);
        } catch {
          exclude = undefined;
        }
        if (!isGithubExclude(exclude)) {
          console.error(`Invalid value for ${key}: ${value}`);
          console.error(
            `  Must be ${GITHUB_EXCLUDE_SHAPE} (e.g. '["~/work/gitlab-*"]')`,
          );
          process.exit(1);
        }
        // Hand-edited, so it can be anything: spreading a string or an array
        // would write its characters or elements in as keys.
        const github: unknown = (await getPreferences()).github ?? {};
        if (typeof github !== "object" || Array.isArray(github)) {
          const problem = new PreferencesFileError("github must be an object");
          console.error(problem.message);
          process.exit(1);
        }
        await setPreferencesOrExit({ github: { ...github, exclude } });
        console.log(`${key} = ${JSON.stringify(exclude)}`);
        return;
      }
      if (key === "ageFade.after") {
        const after = Number(value);
        if (!value.trim() || !Number.isFinite(after) || after < 0) {
          console.error("ageFade.after must be nonnegative hours (0 disables)");
          process.exit(1);
        }
        await setPreferencesOrExit({ ageFade: { after } });
        console.log(`${key} = ${after}`);
        return;
      }

      if (parts[0] === "breakpoints" && parts.length === 2) {
        const bpName = parts[1];
        if (!isBreakpointName(bpName)) {
          console.error(`Unknown breakpoint: ${bpName}`);
          console.error(`Valid breakpoints: ${BREAKPOINT_NAMES.join(", ")}`);
          process.exit(1);
        }
        const n = Number(value);
        if (!Number.isInteger(n) || n <= 0) {
          console.error(
            `Invalid breakpoint value: ${value} (must be positive integer)`,
          );
          process.exit(1);
        }
        const prefs = await getPreferences();
        const breakpoints: BreakpointConfig = {
          ...prefs.breakpoints,
          [bpName]: n,
        };
        await setPreferencesOrExit({ breakpoints });
        console.log(`${key} = ${value}`);
        return;
      }

      if (parts[0] === "columns" && parts.length === 3) {
        const rowKey = parts[1];
        const sideKey = parts[2];
        if (!isRowName(rowKey)) {
          console.error(`Unknown row: ${rowKey}`);
          console.error(`Valid rows: ${ROW_NAMES.join(", ")}`);
          process.exit(1);
        }
        if (!isSideName(sideKey)) {
          console.error(`Unknown side: ${sideKey}`);
          console.error(`Valid sides: ${SIDE_NAMES.join(", ")}`);
          process.exit(1);
        }
        const entries = parseEntryList(value);
        if (entries === null) {
          console.error(`Invalid entry list: ${value}`);
          console.error(
            `  Comma-separated; each entry: <field> or <field>:<mode>`,
          );
          console.error(`  Valid fields: ${COLUMN_FIELDS.join(", ")}`);
          process.exit(1);
        }
        const prefs = await getPreferences();
        const columns = setColumnsRowSide(prefs, rowKey, sideKey, entries);
        await setPreferencesOrExit({ columns });
        console.log(`${key} = ${JSON.stringify(entries)}`);
        return;
      }

      if (parts[0] === "sidebar" && parts.length === 2) {
        const sidebarKey = parts[1];
        if (sidebarKey === "width") {
          const n = Number(value);
          if (!Number.isInteger(n) || n < 10 || n > 80) {
            console.error("Invalid sidebar width (must be integer 10-80)");
            process.exit(1);
          }
          const prefs = await getPreferences();
          await setPreferencesOrExit({ sidebar: { ...prefs.sidebar, width: n } });
        } else if (sidebarKey === "position") {
          if (value !== "left" && value !== "right") {
            console.error("Invalid sidebar position (left, right)");
            process.exit(1);
          }
          const prefs = await getPreferences();
          await setPreferencesOrExit({
            sidebar: { ...prefs.sidebar, position: value },
          });
        } else if (sidebarKey === "promptLines") {
          if (!isPromptLines(value)) {
            console.error(
              `Invalid sidebar promptLines (must be integer 0-${MAX_PROMPT_LINES})`,
            );
            process.exit(1);
          }
          const prefs = await getPreferences();
          await setPreferencesOrExit({
            sidebar: { ...prefs.sidebar, promptLines: Number(value) },
          });
        } else {
          console.error(`Unknown sidebar key: ${sidebarKey}`);
          console.error("Valid sidebar keys: width, position, promptLines");
          process.exit(1);
        }
        console.log(`${key} = ${value}`);
        return;
      }

      if (parts[0] === "worktree" && parts.length === 2) {
        const worktreeKey = parts[1];
        const prefs = await getPreferences();
        const worktree: NonNullable<Preferences["worktree"]> = {
          ...prefs.worktree,
        };

        if (worktreeKey === "path") {
          if (!isWorktreePathTemplate(value)) {
            console.error(`Invalid worktree.path: ${value}`);
            console.error(
              `  Must contain exactly one {name} in the final segment, with a parent below the main checkout root and no .git segment; the default is ${DEFAULT_WORKTREE_PATH}`,
            );
            process.exit(1);
          }
          worktree.path = value;
        } else {
          console.error(`Unknown worktree key: ${worktreeKey}`);
          console.error("Valid worktree keys: path");
          process.exit(1);
        }

        await setPreferencesOrExit({ worktree });
        console.log(`${key} = ${value}`);
        return;
      }

      if (parts[0] === "statusBar" && parts.length === 2) {
        const statusKey = parts[1];
        const prefs = await getPreferences();
        const statusBar: StatusBarConfig = { ...prefs.statusBar };
        switch (statusKey) {
          case "enabled":
          case "animateWorking":
            if (value !== "true" && value !== "false") {
              console.error(`Invalid statusBar.${statusKey} (true, false)`);
              process.exit(1);
            }
            statusBar[statusKey] = value === "true";
            break;
          case "waitingIcon":
          case "unreadIcon":
            if (!isStatusBarIcon(value)) {
              console.error(
                "Status bar icons must be plain text without # or control characters",
              );
              process.exit(1);
            }
            statusBar[statusKey] = value;
            break;
          case "waitingColor":
          case "unreadColor":
            if (!isStatusBarColor(value)) {
              console.error(
                "Invalid status bar color (ANSI name, colour0–255, #rrggbb, or empty to inherit)",
              );
              process.exit(1);
            }
            statusBar[statusKey] = value;
            break;
          default:
            console.error(`Unknown statusBar key: ${statusKey}`);
            console.error(
              "Valid statusBar keys: enabled, animateWorking, waitingIcon, unreadIcon, waitingColor, unreadColor",
            );
            process.exit(1);
        }
        await setPreferencesOrExit({ statusBar });
        console.log(`${key} = ${value}`);
        console.log(
          "Takes effect after a daemon restart (ccmux daemon restart)",
        );
        return;
      }

      if (parts[0] === "notifications" && parts.length === 2) {
        const notifKey = parts[1];
        const prefs = await getPreferences();
        const notifications: NotificationsConfig = { ...prefs.notifications };
        let note: string | undefined;

        switch (notifKey) {
          case "enabled": {
            if (value !== "true" && value !== "false") {
              console.error("Invalid notifications.enabled (true, false)");
              process.exit(1);
            }
            notifications.enabled = value === "true";
            if (notifications.enabled) {
              note =
                "Run `ccmux notify` to send a test notification and grant permission (macOS)";
            }
            break;
          }
          case "delayMs": {
            const n = Number(value);
            if (!Number.isInteger(n) || n < 0) {
              console.error(
                "Invalid notifications.delayMs (non-negative integer)",
              );
              process.exit(1);
            }
            notifications.delayMs = n;
            break;
          }
          case "backend": {
            if (
              !(VALID_NOTIFICATION_BACKENDS as readonly string[]).includes(
                value,
              )
            ) {
              console.error(`Invalid notifications.backend: ${value}`);
              console.error(
                `Valid backends: ${VALID_NOTIFICATION_BACKENDS.join(", ")}`,
              );
              process.exit(1);
            }
            notifications.backend = value as NotificationsConfig["backend"];
            break;
          }
          case "events": {
            const events = value
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s.length > 0);
            const valid =
              events.length > 0 &&
              events.every((e) =>
                (VALID_NOTIFICATION_EVENTS as readonly string[]).includes(e),
              );
            if (!valid) {
              console.error(`Invalid notifications.events: ${value}`);
              console.error(
                `  Comma-separated subset of: ${VALID_NOTIFICATION_EVENTS.join(", ")}`,
              );
              process.exit(1);
            }
            notifications.events = events as NotificationsConfig["events"];
            break;
          }
          case "sound": {
            if (value === "true" || value === "false") {
              notifications.sound = value === "true";
            } else if (value.trim().length > 0) {
              notifications.sound = value;
            } else {
              console.error(
                "Invalid notifications.sound (true, false, or a sound name)",
              );
              process.exit(1);
            }
            break;
          }
          case "command": {
            if (value.trim().length === 0) {
              console.error(
                "Invalid notifications.command (must be non-empty)",
              );
              process.exit(1);
            }
            notifications.command = value;
            break;
          }
          default: {
            console.error(`Unknown notifications key: ${notifKey}`);
            console.error(
              "Valid notifications keys: enabled, events, sound, delayMs, backend, command",
            );
            process.exit(1);
          }
        }

        await setPreferencesOrExit({ notifications });
        console.log(`${key} = ${value}`);
        if (note) console.log(note);
        return;
      }

      console.error(`Unknown key: ${key}`);
      console.error(
        `Valid keys: ${Object.keys(KNOWN_KEYS).join(", ")}, columns.<row>.<side>, breakpoints.<name>, ageFade.after, github.exclude, sidebar.<key>, notifications.<key>, statusBar.<key>, worktree.path`,
      );
      process.exit(1);
    });

  cmd
    .command("get")
    .description("Get a preference value")
    .argument("<key>", "Preference key")
    .action(async (key: string) => {
      const parts = key.split(".");
      if (
        parts[0] === "worktree" &&
        parts.length > 1 &&
        (parts.length !== 2 || parts[1] !== "path")
      ) {
        console.error(`Unknown worktree key: ${parts.slice(1).join(".")}`);
        console.error("Valid worktree keys: path");
        process.exit(1);
      }
      const prefs = await getPreferences();
      const value = getNestedValue(prefs, parts);
      if (value === undefined) {
        console.log(`${key}: (not set)`);
      } else if (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value)
      ) {
        const flattened = flattenObject(value as Record<string, unknown>, key);
        for (const [k, v] of flattened) {
          console.log(`${k} = ${v}`);
        }
      } else {
        console.log(`${key} = ${JSON.stringify(value)}`);
      }
    });

  cmd
    .command("themes")
    .description("List built-in themes and show the active one")
    .action(async () => {
      const prefs = await getPreferences();
      // resolveThemeVerbose owns the fallback rule; it reports the effective
      // base name and whether any override actually survived validation.
      const { resolvedBase, appliedOverrides, warnings } = resolveThemeVerbose(
        prefs.theme,
      );

      console.log("Built-in themes:");
      for (const name of BUILTIN_THEME_NAMES) {
        const tags: string[] = [];
        if (name === DEFAULT_THEME_NAME) tags.push("default");
        if (name === resolvedBase) {
          tags.push(appliedOverrides ? "active, +overrides" : "active");
        }
        const suffix = tags.length > 0 ? `  (${tags.join(", ")})` : "";
        console.log(`  ${name}${suffix}`);
      }

      if (warnings.length > 0) {
        console.log("");
        console.log("Problems with current theme config:");
        for (const w of warnings) console.log(`  ! ${w}`);
      }
    });

  cmd
    .command("list", { isDefault: true })
    .description("List all preferences")
    .action(async () => {
      const prefs = await getPreferences();
      const entries = flattenObject(prefs as Record<string, unknown>);
      if (entries.length === 0) {
        console.log("No preferences set");
        return;
      }
      for (const [key, value] of entries) {
        console.log(`${key} = ${value}`);
      }
    });

  return cmd;
}
