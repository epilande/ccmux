import { isSyntheticGroupKey, tmuxWindowIndex } from "../utils/grouping";
import type {
  Responsive,
  BreakpointConfig,
  ColumnsConfig,
  ColumnEntry,
  ColumnEntryObject,
  ColumnField,
  PromptDisplay,
  RowConfig,
  RowSide,
  StatusMode,
} from "../../lib/preferences";
import {
  BREAKPOINT_NAMES,
  COLUMN_FIELDS,
  DEFAULT_BREAKPOINTS,
} from "../../lib/preferences";
import type { EnrichedSession, BranchPR } from "../../types";
import type { ColumnHeaderMode } from "../../lib/preferences";
import { DEFAULT_COLUMN_HEADER } from "../../lib/preferences";
import { getAgentDisplayName } from "../../lib/agents";
import { statusIconWidth, type IconStyle } from "../../lib/icons";
import { displayWidth, sliceToWidth, truncateText } from "../utils/format";
import { stripTerminalNoise } from "../../lib/strip-ansi";
import { HANDOFF_PREFIX } from "../../daemon/handoff";

const RESPONSIVE_KEYS = new Set([
  "default",
  ...BREAKPOINT_NAMES,
] as readonly string[]);

/** Per-field default mode applied when an entry omits one. */
const DEFAULT_MODES: Partial<Record<ColumnField, string>> = {
  status: "icon",
  project: "dirname",
  agent: "full",
  pr: "full",
};

/** A resolved entry — field plus its concrete mode (when applicable). */
export interface ResolvedEntry {
  field: ColumnField;
  mode?: string;
  /**
   * A width the LIST settled for this cell, overriding the field's own (see
   * {@link sizePrColumn}). Absent for every cell whose width is a property of
   * the field alone.
   */
  width?: number;
}

/** A row's resolved layout: ordered left and right entry arrays. */
export interface ResolvedRow {
  left: ResolvedEntry[];
  right: ResolvedEntry[];
}

export interface ResolvedColumns {
  row1: ResolvedRow;
  row2: ResolvedRow;
}

/** Parse a shorthand string like "status:icon" or just "status". */
function parseShorthand(s: string): ColumnEntryObject | null {
  const colonIdx = s.indexOf(":");
  const fieldStr = colonIdx === -1 ? s : s.slice(0, colonIdx);
  const mode = colonIdx === -1 ? undefined : s.slice(colonIdx + 1);
  if (!COLUMN_FIELDS.includes(fieldStr as ColumnField)) return null;
  return { field: fieldStr as ColumnField, mode };
}

function isResponsiveObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return true; // empty {} is treated as responsive
  return keys.every((k) => RESPONSIVE_KEYS.has(k));
}

/**
 * Resolve a responsive value at the current terminal width.
 * Mobile-first cascade: a breakpoint value applies from that width upward
 * until a larger breakpoint overrides it.
 *
 * Object literals that contain non-responsive keys (e.g. ColumnEntryObject's
 * `{field, mode}`) are treated as leaf values, not responsive descriptors.
 */
export function resolveResponsive<T>(
  value: Responsive<T>,
  width: number,
  breakpoints: Required<BreakpointConfig>,
  implicitDefault: T,
): T {
  if (value === null || typeof value !== "object") return value as T;
  if (Array.isArray(value)) return value as T;
  if (!isResponsiveObject(value)) return value as T;

  const obj = value as {
    default?: T;
    xs?: T;
    sm?: T;
    md?: T;
    lg?: T;
    xl?: T;
  };
  let result: T = obj.default !== undefined ? obj.default : implicitDefault;
  for (const bp of BREAKPOINT_NAMES) {
    if (width >= breakpoints[bp] && obj[bp] !== undefined) {
      result = obj[bp] as T;
    }
  }
  return result;
}

/** Resolve a single column entry to its concrete `{field, mode}`. */
export function resolveEntry(
  entry: ColumnEntry,
  width: number,
  breakpoints: Required<BreakpointConfig>,
): ResolvedEntry | null {
  let obj: ColumnEntryObject | null;
  if (typeof entry === "string") {
    obj = parseShorthand(entry);
  } else {
    obj = entry;
  }
  if (!obj) return null;
  if (!COLUMN_FIELDS.includes(obj.field)) return null;

  let mode: string | undefined;
  if (obj.mode !== undefined) {
    mode = resolveResponsive<string>(
      obj.mode,
      width,
      breakpoints,
      DEFAULT_MODES[obj.field] ?? "",
    );
  } else {
    mode = DEFAULT_MODES[obj.field];
  }
  return { field: obj.field, mode };
}

/** Resolve a row side: pick the array at this width, then resolve each entry. */
export function resolveRowSide(
  side: RowSide | undefined,
  width: number,
  breakpoints: Required<BreakpointConfig>,
): ResolvedEntry[] {
  if (side === undefined) return [];
  const entries = resolveResponsive<ColumnEntry[]>(
    side as Responsive<ColumnEntry[]>,
    width,
    breakpoints,
    [],
  );
  if (!Array.isArray(entries)) return [];
  return entries
    .map((e) => resolveEntry(e, width, breakpoints))
    .filter((e): e is ResolvedEntry => e !== null);
}

function resolveRow(
  row: RowConfig | undefined,
  width: number,
  breakpoints: Required<BreakpointConfig>,
): ResolvedRow {
  return {
    left: resolveRowSide(row?.left, width, breakpoints),
    right: resolveRowSide(row?.right, width, breakpoints),
  };
}

/**
 * Default picker layout — grows with terminal width. Cells that only spell out
 * or repeat what the row already says give way to the branch and the summary:
 * the status word and agent name are full from `lg`, the version and the
 * project's parent path show from `xl`.
 */
const DEFAULT_COLUMNS: ColumnsConfig = {
  row1: {
    left: [
      "index",
      { field: "status", mode: { default: "icon", sm: "short", lg: "full" } },
      { field: "project", mode: { default: "dirname", xl: "full" } },
    ],
    right: {
      default: ["pane"],
      xs: [{ field: "agent", mode: "short" }, "pane"],
      sm: [{ field: "agent", mode: "short" }, "pane", "time"],
      lg: [{ field: "agent", mode: "full" }, "pane", "time"],
      xl: [{ field: "agent", mode: "full" }, "version", "pane", "time"],
    },
  },
  // Row 2 renders only when some field has data (see `rowHasContent`), so
  // sessions with nothing to subtitle stay single-line. `pr` is right-aligned
  // branch metadata; the summary cell shrinks (see SessionItem) so long text
  // truncates instead of pushing the PR ids off-screen. The `PR ` prefix is
  // dropped (`short`) below the `lg` breakpoint to save room on smaller
  // screens; inline collapse drops it too (see `flattenToRow1`), where the
  // column header's `pr` label already says what the bare colored `#id` is.
  row2: {
    left: ["summary"],
    right: [{ field: "pr", mode: { default: "short", lg: "full" } }],
  },
};

/**
 * Default sidebar layout — narrow, identity-first. Row 1 carries the
 * session-level metadata that must survive the `p` toggle and the
 * no-prompt collapse: PR rides row 1 (in `short` mode — the `PR ` prefix
 * is too wide for a 30-col rail) next to the agent code. Row 2 is the
 * per-turn activity line (summary + time); the pane target is dropped from
 * the defaults since selection, not the address, drives navigation —
 * restorable via `sidebar.columns`.
 */
export const SIDEBAR_DEFAULT_COLUMNS: ColumnsConfig = {
  row1: {
    // `window` is opt-in, not a default: on the 30-col rail it takes 3
    // columns plus a gap (more with a 3-digit or larger index), so
    // prompts and branch names that otherwise fit get clipped. The
    // numeric sort stays on
    // either way; users who want the column add it under
    // `sidebar.columns`, last on the right side of the row.
    left: ["index", "status", "project"],
    right: ["pr:short", "agent:short"],
  },
  row2: {
    left: ["summary"],
    right: ["time"],
  },
};

/** Merge user overrides onto a base layout, row-by-row. */
function mergeColumns(
  base: ColumnsConfig,
  user?: ColumnsConfig,
): ColumnsConfig {
  if (!user) return base;
  return {
    row1: { ...base.row1, ...user.row1 },
    row2: { ...base.row2, ...user.row2 },
  };
}

function resolveWithBase(
  base: ColumnsConfig,
  width: number,
  user?: ColumnsConfig,
  breakpoints?: BreakpointConfig,
): ResolvedColumns {
  const bp: Required<BreakpointConfig> = {
    ...DEFAULT_BREAKPOINTS,
    ...breakpoints,
  };
  const merged = mergeColumns(base, user);
  return {
    row1: resolveRow(merged.row1, width, bp),
    row2: resolveRow(merged.row2, width, bp),
  };
}

export function resolveColumns(
  width: number,
  user?: ColumnsConfig,
  breakpoints?: BreakpointConfig,
): ResolvedColumns {
  return resolveWithBase(DEFAULT_COLUMNS, width, user, breakpoints);
}

/** Sidebar uses its own narrower defaults; user overrides via `prefs.sidebar.columns`. */
export function resolveSidebarColumns(
  width: number,
  user?: ColumnsConfig,
  breakpoints?: BreakpointConfig,
): ResolvedColumns {
  return resolveWithBase(SIDEBAR_DEFAULT_COLUMNS, width, user, breakpoints);
}

/** Dispatch to picker or sidebar resolver based on mode. */
export function resolveLayout(
  sidebar: boolean,
  width: number,
  user?: ColumnsConfig,
  breakpoints?: BreakpointConfig,
): ResolvedColumns {
  return sidebar
    ? resolveSidebarColumns(width, user, breakpoints)
    : resolveColumns(width, user, breakpoints);
}

/**
 * Drop the per-turn text entirely (the `off` prompt mode): row 2 is dropped
 * wholesale (density is the point of turning it off, so the PR cell goes
 * too), and a flexible text cell placed on row 1 by a custom layout is
 * stripped as well.
 *
 * BOTH flexible cells go, not just `prompt`: `summary` falls back to the
 * prompt, so leaving it behind would keep showing the very text the toggle
 * was pressed to hide.
 */
export function stripPrompt(cols: ResolvedColumns): ResolvedColumns {
  // Both flexible text cells go: `summary` falls back to the prompt, so
  // leaving it behind would keep showing the very text the toggle turned off.
  const drop = (entries: ResolvedEntry[]) =>
    entries.filter((e) => !isFlexTextField(e.field));
  return {
    row1: { left: drop(cols.row1.left), right: drop(cols.row1.right) },
    row2: { left: [], right: [] },
  };
}

/**
 * Collapse row 2 onto row 1 for single-line (`inline`) display: every row-2
 * entry joins the end of the matching row-1 side, and row 2 is emptied. The
 * prompt cell flexes to fill row 1's middle gap (see SessionItem's
 * `flexOnRow` handling), so the per-turn subtitle rides the identity line
 * instead of earning its own row.
 */
function flattenToRow1(cols: ResolvedColumns): ResolvedColumns {
  // `pr` (row 2's trailing metadata) heads the right side, ahead of `agent`,
  // where the list pins it to one width (`sizePrColumn`) so it is a column
  // the header can label. After `project` it read as branch metadata, but
  // that cell's width varies per row, so the `#id` drifted with it and no
  // label could sit over it honestly. Row 2's other trailing metadata (a
  // custom layout's) still tucks in after `project`. The prompt becomes the
  // flexible filler at the end of the left side. A field already on row 1 is
  // dropped so nothing is doubled.
  const present = new Set(
    [...cols.row1.left, ...cols.row1.right].map((e) => e.field),
  );
  // The collapsed row can hold ONE flexible text cell: they share a single
  // budget, and a second one leaves both too narrow to read. So the slot is
  // claimed once and every later flex field is dropped, whichever name it
  // goes by. That covers both ways a second one arrives: row 1 already
  // carrying one (a custom `row1.left: [prompt]` against the default
  // `row2.left: [summary]` is two names for the same filler), and row 2
  // carrying two of its own (`row2.left: [summary, prompt]`).
  //
  // Stateful, so the order here has to match the assembly order below: `meta`
  // is filtered first and lands first, ahead of `prompt`.
  let flexTaken = rowHasFlexText(cols.row1);
  const fresh = (entries: ResolvedEntry[]) =>
    entries.filter((e) => {
      if (!isFlexTextField(e.field)) return !present.has(e.field);
      if (flexTaken) return false;
      flexTaken = true;
      return true;
    });
  const trailing = fresh(cols.row2.right);
  const pr = trailing.filter((e) => e.field === "pr");
  const meta = trailing.filter((e) => e.field !== "pr");
  const prompt = fresh(cols.row2.left);
  const projectIdx = cols.row1.left.findIndex((e) => e.field === "project");
  const left =
    projectIdx === -1
      ? [...cols.row1.left, ...meta, ...prompt]
      : [
          ...cols.row1.left.slice(0, projectIdx + 1),
          ...meta,
          ...cols.row1.left.slice(projectIdx + 1),
          ...prompt,
        ];
  // The single line has no room for the `PR ` prefix, and the header's `pr`
  // label says what a bare colored `#id` is, so force `pr` to short.
  const shortenPr = (entries: ResolvedEntry[]): ResolvedEntry[] =>
    entries.map((e) => (e.field === "pr" ? { ...e, mode: "short" } : e));
  return {
    row1: {
      left: shortenPr(left),
      right: shortenPr([...pr, ...cols.row1.right]),
    },
    row2: { left: [], right: [] },
  };
}

/** Widest a list-sized `pr` column grows; a longer badge truncates. */
export const PR_COLUMN_MAX = 12;

/**
 * Pin row 1's right-side `pr` cell to one width for the whole list.
 *
 * A badge is a different width on every row (`#7`, `#206 ~`, `#49 #51`, or
 * nothing), and on the right side every cell left of it moves with it. Sized
 * once here, to the widest badge any row draws, the column and the cells
 * beside it line up on every row, and the column header can label it. With
 * no PR on any row the cell is dropped, rather than reserving a blank column
 * the prompt could have used.
 *
 * Row 1's right side only: that is where a fixed width anchors the cell. A
 * `pr` on the left, after the intrinsic `project`, drifts either way.
 */
export function sizePrColumn(
  cols: ResolvedColumns,
  width: number,
): ResolvedColumns {
  if (!cols.row1.right.some((e) => e.field === "pr")) return cols;
  const right = width
    ? cols.row1.right.map((e) => (e.field === "pr" ? { ...e, width } : e))
    : cols.row1.right.filter((e) => e.field !== "pr");
  return { ...cols, row1: { ...cols.row1, right } };
}

/** The width {@link sizePrColumn} needs to fit every one of `sessions`'
 *  badges in `mode`, capped at {@link PR_COLUMN_MAX}. */
export function prColumnWidth(
  sessions: EnrichedSession[],
  mode: string | undefined,
): number {
  let widest = 0;
  for (const session of sessions)
    widest = Math.max(widest, displayWidth(prLabel(session, mode)));
  return Math.min(PR_COLUMN_MAX, widest);
}

/**
 * The width a window column needs to fit every one of `sessions`' window
 * indices as `:N`: 3 columns up to window 99, 4 up to 999, and wider past
 * that. A fixed 3 would clip a 3-digit index, so window 100 would read as
 * `:10`; capping at 4 would clip window 1234 the same way.
 */
export function windowColumnWidth(sessions: EnrichedSession[]): number {
  let widest = 3;
  for (const session of sessions) {
    const index = tmuxWindowIndex(session);
    if (index !== null) widest = Math.max(widest, 1 + String(index).length);
  }
  return widest;
}

/**
 * Pin the window column to one width for the whole list (see
 * {@link windowColumnWidth}), wherever the field is placed: the README
 * recommends the right side of the row, but `sidebar.columns` can put
 * it anywhere.
 */
export function sizeWindowColumn(
  cols: ResolvedColumns,
  width: number,
): ResolvedColumns {
  if (width <= 0) return cols;
  const hasWindow = (row: ResolvedRow): boolean =>
    [...row.left, ...row.right].some((e) => e.field === "window");
  if (!hasWindow(cols.row1) && !hasWindow(cols.row2)) return cols;
  // A width already set on the entry wins: the list only fills in the
  // width when the entry has none, so a configured width is never lost.
  const size = (row: ResolvedRow): ResolvedRow => ({
    ...row,
    left: row.left.map((e) =>
      e.field === "window" ? { ...e, width: e.width ?? width } : e,
    ),
    right: row.right.map((e) =>
      e.field === "window" ? { ...e, width: e.width ?? width } : e,
    ),
  });
  return { ...cols, row1: size(cols.row1), row2: size(cols.row2) };
}

/**
 * Apply the runtime prompt mode (cycled by the `p` key) to a resolved layout:
 * - `off`: strip the prompt and drop row 2.
 * - `inline`: flatten row 2 onto row 1 for a single line. The narrow sidebar
 *   cannot fit an inline prompt, so it falls back to the two-row layout.
 * - `row2`: leave the prompt on its own row (the resolved default already
 *   places it there).
 */
export function applyPromptDisplay(
  cols: ResolvedColumns,
  mode: PromptDisplay,
  sidebar: boolean,
): ResolvedColumns {
  if (mode === "off") return stripPrompt(cols);
  if (mode === "inline" && !sidebar) return flattenToRow1(cols);
  return cols;
}

/**
 * Claude logs store slash-command turns as XML-ish markup
 * (`<command-name>/clear</command-name><command-args>…</command-args>`),
 * local-command output wrapped in `<local-command-stdout>` (which can carry
 * ANSI escapes straight from the terminal), and background-task completions
 * wrapped in `<task-notification>` (only the `<summary>` inside is worth
 * showing; a notification with none is dropped rather than shown raw).
 * Reduce those to the text that reads as the user's intent.
 *
 * A `!` shell turn is a THIRD pair of shapes, not the local-command one:
 * Claude Code 2.1.x writes the command as `<bash-input>` and its result as
 * `<bash-stdout>…</bash-stdout><bash-stderr>…</bash-stderr>`, and reserves
 * `<local-command-stdout>` for built-ins like `/model`. The bash pair is
 * where raw escapes actually arrive, since the payload is a real command's
 * output. stdout wins over input when one text carries both, and stderr is
 * the fallback for a command that only complained; a turn with neither
 * reduces to "" so the row drops like the other empty shapes. `<bash-input>`
 * renders with its `!` restored, the shape Claude's own last-prompt records
 * use.
 *
 * ORDER IS THE POLICY, not a formality. `<task-notification>` is tested
 * FIRST because it is the outermost wrapper: its `<result>` carries an
 * agent's own prose, which can quote any of the tags below it. Tested last,
 * a notification that mentioned `<bash-stdout>` would be answered by the
 * bash branch reading the quote. Every other shape is a leaf, so among them
 * order is only the stdout-beats-input preference above.
 *
 * `stripTerminalNoise` is what makes an escape-carrying payload paintable;
 * its own comment carries the why.
 */
function stripCommandMarkup(text: string): string {
  const notification = text.match(
    /<task-notification>([\s\S]*?)<\/task-notification>/,
  );
  if (notification) {
    const summary = notification[1].match(/<summary>([\s\S]*?)<\/summary>/);
    return summary ? summary[1] : "";
  }
  const command = text.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (command) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
    return [command[1], args?.[1]].filter(Boolean).join(" ");
  }
  const stdout = text.match(
    /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/,
  );
  if (stdout) return stripTerminalNoise(stdout[1]);
  const bashOut = text.match(/<bash-stdout>([\s\S]*?)<\/bash-stdout>/);
  const bashErr = text.match(/<bash-stderr>([\s\S]*?)<\/bash-stderr>/);
  if (bashOut || bashErr)
    return (
      stripTerminalNoise(bashOut?.[1] ?? "") ||
      stripTerminalNoise(bashErr?.[1] ?? "")
    );
  const bashIn = text.match(/<bash-input>([\s\S]*?)<\/bash-input>/);
  if (bashIn) {
    const cmd = stripTerminalNoise(bashIn[1]);
    return cmd ? `! ${cmd}` : "";
  }
  return text;
}

/**
 * A relayed `[ccmux handoff]` message (see `daemon/handoff.ts`) is the
 * frozen provenance header, a blank line, then the payload a peer session
 * actually sent. Surface the payload, not the header, as the prompt.
 */
function stripHandoffHeader(text: string): string {
  if (!text.startsWith(HANDOFF_PREFIX)) return text;
  const separator = text.indexOf("\n\n");
  return separator === -1 ? "" : text.slice(separator + 2);
}

/**
 * The prompt as the subtitle renders it. Lives here (not SessionItem) so
 * `hasFieldData` can apply the same reduction: a prompt that normalizes
 * to "" (whitespace-only, empty-inner markup like a quiet
 * `<local-command-stdout></local-command-stdout>`, or a task notification
 * with no summary) must not earn row 2 a line it would render blank.
 *
 * The handoff header is stripped before whitespace is collapsed: its
 * header/payload boundary is a blank line, which collapsing would destroy.
 */
export function normalizePrompt(text: string): string {
  const payload = stripHandoffHeader(text.trim());
  return stripCommandMarkup(payload.replace(/\s+/g, " ").trim()).trim();
}

/**
 * PRs to render for a session's `pr` field. Background rows' authoritative
 * children (PRs the agent created) win; pane rows fall back to the
 * branch-derived `branchPRs` from the daemon's gh lookup.
 */
export function sessionPRs(session: EnrichedSession): BranchPR[] {
  const bg = (session.backgroundChildren ?? []).filter((c) => c.kind === "pr");
  if (bg.length > 0) return bg;
  return session.branchPRs ?? [];
}

/** PR-state color bucket for the `pr` cell. `null` means the PR carries no
 * review/CI state (background-agent PRs), so the caller keeps the neutral
 * color rather than picking a traffic-light hue. */
export type PRColorState = "red" | "green" | "yellow";

export function prColorOf(pr: BranchPR): PRColorState | null {
  // Background-agent PRs have neither field → neutral. (gh-resolved PRs
  // always carry both, even if null, so `undefined` distinguishes them.)
  if (pr.reviewDecision === undefined && pr.ciStatus === undefined) return null;
  if (pr.ciStatus === "failing" || pr.reviewDecision === "CHANGES_REQUESTED")
    return "red";
  if (pr.reviewDecision === "APPROVED") return "green";
  // Open: review-required, no decision, pending, passing-but-unapproved, or
  // no CI configured. Strict green means only an explicit APPROVAL is green.
  return "yellow";
}

/**
 * One color for a session's PR cell. Folds multiple PRs on a branch by
 * worst-color (red > yellow > green) so a branch with any blocked PR is
 * never painted green. Returns `null` when no PR carries state, leaving the
 * cell its neutral (mauve) color.
 */
export function prColorState(session: EnrichedSession): PRColorState | null {
  let sawState = false;
  let sawYellow = false;
  for (const pr of sessionPRs(session)) {
    const c = prColorOf(pr);
    if (c === null) continue;
    sawState = true;
    if (c === "red") return "red";
    if (c === "yellow") sawYellow = true;
  }
  if (!sawState) return null;
  return sawYellow ? "yellow" : "green";
}

/**
 * Rendered label for the `pr` cell. Full mode (default): "PR #25" /
 * "PR #49 #51". Short mode drops the prefix ("#25") for narrow layouts
 * like the sidebar, where the state color alone marks it as a PR.
 */
export function prLabel(session: EnrichedSession, mode?: string): string {
  const prs = sessionPRs(session);
  if (prs.length === 0) return "";
  const ids = prs.map((p) => `#${p.id}${p.stale ? " ~" : ""}`).join(" ");
  return mode === "short" ? ids : `PR ${ids}`;
}

/**
 * Whether a single field has displayable data on this session.
 *
 * Nothing here knows about the wrapped prompt block: a row that would only
 * repeat the block's own text drops the cell from its LAYOUT instead (see
 * `withoutFlexText` and SessionList's per-row choice), so both the measured
 * height and the drawn row read one object rather than agreeing by hand.
 */
export function hasFieldData(
  session: EnrichedSession,
  field: ColumnField,
): boolean {
  switch (field) {
    case "index":
      return true;
    case "status":
      return true;
    case "project":
      return !!(session.paneCwd ?? session.cwd);
    case "agent":
      return !!session.agentType;
    case "version":
      return !!session.version;
    case "pane":
      return !!session.tmuxTarget;
    case "window":
      return tmuxWindowIndex(session) !== null;
    case "time":
      return !!(session.lastUserInputAt ?? session.lastActivityAt);
    case "prompt":
      return !!session.lastPrompt && normalizePrompt(session.lastPrompt) !== "";
    case "cwd":
      return !!(session.paneCwd ?? session.cwd);
    case "branch":
      return !!session.gitBranch;
    case "pr":
      return sessionPRs(session).length > 0;
    case "summary":
      // The cell falls back to the prompt, so it has data whenever either
      // does. The daemon ships `summary` already normalized; `!= null` also
      // covers a daemon too old to ship it at all, whose `undefined` means
      // no summary rather than one this cell should try to render.
      return session.summary != null || hasFieldData(session, "prompt");
  }
}

/**
 * Whether row 2 earns its line for a session. `time` is excluded from the
 * check: it annotates content rather than being content, so a session
 * whose row 2 would hold nothing but a timestamp collapses to one line.
 * When another field has data, time still renders alongside it.
 */
export function rowHasContent(
  session: EnrichedSession,
  row: ResolvedRow,
): boolean {
  const counts = (e: ResolvedEntry) =>
    e.field !== "time" && hasFieldData(session, e.field);
  return row.left.some(counts) || row.right.some(counts);
}

/**
 * Fields that flex to fill their row rather than occupying a fixed width:
 * free text of unbounded length, truncated to whatever the row has left.
 * They share one budget, so a row should carry at most one of them.
 */
export function isFlexTextField(field: ColumnField): boolean {
  return field === "prompt" || field === "summary";
}

/** Whether a flexible text cell lands on this resolved row (either side). */
export function rowHasFlexText(row: ResolvedRow): boolean {
  return (
    row.left.some((e) => isFlexTextField(e.field)) ||
    row.right.some((e) => isFlexTextField(e.field))
  );
}

/**
 * Drop every `prompt` cell from both rows, leaving the rest of each row
 * intact, `summary` included. Unlike `stripPrompt`, which also clears row 2
 * wholesale because `promptDisplay: "off"` means "no per-turn text anywhere,
 * collapse the row".
 *
 * Used when the wrapped prompt block is DRAWN and the row has a real summary
 * to keep: the block IS the prompt, so a `prompt` column alongside it would
 * print the same text twice, while the summary is different text and earns
 * its place on the identity line. A row whose agent wrote no summary takes
 * `withoutFlexText` instead, since its `summary` cell could only fall back to
 * the block's own text. SessionList picks between the two per session.
 *
 * Whenever the block yields entirely (a search is active, `promptDisplay:
 * "off"`, or a rail too narrow for a readable block), neither applies and the
 * one-line cell comes back.
 */
export function withoutPrompt(cols: ResolvedColumns): ResolvedColumns {
  return withoutFields(cols, (field) => field === "prompt");
}

/**
 * Drop BOTH flexible text cells from both rows: the `prompt` the block
 * replaces and the `summary` that would fall back to it.
 *
 * The per-ROW half of the block's yield rule, chosen per session by
 * SessionList: a row whose agent wrote no summary has a `summary` cell that
 * can only print the block's own text, so that row lays out without it. A row
 * whose agent DID write one keeps `withoutPrompt`'s layout, summary on the
 * identity line and the block below.
 */
export function withoutFlexText(cols: ResolvedColumns): ResolvedColumns {
  return withoutFields(cols, isFlexTextField);
}

function withoutFields(
  cols: ResolvedColumns,
  drop: (field: ColumnField) => boolean,
): ResolvedColumns {
  const keep = (entries: ResolvedEntry[]) =>
    entries.filter((e) => !drop(e.field));
  return {
    row1: { left: keep(cols.row1.left), right: keep(cols.row1.right) },
    row2: { left: keep(cols.row2.left), right: keep(cols.row2.right) },
  };
}

/** Columns the wrapped prompt block is inset from the row's left edge, so it
 *  reads as belonging to the row above rather than as a row of its own. */
export const PROMPT_BLOCK_INDENT = 2;

/**
 * One shared array for every row that has no block, so a row whose block is
 * off never re-keys the `<For>` that draws it on an identity-only change.
 */
export const EMPTY_PROMPT_BLOCK: string[] = [];

/**
 * Narrowest block worth drawing. Below this the wrap is more hyphen-less
 * word fragment than prose, so the caller drops the block and lets the
 * one-line `prompt` cell have the row instead.
 */
export const PROMPT_BLOCK_MIN_WIDTH = 8;

/**
 * Usable width for the wrapped prompt block at a given row width.
 *
 * Shared so the wrap and the box it is drawn in cannot be computed from two
 * different ideas of the geometry — a disagreement here is an off-by-one in
 * the row height, which the scroll math would then carry into every row
 * below it.
 *
 * Reports the REAL width, which on a very narrow rail can be tiny or even
 * negative; clamping it up would wrap to a width wider than the box it is
 * drawn in. Callers compare against {@link PROMPT_BLOCK_MIN_WIDTH} and skip
 * the block entirely rather than draw one that cannot fit.
 */
export function promptBlockWidth(totalWidth: number): number {
  const PADDING = 2; // the item's own paddingLeft + paddingRight
  const SCROLLBAR = 3; // the scrollbox gutter the terminal width hides
  return totalWidth - PADDING - PROMPT_BLOCK_INDENT - SCROLLBAR;
}

/** Max rendered width of an attention label before it is ellipsized. */
export const ATTENTION_LABEL_MAX = 12;

/**
 * The row-1 attention label for a session (pending tool name, "Plan",
 * "Permission", "Question"), or null when the row needs no attention marker.
 * Pure and layout-owned so the shared column budget can reserve its width;
 * the theme-dependent color stays in SessionItem (`getAttentionColor`).
 */
export function getAttentionLabel(session: EnrichedSession): string | null {
  if (session.pendingTool) return session.pendingTool;
  if (session.inPlanMode || session.attentionType === "plan_approval") {
    return "Plan";
  }
  if (session.status !== "waiting") return null;
  if (session.attentionType === "permission") return "Permission";
  if (session.attentionType === "question") return "Question";
  return null;
}

/**
 * The row-1 "N Agent" subagent-count label, or null when it should not show.
 * Hidden while a tool/plan attention marker is up (that takes the slot), and
 * only present when the session has live subagents.
 */
export function subagentCountLabel(session: EnrichedSession): string | null {
  if (
    !session.pendingTool &&
    !session.inPlanMode &&
    session.subagents &&
    session.subagents.length > 0
  ) {
    return `${session.subagents.length} Agent`;
  }
  return null;
}

/**
 * The glyph a row wears while a handoff is queued for it. One column, and the
 * same mark the pick-target banner leads with, so the thing being aimed and
 * the row waiting for it read as one feature.
 */
export const HANDOFF_BADGE = "⇄";

/**
 * The handoff badge for a session, or null when nothing is queued for it.
 *
 * Driven straight off `pendingHandoff`, which the daemon puts on the row while
 * a handoff waits for it to go idle and takes off again when it is delivered
 * or expires. There is no client-side timer: the badge appears and clears with
 * the SSE update that changed the fact.
 */
export function handoffBadge(session: EnrichedSession): string | null {
  return session.pendingHandoff ? HANDOFF_BADGE : null;
}

/**
 * Rendered width of row 1's trailing labels (attention + subagent count +
 * handoff badge) for a session. Consumed per-row (see `attentionWidth` in
 * SessionItem): each row reserves a cell sized to exactly its own labels, so an
 * unlabeled row reserves nothing and its prompt runs to the right-side
 * metadata, while a labeled row's prompt/project budgets subtract this width so
 * the `…` truncation lands just before the label. Right-side column alignment
 * is preserved by those columns' fixed widths, not by a uniform trailing cell.
 * Sidebar collapses the attention label to a single "!" and hides the subagent
 * count; the badge is one column either way and survives both.
 */
export function trailingLabelsWidth(
  session: EnrichedSession,
  sidebar: boolean,
): number {
  const attn = getAttentionLabel(session);
  const badge = handoffBadge(session);
  const badgeW = badge ? displayWidth(badge) : 0;
  const attnW = attn
    ? sidebar
      ? 1
      : Math.min(displayWidth(attn), ATTENTION_LABEL_MAX)
    : 0;
  const sub = sidebar ? null : subagentCountLabel(session);
  const subW = sub ? displayWidth(sub) : 0;
  // Summed over the labels this row actually draws, plus the box's one-column
  // gap between each adjacent pair. Kept as a fold rather than a pair of
  // hand-written gap terms, which is where a third label would have gone wrong.
  const widths = [attnW, subW, badgeW].filter((w) => w > 0);
  return widths.reduce((a, b) => a + b, 0) + Math.max(0, widths.length - 1);
}

/** Split cwd parts plus branch state, fed to {@link fitProjectCell}. */
export interface ProjectCellInput {
  /** Path prefix (e.g. "epilande/"); pass "" in compact/dirname mode. */
  prefix: string;
  dirname: string;
  branch: string | null;
  isWorktree: boolean;
  /**
   * The prefix carries repo identity rather than path context (a worktree
   * row's `<repo>/<worktree>`), so it outranks the dirname when the cell has
   * to shrink. Path prefixes keep the default order (prefix first).
   */
  repoPrefix?: boolean;
}

/** Display strings for the project cell after fitting to a width budget. */
export interface ProjectCellDisplay {
  prefix: string;
  dirname: string;
  /** ":"-prefixed branch (with the `…`/`+` conventions), or "" when no branch. */
  branchLabel: string;
}

/**
 * The `:branch` label with the existing conventions: capped at `maxBranchLen`
 * COLUMNS with a trailing `…`, worktree `+` appended. Every budget in this
 * pipeline is a column count, so a branch of wide glyphs is capped by what it
 * draws rather than by how many code units it happens to spend. The mark is
 * the ellipsis every other cut uses: `~` means "stale" on the PR badge and
 * the strip's counts.
 */
function branchLabelFor(
  branch: string,
  isWorktree: boolean,
  maxBranchLen: number,
): string {
  const shown =
    displayWidth(branch) > maxBranchLen
      ? sliceToWidth(branch, maxBranchLen - 1) + "…"
      : branch;
  return ":" + shown + (isWorktree ? "+" : "");
}

/** Narrowest budget that could still render a label: ":" + one column of
 *  branch + "…" + the worktree "+". Anything less and `shortenBranchLabel`
 *  returns "" outright; at or above it the label still drops when the branch
 *  has no grapheme narrow enough to fill that one column. */
function minBranchLabelWidth(isWorktree: boolean): number {
  return 3 + (isWorktree ? 1 : 0);
}

/**
 * Shorten a branch label to `avail` columns using the `…` marker; "" if too
 * tight. "Too tight" counts the worktree `+` as well as the ":" and one
 * usable column, because a label that keeps a one-column body plus both
 * markers would come back WIDER than the room it was given, and on a worktree
 * row that single overspent column is enough to push the repo out of the cell.
 *
 * A body that comes back empty drops the whole label. The one usable column
 * can hold no part of a wide-glyph branch (a CJK or emoji grapheme needs two),
 * and `:…` names no branch while still charging two columns the row would
 * rather spend on identity.
 */
function shortenBranchLabel(
  branch: string,
  isWorktree: boolean,
  avail: number,
): string {
  const wt = isWorktree ? "+" : "";
  if (avail < minBranchLabelWidth(isWorktree)) return "";
  const bodyWidth = Math.max(1, avail - 1 /* colon */ - 1 /* … */ - wt.length);
  if (displayWidth(branch) <= bodyWidth) return ":" + branch + wt;
  const body = sliceToWidth(branch, bodyWidth);
  if (!body) return "";
  return ":" + body + "…" + wt;
}

/** Fit the prefix into `avail` columns; dropped entirely under 2 usable ones. */
function fitPrefix(prefix: string, avail: number): string {
  if (avail < 2) return "";
  return displayWidth(prefix) > avail ? truncateText(prefix, avail) : prefix;
}

/** The dirname is the cell's last identifiable part, so it holds this many
 *  columns even when the budget says otherwise. */
const DIRNAME_FLOOR = 5;
/** Floor for a dirname that shares the cell with a repo prefix: the repo is
 *  the identity there, so the worktree name gives up more before the repo
 *  gives up anything. */
const WORKTREE_NAME_FLOOR = 3;

/** Fit the dirname into `avail` columns, never below `floor` (the caller
 *  absorbs the overflow elsewhere). */
function fitDirname(
  dirname: string,
  avail: number,
  floor = DIRNAME_FLOOR,
): string {
  if (displayWidth(dirname) <= avail) return dirname;
  return truncateText(dirname, Math.max(floor, avail));
}

/**
 * Fit the project (path:branch) cell into `budget` COLUMNS, never silently
 * clipping: any shortening shows `…`, and a cell shows at most ONE. Shrink
 * order matches the design: prefix first (drop it under 2 usable columns),
 * then the dirname (kept to a small floor), then the branch as a last resort.
 * When that order would cut the path AND the branch (`alpha/fi…:fix-a-r…`),
 * the cell keeps its identity whole and cuts only the branch, or, with no
 * room for both, drops the branch and fits the path alone.
 *
 * Every budget here is measured with `displayWidth`, not `.length`: the parts
 * are cut by `truncateText`/`sliceToWidth`, which are column-true, so counting
 * the leftovers in code units would let a wide-glyph dirname (or an emoji in a
 * branch name) buy room the terminal never gives it back.
 *
 * A `repoPrefix` cell (a worktree's `<repo>/<worktree>`) reverses the first
 * two, since the repo a worktree belongs to is worth more than the tail of
 * its own directory name, and it renders the repo all-or-nothing. A
 * *truncated* repo is the worst of both: `claude-t…work…` names no repo and
 * swallows the `/` that made the pair read as a path, while still charging
 * for the characters. So the repo is either shown whole or dropped, and the
 * worktree name takes the freed space back at its normal floor. That also
 * keeps the cell inside `budget`: sizing a truncated prefix against a
 * floored dirname and then re-floating the dirname made the two steps
 * disagree and overflow into the neighbouring column.
 *
 * The branch yields before identity does on those cells: `maxBranchLen` alone
 * let a long branch spell itself out while the repo dropped and the worktree
 * name fell to a stub, which is backwards for a row whose whole purpose is
 * saying which tree it is.
 */
export function fitProjectCell(
  input: ProjectCellInput,
  budget: number,
  maxBranchLen: number,
): ProjectCellDisplay {
  return oneMark(
    input,
    budget,
    maxBranchLen,
    shrinkProjectCell(input, budget, maxBranchLen),
  );
}

/** The shrink cascade `fitProjectCell` describes, before `oneMark`. */
function shrinkProjectCell(
  input: ProjectCellInput,
  budget: number,
  maxBranchLen: number,
): ProjectCellDisplay {
  const { prefix, dirname, branch, isWorktree, repoPrefix } = input;
  const prefixWidth = displayWidth(prefix);
  const dirnameWidth = displayWidth(dirname);
  let branchLabel = branch
    ? branchLabelFor(branch, isWorktree, maxBranchLen)
    : "";

  if (branch && repoPrefix) {
    // Reserve what `<repo>/<worktree>` needs to stay a label (the repo whole,
    // the worktree name at its floor) before the branch claims the rest.
    //
    // Only when the cell can pay for BOTH, though. Below that the repo is
    // dropping whatever the branch does, so squeezing the branch buys
    // nothing; and buying the repo by dropping the branch outright makes the
    // branch blink out of existence as the terminal *widens* into the band
    // where the repo starts fitting.
    const identityReserve =
      prefixWidth + Math.min(dirnameWidth, WORKTREE_NAME_FLOOR);
    const minBranch = minBranchLabelWidth(isWorktree);
    if (
      identityReserve + minBranch <= budget &&
      displayWidth(branchLabel) > budget - identityReserve
    ) {
      branchLabel = shortenBranchLabel(
        branch,
        isWorktree,
        budget - identityReserve,
      );
    }
  }

  // What the path parts get to share once the branch label has its width.
  const pathBudget = budget - displayWidth(branchLabel);

  if (prefixWidth + dirnameWidth <= pathBudget) {
    return { prefix, dirname, branchLabel };
  }

  let outPrefix = prefix;
  let outDirname = dirname;

  if (repoPrefix) {
    // 1. Shrink the worktree name first, keeping the repo whole.
    outDirname = fitDirname(
      dirname,
      pathBudget - prefixWidth,
      WORKTREE_NAME_FLOOR,
    );
    if (prefixWidth + displayWidth(outDirname) > pathBudget) {
      // 2. Even at its floor the pair doesn't fit: drop the repo whole (never
      //    a stub) and give the worktree name the entire path budget back.
      outPrefix = "";
      outDirname = fitDirname(dirname, pathBudget);
    }
  } else {
    // 1. Shrink the prefix first: give it what's left after dirname+branch.
    outPrefix = fitPrefix(prefix, pathBudget - dirnameWidth);
    // 2. Then the dirname, kept to a small floor so it stays identifiable.
    outDirname = fitDirname(dirname, pathBudget - displayWidth(outPrefix));
  }
  if (displayWidth(outPrefix) + displayWidth(outDirname) <= pathBudget) {
    return { prefix: outPrefix, dirname: outDirname, branchLabel };
  }

  // 3. Last resort: shorten the branch further.
  if (branch) {
    const availForBranch =
      budget - displayWidth(outPrefix) - displayWidth(outDirname);
    branchLabel = shortenBranchLabel(branch, isWorktree, availForBranch);
  }
  return { prefix: outPrefix, dirname: outDirname, branchLabel };
}

/**
 * Hold a fitted project cell to one truncation mark. The path parts carry at
 * most one between them (a plain prefix is cut only while the dirname stays
 * whole, and a repo prefix is never cut), so the only way to two is a cut
 * path beside a cut branch. Then the branch alone takes the cut beside a
 * whole identity: the repo and worktree name when they leave room for its
 * narrowest label, else the name alone (the repo goes before the branch
 * does, so a widening terminal never trades the branch for the repo). Next
 * the name takes the cut beside a whole branch, the shape a narrower cell
 * already draws (`workt…:fix-me+`). With no room even for that, the name
 * takes the whole cell.
 */
function oneMark(
  input: ProjectCellInput,
  budget: number,
  maxBranchLen: number,
  fitted: ProjectCellDisplay,
): ProjectCellDisplay {
  const { prefix, dirname, branch, isWorktree, repoPrefix } = input;
  const pathCut =
    (fitted.prefix !== prefix && fitted.prefix !== "") ||
    fitted.dirname !== dirname;
  const branchCut = fitted.branchLabel.includes("…");
  if (!branch || !pathCut || !branchCut) return fitted;
  for (const keep of repoPrefix ? [prefix, ""] : [""]) {
    const rest = budget - displayWidth(keep) - displayWidth(dirname);
    const branchLabel = shortenBranchLabel(branch, isWorktree, rest);
    if (branchLabel) return { prefix: keep, dirname, branchLabel };
  }
  // Without this the branch blinks out as the cell widens: the repo's
  // reserve starts cutting it (and the name) a few columns before the whole
  // name leaves room beside it, and the narrower cell showed it whole. Only
  // a branch within its cap, so the name's mark stays the cell's one.
  if (displayWidth(branch) <= maxBranchLen) {
    const branchLabel = branchLabelFor(branch, isWorktree, maxBranchLen);
    for (const keep of repoPrefix ? [prefix, ""] : [""]) {
      const rest = budget - displayWidth(keep) - displayWidth(branchLabel);
      if (rest >= (keep ? WORKTREE_NAME_FLOOR : DIRNAME_FLOOR))
        return {
          prefix: keep,
          dirname: truncateText(dirname, rest),
          branchLabel,
        };
    }
  }
  return { prefix: "", dirname: fitDirname(dirname, budget), branchLabel: "" };
}

/** Width allocated to a resolved entry on a "right side" (right-aligned column). */
export function entryRightWidth(
  entry: ResolvedEntry,
  iconStyle?: IconStyle,
): number {
  if (entry.width !== undefined) return entry.width;
  switch (entry.field) {
    case "status": {
      // The badges draw `<glyph> <label>`, the label padded to 7 in full mode
      // and cut to 4 in short mode.
      const glyph = statusIconWidth(iconStyle);
      return entry.mode === "full"
        ? glyph + 8
        : entry.mode === "short"
          ? glyph + 5
          : glyph;
    }
    case "agent":
      return entry.mode === "short" ? 2 : 8;
    case "version":
      return 10;
    case "pane":
      return PANE_WIDTH;
    case "window":
      return 3;
    case "time":
      return 4;
    case "index":
      return 1;
    default:
      return 0; // text fields right-align with intrinsic width
  }
}

/**
 * Width to indent row 2 left so its content aligns under row 1's project column.
 * Sums fixed widths of row 1 left entries that come before "project", plus
 * inter-entry gaps. If row 1 has no project entry, return 0 (no auto-indent).
 */
export function row2LeadingIndent(
  row1Left: ResolvedEntry[],
  iconStyle: IconStyle | undefined,
): number {
  const projectIdx = row1Left.findIndex((e) => e.field === "project");
  if (projectIdx <= 0) return 0;
  const preProject = row1Left.slice(0, projectIdx);
  const sumWidths = preProject.reduce(
    (acc, e) => acc + entryRightWidth(e, iconStyle),
    0,
  );
  return sumWidths + (preProject.length - 1);
}

/** Columns a row's width loses before any cell: the item's own padding on
 *  each side, and the list's scrollbar, which the terminal width hides. */
export const ROW_INSET = 3;

/** The `pane` cell's width when the row has room for it. */
const PANE_WIDTH = 12;

/**
 * Columns left on a row for its project, free-width and flexible text, after
 * the fixed cells, the trailing labels, row 2's indent and every gap. Negative
 * when the fixed cells alone overflow.
 */
export function rowRoom(
  cols: ResolvedColumns,
  rowIndex: 1 | 2,
  session: EnrichedSession,
  width: number,
  sidebar: boolean,
  iconStyle?: IconStyle,
): number {
  const row = rowIndex === 1 ? cols.row1 : cols.row2;
  let room = width - ROW_INSET;
  for (const entry of [...row.left, ...row.right]) {
    if (entry.field === "project" || isFreeText(entry.field)) continue;
    const cell =
      entry.field === "pr" && entry.width === undefined
        ? displayWidth(prLabel(session, entry.mode))
        : entryRightWidth(entry, iconStyle);
    // Row 1 draws an empty cell, so its gap still counts; row 2 drops it.
    if (cell > 0 || rowIndex === 1) room -= cell + 1;
  }
  if (rowIndex === 1) {
    const labels = trailingLabelsWidth(session, sidebar);
    return labels > 0 ? room - labels - 1 : room;
  }
  const indent = row2LeadingIndent(cols.row1.left, iconStyle);
  return indent > 0 ? room - indent - 1 : room;
}

/** Cells with no fixed width: what the row's room is split between. */
function isFreeText(field: ColumnField): boolean {
  return isFlexTextField(field) || field === "cwd" || field === "branch";
}

/**
 * Narrow the `agent` and `pane` cells when the fixed cells overflow a row, so
 * a target is shortened to what is drawn rather than clipped by the edge: a
 * clipped `ccmux:1.5` reads as `ccmux:1`, a different place. The blank columns
 * go first, then the agent's name for its short code, and only then part of
 * the target.
 *
 * `sessions` are the rows that share the columns. They all get the widths the
 * tightest of them needs, so the cells line up. Returns `cols` itself when
 * nothing overflows, which is always the case for a layout already sized.
 */
export function sizePaneCells(
  cols: ResolvedColumns,
  sessions: EnrichedSession[],
  width: number,
  sidebar: boolean,
  iconStyle?: IconStyle,
): ResolvedColumns {
  const widest = (text: (s: EnrichedSession) => string) =>
    Math.max(0, ...sessions.map((s) => displayWidth(text(s))));
  const fit = (row: ResolvedRow, rowIndex: 1 | 2): ResolvedRow => {
    const cells = [...row.left, ...row.right];
    const pane = cells.find((e) => e.field === "pane");
    if (!pane || sessions.length === 0) return row;
    // Each text cell after the first takes a gap `rowRoom` doesn't count.
    const textCells = cells.filter(
      (e) => e.field === "project" || isFreeText(e.field),
    ).length;
    const over =
      Math.max(0, textCells - 1) -
      Math.min(
        ...sessions.map((s) =>
          rowRoom(cols, rowIndex, s, width, sidebar, iconStyle),
        ),
      );
    if (over <= 0) return row;
    const paneWidth = entryRightWidth(pane);
    const agent = cells.find((e) => e.field === "agent" && e.mode !== "short");
    const agentWidth = agent ? entryRightWidth(agent) : 0;
    const agentBlank = Math.max(
      0,
      agentWidth - widest((s) => getAgentDisplayName(s.agentType)),
    );
    const paneBlank = Math.max(
      0,
      paneWidth - widest((s) => s.tmuxTarget ?? ""),
    );
    let sizedAgent = agent;
    let freed = 0;
    if (agent && over > agentBlank + paneBlank) {
      sizedAgent = { field: "agent", mode: "short" };
      freed = agentWidth - entryRightWidth(sizedAgent);
    } else if (agent && agentBlank > 0) {
      freed = Math.min(agentBlank, over);
      sizedAgent = { ...agent, width: agentWidth - freed };
    }
    const sizedPane = {
      ...pane,
      width: Math.max(0, paneWidth - Math.max(0, over - freed)),
    };
    const size = (e: ResolvedEntry) =>
      e === pane ? sizedPane : e === agent ? sizedAgent! : e;
    return { left: row.left.map(size), right: row.right.map(size) };
  };
  const row1 = fit(cols.row1, 1);
  const row2 = fit(cols.row2, 2);
  return row1 === cols.row1 && row2 === cols.row2 ? cols : { row1, row2 };
}

/** Whether two layouts draw the same cells at the same widths. */
export function sameColumns(a: ResolvedColumns, b: ResolvedColumns): boolean {
  const same = (x: ResolvedEntry[], y: ResolvedEntry[]) =>
    x === y ||
    (x.length === y.length &&
      x.every(
        (e, i) =>
          e.field === y[i]!.field &&
          e.mode === y[i]!.mode &&
          e.width === y[i]!.width,
      ));
  return (
    a === b ||
    (same(a.row1.left, b.row1.left) &&
      same(a.row1.right, b.row1.right) &&
      same(a.row2.left, b.row2.left) &&
      same(a.row2.right, b.row2.right))
  );
}

/**
 * Abbreviate a `session:window.pane` target to `maxLen` COLUMNS, keeping the
 * `:window.pane` suffix whole and shortening the session name with `…`, then
 * dropping it. A suffix is never cut: `:1.10` short of a column would name a
 * different pane, so a cell too narrow for it draws a bare `…`.
 *
 * The budget and every cut are column-true (a tmux session name is free-form
 * user text, so it can hold emoji or CJK): a code-unit slice through an emoji
 * left a lone surrogate in the cell, and a CJK session name drew past the
 * fixed box it shares with the right-aligned metadata.
 */
export function abbreviateTarget(
  target: string,
  maxLen: number = PANE_WIDTH,
): string {
  if (displayWidth(target) <= maxLen) return target;
  const suffix = targetSuffix(target);
  const room = maxLen - displayWidth(suffix) - 1;
  if (!suffix) return truncateText(target, maxLen);
  if (room >= 0)
    return sliceToWidth(target.slice(0, -suffix.length), room) + "…" + suffix;
  return displayWidth(suffix) <= maxLen ? suffix : truncateText("…", maxLen);
}

/** A target's `:window.pane`, or "" when it names no window. A group that
 *  shares one tmux session strips its name, leaving a bare `window.pane`. */
function targetSuffix(target: string): string {
  if (/^\d+\.\d+$/.test(target)) return target;
  const colon = target.lastIndexOf(":");
  return colon === -1 ? "" : target.slice(colon);
}

/**
 * Whether a row laid out as `cols` (already through {@link sizePaneCells})
 * shows its whole target, so the band's extra target line would only repeat
 * it. A shortened one doesn't count: `my-…:1.5` could be either of two
 * sessions.
 */
export function drawsPaneTarget(
  cols: ResolvedColumns,
  session: EnrichedSession,
): boolean {
  const target = session.tmuxTarget;
  if (!target) return false;
  return [
    ...cols.row1.left,
    ...cols.row1.right,
    ...cols.row2.left,
    ...cols.row2.right,
  ].some(
    (e) => e.field === "pane" && displayWidth(target) <= entryRightWidth(e),
  );
}

export type { StatusMode };

/**
 * What each column is called on the header line. A label says what the DATA
 * is, not what the config key is: the `time` cell shows how long since the
 * session last did anything, so it is headed `age`.
 */
export const COLUMN_LABELS: Record<ColumnField, string> = {
  index: "",
  status: "status",
  project: "project",
  agent: "agent",
  version: "version",
  pane: "pane",
  window: "window",
  time: "age",
  prompt: "prompt",
  cwd: "cwd",
  branch: "branch",
  pr: "pr",
  summary: "summary",
};

/** One cell on the column-header line. */
export interface HeaderCell {
  field: ColumnField;
  /** Label fitted to the cell: blank when it would not fit, never cut. */
  text: string;
  /** Fixed column width, or 0 for the one flexible cell. */
  width: number;
  /**
   * The label box's width on the header line, where it differs from the
   * column's: a right-side label too wide for its cell borrows the next
   * cell's unused columns (see {@link columnHeaderCells}), and that cell's
   * box gives the same columns up.
   */
  span?: number;
}

export interface HeaderCells {
  left: HeaderCell[];
  right: HeaderCell[];
}

function labelFor(entry: ResolvedEntry, width: number): string {
  const label = COLUMN_LABELS[entry.field];
  // A cut label ("ag", "vers") explains nothing; a blank at least does not
  // mislead, and the cell below still holds the data. A right-side label
  // gets a second chance by borrowing room (`lendRight`).
  return displayWidth(label) <= width ? label : "";
}

/**
 * Give a right-side label that does not fit its cell the columns it is
 * short, from the next cell's unused width. Right-side labels are
 * right-aligned, so a cell wider than its label is blank at its START, which
 * sits just past the borrower's column: the borrower's box grows, the
 * lender's shrinks by the same amount, and the line's total (so every other
 * label's position) is unchanged. The borrowed label starts on its own
 * column, which is what the 2-column short `agent` code needs. A cell with
 * no neighbor that can lend stays blank.
 */
function lendRight(cells: HeaderCell[]): HeaderCell[] {
  const out = cells.map((cell) => ({ ...cell }));
  for (let i = 0; i < out.length - 1; i++) {
    const cell = out[i]!;
    const lender = out[i + 1]!;
    const label = COLUMN_LABELS[cell.field];
    if (cell.text || !label || lender.span !== undefined) continue;
    const short = displayWidth(label) - cell.width;
    if (lender.width - short < displayWidth(lender.text)) continue;
    out[i] = { ...cell, text: label, span: cell.width + short };
    out[i + 1] = { ...lender, span: lender.width - short };
  }
  return out;
}

/**
 * Project row 1 of a resolved layout onto header cells.
 *
 * A header is only honest over a cell whose position does not move from row
 * to row, so this labels exactly the cells that are ANCHORED:
 *
 * - On the left, every fixed-width entry up to the first intrinsic-width one
 *   (project, a flexible text cell, `pr`, ...). That entry still gets a label
 *   because its START is fixed even though its end drifts; everything after
 *   it floats and is left unlabeled.
 * - On the right, the fixed-width suffix, measured from the row's right edge:
 *   walk the entries backwards and stop at the first intrinsic-width one.
 *
 * Widths are the same {@link entryRightWidth} the cells render with, so a
 * label and its column cannot disagree. That includes the icon style, which
 * sets the status cell's width (an emoji glyph is two columns).
 */
export function columnHeaderCells(
  row1: ResolvedRow,
  iconStyle?: IconStyle,
): HeaderCells {
  const left: HeaderCell[] = [];
  for (const entry of row1.left) {
    const width = entryRightWidth(entry, iconStyle);
    if (width > 0) {
      left.push({ field: entry.field, text: labelFor(entry, width), width });
      continue;
    }
    left.push({
      field: entry.field,
      text: COLUMN_LABELS[entry.field],
      width: 0,
    });
    break;
  }
  const right: HeaderCell[] = [];
  for (let i = row1.right.length - 1; i >= 0; i--) {
    const entry = row1.right[i]!;
    const width = entryRightWidth(entry, iconStyle);
    if (width === 0) break;
    right.unshift({ field: entry.field, text: labelFor(entry, width), width });
  }
  return { left, right: lendRight(right) };
}

/** Whether a header line would carry any label at all at this layout. */
export function hasHeaderLabels(cells: HeaderCells): boolean {
  return [...cells.left, ...cells.right].some((c) => c.text !== "");
}

/**
 * Whether the picker draws the column-header line. `auto` draws it in every
 * grouping: a group line between the header and a group's rows does not
 * stop the labels from naming the columns those rows share, and a rule that
 * only some groupings get was one nobody saw on the defaults. `auto` and
 * `always` therefore agree today; `always` stays as the explicit opt-in a
 * future `auto` rule cannot take back. The width gate is the caller's.
 */
export function showColumnHeader(mode: ColumnHeaderMode | undefined): boolean {
  return (mode ?? DEFAULT_COLUMN_HEADER) !== "never";
}

/** The header's label over the trailing tool/attention cell. */
export const TOOL_LABEL = "tool";

/**
 * Whether the header labels the trailing tool cell (a pending tool, `Plan`,
 * `N Agent`, the handoff badge). That cell is sized per row, so only its END
 * is anchored, at the first right-side cell, and only when every right-side
 * cell is fixed-width (`cells.right` labels them all). A label over a column
 * no visible row draws would point at the prompt, so it also needs a row
 * that has one.
 */
export function labelsToolCell(
  row1: ResolvedRow,
  cells: HeaderCells,
  sessions: EnrichedSession[],
): boolean {
  return (
    cells.right.length === row1.right.length &&
    sessions.some((session) => trailingLabelsWidth(session, false) > 0)
  );
}

/** Repository facts belong to project headers, never to cwd or tmux groups. */
export function groupWorktreeFacts(
  header: Extract<import("../utils/grouping").FlatItem, { type: "header" }>,
  repos: import("../../daemon/worktree-list").WorktreeCount[],
): string | undefined {
  if (!header.repoRoot || isSyntheticGroupKey(header.groupKey))
    return undefined;
  const roots = new Set(
    header.members.map(
      ({ session }) => session.mainRepoRoot ?? session.worktreeRoot,
    ),
  );
  if (roots.size !== 1 || !roots.has(header.repoRoot)) return undefined;
  const repo = repos.find((repo) => roots.has(repo.repoRoot));
  if (!repo) return undefined;
  const linked = repo.linked;
  if (linked === 0) return undefined; // a repo with only its main checkout says nothing
  return `${repo.hasMain ? "main + " : ""}${linked} worktree${linked === 1 ? "" : "s"}`;
}
