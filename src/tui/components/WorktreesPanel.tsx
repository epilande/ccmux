import { wrapText } from "../utils/format";
import { GroupHeader, RULE_LENGTH } from "./GroupHeader";
import {
  badgeText,
  branchPRs,
  badgeColor,
  factsText,
  narrowedTotal,
} from "../utils/repo-facts";
import type { EnrichedSession } from "../../types";
import {
  WorktreePreview,
  type WorktreePreviewHeader,
  type WorktreePreviewTarget,
} from "./WorktreePreview";
import { getAgentDisplayName } from "../../lib/agents";
import { viewTitle, type ViewMemory } from "../actions";
import type { RepoFactsResponse } from "../../daemon/repo-facts";
import type { Component } from "solid-js";

import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";

import { useKeyboard, useRenderer } from "@opentui/solid";

import type { KeyEvent, MouseEvent, ScrollBoxRenderable } from "@opentui/core";

import { MouseButton, TextAttributes } from "@opentui/core";

import { basename, resolve, sep } from "node:path";

import { getDaemonUrl } from "../../lib/config";
import { normalizePath } from "../../daemon/worktree-git";

import type {
  PRState,
  PruneCandidate,
  PruneOutcome,
  PruneRunResult,
  PruneScan,
  PruneSkip,
  ScanResponse,
  WorktreeSession,
} from "../../daemon/worktree-prune";

import {
  describeHttpFailure,
  normalizeScan,
} from "../../daemon/worktree-prune";

import type {
  WorktreeListResponse,
  WorktreeRow,
} from "../../daemon/worktree-list";

import {
  PRUNE_MARKS,
  ignoredFate,
  pruneHeadline,
  summarizePrune,
  type PruneLine,
} from "../../lib/prune-summary";

import type { SessionStatus } from "../../types/session";

import { displayWidth, padStartWidth, truncateText } from "../utils/format";

import {
  fitSegments,
  orderRepos,
  type RowSegment,
  scrollTargetFor,
  unhandled,
  type VisualLayout,
} from "./row-segments";

import {
  CONFIRM_HINTS,
  FOOTER_BAR_ROWS,
  FooterBar,
  HintLine,
  SEARCH_HINTS,
  removalResultHints,
} from "./Footer";
import {
  FilterInput,
  handleFilterKey,
  matchesFilter,
  noMatchText,
} from "./ListFilter";
import { DIMMED_OPACITY } from "../theme";

import { useStatusIcon } from "../utils/useStatusIcon";

import { useSharedTerminalDimensions } from "../utils/use-shared-dimensions";

import {
  DOT_SPINNER_FRAMES,
  getStatusIcon,
  statusIconWidth,
  type IconStyle,
} from "../../lib/icons";
import { getStatusColor } from "./StatusBadge";

import { theme } from "../theme";
import { rowText } from "../text-roles";
import { Text } from "./Text";

/** Where the `/worktrees` read is. It knows nothing about removal. */
type ListStatus = "loading" | "list" | "error";
/** Where a removal is, from its prompts to its result. Owned by the removal
 *  flow alone: no read settling may write it, or a refreshed list landing
 *  mid-removal would re-arm the action keys while the POST is in flight. */
type Removal = "none" | "dirty" | "confirm" | "running" | "done" | "error";
/** What the panel shows: a removal in progress wins over the list. */
type Phase = ListStatus | Exclude<Removal, "none">;

const LIST_TIMEOUT_MS = 20_000;

const SCAN_TIMEOUT_MS = 60_000;

const RUN_TIMEOUT_MS = 10 * 60_000;

/** The column between the list and the preview's border, so a row's
 *  right-aligned agents cell does not touch it. */
const PREVIEW_GAP = 1;
/** The scrollbar's column, which `listWidth` leaves room for only without a
 *  preview. */
const SCROLLBAR_GUTTER = 1;

export interface WorktreePanelRow {
  kind: "worktree";
  /**
   * What the cursor, the scroll layout and the selection sets key by.
   *
   * The worktree's own absolute path.
   */
  key: string;
  row: WorktreeRow;
  /** Set only when the scan proved a removal reason. Gates prune selection. */
  candidate: PruneCandidate | null;
  /** Set when the scan deliberately withheld this worktree. */
  skip: PruneSkip | null;
  /** PR to badge the row with, from either half of the scan. */
  pr: PRState | null;
}

export type PanelRow = WorktreePanelRow;

export interface WorktreesPanelProps {
  activeSessionId?: string | null;
  facts?: RepoFactsResponse;
  memory?: ViewMemory;
  onRemember?: (memory: ViewMemory) => void;
  embedded?: boolean;
  /** False when `showTabs` is off, so the footer does not offer `h/l`. */
  tabs?: boolean;
  enabled?: boolean;
  onNavigate?: (event: KeyEvent, repo: string | null) => boolean;
  onScope?: (repo: string | null) => void;
  onRefresh?: () => void;
  onModalChange?: (active: boolean) => void;
  /** Whether the preview is on a repo header, which draws its open counts. */
  onRepoPreview?: (shown: boolean) => void;
  onNew?: (cwd: string) => void;
  onRestart?: (id: string) => void;
  onKillAll?: (ids: string[]) => void;
  /** Null includes all known repositories; cwd adds the picker's repository. */
  repo: string | null;
  cwd: string;
  compact?: boolean;
  iconStyle?: IconStyle;
  /** Stable worktree path for review and dialog round trips. */
  initialCursor?: string | null;
  /** Return opens may reuse the last completed classification once. */
  isReturn?: boolean;
  onClose: () => void;
  onJump: (session: WorktreeSession) => void;
  onSpawn: (target: {
    cwd: string;
    existingWorktree: string | null;
    panelScope: string | null;
    /** Registered paths from this destination's repo, used to resolve
     *  ownership when one checkout is nested inside another. */
    sameRepoRegisteredRoots: readonly string[];
    cursor?: string;
  }) => void;
  onReview?: (target: {
    branch?: boolean;
    path: string;
    sessionId: string | null;
    panelScope: string | null;
  }) => void;
  /** Explicit so tests cannot launch a browser or write the real clipboard. */
  effects: PanelEffects;
  /** A dialog opened from this view sits over it: the view stays, dimmed,
   *  so it is still the view the user is in. */
  dimmed?: boolean;
  /** The preview beside the list, as App's `P` and `Alt+H/L` set it. Never
   *  drawn in the sidebar's compact overlay. */
  showPreview?: boolean;
  previewWidth?: number;
  /** App owns focus (`Tab`) and its scroll keys; this only colors the
   *  frame and hands App the scrollbox to scroll. */
  previewFocused?: boolean;
  onPreviewScrollbox?: (ref: ScrollBoxRenderable) => void;
  /** The full session behind a worktree's session id, for its summary. */
  sessionById?: (id: string) => EnrichedSession | undefined;
}

export function partitionSelection(
  candidates: PruneCandidate[],
  selected: ReadonlySet<string>,
  dirtyOk: ReadonlySet<string>,
): { removable: PruneCandidate[]; blockedDirty: PruneCandidate[] } {
  const removable: PruneCandidate[] = [];
  const blockedDirty: PruneCandidate[] = [];
  for (const candidate of candidates) {
    if (!selected.has(candidate.path)) continue;
    if (candidate.dirty && !dirtyOk.has(candidate.path)) {
      blockedDirty.push(candidate);
    } else {
      removable.push(candidate);
    }
  }
  return { removable, blockedDirty };
}

export function worktreeHoldsPath(
  worktreePath: string,
  candidate: string,
  sameRepoRegisteredRoots: readonly string[],
): boolean {
  if (!candidate) return false;
  const root = resolve(normalizePath(worktreePath));
  const path = resolve(normalizePath(candidate));
  if (path !== root && !path.startsWith(root + sep)) return false;

  let deepest = root;
  for (const registered of sameRepoRegisteredRoots) {
    const registeredRoot = resolve(normalizePath(registered));
    if (
      registeredRoot.length > deepest.length &&
      (path === registeredRoot || path.startsWith(registeredRoot + sep))
    ) {
      deepest = registeredRoot;
    }
  }
  return deepest === root;
}

function prColor(pr: PRState): string {
  switch (pr.state) {
    case "OPEN":
      return theme.green;
    case "MERGED":
      return theme.mauve;
    case "CLOSED":
      return theme.peach;
    default:
      return unhandled(pr.state, theme.subtext);
  }
}

export function formatTracking(row: WorktreeRow): string {
  if (!row.upstream) return "";
  if (row.upstream.gone) return "branch gone";
  return [
    row.upstream.ahead ? `↑${row.upstream.ahead}` : "",
    row.upstream.behind ? `↓${row.upstream.behind}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

function rowSessions(entry: WorktreePanelRow): WorktreeSession[] {
  return entry.row.sessions.length
    ? entry.row.sessions
    : (entry.candidate?.sessions ?? []);
}

export function describeSessions(
  sessions: WorktreeSession[],
  compact = false,
): string {
  if (!sessions.length) return "";
  if (sessions.length === 1) return getAgentDisplayName(sessions[0]!.agentType);
  const status = leadStatus(sessions);
  const count = sessions.filter((session) => session.status === status).length;
  if (compact)
    // The session list's own glyphs: `◆` is the background-agent row's.
    // Working is the spinner's first frame, its static form.
    return `${sessions.length} (${count}${status === "working" ? DOT_SPINNER_FRAMES[0] : getStatusIcon(status, null)})`;
  return count === sessions.length
    ? `${count} agents ${status}`
    : `${sessions.length} agents, ${count} ${status}`;
}

export const DIRTY_UNCOUNTED = "uncommitted work";

export function dirtyPhrases(row: WorktreeRow): string[] {
  if (!row.dirty.dirty) return [];
  const parts: string[] = [];
  if (row.dirty.modified > 0) parts.push(`${row.dirty.modified} modified`);
  if (row.dirty.untracked > 0) parts.push(`${row.dirty.untracked} untracked`);
  return parts.length > 0 ? parts : [DIRTY_UNCOUNTED];
}

export function describeReason(candidate: PruneCandidate): string {
  switch (candidate.reason) {
    // The daemon's own detail already words these well and carries the
    // number even in the cases where the candidate's `pr` did not survive the
    // trip, so it is the fallback rather than a bare "PR merged".
    case "pr-merged":
      return candidate.pr
        ? `PR #${candidate.pr.number} merged`
        : candidate.detail;
    case "pr-closed":
      return candidate.pr
        ? `PR #${candidate.pr.number} closed`
        : candidate.detail;
    case "upstream-gone":
      return "branch gone";
    case "merged-locally":
      // `merged into origin/main` names a remote the reader did not ask
      // about. Cosmetic only: an unrecognized wording passes through intact.
      return candidate.detail.replace(/\borigin\//g, "");
    default:
      // A reason only a newer daemon knows about. Its own sentence is the one
      // thing about it that is guaranteed to be true, and the alternative is
      // a checkbox with nothing next to it.
      return unhandled(candidate.reason, candidate.detail);
  }
}

function describePR(pr: PRState): string {
  return `PR #${pr.number} ${pr.state.toLowerCase()}`;
}

function leadStatus(sessions: WorktreeSession[]): SessionStatus {
  if (sessions.some((s) => s.status === "waiting")) return "waiting";
  if (sessions.some((s) => s.status === "working")) return "working";
  return "idle";
}

export function endsSessions(candidate: PruneCandidate | null): boolean {
  return (candidate?.sessions.length ?? 0) > 0;
}

export function rowLabel(entry: WorktreePanelRow): string {
  return entry.row.isMain ? "main checkout" : entry.row.name;
}

export function rowBranch(entry: PanelRow): string {
  // A PR's head ref goes on the detail line instead. Its label is already the
  // full width of a title, so a second column beside it has nowhere to start.
  if (entry.kind !== "worktree") return "";
  const row = entry.row;
  if (row.detached || !row.branch) return "detached";
  if (row.branch === rowLabel(entry)) return "";
  if (row.isMain && (row.branch === "main" || row.branch === "master")) {
    return "";
  }
  return row.branch;
}

/** Columns a row spends before its name: active bar, index, glyph, and a
 *  margin. */
const ROW_PREFIX = 6;
/** The removable label's indent: its `─ ` ends where the names start. */
const LABEL_INDENT = 3;
/** Widest the name and branch columns grow; longer cells truncate. */
const NAME_COLUMN_MAX = 28;
const BRANCH_COLUMN_MAX = 32;
/** The gap before the branch column, and the spacer before the facts. */
const BRANCH_GAP = 2;
const FACTS_GAP = 2;

/** A list narrower than this draws two-line rows: the name and branch, then
 *  the facts and agents. Above a 40-column terminal, and above the list's
 *  share of an 80-column one with its preview open. */
const TWO_LINE_BELOW = 50;
/** Where a row's name starts, and so where its second line does, with a
 *  one-column glyph. */
const DETAIL_INDENT = 5;
/** On a two-line row the name keeps this much before the branch is given
 *  any, and the branch asks for this much of what is left. */
const TWO_LINE_NAME_MIN = 20;
const TWO_LINE_BRANCH_WANT = 12;
/** A phrase cut below this says nothing, so it drops whole. */
const PHRASE_CUT_MIN = 8;

/** One fact about a row, and how it reads when the line is short of room:
 *  an empty `short` is a fact the phrase before it has taken in. */
interface RowPhrase extends RowSegment {
  short?: string;
}

/** The first line of a two-line row. A branch it has no room for is handed
 *  to the second line, as `moved`. */
export function fitTwoLineName(
  nameWidth: number,
  branch: string,
  width: number,
): { name: number; branch: number; moved: string } {
  const branchWidth = displayWidth(branch);
  if (!branchWidth)
    return { name: Math.min(nameWidth, width), branch: 0, moved: "" };
  const name = Math.min(
    nameWidth,
    width,
    Math.max(
      TWO_LINE_NAME_MIN,
      width - BRANCH_GAP - Math.min(branchWidth, TWO_LINE_BRANCH_WANT),
    ),
  );
  const left = width - name - BRANCH_GAP;
  if (left >= Math.min(branchWidth, PHRASE_CUT_MIN))
    return { name, branch: Math.min(branchWidth, left), moved: "" };
  return { name: Math.min(nameWidth, width), branch: 0, moved: branch };
}

const segmentsWidth = (segments: RowSegment[]) =>
  segments.reduce((n, segment) => n + displayWidth(segment.text), 0);

/** `phrases` two columns apart, cut to `width`. The one that straddles the
 *  edge is cut only where enough of it is left to read. */
function fitPhrases(phrases: RowSegment[], width: number): RowSegment[] {
  const kept: RowSegment[] = [];
  let used = 0;
  for (const phrase of phrases) {
    const gap = kept.length ? FACTS_GAP : 0;
    const room = width - used - gap;
    const whole = displayWidth(phrase.text);
    if (whole > room && room < PHRASE_CUT_MIN) break;
    kept.push({
      fg: phrase.fg,
      text: " ".repeat(gap) + truncateText(phrase.text, room),
    });
    if (whole > room) break;
    used += gap + whole;
  }
  return kept;
}

/**
 * The second line of a two-line row: its facts, then its agents at the right
 * edge. Short of room, the facts take their short forms, and then the agents
 * go if they are `optional`: a lone one the status glyph on the first line
 * already shows. A count of several never is. `moved` is the branch the first
 * line had no room for: last, it takes only what the facts leave.
 */
export function fitTwoLineDetail(
  phrases: RowPhrase[],
  agents: { text: string; optional: boolean },
  moved: RowSegment | null,
  width: number,
): { facts: RowSegment[]; agents: string } {
  const agentsCell = truncateText(agents.text, Math.floor(width / 2));
  const beside =
    width - (agentsCell ? displayWidth(agentsCell) + FACTS_GAP : 0);
  const short = phrases
    .map((phrase) => ({ fg: phrase.fg, text: phrase.short ?? phrase.text }))
    .filter((phrase) => phrase.text);
  const fits = (facts: RowSegment[], room: number) =>
    segmentsWidth(facts) + FACTS_GAP * Math.max(0, facts.length - 1) <= room;
  const lay = (facts: RowSegment[], room: number) =>
    fitPhrases(moved ? [...facts, moved] : facts, room);
  if (fits(phrases, beside))
    return { facts: lay(phrases, beside), agents: agentsCell };
  // Only for a fact that then shows more: the columns alone buy nothing.
  if (
    agents.optional &&
    segmentsWidth(fitPhrases(short, width)) >
      segmentsWidth(fitPhrases(short, beside))
  )
    return { facts: lay(short, width), agents: "" };
  return { facts: lay(short, beside), agents: agentsCell };
}

/** A row's name cell, worktree marker included: `name+`, attached the way
 *  the session list attaches it to a worktree's branch. */
export function nameText(entry: WorktreePanelRow): string {
  return entry.row.isMain ? "⌂ main checkout" : `${entry.row.name}+`;
}

/** The name cell fitted to `width`, truncating the name and never the
 *  worktree marker after it. */
function fitName(entry: WorktreePanelRow, width: number): string {
  if (entry.row.isMain) return truncateText(nameText(entry), width);
  const marker = "+";
  return (
    truncateText(entry.row.name, Math.max(1, width - marker.length)) + marker
  );
}

export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function pruneFullySucceeded(result: PruneRunResult): boolean {
  return (
    result.outcomes.length > 0 &&
    result.outcomes.every(
      (outcome) =>
        outcome.removed &&
        outcome.error == null &&
        outcome.steps.every((step) => step.ok),
    )
  );
}

/** The success note, down to its count where the footer's pinned keys leave
 *  no room for the rest: `removed …` would lose the one thing it says. */
function removalNotice(count: number, width: number): string {
  if (width < 42) return `removed ${count}`;
  return `removed ${plural(count, "worktree", "worktrees")}`;
}

/** The columns ahead of a removal result's name: its mark and a space. */
const RESULT_INDENT = 2;
/** The least a result's text keeps beside its name before it goes under it. */
const RESULT_TEXT_MIN = 40;

export interface CachedScan {
  scope: string | null;
  scan: PruneScan;
}

let lastCompletedScan: CachedScan | null = null;

export function cachedScanFor(
  cache: CachedScan | null,
  scope: string | null,
): PruneScan | null {
  return cache !== null && cache.scope === scope ? cache.scan : null;
}

export function resetScanCache(): void {
  lastCompletedScan = null;
}

/**
 * Why `x` refused. Only a mark can be "adjusted", so a row without one gets
 * its own reason: the same sentence the row and preview would give, or what
 * is missing when the scan found nothing to say about it.
 */
/** Where the removal classification stands. A failed scan is not a pending
 *  one: nothing will arrive until `R`, so it must not read as "scanning". */
export type ScanState = "pending" | "failed" | "done";

/** Why a row cannot be removed, in the words the row and preview use. */
function notRemovableReason(
  entry: Pick<WorktreePanelRow, "row" | "skip">,
  scan: ScanState,
): string {
  if (entry.skip?.reason) return entry.skip.reason;
  if (scan === "pending") return "still scanning";
  if (scan === "failed") return "removal scan failed; R retries";
  return "its branch has not been merged";
}

/**
 * Why `x` refused. A refused mark names the row, since marks outlive refreshes
 * and view switches and a row marked earlier can stop being removable. A row
 * without a mark gets its own reason.
 */
export function removalRefusal(
  blocked: Pick<WorktreePanelRow, "row" | "skip">[],
  target: "marks" | "row",
  scan: ScanState,
): string {
  // The main checkout never can go, so a linked row is the one worth naming.
  const entry = blocked.find((r) => !r.row.isMain) ?? blocked[0];
  if (!entry) return "Nothing removable selected";
  if (target === "marks") {
    const more = blocked.length > 1 ? ` (+${blocked.length - 1} more)` : "";
    return entry.row.isMain
      ? `Marked main checkout${more} cannot be removed; Space clears its mark`
      : `Marked ${entry.row.name}${more} is not removable: ${notRemovableReason(entry, scan)}; Space clears its mark`;
  }
  if (entry.row.isMain) return "The main checkout cannot be removed";
  return `Not removable: ${notRemovableReason(entry, scan)}`;
}

/** What `a` just did in Worktrees, where it marks only removable rows. */
export function markAllNote(
  rows: Pick<WorktreePanelRow, "row" | "candidate">[],
  scan: ScanState,
): string {
  const marked = rows.filter((r) => r.candidate);
  if (!marked.length) {
    if (scan === "pending") return "Waiting for removal classification";
    if (scan === "failed") return "Removal scan failed; R retries";
    return "Nothing here is removable";
  }
  const ending = marked.filter((r) => endsSessions(r.candidate)).length;
  const others = rows.filter((r) => !r.candidate && !r.row.isMain).length;
  return [
    `marked ${marked.length} removable`,
    ending ? ` (${ending} ${ending === 1 ? "ends an idle agent" : "end idle agents"})` : "",
    others ? `; ${others} not removable` : "",
  ].join("");
}

/** A short list of names: the first three, then a count. */
function nameList(names: string[]): string {
  const shown = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${shown} +${names.length - 3} more` : shown;
}

export function describeRemoval(
  worktrees: number,
  branches: number,
  /** The one worktree's name. Several are listed by `removalTargets`. */
  name?: string,
): string {
  const target = worktrees === 1 && name ? name : null;
  if (branches === 0) {
    return `Delete ${target ?? plural(worktrees, "worktree", "worktrees")}?`;
  }
  if (worktrees === 1 && branches === 1) {
    return `Delete ${target ?? "1 worktree"} and its branch?`;
  }
  return `Delete ${plural(worktrees, "worktree", "worktrees")} and ${plural(
    branches,
    "branch",
    "branches",
  )}?`;
}

/** The detail line naming a multi-row removal. One name is in the headline. */
export function removalTargets(names: string[]): string[] {
  return names.length < 2 ? [] : [nameList(names)];
}

export function removalDetails(opts: {
  includedDirty: number;
  blockedDirty: number;
  ignoredFiles: number;
  /** Idle agent sessions the removal will end, counted across the selection. */
  endingSessions: number;
  /** The worktrees those sessions sit in. */
  endingIn?: string[];
}): string[] {
  const lines: string[] = [];
  if (opts.includedDirty > 0) {
    lines.push(
      `including ${plural(opts.includedDirty, "worktree", "worktrees")} with uncommitted work`,
    );
  }
  // Named here as well as on the row, because the rows that carry it can be
  // off screen by the time the confirm is up. Not part of `destructive`: the
  // transcript file survives, so the red border stays with the one case that
  // loses work outright.
  if (opts.endingSessions > 0) {
    const where = opts.endingIn?.length ? ` in ${nameList(opts.endingIn)}` : "";
    lines.push(
      `ending ${plural(opts.endingSessions, "idle agent session", "idle agent sessions")}${where}`,
    );
  }
  if (opts.blockedDirty > 0) {
    lines.push(
      `skipping ${plural(opts.blockedDirty, "dirty worktree", "dirty worktrees")} (declined)`,
    );
  }
  if (opts.ignoredFiles > 0) {
    lines.push(
      `${plural(opts.ignoredFiles, "ignored file", "ignored files")} go too`,
    );
  }
  return lines;
}

/** The confirm's rows besides its text: border, title, two spacers, Y/N. */
const CONFIRM_CHROME = 6;

const RemovalConfirm: Component<{
  headline: string;
  /** Lines naming the targets: the first text to give way to a short panel. */
  targets?: string[];
  /** Consequences, kept whole while anything else can give. */
  details: string[];
  /** `details` with the names left out, for a panel too short for them. */
  compactDetails?: string[];
  destructive: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
  width: number;
  /** Rows the panel can give the box. */
  height: number;
  onConfirm: () => void;
  onCancel: () => void;
}> = (props) => {
  const boxWidth = () => Math.max(24, Math.min(56, props.width));
  /**
   * The headline, targets and consequences, fitted to the rows the panel has
   * left after the frame, the title, the two spacers and the Y/N row: a box
   * taller than the panel loses its title and its buttons off the edges.
   * Names give way first, since a consequence (ignored files going, agents
   * ending) may be disclosed nowhere else: the consequences drop the names
   * they repeat from the target list, then that list shrinks to one row,
   * then it goes. Only a panel too short even for that cuts the tail, the
   * last line kept ending in an ellipsis.
   */
  const body = createMemo(() => {
    const width = boxWidth() - 2;
    const room = Math.max(1, props.height - CONFIRM_CHROME);
    const wrapped = (lines: string[]) =>
      lines.flatMap((line) => wrapText(line, width));
    const unwrapped = (lines: string[]) =>
      lines.map((line) => truncateText(line, width));
    const targets = props.targets ?? [];
    const compact = props.compactDetails ?? props.details;
    const headline = wrapped([props.headline]);
    const tagged = (head: string[], rest: string[]) => [
      ...head.map((text) => ({ text, head: true })),
      ...rest.map((text) => ({ text, head: false })),
    ];
    for (const rest of [
      [...wrapped(targets), ...wrapped(props.details)],
      [...wrapped(targets), ...wrapped(compact)],
      [...unwrapped(targets), ...wrapped(compact)],
      wrapped(compact),
    ])
      if (headline.length + rest.length <= room) return tagged(headline, rest);
    const tight = tagged(unwrapped([props.headline]), unwrapped(compact));
    if (tight.length <= room) return tight;
    const kept = tight.slice(0, room);
    const last = kept[room - 1]!;
    last.text = truncateText(`${last.text}…`, width);
    return kept;
  });
  const boxHeight = () => CONFIRM_CHROME + body().length;
  return (
    <box
      position="absolute"
      top="50%"
      left="50%"
      width={boxWidth()}
      height={boxHeight()}
      marginTop={-Math.floor(boxHeight() / 2)}
      marginLeft={-Math.floor(boxWidth() / 2)}
      backgroundColor={theme.base}
      borderStyle="single"
      borderColor={props.destructive ? theme.red : theme.border}
      flexDirection="column"
      justifyContent="center"
      alignItems="center"
    >
      <Text fg={theme.text}>
        <strong>Remove worktrees?</strong>
      </Text>
      <box height={1} />
      {/* Red only when uncommitted work is actually going, so the one
          irreversible case does not read like the routine one. */}
      <For each={body()}>
        {(line) => (
          <Text
            fg={
              !line.head
                ? theme.overlay
                : props.destructive
                  ? theme.red
                  : theme.subtext
            }
          >
            {line.text}
          </Text>
        )}
      </For>
      <box height={1} />
      <box flexDirection="row">
        <box
          flexDirection="row"
          onMouseDown={(event) => {
            if (event.button === MouseButton.LEFT) props.onConfirm();
          }}
        >
          <Text fg={theme.green}>
            <strong>Y</strong>
          </Text>
          <Text fg={theme.overlay}> {props.confirmLabel ?? "confirm"} </Text>
        </box>
        <box
          flexDirection="row"
          onMouseDown={(event) => {
            if (event.button === MouseButton.LEFT) props.onCancel();
          }}
        >
          <Text fg={theme.red}>
            <strong>N</strong>
          </Text>
          <Text fg={theme.overlay}> {props.cancelLabel ?? "cancel"}</Text>
        </box>
      </box>
    </box>
  );
};

export function clipboardArgv(
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  return platform === "darwin" ? ["pbcopy"] : null;
}

export function browserArgv(
  url: string,
  platform: NodeJS.Platform = process.platform,
): string[] | null {
  if (platform === "darwin") return ["open", url];
  if (platform === "win32") return null;
  return ["xdg-open", url];
}

export interface Osc52Writer {
  isOsc52Supported(): boolean;
  copyToClipboardOSC52(text: string): boolean;
}

export function copyToClipboard(
  text: string,
  writer: Osc52Writer | null,
  spawn: (argv: string[], text: string) => boolean = spawnClipboardHelper,
  platform: NodeJS.Platform = process.platform,
): { osc52: boolean; local: boolean } {
  const osc52 = Boolean(
    writer?.isOsc52Supported() && writer.copyToClipboardOSC52(text),
  );
  const argv = clipboardArgv(platform);
  const local = argv !== null && spawn(argv, text);
  return { osc52, local };
}

export function rowPRUrl(entry: WorktreePanelRow): string | null {
  return entry.pr?.url ?? null;
}

export function openInBrowser(
  url: string,
  spawn: (argv: string[]) => boolean = spawnDetached,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const argv = browserArgv(url, platform);
  return argv !== null && spawn(argv);
}

function spawnDetached(argv: string[]): boolean {
  try {
    const child = Bun.spawn(argv, {
      stdout: "ignore",
      stderr: "ignore",
    });
    void child.exited;
    return true;
  } catch {
    return false;
  }
}

export interface PanelEffects {
  /** Hand `url` to the desktop browser. False when there is no way to. */
  openUrl(url: string): boolean;
  /**
   * Put `text` on the clipboard by every channel available. The OSC 52
   * writer is the renderer, which the component owns, so it is passed in
   * rather than captured here.
   */
  copyText(
    text: string,
    writer: Osc52Writer | null,
  ): { osc52: boolean; local: boolean };
}

export const liveEffects: PanelEffects = {
  openUrl: (url) => openInBrowser(url),
  copyText: (text, writer) => copyToClipboard(text, writer),
};

function spawnClipboardHelper(argv: string[], text: string): boolean {
  try {
    const child = Bun.spawn(argv, {
      stdin: new TextEncoder().encode(text),
      stdout: "ignore",
      stderr: "ignore",
    });
    void child.exited;
    return true;
  } catch {
    return false;
  }
}

export const WorktreesPanel: Component<WorktreesPanelProps> = (props) => {
  const dims = useSharedTerminalDimensions();
  const renderer = useRenderer();
  const [listStatus, setListStatus] = createSignal<ListStatus>("loading");
  const [removal, setRemoval] = createSignal<Removal>("none");
  const phase = (): Phase => {
    const step = removal();
    return step === "none" ? listStatus() : step;
  };
  const [repos, setRepos] = createSignal<WorktreeListResponse["repos"]>([]);
  const [scan, setScan] = createSignal<PruneScan | null>(null);
  const [scanError, setScanError] = createSignal<string | null>(null);
  const scanState = (): ScanState =>
    scan() ? "done" : scanError() ? "failed" : "pending";
  const [scope, setScope] = createSignal(props.repo);
  const [cursor, setCursor] = createSignal<string | null>(
    props.initialCursor ?? props.memory?.cursor ?? null,
  );
  const [marks, setMarks] = createSignal(new Set<string>(props.memory?.marks));
  const [filter, setFilter] = createSignal(props.memory?.filter ?? "");
  /** Whether the filter input has the keyboard. `/` enters, Esc leaves and
   *  clears, so a query never narrows the list with no input showing it, and
   *  a carried one opens in the filter. */
  const [filtering, setFiltering] = createSignal(filter() !== "");
  /** Dirty rows answered "skip" in the current removal, for its confirm. */
  const [declinedDirty, setDeclinedDirty] = createSignal(0);
  const [collapsed, setCollapsed] = createSignal(
    new Set<string>(props.memory?.collapsed),
  );
  const [chosen, setChosen] = createSignal<PruneCandidate[]>([]);
  const [dirtyQueue, setDirtyQueue] = createSignal<PruneCandidate[]>([]);
  const [dirtyOk, setDirtyOk] = createSignal(new Set<string>());
  const [result, setResult] = createSignal<PruneRunResult | null>(null);
  /** The result's full log is open under its summary lines. */
  const [resultLog, setResultLog] = createSignal(false);
  const [note, setNoteText] = createSignal("");
  const [measured, setMeasured] = createSignal(0);
  createEffect(() =>
    props.onRemember?.({
      scope: scope(),
      cursor: cursor(),
      marks: [...marks()],
      collapsed: [...collapsed()],
      filter: filter(),
    }),
  );
  createEffect(() =>
    props.onModalChange?.(["dirty", "confirm", "running"].includes(phase())),
  );
  let listBox: ScrollBoxRenderable | undefined;
  let resultsBox: ScrollBoxRenderable | undefined;
  let noteTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let loadedOnce = false;
  let pendingG = false;
  let pendingZ = false;
  onCleanup(() => {
    generation++;
    clearTimeout(noteTimer);
    props.onModalChange?.(false);
    props.onRepoPreview?.(false);
  });
  const width = () => Math.max(4, dims().width - (props.embedded ? 2 : 4));
  const previewShown = () => !!props.showPreview && !props.compact;
  const previewWidth = () => props.previewWidth ?? 50;
  /**
   * What the rows may spend: `width()` less the preview's share, by the
   * session list's own formula. The footer and the removal confirmation
   * still span the whole panel, so they keep `width()`.
   */
  const listWidth = () =>
    previewShown()
      ? Math.max(
          4,
          Math.floor((dims().width * (100 - previewWidth())) / 100) -
            PREVIEW_GAP,
        )
      : width();
  /** Bumped by `R`, so the preview re-reads past its caches too. */
  const [detailRefresh, setDetailRefresh] = createSignal(0);
  // The header's label budget, from the scrollbox viewport the rows are laid
  // out inside (the row budgets above are a separate, deliberately
  // conservative, estimate). The header is drawn flush right because the
  // rows here have no right padding of their own. A viewport not yet laid
  // out reports 0, not undefined, hence `||`. `measured` bumps on every
  // viewport resize, which is what makes this reactive.
  const headerWidth = () => {
    void measured();
    return listBox?.viewport.width || listWidth();
  };
  const groups = createMemo(() => {
    const candidates = new Map(
      scan()?.candidates.map((c) => [c.path, c]) ?? [],
    );
    const skipped = new Map(scan()?.skipped.map((c) => [c.path, c]) ?? []);
    const open = new Map(scan()?.open?.map((c) => [c.path, c.pr]) ?? []);
    return orderRepos(repos(), scope()).map((repo) => ({
      ...repo,
      rows: repo.worktrees.map((row) => ({
        kind: "worktree" as const,
        key: row.path,
        row,
        candidate: candidates.get(row.path) ?? null,
        skip: skipped.get(row.path) ?? null,
        pr: open.get(row.path) ?? candidates.get(row.path)?.pr ?? null,
      })),
    }));
  });
  const cachedPRs = (entry: WorktreePanelRow) =>
    branchPRs(
      {
        mainRepoRoot: entry.row.repoRoot,
        worktreeRoot: entry.row.path,
        gitBranch: entry.row.branch,
      },
      props.facts?.repos ?? [],
    );
  const searching = () => filter().trim() !== "";
  /** What a row is found by: its name, branch and repo, and the number and
   *  title of every PR it could be badged with. */
  const haystack = (entry: WorktreePanelRow) =>
    [
      rowLabel(entry),
      entry.row.branch ?? "",
      entry.row.repoName,
      ...cachedPRs(entry).map((pr) => `PR #${pr.id} ${pr.title ?? ""}`),
      entry.pr ? `PR #${entry.pr.number} ${entry.pr.title ?? ""}` : "",
    ].join(" ");
  /** The groups the search leaves, without the repos it empties. */
  const visible = createMemo(() =>
    searching()
      ? groups()
          .map((repo) => ({
            ...repo,
            rows: repo.rows.filter((r) => matchesFilter(haystack(r), filter())),
          }))
          .filter((repo) => repo.rows.length > 0)
      : groups(),
  );
  /** A search looks inside folded groups, as the session list's does: Enter
   *  picks a row, and no key can unfold one while the input has them all. */
  const folded = (root: string) => !searching() && collapsed().has(root);
  type Item =
    | {
        kind: "header";
        key: string;
        repoRoot: string;
        repoName: string;
        rows: WorktreePanelRow[];
      }
    | WorktreePanelRow;
  /** The line over a repo's removable rows. Drawn and scrolled past, but not
   *  an `Item`: the cursor, the marks and the keys never see it. */
  type Label = { kind: "label"; key: string; count: number };
  /**
   * Every line the list draws. A repo's removable rows, exactly the ones `a`
   * marks, sit together below the rest. Until the scan answers, and when it
   * fails, no row has a candidate, so the repo is one plain list.
   */
  const lines = createMemo<(Item | Label)[]>(() =>
    visible().flatMap((repo): (Item | Label)[] => {
      const header: Item = {
        kind: "header",
        key: `repo:${repo.repoRoot}`,
        repoRoot: repo.repoRoot,
        repoName: repo.repoName,
        rows: repo.rows,
      };
      if (folded(repo.repoRoot)) return [header];
      const removable = repo.rows.filter((r) => r.candidate);
      if (!removable.length) return [header, ...repo.rows];
      return [
        header,
        ...repo.rows.filter((r) => !r.candidate),
        {
          kind: "label",
          key: `removable:${repo.repoRoot}`,
          count: removable.length,
        },
        ...removable,
      ];
    }),
  );
  /** What the cursor walks. */
  const items = createMemo(() =>
    lines().filter((line): line is Item => line.kind !== "label"),
  );
  const rows = createMemo(() =>
    items().filter((r): r is WorktreePanelRow => r.kind === "worktree"),
  );
  const current = createMemo(
    () => items().find((r) => r.key === cursor()) ?? null,
  );
  const currentRepo = () => {
    const row = current();
    return row?.kind === "header"
      ? row.repoRoot
      : (row?.row.repoRoot ?? scope());
  };
  createEffect(() => {
    const live = items();
    const key = cursor();
    if (!live.length || live.some((r) => r.key === key)) return;
    setCursor(live.find((r) => r.kind === "worktree")?.key ?? live[0]!.key);
  });
  /** A note that stays until something replaces it. Every note goes through
   *  here, so a flash's timer never outlives its own note. */
  function setNote(message: string) {
    clearTimeout(noteTimer);
    setNoteText(message);
  }
  /** A note that leaves on its own. */
  function flash(message: string) {
    setNote(message);
    noteTimer = setTimeout(() => setNoteText(""), 2_000);
  }
  function load(refresh = false) {
    const gen = ++generation;
    const seedFromCache = props.isReturn && !loadedOnce;
    loadedOnce = true;
    setNote("");
    setScanError(null);
    setScan(null);
    setListStatus(repos().length ? "list" : "loading");
    // A new read ends a removal that has not been sent (its prompts were
    // about the rows being replaced) and the result or error screen of one
    // that finished. One in flight is left alone: only its own answer may
    // end it.
    setRemoval((step) => (step === "running" ? step : "none"));
    const query = new URLSearchParams({ cwd: props.cwd });
    if (scope()) query.set("repo", scope()!);
    void fetch(`${getDaemonUrl()}/worktrees?${query}`, {
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(describeHttpFailure(response.status));
        const data = (await response.json()) as WorktreeListResponse;
        if (gen !== generation) return;
        // Read before it is stored: an answer that is not a list throws here,
        // into the catch, instead of in every memo built on it.
        const live = new Set(
          data.repos.flatMap((r) => r.worktrees.map((w) => w.path)),
        );
        setRepos(data.repos);
        setListStatus("list");
        setMarks((prev) => new Set([...prev].filter((p) => live.has(p))));
      })
      .catch((error: unknown) => {
        if (gen !== generation) return;
        setNote(String(error));
        setListStatus("error");
      });
    const cached =
      !refresh && seedFromCache
        ? cachedScanFor(lastCompletedScan, scope())
        : null;
    if (cached) {
      setScan(cached);
      return;
    }
    void fetch(`${getDaemonUrl()}/worktrees/prune-candidates?${query}`, {
      signal: AbortSignal.timeout(SCAN_TIMEOUT_MS),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(describeHttpFailure(response.status));
        const data = normalizeScan((await response.json()) as ScanResponse);
        if (gen !== generation) return;
        lastCompletedScan = { scope: scope(), scan: data };
        setScan(data);
      })
      .catch((error: unknown) => {
        if (gen === generation) setScanError(String(error));
      });
  }
  onMount(() => load());

  function rescope(next: string | null) {
    if (next === scope()) return;
    setScope(next);
    setRepos([]);
    setMarks(new Set<string>());
    load();
  }
  // Same-view W/N keeps this component mounted. Only the caller's filter is a
  // dependency: cursor, fetched rows and local s changes must not re-fetch.
  createEffect(on(() => props.repo, rescope));
  function move(delta: number) {
    const live = items();
    // An empty search result has no row to go to, and keeps the one it left.
    if (!live.length) return;
    const index = live.findIndex((r) => r.key === cursor());
    setCursor(live[Math.max(0, Math.min(live.length - 1, index + delta))]!.key);
  }
  function mark(paths: string[]) {
    setMarks((prev) => {
      const next = new Set(prev);
      const remove = paths.every((p) => next.has(p));
      for (const path of paths) {
        if (remove) next.delete(path);
        else next.add(path);
      }
      return next;
    });
  }
  function toggleGroup(root: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(root)) next.delete(root);
      else next.add(root);
      return next;
    });
  }
  function registeredPaths(repoRoot: string): string[] {
    return (
      repos()
        .find((repo) => repo.repoRoot === repoRoot)
        ?.worktrees.map((row) => row.path) ?? []
    );
  }
  function activate(item: Item) {
    if (item.kind === "header") {
      toggleGroup(item.repoRoot);
      return;
    }
    if (item.row.sessions[0]) props.onJump(item.row.sessions[0]);
    else
      props.onSpawn({
        cwd: item.row.path,
        existingWorktree: item.row.isMain ? null : item.row.path,
        sameRepoRegisteredRoots: registeredPaths(item.row.repoRoot),
        panelScope: scope(),
      });
  }
  function remove() {
    setNote("");
    const item = current();
    const targets = marks().size
      ? marks()
      : new Set(
          item?.kind === "header"
            ? item.rows.filter((r) => r.candidate).map((r) => r.key)
            : item
              ? [item.key]
              : [],
        );
    // Only what the search shows: a mark it hides is kept but not acted on.
    const candidates = visible()
      .flatMap((g) => g.rows)
      .filter((r) => targets.has(r.key));
    const blocked = candidates.filter((r) => !r.candidate);
    if (blocked.length) {
      setNote(
        removalRefusal(blocked, marks().size ? "marks" : "row", scanState()),
      );
      return;
    }
    const pending = candidates.flatMap((r) =>
      r.candidate ? [r.candidate] : [],
    );
    if (!pending.length) {
      const state = scanState();
      setNote(
        state === "done"
          ? "No removable worktree selected"
          : state === "failed"
            ? "Removal scan failed; R retries"
            : "Waiting for removal classification",
      );
      return;
    }
    setChosen(pending);
    setDirtyOk(new Set<string>());
    setDeclinedDirty(0);
    const dirty = pending.filter((c) => c.dirty);
    setDirtyQueue(dirty);
    setRemoval(dirty.length ? "dirty" : "confirm");
  }
  function answerDirty(include: boolean) {
    const candidate = dirtyQueue()[0];
    if (!candidate) return;
    if (include) setDirtyOk((prev) => new Set(prev).add(candidate.path));
    else {
      setChosen((prev) => prev.filter((c) => c.path !== candidate.path));
      setDeclinedDirty((n) => n + 1);
    }
    const rest = dirtyQueue().slice(1);
    setDirtyQueue(rest);
    if (!rest.length) setRemoval(chosen().length ? "confirm" : "none");
  }
  async function runPrune() {
    if (!chosen().length) return;
    setRemoval("running");
    try {
      const response = await fetch(`${getDaemonUrl()}/worktrees/prune`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paths: chosen().map((c) => c.path),
          allowDirty: [...dirtyOk()],
          allowEndIdle: chosen()
            .filter(endsSessions)
            .map((c) => c.path),
          source: "picker",
          repo: scope(),
          cwd: props.cwd,
          callerPane: process.env.TMUX_PANE,
        }),
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
      const data = (await response.json()) as PruneRunResult & {
        error?: string;
      };
      if (!response.ok)
        throw new Error(data.error ?? `HTTP ${response.status}`);
      lastCompletedScan = null;
      setMarks(new Set<string>());
      props.onRefresh?.();
      if (pruneFullySucceeded(data)) {
        setRemoval("none");
        // After the reload, which starts by clearing the note.
        load();
        flash(removalNotice(data.outcomes.length, width()));
      } else {
        setResult(data);
        setResultLog(false);
        setRemoval("done");
      }
    } catch (error) {
      setNote(String(error));
      setRemoval("error");
    }
  }
  function setFilterText(value: string) {
    if (value === filter()) return;
    setFilter(value);
    // Enter picks the row under the cursor, and a repo header is no row.
    if (current()?.kind === "header") setCursor(null);
  }
  function clearFilter() {
    // The row a match was found on may be in a folded group: open it, before
    // the query goes, so the cursor stays on the row.
    const item = current();
    if (item?.kind === "worktree" && collapsed().has(item.row.repoRoot))
      toggleGroup(item.row.repoRoot);
    setFilter("");
    setFiltering(false);
  }
  useKeyboard((event: KeyEvent) => {
    if (props.enabled === false || event.defaultPrevented) return;
    // Ahead of everything below, which claims every key: while the filter is
    // open a letter is text, never a shortcut or an answer to a prompt.
    if (filtering()) {
      handleFilterKey(event, {
        move,
        clear: clearFilter,
        pick: () => {
          const item = current();
          // Not from the error screen, which draws no rows to pick from.
          if (phase() === "list" && item?.kind === "worktree") activate(item);
        },
        preview: (event) => props.onNavigate?.(event, currentRepo()),
      });
      return;
    }
    event.preventDefault();
    const key = event.name;
    const armedZ = pendingZ;
    pendingZ = false;
    if (key !== "g") pendingG = false;
    if (phase() === "running") {
      // The one key that is live: what follows it is typed, and the removal
      // may end before the typing does.
      if (key === "/") setFiltering(true);
      return;
    }
    if (phase() === "dirty") {
      if (key === "y" || key === "Y") answerDirty(true);
      else if (key === "n" || key === "N") answerDirty(false);
      else if (key === "escape") setRemoval("none");
      return;
    }
    if (phase() === "confirm") {
      if (key === "y" || key === "Y") void runPrune();
      else if (key === "n" || key === "N" || key === "escape")
        setRemoval("none");
      return;
    }
    if (props.onNavigate?.(event, currentRepo())) return;
    if (key === "R" || (key === "r" && event.shift)) {
      props.onRefresh?.();
      load(true);
      setDetailRefresh((n) => n + 1);
      return;
    }
    if (key === "q" || key === "escape") {
      props.onClose();
      return;
    }
    if (phase() === "done") {
      if (key === "j" || key === "down") resultsBox?.scrollBy(1);
      if (key === "k" || key === "up") resultsBox?.scrollBy(-1);
      if (key === "d" && !event.ctrl && !event.meta && !event.shift)
        setResultLog((open) => !open);
      if (key === "return" || key === "enter" || key === "/") load();
      // What `/` searches is the list, so it goes back there as Enter does.
      if (key === "/") setFiltering(true);
      return;
    }
    if (key === "/") {
      setFiltering(true);
      return;
    }
    if (phase() === "error") return;
    const item = current();
    if (armedZ) {
      if (key === "m") {
        setCollapsed(new Set(groups().map((g) => g.repoRoot)));
        return;
      }
      if (key === "r") {
        setCollapsed(new Set<string>());
        return;
      }
    }
    switch (key) {
      case "j":
      case "down":
        move(1);
        break;
      case "k":
      case "up":
        move(-1);
        break;
      case "n":
        if (event.ctrl) move(1);
        else
          props.onNew?.(
            item?.kind === "worktree"
              ? item.row.path
              : (currentRepo() ?? props.cwd),
          );
        break;
      case "p":
        if (event.ctrl) move(-1);
        break;
      case "r":
        if (item?.kind === "worktree" && item.row.sessions[0])
          props.onRestart?.(item.row.sessions[0].id);
        break;
      case "s": {
        const next = scope() ? null : currentRepo();
        rescope(next);
        props.onScope?.(next);
        break;
      }
      case "space":
      case " ":
        if (item)
          mark(
            item.kind === "header" ? item.rows.map((r) => r.key) : [item.key],
          );
        break;
      case "a":
      case "A":
        // Marks only ever feed removal, and `x` refuses a mark it cannot act
        // on, so "all" means all that can go. Every repo holds a main checkout
        // that never can, which would otherwise make this a dead end.
        if (key === "A" || event.shift) {
          setMarks(new Set<string>());
          break;
        }
        // Until classification answers there is nothing to mark from, and
        // trading the marks for that nothing would drop a selection `x` still
        // acts on. Say why instead; A remains the way to clear them.
        if (scanState() !== "done") {
          flash(markAllNote([], scanState()));
          break;
        }
        setMarks(
          new Set(
            rows()
              .filter((r) => r.candidate)
              .map((r) => r.key),
          ),
        );
        flash(markAllNote(rows(), scanState()));
        break;
      case "x":
      case "X":
        if (key === "X" || event.shift)
          props.onKillAll?.(
            rows().flatMap((r) => r.row.sessions.map((s) => s.id)),
          );
        else remove();
        break;
      case "return":
      case "enter":
        if (item) activate(item);
        break;
      case "d":
      case "D":
        if (!event.ctrl && item?.kind === "worktree")
          props.onReview?.({
            path: item.row.path,
            sessionId: item.row.sessions[0]?.id ?? null,
            panelScope: scope(),
            branch: key === "D" || event.shift,
          });
        break;
      case "y":
        if (item?.kind === "worktree") {
          const copied = props.effects.copyText(item.row.path, renderer);
          flash(
            copied.osc52 || copied.local
              ? `copied ${item.row.name}`
              : "copy needs OSC 52 or pbcopy",
          );
        }
        break;
      case "o":
        if (item?.kind === "worktree") {
          const url =
            branchPRs(
              {
                mainRepoRoot: item.row.repoRoot,
                worktreeRoot: item.row.path,
                gitBranch: item.row.branch,
              },
              props.facts?.repos ?? [],
            )[0]?.href ?? rowPRUrl(item);
          if (url)
            flash(
              props.effects.openUrl(url)
                ? `opened ${url}`
                : "no browser opener here",
            );
          else flash("No GitHub PR on this row");
        }
        break;
      case "g":
      case "G":
        if (key === "G" || event.shift) setCursor(items().at(-1)?.key ?? null);
        else if (pendingG) {
          setCursor(items()[0]?.key ?? null);
          pendingG = false;
        } else {
          pendingG = true;
        }
        break;
      case "z":
        pendingZ = true;
        break;
      case "-":
        setCollapsed(new Set(groups().map((g) => g.repoRoot)));
        break;
      case "=":
        setCollapsed(new Set<string>());
        break;
      default:
        if (/^[1-9]$/.test(key)) {
          const row = rows()[Number(key) - 1];
          if (row) {
            setCursor(row.key);
            activate(row);
          }
        }
    }
  });
  const cachedBadge = (entry: WorktreePanelRow) =>
    cachedPRs(entry)
      .map((pr) => badgeText(pr))
      .join(" ");
  const groupBranch = (root: string) => {
    const group = groups().find((g) => g.repoRoot === root);
    const rows = group?.rows ?? [];
    const first = rows[0];
    const branch = first?.row.branch;
    if (
      props.facts?.headerPR === false ||
      !group ||
      !first ||
      !branch ||
      branch === "main" ||
      !rows.every((r) => r.row.branch === branch)
    )
      return undefined;
    // Lift only when the header can carry the identity and badge in full;
    // otherwise their row positions remain visible on compact surfaces.
    const badge = cachedBadge(first) || (first.pr ? describePR(first.pr) : "");
    const header = `▾ ${group.repoName} (${rows.length})   ${branch}${badge ? `   ${badge}` : ""}`;
    return displayWidth(header) <= listWidth() - 2 ? branch : undefined;
  };
  /** Embedded and not the key owner: App's footer shows through instead. */
  const footerYielded = () => !!props.embedded && props.enabled === false;
  /** Rows inside the panel, where the removal confirm is centred: the view
   *  below the strip (less App's footer when it shows through), or the
   *  overlay inside its border. */
  const confirmHeight = () =>
    props.embedded
      ? dims().height - 1 - (footerYielded() ? FOOTER_BAR_ROWS : 0)
      : dims().height - 2;
  /** What the final confirmation discloses about the chosen worktrees. */
  const removalSummary = (): Parameters<typeof removalDetails>[0] => ({
    includedDirty: dirtyOk().size,
    blockedDirty: declinedDirty(),
    ignoredFiles: chosen().reduce((n, c) => n + c.ignoredFiles.length, 0),
    endingSessions: chosen().reduce((n, c) => n + c.sessions.length, 0),
    endingIn: chosen()
      .filter(endsSessions)
      .map((c) => c.name),
  });
  const footerNote = () =>
    note() || scanError() || (!scan() ? "scanning…" : undefined);
  const resultLines = createMemo(() =>
    summarizePrune(result()?.outcomes ?? []),
  );
  /** An outcome's log, without the ignored files a refusal went on to keep. */
  const logSteps = (outcome: PruneOutcome | undefined) =>
    outcome?.steps.filter(
      (s) => s.step !== "deleting ignored" || ignoredFate(outcome) !== "kept",
    ) ?? [];
  /** One name column when every text has room beside it, else none. */
  const resultNameWidth = () => {
    const widest = Math.max(
      0,
      ...resultLines().map((line) => displayWidth(line.name)),
    );
    return RESULT_INDENT + widest + 2 + RESULT_TEXT_MIN <= width() ? widest : 0;
  };
  const resultColor = (state: PruneLine["state"]) =>
    state === "removed"
      ? theme.green
      : state === "partial"
        ? theme.yellow
        : theme.red;
  const footerLine = () => (
    <Show
      when={!filtering() && phase() !== "done"}
      fallback={
        <Text fg={theme.subtext} wrapMode="none" flexShrink={0}>
          {filtering()
            ? truncateText(SEARCH_HINTS, width())
            : removalResultHints(resultLog(), width())}
        </Text>
      }
    >
      <HintLine
        view="worktrees"
        narrowed={scope() !== null}
        width={width()}
        sidebar={props.compact}
        tabs={props.tabs}
        removable={phase() === "list" && rows().some((r) => r.candidate)}
        note={footerNote()}
        noteColor={note() || scanError() ? theme.yellow : theme.subtext}
      />
    </Show>
  );
  /** The agents cell's text for a row, at this width. */
  const agentsText = (entry: WorktreePanelRow) =>
    describeSessions(rowSessions(entry), listWidth() < 100);
  /** The branch cell's text for a row: empty where the group header
   *  already carries the shared branch. */
  const branchText = (entry: WorktreePanelRow) =>
    groupBranch(entry.row.repoRoot) ? "" : rowBranch(entry);
  /**
   * Column widths, sized once for the visible rows the way the session
   * list's are, so names, branches and agent counts line up down the list.
   * The name and branch columns take the widest row up to a cap and a share
   * of the row; the agents column is right-aligned at the right edge; the
   * per-row facts (PR, dirty, lock, tracking) flex in between.
   */
  const columns = createMemo(() => {
    const visible = rows();
    const widest = (texts: string[], cap: number) =>
      Math.min(
        cap,
        texts.reduce((n, t) => Math.max(n, displayWidth(t)), 0),
      );
    const agents = widest(visible.map(agentsText), Math.floor(listWidth() / 3));
    // What the name and branch share: the row less its prefix, the spacer
    // before the facts, and the agents cell. A row that overruns this is
    // squeezed by flex, which clips the prefix and the agent count first.
    const room = Math.max(0, listWidth() - ROW_PREFIX - FACTS_GAP - agents);
    const name = Math.min(
      room,
      widest(
        visible.map(nameText),
        Math.min(NAME_COLUMN_MAX, Math.max(8, Math.floor(room * 0.45))),
      ),
    );
    const branch = widest(
      visible.map(branchText),
      Math.min(BRANCH_COLUMN_MAX, Math.floor(room * 0.3)),
    );
    return { name, branch, agents, room };
  });
  /** Everything a row says besides its name, branch and agents. */
  const rowPhrases = (entry: WorktreePanelRow): RowPhrase[] => {
    const dirty = dirtyPhrases(entry.row);
    const { modified, untracked } = entry.row.dirty;
    const skip = entry.skip?.reason;
    const pr = (text: string, fg: string) => ({
      text,
      short: text.replace(/\bPR #/g, "#"),
      fg,
    });
    return [
      ...(entry.candidate
        ? [pr(describeReason(entry.candidate), theme.yellow)]
        : !groupBranch(entry.row.repoRoot) && cachedBadge(entry)
          ? [pr(cachedBadge(entry), badgeColor(cachedPRs(entry)))]
          : entry.pr && !groupBranch(entry.row.repoRoot)
            ? [pr(describePR(entry.pr), prColor(entry.pr))]
            : []),
      ...(dirty.length
        ? dirty
        : entry.candidate?.dirty
          ? [DIRTY_UNCOUNTED]
          : []
      ).map((text, i) => ({
        text,
        // Both counts as one, on the first of the two.
        short: i ? "" : `${modified + untracked || ""} dirty`.trim(),
        fg: entry.candidate ? theme.yellow : theme.subtext,
      })),
      ...(entry.row.locked ? [{ text: "locked", fg: theme.yellow }] : []),
      ...(skip &&
      !(entry.row.locked && skip === "locked") &&
      !(entry.row.detached && skip === "detached HEAD") &&
      !(rowSessions(entry).length && /^an agent is /.test(skip))
        ? [
            {
              text: skip.replace(/^an agent is /, "agent "),
              fg: theme.subtext,
            },
          ]
        : []),
      ...(!entry.candidate && formatTracking(entry.row)
        ? [{ text: formatTracking(entry.row), fg: theme.blue }]
        : []),
    ];
  };
  type TwoLineRow = ReturnType<typeof fitTwoLineDetail> & {
    indent: number;
    name: number;
    branch: number;
  };
  /** Every row's two-line layout, by key. Empty when the list is wide enough
   *  for one-line rows. */
  const twoLineRows = createMemo(() => {
    const layouts = new Map<string, TwoLineRow>();
    if (listWidth() >= TWO_LINE_BELOW) return layouts;
    const width = listWidth() - (previewShown() ? SCROLLBAR_GUTTER : 0);
    for (const entry of rows()) {
      const sessions = rowSessions(entry).length;
      const indent =
        DETAIL_INDENT + (sessions ? statusIconWidth(props.iconStyle) - 1 : 0);
      const room = Math.max(1, width - indent);
      const { name, branch, moved } = fitTwoLineName(
        displayWidth(nameText(entry)),
        branchText(entry),
        room,
      );
      layouts.set(entry.key, {
        indent,
        name,
        branch,
        ...fitTwoLineDetail(
          rowPhrases(entry),
          {
            text: agentsText(entry),
            optional: sessions === 1 && props.iconStyle !== "none",
          },
          moved ? { text: moved, fg: theme.subtext } : null,
          room,
        ),
      });
    }
    return layouts;
  });
  /** Lines a row is drawn on. A two-line row with nothing for its second
   *  line has none. The scroll layout and the row itself both read this. */
  const rowHeight = (entry: WorktreePanelRow) => {
    const layout = twoLineRows().get(entry.key);
    return layout && (layout.facts.length || layout.agents) ? 2 : 1;
  };
  /** Every drawn line's height, as text so it compares by value: a facts poll
   *  that changes no height must not scroll a wheeled list to its cursor. */
  const heights = createMemo(() =>
    lines()
      .map((item) => (item.kind === "worktree" ? rowHeight(item) : 1))
      .join(""),
  );
  createEffect(() => {
    void measured();
    const key = cursor();
    const plan: VisualLayout = new Map();
    const tall = heights();
    let line = 0;
    for (const [i, item] of lines().entries()) {
      const height = Number(tall[i]);
      plan.set(item.key, { line, height });
      line += height;
    }
    if (!listBox) return;
    const target = scrollTargetFor(
      plan,
      key,
      listBox.scrollTop,
      listBox.viewport.height,
    );
    if (target !== null) listBox.scrollTo(target);
  });
  /** The preview's facts line for a row: what the list says beside the
   *  name, without the tracking and dirty counts the preview spells out. */
  const previewFacts = (entry: WorktreePanelRow) => [
    ...(entry.candidate
      ? [{ text: describeReason(entry.candidate), fg: theme.yellow }]
      : []),
    ...(cachedBadge(entry)
      ? [{ text: cachedBadge(entry), fg: badgeColor(cachedPRs(entry)) }]
      : entry.pr
        ? [{ text: describePR(entry.pr), fg: prColor(entry.pr) }]
        : []),
    ...(entry.row.locked ? [{ text: "locked", fg: theme.yellow }] : []),
    ...(entry.skip?.reason && !entry.row.locked
      ? [{ text: entry.skip.reason, fg: theme.subtext }]
      : []),
  ];
  const previewTarget = (): WorktreePreviewTarget | null => {
    const item = current();
    return item?.kind === "worktree"
      ? { row: item.row, facts: previewFacts(item) }
      : null;
  };
  const previewHeader = (): WorktreePreviewHeader | null => {
    const item = current();
    if (item?.kind !== "header") return null;
    const facts = props.facts?.repos.find((r) => r.repoRoot === item.repoRoot);
    const counts = facts?.counts?.value;
    const stale = facts?.counts?.stale ? " ~" : "";
    return {
      repoName: item.repoName,
      repoRoot: item.repoRoot,
      lines: [
        factsText(facts) ||
          `${item.rows.length} worktree${item.rows.length === 1 ? "" : "s"}`,
        ...(counts
          ? [
              `${counts.prs} open PR${counts.prs === 1 ? "" : "s"} · ${counts.issues} open issue${counts.issues === 1 ? "" : "s"}${stale}`,
            ]
          : []),
      ],
    };
  };
  createEffect(() =>
    props.onRepoPreview?.(previewShown() && current()?.kind === "header"),
  );
  const renderRow = (entry: WorktreePanelRow) => {
    const status = () => leadStatus(rowSessions(entry));
    // The session list's icon for the same status, in the user's style.
    const icon = useStatusIcon(
      () => status(),
      () => null,
      () => props.iconStyle,
    );
    const glyph = () => (rowSessions(entry).length ? icon() || " " : " ");
    const index = () => rows().findIndex((r) => r.key === entry.key) + 1;
    const facts = () => {
      const { name, branch, room } = columns();
      return fitSegments(
        rowPhrases(entry).map((phrase, i) => ({
          fg: phrase.fg,
          text: `${i ? "  " : ""}${phrase.text}`,
        })),
        Math.max(0, room - name - (branch ? branch + 2 : 0) - 2),
      );
    };
    const active = () =>
      rowSessions(entry).some((s) => s.id === props.activeSessionId);
    const selected = () => cursor() === entry.key;
    const select = () => {
      // Behind a dialog the row under the cursor is the one the dialog
      // returns to: a stray click must not move it.
      if (props.enabled !== false) setCursor(entry.key);
    };
    const Prefix = () => (
      <>
        <Text fg={theme.mauve} wrapMode="none" flexShrink={0}>
          {active() ? "▎" : " "}
        </Text>
        <Text
          fg={
            marks().has(entry.key)
              ? theme.text
              : rowText(theme.overlay, selected())
          }
          attributes={
            marks().has(entry.key) ? TextAttributes.BOLD : TextAttributes.NONE
          }
          wrapMode="none"
          flexShrink={0}
        >{`${marks().has(entry.key) ? "✓" : index() <= 9 ? index() : " "} `}</Text>
        <Text
          fg={rowText(getStatusColor(status(), null), selected())}
          wrapMode="none"
          flexShrink={0}
        >
          {glyph()}{" "}
        </Text>
      </>
    );
    const twoLineRow = (layout: () => TwoLineRow) => (
      <box
        height={rowHeight(entry)}
        width="100%"
        flexDirection="column"
        backgroundColor={selected() ? theme.surface : undefined}
        onMouseDown={select}
      >
        <box height={1} width="100%" flexDirection="row">
          <Prefix />
          <Text
            fg={entry.row.isMain ? theme.text : theme.blue}
            wrapMode="none"
            flexShrink={0}
          >
            {fitName(entry, layout().name)}
          </Text>
          <Show when={layout().branch}>
            <Text fg={rowText(theme.subtext, selected())} wrapMode="none" flexShrink={0}>
              {" ".repeat(BRANCH_GAP) +
                truncateText(branchText(entry), layout().branch)}
            </Text>
          </Show>
        </box>
        <Show when={rowHeight(entry) > 1}>
          <box height={1} width="100%" flexDirection="row">
            <Text fg={theme.mauve} wrapMode="none" flexShrink={0}>
              {(active() ? "▎" : " ").padEnd(layout().indent)}
            </Text>
            <For each={layout().facts}>
              {(segment) => (
                <Text
                  fg={rowText(segment.fg, selected())}
                  wrapMode="none"
                  flexShrink={0}
                >
                  {segment.text}
                </Text>
              )}
            </For>
            <box flexGrow={1} />
            {/* An empty text still takes a column, which a full line of
                facts has none to give. */}
            <Show when={layout().agents}>
              <Text fg={rowText(theme.subtext, selected())} wrapMode="none" flexShrink={0}>
                {layout().agents}
              </Text>
            </Show>
          </box>
        </Show>
      </box>
    );
    const oneLineRow = () => (
      <box
        height={1}
        width="100%"
        flexDirection="row"
        backgroundColor={selected() ? theme.surface : undefined}
        onMouseDown={select}
      >
        <Prefix />
        <box width={columns().name} flexShrink={0}>
          <Text fg={entry.row.isMain ? theme.text : theme.blue}>
            {fitName(entry, columns().name)}
          </Text>
        </box>
        <Show when={columns().branch}>
          <box
            width={columns().branch + BRANCH_GAP}
            flexShrink={0}
            paddingLeft={BRANCH_GAP}
          >
            <Text fg={rowText(theme.subtext, selected())}>
              {truncateText(branchText(entry), columns().branch)}
            </Text>
          </box>
        </Show>
        <box width={FACTS_GAP} flexShrink={0} />
        <For each={facts()}>
          {(segment) => (
            <Text fg={rowText(segment.fg, selected())}>{segment.text}</Text>
          )}
        </For>
        <box flexGrow={1} />
        <Show when={columns().agents}>
          <Text fg={rowText(theme.subtext, selected())}>
            {padStartWidth(
              truncateText(agentsText(entry), columns().agents),
              columns().agents,
            )}
          </Text>
        </Show>
      </box>
    );
    return (
      <Show when={twoLineRows().get(entry.key)} fallback={oneLineRow()}>
        {twoLineRow}
      </Show>
    );
  };
  /** The group headers' rule, set in to the name column. */
  const renderLabel = (label: Label) => (
    <box
      width="100%"
      height={1}
      flexDirection="row"
      paddingLeft={LABEL_INDENT}
      onMouseDown={(event) => event.preventDefault()}
    >
      <Text wrapMode="none" flexShrink={0}>
        <span style={{ fg: theme.border }}>{"─ "}</span>
        <span
          style={{ fg: rowText(theme.subtext) }}
        >{`removable (${label.count}) `}</span>
      </Text>
      <box flexGrow={1} flexShrink={1} minWidth={0} overflow="hidden">
        <Text fg={theme.border} wrapMode="none">
          {"─".repeat(RULE_LENGTH)}
        </Text>
      </box>
    </box>
  );
  return (
    <box
      position="absolute"
      top={props.embedded ? 1 : 0}
      left={0}
      width="100%"
      height={
        props.embedded
          ? dims().height - 1 - (footerYielded() ? FOOTER_BAR_ROWS : 0)
          : "100%"
      }
      backgroundColor={theme.base}
      border={props.embedded ? false : true}
      borderColor={props.embedded ? undefined : theme.border}
      flexDirection="column"
      paddingLeft={0}
      // Embedded, the footer bar runs edge to edge like the session list's,
      // so the list's right margin moves onto the list itself.
      paddingRight={props.embedded ? 0 : 1}
      // A click focuses the scrollbox it lands in, which would leave the
      // filter drawn but deaf to typing.
      onMouseDown={(event: MouseEvent) => {
        if (filtering()) event.preventDefault();
      }}
    >
      {/* Dimmed INSIDE the root, whose opaque base is what keeps the session
          list underneath from showing through. */}
      <box
        flexGrow={1}
        flexDirection="column"
        opacity={props.dimmed ? DIMMED_OPACITY : 1}
      >
        <Show when={!props.embedded}>
          <Text fg={theme.text} flexShrink={0}>
            <b>{viewTitle("worktrees", scope(), width())}</b>
          </Text>
        </Show>
        <Show when={filtering()}>
          <FilterInput
            value={filter()}
            onInput={setFilterText}
            enabled={props.enabled !== false}
            embedded={props.embedded}
            placeholder="Filter worktrees..."
          />
        </Show>
        <box
          flexGrow={1}
          flexDirection="column"
          paddingRight={props.embedded && !previewShown() ? 1 : 0}
        >
          <Show when={phase() === "loading"}>
            <Text fg={rowText(theme.overlay)}>Reading worktrees…</Text>
          </Show>
          {/* The cause is the footer's note, which at 40 columns leaves no
              room there for the filter; the strip has none either. A row
              down, because App's "Daemon offline" line can paint over the
              first one. While the search is open its keys take the footer,
              so the cause is here too. */}
          <Show when={phase() === "error" && (scope() || filtering())}>
            <box paddingTop={1} flexDirection="column">
              <Text fg={theme.subtext} width={listWidth()}>
                {`${removal() === "error" ? "Removal failed" : "Couldn't read worktrees"}${scope() ? ` in ${basename(scope()!)}` : ""}`}
              </Text>
              <Show when={filtering()}>
                <Text fg={theme.yellow} width={listWidth()}>
                  {note()}
                </Text>
              </Show>
            </box>
          </Show>
          <Show when={phase() === "running"}>
            <Text fg={theme.yellow}>Removing worktrees…</Text>
          </Show>
          <Show when={phase() === "done"}>
            <scrollbox
              flexGrow={1}
              ref={(r: ScrollBoxRenderable) => {
                resultsBox = r;
              }}
            >
              <Text fg={theme.subtext}>
                {result() ? pruneHeadline(result()!) : ""}
              </Text>
              {/* Unlike the list above, these rows take whatever height their
                  text wraps to. Nothing here is walked by a cursor, so nothing
                  needs them to be one line, and this screen is the only place a
                  failure's reason is shown: fitted to a narrow width, two paths
                  read the same and an error loses its cause. A `height={1}` is
                  worse than clipped anyway: the text it hides is scrollable, and
                  OpenTUI gives that text the wheel before the list. */}
              <For each={resultLines()}>
                {(line, i) => (
                  <box flexDirection="column" flexShrink={0}>
                    <box flexDirection="row" flexShrink={0}>
                      <Text
                        fg={resultColor(line.state)}
                        width={RESULT_INDENT}
                        flexShrink={0}
                      >
                        {PRUNE_MARKS[line.state]}
                      </Text>
                      <Show when={resultNameWidth() > 0}>
                        <Text width={resultNameWidth() + 2} flexShrink={0}>
                          {line.name}
                        </Text>
                      </Show>
                      <Text
                        fg={
                          line.state === "removed"
                            ? rowText(theme.subtext)
                            : resultColor(line.state)
                        }
                        flexGrow={1}
                        flexShrink={1}
                        flexBasis={0}
                      >
                        <Show when={resultNameWidth() === 0}>
                          <span
                            style={{ fg: theme.text }}
                          >{`${line.name}: `}</span>
                        </Show>
                        {line.text}
                      </Text>
                    </box>
                    <Show when={resultLog()}>
                      <For each={logSteps(result()?.outcomes[i()])}>
                        {(step) => (
                          <box paddingLeft={RESULT_INDENT} flexShrink={0}>
                            <Text fg={step.ok ? rowText(theme.overlay) : theme.yellow}>
                              {step.ok ? "✓" : "!"} {step.step}: {step.detail}
                            </Text>
                          </box>
                        )}
                      </For>
                    </Show>
                  </box>
                )}
              </For>
              <For each={result()?.state.filter((s) => s.error) ?? []}>
                {(entry) => (
                  <Text fg={theme.yellow}>
                    ! {entry.agent} state not cleaned: {entry.error}
                  </Text>
                )}
              </For>
            </scrollbox>
          </Show>
          <Show when={["list", "confirm", "dirty"].includes(phase())}>
            <box flexDirection="row" flexGrow={1}>
              <box flexDirection="column" flexGrow={1}>
                <Show when={searching() && !items().length}>
                  <box paddingTop={1} flexShrink={0}>
                    <Text fg={theme.subtext} width={listWidth()}>
                      {noMatchText(filter(), scope() && basename(scope()!))}
                    </Text>
                  </box>
                </Show>
                <scrollbox
                  flexGrow={1}
                  paddingRight={previewShown() ? PREVIEW_GAP : 0}
                  ref={(r: ScrollBoxRenderable) => {
                    listBox = r;
                    const bump = () => setMeasured((v) => v + 1);
                    r.viewport.on("resize", bump);
                    r.content.on("resize", bump);
                  }}
                >
                  <For each={lines()}>
                    {(item) =>
                      item.kind === "label" ? (
                        renderLabel(item)
                      ) : item.kind === "header" ? (
                        <GroupHeader
                          label={item.repoName}
                          count={item.rows.length}
                          total={narrowedTotal(
                            props.facts?.repos,
                            "worktrees",
                            scope(),
                            item.rows.length,
                          )}
                          width={headerWidth()}
                          flushRight
                          sharedBranch={groupBranch(item.repoRoot)}
                          prBadgeColor={
                            item.rows[0]
                              ? cachedPRs(item.rows[0]).length
                                ? badgeColor(cachedPRs(item.rows[0]))
                                : item.rows[0].pr
                                  ? prColor(item.rows[0].pr)
                                  : undefined
                              : undefined
                          }
                          prBadge={
                            groupBranch(item.repoRoot) && item.rows[0]
                              ? cachedBadge(item.rows[0]) ||
                                (item.rows[0].pr
                                  ? describePR(item.rows[0].pr)
                                  : "")
                              : ""
                          }
                          collapsed={folded(item.repoRoot)}
                          selected={cursor() === item.key}
                          members={[]}
                          onActivate={() => {
                            if (props.enabled === false) return;
                            setCursor(item.key);
                            if (!searching()) toggleGroup(item.repoRoot);
                          }}
                        />
                      ) : (
                        renderRow(item)
                      )
                    }
                  </For>
                </scrollbox>
              </box>
              <Show when={previewShown()}>
                <WorktreePreview
                  target={previewTarget()}
                  header={previewHeader()}
                  width={previewWidth()}
                  focused={props.previewFocused}
                  onScrollboxRef={(ref) => props.onPreviewScrollbox?.(ref)}
                  sessionById={props.sessionById}
                  iconStyle={props.iconStyle}
                  refreshKey={detailRefresh()}
                />
              </Show>
            </box>
          </Show>
        </box>
        {/* The session list's footer, built from the same registry: same
          order, same verbs, the same pinned four. A note (a flash, a scan
          error, the scan still running) leads it without displacing those. */}
        <Show when={props.embedded} fallback={footerLine()}>
          {/* While a dialog, help or a confirmation owns the keys, the bar's two
            rows go back to App's footer, which shows THAT surface's keys; the
            panel ends two rows higher, so its list keeps its height. */}
          <Show when={!footerYielded()}>
            <FooterBar>
              <Show
                when={phase() === "confirm" || phase() === "dirty"}
                fallback={footerLine()}
              >
                <Text fg={theme.subtext}>
                  {phase() === "dirty"
                    ? "y include · n skip · esc cancel"
                    : CONFIRM_HINTS}
                </Text>
              </Show>
            </FooterBar>
          </Show>
        </Show>
      </box>
      <Show when={phase() === "dirty" && dirtyQueue()[0]}>
        {(candidate: () => PruneCandidate) => (
          <RemovalConfirm
            headline="Delete uncommitted work?"
            confirmLabel="include"
            cancelLabel="skip"
            details={[
              basename(candidate().path),
              candidate().modified || candidate().untracked
                ? `${candidate().modified} modified · ${candidate().untracked} untracked`
                : "Uncommitted work",
              "Esc cancels removal",
            ]}
            destructive
            width={width()}
            height={confirmHeight()}
            onConfirm={() => answerDirty(true)}
            onCancel={() => answerDirty(false)}
          />
        )}
      </Show>
      <Show when={phase() === "confirm"}>
        <RemovalConfirm
          headline={describeRemoval(
            chosen().length,
            chosen().filter((c) => c.branch && c.branchDeletion !== "none")
              .length,
            chosen()[0]?.name,
          )}
          targets={removalTargets(chosen().map((c) => c.name))}
          details={removalDetails(removalSummary())}
          compactDetails={removalDetails({
            ...removalSummary(),
            endingIn: undefined,
          })}
          destructive={dirtyOk().size > 0}
          width={width()}
          height={confirmHeight()}
          onConfirm={() => void runPrune()}
          onCancel={() => setRemoval("none")}
        />
      </Show>
    </box>
  );
};
