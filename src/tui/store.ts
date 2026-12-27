import { createStore, reconcile } from "solid-js/store";
import {
  batch,
  createContext,
  createMemo,
  createSignal,
  createEffect,
  onCleanup,
  untrack,
  useContext,
} from "solid-js";
import type { Accessor } from "solid-js";
import { trackedMemo } from "./utils/perf";
import fuzzysort from "fuzzysort";
import type {
  EnrichedSession,
  InvocationStartedEvent,
  InvocationFinishedEvent,
  FinishedInvocationStatus,
  InvocationSnapshotEntry,
  DaemonHealth,
  TmuxSocketError,
  OrdinaryTmuxSession,
} from "../types";
import type { ConnectionState } from "./utils/sse";
import type { IconStyle } from "../lib/icons";
import type {
  ColumnsConfig,
  BreakpointConfig,
  PromptDisplay,
  ColumnHeaderMode,
} from "../lib/preferences";
import { DEFAULT_PROMPT_DISPLAY } from "../lib/preferences";
import { setUIState, type MergeRecord, type UIState } from "../lib/state";
import { getDaemonUrl } from "../lib/config";
import {
  DESTINATION_OPTIONS,
  PLACEMENT_OPTIONS,
  UNTRACKED_OPTIONS,
} from "./new-session-options";
import { MAX_TURNS } from "../daemon/transcript-read";
import type { HandoffDialogField } from "./components/HandoffDialog";
import type { TranscriptMatch } from "../daemon/transcript-search";
import type { UntrackedMode } from "../daemon/worktree-move-changes";
// The daemon's own slug rule, imported rather than mirrored: a name the
// dialog settles differently from the one that gets created is worse than
// showing no name at all.
import { slugify } from "../daemon/worktree-create";
import { normalizePrompt } from "./components/session-columns";
import { capturePane } from "./utils/tmux";
import { isSameServerCached } from "./utils/server-guard";
import { sessionName } from "./utils/session-name";
import { stripAnsi } from "../lib/strip-ansi";
import {
  mergedToast,
  renamedToast,
  resetToast,
  TOAST_TEXT_WIDTH,
} from "./utils/group-copy";
import {
  buildFlatItems,
  flatItemIdentity,
  isSyntheticGroupKey,
  NEEDS_YOU_GROUP_KEY,
  ORDINARY_GROUP_KEY,
  buildOrdinaryItems,
  nonSessionRowKey,
  aliasedRawKey,
  groupKeyOf,
  groupSessions,
  normalizeGroupAliases,
  normalizeGroupLayouts,
  resolveGroupName,
  sortGroups,
  VALID_GROUP_BY,
  DEFAULT_GROUP_BY,
  type FlatItem,
  type GroupBy,
  type FilteredSession,
  type GroupAliases,
  type GroupLayouts,
  type MatchSource,
} from "./utils/grouping";

/** A pinned preview focus: the pane and process Tab or Ctrl+N/P chose. */
export interface PinnedFocus {
  kind: "bound" | "suspended" | "lost";
  sessionId: string;
  pane: string;
  pid: number | null;
  /** The bound session's name, kept so a Lost pin can still say what it
   *  was without reading a row a replacement may now hold. */
  label: string;
}

/**
 * Preview focus. Scroll is a preview with nothing to type into (a header,
 * a paneless row, or the Worktrees and PRs & issues panels). Bound forwards keys
 * to its pane; Suspended (a reconnect left the row out) and Lost (removed,
 * or another pane or process holds the row) swallow them.
 */
export type PreviewFocus =
  | { kind: "unfocused" }
  | { kind: "scroll" }
  | PinnedFocus;

export type ConfirmAction =
  | "kill"
  | "kill-all"
  | "kill-group"
  | "restart"
  | "restart-group"
  | "send-review";

/** Where the new session's pane goes, in the dialog's vocabulary.
 *  `split-h`/`split-v` are tmux's own directions (`-h` is left/right). */
export type NewSessionPlacement = "window" | "split-h" | "split-v";

/**
 * Where the new session's checkout comes from. `here` is the directory the
 * dialog was opened over; `worktree` creates one under the repo's
 * `.claude/worktrees/`, named from the prompt (issue #69).
 */
export type NewSessionDestination = "here" | "worktree";

export type NewSessionField =
  | "agent"
  | "placement"
  | "prompt"
  | "destination"
  | "worktreeName"
  | "untracked";

/**
 * The dialog's fields, in focus order. Focus movement, which field the
 * option keys apply to, the rendered rows, and the dialog's own height all
 * derive from this list plus a matching `NewSessionDraft` key, so adding a
 * field (issue #69's worktree destination is next) is additive rather than
 * a rework of the key handling.
 *
 * Additive is not the same as one line: the store action and open-time
 * default, App's option lookups, the component's props and render branch,
 * and the row budget (`planDialogRows` / `newSessionFloorRows` in
 * `NewSessionDialog.tsx`) all need the new case. TypeScript names the last
 * one — the budget's per-field counts are a `Record<NewSessionField, number>`
 * for exactly that reason, since a field whose rows nobody counted leaves a
 * hand-summed height that compiles fine and draws a row over its neighbour.
 */
export const NEW_SESSION_FIELDS: readonly NewSessionField[] = [
  "agent",
  "placement",
  "prompt",
  // After the prompt on purpose: the worktree name is DERIVED from the prompt
  // by default, so these rows can only show what you would get once there is
  // something to derive it from. It also leaves the two-tab path to the
  // prompt, which people already have in their fingers, where it was.
  "destination",
  // After the destination for the same reason: a name means nothing until
  // there is a worktree to give it to. Worktree destinations only; see
  // `newSessionFields`.
  "worktreeName",
  // Move-changes mode only; see `newSessionFields`.
  "untracked",
];

/**
 * The session a fork-mode dialog continues (issue #70).
 *
 * Everything a fork needs beyond the destination comes from the source, so
 * the draft carries an identifier to POST and just enough about the source to
 * describe it: the dialog cannot go back and ask the session list, which SSE
 * re-sorts (and can drop rows from) while a dialog is open.
 */
export interface NewSessionFork {
  /** The daemon session id the fork continues. */
  sessionId: string;
  /** What the note row calls the source. */
  label: string;
  /**
   * The source checkout's branch, when the row carries one.
   *
   * A preview, not the request: the daemon derives `<branch>-fork` from the
   * checkout's own HEAD, so null here means "the daemon will name it after a
   * branch this client never saw", not "there is no name".
   */
  branch: string | null;
  /**
   * Whether a worktree is one of the destinations this fork can be given.
   *
   * Answered when the dialog opens, from the source's `mainRepoRoot`: a
   * session outside a repository has nowhere to hang a linked checkout. False
   * locks the destination to the source's own directory rather than offering
   * a choice that would only ever be refused.
   */
  canWorktree: boolean;
  /**
   * The source's own pane, or null for a row that has none right now.
   *
   * Only the in-place destination uses it, and only for a split: a fork that
   * continues in the same directory belongs beside the conversation it came
   * from, not beside whichever pane the picker happens to be in.
   */
  pane: string | null;
}

/**
 * What mode a draft is in, for the consumers that branch on it. Every one of
 * them takes the whole shape rather than the flag it happens to care about:
 * `NewSessionDraft` satisfies it, and a mode added later fails to compile at
 * each site until it says what it means there.
 */
/**
 * The pull request a dialog is cutting a worktree from (issue #151).
 *
 * The whole mode hangs off this one nullable field, like `fork` does, and it
 * carries only what the dialog SHOWS. Everything else about the worktree —
 * its name, its base, the branch — is the daemon's: `POST /spawn` derives the
 * name with `slugForPR` and refuses `pr` alongside `worktree.name` and
 * `worktree.base`, so a client that offered either would be offering a 400.
 */
export interface NewSessionPR {
  number: number;
  /** What the note row calls it. */
  title: string;
  /** The repo the PR belongs to, which is also the request's `cwd`. */
  repoRoot: string;
}

/**
 * The issue a dialog is cutting a worktree from (issue #151).
 *
 * The exact mirror of {@link NewSessionPR}, and separate from it because the
 * two are not the same request: a PR has a HEAD to check out, so the daemon
 * fetches it and configures tracking, while an issue has only a number and a
 * title, so the worktree is cut from the repo's default branch and the issue
 * survives only as the derived name and the seeded prompt.
 *
 * What they share is why the field exists: the daemon derives the name
 * (`slugForIssue`) and `POST /spawn` refuses `issue` alongside
 * `worktree.name`, so a dialog that offered one would be offering a 400.
 */
export interface NewSessionIssue {
  number: number;
  /** What the note row calls it. */
  title: string;
  /** The repo the issue belongs to, which is also the request's `cwd`. */
  repoRoot: string;
}

/**
 * Where the SOURCE PICKER itself was opened from, when the Worktrees panel
 * opened it (issue #151).
 *
 * Named once and shared, because the nav stack it describes is two deep and
 * every step has to agree on the shape: the panel writes it, the picker holds
 * it, a dialog's cancel marker carries it, and Esc reads it back.
 */
export interface SourcePickerOrigin {
  /** The panel's scope when it opened the picker, null for all repos. */
  panelScope: string | null;
  panelCursor: string;
}

/** What a cancelled dialog needs to put the source picker back as it was. */
export interface SourcesReturn {
  repo: string | null;
  cursor: string;
  filter: string;
  origin: SourcePickerOrigin | null;
}

/**
 * Build the marker a source-picker Enter hands to the dialog.
 *
 * Takes the PICKER's scope and origin, never the row's: reopening scoped to
 * the row would silently narrow an all-repos picker, and the origin cannot be
 * rebuilt from a row at all — the panel it names is gone by the time a cancel
 * runs. Paired with {@link sourcesReopenOptions} rather than inlined at both
 * ends, which sit three handlers apart.
 */
export function sourcesReturnMarker(
  picker: { repo: string | null; origin: SourcePickerOrigin | null },
  target: { cursor: string; filter: string },
): SourcesReturn {
  return {
    repo: picker.repo,
    cursor: target.cursor,
    filter: target.filter,
    origin: picker.origin,
  };
}

/**
 * The reopen options that marker implies. A reopen that drops `origin` leaves
 * the picker unable to say where Esc goes, and the panel unreachable.
 */
export function sourcesReopenOptions(marker: SourcesReturn): {
  initialCursor: string;
  initialFilter: string;
  origin: SourcePickerOrigin | null;
} {
  return {
    initialCursor: marker.cursor,
    initialFilter: marker.filter,
    origin: marker.origin,
  };
}

export interface NewSessionShape {
  moveChanges: boolean;
  destination: NewSessionDestination;
  fork: NewSessionFork | null;
  existingWorktree: string | null;
  pr: NewSessionPR | null;
  issue: NewSessionIssue | null;
}

/**
 * Whether this draft's spawn makes a worktree, which is the one rule three
 * different consumers have to agree on: whether the Name field exists at all
 * (below), whether the dialog renders its row, and how many rows `App.tsx`
 * budgets for the height floor. A consumer that disagreed would not clip the
 * row it did not expect — it would draw it over its neighbour.
 *
 * Both disjuncts, though the store locks a move's destination to `worktree`:
 * the name row is what that mode names its worktree with, and a lock that ever
 * came loose must not take the field with it. A FORK is not on that list — it
 * chooses its destination like an ordinary spawn does (issue #99 follow-up),
 * so a fork continuing in the source's own checkout names nothing.
 *
 * A session going into a worktree that ALREADY exists names nothing either,
 * and says so first: that mode creates no worktree at all, so a destination
 * left over from before it opened must not put a Name row back on screen.
 */
export function namesAWorktree(draft: NewSessionShape): boolean {
  if (draft.existingWorktree !== null) return false;
  // A PR spawn makes a worktree and still names nothing: the daemon derives
  // the name from the PR (`slugForPR`), and `POST /spawn` refuses `pr`
  // together with `worktree.name`. A Name row here would post one and earn a
  // 400 on a dialog whose fields all looked answerable.
  if (draft.pr !== null) return false;
  // An issue spawn names nothing for the same reason and by the same rule:
  // `slugForIssue` derives `issue-144-<slug>` daemon-side, and `POST /spawn`
  // refuses `issue` together with `worktree.name`.
  if (draft.issue !== null) return false;
  return draft.destination === "worktree" || draft.moveChanges;
}

/**
 * The fields a given draft actually has, in focus order.
 *
 * Most of them are conditional. Move-changes mode locks the destination (a
 * move has nowhere to go but a new worktree, so offering "here" would be a
 * choice that cannot be taken) and adds the untracked-files choice; an
 * ordinary new session has neither. Fork mode drops two: a fork continues the
 * SOURCE's agent and the source's conversation, so neither an agent nor an
 * opening prompt is a choice it has. It KEEPS the destination — continuing
 * beside the original and continuing in a worktree of its own are the two
 * things a fork can mean — except where the source sits outside a repository,
 * which leaves nowhere for the second to go. Existing-worktree mode (issue
 * #102) drops the destination outright: the panel row IS the destination, so
 * both options would be a choice already made. The name belongs to whichever
 * draft is making a worktree, and to none of them when the session starts in
 * the checkout it was opened over. A field that cannot be acted on must not be
 * reachable by Tab either — focusing a row whose keys do nothing is exactly
 * the "reads as broken" outcome the picker hides items to avoid.
 *
 * The full list stays the source of truth for the DIALOG'S HEIGHT: every
 * field declares a row count, and a hidden one declares zero.
 */
export function newSessionFields(
  draft: NewSessionShape,
): readonly NewSessionField[] {
  const forking = draft.fork !== null;
  return NEW_SESSION_FIELDS.filter((field) => {
    if (field === "agent" || field === "prompt") return !forking;
    if (field === "destination") {
      return (
        draft.existingWorktree === null &&
        !draft.moveChanges &&
        // A PR decides its own destination, exactly the way it decides the
        // name: the worktree is cut from its head, so "here" is not an option
        // the request has.
        draft.pr === null &&
        // Nor does an issue: its worktree is cut from the repo's default
        // branch, so "here" is not an option the request has either.
        draft.issue === null &&
        (draft.fork === null || draft.fork.canWorktree)
      );
    }
    if (field === "untracked") return draft.moveChanges;
    if (field === "worktreeName") return namesAWorktree(draft);
    return true;
  });
}

/**
 * In-progress "new session" request. Every field has a usable default, so
 * the dialog can be accepted with a single Enter.
 *
 * `cwd` is derived from the row the dialog was opened over and shown but
 * never edited: the picker already knows which directory the user means,
 * and a free-text path field would be the slowest part of a flow whose
 * point is speed.
 */
export interface NewSessionDraft {
  cwd: string;
  agent: string;
  placement: NewSessionPlacement;
  destination: NewSessionDestination;
  prompt: string;
  /**
   * Relocate `cwd`'s uncommitted work into the new worktree (issue #71).
   * Set only by the row menu's "Move changes", which is offered only for a
   * checkout the daemon has confirmed is dirty, and it locks `destination`.
   */
  moveChanges: boolean;
  /** What the move does with untracked files. Ignored unless `moveChanges`. */
  untracked: UntrackedMode;
  /**
   * The worktree's name, or null to let the daemon derive one (issue #83).
   *
   * Null is not the same as the derived name spelled out, and the difference
   * is why this is nullable rather than a string seeded with the preview: the
   * daemon treats an EXPLICIT name as create-or-open and a DERIVED one as
   * create-with-a-`-2`-suffix. Posting the previewed slug as an explicit name
   * would quietly turn "spawn beside the worktree that is already there" into
   * "drop this agent into it", which is not what an untouched dialog asked
   * for. Typing here freezes the name; clearing the field returns to derived.
   */
  worktreeName: string | null;
  /**
   * The session this dialog forks into a new worktree, or null for a spawn
   * that starts something new (issue #70).
   *
   * The whole mode hangs off one nullable field rather than a boolean beside
   * an id, because the two can never disagree that way: there is no fork mode
   * without a session to fork, and no session to fork outside fork mode.
   */
  fork: NewSessionFork | null;
  /**
   * The absolute path of the worktree this session starts in, or null for a
   * spawn that is not aimed at one (issue #102).
   *
   * Set only by the Worktrees panel, over a checkout that is already on disk,
   * and it is `cwd`'s reason rather than a second copy of it: the request is
   * an ordinary spawn into that directory, carrying no `worktree` field at
   * all. Nothing is created, so the destination, the name and the untracked
   * choice all go with it — the fields exist to describe a worktree being
   * MADE.
   */
  existingWorktree: string | null;
  /**
   * The open pull request this spawn cuts a worktree from, or null (issue
   * #151). Set only by the Worktrees panel's Enter on a PR row.
   *
   * Keeps the agent, the placement and the prompt — a prompt is legal and is
   * APPENDED under the daemon's PR header by `seedPrompt` — and drops every
   * row about the worktree, which the daemon derives from the PR itself.
   */
  pr: NewSessionPR | null;
  /**
   * The open issue this spawn cuts a worktree from, or null (issue #151).
   * Set only by the source picker.
   *
   * Keeps the agent, the placement and the prompt, exactly as a PR does — a
   * typed prompt is APPENDED under the daemon's own issue header by
   * `seedPrompt` — and drops every row about the worktree, which the daemon
   * derives from the issue itself.
   */
  issue: NewSessionIssue | null;
  /**
   * Where a CANCEL returns when the SOURCE PICKER opened this dialog, or null
   * (issue #151). A separate nullable sibling of `returnToWorktrees` and not
   * a second shape of it, because the two return to different surfaces and a
   * draft that could name both would have to be asked which it meant.
   *
   * Same contract as its sibling: an origin marker, never a mode. It reaches
   * no policy function, no field keys off it, and submit ignores it, since a
   * spawn hands the board to the new session. It carries the picker's own
   * cursor key and its live filter text, because a return that dropped the
   * query would put the user back in front of the whole list they had just
   * narrowed. The picker's own {@link SourcePickerOrigin} rides along too,
   * because this nav stack is two deep: a marker that restored only the
   * picker would rebuild the middle of it and drop the bottom, so Esc out of
   * the reopened picker would land on the session list rather than the panel.
   */
  returnToSources: SourcesReturn | null;
  /**
   * Where a CANCEL returns, or null for a dialog the Worktrees panel did not
   * open (issue #102 follow-up). An origin marker, deliberately NOT a mode:
   * it never reaches `NewSessionShape` or the policy functions, no field or
   * row keys off it, and submit ignores it entirely, since a spawn hands the
   * board to the new session. `cursor` is the panel row the dialog was
   * opened over, so the reopened panel lands where the user left; `scope`
   * is the scope the panel showed at that moment (null for all repos),
   * which the reopen re-establishes. One field, not an opening repo plus a
   * live filter: `s` narrows to the cursor row's repo, never back to the
   * repo the panel was opened on, so there is no second repo to remember.
   */
  returnToWorktrees: {
    scope: string | null;
    cursor: string;
  } | null;
  /** Which field the option/text keys currently apply to. */
  field: NewSessionField;
  /**
   * The open dropdown overlay: which option field's list is up and the
   * highlighted option's index, or null while none is. One record rather
   * than one flag per field, so two dropdowns can never be open at once.
   * View state rather than part of the request, but it lives in the draft
   * beside `field` for the same reason focus does — the key handling is
   * App's and the rendering is the dialog's, and this is the one place both
   * already read.
   */
  dropdown: { field: NewSessionField; index: number } | null;
}

interface TUIState {
  sessions: EnrichedSession[];
  selectedSessionId: string | null;
  searchQuery: string;
  searchMode: boolean;
  confirmMode: boolean;
  confirmSessionId: string | null;
  confirmAction: ConfirmAction | null;
  /** Snapshot of session IDs captured when the confirm dialog opens */
  confirmSessionIds: string[];
  /** Names those IDs, captured with them: the Sessions list's selection may
   *  be hidden, or unrelated to a marked set. */
  confirmLabel: string | null;
  connectionState: ConnectionState;
  /** Daemon scan-health; drives the degraded warning in the header. */
  daemonHealth: DaemonHealth;
  /**
   * Why the daemon cannot reach its tmux server, or null when it can. Turns an
   * empty board into a diagnostic instead of a bare "No sessions found":
   * with no reachable server there are no panes to find, and that is not the
   * same fact as having no agents running.
   */
  tmuxSocketError: TmuxSocketError | null;
  error: string | null;
  showPreview: boolean;
  promptDisplay: PromptDisplay;
  previewFocused: boolean;
  showHelp: boolean;
  /**
   * The open `:` palette, or null. `highlight` is a command id rather than a
   * row number for the reason the row menu's is: the list is re-filtered
   * under it on every keystroke, and by position the highlight would ride
   * onto whatever command slid into its row.
   */
  palette: {
    query: string;
    highlight: string | null;
    /** Set while the palette is the rename prompt for one group: `query` is
     *  then the name being typed, prefilled with `label`, and there is no
     *  command list. One modal slot for both, so the prompt is a modal
     *  everywhere the palette already is. */
    rename?: {
      groupKey: string;
      label: string;
      groupBy: GroupBy;
      /** The raw keys the alias table put in the group when the prompt
       *  opened (`aliasMembers`), to tell on Enter whether another instance
       *  renamed, reset or merged it meanwhile. */
      members: string[];
    };
  } | null;
  /**
   * The one repo filter, or null for all repos. Worktrees and PRs & issues
   * share it; Sessions always lists every repo, so it is null whenever
   * neither of those is open (`closeView` clears it).
   */
  scope: string | null;
  markedSessions: Set<string>;
  /**
   * The `V` range gesture (issue #246), or null when none is open. It is a
   * way of setting `markedSessions`, not a selection of its own: while it
   * is open, every cursor move rewrites the marks to `baseMarks` (the marks
   * the gesture opened on) plus the visible session rows from the anchor
   * row to the cursor. The anchor is an id, not a position, so rows
   * arriving or leaving above it cannot shift the range onto other rows.
   * Ending the gesture keeps whatever it marked.
   */
  markRange: { anchorId: string; baseMarks: Set<string> } | null;
  /**
   * The Worktrees panel, or null when closed. It is narrowed by `scope`.
   * Everything else the panel needs — the rows, the selection, the run log —
   * is local to the component: it is fetched on open and discarded on close,
   * so it would only be stale state for the rest of the picker's life.
   * `initialCursor` seeds the panel's cursor on that row's path, for a reopen
   * that should land where the user left (the review round-trip, a cancelled
   * spawn dialog); the panel falls back to the first row when the path is
   * not in the fetched list. `isReturn` marks exactly those reopens, and is
   * what lets the panel reuse its last completed prune scan instead of
   * re-firing it; a plain open (`W`, the group menu) always scans fresh.
   * A return reopens on the scope its action payload carried out, so the
   * panel comes back narrowed or widened exactly as the user left it.
   */
  worktrees: {
    initialCursor: string | null;
    isReturn: boolean;
  } | null;
  /**
   * The source picker, or null when closed (issue #151).
   *
   * `scope` narrows it exactly as it does the panel, and everything the picker
   * fetches is local to the component for the same reason. What travels
   * through the store is only what a REOPEN needs: `initialCursor` and
   * `initialFilter` put the user back where they were after a cancelled
   * dialog, and `origin` is the Worktrees panel that opened it, so Esc
   * reopens that panel on the row it was opened from instead of dropping the
   * user on the session list two surfaces away.
   */
  sourcePicker: {
    initialCursor: string | null;
    initialFilter: string;
    origin: SourcePickerOrigin | null;
  } | null;
  /**
   * A message that waits to be acknowledged, or null.
   *
   * The counterpart to `toastMessage`, and the difference is whether the user
   * now owns state they did not before. A move that parked work in a stash, or
   * that landed but left an entry to drop, hands them something to act on
   * later; a message that disappears on a timer is where that gets lost. Plain
   * refusals stay toasts.
   */
  notice: { title: string; lines: string[] } | null;
  iconStyle: IconStyle;
  previewWidth: number;
  activePaneId: string | null;
  activeSessionId: string | null;
  toastMessage: string | null;
  /**
   * The open row menu, or null. `highlight` is the keyboard-highlighted item,
   * and null is the state a MOUSE-opened menu starts in: the pointer does its
   * own highlighting on hover, and a row lit up under a pointer that is
   * elsewhere would be claiming a key press is pending when none is. `m` opens
   * with the first item lit instead, because a keyboard menu whose Enter did
   * nothing until an arrow key was pressed is a dead end.
   *
   * An item ID rather than a position, because the list MUTATES under an open
   * menu: "Move changes" arrives when the dirty check answers, and Fork can
   * vanish on an SSE update that drops `nativeSessionId`. By position, an
   * insertion above the highlight silently moves it onto a different item, and
   * the Enter that follows runs something the user never lit. By identity the
   * highlight stays on the item it was put on, and an item that disappears
   * takes its highlight with it — Enter then does nothing, which is the right
   * answer for a row that is no longer there.
   *
   * It lives ON the menu record rather than beside it, the same way the
   * new-session dialog's `dropdown` carries its own highlight: a highlight
   * that outlived its menu, or belonged to the other one, is not a state
   * either surface can be in.
   */
  contextMenu: {
    sessionId: string;
    x: number;
    y: number;
    highlight: string | null;
  } | null;
  groupContextMenu: {
    groupKey: string;
    x: number;
    y: number;
    highlight: string | null;
  } | null;
  /**
   * The row whose last response is being handed off while the user picks a
   * target, or null when nothing is being handed off.
   *
   * A transient MODE over the ordinary list rather than an overlay of its own:
   * picking a session is what this list already does, so j/k, the rows, the
   * grouping and the scroll all keep working and the mode costs one banner and
   * one branch in the key handler. The source is held by ID because the row
   * itself keeps moving underneath: SSE re-sorts the board while the user is
   * choosing, and a snapshot of the session would hand off yesterday's row.
   */
  handoffPick: { fromSessionId: string } | null;
  /**
   * The open Copy dialog, or null. `sessionId` is the row whose response is
   * being copied, held by ID for the same reason the handoff pick is: SSE
   * re-sorts the board while the dialog is up.
   *
   * `turns` is how much of the conversation to take, 1..MAX_TURNS, and 1 (the
   * last response on its own) is what it opens on, so the fast path is menu,
   * Copy, Enter.
   *
   * `pendingDigit` is true while a leading `1` or `2` is waiting to see
   * whether a second digit follows. It lives here rather than as a local
   * signal because it is part of what the number keys mean, and a half-typed
   * count that outlived its dialog is not a state this surface can be in.
   */
  copyDialog: {
    sessionId: string;
    turns: number;
    pendingDigit: boolean;
  } | null;
  /**
   * The open Hand off dialog, or null. It is what a pick TURNS INTO: the pick
   * mode ends when this opens, so the source and the target are both settled
   * and both held by ID, for the same reason the pick's source is (SSE re-sorts
   * the board, and a snapshot would hand off yesterday's row).
   *
   * `turns` and `pendingDigit` are the shared turns selector's state, the same
   * pair the Copy dialog holds; `note` is the optional one-liner the daemon
   * folds into the provenance header; `field` is which of the two rows the
   * keyboard is on, and it scopes the digits, so a `3` typed into a note can
   * never become a turn count.
   */
  handoffDialog: {
    fromSessionId: string;
    toSessionId: string;
    turns: number;
    pendingDigit: boolean;
    note: string;
    field: HandoffDialogField;
  } | null;
  /** Open new-session dialog, or null when it is closed. */
  newSession: NewSessionDraft | null;
  /** Agent last spawned from the dialog, the default when the selected row
   *  offers none. Persisted, because the one-shot picker exits on spawn and
   *  an in-process memory would never be read again. */
  lastSpawnAgent: string | null;
  columns?: ColumnsConfig;
  promptLines?: number;
  breakpoints?: BreakpointConfig;
  ageFadeAfter?: number;
  columnHeader?: ColumnHeaderMode;
  groupBy: GroupBy;
  hideIdle: boolean;
  /** The daemon's list of tmux sessions with no agent in them. */
  ordinarySessions: OrdinaryTmuxSession[];
  showOrdinarySessions: boolean;
}

/**
 * The narrowest terminal the preview opens on by default: a popup at 80% of
 * a terminal about 175 columns wide. Below it the list needs the columns
 * more. Only a default: `--preview`, a saved `P` toggle and the
 * `showPreview` preference all win, and it is decided once, at launch.
 */
const PREVIEW_AUTO_MIN_WIDTH = 140;

interface TUIStoreOptions {
  /** Undefined means nobody chose: the preview opens when `initialWidth` is
   *  at least {@link PREVIEW_AUTO_MIN_WIDTH}. */
  initialPreview?: boolean;
  /** The terminal's width at launch, for the preview's default. */
  initialWidth?: number;
  promptDisplay?: PromptDisplay;
  iconStyle?: IconStyle;
  previewWidth?: number;
  columns?: ColumnsConfig;
  promptLines?: number;
  breakpoints?: BreakpointConfig;
  ageFadeAfter?: number;
  columnHeader?: ColumnHeaderMode;
  /** Pin waiting sessions in the `needs attention` band (default true). */
  attentionBand?: boolean;
  searchPaneContent?: boolean;
  searchPaneLines?: number;
  /** TTL (ms) for the search pane-content cache (issue #55). Defaults to
   *  2500; injectable so tests can observe expiry without a multi-second wait. */
  searchPaneCacheTtlMs?: number;
  searchTranscript?: boolean;
  groupBy?: GroupBy;
  collapsedGroups?: string[];
  pinnedGroups?: string[];
  /** Group names, per groupBy mode (UIState `groupAliases`). */
  groupAliases?: GroupAliases;
  /** Merged-away groups' own layouts (UIState `groupLayouts`). */
  groupLayouts?: GroupLayouts;
  hideIdle?: boolean;
  showOrdinarySessions?: boolean;
  /** Last agent spawned from the new-session dialog, restored from UIState. */
  lastSpawnAgent?: string;
  sidebar?: boolean;
  /** Override state persistence (pass no-op in tests) */
  onPersistState?: (updates: Partial<UIState>) => void | Promise<void>;
  /** How long a finished invoke row lingers before removal. Defaults to
   *  INVOKE_FINISHED_LINGER_MS; lowered in tests. */
  invokeFinishedLingerMs?: number;
}

/**
 * Given a desired group order, compute the minimal pinnedGroups array.
 * Compares against the natural (auto-sorted with no pins) order.
 * Groups that match the natural tail order don't need pinning.
 * Also prunes any keys not present in the current group set.
 */
function computePinnedFromOrder(
  desiredOrder: string[],
  filtered: FilteredSession[],
  groupBy: GroupBy,
  aliases: GroupAliases,
): string[] {
  // Compute the natural order (no pins)
  const naturalOrder = sortGroups(
    groupSessions(filtered, groupBy, aliases),
    [],
  ).map((g) => g.key);

  // Only keep keys that exist as current groups (prune stale entries)
  const activeKeys = new Set(naturalOrder);
  const cleaned = desiredOrder.filter((k) => activeKeys.has(k));

  // Find how many groups at the tail of cleaned match the natural order.
  // Those don't need pinning. Everything before them does.
  let naturalIdx = naturalOrder.length - 1;
  let desiredIdx = cleaned.length - 1;

  while (naturalIdx >= 0 && desiredIdx >= 0) {
    if (naturalOrder[naturalIdx] === cleaned[desiredIdx]) {
      naturalIdx--;
      desiredIdx--;
    } else {
      break;
    }
  }

  // Pin everything from the start up to and including desiredIdx
  return cleaned.slice(0, desiredIdx + 1);
}

/** The cursor before a change of names, as {@link followGroupSelection}
 *  needs it: the selected header, or whether the selected row was drawn. */
interface SelectionSnapshot {
  header: { key: string; rawKeys: string[] } | null;
  rowDrawn: boolean;
}

/** `aliases` with mode `mode`'s map replaced by `entries` (dropped when
 *  empty). A new object every time: aliases are written whole. Built with
 *  `Object.fromEntries`, so a raw key spelled `__proto__` stays data. */
function withModeAliases(
  aliases: GroupAliases,
  mode: GroupBy,
  entries: Iterable<readonly [string, string]>,
): GroupAliases {
  const map = Object.fromEntries(entries);
  const next: GroupAliases = { ...aliases };
  if (Object.keys(map).length) next[mode] = map;
  else delete next[mode];
  return next;
}

/**
 * `layouts` with mode `mode`'s record replaced by `record`, its `merged`
 * keeping only keys `aliases` still renames in that mode (a key that is no
 * longer merged away has no layout to get back). Dropped with the mode's
 * last merge, so the next merge records the pins as they are then. A new
 * object every time; `merged` is built with `Object.fromEntries`, so a raw
 * key spelled `__proto__` stays data.
 */
function withModeLayouts(
  layouts: GroupLayouts,
  mode: GroupBy,
  record: MergeRecord | undefined,
  aliases: GroupAliases,
): GroupLayouts {
  const map = aliases[mode] ?? {};
  const merged = Object.fromEntries(
    Object.entries(record?.merged ?? {}).filter(([raw]) =>
      Object.hasOwn(map, raw),
    ),
  );
  const next: GroupLayouts = { ...layouts };
  if (record && Object.keys(merged).length)
    next[mode] = { pins: record.pins, merged };
  else delete next[mode];
  return next;
}

/**
 * The raw keys the alias table folds into group `key`, sorted: every key
 * renamed to it, plus `key` itself unless it is renamed away. Depends only
 * on the aliases, never on which sessions exist, so it changes exactly when
 * a rename, reset or merge changes what the group is.
 */
function aliasMembers(
  key: string,
  map: Readonly<Record<string, string>> | undefined,
): string[] {
  const aliased = map ?? {};
  const members = Object.keys(aliased).filter((raw) => aliased[raw] === key);
  if (!Object.hasOwn(aliased, key)) members.push(key);
  return members.sort((a, b) => a.localeCompare(b));
}

/**
 * The raw keys that stand for pin `pin` in a `MergeRecord.pins`: the keys
 * renamed to it without merging, or its own key where nothing was (and it
 * is not itself renamed away). A key merged in from elsewhere has its own
 * place in the record, and a name is not a raw key: a group renamed to
 * `Beta` is `beta` here, so a different group named `Beta` later never
 * takes its place. From the aliases and the merge record alone, never from
 * which sessions are live, so a group is the same pin while its own key
 * has no session.
 */
function ownKeys(
  pin: string,
  map: Readonly<Record<string, string>> | undefined,
  merged: Readonly<Record<string, unknown>>,
): string[] {
  const aliased = map ?? {};
  const renamed = Object.keys(aliased).filter(
    (raw) => aliased[raw] === pin && !Object.hasOwn(merged, raw),
  );
  if (renamed.length) return renamed.sort((a, b) => a.localeCompare(b));
  return Object.hasOwn(aliased, pin) ? [] : [pin];
}

/**
 * `pinned`, each pin spelled by `spell`, with the raw keys `keys` laid in
 * among them in one pass over `pins` (a `MergeRecord.pins`): each key right
 * after the pin holding (`holds`) the nearest key before it in `pins`, or
 * ahead of every pin where none does, in `pins` order. A key `pins` does
 * not have is left out, and so is one a pin already holds (a pin it has now
 * is newer than the record). The pins themselves keep their order, so one
 * moved or added since `pins` was recorded stays where it is now.
 */
function layIn(
  pinned: readonly string[],
  holds: (pin: string) => readonly string[],
  pins: readonly string[],
  keys: Iterable<string>,
  spell: (pin: string) => readonly string[],
): string[] {
  const holder = new Map<string, number>();
  pinned.forEach((pin, i) => {
    for (const raw of holds(pin)) holder.set(raw, i + 1);
  });
  // gaps[0] is ahead of every pin, gaps[i + 1] right after pinned[i].
  const gaps: string[][] = pinned.map(() => []).concat([[]]);
  const left = new Set(keys);
  let gap = 0;
  for (const raw of pins) {
    const at = holder.get(raw);
    if (at !== undefined) gap = at;
    else if (left.delete(raw)) gaps[gap]!.push(raw);
  }
  return [
    ...gaps[0]!,
    ...pinned.flatMap((pin, i) => [...spell(pin), ...gaps[i + 1]!]),
  ];
}

/** `keys` with `key` replaced in place by `replacement`, each key kept once
 *  (its first place wins). */
function spliceKey(
  keys: readonly string[],
  key: string,
  replacement: readonly string[],
): string[] {
  const out: string[] = [];
  for (const k of keys)
    for (const next of k === key ? replacement : [k])
      if (!out.includes(next)) out.push(next);
  return out;
}

/** Whether two key lists hold the same keys, in any order. */
function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((key) => set.has(key));
}

/**
 * How long a finished subprocess invoke row lingers on the board (showing
 * its success/failure outcome) before it is removed. Purely visual: the
 * `/tmp` result file the orchestrator reads via `ccmux invoke result`
 * persists independently of this window.
 */
export const INVOKE_FINISHED_LINGER_MS = 6000;

/**
 * Build the paneless `EnrichedSession` the board shows for a subprocess
 * invoke worker (codex/cursor/opencode/gemini), which creates no tmux
 * session and would otherwise be invisible. Keyed by `invocationId`.
 *
 * `project` and the worktree fields come off the event, where the daemon
 * resolved them with the same git-aware `deriveProject`
 * (`src/daemon/project-derivation.ts`) every real session goes through, so
 * an invoke launched from a worktree groups with that repo's other sessions
 * instead of stranding itself under the worktree's directory name. That
 * matters for the row's whole lifetime, not just briefly: subprocess invoke
 * rows live ONLY in the TUI (no daemon session is ever created for them,
 * which is why the `setSessions` merge preserves them), so nothing later
 * corrects the value. The plain-basename fallback covers a board connected
 * to a daemon predating those fields. `lastActivityAt` is the start time so
 * the existing `useTick` age column counts up live (a stuck worker reads as
 * stale).
 */
export function fabricateInvokeSession(
  event: InvocationStartedEvent,
): EnrichedSession {
  // `||`, not `??`: an empty-string project would render a nameless group.
  const project = event.project || event.cwd.split("/").pop() || event.agent;
  return {
    id: event.invocationId,
    agentType: event.agent,
    trackingMode: "native",
    project,
    cwd: event.cwd,
    logPath: null,
    status: "working",
    attentionType: null,
    pendingTool: null,
    inPlanMode: false,
    tmuxPane: null,
    updatedAt: new Date(event.startedAt),
    lastActivityAt: event.startedAt,
    lastUserInputAt: null,
    subagents: [],
    gitBranch: null,
    version: null,
    pid: null,
    statusChangedAt: event.startedAt,
    attentionGeneration: 0,
    previousStatus: null,
    attentionState: null,
    lastSeenAt: null,
    lastPrompt: null,
    prompts: [],
    tmuxTarget: null,
    paneCwd: null,
    paneTitle: null,
    summary: null,
    isWorktree: event.isWorktree ?? false,
    mainRepoRoot: event.mainRepoRoot ?? null,
    worktreeRoot: event.worktreeRoot ?? null,
    originInvocationId: event.invocationId,
    originInvocationStatus: "running",
  };
}

/**
 * Wrap the first case-insensitive occurrence of `lowerQuery` in `text` with a
 * single `<b>...</b>` span (the same markup fuzzysort's `.highlight()` emits,
 * which `HighlightedText` renders). Returns `text` unchanged when absent.
 * Used for prompt matches, which are substring-based (not fuzzy).
 */
function wrapFirstMatch(text: string, lowerQuery: string): string {
  const idx = text.toLowerCase().indexOf(lowerQuery);
  if (idx === -1) return text;
  const end = idx + lowerQuery.length;
  return `${text.slice(0, idx)}<b>${text.slice(idx, end)}</b>${text.slice(end)}`;
}

const PROMPT_DISPLAY_LABEL: Record<PromptDisplay, string> = {
  inline: "Prompt: inline",
  row2: "Prompt: own row",
  off: "Prompt: off",
};

export function createTUIStore(options: TUIStoreOptions = {}) {
  const [tick, setTick] = createSignal(0);
  const attentionBand = options.attentionBand ?? true;
  const searchPaneContentEnabled = options.searchPaneContent ?? true;
  const searchPaneLines = options.searchPaneLines ?? 100;
  const searchTranscriptEnabled = options.searchTranscript ?? true;
  /** Shortest query that triggers the transcript search (matches the daemon's
   *  MIN_QUERY_LEN; kept local so the TUI bundle doesn't import daemon code). */
  const MIN_TRANSCRIPT_QUERY_LEN = 2;

  const [paneCache, setPaneCache] = createSignal<Map<string, string>>(
    new Map(),
  );

  /**
   * Raw per-pane capture cache (keyed by tmux pane id, not session id) with a
   * short TTL. The search effect below debounces 250ms per keystroke pause,
   * but typing a query with natural pauses re-triggers that debounce
   * repeatedly; without this, every pause re-captures every visible pane.
   * Content staler than a couple of seconds is irrelevant for search ranking,
   * so a cache hit within the TTL skips the `tmux capture-pane` entirely
   * (issue #55). Pruned to the current session list's panes on every effect
   * run (below) so a closed session's entry doesn't linger forever in a
   * long-lived TUI process.
   */
  const paneContentCache = new Map<
    string,
    { content: string; capturedAt: number }
  >();
  const paneContentCacheTtlMs = options.searchPaneCacheTtlMs ?? 2500;

  // Live transcript matches keyed by session id, populated by the debounced
  // /search effect below.
  const [transcriptCache, setTranscriptCache] = createSignal<
    Map<string, TranscriptMatch[]>
  >(new Map());

  // Signals for state that can't live in solid-js store (Set, nullable selection)
  const [collapsedGroups, setCollapsedGroups] = createSignal<Set<string>>(
    new Set(options.collapsedGroups ?? []),
  );
  /** The selected row when it is not an agent session: a group header, or an
   *  ordinary tmux session (see `nonSessionRowKey`). */
  const [selectedHeaderKey, setSelectedHeaderKey] = createSignal<string | null>(
    null,
  );
  const [pinnedGroups, setPinnedGroups] = createSignal<string[]>(
    options.pinnedGroups ?? [],
  );
  /** Group names, per groupBy mode. Every group key the store derives goes
   *  through these (`groupKeyOf`), and they are written whole, never one
   *  mode's map: `setUIState` merges only one level deep. */
  const [groupAliases, setGroupAliases] = createSignal<GroupAliases>(
    normalizeGroupAliases(options.groupAliases),
  );
  /**
   * The layout each merged-away raw key had of its own (pin index, collapse),
   * recorded by a merge and spent by the reset that splits it back out, so a
   * reset restores each source rather than handing it the target's layout.
   * Per mode, written whole with the aliases, and pruned to keys that are
   * still aliased.
   */
  const [groupLayouts, setGroupLayouts] = createSignal<GroupLayouts>(
    normalizeGroupLayouts(options.groupLayouts),
  );
  /** The current grouping's key for `session`, renames applied. */
  const sessionGroupKey = (session: EnrichedSession): string =>
    groupKeyOf(session, state.groupBy, groupAliases());

  // Debounced persistence for UI state (avoids disk writes on every keypress)
  const persistStateFn = options.onPersistState ?? setUIState;
  let statePersistTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingUpdates: Partial<UIState> = {};
  function persistUIState(updates: Partial<UIState>) {
    pendingUpdates = { ...pendingUpdates, ...updates };
    if (statePersistTimer) clearTimeout(statePersistTimer);
    statePersistTimer = setTimeout(() => {
      persistStateFn(pendingUpdates);
      pendingUpdates = {};
      statePersistTimer = null;
    }, 300);
  }

  /**
   * Write `updates` immediately, carrying any debounced batch with them.
   *
   * Bypassing the queue rather than flushing it loses whatever is sitting in
   * it: press `f` and then spawn within 300ms and the pending `hideIdle`
   * dies with the process, because the caller exits as soon as this
   * resolves. Cancelling the timer and folding `pendingUpdates` in turns the
   * exit-adjacent write into a flush of everything outstanding.
   */
  function flushUIState(updates: Partial<UIState>): Promise<void> {
    if (statePersistTimer) {
      clearTimeout(statePersistTimer);
      statePersistTimer = null;
    }
    const merged = { ...pendingUpdates, ...updates };
    pendingUpdates = {};
    // A flush with nothing to say still cancels the timer above, but it must
    // not turn into a disk write: callers flush unconditionally so the queue
    // always drains, and `setUIState` is a real read-modify-write.
    if (Object.keys(merged).length === 0) return Promise.resolve();
    return Promise.resolve(persistStateFn(merged));
  }
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  /** How the current toast fits itself to the toast's columns, when it
   *  shortens in a chosen order (`group-copy.ts`) rather than wrapping. */
  const [toastFit, setToastFit] = createSignal<
    ((width: number) => string) | null
  >(null);

  /** Invocation ids currently in flight (every invoke, Claude included).
   *  Driven by invocation_started/finished SSE events; mirrors the daemon's
   *  `inFlightCount` and feeds the board's in-flight count. Includes a
   *  Claude invoke parked at a permission prompt (which a row-status count
   *  would miss). Survives reconnect (separate from the sessions array). */
  const [invocationInFlight, setInvocationInFlight] = createSignal<Set<string>>(
    new Set(),
  );

  /** Pending removals of finished subprocess invoke rows, keyed by
   *  invocationId, so a `started` for a reused id can cancel a stale
   *  removal (newest-wins) and so cleanup can clear them all. */
  const invokeRemovalTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Monotonic version counter for sidebar state sync.
   *  Incremented on every local selection change so echo-back events
   *  from the daemon can be detected and ignored, while peer sidebars
   *  with independent counters are identified via sidebarInstanceId. */
  const SIDEBAR_STATE_TIMEOUT_MS = 500;
  const MAX_TRACKED_SENDERS = 128;
  const sidebarInstanceId = crypto.randomUUID();
  let sidebarVersion = 0;
  let localSidebarTouched = false;
  let sidebarBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  let sidebarInflightAbort: AbortController | null = null;
  const lastVersionBySender = new Map<string, number>();
  let localScrollTop: number | undefined;
  const [scrollSync, setScrollSync] = createSignal<{
    top: number;
    generation: number;
  } | null>(null);

  function canSyncScrollTop(): boolean {
    return Boolean(options.sidebar) && state.searchQuery.trim().length === 0;
  }

  function recordSenderVersion(senderId: string, version: number) {
    lastVersionBySender.delete(senderId);
    lastVersionBySender.set(senderId, version);
    if (lastVersionBySender.size > MAX_TRACKED_SENDERS) {
      const oldest = lastVersionBySender.keys().next().value;
      if (oldest !== undefined) lastVersionBySender.delete(oldest);
    }
  }

  function buildSidebarStatePayload() {
    return {
      selectedSessionId: state.selectedSessionId,
      selectedHeaderKey: selectedHeaderKey(),
      ...(canSyncScrollTop() && localScrollTop !== undefined
        ? { scrollTop: localScrollTop }
        : {}),
      version: sidebarVersion,
      senderId: sidebarInstanceId,
    };
  }

  function postSidebarState(): Promise<Response> {
    sidebarInflightAbort?.abort();
    const controller = new AbortController();
    sidebarInflightAbort = controller;
    return fetch(`${getDaemonUrl()}/sidebar-state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildSidebarStatePayload()),
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(SIDEBAR_STATE_TIMEOUT_MS),
      ]),
    }).finally(() => {
      if (sidebarInflightAbort === controller) {
        sidebarInflightAbort = null;
      }
    });
  }

  /** Broadcast sidebar selection to all instances via daemon SSE.
   *  Debounced to coalesce rapid navigation into a single broadcast. */
  function broadcastSidebarState() {
    localSidebarTouched = true;
    sidebarVersion++;
    if (sidebarBroadcastTimer) clearTimeout(sidebarBroadcastTimer);
    sidebarBroadcastTimer = setTimeout(() => {
      sidebarBroadcastTimer = null;
      postSidebarState().catch(() => {});
    }, 100);
  }

  /** Immediately flush sidebar state to the daemon without debounce so
   *  peer sidebars receive selection + scrollTop before tmux switches windows. */
  async function flushSidebarStateNow(scrollTop?: number): Promise<void> {
    localSidebarTouched = true;
    if (typeof scrollTop === "number" && Number.isFinite(scrollTop)) {
      localScrollTop = scrollTop;
    }
    sidebarVersion++;
    if (sidebarBroadcastTimer) {
      clearTimeout(sidebarBroadcastTimer);
      sidebarBroadcastTimer = null;
    }
    try {
      await postSidebarState();
    } catch {
      // Best-effort sync
    }
  }

  /** Check if an incoming sidebar state event should be applied locally */
  function isSidebarVersionNewer(
    incomingVersion: number | undefined,
    incomingSenderId?: string,
  ): boolean {
    if (incomingSenderId !== undefined) {
      if (incomingSenderId === sidebarInstanceId) return false;
      if (incomingVersion !== undefined) {
        const lastSeen = lastVersionBySender.get(incomingSenderId) ?? 0;
        if (incomingVersion <= lastSeen) return false;
        recordSenderVersion(incomingSenderId, incomingVersion);
        if (incomingVersion > sidebarVersion) {
          sidebarVersion = incomingVersion;
        }
      }
      return true;
    }
    if (incomingVersion === undefined) return true; // legacy event without version
    return incomingVersion > sidebarVersion;
  }

  onCleanup(() => {
    if (statePersistTimer) clearTimeout(statePersistTimer);
    if (sidebarBroadcastTimer) clearTimeout(sidebarBroadcastTimer);
    if (sidebarInflightAbort) {
      sidebarInflightAbort.abort();
      sidebarInflightAbort = null;
    }
    if (toastTimer) clearTimeout(toastTimer);
    for (const timer of invokeRemovalTimers.values()) clearTimeout(timer);
    invokeRemovalTimers.clear();
  });

  const [state, setState] = createStore<TUIState>({
    sessions: [],
    selectedSessionId: null,
    searchQuery: "",
    searchMode: false,
    confirmMode: false,
    confirmSessionId: null,
    confirmAction: null,
    confirmSessionIds: [],
    confirmLabel: null,
    connectionState: "disconnected",
    daemonHealth: { degraded: false },
    tmuxSocketError: null,
    error: null,
    showPreview: options.sidebar
      ? false
      : (options.initialPreview ??
        (options.initialWidth ?? 0) >= PREVIEW_AUTO_MIN_WIDTH),
    promptDisplay: options.promptDisplay ?? DEFAULT_PROMPT_DISPLAY,
    previewFocused: false,
    showHelp: false,
    palette: null,
    scope: null,
    markedSessions: new Set<string>(),
    markRange: null,
    worktrees: null,
    sourcePicker: null,
    notice: null,
    iconStyle: options.iconStyle ?? "dot",
    previewWidth: options.previewWidth ?? 40,
    activePaneId: null,
    activeSessionId: null,
    toastMessage: null,
    contextMenu: null,
    groupContextMenu: null,
    handoffPick: null,
    copyDialog: null,
    handoffDialog: null,
    newSession: null,
    lastSpawnAgent: options.lastSpawnAgent ?? null,
    columns: options.columns,
    promptLines: options.promptLines,
    breakpoints: options.breakpoints,
    ageFadeAfter: options.ageFadeAfter,
    columnHeader: options.columnHeader,
    groupBy: options.groupBy ?? DEFAULT_GROUP_BY,
    hideIdle: options.hideIdle ?? false,
    ordinarySessions: [],
    showOrdinarySessions: options.showOrdinarySessions ?? false,
  });

  // Effect: capture pane content for search (debounced)
  // Only tracks searchQuery - sessions read via untrack to avoid re-firing on SSE updates
  createEffect(() => {
    const query = state.searchQuery.trim();
    if (!query || !searchPaneContentEnabled) {
      if (paneCache().size > 0) setPaneCache(new Map());
      return;
    }

    const sessions = untrack(() => [...state.sessions]);
    const timer = setTimeout(async () => {
      // Cross-server `%N` collision (utils/server-guard.ts): every pane id in
      // this batch comes from the one daemon, so one cached verdict covers
      // them all. Capturing would match search against the WRONG panes'
      // content; fail to no-match instead.
      if (!isSameServerCached()) {
        setPaneCache(new Map());
        return;
      }
      const now = Date.now();
      const livePanes = new Set(
        sessions.filter((s) => s.tmuxPane).map((s) => s.tmuxPane!),
      );
      // Bound the cache to panes this batch actually cares about: a pane
      // that dropped out of the session list (session closed) has nothing
      // left to look it up by, so keeping its entry around would only grow
      // the map forever across a long-lived TUI process.
      for (const paneId of paneContentCache.keys()) {
        if (!livePanes.has(paneId)) paneContentCache.delete(paneId);
      }
      const cache = new Map<string, string>();
      await Promise.all(
        sessions
          .filter((s) => s.tmuxPane)
          .map(async (s) => {
            const paneId = s.tmuxPane!;
            const cached = paneContentCache.get(paneId);
            if (cached && now - cached.capturedAt < paneContentCacheTtlMs) {
              cache.set(s.id, cached.content);
              return;
            }
            // A gone pane has nothing to match; capturePane throws, treat as empty.
            const content = await capturePane(paneId, searchPaneLines).catch(
              () => "",
            );
            const stripped = stripAnsi(content);
            paneContentCache.set(paneId, {
              content: stripped,
              capturedAt: now,
            });
            cache.set(s.id, stripped);
          }),
      );
      setPaneCache(cache);
    }, 250);

    onCleanup(() => clearTimeout(timer));
  });

  // Effect: fetch live transcript matches for search (debounced). Mirrors the
  // pane-content effect but hits the daemon's /search endpoint, so it can match
  // full Claude/Codex history (user + assistant text), not just the in-memory
  // prompt index. No cross-server guard is needed: /search results are keyed by
  // the same daemon's session ids the SSE stream produced (unlike pane ids,
  // which can collide across tmux servers).
  //
  // Every effect run (including the short-query clear branch) bumps a
  // generation counter; the async body drops its result if a newer run has
  // started. Without this, a slow response for query A could overwrite the
  // cache after fast query B already responded, or a response landing after
  // the query was cleared could repopulate stale rows.
  let transcriptSearchGen = 0;
  createEffect(() => {
    const query = state.searchQuery.trim();
    const gen = ++transcriptSearchGen;
    if (!searchTranscriptEnabled || query.length < MIN_TRANSCRIPT_QUERY_LEN) {
      if (transcriptCache().size > 0) setTranscriptCache(new Map());
      return;
    }

    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `${getDaemonUrl()}/search?q=${encodeURIComponent(query)}`,
        );
        if (gen !== transcriptSearchGen) return; // superseded by a newer run
        if (!res.ok) {
          setTranscriptCache(new Map());
          return;
        }
        const data = (await res.json()) as {
          results: { sessionId: string; matches: TranscriptMatch[] }[];
        };
        if (gen !== transcriptSearchGen) return; // superseded during json parse
        const map = new Map<string, TranscriptMatch[]>();
        for (const r of data.results) map.set(r.sessionId, r.matches);
        setTranscriptCache(map);
      } catch {
        if (gen !== transcriptSearchGen) return;
        setTranscriptCache(new Map());
      }
    }, 250);

    onCleanup(() => clearTimeout(timer));
  });

  // Derived: sorted sessions (by status priority, then time).
  // Custom equality keeps the previous array identity when a delta didn't
  // actually move any row, so the downstream memo chain (filter -> fuzzy ->
  // flatItems -> row renders) doesn't rebuild on every SSE event.
  const sortedSessions = trackedMemo(
    "sortedSessions",
    () => {
      const statusOrder: Record<string, number> = {
        waiting: 0,
        working: 1,
        idle: 1,
      };

      // Decorate once per session so the comparator doesn't re-run
      // Date.parse O(n log n) times per sort.
      const keyed = state.sessions.map((s) => ({
        session: s,
        status: statusOrder[s.status],
        // Within same status, sort by last user input; sessions that never
        // get one (marker/terminal-tracked agents, invoke rows) fall back to
        // their last status transition. Both keys are frozen while a session
        // works. Never lastActivityAt: it refreshes continuously on working
        // sessions, and a list that reorders between two keypresses makes j/k
        // navigation orbit the churning rows instead of advancing.
        time: s.lastUserInputAt
          ? Date.parse(s.lastUserInputAt)
          : s.statusChangedAt
            ? Date.parse(s.statusChangedAt)
            : 0,
      }));
      keyed.sort((a, b) => a.status - b.status || b.time - a.time);
      return keyed.map((k) => k.session);
    },
    {
      equals: (prev, next) =>
        prev.length === next.length && prev.every((s, i) => s === next[i]),
    },
  );

  /** Sessions waiting for the user, hidden rows included, for the strip. */
  const waitingCount = createMemo(
    () => state.sessions.filter((s) => s.status === "waiting").length,
  );

  // Derived: status-filtered sessions (hide idle toggle, keeps unread/read visible)
  const statusFilteredSessions = trackedMemo("statusFilteredSessions", () => {
    const sorted = sortedSessions();
    if (!state.hideIdle) return sorted;
    const filtered = sorted.filter(
      (s) => s.status !== "idle" || s.attentionState !== null,
    );
    // Preserve reference when filter removes nothing to avoid downstream recomputation
    return filtered.length === sorted.length ? sorted : filtered;
  });

  // Derived: filtered sessions (fuzzy search + pane content)
  // Cache for the empty-query path: keyed on the upstream array identity so
  // toggling search on/off (or any re-run with unchanged sessions) returns
  // the same wrapper array instead of rebuilding the downstream chain.
  let emptyQueryInput: EnrichedSession[] | null = null;
  let emptyQueryResult: FilteredSession[] | null = null;
  const filteredSessions = trackedMemo("filteredSessions", () => {
    const sorted = statusFilteredSessions();
    const query = state.searchQuery.trim();

    if (!query) {
      if (emptyQueryInput !== sorted || !emptyQueryResult) {
        emptyQueryInput = sorted;
        emptyQueryResult = sorted.map((s) => ({
          session: s,
          highlights: null,
          paneMatch: false,
        }));
      }
      return emptyQueryResult;
    }

    const lowerQuery = query.toLowerCase();

    // Metadata matches (instant, synchronous, fuzzy over the four identity
    // fields). Prompts are deliberately NOT a fuzzysort key: fuzzy over a
    // joined multi-prompt haystack is far too permissive (nearly any query
    // scatter-matches as a subsequence, so the filter stops filtering).
    // Recent prompts match by substring instead, consistent with how pane
    // and transcript content match.
    //
    // threshold is on fuzzysort v3's 0..1 scale (1 = exact). 0.3 kills
    // scatter-matches over long lastPrompt text (a content word like
    // "MERGEABLE" admitted a third of all sessions at no threshold) while
    // keeping genuinely fuzzy identity lookups ("fjump" -> FlashJump,
    // "ccmx" -> ccmux; 0.5 already rejects the latter). The v2-era -10000
    // this replaces filtered nothing on the v3 scale.
    //
    // The group key rides along as a fifth fuzzy field (issue #50): under
    // session/window grouping it is the tmux session/window name, which no
    // other field covers; under project/cwd it mostly mirrors those fields,
    // and under "none" it is "" and can never match.
    const groupBy = state.groupBy;
    const aliases = groupAliases();
    const results = fuzzysort.go(query, sorted, {
      keys: [
        "project",
        "cwd",
        "gitBranch",
        "lastPrompt",
        (s: EnrichedSession) =>
          groupBy === "none" ? "" : groupKeyOf(s, groupBy, aliases),
        // A renamed group is still found by the key it was renamed from (the
        // group preview shows it): a tmux session renamed `Office` is still
        // the `work` session to tmux, and to the user.
        (s: EnrichedSession) => aliasedRawKey(s, groupBy, aliases) ?? "",
      ],
      threshold: 0.3,
    });
    const metadataMap = new Map(results.map((r) => [r.obj.id, r]));

    // Prompt matches (substring over the in-memory prompt index). Scan each
    // session's prompts newest-first and keep the newest one that contains the
    // query, highlighted with a single `<b>` span around the first occurrence.
    // Each prompt is normalized to a single line FIRST (same reduction the
    // lastPrompt subtitle uses), both so a multi-line prompt (task
    // notifications, teammate messages) can't render embedded newlines that
    // overlap in the height-1 row, and so a spaced query can match across what
    // was a newline.
    // `recency` is the matched prompt's position in the index (newest = 1,
    // oldest = 0), feeding the score so a fresh prompt outranks a stale one.
    const promptMatches = new Map<string, { line: string; recency: number }>();
    for (const s of sorted) {
      const prompts = s.prompts ?? [];
      for (let i = prompts.length - 1; i >= 0; i--) {
        const norm = normalizePrompt(prompts[i]);
        if (norm.toLowerCase().includes(lowerQuery)) {
          promptMatches.set(s.id, {
            line: wrapFirstMatch(norm, lowerQuery),
            recency: prompts.length > 1 ? i / (prompts.length - 1) : 1,
          });
          break;
        }
      }
    }

    // Summary matches (substring over the agent's pane-title summary). The
    // `summary` cell is what a stock layout shows, so the text on screen has
    // to be searchable; without this a user searching for what they can read
    // on the row gets nothing back. Substring, not fuzzysort, for the same
    // reason `lastPrompt` renders that way: a scatter match over free text
    // produces single-char spans that read as noise.
    const summaryMatches = new Map<string, string>();
    for (const s of sorted) {
      const summary = s.summary;
      if (!summary) continue;
      if (!summary.toLowerCase().includes(lowerQuery)) continue;
      summaryMatches.set(s.id, wrapFirstMatch(summary, lowerQuery));
    }

    // Pane content matches (from async cache)
    const cache = paneCache();
    const paneMatches = new Set<string>();
    if (cache.size > 0) {
      for (const [id, content] of cache) {
        if (content.toLowerCase().includes(lowerQuery)) {
          paneMatches.add(id);
        }
      }
    }

    // Transcript matches (from async /search cache)
    const transcript = transcriptCache();

    // Union: sessions matching metadata OR prompt OR pane content OR transcript
    const allMatchIds = new Set([
      ...results.map((r) => r.obj.id),
      ...promptMatches.keys(),
      ...summaryMatches.keys(),
      ...paneMatches,
      ...transcript.keys(),
    ]);

    // Build result rows, each with a composite relevance score (issue #50),
    // then order by score descending. The upstream waiting-first/recency
    // order survives ONLY as the tiebreak: the sort is stable, so equal
    // scores keep their original relative order. Scores are a pure function
    // of this memo's tracked inputs (query, sessions, caches, groupBy), so a
    // re-rank happens only when one of them changes; selection survives it
    // because it is pinned by session id, not by index.
    const rows = sorted
      .filter((s) => allMatchIds.has(s.id))
      .map((s) => {
        const fzResult = metadataMap.get(s.id);
        const promptMatch = promptMatches.get(s.id);
        const summaryMatch = summaryMatches.get(s.id);
        const tMatches = transcript.get(s.id);
        // `lastPrompt` renders as a substring highlight on normalized text
        // (like `prompts`), NOT fuzzysort markup: a fuzzy scatter-match over a
        // long prompt produces dozens of single-char <b> fragments that read
        // as noise, and a multi-line prompt would render raw newlines. Fuzzy
        // still controls MEMBERSHIP via the four keys; this only changes what
        // renders. A scatter-only hit shows the plain truncated lastPrompt
        // (null here, via SessionItem's text() fallback).
        const lpNorm = normalizePrompt(s.lastPrompt ?? "");
        const lastPromptHl = lpNorm.toLowerCase().includes(lowerQuery)
          ? wrapFirstMatch(lpNorm, lowerQuery)
          : null;
        // Build highlights when EITHER a metadata field or a prompt matched;
        // a prompt-substring-only match still needs to carry highlights.prompts
        // (with the four metadata fields null). project/cwd/gitBranch keep
        // fuzzysort markup (short strings, few segments, render fine).
        const highlights =
          fzResult || promptMatch || summaryMatch
            ? {
                project: fzResult?.[0]?.highlight("<b>", "</b>") || null,
                cwd: fzResult?.[1]?.highlight("<b>", "</b>") || null,
                gitBranch: fzResult?.[2]?.highlight("<b>", "</b>") || null,
                lastPrompt: lastPromptHl,
                prompts: promptMatch?.line ?? null,
                summary: summaryMatch ?? null,
              }
            : null;

        // Per-key fuzzysort scores (0..1; 0 = key didn't match) split the
        // metadata union into tiers: project/branch/group key are identity,
        // cwd is location (long paths scatter-match, so it weighs less).
        const identityFz = fzResult
          ? Math.max(
              fzResult[0]?.score ?? 0,
              fzResult[2]?.score ?? 0,
              fzResult[4]?.score ?? 0,
              fzResult[5]?.score ?? 0,
            )
          : 0;
        const cwdFz = fzResult?.[1]?.score ?? 0;
        const lastPromptFz = fzResult?.[3]?.score ?? 0;

        // One contribution per matched source. Tier bases keep ordering
        // strict: identity 3000+, cwd 2000+, prompt substring 1000+ (newer
        // prompts higher), pane 600, transcript 400. A fuzzy-only lastPrompt
        // hit (scatter match, no substring occurrence) is weak evidence and
        // scores below pane. The row's score is its best contribution plus 50
        // per additional matched source. INVARIANT: the maximum total bonus
        // (50 x 4 extra sources = 200) must stay strictly below every gap a
        // row could actually cross; keep it well under the smallest tier gap
        // (pane 600 - transcript 400 = 200) when retuning either number, so
        // corroboration can never lift a row past a stronger tier.
        const contributions: { source: MatchSource; value: number }[] = [];
        if (identityFz > 0) {
          contributions.push({
            source: "identity",
            value: 3000 + 1000 * identityFz,
          });
        }
        if (cwdFz > 0) {
          contributions.push({ source: "cwd", value: 2000 + 500 * cwdFz });
        }
        // Summary and prompt share ONE contribution because they share one
        // cell: a second source would make the maximum cross-source bonus
        // 250, which crosses the smallest tier gap (pane 600 - transcript
        // 400) and would let corroboration lift a row past a stronger tier.
        // The summary is always current, so it scores as a newest-prompt
        // substring hit does.
        const promptTier = Math.max(
          promptMatch ? 1000 + 500 * promptMatch.recency : 0,
          summaryMatch ? 1500 : 0,
          lastPromptFz > 0 ? 500 * lastPromptFz : 0,
        );
        if (promptTier > 0) {
          contributions.push({ source: "prompt", value: promptTier });
        }
        if (paneMatches.has(s.id)) {
          contributions.push({ source: "pane", value: 600 });
        }
        const transcriptMatch = tMatches !== undefined && tMatches.length > 0;
        if (transcriptMatch) {
          contributions.push({ source: "transcript", value: 400 });
        }
        contributions.sort((a, b) => b.value - a.value);
        const best = contributions[0];

        return {
          session: s,
          highlights,
          paneMatch: paneMatches.has(s.id),
          transcriptMatch,
          transcriptSnippet: tMatches?.[0]?.snippet,
          score: best ? best.value + 50 * (contributions.length - 1) : 0,
          matchSources: contributions.map((c) => c.source),
          primarySource: best?.source,
        };
      });

    rows.sort((a, b) => b.score - a.score);
    return rows;
  });

  let previousSessionItems = new Map<
    string,
    Extract<FlatItem, { type: "session" }>
  >();
  let previousHeaderItems = new Map<
    string,
    Extract<FlatItem, { type: "header" }>
  >();

  // Its own memo, so agent churn never rebuilds the section's rows.
  const ordinaryItems = trackedMemo("ordinaryItems", () =>
    state.showOrdinarySessions
      ? buildOrdinaryItems(state.ordinarySessions, state.searchQuery.trim())
      : [],
  );

  const flatItems = trackedMemo("flatItems", () => {
    const isSearching = state.searchQuery.trim().length > 0;
    const rawItems = buildFlatItems(
      filteredSessions(),
      state.groupBy,
      collapsedGroups(),
      isSearching,
      pinnedGroups(),
      attentionBand,
      groupAliases(),
    );
    const nextSessionItems = new Map<
      string,
      Extract<FlatItem, { type: "session" }>
    >();
    const nextHeaderItems = new Map<
      string,
      Extract<FlatItem, { type: "header" }>
    >();
    const stabilized = rawItems.map((item) => {
      if (item.type === "header") {
        // Every status flip reruns this memo, and a fresh header object would
        // push new props into every kept header row. Members compare by
        // session: every reader of a header's members reads only `.session`,
        // so a reused header may carry an older wrapper of the same session.
        const prev = previousHeaderItems.get(item.groupKey);
        const prevKeys = prev?.rawKeys;
        const header =
          prev &&
          prev.label === item.label &&
          prev.count === item.count &&
          prev.collapsed === item.collapsed &&
          prev.repoRoot === item.repoRoot &&
          (prevKeys === item.rawKeys ||
            (prevKeys?.length === item.rawKeys?.length &&
              prevKeys!.every((k, i) => k === item.rawKeys![i]))) &&
          prev.members.length === item.members.length &&
          prev.members.every((m, i) => m.session === item.members[i]!.session)
            ? prev
            : item;
        nextHeaderItems.set(item.groupKey, header);
        return header;
      }
      const cacheKey = `${item.groupKey}\0${item.filteredSession.session.id}`;
      const prev = previousSessionItems.get(cacheKey);
      if (
        prev &&
        prev.groupKey === item.groupKey &&
        prev.sharedTmuxSession === item.sharedTmuxSession &&
        prev.filteredSession.session === item.filteredSession.session &&
        prev.filteredSession.highlights === item.filteredSession.highlights &&
        prev.filteredSession.paneMatch === item.filteredSession.paneMatch &&
        prev.filteredSession.transcriptMatch ===
          item.filteredSession.transcriptMatch &&
        prev.filteredSession.transcriptSnippet ===
          item.filteredSession.transcriptSnippet &&
        prev.filteredSession.primarySource ===
          item.filteredSession.primarySource
      ) {
        nextSessionItems.set(cacheKey, prev);
        return prev;
      }
      nextSessionItems.set(cacheKey, item);
      return item;
    });
    previousSessionItems = nextSessionItems;
    previousHeaderItems = nextHeaderItems;
    return [...stabilized, ...ordinaryItems()];
  });

  const selectedIndex = trackedMemo("selectedIndex", () => {
    const items = flatItems();

    // Check for selected header first
    const headerKey = selectedHeaderKey();
    if (headerKey) {
      const idx = items.findIndex(
        (item) =>
          item.type !== "session" && nonSessionRowKey(item) === headerKey,
      );
      if (idx !== -1) return idx;
    }

    // Check for selected session
    if (state.selectedSessionId) {
      const idx = items.findIndex(
        (item) =>
          item.type === "session" &&
          item.filteredSession.session.id === state.selectedSessionId,
      );
      if (idx !== -1) return idx;
    }

    // Fall back to the first item, except past a header Enter does nothing
    // on: the needs-attention one (the point of opening the picker is to
    // reach whoever is waiting), and the ordinary section's when it is all
    // there is, as when a search matches nothing else. Neither is ever drawn
    // without a row under it.
    const [first] = items;
    if (
      first?.type === "header" &&
      (first.groupKey === NEEDS_YOU_GROUP_KEY ||
        first.groupKey === ORDINARY_GROUP_KEY)
    )
      return 1;
    return items.length > 0 ? 0 : -1;
  });

  const selectedFlatItem = createMemo((): FlatItem | null => {
    const items = flatItems();
    const idx = selectedIndex();
    return idx >= 0 && idx < items.length ? items[idx] : null;
  });

  // Derived: the session every row action targets. Only ever the row the
  // cursor is drawn on: a stored `selectedSessionId` the filters hide (the
  // caller's idle row under hide-idle, a search miss, a collapsed group)
  // falls back to the highlighted row, so `x` or `y` never reaches a session
  // the user cannot see. A header (selected or fallback) yields null.
  const selectedSession = createMemo(() => {
    const item = selectedFlatItem();
    return item?.type === "session" ? item.filteredSession.session : null;
  });

  // Preview focus, pinned. Tab binds it to the cursor row's pane and
  // process; from then on the preview and the keys follow the pin, never the
  // cursor, so no filter, sort, regroup or hide can move them. Only Tab/Esc
  // end it and only Ctrl+N/P move it. Suspended (a reconnect left the row
  // out) and Lost (removed, or another pane or process now holds the row)
  // swallow keys. Conversation identity inside a pane is a non-goal: an
  // agent that switches conversations in place keeps the keys, as a tmux
  // attach would. See docs/architecture.md#previews.
  const [previewFocus, setPreviewFocus] = createSignal<PreviewFocus>({
    kind: "unfocused",
  });
  function setFocus(next: PreviewFocus) {
    batch(() => {
      setPreviewFocus(next);
      setState("previewFocused", next.kind !== "unfocused");
    });
  }
  function pinnedTarget(): PinnedFocus | null {
    const f = previewFocus();
    return f.kind === "bound" || f.kind === "suspended" || f.kind === "lost"
      ? f
      : null;
  }
  /** The one place a session event moves a pin: `present` with the row as
   *  it now is, `omitted` from a reconnect's init, `removed` for good. */
  function reconcileFocus(
    sessionId: string,
    event: "present" | "omitted" | "removed",
    session?: EnrichedSession,
  ) {
    const f = pinnedTarget();
    if (!f || f.kind === "lost" || f.sessionId !== sessionId) return;
    if (event === "removed") return setFocus({ ...f, kind: "lost" });
    if (event === "omitted") {
      if (f.kind === "bound") setFocus({ ...f, kind: "suspended" });
      return;
    }
    const pane = session?.tmuxPane ?? null;
    const pid = session?.pid ?? null;
    if (pane !== f.pane || (f.pid !== null && pid !== null && pid !== f.pid))
      return setFocus({ ...f, kind: "lost" });
    // An agent can move into a worktree mid-session, and a Lost pin has to
    // go by the name its footer last showed.
    const label = session ? sessionName(session) : f.label;
    if (f.kind === "suspended") {
      if (f.pid !== null && pid === f.pid)
        setFocus({ ...f, kind: "bound", label });
      return;
    }
    const known = f.pid ?? pid;
    if (known !== f.pid || label !== f.label)
      setFocus({ ...f, pid: known, label });
  }
  function bindFocus(session: EnrichedSession | null): boolean {
    if (!session?.tmuxPane) return false;
    setFocus({
      kind: "bound",
      sessionId: session.id,
      pane: session.tmuxPane,
      pid: session.pid ?? null,
      label: sessionName(session),
    });
    return true;
  }
  /** The pinned session, by id from the full list (drawn or not); while a
   *  reconnect has left it out, the last copy seen. None once Lost: the id
   *  may already belong to a replacement, and a Lost preview draws the pin's
   *  own label rather than any row. */
  const focusedSession = createMemo<EnrichedSession | null>((prev) => {
    const f = pinnedTarget();
    if (!f || f.kind === "lost") return null;
    const live = state.sessions.find((s) => s.id === f.sessionId);
    if (live) return live;
    return prev?.id === f.sessionId ? prev : null;
  }, null);

  const selectedGroupHeader = createMemo(
    (): Extract<FlatItem, { type: "header" }> | null => {
      const item = selectedFlatItem();
      return item?.type === "header" ? item : null;
    },
  );

  // Derived: sessions belonging to the selected group
  const selectedGroupSessions = createMemo(() => {
    const header = selectedGroupHeader();
    return header?.members.map((fs) => fs.session) ?? [];
  });

  /**
   * The marked rows `x` and `r` act on, in list order: marks on rows the
   * search or hide-idle filter out are kept but not acted on, the same rows
   * the "N marked" cue counts.
   */
  const markedTargets = createMemo((): EnrichedSession[] =>
    filteredSessions()
      .filter((s) => state.markedSessions.has(s.session.id))
      .map((s) => s.session),
  );

  /**
   * Rewrite the marks for the open `V` range: the marks it opened on plus
   * the visible session rows from the anchor to the cursor, headers
   * skipped. Only the cursor-move actions call this, never `selectItemAt`
   * itself, which also runs when a kill or a handoff moves the cursor:
   * marks are what `x` and `r` act on, so only a move the user made may
   * add to them. If the anchor row is no longer drawn there is no range to
   * rewrite, and the gesture ends with the marks it already made.
   */
  function applyMarkRange() {
    const range = state.markRange;
    if (!range) return;
    const items = flatItems();
    const anchor = items.findIndex(
      (item) =>
        item.type === "session" &&
        item.filteredSession.session.id === range.anchorId,
    );
    if (anchor < 0) {
      setState("markRange", null);
      return;
    }
    const cursor = selectedIndex();
    const alive = new Set(state.sessions.map((s) => s.id));
    const next = new Set([...range.baseMarks].filter((id) => alive.has(id)));
    for (let i = Math.min(anchor, cursor); i <= Math.max(anchor, cursor); i++) {
      const item = items[i];
      if (item?.type === "session") next.add(item.filteredSession.session.id);
    }
    setState("markedSessions", next);
  }

  /** Select an item in the flat list by index.
   *  Batched to prevent transient states where selectedIndex() falls back to 0.
   *  `broadcast` is false for a move every board makes by itself. */
  function selectItemAt(index: number, broadcast = true) {
    const items = flatItems();
    if (index < 0 || index >= items.length) return;
    const item = items[index];
    batch(() => {
      if (item.type === "session") {
        const sessionId = item.filteredSession.session.id;
        const changed = state.selectedSessionId !== sessionId;
        setState("selectedSessionId", sessionId);
        setSelectedHeaderKey(null);
        if (changed && broadcast) broadcastSidebarState();
      } else {
        const key = nonSessionRowKey(item);
        const changed =
          state.selectedSessionId !== null || selectedHeaderKey() !== key;
        setState("selectedSessionId", null);
        setSelectedHeaderKey(key);
        if (changed && broadcast) broadcastSidebarState();
      }
    });
  }

  /**
   * Where a move that would land on `index` actually lands while a handoff is
   * being aimed, or null when the direction holds nothing to land on.
   *
   * The source row is hopped over because it is the one session the pick can
   * never settle on (the self-handoff guard refuses it at send time), so
   * landing there is a dead stop the user has to press through. The hop
   * continues in the direction of travel and STOPS at the list edge rather
   * than wrapping, which is what an ordinary move already does with its clamp:
   * a source pinned to the last row means `j` from the row above it holds
   * position instead of jumping the eye back to the top.
   */
  function handoffPickLanding(
    items: FlatItem[],
    index: number,
    delta: number,
  ): number | null {
    const pick = state.handoffPick;
    if (!pick) return index;
    const step = delta < 0 ? -1 : 1;
    for (let i = index; i >= 0 && i < items.length; i += step) {
      const item = items[i]!;
      if (
        item.type === "session" &&
        item.filteredSession.session.id === pick.fromSessionId
      ) {
        continue;
      }
      return i;
    }
    return null;
  }

  /** A waiting row sits in the band, outside its home group, only while the band is on. */
  function inBand(session: EnrichedSession): boolean {
    return attentionBand && session.status === "waiting";
  }

  /** Every group a session maps to under `aliases` (the live ones by
   *  default), waiting-only groups included. */
  function activeGroupKeys(aliases = groupAliases()): Set<string> {
    return new Set(
      state.groupBy === "none"
        ? []
        : state.sessions.map((session) =>
            groupKeyOf(session, state.groupBy, aliases),
          ),
    );
  }

  /** Include waiting-only home groups even while their headers are absent. */
  function orderedGroupKeys(): string[] {
    return sortGroups(
      groupSessions(filteredSessions(), state.groupBy, groupAliases()),
      pinnedGroups(),
      state.searchQuery.trim().length > 0,
    ).map((group) => group.key);
  }

  /** Every session on the board grouped under `aliases`, filters aside. */
  function boardGroups(aliases: GroupAliases) {
    return groupSessions(
      state.sessions.map((session) => ({ session, highlights: null })),
      state.groupBy,
      aliases,
    );
  }

  /**
   * The header the cursor is on and the raw keys behind it, so a change of
   * names can put the cursor back on whichever group they fold into now.
   * Read through `selectedFlatItem`, not `selectedHeaderKey`: with nothing
   * chosen yet the cursor sits on the first row by fallback, and a rename
   * that re-sorts that header must still take the cursor with it. Also
   * whether the selected row is on the list, so one the new names hide can
   * be told from one that was never drawn.
   */
  function selectionSnapshot(): SelectionSnapshot {
    const item = selectedFlatItem();
    const id = state.selectedSessionId;
    return {
      header:
        item?.type === "header" && item.rawKeys
          ? { key: item.groupKey, rawKeys: item.rawKeys }
          : null,
      rowDrawn:
        !!id &&
        flatItems().some(
          (i) => i.type === "session" && i.filteredSession.session.id === id,
        ),
    };
  }

  /**
   * After the group names changed, keep the cursor on what it was on: the
   * selected header moves to the group its raw keys now fold into (the first
   * in display order, for a reset that split it), and a selected row the
   * new names hide is deselected, giving way to its group's header when a
   * merge tucked it into a collapsed one.
   */
  function followGroupSelection({
    header: before,
    rowDrawn,
  }: SelectionSnapshot) {
    const items = flatItems();
    const headers = items.filter(
      (item): item is Extract<FlatItem, { type: "header" }> =>
        item.type === "header",
    );
    if (before) {
      const holds = (header: (typeof headers)[number]) =>
        header.rawKeys?.some((raw) => before.rawKeys.includes(raw)) ?? false;
      // Still there under the same name: leave the selection as it was (an
      // implicit first-row cursor stays implicit).
      if (!headers.some((h) => h.groupKey === before.key && holds(h)))
        setSelectedHeaderKey(headers.find(holds)?.groupKey ?? null);
    }
    const id = state.selectedSessionId;
    if (!id) return;
    if (
      items.some(
        (item) =>
          item.type === "session" && item.filteredSession.session.id === id,
      )
    )
      return;
    // Its group's header takes the cursor only when that header is drawn (a
    // merge into a collapsed group); a search the new names no longer match
    // leaves none.
    const session = state.sessions.find((s) => s.id === id);
    const key = session && sessionGroupKey(session);
    const drawn = !!key && headers.some((h) => h.groupKey === key);
    // A row the names just hid stops being the action target whether or not
    // anything takes its place: the preview and a search Enter would
    // otherwise keep acting on a session nobody can see (a pinned preview
    // focus is unaffected; it never reads the cursor). One that was never
    // drawn is left alone: the sidebar selects its pane's session by id
    // before the session itself has arrived.
    if (!drawn && !rowDrawn) return;
    batch(() => {
      setState("selectedSessionId", null);
      setSelectedHeaderKey(drawn ? key : null);
    });
  }

  /**
   * Apply a rename or a reset: the names and the layout they carry, at once.
   * Written immediately and in ONE write, whole: `setUIState` merges only one
   * level deep (so a partial `groupAliases` would erase the other modes), and
   * a second instance must never read the new names with the old pins.
   */
  function commitGroupNames(
    aliases: GroupAliases,
    layouts: GroupLayouts,
    pinned: string[],
    collapsed: Set<string>,
  ) {
    const follow = selectionSnapshot();
    batch(() => {
      setGroupAliases(aliases);
      setGroupLayouts(layouts);
      setPinnedGroups(pinned);
      setCollapsedGroups(collapsed);
    });
    followGroupSelection(follow);
    const active = activeGroupKeys(aliases);
    flushUIState({
      groupAliases: aliases,
      groupLayouts: layouts,
      pinnedGroups: pinned,
      collapsedGroups: [...collapsed].filter((key) => active.has(key)),
    }).catch(() => {
      actions.showToast("Could not save group names", 3_000);
    });
  }

  /** What group `key`'s header says, or the key where no header draws it. */
  function headerLabel(key: string): string {
    const header = flatItems().find(
      (item) => item.type === "header" && item.groupKey === key,
    );
    return header?.type === "header" ? header.label : key;
  }

  /** A waiting-only group is still active even while its header is absent. */
  function persistCollapsedGroups(collapsed: Set<string>) {
    const activeKeys = activeGroupKeys();
    const pruned = [...collapsed].filter((k) => activeKeys.has(k));
    persistUIState({ collapsedGroups: pruned });
  }

  /**
   * Keep the action target aligned with a selected row whose wait ended.
   * A row the filters now remove is deselected either way. Only a row
   * returning from the band expands its group: with the band off it never
   * left, so a collapsed group stays collapsed.
   */
  function reconcileWaitingSelection(wasWaiting: boolean) {
    if (!wasWaiting || !state.selectedSessionId) return;
    const selected = state.sessions.find(
      (s) => s.id === state.selectedSessionId,
    );
    if (!selected || selected.status === "waiting") return;
    if (!filteredSessions().some((fs) => fs.session.id === selected.id)) {
      setState("selectedSessionId", null);
      setSelectedHeaderKey(null);
      return;
    }
    if (!attentionBand) return;
    const key = sessionGroupKey(selected);
    if (state.groupBy === "none" || !collapsedGroups().has(key)) return;
    const expanded = new Set(collapsedGroups());
    expanded.delete(key);
    setCollapsedGroups(expanded);
    persistCollapsedGroups(expanded);
  }

  /**
   * Turn the cursor's band fallback into a real selection before the list
   * changes under it. `selectedIndex` opens on the first waiting session
   * without committing it, so once that session stops waiting the band
   * empties and the fallback drops to whatever header is now first, away
   * from the row the user was looking at. Pinned, the cursor follows the
   * session out of the band, as it would had the user moved there. Only the
   * band case pins: every other fallback is the top row, which tracks the
   * list's order on purpose. Local only, so it is not broadcast.
   */
  function pinBandFallback() {
    if (state.selectedSessionId || selectedHeaderKey()) return;
    const item = selectedFlatItem();
    if (item?.type !== "session") return;
    const session = item.filteredSession.session;
    if (inBand(session)) setState("selectedSessionId", session.id);
  }

  /**
   * Flip a synthetic subprocess invoke row to its terminal outcome and arm
   * the ~6s linger removal. Shared by `finishInvocation` (live finish) and
   * `reconcileInvocations` (a `finished` missed while disconnected). No-op
   * if the row is already gone. `attentionState` keeps the row past the
   * hideIdle filter for the duration of its linger window.
   */
  function flipInvokeRowToTerminal(
    invocationId: string,
    status: FinishedInvocationStatus,
  ) {
    const idx = state.sessions.findIndex((s) => s.id === invocationId);
    if (idx === -1) return;
    setState("sessions", idx, {
      status: "idle",
      attentionType: null,
      pendingTool: null,
      attentionState: "unread",
      originInvocationStatus: status,
    });
    const existing = invokeRemovalTimers.get(invocationId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      invokeRemovalTimers.delete(invocationId);
      removeInvokeRow(invocationId);
    }, options.invokeFinishedLingerMs ?? INVOKE_FINISHED_LINGER_MS);
    invokeRemovalTimers.set(invocationId, timer);
  }

  function forgetSessionMark(id: string) {
    if (!state.markedSessions.has(id)) return;
    setState("markedSessions", (prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  /**
   * Close Worktrees or PRs & issues. The filter ends with the last of them,
   * cleared AFTER the view so the panel is unmounted by then: a mounted one
   * follows the filter, and would re-read every repo on its way out.
   */
  function closeView(view: "worktrees" | "sourcePicker") {
    setState(view, null);
    if (!state.worktrees && !state.sourcePicker) setState("scope", null);
  }

  /**
   * Immediately drop a synthetic invoke row (no outcome to show), clearing
   * any armed linger timer and the selection if it pointed at the row.
   * Used by the linger timer's own body and by the reconnect reconcile when
   * the daemon no longer knows the invocation (purged or daemon restart).
   */
  function removeInvokeRow(invocationId: string) {
    const existing = invokeRemovalTimers.get(invocationId);
    if (existing) {
      clearTimeout(existing);
      invokeRemovalTimers.delete(invocationId);
    }
    forgetSessionMark(invocationId);
    setState("sessions", (s) =>
      s.filter((session) => session.id !== invocationId),
    );
    reconcileFocus(invocationId, "removed");
    if (state.selectedSessionId === invocationId) {
      setState("selectedSessionId", null);
    }
  }

  /**
   * Settle a typed worktree name as focus leaves its field.
   *
   * The daemon slugifies whatever name it is given, so `Fix Sidebar Flicker`
   * becomes `fix-sidebar-flicker` whether or not the dialog says so. Applying
   * the same rule on the way out makes the row show the name that will
   * actually be created, rather than the keystrokes that led to it.
   *
   * An entry with nothing usable in it (punctuation, a non-Latin script)
   * slugifies to nothing, and is LEFT AS TYPED. Erasing it back to the
   * derived placeholder is the one reading that cannot be right: the field is
   * not empty, the user did not clear it, and a row that quietly swaps their
   * name for one derived from the prompt reads as acceptance. Submitting is
   * where it gets refused, out loud (see `submitNewSession` in App.tsx).
   */
  function settleWorktreeName(nextField: NewSessionField) {
    const draft = state.newSession;
    if (!draft || draft.field !== "worktreeName") return;
    if (nextField === "worktreeName" || draft.worktreeName === null) return;
    const slug = slugify(draft.worktreeName);
    if (slug === "") return;
    setState("newSession", "worktreeName", slug);
  }

  /**
   * Commit an option field's value from its string form — the one write path
   * every dropdown consumer funnels into. Fixed fields are looked up in
   * their own tables rather than cast, so only a real option gets through;
   * the agent takes any name, since its list is the caller's (`GET /agents`)
   * and the reconcile effect owns snapping a stale one.
   */
  function applyNewSessionOption(field: NewSessionField, value: string): void {
    const draft = state.newSession;
    if (!draft) return;
    switch (field) {
      case "agent":
        setState("newSession", "agent", value);
        return;
      case "placement": {
        const option = PLACEMENT_OPTIONS.find((o) => o.value === value);
        if (option) setState("newSession", "placement", option.value);
        return;
      }
      case "destination": {
        const option = DESTINATION_OPTIONS.find((o) => o.value === value);
        if (!option) return;
        // Locked in move-changes mode, and enforced here rather than only in
        // the dialog: the destination is what makes the request a move at
        // all, so any path that could flip it back to `here` would post a
        // spawn that silently dropped the changes it was opened to relocate.
        // A fork chooses freely, unless its source has no repository to hang
        // a worktree off — there the lock is the other way round. A spawn into
        // a worktree that already exists has no destination row at all, and a
        // write that reached one anyway would put the Name row back with it.
        // A PR spawn is the same shape for a different reason: the daemon
        // derives its worktree from the PR, and `POST /spawn` refuses `pr`
        // alongside a name. An issue spawn is the same again, from the repo's
        // default branch, and `POST /spawn` refuses `issue` the same way.
        // Unreachable today, and enumerated because this comment names every
        // other mode and the omission is what a later mode-aware change would
        // trip over.
        if (draft.moveChanges) return;
        if (draft.existingWorktree !== null) return;
        if (draft.pr !== null) return;
        if (draft.issue !== null) return;
        if (draft.fork && !draft.fork.canWorktree) return;
        batch(() => {
          setState("newSession", "destination", option.value);
          // The name field goes with the worktree. Focus cannot be left on a
          // row that no longer exists, or the next Tab would start from a
          // field the list has never heard of. The typed name itself is
          // KEPT: coming back to the worktree destination should find it as
          // it was left.
          if (
            option.value !== "worktree" &&
            state.newSession?.field === "worktreeName"
          ) {
            setState("newSession", "field", "destination");
          }
        });
        return;
      }
      case "untracked": {
        const option = UNTRACKED_OPTIONS.find((o) => o.value === value);
        if (option) setState("newSession", "untracked", option.value);
        return;
      }
    }
  }

  /**
   * While the rename prompt is up: the label of the existing group the typed
   * name would merge into, or null when it would not merge. Resolved the way
   * Enter resolves it (`resolveGroupName`, before the width cap), so the
   * prompt can say a long full path merges rather than that it gets cut.
   */
  const renameMergeTarget = createMemo((): string | null => {
    const open = state.palette;
    if (!open?.rename || open.rename.groupBy !== state.groupBy) return null;
    const groups = boardGroups(groupAliases());
    const target = resolveGroupName(open.query, groups, state.groupBy);
    if (!target || target === open.rename.groupKey) return null;
    return groups.some((group) => group.key === target)
      ? headerLabel(target)
      : null;
  });

  /** Select the last of `keys` (rows above one that just left the list) that
   *  is still drawn. False when none is. */
  function selectLastSurvivor(
    keys: readonly string[],
    broadcast = true,
  ): boolean {
    const indexByKey = new Map(
      flatItems().map((item, i) => [flatItemIdentity(item), i]),
    );
    const survivor = keys.findLast((key) => indexByKey.has(key));
    if (survivor === undefined) return false;
    selectItemAt(indexByKey.get(survivor)!, broadcast);
    return true;
  }

  const actions = {
    /**
     * Replace the ordinary tmux sessions. The cursor stays on its session,
     * and when that one is gone (closed, or an agent started in it) moves to
     * the row above, as it does when an agent session is killed. The section
     * header goes with the last of them.
     */
    setOrdinarySessions(sessions: OrdinaryTmuxSession[]) {
      const selected = selectedFlatItem();
      const inSection = selected?.groupKey === ORDINARY_GROUP_KEY;
      const above = inSection
        ? flatItems().slice(0, selectedIndex()).map(flatItemIdentity)
        : [];
      batch(() => {
        setState("ordinarySessions", sessions);
        if (
          !inSection ||
          (selected.type === "ordinary"
            ? sessions.some((s) => s.id === selected.tmuxSession.id)
            : sessions.length > 0)
        )
          return;
        setSelectedHeaderKey(null);
        // Every board gets this list and moves its own cursor. Telling the
        // others would pull one off an agent it just started in that session.
        selectLastSurvivor(above, false);
      });
    },

    setSessions(sessions: EnrichedSession[]) {
      // Preserve client-synthesized subprocess invoke rows. They live only
      // in the TUI (no daemon session), and every `init` (initial connect
      // AND every reconnect) carries only pane-matched daemon sessions, so
      // a plain replace would wipe a still-running worker's row on any
      // SSE blip and its later `invocation_finished` would land on nothing.
      // Re-append the ones the incoming snapshot doesn't already cover.
      const incomingIds = new Set(sessions.map((s) => s.id));
      const synthetic = state.sessions.filter(
        (s) => s.originInvocationStatus !== undefined && !incomingIds.has(s.id),
      );
      const merged =
        synthetic.length > 0 ? [...sessions, ...synthetic] : sessions;
      pinBandFallback();
      // The stored selection, drawn or not: reconcileWaitingSelection acts on
      // the id, not on the row the cursor happens to fall back to.
      const wasWaiting =
        state.sessions.find((s) => s.id === state.selectedSessionId)?.status ===
        "waiting";
      batch(() => {
        setState("sessions", merged);
        const survivingIds = new Set(merged.map((session) => session.id));
        for (const id of state.markedSessions) {
          if (!survivingIds.has(id)) forgetSessionMark(id);
        }
        if (
          state.selectedSessionId &&
          !merged.some((s) => s.id === state.selectedSessionId)
        ) {
          setState("selectedSessionId", null);
        }
        const pin = pinnedTarget();
        if (pin) {
          const back = merged.find((s) => s.id === pin.sessionId);
          reconcileFocus(pin.sessionId, back ? "present" : "omitted", back);
        }
        reconcileWaitingSelection(wasWaiting);
      });
    },

    /**
     * Add a row for `session_created`, or replace the row when one with this
     * id is already there. The daemon creates a session once, but a second
     * `created` for the same id used to append a copy that `updateSession`
     * (first match only) never reached, so it sat frozen until a restart.
     */
    addSession(session: EnrichedSession) {
      if (state.sessions.some((s) => s.id === session.id)) {
        this.updateSession(session);
        return;
      }
      pinBandFallback();
      batch(() => {
        setState("sessions", (s) => [...s, session]);
        reconcileFocus(session.id, "present", session);
      });
    },

    /**
     * Replace a row with the daemon's latest payload.
     *
     * `reconcile`, not a plain set, because a plain set MERGES: a key the new
     * payload omits keeps its old value forever. The daemon omits optional
     * facts rather than nulling them (`pendingHandoff` is only on the wire
     * while a handoff is actually queued), so merging leaves a row wearing a
     * badge for something that has already been delivered. Reconciling also
     * diffs field by field, so an unchanged key does not invalidate whatever
     * reads it.
     */
    updateSession(session: EnrichedSession) {
      const idx = state.sessions.findIndex((s) => s.id === session.id);
      if (idx !== -1) {
        pinBandFallback();
        const wasWaiting =
          state.selectedSessionId === session.id &&
          state.sessions[idx]?.status === "waiting";
        batch(() => {
          setState("sessions", idx, reconcile(session));
          reconcileFocus(session.id, "present", session);
          reconcileWaitingSelection(wasWaiting);
        });
      }
    },

    removeSession(sessionId: string) {
      const wasSelected = state.selectedSessionId === sessionId;
      // Capture before the list mutates. After the kill, land on the last
      // predecessor that still exists in the rebuilt flat list — not
      // killedIndex-1, which indexes the new list with the old index and
      // jumps forward onto the next group's header when an emptied group's
      // header is omitted. Killing the top row stays on the new 0. Empty
      // list is fine. Do not wrap. If no predecessor survives (the killed
      // row was the sole session of the first group, so its header went
      // with it), pin the first living session row rather than letting the
      // index-0 fallback park the cursor on the next group's header, where
      // the next x is kill-group on a project the user never moved to.
      const killedIndex = wasSelected ? selectedIndex() : -1;
      const previousKeys =
        killedIndex > 0
          ? flatItems().slice(0, killedIndex).map(flatItemIdentity)
          : [];
      batch(() => {
        forgetSessionMark(sessionId);
        setState("sessions", (s) =>
          s.filter((session) => session.id !== sessionId),
        );
        reconcileFocus(sessionId, "removed");
        if (!wasSelected) return;
        // Drop the dead id first. selectedIndex() falls back to 0 when the
        // id is missing, which is the jump-to-top this exists to stop.
        setState("selectedSessionId", null);
        setSelectedHeaderKey(null);
        if (killedIndex <= 0) return;
        const remaining = flatItems();
        if (remaining.length === 0) return;
        if (selectLastSurvivor(previousKeys)) return;
        const firstSession = remaining.findIndex(
          (item) => item.type === "session",
        );
        if (firstSession !== -1) selectItemAt(firstSession);
      });
    },

    /** An invoke worker began executing (invocation_started SSE event). */
    startInvocation(event: InvocationStartedEvent) {
      // SSE actions run in the async read loop, outside Solid's auto-batching,
      // so batch the in-flight write and the row mutation into one flush of
      // the list memos.
      batch(() => {
        // Track every invoke (Claude included) for the in-flight count, even
        // ones with no synthetic row, so a Claude invoke parked at a
        // permission prompt still counts.
        setInvocationInFlight((prev) => {
          if (prev.has(event.invocationId)) return prev;
          const next = new Set(prev);
          next.add(event.invocationId);
          return next;
        });
        // Claude invokes render as their real detached session via
        // session_created (skip-and-wait de-dup); only paneless subprocess
        // invokes need a fabricated row.
        if (event.agent === "claude") return;
        // Newest-wins on a reused id: cancel any pending removal of a
        // lingering finished row before re-adding it as running.
        const pending = invokeRemovalTimers.get(event.invocationId);
        if (pending) {
          clearTimeout(pending);
          invokeRemovalTimers.delete(event.invocationId);
        }
        const row = fabricateInvokeSession(event);
        const idx = state.sessions.findIndex(
          (s) => s.id === event.invocationId,
        );
        if (idx !== -1) {
          setState("sessions", idx, row);
        } else {
          setState("sessions", (s) => [...s, row]);
        }
      });
    },

    /** An invoke worker reached a terminal state (invocation_finished). */
    finishInvocation(event: InvocationFinishedEvent) {
      // Batched (async SSE loop): the in-flight drop and the row flip land in
      // one memo flush.
      batch(() => {
        setInvocationInFlight((prev) => {
          if (!prev.has(event.invocationId)) return prev;
          const next = new Set(prev);
          next.delete(event.invocationId);
          return next;
        });
        // Claude invokes (skip-and-wait) and ids whose `started` we missed
        // (e.g. a TUI opened mid-run) have no synthetic row; the flip no-ops.
        flipInvokeRowToTerminal(event.invocationId, event.status);
      });
    },

    /**
     * Reconcile the board's invoke state against the daemon's authoritative
     * snapshot (`GET /invocations`), fetched on every (re)connect. SSE is
     * fire-and-forget with no replay, so an `invocation_finished` emitted
     * while the TUI was disconnected (a reconnect blip, or a daemon restart
     * that took the worker down mid-run) is never delivered. Without this it
     * would strand the synthetic `running` row forever (no removal timer was
     * ever armed) and leave the id in the in-flight Set, inflating the
     * header count, including Claude invokes, which have no on-screen row to
     * explain the phantom count.
     *
     * Prunes the in-flight Set to the daemon's currently-running ids, then
     * for each existing synthetic row: leaves it if still running, flips it
     * to its outcome (+linger) if the daemon recorded a terminal status we
     * missed, or drops it if the daemon no longer knows it. Intentionally
     * does NOT fabricate rows for running invokes the client never saw start
     * (mid-run-open hydration stays deferred, per the plan).
     */
    reconcileInvocations(records: InvocationSnapshotEntry[]) {
      const statusById = new Map(
        records.map((r) => [r.invocationId, r.status]),
      );
      // Batched (async SSE loop): the in-flight prune plus every per-row flip
      // or removal collapse into a single memo flush instead of one per row.
      batch(() => {
        // Prune phantom in-flight ids: keep only what the daemon still runs.
        setInvocationInFlight((prev) => {
          let changed = false;
          const next = new Set<string>();
          for (const id of prev) {
            if (statusById.get(id) === "running") next.add(id);
            else changed = true;
          }
          return changed ? next : prev;
        });
        // Iterate a captured snapshot of synthetic rows (the loop mutates
        // state.sessions through the helpers).
        const synthetic = state.sessions.filter(
          (s) => s.originInvocationStatus !== undefined,
        );
        for (const row of synthetic) {
          const status = statusById.get(row.id);
          if (status === "running") continue; // genuinely still live
          if (status === undefined) {
            removeInvokeRow(row.id); // daemon purged/restarted: nothing to show
            continue;
          }
          // Daemon recorded a terminal status. If our row is still "running"
          // we missed the finished event: show the outcome briefly. If it is
          // already lingering, leave its existing timer to fire.
          if (row.originInvocationStatus === "running") {
            flipInvokeRowToTerminal(row.id, status);
          }
        }
      });
    },

    moveSelection(delta: number) {
      const items = flatItems();
      if (items.length === 0) return;

      const curIdx = selectedIndex();
      const newIndex = Math.max(0, Math.min(items.length - 1, curIdx + delta));
      // Every movement key routes through here, which is why the handoff
      // source is hopped over HERE rather than in the pick mode's own key
      // branch: the rule holds for a move made from anywhere.
      const landing = handoffPickLanding(items, newIndex, delta);
      if (landing === null) return;
      batch(() => {
        selectItemAt(landing);
        applyMarkRange();
      });
    },

    /** Move the cursor to `index` (`gg`, `G`); an open `V` range follows. */
    setSelectedIndex(index: number) {
      batch(() => {
        selectItemAt(index);
        applyMarkRange();
      });
    },

    selectFlatItem(item: FlatItem, fallbackIndex?: number) {
      const items = flatItems();
      const targetIdentity = flatItemIdentity(item);
      const resolvedIndex = items.findIndex(
        (candidate) => flatItemIdentity(candidate) === targetIdentity,
      );
      if (resolvedIndex !== -1) {
        selectItemAt(resolvedIndex);
      } else if (fallbackIndex !== undefined) {
        selectItemAt(fallbackIndex);
      }
    },

    setSearchQuery(query: string) {
      setState("searchQuery", query);
      setState("selectedSessionId", null);
      setSelectedHeaderKey(null);
    },

    enterSearchMode() {
      setState("searchMode", true);
    },

    exitSearchMode() {
      setState("searchMode", false);
      setState("searchQuery", "");
      setState("selectedSessionId", null);
      setSelectedHeaderKey(null);
    },

    setConnectionState(connectionState: ConnectionState) {
      setState("connectionState", connectionState);
    },

    setDaemonHealth(health: DaemonHealth) {
      setState("daemonHealth", health);
    },

    setTmuxSocketError(socketError: TmuxSocketError | null) {
      setState("tmuxSocketError", socketError);
    },

    setError(error: string | null) {
      setState("error", error);
    },

    showGroupKillDialog(groupKey: string) {
      // The attention band spans repositories, and the flat list's `sessions`
      // header spans every other row; their members are preview data, never a
      // bulk-kill target. Individual rows remain killable.
      if (isSyntheticGroupKey(groupKey)) return;
      const header = flatItems().find(
        (item) => item.type === "header" && item.groupKey === groupKey,
      );
      if (header?.type !== "header" || header.members.length === 0) return;
      this.showConfirmDialog(
        null,
        "kill-group",
        header.members.map((fs) => fs.session.id),
        header.label,
      );
    },

    showConfirmDialog(
      sessionId: string | null,
      action: ConfirmAction = "kill",
      sessionIds: string[] = [],
      label: string | null = null,
    ) {
      setState("confirmMode", true);
      setState("confirmSessionId", sessionId);
      setState("confirmAction", action);
      setState("confirmSessionIds", sessionIds);
      setState("confirmLabel", label);
    },

    hideConfirmDialog() {
      setState("confirmMode", false);
      setState("confirmSessionId", null);
      setState("confirmAction", null);
      setState("confirmSessionIds", []);
      setState("confirmLabel", null);
    },

    /** `highlight` is the item the keyboard starts on; null for a
     *  mouse-opened menu, which is highlighted by the pointer instead. */
    showContextMenu(
      sessionId: string,
      x: number,
      y: number,
      highlight: string | null = null,
    ) {
      setState("contextMenu", { sessionId, x, y, highlight });
      setState("groupContextMenu", null);
    },

    hideContextMenu() {
      setState("contextMenu", null);
    },

    showGroupContextMenu(
      groupKey: string,
      x: number,
      y: number,
      highlight: string | null = null,
    ) {
      setState("groupContextMenu", { groupKey, x, y, highlight });
      setState("contextMenu", null);
    },

    hideGroupContextMenu() {
      setState("groupContextMenu", null);
    },

    /**
     * Start picking a handoff target for `fromSessionId`, moving the selection
     * onto the nearest row that could actually receive one. Returns false, and
     * enters nothing, when the board holds no other session: a mode whose only
     * candidate is the source is a dead end the caller should report instead.
     *
     * The selection moves because the menu that opened this sits ON the source
     * row, so the mode would otherwise start with Enter aimed at the one
     * session that cannot be the target. It searches FORWARD with a wrap, so
     * the first candidate is the next row down (the direction the eye is
     * already travelling) rather than wherever a global scan happens to land.
     */
    beginHandoffPick(fromSessionId: string): boolean {
      const items = flatItems();
      const start = selectedIndex();
      for (let step = 1; step <= items.length; step++) {
        const index = (start + step) % items.length;
        const item = items[index]!;
        if (
          item.type !== "session" ||
          item.filteredSession.session.id === fromSessionId
        ) {
          continue;
        }
        batch(() => {
          setState("handoffPick", { fromSessionId });
          selectItemAt(index);
        });
        return true;
      }
      return false;
    },

    endHandoffPick() {
      setState("handoffPick", null);
    },

    /** Open the Copy dialog on a row, asking for the last response. */
    openCopyDialog(sessionId: string) {
      setState("copyDialog", { sessionId, turns: 1, pendingDigit: false });
    },

    /**
     * Set how many turns the open Copy dialog would take, clamped to the range
     * the endpoint accepts. Clamped HERE rather than at each caller because
     * three of them can push past an edge: j/k at both ends, and a typed
     * second digit.
     */
    setCopyDialogTurns(turns: number, pendingDigit = false) {
      if (!state.copyDialog) return;
      const clamped = Math.min(MAX_TURNS, Math.max(1, Math.round(turns)));
      setState("copyDialog", {
        ...state.copyDialog,
        turns: clamped,
        pendingDigit,
      });
    },

    closeCopyDialog() {
      setState("copyDialog", null);
    },

    /**
     * Turn a settled pick into the Hand off dialog, ending the pick mode in
     * the same batch: the two are one gesture, and a board that was still in
     * pick mode under an open dialog would need two Escapes to leave.
     *
     * It opens on the answer most people want (the last response, no note), so
     * Enter alone is still the whole interaction.
     */
    openHandoffDialog(fromSessionId: string, toSessionId: string) {
      batch(() => {
        setState("handoffPick", null);
        setState("handoffDialog", {
          fromSessionId,
          toSessionId,
          turns: 1,
          pendingDigit: false,
          note: "",
          field: "turns",
        });
      });
    },

    /** Set how many turns the open Hand off dialog would send, clamped to the
     *  range the endpoint accepts (the same clamp the Copy dialog's setter
     *  applies, and for the same three callers: j/k at both ends, and a typed
     *  second digit). */
    setHandoffDialogTurns(turns: number, pendingDigit = false) {
      if (!state.handoffDialog) return;
      const clamped = Math.min(MAX_TURNS, Math.max(1, Math.round(turns)));
      setState("handoffDialog", {
        ...state.handoffDialog,
        turns: clamped,
        pendingDigit,
      });
    },

    setHandoffDialogNote(note: string) {
      if (!state.handoffDialog) return;
      setState("handoffDialog", { ...state.handoffDialog, note });
    },

    /** Move the keyboard between the dialog's two rows. A toggle rather than
     *  an index walk: with two fields, forward and backward are the same
     *  move, which is why Tab and shift-Tab need no separate handling. */
    toggleHandoffDialogField() {
      if (!state.handoffDialog) return;
      setState("handoffDialog", {
        ...state.handoffDialog,
        field: state.handoffDialog.field === "turns" ? "note" : "turns",
        // A half-typed count does not survive leaving the row it was being
        // typed into: `1`, Tab, `2` must not become 12.
        pendingDigit: false,
      });
    },

    setHandoffDialogField(field: HandoffDialogField) {
      if (!state.handoffDialog) return;
      setState("handoffDialog", {
        ...state.handoffDialog,
        field,
        pendingDigit: false,
      });
    },

    closeHandoffDialog() {
      setState("handoffDialog", null);
    },

    /** Light a specific item of whichever menu is open, or nothing. */
    setMenuHighlight(id: string | null) {
      if (!state.contextMenu && !state.groupContextMenu) return;
      setState(
        state.contextMenu ? "contextMenu" : "groupContextMenu",
        "highlight",
        id,
      );
    },

    /**
     * Move the open menu's highlight by `delta` through `ids`, the open
     * menu's items in the order they are drawn.
     *
     * Clamped rather than wrapping, like the new-session dropdown: in a
     * seven-item menu, `k` teleporting to Kill at the bottom reads as a
     * misfire — and here the bottom item is the destructive one. From no
     * highlight at all the first press lands on the end the movement came
     * from, so `j` starts at the top and `k` at the bottom rather than both
     * starting in the same place. A highlight whose item is GONE (the list
     * mutated under the menu) is the same case: there is no position to move
     * from, so the movement starts over rather than resolving against the
     * index that item used to have.
     *
     * `ids` is the caller's, because the item lists are built in `App.tsx`
     * out of per-row gating (a background row's menu, the async "Move
     * changes") that the store has no view of.
     */
    moveMenuHighlight(delta: number, ids: readonly string[]) {
      if (ids.length === 0) return;
      const menu = state.contextMenu ?? state.groupContextMenu;
      if (!menu) return;
      const current =
        menu.highlight === null ? -1 : ids.indexOf(menu.highlight);
      const next =
        current === -1
          ? delta > 0
            ? 0
            : ids.length - 1
          : Math.min(Math.max(current + delta, 0), ids.length - 1);
      setState(
        state.contextMenu ? "contextMenu" : "groupContextMenu",
        "highlight",
        ids[next]!,
      );
    },

    /**
     * Open the new-session dialog over a derived context. `cwd` and the
     * default `agent` are resolved by the caller, which is the only place
     * that knows what the selection means (a session row, a group header,
     * or nothing at all).
     */
    openNewSessionDialog(init: {
      cwd: string;
      agent: string;
      /** Open in move-changes mode: destination locked to a new worktree,
       *  with the untracked-files choice. */
      moveChanges?: boolean;
      /** Open in fork mode: continue this session, here or in a worktree of
       *  its own, with the agent and prompt gone. */
      fork?: NewSessionFork;
      /** Open in existing-worktree mode: an ordinary spawn whose directory is
       *  this worktree, with every row about CREATING one gone. The path is
       *  the working directory too, so `cwd` need not repeat it. */
      existingWorktree?: string;
      /** Open in PR mode: cut a worktree from this pull request's head. The
       *  destination, the name and the untracked choice are all the daemon's
       *  to decide, so none of their rows appear. */
      pr?: NewSessionPR;
      /** Open in issue mode: cut a worktree from the repo's default branch,
       *  named after this issue and seeded with it. Same rows gone as PR
       *  mode, and for the same reason: the daemon decides all of them. */
      issue?: NewSessionIssue;
      /** Origin marker for a dialog the SOURCE PICKER opened: cancel returns
       *  there, with its filter and cursor. See
       *  {@link NewSessionDraft.returnToSources}. */
      returnToSources?: SourcesReturn;
      /** Origin marker for a dialog the Worktrees panel opened: cancel
       *  returns there. See {@link NewSessionDraft.returnToWorktrees}. */
      returnToWorktrees?: {
        scope: string | null;
        cursor: string;
      };
    }) {
      // The three modes are mutually exclusive, and normalized here rather
      // than defended against everywhere below: an existing worktree is where
      // the session STARTS, and both other modes exist to create one, so a
      // draft claiming two of them is not a state any consumer should have to
      // answer for.
      const existingWorktree = init.existingWorktree ?? null;
      // A PR is normalized alongside the other three for the same reason: it
      // decides the destination AND the name, so a draft claiming it plus a
      // move or a fork is not a state any consumer should have to answer for.
      const pr = existingWorktree === null ? (init.pr ?? null) : null;
      // An issue is normalized after the PR and yields to it: both derive the
      // same fields from different sources, so a draft claiming two would be
      // asking the daemon to name one worktree twice. No caller sends both;
      // the order is what makes that unrepresentable rather than merely
      // unlikely.
      const issue =
        existingWorktree === null && pr === null ? (init.issue ?? null) : null;
      const derivesWorktree = pr !== null || issue !== null;
      const moveChanges =
        existingWorktree === null &&
        !derivesWorktree &&
        init.moveChanges === true;
      const fork =
        existingWorktree === null && !derivesWorktree
          ? (init.fork ?? null)
          : null;
      // A move exists to put the changes somewhere new; everything else
      // defaults to the directory it was opened over, a fork included — the
      // key that opens it used to fork in place with no dialog at all, and
      // Enter on an untouched dialog still does exactly that. An existing
      // worktree IS that directory, which is why it needs no choice of its own.
      // A PR's worktree is as forced as a move's; the row is gone either way,
      // and the value has to say the true thing for anything that reads it.
      const destination: NewSessionDestination =
        moveChanges || derivesWorktree ? "worktree" : "here";
      batch(() => {
        setState("contextMenu", null);
        setState("groupContextMenu", null);
        setState("newSession", {
          // The worktree the panel aimed at is the working directory, taken
          // from the mode rather than from a `cwd` the caller has to keep in
          // step with it: the Directory row and the request would otherwise
          // be free to name two different checkouts.
          cwd: existingWorktree ?? init.cwd,
          agent: init.agent,
          // A fork belongs beside the conversation it continues, which is what
          // the one-shot `F` always did; anything else starts in a window of
          // its own.
          placement: fork ? "split-h" : "window",
          destination,
          prompt: "",
          moveChanges,
          // Agents create new files constantly, so leaving them behind would
          // strand exactly the work being relocated. Same default as the CLI.
          untracked: "move",
          // Derived until typed in: the dialog opens with no prompt, so there
          // is nothing to name a worktree after yet. A fork derives from the
          // source's branch instead, which the daemon reads for itself.
          worktreeName: null,
          fork,
          existingWorktree,
          pr,
          issue,
          returnToSources: init.returnToSources ?? null,
          returnToWorktrees: init.returnToWorktrees ?? null,
          field: newSessionFields({
            moveChanges,
            destination,
            fork,
            existingWorktree,
            pr,
            issue,
          })[0]!,
          dropdown: null,
        });
      });
    },

    closeNewSessionDialog() {
      setState("newSession", null);
    },

    /** Move focus by `delta` fields, wrapping at both ends. */
    moveNewSessionField(delta: number) {
      const draft = state.newSession;
      if (!draft) return;
      const fields = newSessionFields(draft);
      const count = fields.length;
      const current = fields.indexOf(draft.field);
      // Focus on a field this draft does not have: there is no position to
      // move from, so the movement resolves to the top of the list rather
      // than to whatever `-1 + delta` happens to land on.
      const next =
        current === -1 ? 0 : (((current + delta) % count) + count) % count;
      batch(() => {
        settleWorktreeName(fields[next]!);
        setState("newSession", "field", fields[next]!);
      });
    },

    /**
     * Focus a field by name, for the dialog's click handlers.
     *
     * A field the draft does not have sends focus to the first one it does.
     * The number keys are scoped to the FOCUSED field, so focus parked on an
     * unrendered row means `1`-`9` quietly changing something nobody can see;
     * landing somewhere real is both visible and harmless.
     */
    setNewSessionField(field: NewSessionField) {
      const draft = state.newSession;
      if (!draft) return;
      const fields = newSessionFields(draft);
      const next = fields.includes(field) ? field : fields[0]!;
      batch(() => {
        settleWorktreeName(next);
        setState("newSession", "field", next);
        // A click that moves focus elsewhere is also a dismissal: the keys
        // the overlay was claiming belong to the newly focused field now.
        if (state.newSession?.dropdown?.field !== next) {
          setState("newSession", "dropdown", null);
        }
      });
    },

    setNewSessionAgent(agent: string) {
      applyNewSessionOption("agent", agent);
    },

    /** The dropdown consumers' write path; see `applyNewSessionOption`. */
    setNewSessionOption: applyNewSessionOption,

    /**
     * Open `field`'s dropdown with `index` highlighted, replacing whichever
     * one was open — the record is single, so two can never be up at once.
     * The caller owns the option list, so the caller says where the
     * highlight starts. Refused for a field this draft does not have, the
     * same rule that keeps focus off one.
     */
    openNewSessionDropdown(field: NewSessionField, index: number) {
      const draft = state.newSession;
      if (!draft || !newSessionFields(draft).includes(field)) return;
      setState("newSession", "dropdown", { field, index: Math.max(0, index) });
    },

    closeNewSessionDropdown() {
      if (!state.newSession) return;
      setState("newSession", "dropdown", null);
    },

    setNewSessionDropdownIndex(index: number) {
      const draft = state.newSession;
      if (!draft || draft.dropdown === null) return;
      setState("newSession", "dropdown", "index", Math.max(0, index));
    },

    setNewSessionPlacement(placement: NewSessionPlacement) {
      applyNewSessionOption("placement", placement);
    },

    setNewSessionDestination(destination: NewSessionDestination) {
      applyNewSessionOption("destination", destination);
    },

    setNewSessionPrompt(prompt: string) {
      if (!state.newSession) return;
      setState("newSession", "prompt", prompt);
    },

    setNewSessionUntracked(untracked: UntrackedMode) {
      applyNewSessionOption("untracked", untracked);
    },

    /**
     * Take a keystroke in the name field. An empty field is the derived
     * state, not an empty name: clearing what you typed is how you hand the
     * name back to the prompt, and there is no other way to spell "no name"
     * in a text input.
     */
    setNewSessionWorktreeName(name: string) {
      if (!state.newSession) return;
      setState("newSession", "worktreeName", name === "" ? null : name);
    },

    /**
     * Remember the agent a spawn actually used, so the next dialog opened
     * without an agent in context defaults to it.
     *
     * Flushed rather than queued, and the write is returned so the caller
     * can await it: the one-shot picker calls `process.exit(0)` the instant
     * its spawn lands, which is exactly the case this value exists for and
     * exactly the case a 300ms timer never survives. A spawn is a
     * deliberate, rare event, so it does not need the keypress-churn
     * coalescing the debounce is there for — and flushing (rather than
     * bypassing) takes any pending `f`/`p`/`b` toggle to disk with it.
     */
    setLastSpawnAgent(agent: string): Promise<void> {
      // Re-spawning the same agent is not a state change, but it still owes
      // the flush: same-agent is the DEFAULT branch (the value is seeded from
      // disk and the dialog opens on it), and this is the only path that
      // drains the debounce queue before the exit that follows a spawn. An
      // empty flush is a no-op write, so this costs nothing when there is
      // nothing pending.
      if (state.lastSpawnAgent === agent) return flushUIState({});
      setState("lastSpawnAgent", agent);
      return flushUIState({ lastSpawnAgent: agent });
    },

    togglePreview() {
      if (options.sidebar) return;
      const next = !state.showPreview;
      setState("showPreview", next);
      if (!next) setFocus({ kind: "unfocused" });
      persistUIState({ showPreview: next });
    },

    cyclePrompt() {
      // Picker: inline (single line) -> own row (two lines) -> off -> inline.
      // Sidebar: the 30-col rail can't inline (inline renders the same as
      // row2 there), so cycle only the two visible states (own row <-> off)
      // and treat a stored `inline` as `row2`, so every press then changes
      // what is shown and the toast never names a no-op transition.
      const order: PromptDisplay[] = options.sidebar
        ? ["row2", "off"]
        : ["inline", "row2", "off"];
      const current: PromptDisplay =
        options.sidebar && state.promptDisplay === "inline"
          ? "row2"
          : state.promptDisplay;
      const next = order[(order.indexOf(current) + 1) % order.length]!;
      setState("promptDisplay", next);
      persistUIState({ promptDisplay: next });
      this.showToast(PROMPT_DISPLAY_LABEL[next]);
    },

    toggleHideIdle() {
      const next = !state.hideIdle;
      setState("hideIdle", next);
      setState("selectedSessionId", null);
      setSelectedHeaderKey(null);
      persistUIState({ hideIdle: next });
      this.showToast(next ? "Hide Idle ON" : "Hide Idle OFF");
    },

    /** Write anything the debounce still holds, for a caller about to exit. */
    flushPendingUIState(): Promise<void> {
      return flushUIState({});
    },

    toggleOrdinarySessions() {
      const next = !state.showOrdinarySessions;
      batch(() => {
        // Only a cursor inside the section has nowhere to stay. Peers are
        // told, or a sidebar opened later would start from the old row.
        if (
          selectedHeaderKey() !== null &&
          selectedFlatItem()?.groupKey === ORDINARY_GROUP_KEY
        ) {
          setSelectedHeaderKey(null);
          broadcastSidebarState();
        }
        setState("showOrdinarySessions", next);
      });
      persistUIState({ showOrdinarySessions: next });
      this.showToast(
        !next
          ? "other tmux hidden"
          : state.ordinarySessions.length === 0
            ? "No other tmux sessions right now"
            : "other tmux shown",
      );
    },

    cycleGroupBy() {
      const currentIdx = VALID_GROUP_BY.indexOf(state.groupBy);
      const nextIdx = (currentIdx + 1) % VALID_GROUP_BY.length;
      this.setGroupBy(VALID_GROUP_BY[nextIdx]!);
    },

    /** Group by `next` directly (the palette's "Group by …" rows), with
     *  exactly what a `b` press to it does: selection, collapse and pins are
     *  keyed by the old grouping's names and are cleared with it. Choosing
     *  the grouping already on screen is a no-op rather than a reset. */
    setGroupBy(next: GroupBy) {
      if (next === state.groupBy) return;
      batch(() => {
        setState("groupBy", next);
        setState("selectedSessionId", null);
        setSelectedHeaderKey(null);
        setCollapsedGroups(new Set<string>());
        setPinnedGroups([]);
      });
      persistUIState({ groupBy: next, collapsedGroups: [], pinnedGroups: [] });
    },

    /** Tab in Sessions: pin to the cursor row's pane, or scroll focus on a
     *  header or a row with no pane. */
    enterPreviewFocus() {
      if (selectedGroupHeader() || !bindFocus(selectedSession()))
        setFocus({ kind: "scroll" });
    },

    /** Tab in a Worktrees or PRs & issues preview: nothing to type into. */
    enterScrollFocus() {
      setFocus({ kind: "scroll" });
    },

    /** Ctrl+N/P while focused: pin the next row with a pane. A Bound pin
     *  that is drawn steps from its own row. Otherwise (a hidden Bound pin,
     *  a Suspended or Lost one, or a Scroll focus) the scan starts AT the
     *  cursor row, so the row the user is looking at can be bound, even
     *  when it still carries the Lost pin's id. Headers and paneless rows
     *  are skipped; with none left, nothing changes. */
    retargetPreviewFocus(delta: number) {
      if (!state.previewFocused) return;
      const items = flatItems();
      const pin = pinnedTarget();
      const from =
        pin?.kind === "bound"
          ? items.findIndex(
              (i) =>
                i.type === "session" &&
                i.filteredSession.session.id === pin.sessionId,
            )
          : -1;
      for (
        let i = from === -1 ? selectedIndex() : from + delta;
        i >= 0 && i < items.length;
        i += delta
      ) {
        const item = items[i]!;
        if (item.type !== "session" || !item.filteredSession.session.tmuxPane)
          continue;
        batch(() => {
          selectItemAt(i);
          bindFocus(item.filteredSession.session);
        });
        return;
      }
    },

    exitPreviewFocus() {
      setFocus({ kind: "unfocused" });
    },

    toggleHelp() {
      setState("showHelp", (show) => !show);
    },

    openPalette() {
      if (options.sidebar) return;
      setState("palette", { query: "", highlight: null });
    },

    closePalette() {
      setState("palette", null);
    },

    setPaletteQuery(query: string) {
      if (!state.palette) return;
      // A new query re-ranks the list, so the highlight goes back to its top.
      batch(() => {
        setState("palette", "query", query);
        setState("palette", "highlight", null);
      });
    },

    setPaletteHighlight(id: string | null) {
      if (!state.palette) return;
      setState("palette", "highlight", id);
    },

    hideHelp() {
      setState("showHelp", false);
    },

    /** Change the repo filter from inside a view that has one (`s`). */
    setScope(repo: string | null) {
      if (!state.worktrees && !state.sourcePicker) return;
      setState("scope", repo);
    },
    markSessions(ids: string[], clear = false) {
      setState("markedSessions", (prev) => {
        const next = new Set(prev);
        const remove = clear || ids.every((id) => next.has(id));
        for (const id of ids) {
          if (remove) next.delete(id);
          else next.add(id);
        }
        return next;
      });
    },

    /** Open the `V` range gesture on the cursor row (issue #246), which
     *  marks it. A no-op with no session row under the cursor: a group
     *  header has no id to anchor on, and Space already marks its group. */
    startMarkRange() {
      const item = selectedFlatItem();
      if (!item || item.type !== "session") return;
      const anchorId = item.filteredSession.session.id;
      batch(() => {
        setState("markRange", {
          anchorId,
          baseMarks: new Set(state.markedSessions),
        });
        applyMarkRange();
      });
    },

    /** End the `V` range gesture, keeping what it marked. */
    endMarkRange() {
      if (state.markRange) setState("markRange", null);
    },
    markAllSessions(clear = false) {
      const visible = flatItems().flatMap((item) =>
        item.type === "session" ? [item.filteredSession.session.id] : [],
      );
      setState("markedSessions", new Set(clear ? [] : visible));
    },
    showWorktrees(
      repo: string | null,
      opts: {
        initialCursor?: string;
        isReturn?: boolean;
      } = {},
    ) {
      setState("sourcePicker", null);
      setState("scope", repo);
      setState("worktrees", {
        initialCursor: opts.initialCursor ?? null,
        isReturn: opts.isReturn === true,
      });
    },

    hideWorktrees() {
      closeView("worktrees");
    },

    showSourcePicker(
      repo: string | null,
      opts: {
        initialCursor?: string | null;
        initialFilter?: string;
        origin?: SourcePickerOrigin | null;
      } = {},
    ) {
      setState("worktrees", null);
      setState("scope", repo);
      setState("sourcePicker", {
        initialCursor: opts.initialCursor ?? null,
        initialFilter: opts.initialFilter ?? "",
        origin: opts.origin ?? null,
      });
    },

    hideSourcePicker() {
      closeView("sourcePicker");
    },

    resizePreview(delta: number) {
      const next = Math.max(20, Math.min(70, state.previewWidth + delta));
      if (next !== state.previewWidth) {
        setState("previewWidth", next);
        persistUIState({ previewWidth: next });
      }
    },

    setActivePaneId(paneId: string | null) {
      setState("activePaneId", paneId);
    },

    setActiveSessionId(sessionId: string | null) {
      setState("activeSessionId", sessionId);
    },

    setSelectedSessionId(sessionId: string | null) {
      localSidebarTouched = true;
      setState("selectedSessionId", sessionId);
    },

    /** Record local scroll offset without triggering a broadcast */
    setLocalScrollTop(scrollTop: number) {
      if (Number.isFinite(scrollTop)) {
        localScrollTop = scrollTop;
      }
    },

    /** Record user-initiated scroll offset and debounce-sync to peer sidebars */
    syncSidebarScroll(scrollTop: number) {
      if (!Number.isFinite(scrollTop)) return;
      localSidebarTouched = true;
      localScrollTop = scrollTop;
      if (canSyncScrollTop()) broadcastSidebarState();
    },

    /** Apply a full sidebar selection received from another instance */
    applySidebarSelection(
      sessionId: string | null,
      headerKey: string | null,
      scrollTop?: number,
    ) {
      if (sidebarBroadcastTimer) {
        clearTimeout(sidebarBroadcastTimer);
        sidebarBroadcastTimer = null;
      }
      batch(() => {
        setState("selectedSessionId", sessionId);
        setSelectedHeaderKey(headerKey);
        if (
          canSyncScrollTop() &&
          typeof scrollTop === "number" &&
          Number.isFinite(scrollTop)
        ) {
          localScrollTop = scrollTop;
          setScrollSync((prev) => ({
            top: scrollTop,
            generation: (prev?.generation ?? 0) + 1,
          }));
        }
      });
    },

    /**
     * Raise a message that stays until a key is pressed.
     *
     * For anything the user has to DO something about after the fact — a
     * stash entry to apply or drop, work that now lives somewhere else. A
     * toast is the right shape for feedback about an action just taken; it is
     * the wrong one for an instruction, because it is gone before a hand
     * reaches the keyboard.
     */
    showNotice(title: string, lines: string[]) {
      setState("notice", { title, lines });
    },

    dismissNotice() {
      setState("notice", null);
    },

    /**
     * Show `message` for `durationMs`. With `fit`, the toast draws
     * `fit(columns)` for the columns its card has instead, and `message` is
     * its full-width form.
     */
    showToast(
      message: string,
      durationMs = 1500,
      fit?: (width: number) => string,
    ) {
      setState("toastMessage", message);
      setToastFit(() => fit ?? null);
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        setState("toastMessage", null);
        setToastFit(null);
        toastTimer = null;
      }, durationMs);
    },

    /** A toast fitted by `fit`, shown at its full toast width. */
    showFittedToast(fit: (width: number) => string, durationMs = 1500) {
      actions.showToast(fit(TOAST_TEXT_WIDTH), durationMs, fit);
    },

    /**
     * Take another instance's writes from `state.json`. Every key this
     * instance still has queued in the 300ms debounce is skipped: the file
     * is older than that keypress, and applying it would undo a `b`, `f`,
     * `p`, pin or collapse until the queued write lands. An unchanged value
     * is skipped too, so the daemon's own writes to the file do not rebuild
     * the list.
     *
     * Writes flushed at once (group names with their layout, the last
     * spawned agent) are never queued, so that guard never applies to them.
     * What keeps them is the watcher: this instance's own write is a change
     * to the file, which re-arms its 200ms debounce, so the reload that
     * follows reads the file with the write in it.
     */
    reloadUIState(freshState: UIState) {
      const queued = (key: keyof UIState) => Object.hasOwn(pendingUpdates, key);
      const follow = selectionSnapshot();
      batch(() => {
        const collapsed = freshState.collapsedGroups;
        if (
          collapsed !== undefined &&
          !queued("collapsedGroups") &&
          !sameKeys(collapsed, [...collapsedGroups()])
        ) {
          setCollapsedGroups(new Set(collapsed));
        }
        if (freshState.groupAliases !== undefined && !queued("groupAliases")) {
          const aliases = normalizeGroupAliases(freshState.groupAliases);
          if (JSON.stringify(aliases) !== JSON.stringify(groupAliases()))
            setGroupAliases(aliases);
        }
        if (freshState.groupLayouts !== undefined && !queued("groupLayouts")) {
          const layouts = normalizeGroupLayouts(freshState.groupLayouts);
          if (JSON.stringify(layouts) !== JSON.stringify(groupLayouts()))
            setGroupLayouts(layouts);
        }
        if (freshState.groupBy !== undefined && !queued("groupBy")) {
          setState("groupBy", freshState.groupBy);
        }
        if (freshState.hideIdle !== undefined && !queued("hideIdle")) {
          setState("hideIdle", freshState.hideIdle);
        }
        if (
          freshState.showOrdinarySessions !== undefined &&
          !queued("showOrdinarySessions")
        ) {
          if (
            !freshState.showOrdinarySessions &&
            selectedFlatItem()?.groupKey === ORDINARY_GROUP_KEY
          )
            setSelectedHeaderKey(null);
          setState("showOrdinarySessions", freshState.showOrdinarySessions);
        }
        // Only an explicit `promptDisplay` (written by the `p` key) syncs across
        // instances here. The legacy `showPrompt` migration and the config
        // default are resolved once at launch (picker.ts / sidebar.ts); re-running
        // the migration on reload without the config default would let a stale
        // `showPrompt: false` clobber a newer config `promptDisplay`.
        if (
          freshState.promptDisplay !== undefined &&
          !queued("promptDisplay")
        ) {
          setState("promptDisplay", freshState.promptDisplay);
        }
        const pinned = freshState.pinnedGroups;
        if (
          pinned !== undefined &&
          !queued("pinnedGroups") &&
          (pinned.length !== pinnedGroups().length ||
            pinned.some((key, i) => key !== pinnedGroups()[i]))
        ) {
          setPinnedGroups(pinned);
        }
        if (
          freshState.lastSpawnAgent !== undefined &&
          !queued("lastSpawnAgent")
        ) {
          setState("lastSpawnAgent", freshState.lastSpawnAgent);
        }
      });
      followGroupSelection(follow);
    },

    /**
     * Rename group `key` (a final name, as headers carry it) to `name`. Every
     * raw key folding into it is re-aliased (one hop, never alias-to-alias);
     * a raw key equal to the new name loses its alias instead. A name another
     * group already has merges into it, and that group's pin and collapse
     * win; a fresh name inherits this group's. An empty name, a synthetic
     * header and `none` grouping change nothing.
     */
    renameGroup(key: string, rawName: string) {
      const mode = state.groupBy;
      if (mode === "none" || !key || isSyntheticGroupKey(key)) return;
      const aliases = groupAliases();
      const groups = boardGroups(aliases);
      // A name an existing header shows (its key, or its label where those
      // differ, as cwd's home-shortened paths do) means that group.
      const name = resolveGroupName(rawName, groups, mode);
      if (!name || name === key) return;
      // The rows move (a merge folds two groups, and a new name re-sorts
      // this one), so a recorded scroll offset no longer lands where it
      // did, the same reason the collapse actions drop it.
      localScrollTop = undefined;
      const map = aliases[mode] ?? {};
      const members = new Set(
        Object.keys(map).filter((raw) => map[raw] === key),
      );
      for (const raw of groups.find((g) => g.key === key)?.rawKeys ?? [])
        members.add(raw);
      if (members.size === 0) members.add(key);
      const entries = Object.entries(map).filter(([raw]) => !members.has(raw));
      for (const raw of members) if (raw !== name) entries.push([raw, name]);
      const merging = activeGroupKeys(aliases).has(name);
      const collapsed = new Set(collapsedGroups());
      const wasCollapsed = collapsed.delete(key);
      if (!merging) {
        if (wasCollapsed) collapsed.add(name);
        else collapsed.delete(name);
      }
      // A merge takes this group's layout away (the target's wins), so the
      // record keeps what a reset gives back. The pins are recorded again,
      // before this one goes: each by its own raw keys in the order they
      // have now, with every key merged away earlier kept after the pin it
      // followed. Each raw key this group holds records its collapse; a key
      // that already has one keeps it, since it was merged in from
      // elsewhere and its own layout is older than this group's.
      const recorded = groupLayouts()[mode];
      const merged = recorded?.merged ?? {};
      let record = recorded;
      if (merging) {
        const added = [...members]
          .filter((raw) => raw !== name && !Object.hasOwn(merged, raw))
          .sort((a, b) => a.localeCompare(b));
        const holds = (pin: string) => ownKeys(pin, map, merged);
        // This group is spelled by every key it hands over, so each one it
        // held (its own key beside the keys renamed to it, say) comes back
        // pinned if it was.
        const spell = (pin: string) =>
          pin === key ? [...new Set([...holds(pin), ...added])] : holds(pin);
        record = {
          pins: layIn(
            pinnedGroups(),
            holds,
            recorded?.pins ?? [],
            Object.keys(merged),
            spell,
          ),
          // Built with `Object.fromEntries`, never by assignment: a raw key
          // spelled `__proto__` would otherwise set the map's prototype
          // instead of recording a layout, and the record would vanish.
          merged: Object.fromEntries([
            ...Object.entries(merged),
            ...added.map((raw) => [raw, { collapsed: wasCollapsed }] as const),
          ]),
        };
      }
      const nextAliases = withModeAliases(aliases, mode, entries);
      commitGroupNames(
        nextAliases,
        withModeLayouts(groupLayouts(), mode, record, nextAliases),
        merging
          ? pinnedGroups().filter((k) => k !== key)
          : spliceKey(pinnedGroups(), key, [name]),
        collapsed,
      );
      // Named the way its header now reads (a merged cwd group's label, not
      // its raw path). A merge says how to undo it, and stays up longer to
      // be read.
      const shown = headerLabel(name);
      if (merging)
        actions.showFittedToast((width) => mergedToast(shown, width), 4_000);
      else actions.showFittedToast((width) => renamedToast(shown, width));
    },

    /**
     * Undo every rename pointing at group `key` in the current grouping,
     * splitting a merged group back into its raw groups. Each one inherits
     * the group's pin (in its place) and collapse.
     */
    resetGroupName(key: string) {
      const mode = state.groupBy;
      if (mode === "none" || !key || isSyntheticGroupKey(key)) return;
      const aliases = groupAliases();
      const map = aliases[mode] ?? {};
      const members = Object.keys(map)
        .filter((raw) => map[raw] === key)
        .sort((a, b) => a.localeCompare(b));
      if (members.length === 0) {
        actions.showToast("No custom name to reset");
        return;
      }
      // Splitting a merged group back out moves rows, as a rename does.
      localScrollTop = undefined;
      const next = withModeAliases(
        aliases,
        mode,
        Object.entries(map).filter(([, name]) => name !== key),
      );
      const active = activeGroupKeys(next);
      const record = groupLayouts()[mode];
      const merged = record?.merged ?? {};
      // A key with a record was merged in and gets its own layout back. One
      // without carried this group's layout here (a plain rename, or a merge
      // saved before records existed) and takes it with it, beside the
      // group itself if that is still a group.
      const restored = members.filter(
        (k) => active.has(k) && Object.hasOwn(merged, k),
      );
      const carriers = [key, ...members].filter(
        (k) => active.has(k) && !Object.hasOwn(merged, k),
      );
      const collapsed = new Set(collapsedGroups());
      if (collapsed.delete(key)) for (const k of carriers) collapsed.add(k);
      // A collapse the key has now is newer than its record and stands.
      for (const k of restored) if (merged[k]!.collapsed) collapsed.add(k);
      const layouts = withModeLayouts(groupLayouts(), mode, record, next);
      // Every pin that came back goes in at once, after the pin it followed
      // in the record, so the order holds whichever groups were merged away
      // or reset first; the pins there now keep their order.
      const stillMerged = layouts[mode]?.merged ?? {};
      const pinned = layIn(
        spliceKey(pinnedGroups(), key, carriers),
        (pin) => ownKeys(pin, next[mode], stillMerged),
        record?.pins ?? [],
        restored,
        (pin) => [pin],
      );
      commitGroupNames(next, layouts, pinned, collapsed);
      // The groups that came back, by what their headers now say.
      const split = [key, ...members].filter((k) => active.has(k));
      const back = (split.length ? split : members).map(headerLabel);
      actions.showFittedToast((width) => resetToast(back, width), 3_000);
    },

    /**
     * Open the rename prompt for group `key`, prefilled with its label. It
     * is the palette in its rename mode, and unlike the command list it
     * opens in the sidebar too. A synthetic header or `none` grouping has
     * nothing to rename and says so.
     */
    openRenamePrompt(key: string) {
      if (state.groupBy === "none") {
        actions.showToast("Grouping is off (b to group)");
        return;
      }
      if (!key || isSyntheticGroupKey(key)) {
        actions.showToast("Only a group can be renamed");
        return;
      }
      const header = flatItems().find(
        (item) => item.type === "header" && item.groupKey === key,
      );
      const label = header?.type === "header" ? header.label : key;
      setState("palette", {
        query: label,
        highlight: null,
        rename: {
          groupKey: key,
          label,
          groupBy: state.groupBy,
          members: aliasMembers(key, groupAliases()[state.groupBy]),
        },
      });
    },

    /** Enter in the rename prompt: close it and rename, unless the name is
     *  empty or untouched (both cancel). */
    commitRenamePrompt() {
      const open = state.palette;
      if (!open?.rename) return;
      const { groupKey: key, label, groupBy } = open.rename;
      const query = open.query;
      setState("palette", null);
      // Untouched is no rename. Compared on the raw text: a label wider than
      // a name may be (a deep cwd key) would come back from the name rules
      // truncated, look edited, and alias the key to a cut copy of itself.
      if (query === label) return;
      // Another instance changed the grouping while the prompt was up (the
      // state watcher applied it). The key belongs to the old mode's
      // namespace, so writing it now would name an unrelated group.
      if (groupBy !== state.groupBy) {
        actions.showToast("Grouping changed; rename cancelled", 3_000);
        return;
      }
      // Another instance renamed, reset or merged this group while the
      // prompt was up: the key no longer names what the user was looking
      // at, and renaming it would write a phantom alias or rename some
      // other set of groups while still reporting success. Sessions coming
      // and going do not count; only the alias table does.
      const now = aliasMembers(key, groupAliases()[groupBy]);
      if (
        now.length !== open.rename.members.length ||
        now.some((raw, i) => raw !== open.rename!.members[i])
      ) {
        actions.showToast("Group changed; rename cancelled", 3_000);
        return;
      }
      // Uncapped: renameGroup matches it against existing keys and labels
      // (a full path past the cap still merges) before the name rules.
      actions.renameGroup(key, query);
    },

    toggleGroupCollapse(key: string) {
      if (isSyntheticGroupKey(key)) return;
      localScrollTop = undefined;
      setCollapsedGroups((prev) => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
          // If collapsing and selected session belongs to this group, select the header
          if (state.selectedSessionId) {
            const session = state.sessions.find(
              (s) => s.id === state.selectedSessionId,
            );
            if (
              session &&
              !inBand(session) &&
              sessionGroupKey(session) === key
            ) {
              setState("selectedSessionId", null);
              setSelectedHeaderKey(key);
            }
          }
        }
        persistCollapsedGroups(next);
        return next;
      });
    },

    collapseAll() {
      localScrollTop = undefined;
      const items = flatItems();
      // Read the cursor's row before collapsing: afterwards a hidden row
      // falls back to the first drawn one, often a band row, which would
      // keep the stale id and leave the cursor off any header.
      const selected = selectedSession();
      const keys = activeGroupKeys();
      setCollapsedGroups(keys);
      persistCollapsedGroups(keys);
      // Band rows remain visible outside the collapsed groups.
      if (state.selectedSessionId && !(selected && inBand(selected))) {
        setState("selectedSessionId", null);
        const firstHeader = items.find(
          (i) => i.type === "header" && !isSyntheticGroupKey(i.groupKey),
        );
        if (firstHeader?.type === "header") {
          setSelectedHeaderKey(firstHeader.groupKey);
        }
      }
    },

    expandAll() {
      localScrollTop = undefined;
      setCollapsedGroups(new Set<string>());
      persistUIState({ collapsedGroups: [] });
    },

    collapseParent() {
      if (!state.selectedSessionId) return;
      const session = state.sessions.find(
        (s) => s.id === state.selectedSessionId,
      );
      if (!session) return;
      if (inBand(session)) return;
      const key = sessionGroupKey(session);
      if (state.groupBy === "none" || !key) return;
      localScrollTop = undefined;
      setState("selectedSessionId", null);
      setSelectedHeaderKey(key);
      setCollapsedGroups((prev) => {
        const next = new Set(prev);
        next.add(key);
        persistCollapsedGroups(next);
        return next;
      });
    },

    expandGroup(groupKey: string) {
      setCollapsedGroups((prev) => {
        if (!prev.has(groupKey)) return prev;
        localScrollTop = undefined;
        const next = new Set(prev);
        next.delete(groupKey);
        persistCollapsedGroups(next);
        return next;
      });
    },

    /**
     * Pin the cursor's band fallback now rather than on the next session
     * event (see `pinBandFallback`), for a caller about to snapshot the
     * selection: the later pin would otherwise read as the user moving.
     */
    commitBandFallback() {
      pinBandFallback();
    },

    /**
     * Put the cursor on session `id`, but only onto a row the list draws. A
     * session `f` or a search hides is left alone, and so is the
     * selection: a cursor on a row nobody can see splits the highlight (which
     * falls back to the first row) from the preview and the `x`/`r` targets
     * (which read the selected id directly). One hidden only by a collapsed
     * group has that group expanded first. Returns whether the cursor moved.
     */
    revealSession(id: string): boolean {
      const drawn = () =>
        flatItems().some(
          (item) =>
            item.type === "session" && item.filteredSession.session.id === id,
        );
      if (!drawn()) {
        const session = state.sessions.find((s) => s.id === id);
        if (!session || !filteredSessions().some((fs) => fs.session.id === id))
          return false;
        this.expandGroup(sessionGroupKey(session));
        if (!drawn()) return false;
      }
      batch(() => {
        setState("selectedSessionId", id);
        setSelectedHeaderKey(null);
      });
      return true;
    },

    applyGroupOrder(newOrder: string[], groupKey: string, sessionId?: string) {
      const next = computePinnedFromOrder(
        newOrder,
        filteredSessions(),
        state.groupBy,
        groupAliases(),
      );
      setPinnedGroups(next);
      persistUIState({ pinnedGroups: next });

      // Ensure selection follows the moved group
      if (sessionId) {
        setState("selectedSessionId", sessionId);
        setSelectedHeaderKey(null);
      } else {
        setState("selectedSessionId", null);
        setSelectedHeaderKey(groupKey);
      }
    },

    moveGroup(groupKey: string, direction: -1 | 1, sessionId?: string) {
      if (state.groupBy === "none") return;

      const groupOrder = orderedGroupKeys();
      const idx = groupOrder.indexOf(groupKey);
      const targetIdx = idx + direction;
      if (idx === -1 || targetIdx < 0 || targetIdx >= groupOrder.length) return;

      const swapped = [...groupOrder];
      [swapped[idx], swapped[targetIdx]] = [swapped[targetIdx], swapped[idx]];
      this.applyGroupOrder(swapped, groupKey, sessionId);
    },

    moveGroupUp(groupKey: string, sessionId?: string) {
      this.moveGroup(groupKey, -1, sessionId);
    },

    moveGroupDown(groupKey: string, sessionId?: string) {
      this.moveGroup(groupKey, 1, sessionId);
    },

    moveGroupToEdge(
      groupKey: string,
      edge: "top" | "bottom",
      sessionId?: string,
    ) {
      if (state.groupBy === "none") return;

      const groupOrder = orderedGroupKeys();
      const idx = groupOrder.indexOf(groupKey);
      if (idx === -1) return;

      const rest = groupOrder.filter((k) => k !== groupKey);
      if (edge === "top") {
        if (idx === 0) return;
        rest.unshift(groupKey);
      } else {
        if (idx === groupOrder.length - 1) return;
        rest.push(groupKey);
      }
      this.applyGroupOrder(rest, groupKey, sessionId);
    },
  };

  /** Count of invocations currently in flight (the board's status-line
   *  signal). Driven by the invocation_started/finished SSE lifecycle, so
   *  it counts Claude and subprocess invokes alike. Reading it in a
   *  tracking scope (the Header) subscribes to the underlying signal. */
  const invocationInFlightCount = () => invocationInFlight().size;

  return {
    state,
    sortedSessions,
    waitingCount,
    filteredSessions,
    flatItems,
    invocationInFlightCount,
    selectedIndex,
    selectedFlatItem,
    selectedSession,
    markedTargets,
    previewFocus,
    focusedSession,
    selectedHeaderKey,
    selectedGroupHeader,
    selectedGroupSessions,
    collapsedGroups,
    pinnedGroups,
    groupAliases,
    groupLayouts,
    toastFit,
    renameMergeTarget,
    /** Whether group `key` carries a name the user gave it (so Reset Name
     *  has something to undo). */
    groupHasAlias: (key: string) =>
      state.groupBy !== "none" &&
      Object.values(groupAliases()[state.groupBy] ?? {}).includes(key),
    actions,
    tick,
    bumpTick: () => setTick((t) => t + 1),
    isSidebarVersionNewer,
    hasLocalSidebarActivity: () => localSidebarTouched,
    scrollSync,
    flushSidebarStateNow,
  };
}

// --- Tick Context ---
// Provides the tick signal via context so child components can read it
// without receiving it as a prop (which would cause parent re-renders).

interface TickContextValue {
  tick: Accessor<number>;
}

export const TickContext = createContext<TickContextValue>();

export function useTick(): TickContextValue {
  const ctx = useContext(TickContext);
  if (!ctx)
    throw new Error("useTick must be used within a TickContext provider");
  return ctx;
}
