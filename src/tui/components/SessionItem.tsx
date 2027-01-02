import type { Component } from "solid-js";
import { createMemo, For, Index, Show } from "solid-js";
import { useTick } from "../store";
import { useSharedTerminalDimensions } from "../utils/use-shared-dimensions";
import { pathTail, worktreeRepoName } from "../utils/session-name";
import { MouseButton, TextAttributes, type MouseEvent } from "@opentui/core";
import type { EnrichedSession } from "../../types";
import type { IconStyle } from "../../lib/icons";
import type {
  ColumnsConfig,
  BreakpointConfig,
  ColumnField,
  PromptDisplay,
} from "../../lib/preferences";
import { DEFAULT_PROMPT_DISPLAY } from "../../lib/preferences";
import { getAgentDisplayName, getAgentShortCode } from "../../lib/agents";
import { HighlightedText } from "./HighlightedText";
import { StatusBadge } from "./StatusBadge";
import { getEffectiveStatus } from "../../daemon/status-machine";
import { InvokeStatusBadge, type InvokeStatus } from "./InvokeStatusBadge";
import { BackgroundStatusBadge } from "./BackgroundStatusBadge";
import {
  type ResolvedColumns,
  type ResolvedEntry,
  type ResolvedRow,
  type ProjectCellDisplay,
  type StatusMode,
  resolveLayout,
  applyPromptDisplay,
  prLabel,
  prColorState,
  hasFieldData,
  normalizePrompt,
  rowHasContent,
  rowHasFlexText,
  isFlexTextField,
  entryRightWidth,
  getAttentionLabel,
  handoffBadge,
  subagentCountLabel,
  trailingLabelsWidth,
  fitProjectCell,
  abbreviateTarget,
  drawsPaneTarget,
  row2LeadingIndent,
  rowRoom,
  ROW_INSET,
  sameColumns,
  sizePaneCells,
  ATTENTION_LABEL_MAX,
  PROMPT_BLOCK_INDENT,
  EMPTY_PROMPT_BLOCK,
} from "./session-columns";
import { theme } from "../theme";
import { rowText } from "../text-roles";
import type { MatchSource } from "../utils/grouping";
import { tmuxWindowIndex } from "../utils/grouping";
import {
  displayWidth,
  formatRelativeTime,
  formatVersion,
  padStartWidth,
  shortenCwd,
  truncateText,
  truncateHighlighted,
} from "../utils/format";
import { Text } from "./Text";

export interface SessionItemHighlights {
  project?: string | null;
  cwd?: string | null;
  gitBranch?: string | null;
  lastPrompt?: string | null;
  prompts?: string | null;
  summary?: string | null;
}

interface SessionItemProps {
  session: EnrichedSession;
  selected: boolean;
  index: number;
  marked?: boolean;
  highlights?: SessionItemHighlights | null;
  /** Live transcript-search snippet, shown dim in the prompt cell to explain
   * why the row matched when no prompt highlight applies. */
  transcriptSnippet?: string;
  /** The search source that ranked this row (`FilteredSession.primarySource`).
   * Renders a dim `[pane]`/`[transcript]`/`[cwd]` tag in the prompt cell for
   * matches that would otherwise leave no visible trace on the row; identity
   * and prompt matches already show highlights and get no tag. */
  matchSource?: MatchSource;
  iconStyle?: IconStyle;
  showPreview?: boolean;
  previewWidth: number;
  isActivePane?: boolean;
  isActiveSession?: boolean;
  /** Pre-resolved layout shared by every row (computed in SessionList). */
  layout?: ResolvedColumns;
  /**
   * The wrapped prompt block, already measured by SessionList — the row draws
   * these lines verbatim and reports its height as their count, so the two
   * cannot drift. Absent (or empty) when the block is off.
   */
  promptBlock?: string[];
  columns?: ColumnsConfig;
  breakpoints?: BreakpointConfig;
  dimmed?: boolean;
  sidebar?: boolean;
  ageFadeAfter?: number;
  needsYou?: boolean;
  sharedTmuxSession?: string;
  /** Prompt display mode for the fallback layout resolution (direct mounts /
   * tests). Ignored when `layout` is supplied pre-resolved by SessionList. */
  promptDisplay?: PromptDisplay;
  onActivate?: () => void;
  onContextMenu?: (event: MouseEvent) => void;
}

export function isAgeFaded(
  session: EnrichedSession,
  after: number,
  now: number,
): boolean {
  return (
    after > 0 &&
    getEffectiveStatus(session).status === "idle" &&
    now - Date.parse(session.statusChangedAt ?? session.lastActivityAt ?? "") >
      after * 3_600_000
  );
}

interface ProjectPathParts {
  prefix: string;
  dirname: string;
}

function formatProjectPath(
  cwd: string,
  maxSegments: number = 2,
): ProjectPathParts {
  const displayPath = shortenCwd(cwd);
  const segments = displayPath.split("/").filter(Boolean);
  const dirname = segments.at(-1) || displayPath;
  if (segments.length <= 1) return { prefix: "", dirname };
  const visibleSegments =
    segments.length <= maxSegments ? segments : segments.slice(-maxSegments);
  const prefix = visibleSegments.slice(0, -1).join("/") + "/";
  return { prefix, dirname };
}

/**
 * The project cell's path parts for a session. A worktree is labeled by
 * repo identity — `ccmux/parking`, not the `worktrees/parking` its path
 * happens to spell — because the parent segment of a worktree is usually a
 * shared container directory that names no repo, leaving two same-named
 * worktrees of different repos rendering identically. The repo segment
 * survives compact mode (it is identity, not path context) and, via
 * `repoPrefix`, outranks the worktree name under width pressure.
 *
 * The worktree is named from `worktreeRoot` (git's `--show-toplevel`), NOT
 * from the pane's cwd: a pane sitting in `…/worktrees/parking/src/tui` is
 * still in the worktree `parking`, and labeling it `ccmux/tui` would invent
 * a worktree that doesn't exist — with the repo prefix lending that wrong
 * reading an air of authority the bare path never had.
 */
function projectCellParts(
  session: EnrichedSession,
  mode: string | undefined,
): ProjectPathParts & { repoPrefix: boolean } {
  const cwd = session.paneCwd ?? session.cwd;
  const { prefix, dirname } = formatProjectPath(cwd, 2);
  const worktreeName = session.isWorktree
    ? (pathTail(session.worktreeRoot) ?? dirname)
    : dirname;
  const repo = worktreeRepoName(session, worktreeName);
  if (repo) {
    return { prefix: `${repo}/`, dirname: worktreeName, repoPrefix: true };
  }
  return { prefix: mode === "full" ? prefix : "", dirname, repoPrefix: false };
}

/**
 * The project cell's path parts fit to a width budget. `projectCellParts`
 * has already applied the compact/dirname mode's prefix drop, so whatever
 * prefix comes back is meant to render. Computed off the same
 * `fitProjectCell` the FieldCell renders from, so the render and the width
 * budget can never diverge.
 */
function fittedProjectCell(
  session: EnrichedSession,
  mode: string | undefined,
  budget: number,
  maxBranchLen: number,
) {
  const { prefix, dirname, repoPrefix } = projectCellParts(session, mode);
  const fitted = fitProjectCell(
    {
      prefix,
      dirname,
      repoPrefix,
      branch: session.gitBranch,
      isWorktree: session.isWorktree,
    },
    budget,
    maxBranchLen,
  );
  // `fitProjectCell` floors the dirname so a cell stays identifiable. In a
  // rail with less room than that floor, the layout would chop it unmarked.
  return fittedWidth(fitted) <= budget
    ? fitted
    : { prefix: "", dirname: truncateText(dirname, budget), branchLabel: "" };
}

function fittedWidth(fitted: ProjectCellDisplay): number {
  return (
    displayWidth(fitted.prefix) +
    displayWidth(fitted.dirname) +
    displayWidth(fitted.branchLabel)
  );
}

/**
 * Rendered column width of the `project` cell, used to budget an inline prompt
 * that shares row 1 with it. Derived from {@link fittedProjectCell} so it
 * reflects the truncated (`…`) rendering, not the natural width, and measured
 * the same way `fitProjectCell` spends the budget.
 */
function projectCellWidth(
  session: EnrichedSession,
  mode: string | undefined,
  budget: number,
  maxBranchLen: number,
): number {
  return fittedWidth(fittedProjectCell(session, mode, budget, maxBranchLen));
}

const Bold: Component<{ when: boolean; children: string }> = (p) => (
  <Show when={p.when} fallback={<>{p.children}</>}>
    <b>{p.children}</b>
  </Show>
);

function getAttentionColor(session: EnrichedSession): string {
  if (session.pendingTool) return theme.yellow;
  if (session.inPlanMode || session.attentionType === "plan_approval") {
    return theme.teal;
  }
  return theme.mauve;
}

/** Agent dot/label color by agent type. A function (not a module const) so it
 * reads the live `theme` after `applyTheme`, rather than freezing the default
 * palette at import time. */
export function agentColorFor(agentType: string): string {
  // Brand-matched colors; shared slots (blue, mauve, teal) are intentional.
  const colors: Record<string, string> = {
    claude: theme.peach,
    codex: theme.green,
    opencode: theme.blue,
    gemini: theme.mauve,
    pi: theme.teal,
    // omp shares pi's teal on purpose: it is a Pi fork, and the shared hue
    // signals the family; the short codes and labels tell them apart.
    omp: theme.teal,
    cursor: theme.rosewater,
    antigravity: theme.blue,
    copilot: theme.mauve,
  };
  return colors[agentType] ?? theme.overlay;
}

/** PR cell color by derived state; `none` (no state, e.g. background-agent
 * PRs) keeps the prior neutral mauve. A function for the same call-time reason
 * as {@link agentColorFor}. */
export function prStateColor(
  state: "red" | "green" | "yellow" | "none",
): string {
  const colors: Record<"red" | "green" | "yellow" | "none", string> = {
    red: theme.red,
    green: theme.green,
    yellow: theme.yellow,
    none: theme.mauve,
  };
  return colors[state];
}

interface FieldRenderContext {
  session: EnrichedSession;
  index: number;
  marked?: boolean;
  iconStyle?: IconStyle;
  highlights?: SessionItemProps["highlights"];
  isActivePane?: boolean;
  isActiveSession?: boolean;
  /** Bold identity: the row under the cursor, or one that finished. */
  selected: boolean;
  /** The row under the cursor, drawn on the highlight. */
  highlighted: boolean;
  dimmed?: boolean;
  ageFaded?: boolean;
  sidebar?: boolean;
  transcriptSnippet?: string;
  matchSource?: MatchSource;
  agentColor: string;
  attentionColor: string;
  attentionLabel: string | null;
  paneInfo: string;
  versionLabel: string;
  agentLabel: string;
  agentShortLabel: string;
  timeLabel: string;
  maxBranchLen: number;
  /**
   * Char budget for a flexible text cell (`prompt`, `summary`), BY ROW.
   *
   * Per row, not per item: a custom layout can put a flex cell on both rows
   * (`row1.left: [summary]` with `row2.left: [prompt]`), and the two rows
   * have different siblings, a different leading indent and only one
   * attention reserve between them. One shared budget truncated row 2
   * against row 1's furniture and left most of its line blank.
   */
  maxFlexLen: (row: 1 | 2) => number;
  /** Char budget for the project cell; drives its `…` truncation. */
  maxProjectLen: number;
  /** Char budget for a free-width `cwd` or `branch` cell, by row. */
  maxTextLen: (row: 1 | 2, field: ColumnField) => number;
}

/**
 * `color` is required: an `undefined` fg on a `<text>` falls back to
 * OpenTUI's opaque white, invisible on light themes (#143).
 */
function dimColor(ctx: FieldRenderContext, color: string): string {
  return ctx.dimmed ? theme.border : rowText(color, ctx.highlighted);
}

/**
 * Fade task text without erasing agent, completion, or PR state colors. Plain
 * `subtext`, not `rowText`: a light theme has no dimmer token that reads at
 * AA, and lifting it to `text` there would leave no fade at all.
 */
function contentColor(ctx: FieldRenderContext): string {
  const faded = ctx.ageFaded && !ctx.dimmed && !ctx.highlighted;
  return faded ? theme.subtext : dimColor(ctx, theme.text);
}

/**
 * Fit `text` to a fixed-width cell (`…` when it is cut), right-aligned on the
 * right side by padding the left with spaces. Left-side cells keep their natural left-alignment.
 * Opentui's `<text>` fills its parent box, so flex `justifyContent` alone
 * can't right-align a single text child, so a left pad does the job instead.
 * The pad is counted in columns (`padStartWidth`): a code-unit `padStart`
 * over-pads a cell holding a wide glyph (an emoji tmux session name, a custom
 * agent label) and shoves it right of its ASCII neighbours.
 */
export function alignText(
  text: string,
  width: number,
  side: "left" | "right",
): string {
  const fitted = truncateText(text, width);
  return side === "right" ? padStartWidth(fitted, width) : fitted;
}

/**
 * The last prompt, plus every piece of search evidence that explains why a row
 * matched: the highlighted prompt, an older prompt that matched when the
 * newest did not, a transcript snippet, and the `[pane]`/`[transcript]`/`[cwd]`
 * tag for a match that leaves no highlight anywhere on the row.
 *
 * A component rather than an inline case body because the `summary` cell falls
 * back to exactly this — same text, same normalization, same evidence — and
 * two copies would drift.
 */
const PromptCell: Component<{
  ctx: FieldRenderContext;
  /** Which row this cell sits on, so it budgets against that row's own
   *  siblings. */
  row: 1 | 2;
}> = (props) => {
  const ctx = props.ctx;
  const budget = () => ctx.maxFlexLen(props.row);
  // Pre-truncate in JS (the idiom used by project/branch): rendered
  // text never overflows its row, so right-aligned siblings (the `pr`
  // field) keep their spot. Search highlights are windowed the same way by
  // `truncateHighlighted`, which trims to a visible-char budget while
  // keeping the matched span whole.
  // Match cue: a match that leaves no highlight anywhere on the row gets a
  // dim `[source]` tag saying why the row is here. Suppressed whenever a
  // highlight IS visible (identity or prompt), which already explains it.
  // The tag's width comes out of the prompt budget so truncation still lands
  // inside the row.
  const sourceTag = (): string | null => {
    const h = ctx.highlights;
    if (h?.project || h?.gitBranch || h?.lastPrompt || h?.prompts) {
      return null;
    }
    const src = ctx.matchSource;
    if (src === "pane" || src === "transcript" || src === "cwd") return src;
    // A summary-only hit under the `prompt` opt-out layout: the summary is
    // not rendered anywhere on the row, so nothing else would say why it
    // matched. Under every DEFAULT layout this cannot double up with the
    // summary cell's own highlight: `summary` is the only flexible cell those
    // layouts carry, and it renders its highlight only where it did NOT defer
    // to this cell (see `deferToPrompt`, false whenever `highlights.summary`
    // is set), so exactly one of the two draws anything. A
    // custom two-row layout that puts `summary` on row 1 and `prompt` on row 2
    // CAN show both, the highlight above and this tag below. Harmless enough
    // to leave: the tag is dim, and it still names a real reason the row is
    // here.
    if (h?.summary && !ctx.transcriptSnippet) return "summary";
    return null;
  };
  const promptBudget = () => {
    const tag = sourceTag();
    return budget() - (tag ? tag.length + 3 : 0);
  };
  const text = () =>
    ctx.session.lastPrompt
      ? truncateText(normalizePrompt(ctx.session.lastPrompt), promptBudget())
      : "";
  // A matched OLDER prompt: when the newest prompt (`lastPrompt`) didn't
  // itself match, surface the older one that did so the row shows why it
  // matched. `highlights.prompts` is a single highlighted prompt line.
  const promptMatchLine = (): string | null => {
    if (ctx.highlights?.lastPrompt || !ctx.highlights?.prompts) return null;
    return ctx.highlights.prompts;
  };
  // A transcript-only match (no prompt highlight to show): surface the
  // matched snippet so the user sees why the row matched. Truncated to the
  // same budget as a normal prompt.
  const transcriptLine = (): string | null => {
    if (ctx.highlights?.lastPrompt || promptMatchLine()) return null;
    if (!ctx.transcriptSnippet) return null;
    return truncateText(normalizePrompt(ctx.transcriptSnippet), promptBudget());
  };
  // The prompt is the row's flexible filler: its box grows into the
  // gap between the identity cells and the right-aligned metadata,
  // shrinking (and letting OpenTUI clip) before it can shove a sibling
  // off-row. Pre-truncation adds the `…`; the box is the hard backstop.
  // `flexDirection="row"` so the optional `[tag]` box and the prompt text
  // sit side by side instead of stacking (matches the project cell).
  return (
    <box flexGrow={1} flexShrink={1} flexDirection="row">
      <Show when={sourceTag()}>
        {(tag: () => string) => (
          <box width={tag().length + 3} flexShrink={0}>
            <Text fg={dimColor(ctx, theme.overlay)}>{`[${tag()}]`}</Text>
          </box>
        )}
      </Show>
      <Show
        when={ctx.highlights?.lastPrompt}
        fallback={
          <Show
            when={promptMatchLine()}
            fallback={
              <Show
                when={transcriptLine()}
                fallback={
                  <Text fg={contentColor(ctx)} wrapMode="none">
                    {text()}
                  </Text>
                }
              >
                <Text fg={dimColor(ctx, theme.overlay)} wrapMode="none">
                  {transcriptLine()}
                </Text>
              </Show>
            }
          >
            <HighlightedText
              text={truncateHighlighted(promptMatchLine()!, budget())}
              highlightColor={dimColor(ctx, theme.yellow)}
              baseColor={dimColor(ctx, theme.overlay)}
            />
          </Show>
        }
      >
        <HighlightedText
          text={truncateHighlighted(ctx.highlights!.lastPrompt!, budget())}
          highlightColor={dimColor(ctx, theme.yellow)}
          baseColor={dimColor(ctx, theme.overlay)}
        />
      </Show>
    </box>
  );
};

/**
 * Whether the prompt cell is currently rendering something a search put there,
 * rather than just the last prompt. The `summary` cell defers to it in that
 * case: a row that matched needs to show WHY on the one line it has, and the
 * agent's summary is not that reason.
 *
 * Naturally false outside a search, where none of these are populated.
 */
function promptCellShowsMatch(ctx: FieldRenderContext): boolean {
  const h = ctx.highlights;
  if (h?.lastPrompt || h?.prompts) return true;
  if (ctx.transcriptSnippet) return true;
  const src = ctx.matchSource;
  return src === "pane" || src === "transcript" || src === "cwd";
}

/**
 * One cell of a one-line row. A `<Text>` here that can outgrow its cell (flex
 * squeezes the flexible ones, and the fixed ones hold values nothing fits)
 * sets `wrapMode="none"`: a wrapped one hides the rest in lines its box cannot
 * show, and OpenTUI scrolls those hidden lines before it scrolls the list.
 */
const FieldCell: Component<{
  entry: ResolvedEntry;
  ctx: FieldRenderContext;
  side: "left" | "right";
  /** Which row this cell renders on; a flexible text cell budgets against
   *  that row rather than against the item. */
  row: 1 | 2;
  /** True when a flexible text cell (`prompt` or `summary`) shares this row:
   * the project cell yields its flex-grow so that cell fills the middle gap
   * instead. */
  flexOnRow?: boolean;
}> = (props) => {
  const { entry, ctx, side, row } = props;
  const width = entryRightWidth(entry);
  switch (entry.field) {
    case "index":
      return (
        <box width={width}>
          {/* A mark is the row's only sign that it is picked, so it never
              reads dimmer than the number it replaces. */}
          <Text
            fg={dimColor(ctx, ctx.marked ? theme.text : theme.overlay)}
            attributes={ctx.marked ? TextAttributes.BOLD : TextAttributes.NONE}
          >
            {ctx.marked ? "✓" : ctx.index < 9 ? `${ctx.index + 1}` : " "}
          </Text>
        </box>
      );
    case "window": {
      // Read the index inside the <Text> child, not a captured const:
      // the component body runs once at mount, so a const read here
      // freezes the cell on the index the row mounted with. A read in
      // the child expression subscribes to the session store, so after
      // `move-window` the cell follows the row's new index the way the
      // other cells follow theirs (see the `status` case).
      // Rendered as `:3`, like tmux's `#I`: the colon marks it as a
      // window, not a second row number, and the DIM attribute (on top
      // of the overlay color) makes it visibly fainter than the jump
      // key, which carries no dim attribute. Right-aligned in its box
      // when placed on the right, like the `pr` cell.
      return (
        <box width={width}>
          <Text
            fg={dimColor(ctx, theme.overlay)}
            attributes={TextAttributes.DIM}
            wrapMode="none"
          >
            {(() => {
              const index = tmuxWindowIndex(ctx.session);
              const label = index === null ? "" : `:${index}`;
              return alignText(label, width, side);
            })()}
          </Text>
        </box>
      );
    }
    case "status": {
      const mode = (entry.mode as StatusMode) ?? "icon";
      // Read `originInvocationStatus` inside the <Show when> getter (not a
      // captured const) so the cell re-renders when the store flips a
      // synthetic invoke row to its terminal outcome via a fine-grained
      // setState. `ctx.session` is a stable store proxy; pulling the read out
      // into a local would freeze the badge on the running spinner. The width
      // is read here too, not from `width`, since it follows the icon style.
      return (
        <box width={entryRightWidth(entry, ctx.iconStyle)}>
          <Show
            when={ctx.session.originInvocationStatus}
            fallback={
              <Show
                when={ctx.session.trackingMode === "background"}
                fallback={
                  <StatusBadge
                    status={ctx.session.status}
                    attentionType={ctx.session.attentionType}
                    attentionState={ctx.session.attentionState}
                    session={ctx.session}
                    iconStyle={ctx.iconStyle}
                    mode={mode}
                    dimmed={ctx.dimmed}
                    selected={ctx.highlighted}
                  />
                }
              >
                <BackgroundStatusBadge
                  status={ctx.session.status}
                  attentionType={ctx.session.attentionType}
                  iconStyle={ctx.iconStyle}
                  mode={mode}
                  dimmed={ctx.dimmed}
                  selected={ctx.highlighted}
                />
              </Show>
            }
          >
            {(s: () => InvokeStatus) => (
              <InvokeStatusBadge
                status={s()}
                iconStyle={ctx.iconStyle}
                mode={mode}
                dimmed={ctx.dimmed}
                selected={ctx.highlighted}
              />
            )}
          </Show>
        </box>
      );
    }
    case "project": {
      // A createMemo, not a plain const: this component body runs once per
      // mount and rows stay mounted across SSE deltas, so a const would freeze
      // the cell on its mount-time value. The memo instead recomputes reactively
      // when the budget changes, while collapsing the cell's several JSX reads
      // (prefix/dirname/branchLabel) into one fit per pass. `fitted` applies the
      // `…` truncation for the non-highlighted path; the search-highlight path
      // stays untruncated and is clipped by flex instead (see
      // `highlightUnbounded`), the same tradeoff the prompt cell makes.
      const fitted = createMemo(() =>
        fittedProjectCell(
          ctx.session,
          entry.mode,
          ctx.maxProjectLen,
          ctx.maxBranchLen,
        ),
      );
      // A search highlight renders the FULL matched path/branch untruncated
      // (its markup is clipped by flex rather than char-sliced), so
      // `fitProjectCell` never bounds it. Both fields matter: a project match
      // overflows directly, and a branch match can exceed the cell's width
      // budget even while fitting `maxBranchLen`.
      const highlightUnbounded = () =>
        !!(ctx.highlights?.project || ctx.highlights?.gitBranch);
      return (
        // When a prompt shares this row (inline mode), the prompt is the
        // flexible filler and the project must NOT shrink below its fitted
        // width, else flex squeezes the path into a mid-word clip (the `…`
        // and gap artifacts). The prompt (flexShrink=1) absorbs the squeeze
        // instead. When the project is the filler (no prompt), keep
        // flexShrink=1 as the backstop behind `fitProjectCell`. An unbounded
        // highlight also needs that backstop, else the overflowing string
        // shoves the row's other columns off the edge.
        <box
          flexGrow={props.flexOnRow ? 0 : 1}
          flexShrink={props.flexOnRow && !highlightUnbounded() ? 0 : 1}
          flexDirection="row"
        >
          <Show
            when={!ctx.highlights?.project}
            fallback={
              <HighlightedText
                text={ctx.highlights?.project ?? ""}
                highlightColor={dimColor(ctx, theme.yellow)}
                baseColor={dimColor(ctx, theme.text)}
              />
            }
          >
            <Show when={fitted().prefix}>
              <Text fg={dimColor(ctx, theme.subtext)} wrapMode="none">
                {fitted().prefix}
              </Text>
            </Show>
            <Show when={fitted().dirname}>
              <Text fg={dimColor(ctx, theme.text)} wrapMode="none">
                <Bold when={ctx.selected || !!ctx.isActiveSession}>
                  {fitted().dirname}
                </Bold>
              </Text>
            </Show>
          </Show>
          <Show when={ctx.session.gitBranch}>
            {(branch: () => string) => (
              <Show
                when={
                  ctx.highlights?.gitBranch &&
                  displayWidth(branch()) <= ctx.maxBranchLen
                }
                fallback={
                  // Nothing at all for a dropped label: an empty text still
                  // takes a column, which clipped the `…` beside it.
                  <Show when={fitted().branchLabel}>
                    <Text fg={dimColor(ctx, theme.blue)} wrapMode="none">
                      {fitted().branchLabel}
                    </Text>
                  </Show>
                }
              >
                <Text fg={dimColor(ctx, theme.blue)}>:</Text>
                <HighlightedText
                  text={ctx.highlights!.gitBranch!}
                  highlightColor={dimColor(ctx, theme.yellow)}
                  baseColor={dimColor(ctx, theme.blue)}
                />
                <Show when={ctx.session.isWorktree}>
                  <Text fg={dimColor(ctx, theme.blue)}>+</Text>
                </Show>
              </Show>
            )}
          </Show>
        </box>
      );
    }
    case "agent": {
      const raw = entry.mode === "short" ? ctx.agentShortLabel : ctx.agentLabel;
      return (
        <box width={width}>
          <Text fg={dimColor(ctx, ctx.agentColor)} wrapMode="none">
            {alignText(raw, width, side)}
          </Text>
        </box>
      );
    }
    case "version":
      return (
        <box width={width}>
          <Text fg={dimColor(ctx, theme.overlay)} wrapMode="none">
            {alignText(ctx.versionLabel, width, side)}
          </Text>
        </box>
      );
    case "pane":
      return (
        <box width={width}>
          <Text
            fg={dimColor(
              ctx,
              ctx.isActivePane ? theme.rosewater : theme.subtext,
            )}
            wrapMode="none"
          >
            {alignText(abbreviateTarget(ctx.paneInfo, width), width, side)}
          </Text>
        </box>
      );
    case "time":
      return (
        <box width={width}>
          <Text fg={dimColor(ctx, theme.overlay)} wrapMode="none">
            {alignText(ctx.timeLabel, width, side)}
          </Text>
        </box>
      );
    case "prompt":
      return <PromptCell ctx={ctx} row={row} />;
    case "summary": {
      // The agent's own summary of the session, or the prompt when its agent
      // writes none. One cell, one or the other, never both on a line.
      //
      // Thunks, not consts, for the same reason as `branch` below: rows stay
      // mounted across SSE deltas, so a const would freeze the cell at its
      // mount-time value and never track the agent's next turn.
      const summary = () => ctx.session.summary;
      // Search wins over the summary: a matched row has to show why it
      // matched, and the prompt cell is where that evidence lives. A hit on
      // the summary TEXT is the one exception — it is its own evidence.
      const deferToPrompt = () =>
        !ctx.highlights?.summary &&
        (promptCellShowsMatch(ctx) || summary() == null);
      // Nothing here knows about the wrapped prompt block. A row whose cell
      // could only repeat the block's text is not given a `summary` entry in
      // the first place (SessionList's per-row layout), so if this renders,
      // it has something of its own to say.
      return (
        <Show
          when={!deferToPrompt()}
          fallback={<PromptCell ctx={ctx} row={row} />}
        >
          <box flexGrow={1} flexShrink={1} flexDirection="row">
            <Show
              when={ctx.highlights?.summary}
              fallback={
                <Text fg={contentColor(ctx)} wrapMode="none">
                  {truncateText(summary() ?? "", ctx.maxFlexLen(row))}
                </Text>
              }
            >
              <HighlightedText
                text={truncateHighlighted(
                  ctx.highlights!.summary!,
                  ctx.maxFlexLen(row),
                )}
                highlightColor={dimColor(ctx, theme.yellow)}
                baseColor={dimColor(ctx, theme.overlay)}
              />
            </Show>
          </box>
        </Show>
      );
    }
    case "cwd": {
      const label = () =>
        truncateText(
          shortenCwd(ctx.session.paneCwd ?? ctx.session.cwd),
          ctx.maxTextLen(row, "cwd"),
        );
      // A box when empty: an empty text still takes a column the budgets
      // don't count.
      return (
        <Show when={label()} fallback={<box width={0} />}>
          <Text fg={dimColor(ctx, theme.overlay)} wrapMode="none">
            {label()}
          </Text>
        </Show>
      );
    }
    case "branch": {
      // Same `+` worktree marker the default project cell appends
      // (`branchLabelFor`), so moving `branch` into its own column doesn't
      // silently drop the indicator.
      //
      // Thunk, not a plain const: this component body runs once per mount
      // and rows stay mounted across SSE deltas (see :385-387 and
      // :910-912), so a const would freeze the cell at its mount-time
      // branch and read stale after a `git checkout`. Matches the `pr`
      // case's `label` thunk just below.
      const label = () => {
        const branch = ctx.session.gitBranch;
        if (!branch) return "";
        const marker = ctx.session.isWorktree ? "+" : "";
        const room = ctx.maxTextLen(row, "branch") - marker.length;
        return room > 0 ? truncateText(branch, room) + marker : "";
      };
      return (
        <Show when={label()} fallback={<box width={0} />}>
          <Text fg={dimColor(ctx, theme.blue)} wrapMode="none">
            {label()}
          </Text>
        </Show>
      );
    }
    case "pr": {
      const label = () => prLabel(ctx.session, entry.mode);
      // Color by PR state (red blocked / green approved / yellow open);
      // a state-less PR (background-agent PRs) keeps the neutral mauve.
      const color = () => prStateColor(prColorState(ctx.session) ?? "none");
      // Fixed-width cell so a flexible left side (the prompt) can never
      // crush it out of the row. A list-sized column (`sizePrColumn`) keeps
      // its width on every row, badge or not, and aligns like its neighbours.
      const cellWidth = () => entry.width ?? label().length;
      return (
        <box width={cellWidth()} flexShrink={0}>
          <Text fg={dimColor(ctx, color())}>
            {entry.width === undefined
              ? label()
              : alignText(label(), entry.width, side)}
          </Text>
        </box>
      );
    }
  }
};

/** A row's left/right entries with the active indicator + flex spacer. */
const RowRender: Component<{
  row: ResolvedRow;
  ctx: FieldRenderContext;
  /** Render the trailing attention/subagent/handoff cell after row.left
   *  (row 1 only). */
  showAttention?: boolean;
  /** This row's own trailing-labels width (attention + subagent count +
   * handoff badge). The cell is sized to exactly its content, so an unlabeled
   * row reserves 0 and its prompt runs all the way to the right-side
   * metadata. */
  attentionWidth?: number;
  /** Optional fixed-width spacer prepended after the active indicator. */
  leadingIndent?: number;
  /** Which of the item's two rows this is; flexible text cells budget
   *  against their own row. */
  rowIndex: 1 | 2;
}> = (props) => {
  // A flexible text cell on this row is the filler (it grows into the gap),
  // so the standalone spacer would double up and split the space. Drop it, and
  // tell the project cell to give up its own flex-grow.
  const hasFlexText = createMemo(() => rowHasFlexText(props.row));
  // The project cell also flex-grows (when no flex cell shares its row), so it
  // is the filler and the standalone spacer is redundant. Rendering both splits
  // the slack and squeezes the project cell by ~1 column, which drops its `…`.
  // Only add the spacer when the row has no flexible filler of its own.
  const hasFlexFiller = createMemo(
    () =>
      hasFlexText() ||
      props.row.left.some((e) => e.field === "project") ||
      props.row.right.some((e) => e.field === "project"),
  );
  return (
    <box flexDirection="row" gap={1} width="100%" height={1}>
      <Show when={(props.leadingIndent ?? 0) > 0}>
        <box width={props.leadingIndent} />
      </Show>
      <For each={props.row.left}>
        {(entry) => (
          <FieldCell
            entry={entry}
            ctx={props.ctx}
            side="left"
            row={props.rowIndex}
            flexOnRow={hasFlexText()}
          />
        )}
      </For>
      <Show when={!hasFlexFiller()}>
        <box flexGrow={1} flexShrink={1} />
      </Show>
      {/* Per-row trailing-labels cell, sized to exactly its own content
          (`attentionWidth`), so an unlabeled row reserves nothing and its
          prompt extends into this space. `width` + `flexShrink={0}` keep the
          rendered width identical to the value the prompt/project budgets
          subtract, so the truncation `…` lands right before the label. */}
      <Show when={props.showAttention && (props.attentionWidth ?? 0) > 0}>
        <box
          width={props.attentionWidth}
          flexShrink={0}
          flexDirection="row"
          gap={1}
        >
          <Show when={props.ctx.attentionLabel}>
            {(label: () => string) => (
              <Text fg={props.ctx.attentionColor}>
                {props.ctx.sidebar
                  ? "!"
                  : truncateText(label(), ATTENTION_LABEL_MAX)}
              </Text>
            )}
          </Show>
          <Show
            when={!props.ctx.sidebar && subagentCountLabel(props.ctx.session)}
          >
            {(label: () => string) => (
              <Text fg={props.ctx.dimmed ? theme.border : theme.teal}>
                {label()}
              </Text>
            )}
          </Show>
          {/* Last of the three, and the only one that is not about what the
              session is doing: a handoff waiting for this row to go idle. */}
          <Show when={handoffBadge(props.ctx.session)}>
            {(badge: () => string) => (
              <Text fg={props.ctx.dimmed ? theme.border : theme.mauve}>
                {badge()}
              </Text>
            )}
          </Show>
        </box>
      </Show>
      <For each={props.row.right}>
        {(entry) => (
          <FieldCell
            entry={entry}
            ctx={props.ctx}
            side="right"
            row={props.rowIndex}
            flexOnRow={hasFlexText()}
          />
        )}
      </For>
    </box>
  );
};

export const SessionItem: Component<SessionItemProps> = (props) => {
  const { tick } = useTick();
  const dims = useSharedTerminalDimensions();
  const effectiveWidth = () =>
    props.showPreview
      ? Math.floor((dims().width * (100 - props.previewWidth)) / 100)
      : dims().width;

  // The layout normally arrives pre-resolved from SessionList; the
  // fallback covers direct mounts (tests) and matches what SessionList
  // would have computed.
  const baseColumns = createMemo(() => {
    if (props.layout) return props.layout;
    const resolved = resolveLayout(
      !!props.sidebar,
      effectiveWidth(),
      props.columns,
      props.breakpoints,
    );
    return applyPromptDisplay(
      resolved,
      props.promptDisplay ?? DEFAULT_PROMPT_DISPLAY,
      !!props.sidebar,
    );
  });

  // The sidebar's list already sized these for all its rows. A picker row is
  // sized on its own, since its labels (the tool, subagents) vary too much to
  // charge every row for the longest. A tight one gets new entries on every
  // session update, and `<For>` would remount its cells for them, so equal
  // layouts keep the old ones.
  const columns = createMemo(
    () =>
      sizePaneCells(
        baseColumns(),
        [props.session],
        effectiveWidth(),
        !!props.sidebar,
        props.iconStyle,
      ),
    undefined,
    { equals: (a, b) => !!a && !!b && sameColumns(a, b) },
  );

  const maxBranchLen = () => {
    const w = effectiveWidth();
    if (w < 60) return 8;
    if (w < 70) return 12;
    if (w < 90) return 24;
    if (w < 120) return 36;
    if (w < 150) return 48;
    return 60;
  };

  // This row's own trailing-labels cell width. Per-row (not a list-wide max),
  // so an unlabeled row reserves nothing and its prompt runs to the right-side
  // metadata; a labeled row's prompt/project budgets subtract exactly this so
  // the truncation `…` lands right before the label.
  const attentionWidth = createMemo(() =>
    trailingLabelsWidth(props.session, !!props.sidebar),
  );

  // Prompt-floor budgeting shorthand: how many columns an inline prompt is
  // guaranteed on row 1 before the project cell starts yielding width. The
  // prompt truncates down to this floor first; only then does the path give
  // up space. Bounded by the prompt's own width so a short one reserves less.
  const PROMPT_MIN = 16;
  /** What the project cell keeps before an inline prompt gets anything. */
  const PROJECT_MIN = 12;

  // The text the row's flexible cell will actually render, so the floor above
  // reserves against the real content rather than assuming `prompt`. Empty
  // when the row has no flexible cell (or it has nothing to show).
  const flexTextOnRow = (row: ResolvedRow): string => {
    const entry = [...row.left, ...row.right].find((e) =>
      isFlexTextField(e.field),
    );
    if (!entry) return "";
    // Exactly what the cell will draw, so the floor reserves against real
    // content: a `summary` with no summary to show falls back to the prompt,
    // and one that would only repeat the block is not on the row at all.
    if (entry.field === "summary" && props.session.summary != null) {
      return props.session.summary;
    }
    return normalizePrompt(props.session.lastPrompt ?? "");
  };

  /** Columns `row` has for its project, free-width and flexible cells, after
   *  its fixed ones. Every budget below splits exactly this, so no cell is
   *  fitted to room the layout then clips. */
  const roomOn = (row: 1 | 2): number =>
    rowRoom(
      columns(),
      row,
      props.session,
      effectiveWidth(),
      !!props.sidebar,
      props.iconStyle,
    );

  const rowAt = (row: 1 | 2) => (row === 1 ? columns().row1 : columns().row2);
  const entriesOn = (row: 1 | 2) => [...rowAt(row).left, ...rowAt(row).right];
  const hasProject = (row: 1 | 2) =>
    entriesOn(row).some((e) => e.field === "project");

  /** Columns the row's flexible text is guaranteed, its gap included. */
  const flexFloor = (row: 1 | 2): number =>
    rowHasFlexText(rowAt(row))
      ? Math.min(displayWidth(flexTextOnRow(rowAt(row))), PROMPT_MIN) + 1
      : 0;

  /** The row's `cwd` and `branch` cells. An empty one is drawn on row 1 only,
   *  where it still takes a gap. */
  const textCells = (row: 1 | 2) =>
    entriesOn(row)
      .filter((e) => e.field === "cwd" || e.field === "branch")
      .map((e) => ({
        field: e.field,
        width: freeTextWidth(props.session, e.field),
      }))
      .filter((c) => c.width > 0 || row === 1);

  /**
   * Budget for a `cwd` or `branch` cell, whose text has no width of its own.
   * They share what the project and flexible cells' minimums leave, and a
   * short one lends the other what it does not use.
   */
  const maxTextLen = (row: 1 | 2, field: ColumnField): number => {
    const cells = textCells(row);
    const filler = (hasProject(row) ? PROJECT_MIN + 1 : 0) + flexFloor(row);
    // Without a filler the row's spacer takes a gap of its own.
    const free = roomOn(row) - (filler || 1) - (cells.length - 1);
    const others = cells
      .filter((c) => c.field !== field)
      .reduce((sum, c) => sum + c.width, 0);
    return Math.max(0, Math.floor(free / cells.length), free - others);
  };

  /** Columns those cells draw, gaps included. */
  const textCellsWidth = (row: 1 | 2): number =>
    textCells(row).reduce(
      (sum, c) => sum + Math.min(c.width, maxTextLen(row, c.field)) + 1,
      0,
    );

  // Budget for the project cell's `…` truncation: the row's room less the
  // free-width cells and the prompt's floor. Reads only the raw prompt width
  // (capped at PROMPT_MIN), never maxFlexLen, so maxFlexLen can depend on the
  // fitted project width without a cycle.
  const projectBudget = (row: 1 | 2): number => {
    const floor = flexFloor(row);
    const room = roomOn(row) - textCellsWidth(row);
    return Math.max(0, Math.min(PROJECT_MIN, room - 1), room - floor);
  };
  const maxProjectLen = createMemo(() => projectBudget(hasProject(1) ? 1 : 2));

  // Budget for a flexible text cell on ONE row: what the row's other cells
  // leave. No floor: a minimum wider than the real room is text the layout
  // chops with no `…`.
  //
  // Per row, because a custom layout can flex on both (`row1.left:
  // [summary]` over `row2.left: [prompt]`). Budgeting them together charged
  // row 2 for row 1's siblings and for an attention cell it does not have,
  // truncating a prompt with most of its line still empty.
  const flexBudgetFor = (row: 1 | 2): number => {
    const project = entriesOn(row).find((e) => e.field === "project");
    const projectWidth = project
      ? projectCellWidth(
          props.session,
          project.mode,
          maxProjectLen(),
          maxBranchLen(),
        ) + 1
      : 0;
    return Math.max(0, roomOn(row) - textCellsWidth(row) - projectWidth);
  };

  // One memo per row rather than one per cell: both rows recompute on the
  // same inputs, and a row's cells all share the answer.
  const maxPromptLenRow1 = createMemo(() => flexBudgetFor(1));
  const maxPromptLenRow2 = createMemo(() => flexBudgetFor(2));
  const maxFlexLen = (row: 1 | 2) =>
    row === 1 ? maxPromptLenRow1() : maxPromptLenRow2();

  const ageFaded = createMemo(() => {
    void tick();
    return isAgeFaded(props.session, props.ageFadeAfter ?? 24, Date.now());
  });
  const agentColor = () => agentColorFor(props.session.agentType);

  const bgColor = () =>
    props.selected && !props.dimmed ? theme.surface : undefined;

  // Isolated so the 1s tick re-runs ONE memo per row; with the default
  // string equality, cells re-render only when the label text flips
  // (e.g. "3m" -> "4m"), not on every tick.
  const timeLabel = createMemo((): string => {
    void tick();
    return props.session.lastUserInputAt
      ? formatRelativeTime(new Date(props.session.lastUserInputAt))
      : props.session.lastActivityAt
        ? formatRelativeTime(new Date(props.session.lastActivityAt))
        : "-";
  });

  // One stable object whose getters read live sources. FieldCell captures
  // `ctx` once at mount (it destructures props), so every field must stay
  // readable-live through this object: a JSX expression reading a getter
  // subscribes to exactly the underlying signals, and rows mounted across
  // SSE deltas keep rendering fresh data without a remount.
  const ctx: FieldRenderContext = {
    get session() {
      return props.session;
    },
    get marked() {
      return props.marked;
    },
    get index() {
      return props.index;
    },
    get iconStyle() {
      return props.iconStyle;
    },
    get highlights() {
      return props.highlights;
    },
    get isActivePane() {
      return props.isActivePane;
    },
    get isActiveSession() {
      return props.isActiveSession;
    },
    get selected() {
      return (
        props.selected ||
        (props.session.status === "idle" &&
          props.session.attentionState !== null)
      );
    },
    get highlighted() {
      return props.selected && !props.dimmed;
    },
    get dimmed() {
      return props.dimmed;
    },
    get ageFaded() {
      return ageFaded();
    },
    get sidebar() {
      return props.sidebar;
    },
    get transcriptSnippet() {
      return props.transcriptSnippet;
    },
    get matchSource() {
      return props.matchSource;
    },
    get agentColor() {
      return agentColor();
    },
    get attentionColor() {
      return props.dimmed ? theme.border : getAttentionColor(props.session);
    },
    get attentionLabel() {
      return getAttentionLabel(props.session);
    },
    get paneInfo() {
      return props.session.tmuxTarget
        ? props.sharedTmuxSession
          ? props.session.tmuxTarget.slice(props.sharedTmuxSession.length + 1)
          : props.session.tmuxTarget
        : "";
    },
    get versionLabel() {
      return props.session.version ? formatVersion(props.session.version) : "-";
    },
    get agentLabel() {
      return getAgentDisplayName(props.session.agentType);
    },
    get agentShortLabel() {
      return getAgentShortCode(props.session.agentType);
    },
    get timeLabel() {
      return timeLabel();
    },
    get maxBranchLen() {
      return maxBranchLen();
    },
    get maxFlexLen() {
      return maxFlexLen;
    },
    get maxProjectLen() {
      return maxProjectLen();
    },
    maxTextLen,
  };

  const row2HasContent = createMemo(() =>
    rowHasContent(props.session, columns().row2),
  );

  /** Filter out entries whose field has no data — keeps row 2 from rendering blanks. */
  const filterRow = (row: ResolvedRow): ResolvedRow => ({
    left: row.left.filter((e) => visibleField(props.session, e.field)),
    right: row.right.filter((e) => visibleField(props.session, e.field)),
  });

  const row1 = createMemo(() => columns().row1);
  const row2 = createMemo(() => filterRow(columns().row2));

  // The lines SessionList already wrapped and measured this row by. Rendering
  // anything other than exactly these would desync the scroll math, so the
  // row never re-wraps — it only draws what it was handed.
  // The shared empty array rather than a fresh `[]`, so a row with no block
  // reads the same reference every time and the `<For>` below stays still.
  const promptBlock = () => props.promptBlock ?? EMPTY_PROMPT_BLOCK;
  const bandTarget = () =>
    props.needsYou &&
    props.sidebar &&
    props.session.tmuxTarget &&
    !drawsPaneTarget(columns(), props.session);
  /** Where row 2's text starts: its leading spacer plus the gap after it. */
  const contentIndent = () => {
    const indent = row2LeadingIndent(row1().left, props.iconStyle);
    return indent > 0 ? indent + 1 : 0;
  };
  const rowHeight = () =>
    1 +
    (row2HasContent() ? 1 : 0) +
    promptBlock().length +
    (bandTarget() ? 1 : 0);

  return (
    <box width="100%" height={rowHeight()} flexDirection="column">
      <Show when={props.isActiveSession}>
        <box
          position="absolute"
          left={0}
          top={0}
          width={1}
          height={rowHeight()}
        >
          <Index each={Array.from({ length: rowHeight() })}>
            {() => <Text fg={agentColor()}>▎</Text>}
          </Index>
        </box>
      </Show>
      <box
        width="100%"
        flexDirection="column"
        paddingLeft={1}
        paddingRight={1}
        backgroundColor={bgColor()}
        onMouseDown={(event) => {
          if (event.button === MouseButton.LEFT) {
            event.preventDefault();
            event.stopPropagation();
            props.onActivate?.();
          } else if (event.button === MouseButton.RIGHT) {
            event.preventDefault();
            event.stopPropagation();
            props.onContextMenu?.(event);
          }
        }}
      >
        <RowRender
          row={row1()}
          rowIndex={1}
          ctx={ctx}
          showAttention
          attentionWidth={attentionWidth()}
        />
        <Show when={row2HasContent()}>
          <RowRender
            row={row2()}
            rowIndex={2}
            ctx={ctx}
            leadingIndent={row2LeadingIndent(row1().left, props.iconStyle)}
          />
        </Show>
        {/* LAST, below row 2 rather than between the two rows. Row 2 is the
            row's other identity line (the agent's summary, the PR, the
            timestamp) and the block is a paragraph of prompt, so putting the
            paragraph first buried the short line that names the session and
            left a list of rows hard to scan. The row now reads shortest to
            longest. Height is a sum, so neither `rowHeight` here nor
            SessionList's `sessionLines` changes. */}
        <Show when={bandTarget()}>
          <box paddingLeft={contentIndent()} height={1}>
            <Text fg={dimColor(ctx, theme.subtext)} wrapMode="none">
              {abbreviateTarget(
                props.session.tmuxTarget ?? "",
                Math.max(1, effectiveWidth() - ROW_INSET - contentIndent()),
              )}
            </Text>
          </box>
        </Show>
        <For each={promptBlock()}>
          {(line) => (
            <box flexDirection="row">
              <box width={PROMPT_BLOCK_INDENT} flexShrink={0} />
              <Text fg={dimColor(ctx, theme.overlay)}>{line}</Text>
            </box>
          )}
        </For>
      </box>
    </box>
  );
};

/**
 * Whether a field should be rendered when it has no data.
 * Row-1 fields like `status` always render (they have a state to display);
 * pure-text fields like `prompt` would render an empty cell, so we hide them.
 * `window` is not hidden: its cell is a fixed-width column, and hiding it
 * on rows with no tmux target would shift the cells after it left by the
 * column width, so mixed lists would not line up. The cell renders blank
 * instead (see the `window` case in `FieldCell`).
 */
function visibleField(session: EnrichedSession, field: ColumnField): boolean {
  switch (field) {
    case "prompt":
    case "cwd":
    case "branch":
    case "pr":
    case "summary":
      return hasFieldData(session, field);
    default:
      return true;
  }
}

/** Natural width of a cell that draws its text at whatever length it has, or
 *  0 for every other field (and for one with nothing to draw). */
function freeTextWidth(session: EnrichedSession, field: ColumnField): number {
  if (field === "cwd")
    return displayWidth(shortenCwd(session.paneCwd ?? session.cwd));
  if (field === "branch" && session.gitBranch)
    return displayWidth(session.gitBranch) + (session.isWorktree ? 1 : 0);
  return 0;
}
