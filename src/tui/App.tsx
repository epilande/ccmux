import { ViewStrip } from "./components/ViewStrip";
import {
  nextView,
  actionForKey,
  filterPalette,
  keySequence,
  paletteCommands,
  type View,
  type ViewMemory,
} from "./actions";
import { branchPR, createRepoFacts } from "./utils/repo-facts";
import { watch } from "chokidar";
import {
  batch,
  on,
  onMount,
  onCleanup,
  Show,
  createSignal,
  createEffect,
  createMemo,
  untrack,
} from "solid-js";
import { useKeyboard, useRenderer } from "@opentui/solid";
import { parseKeypress } from "@opentui/core";
import type { KeyEvent, MouseEvent, ScrollBoxRenderable } from "@opentui/core";
import type { EnrichedSession } from "../types/session";
import type { OrdinaryTmuxSession, TmuxSocketError } from "../types";
import {
  createTUIStore,
  namesAWorktree,
  sourcesReopenOptions,
  sourcesReturnMarker,
  TickContext,
  type NewSessionDraft,
  type NewSessionField,
  type NewSessionFork,
  type NewSessionIssue,
  type NewSessionPR,
  type NewSessionPlacement,
  type SourcesReturn,
} from "./store";
import {
  bulkRestartable,
  killActionPath,
  restartActionPath,
} from "./utils/invoke-actions";
import {
  interruptSkipFromRefusal,
  interruptSkipReason,
  interruptToast,
  type InterruptSkip,
} from "./utils/interrupt-targets";
import {
  formatReviewPrompt,
  HUNK_INSTALL_HINT,
  isHunkAvailable,
  resolveMergeBase,
  runHunkReview,
  type HunkReviewNote,
} from "./utils/review";
import { copyToClipboard } from "./utils/clipboard";
import { connectionErrorText, SSEClient } from "./utils/sse";
import {
  switchToPane,
  switchToSession,
  sendKeys,
  flashPane,
  flashPaneDetached,
  notifyActivePane,
  openAgentsWindow,
  openAgentAttachWindow,
  resolveLaunchPane,
  type ClientSwitchMiss,
  type OpenAgentsResult,
} from "./utils/tmux";
import type { SwitchToPaneResult } from "./utils/client-switch";
import { tmuxArgv } from "../lib/tmux-exec";
import { createKeySendQueue } from "./utils/key-send-queue";
import { isSameServerCached, setDaemonSocketPath } from "./utils/server-guard";
import { useSharedTerminalDimensions } from "./utils/use-shared-dimensions";
import { getDaemonUrl, resolvedHomeDir, STATE_FILE } from "../lib/config";
import { getUIState } from "../lib/state";
import {
  PERF_ENABLED,
  trackInterval,
  untrackInterval,
  startPerfReporter,
  stopPerfReporter,
} from "./utils/perf";
import { Header } from "./components/Header";
import { Footer } from "./components/Footer";
import { type RowAnchor, SessionList } from "./components/SessionList";
import { SearchInput } from "./components/SearchInput";
import { Preview } from "./components/Preview";
import { LostPreview } from "./components/PreviewFrame";
import { Toast } from "./components/Toast";
import { GroupPreview } from "./components/GroupPreview";
import { ConfirmationDialog } from "./components/ConfirmationDialog";
import {
  NewSessionDialog,
  newSessionFloorRows,
} from "./components/NewSessionDialog";
import { newSessionOptions } from "./new-session-options";
import { NoticeDialog } from "./components/NoticeDialog";
import { UpgradeNotice } from "./components/UpgradeNotice";
import { CopyDialog } from "./components/CopyDialog";
import {
  HandoffDialog,
  type HandoffEndpoint,
} from "./components/HandoffDialog";
import { agentColorFor } from "./components/SessionItem";
import { sessionName } from "./utils/session-name";
import { getAgentDisplayName } from "../lib/agents";
import { applyTurnsKey } from "./turns-selection";
import { MAX_TURNS, renderTurns } from "../daemon/transcript-read";
import { slugFromPrompt, slugify } from "../daemon/worktree-create";
import {
  failureNeedsAcknowledgement,
  moveNeedsAcknowledgement,
  moveReportLines,
  moveSummary,
  stashRecoveryLines,
  type MoveReport,
} from "../lib/move-report";
import { ContextMenu, type ContextMenuItem } from "./components/ContextMenu";
import { HANDOFF_BADGE, showColumnHeader } from "./components/session-columns";
import {
  WorktreesPanel,
  liveEffects,
  worktreeHoldsPath,
} from "./components/WorktreesPanel";
import { SourcePicker } from "./components/SourcePicker";
import type { WorktreeSession } from "../daemon/worktree-prune";
import { HelpOverlay } from "./components/HelpOverlay";
import {
  CommandPalette,
  paletteActiveIndex,
} from "./components/CommandPalette";
import { RenamePrompt } from "./components/RenamePrompt";
import { openInPager, type PagerDeps } from "./utils/pager";
import { truncateMiddle } from "./utils/format";
import type { SpawnableAgent } from "../lib/spawnable-agents";
import { theme } from "./theme";
import type { IconStyle } from "../lib/icons";
import type {
  ColumnsConfig,
  BreakpointConfig,
  PromptDisplay,
  Preferences,
  ColumnHeaderMode,
} from "../lib/preferences";
import type { PaletteOnlyId } from "./actions";
import {
  groupKeyOf,
  isSyntheticGroupKey,
  type FlatItem,
  type GroupAliases,
  type GroupBy,
  type GroupLayouts,
} from "./utils/grouping";
import {
  createSidebarWidthPersister,
  WIDTH_SETTLE_MS,
} from "./utils/sidebar-width";
import { createWindowVisibility } from "./utils/window-visibility";
import { fetchOwnWindowViewed } from "./utils/tmux-window-state";
import { createFlashScheduler } from "./utils/pane-flash";
import { createIdleGcScheduler } from "./utils/idle-gc";
import { setSpinnerPaused } from "./utils/useStatusIcon";
import { markStartup, reportStartup } from "../lib/startup-timing";
import { Text } from "./components/Text";

/** Long enough to read a sentence that sends the user to the README. The
 *  shared-session refusal is the only place a user hears that a popup on a
 *  session with two terminals needs a binding that names the client. */
const BINDING_HINT_TOAST_MS = 6000;
/** How often an empty board re-checks whether the tmux server is reachable. */
const SERVER_INFO_RECHECK_MS = 5000;

interface AppProps {
  initialPreview?: boolean;
  /** The picker's row of view tabs (default true); the sidebar has none. */
  showTabs?: boolean;
  iconStyle?: IconStyle;
  previewWidth?: number;
  columns?: ColumnsConfig;
  promptLines?: number;
  breakpoints?: BreakpointConfig;
  ageFadeAfter?: number;
  columnHeader?: ColumnHeaderMode;
  attentionBand?: boolean;
  searchPaneContent?: boolean;
  searchPaneLines?: number;
  searchTranscript?: boolean;
  groupBy?: GroupBy;
  collapsedGroups?: string[];
  pinnedGroups?: string[];
  /** Group names, per groupBy mode, from state.json. */
  groupAliases?: GroupAliases;
  /** Merged-away groups' own layouts, from state.json. */
  groupLayouts?: GroupLayouts;
  hideIdle?: boolean;
  showOrdinarySessions?: boolean;
  promptDisplay?: PromptDisplay;
  persistent?: boolean;
  sidebar?: boolean;
  lastSpawnAgent?: string;
  reviewHandback?: Preferences["reviewHandback"];
  /**
   * Agents that declare a `forkCommand` (see `forkableAgentNames`). Gates the
   * Fork action, which is otherwise hidden rather than offered-then-refused.
   */
  forkableAgents?: string[];
  /** How "Open transcript" runs the pager. Explicit so tests never start a
   *  real one; the default is `$PAGER`, then `less`. */
  pager?: PagerDeps;
  /** Given only when the 1.4 to 1.5 notice is due: it opens with the picker,
   *  and this records that it was dismissed. */
  onUpgradeNoticeDismissed?: () => void;
}

/** Message text for a rejected fetch/parse, for a toast. */
function errText(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

/**
 * Whether a key moves the cursor in a way an open `V` range follows: `j`/`k`
 * and the arrows, `Ctrl-N`/`Ctrl-P`, and `g`/`G` (the first `g` of `gg`
 * included, so the second one lands). Shifted `J`/`K` move a group, not the
 * cursor, and end the range like any other key.
 */
function extendsMarkRange(event: KeyEvent): boolean {
  const key = event.name;
  if (key === "up" || key === "down" || key === "g" || key === "G") return true;
  if (key === "j" || key === "k") return !event.shift && !event.ctrl;
  if (key === "n" || key === "p") return event.ctrl;
  return false;
}

/** The directory a session stands for: its pane's cwd when the daemon has
 *  one, since that follows the agent as it cds, else where it started. */
function sessionCwd(session: EnrichedSession): string {
  return session.paneCwd ?? session.cwd;
}

/**
 * The live session a Worktrees-panel row's session id stands for.
 *
 * Rows can carry a SYNTHETIC id: the daemon folds a worktree-isolated subagent
 * into its worktree's row as `${parent.id}:${agentId}` with the parent's pane
 * (`worktreeSessionsByRoot`), and a teammate-only worktree's row is nothing
 * BUT that. A plain `find` by such an id matches nothing, which would strand
 * the row's actions on a session that is right there — so a miss falls back to
 * the part before the first colon, which is the orchestrator the fold already
 * routes the pane to.
 *
 * Split on MISS rather than always: a real session id could contain a colon,
 * and truncating one would resolve to the wrong session (or a stranger's).
 */
function resolveWorktreeSession(
  sessions: readonly EnrichedSession[],
  id: string,
): EnrichedSession | undefined {
  const direct = sessions.find((s) => s.id === id);
  if (direct) return direct;
  const colon = id.indexOf(":");
  if (colon === -1) return undefined;
  const parentId = id.slice(0, colon);
  return sessions.find((s) => s.id === parentId);
}

/** Shown when the daemon predates `GET /agents`. Exported for the test that
 *  pins the wording to the restart the fix actually needs. */
export const STALE_DAEMON_HINT =
  "Daemon is out of date - run `ccmux daemon restart`";

/** Groupings whose header stands for one directory, so a new session opened
 *  over it can inherit that directory. `session` and `window` group by tmux
 *  location, which says nothing about where their members live. */
const GROUPINGS_BY_DIRECTORY = new Set<GroupBy>(["project", "cwd"]);

/** `POST /spawn`'s `split` for each placement: a new window is no split. */
const SPAWN_SPLIT: Record<NewSessionPlacement, "h" | "v" | false> = {
  window: false,
  "split-h": "h",
  "split-v": "v",
};

/** One message per reason a background launch moved nobody. Keyed rather than
 *  branched so a new miss reason cannot silently inherit another's blame.
 *  Neither of these blames a binding: the launch refuses outright when the
 *  binding is the problem (see `openDedupedCommandWindow`). */
const CLIENT_SWITCH_MISS_TOAST: Record<
  ClientSwitchMiss,
  (label: string) => string
> = {
  "no-client-tty": (label) =>
    `${label}: window opened, but no tmux client to switch`,
  "switch-failed": (label) =>
    `${label}: window opened, but the client could not be switched to it`,
};

/** One message per way an Enter can fail to move the user, for the same reason
 *  the map above is keyed: only two of these are a binding's fault, and
 *  "no-client" reaches sidebars and plain panes that have no binding at all. */
const SWITCH_REFUSAL_TOAST: Record<
  Exclude<SwitchToPaneResult, true>,
  { text: string; ms?: number }
> = {
  "malformed-capture": {
    text: "Cannot switch: the captured client tty is malformed, check the tmux binding in the README",
  },
  "shared-session-popup": {
    text: "Cannot switch: several terminals are attached to this tmux session, so ccmux cannot tell which one opened the popup. Pass --client-tty in the tmux binding (see README)",
    ms: BINDING_HINT_TOAST_MS,
  },
  "popup-client-unknown": {
    text: "Cannot switch: could not work out which terminal opened this popup. Pass --client-tty in the tmux binding (see README)",
    ms: BINDING_HINT_TOAST_MS,
  },
  "no-client": { text: "Cannot switch: no tmux client found" },
  "switch-failed": { text: "Failed to switch: pane or client unavailable" },
};

/** Coalesce state-file updates; closing also cancels a pending reload. */
export function watchStateFile(
  file: string,
  onChange: () => void,
): () => Promise<void> {
  let closed = false;
  let debounce: Timer | undefined;
  const scheduleReload = () => {
    if (closed) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      onChange();
    }, 200);
  };

  // setUIState uses temp + rename. Chokidar follows the replacement inode;
  // a raw fs.watch stays attached to the old file after the first save.
  const watcher = watch(file, {
    persistent: false,
    ignoreInitial: true,
    atomic: true,
  })
    // Catch writes between the caller's initial read and watcher startup.
    .on("ready", scheduleReload)
    .on("add", scheduleReload)
    .on("change", scheduleReload)
    .on("error", () => {
      // Local UI controls still work when the state path is unavailable.
    });

  return () => {
    closed = true;
    clearTimeout(debounce);
    return watcher.close();
  };
}

export function App(props: AppProps) {
  const renderer = useRenderer();
  /** The viewport, for the handful of key handlers that have to agree with
   *  what a component decided it had room to draw. */
  const appDims = useSharedTerminalDimensions();
  // Probed once at launch (cheap `which`, no need to react to hunk being
  // installed mid-session): gates the footer hint and help row. `d` itself
  // re-probes live so a hunk installed after launch works without restart.
  const hunkAtLaunch = isHunkAvailable();
  // Both operands are fixed for the component's lifetime, so this is a plain
  // constant, not a reactive accessor.
  const reviewEnabled = !props.sidebar && hunkAtLaunch;
  /** False only in a picker with `showTabs` off. The sidebar never had tabs
   *  and keeps its overlays' own `h`/`l`. */
  const tabs = props.sidebar || props.showTabs !== false;
  const store = createTUIStore({
    initialPreview: props.initialPreview,
    // Read once: the preview's width-based default is a launch decision.
    initialWidth: appDims().width,
    iconStyle: props.iconStyle,
    previewWidth: props.previewWidth,
    columns: props.columns,
    promptLines: props.promptLines,
    breakpoints: props.breakpoints,
    ageFadeAfter: props.ageFadeAfter,
    columnHeader: props.columnHeader,
    attentionBand: props.attentionBand,
    searchPaneContent: props.searchPaneContent,
    searchPaneLines: props.searchPaneLines,
    searchTranscript: props.searchTranscript,
    groupBy: props.groupBy,
    collapsedGroups: props.collapsedGroups,
    pinnedGroups: props.pinnedGroups,
    groupAliases: props.groupAliases,
    groupLayouts: props.groupLayouts,
    hideIdle: props.hideIdle,
    showOrdinarySessions: props.showOrdinarySessions,
    promptDisplay: props.promptDisplay,
    sidebar: props.sidebar,
    lastSpawnAgent: props.lastSpawnAgent,
  });
  markStartup("store_created");
  let readSidebarScrollTop: (() => number) | null = null;
  /** Identifies the latest user action. A sidebar click holds its value across
   *  the state flush and activates only if nothing has superseded it since. */
  let activationToken = 0;
  let suppressFlashOnce = false;
  function withoutPaneFlash(fn: () => void): void {
    suppressFlashOnce = true;
    try {
      fn();
    } finally {
      suppressFlashOnce = false;
    }
  }

  /** Guard a tmux-targeting action: toast and return false when the pane is on
   *  a different server, so we refuse rather than hit the wrong pane. Reads the
   *  verdict cached in utils/server-guard.ts, shared with the read-only
   *  consumers (preview capture, search pane cache, sidebar flash). */
  function ensureSameServer(): boolean {
    if (isSameServerCached()) return true;
    store.actions.showToast("Target pane is on a different tmux server");
    return false;
  }

  /** The newest `/server-info` request, and the newest one whose answer has
   *  been applied (see {@link refreshServerInfo}). */
  let serverInfoRequested = 0;
  let serverInfoApplied = 0;

  /** (Re)learn the daemon's tmux socket, on every SSE (re)connect: a daemon
   *  restarted onto a different socket would otherwise leave the guard comparing
   *  a stale one. Fail-open until it resolves.
   *
   *  Mount, reconnect and the empty board's re-check can overlap, and their
   *  answers can land out of order. Each request is numbered and an answer
   *  older than one already applied is dropped, so a slow stale response can
   *  never put back an old socket (or socket error) over a newer one. */
  function refreshServerInfo(): void {
    const request = ++serverInfoRequested;
    fetch(`${getDaemonUrl()}/server-info`)
      .then(
        (r) =>
          r.json() as Promise<{
            socketPath: string | null;
            socketError?: TmuxSocketError | null;
          }>,
      )
      .then((d) => {
        if (request < serverInfoApplied) return;
        serverInfoApplied = request;
        setDaemonSocketPath(d.socketPath ?? null);
        // A daemon predating the field omits it, which reads as "no error".
        store.actions.setTmuxSocketError(d.socketError ?? null);
      })
      .catch(() => {});
  }

  function selectPane(pane: string) {
    if (!ensureSameServer()) return;
    switchToPane(pane).then(async (result) => {
      if (result !== true) {
        // Surface refusal/failure instead of exiting the picker as if it
        // worked. Nothing has been flashed or marked active yet: a refused
        // Enter used to leave both behind and then say nothing happened.
        const toast = SWITCH_REFUSAL_TOAST[result];
        store.actions.showToast(toast.text, toast.ms);
        return;
      }
      const notified = notifyActivePane(pane);
      if (props.persistent || props.sidebar) {
        flashPane(pane);
        return;
      }
      // The daemon call and pane check are async; exiting first would kill them in flight.
      await Promise.all([notified, Promise.resolve(flashPaneDetached(pane))]);
      process.exit(0);
    });
  }

  /** Go to a tmux session that has no agent, on the window and pane it was
   *  last on, or the working pane beside it when that one is ccmux's. */
  function activateOrdinarySession({ id }: OrdinaryTmuxSession) {
    if (!ensureSameServer()) return;
    switchToSession(id).then(async (result) => {
      if (result !== true) {
        const toast = SWITCH_REFUSAL_TOAST[result];
        store.actions.showToast(toast.text, toast.ms);
        return;
      }
      if (props.persistent || props.sidebar) return;
      // `t` then Enter can beat the debounced write of the toggle.
      await store.actions.flushPendingUIState().catch(() => {});
      process.exit(0);
    });
  }

  function activateItem(item: FlatItem) {
    if (item.type === "header") {
      store.actions.toggleGroupCollapse(item.groupKey);
      if (props.sidebar) {
        void store.flushSidebarStateNow();
      }
      return;
    }
    const go = () =>
      item.type === "ordinary"
        ? activateOrdinarySession(item.tmuxSession)
        : activateSession(item.filteredSession.session);
    if (props.sidebar) {
      // Flush selection + current scrollTop to the daemon BEFORE switching
      // windows so the destination sidebar renders the exact same viewport
      // offset without a post-switch jump.
      const token = ++activationToken;
      void store.flushSidebarStateNow(readSidebarScrollTop?.()).finally(() => {
        // The overlay check covers one that opened without input, such as a
        // notice from a spawn that was still in flight.
        if (token !== activationToken || modalOverlayOpen()) return;
        go();
      });
      return;
    }
    go();
  }

  /** Enter in the search: go to the row under the cursor. */
  function activateSearchResult() {
    const item = store.selectedFlatItem();
    if (item?.type === "ordinary") {
      activateOrdinarySession(item.tmuxSession);
      return;
    }
    const session = store.selectedSession();
    if (session?.tmuxPane) selectPane(session.tmuxPane);
  }

  /**
   * Go to a session, wherever it lives. Split out of `activateItem` because
   * the Worktrees panel activates a session that was never a row in the list
   * (issue #102), and the two must not drift on what "go to" means.
   */
  function activateSession(session: EnrichedSession) {
    if (session.tmuxPane) {
      store.actions.setActiveSessionId(session.id);
      selectPane(session.tmuxPane);
      return;
    }
    // Paneless background (background-agent) rows: attach to THAT agent
    // (`claude attach`, the place a blocked agent can be answered); the
    // context menu also offers the global agent view. ccmux stays read-only
    // on Claude's state.
    if (session.trackingMode === "background") {
      attachBackgroundAgent(session);
    }
  }

  function attachBackgroundAgent(session: { id: string; cwd: string }) {
    launchBackgroundWindow("Attach", () =>
      openAgentAttachWindow(session.id, session.cwd),
    );
  }

  /** Drops re-activations while a launch is pending: a rapid double-Enter
   * would otherwise race two list-then-spawn sequences past the window-name
   * dedupe and open two windows. */
  let backgroundLaunchInFlight = false;

  /**
   * Shared exit semantics for the background launchers (per-agent attach and
   * the global agent view). Mirrors selectPane: the picker exits after
   * switching, the sidebar/persistent board stays. On failure, stay and
   * surface a toast. A window that opened without moving anyone is not a
   * failure, but it is not a jump either: it toasts its own reason and stays.
   */
  function launchBackgroundWindow(
    label: string,
    launch: () => Promise<OpenAgentsResult>,
  ) {
    if (backgroundLaunchInFlight) return;
    backgroundLaunchInFlight = true;
    launch().then((result) => {
      backgroundLaunchInFlight = false;
      if (!result.ok) {
        store.actions.showToast(`${label} failed: ${result.error}`);
        return;
      }
      if (!result.clientSwitched) {
        // The window is up but nobody was moved to it. Exiting here would
        // close the picker over a jump that did not happen.
        store.actions.showToast(CLIENT_SWITCH_MISS_TOAST[result.reason](label));
        return;
      }
      if (!props.persistent && !props.sidebar) process.exit(0);
    });
  }

  /** Drops re-activations while a review is pending: a rapid double-`d` would
   * otherwise race two suspend/spawn/resume cycles against the same renderer. */
  let reviewInFlight = false;
  let pendingReviewNotes: {
    sessionId: string;
    notes: HunkReviewNote[];
    /** Runs once the confirm RESOLVES, on both its branches: the Worktrees
     *  panel's reopen rides here, and firing it any earlier would put the
     *  panel back over the very dialog the close existed to unbury. */
    onDone?: () => void;
  } | null = null;

  const pendingReviewNoteCount = () => pendingReviewNotes?.notes.length ?? 0;

  async function deliverReviewNotes(
    sessionId: string,
    notes: HunkReviewNote[],
    mode: "auto" | "confirm" | "fill",
  ) {
    const session = store.state.sessions.find((item) => item.id === sessionId);
    const agent = session?.agentType ?? "agent";
    try {
      const response = await fetch(
        `${getDaemonUrl()}/sessions/${sessionId}/send`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: formatReviewPrompt(notes),
            enter: mode !== "fill",
          }),
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      // Re-capture the preview so the delivered prompt is visible in the
      // agent's pane now rather than at the next slow poll. The agent's TUI
      // paints the paste a beat after /send resolves (observed live with
      // Claude Code); the fast poll the bump restarts picks that up.
      setPreviewRefreshKey((key) => key + 1);
      if (mode === "fill") {
        store.actions.showToast(
          `Prompt filled in ${agent}'s composer, press Enter to jump`,
          3_000,
        );
      } else {
        store.actions.showToast(
          `Sent ${notes.length} comment${notes.length === 1 ? "" : "s"} to ${agent}`,
        );
      }
    } catch {
      store.actions.showToast(`Failed to send review comments to ${agent}`);
    }
  }

  /**
   * Offer a review's notes back to the agent that owns the checkout.
   *
   * Shared by the session list's `d` and the Worktrees panel's, because the
   * rule about what reaches an agent unprompted should have one home: only an
   * explicit auto/fill skips the dialog, and every other value (undefined, or
   * an unvalidated config typo like "Fill") falls through to confirm rather
   * than silently submitting.
   */
  function handBackReviewNotes(
    session: EnrichedSession,
    notes: HunkReviewNote[],
    // Called when the hand-back is RESOLVED: immediately on the paths that
    // never raise the confirm, and from the confirm's own two exits
    // otherwise. Callers that need to run after the whole round-trip (the
    // Worktrees panel's reopen) pass it; the session list passes nothing.
    onDone?: () => void,
  ) {
    if (session.trackingMode === "background" || session.tmuxPane == null) {
      store.actions.showToast(
        `${notes.length} review note${notes.length === 1 ? "" : "s"} captured (no pane to send to)`,
      );
      onDone?.();
      return;
    }
    if (props.reviewHandback === "auto" || props.reviewHandback === "fill") {
      void deliverReviewNotes(session.id, notes, props.reviewHandback);
      onDone?.();
      return;
    }
    pendingReviewNotes = { sessionId: session.id, notes, onDone };
    store.actions.showConfirmDialog(session.id, "send-review");
  }

  /**
   * The session list's `d` (what is UNCOMMITTED) and `D` (everything this
   * checkout has changed since it forked). A fixed pair, not a default and
   * an override: which of the two questions the user wants is not something
   * the row can be read off for, and a key that means different things on
   * different rows is one the user has to check the row before pressing.
   *
   * `D` needs no case for a checkout carrying no commits of its own beyond
   * its base: the merge-base IS its HEAD, `resolveMergeBase` returns null,
   * and null falls back to the working-tree review, so `D` there behaves
   * like `d`. The base is normally `origin/main` (`resolveBaseRefs` asks
   * `origin/HEAD` first), so a main checkout with UNPUSHED commits is not
   * that case, and `D` showing them alongside the working tree is the point
   * rather than an edge of it.
   */
  function reviewSession(session: EnrichedSession, branchMode = false) {
    if (reviewInFlight) return;
    const cwd = sessionCwd(session);
    if (!cwd) {
      store.actions.showToast("Review failed: no working directory");
      return;
    }
    // Re-probe live (not the launch-time `hunkAtLaunch`) so a hunk installed
    // after the picker started works without a restart.
    if (!isHunkAvailable()) {
      store.actions.showToast(HUNK_INSTALL_HINT);
      return;
    }
    reviewInFlight = true;
    // Resolved before `runHunkReview`, which is what suspends the renderer.
    // From the CHECKOUT root rather than the pane's cwd: a pane that cd'd
    // into a subdirectory is still on the branch, and the merge-base is a
    // property of the checkout. `worktreeRoot` is that root for a linked
    // worktree and for a main checkout alike.
    const base = branchMode
      ? resolveMergeBase(session.worktreeRoot ?? cwd)
      : Promise.resolve(null);
    base
      .then((target) =>
        runHunkReview(renderer, cwd, { target: target ?? undefined }),
      )
      .then((result) => {
        reviewInFlight = false;
        if (!result.ok) {
          // The dead end the fixed pair creates, and the one row it lands on
          // most: an agent that has committed everything has nothing
          // uncommitted, and `d` alone would say so and stop. Keyed off the
          // MODE and the result's own `empty` flag rather than its wording,
          // and added here rather than in `runHunkReview`, whose other two
          // callers (the Worktrees panel, `ccmux review`) have no `D` to
          // point at.
          const hint =
            !branchMode && result.empty ? " (D reviews the branch)" : "";
          store.actions.showToast(`Review failed: ${result.error}${hint}`);
          return;
        }
        if (result.notes.length === 0) return;
        handBackReviewNotes(session, result.notes);
      })
      .catch(() => {
        // runHunkReview resolves on every expected failure; this guards an
        // unexpected reject (e.g. resume() throwing in its finally) so a stuck
        // reviewInFlight flag can't disable `d` for the rest of the session.
        reviewInFlight = false;
        store.actions.showToast("Review failed");
      });
  }

  /**
   * The Worktrees panel's `d`, which reviews a BRANCH rather than a working
   * tree: the base is the merge-base with the ref it was cut from, so a
   * worktree whose work is already committed shows what it changed instead of
   * "no changes to review". A worktree with no fork point to name (sitting on
   * the base, orphaned, or in a repo with no recognizable default branch)
   * falls back to the working-tree review the session list's `d` does.
   *
   * The handback is what the row's session buys: notes from an occupied
   * worktree go to that agent exactly as they do from the list. A bare
   * worktree still captures them, and says how many, rather than dropping
   * them silently.
   */
  function reviewWorktree(target: {
    path: string;
    sessionId: string | null;
    panelScope: string | null;
    branch?: boolean;
    returnToSources?: SourcesReturn;
  }) {
    if (reviewInFlight) return;
    // Re-probe live (not the launch-time `hunkAtLaunch`) so a hunk installed
    // after the picker started works without a restart.
    if (!isHunkAvailable()) {
      store.actions.showToast(HUNK_INSTALL_HINT);
      return;
    }
    const session = target.sessionId
      ? resolveWorktreeSession(store.state.sessions, target.sessionId)
      : undefined;
    // Close FIRST, like every other panel action. The panel is a full-screen
    // opaque overlay that also swallows every key, so the send-review confirm
    // this review can raise would render underneath it and be unreachable —
    // captured notes with no way to answer for them. Nothing below needs the
    // panel: the row was already read into `target` and `session`.
    //
    // The scope travels IN THE PAYLOAD: it is the scope the panel showed when
    // the review left it, and the reopen re-establishes exactly that, so a
    // panel `s` had widened or narrowed comes back the same way. Every exit
    // below reopens the panel with the cursor on the reviewed row, and the
    // hand-back paths do it through `onDone` so the reopen provably follows
    // the confirm's own resolution instead of racing it back over the dialog.
    const reopen = () =>
      target.returnToSources
        ? store.actions.showSourcePicker(
            target.returnToSources.repo,
            sourcesReopenOptions(target.returnToSources),
          )
        : store.actions.showWorktrees(target.panelScope, {
            initialCursor: target.path,
            isReturn: true,
          });
    store.actions.hideWorktrees();
    store.actions.hideSourcePicker();
    reviewInFlight = true;
    // Resolved before the guard is honored so a slow git can't be raced, and
    // before `runHunkReview` because that is what suspends the renderer.
    (target.branch ? resolveMergeBase(target.path) : Promise.resolve(null))
      .then((base) =>
        runHunkReview(renderer, target.path, { target: base ?? undefined }),
      )
      .then((result) => {
        reviewInFlight = false;
        if (!result.ok) {
          store.actions.showToast(`Review failed: ${result.error}`);
          reopen();
          return;
        }
        if (result.notes.length === 0) {
          reopen();
          return;
        }
        if (session) {
          handBackReviewNotes(session, result.notes, reopen);
          return;
        }
        store.actions.showToast(
          `${result.notes.length} review note${result.notes.length === 1 ? "" : "s"} captured (no agent to send to)`,
        );
        reopen();
      })
      .catch(() => {
        reviewInFlight = false;
        store.actions.showToast("Review failed");
        reopen();
      });
  }

  /**
   * The Worktrees panel's Enter on an occupied row. The panel reports the
   * session as the DAEMON described it, which may be a row the picker's own
   * list never held (a repo discovered through cwd, filtered out by a search),
   * so the enriched session is preferred and the pane is the fallback.
   */
  function jumpToWorktreeSession(session: WorktreeSession) {
    store.actions.hideWorktrees();
    const enriched = resolveWorktreeSession(store.state.sessions, session.id);
    if (enriched) {
      activateSession(enriched);
      return;
    }
    if (session.tmuxPane) {
      store.actions.setActiveSessionId(session.id);
      selectPane(session.tmuxPane);
      return;
    }
    store.actions.showToast("No pane to switch to");
  }

  /**
   * The Worktrees panel's Enter on a row that had no agent in it WHEN THE
   * LIST WAS FETCHED, revalidated against the live session list before it is
   * acted on.
   *
   * The panel's rows are a snapshot: the two reads behind them can be seconds
   * old by the time Enter lands, and a worktree that gained an agent in that
   * window would otherwise open the spawn dialog — the one thing the panel is
   * designed never to offer, a second agent in an occupied worktree. The
   * decision is re-made HERE rather than in the panel because this is where
   * the live store is; the panel reports what it saw and this picks the verb.
   *
   * The main checkout still opens an ordinary dialog whose destination is a
   * real choice. When revalidating any existing destination, the registered
   * same-repo roots identify the deepest checkout containing each session;
   * this prevents a parent checkout, including one holding a PR, from
   * claiming a live agent in a nested worktree at any configured path.
   */
  function spawnInWorktree(target: {
    cwd: string;
    existingWorktree: string | null;
    panelScope: string | null;
    sameRepoRegisteredRoots: readonly string[];
    /**
     * The row's own KEY, where it is not simply the worktree's path.
     *
     * Sent by the Worktrees panel's Enter on a PR that IS checked out here:
     * that row routes through this verb because the destination is the
     * worktree holding it, but the row the user was standing on is the PR,
     * and `initialView` reads the cursor to decide which view to reopen in.
     * Without it a cancelled dialog returned to the WORKTREES view while the
     * adjacent not-checked-out row returned correctly.
     *
     * The cursor and the view stay ONE decision, which is why this is a
     * cursor and not a view flag: sending the view explicitly while the
     * cursor stayed a path would reopen the PR view on a key its list cannot
     * contain, and the re-seed would drop the cursor on the first row —
     * trading a wrong view for a wrong row.
     */
    cursor?: string;
  }) {
    const worktree = target.existingWorktree;
    if (worktree) {
      const live = store.state.sessions.find((session) =>
        worktreeHoldsPath(
          worktree,
          sessionCwd(session),
          target.sameRepoRegisteredRoots,
        ),
      );
      if (live) {
        store.actions.hideWorktrees();
        activateSession(live);
        return;
      }
    }
    // The panel stays up behind the dialog, dimmed: it is still the view the
    // user is in until a session actually starts.
    openNewSession({
      cwd: target.cwd,
      existingWorktree: worktree ?? undefined,
      // The scope the panel showed when Enter left it: a cancel must land on
      // the view the user left.
      returnToWorktrees: {
        scope: target.panelScope,
        cursor: target.cursor ?? worktree ?? target.cwd,
      },
    });
  }

  /**
   * The source picker's Enter (issue #151), for each of the three things a
   * row can be.
   *
   * Each hides the picker and opens the dialog in the matching mode, carrying
   * back what a CANCEL needs to restore: the picker's scope, its cursor key,
   * and its live filter text. The filter travels because a return that
   * dropped it would put the user back in front of the whole list they had
   * just narrowed.
   */
  function sourcesReturn(target: {
    repoRoot: string;
    cursor: string;
    filter: string;
  }) {
    return sourcesReturnMarker(
      {
        repo: store.state.scope,
        origin: store.state.sourcePicker?.origin ?? null,
      },
      target,
    );
  }

  function spawnFromSourcePR(target: {
    number: number;
    title: string;
    repoRoot: string;
    cursor: string;
    filter: string;
  }) {
    const marker = sourcesReturn(target);
    // PRs & issues stays up behind the dialog, dimmed, until a session starts.
    openNewSession({
      cwd: target.repoRoot,
      pr: {
        number: target.number,
        title: target.title,
        repoRoot: target.repoRoot,
      },
      returnToSources: marker,
    });
  }

  /**
   * The same for an issue, whose daemon path skips everything a PR's needs:
   * no head to fetch, no branch to reuse, no tracking to configure. The
   * worktree is cut from the repo's default branch, named `issue-<n>-<slug>`
   * and seeded with the issue.
   *
   * No revalidation here either, for `spawnFromPR`'s reason: whether the
   * issue is still open is something only GitHub knows, and `POST /spawn`
   * re-runs `lookupIssue` and refuses a closed one with its own message.
   */
  function spawnFromSourceIssue(target: {
    number: number;
    title: string;
    repoRoot: string;
    cursor: string;
    filter: string;
  }) {
    const marker = sourcesReturn(target);
    // PRs & issues stays up behind the dialog, dimmed, until a session starts.
    openNewSession({
      cwd: target.repoRoot,
      issue: {
        number: target.number,
        title: target.title,
        repoRoot: target.repoRoot,
      },
      returnToSources: marker,
    });
  }

  /**
   * A source the picker proved is already checked out here.
   *
   * Routed through the same live-session revalidation `spawnInWorktree` does
   * rather than straight to a dialog: an agent may have moved into that
   * checkout since the list was read, and the rule this whole surface obeys
   * is that a worktree holds one agent.
   */
  function openWorktreeFromSources(target: {
    path: string;
    sameRepoRegisteredRoots: readonly string[];
    cursor: string;
    filter: string;
  }) {
    const marker = sourcesReturn({ repoRoot: target.path, ...target });
    const live = store.state.sessions.find((session) =>
      worktreeHoldsPath(
        target.path,
        sessionCwd(session),
        target.sameRepoRegisteredRoots,
      ),
    );
    if (live) {
      store.actions.hideSourcePicker();
      activateSession(live);
      return;
    }
    openNewSession({
      cwd: target.path,
      existingWorktree: target.path,
      returnToSources: marker,
    });
  }

  /**
   * Esc out of the picker: back to the Worktrees panel that opened it, or
   * simply closed.
   *
   * The panel reopens as a RETURN, so it seeds its prune scan from the last
   * completed one instead of re-firing `gh` for a surface the user was
   * looking at seconds ago.
   */
  function closeSourcePicker() {
    const origin = store.state.sourcePicker?.origin ?? null;
    store.actions.hideSourcePicker();
    if (!origin) return;
    store.actions.showWorktrees(origin.panelScope, {
      initialCursor: origin.panelCursor,
      isReturn: true,
    });
  }

  /**
   * Whether this row can be forked.
   *
   * Two conditions are about knowing WHAT to continue: the agent has to
   * declare how it forks, and ccmux has to know which conversation the pane
   * holds — a pane-tracked row with no hooks installed has an agent but no
   * session id.
   *
   * Background rows are excluded even though they satisfy both. They are
   * created with `agentType: "claude"` and a `nativeSessionId` (see
   * `createBackgroundSession` and the background source), so without this
   * they would qualify — but they are PANELESS, which makes "fork into a
   * pane beside the original" meaningless: the fork would land in an
   * unrelated new window. `sessionMenuItems` already returns early for them,
   * so the key would otherwise do something the menu deliberately refuses.
   */
  function canForkSession(
    session:
      | {
          agentType: string;
          nativeSessionId?: string;
          trackingMode?: string;
        }
      | undefined,
  ): boolean {
    if (!session?.nativeSessionId) return false;
    if (session.trackingMode === "background") return false;
    return (props.forkableAgents ?? []).includes(session.agentType);
  }

  /**
   * Whether this row's fork can be given a worktree of its own (issue #70).
   *
   * Everything the fork itself needs, plus a repository for the worktree to
   * hang off: `mainRepoRoot` is what the daemon would resolve too, so a row
   * without one has nowhere to put a linked checkout. Checked here rather
   * than left to the daemon's refusal, but only where the CHOICE is offered:
   * the Fork item and the `F` key are gated on `canForkSession` alone, and a
   * source outside a repository simply opens the dialog with its destination
   * locked to the checkout it is already in.
   */
  function canForkIntoWorktree(
    session:
      | {
          agentType: string;
          nativeSessionId?: string;
          trackingMode?: string;
          mainRepoRoot?: string | null;
        }
      | undefined,
  ): boolean {
    return canForkSession(session) && Boolean(session?.mainRepoRoot);
  }

  /**
   * Why this row can't be forked, for the key path. The menu hides the item
   * instead, but a keybinding has no way to hide itself and the help overlay
   * advertises `F` on every row, so silence reads as a broken key.
   */
  function forkRefusalReason(session: {
    agentType: string;
    nativeSessionId?: string;
    trackingMode?: string;
  }): string {
    if (session.trackingMode === "background") {
      return "Fork: background agents have no pane to fork beside";
    }
    if (!session.nativeSessionId) {
      // Same reason the daemon gives, which the client gate would otherwise
      // never let the user see.
      return `Fork: ccmux doesn't know which conversation this pane holds. Install hooks with 'ccmux setup'.`;
    }
    return `Fork: ${session.agentType} has no verified fork command`;
  }

  /** Drops re-activations while a fork is pending, so a double press can't
   * open two panes off one conversation. */
  let forkInFlight = false;

  /**
   * Identity of the latest new-session dialog opened by this App instance.
   * A fork request can outlive the dialog that submitted it; its completion
   * must not close a replacement the user opened while the request was out.
   */
  let newSessionDialogSequence = 0;

  /** Ceiling on a fork request. Without one, a daemon that accepts the
   * connection and never answers latches `forkInFlight` for the rest of the
   * picker's life, and `F` silently stops working. */
  const FORK_TIMEOUT_MS = 15_000;

  /** How long a landed spawn waits for its session row to take the cursor. */
  const SPAWN_SELECT_MS = 15_000;

  /**
   * Open the new-session dialog in fork mode over `session`: continue this
   * conversation, either beside the original or in a worktree of its own.
   *
   * The single entry point for both the `F` key and the row menu's Fork item.
   * `F` used to post a fork on the keystroke and the menu carried a second
   * item for the worktree variant; one item that always asks is fewer things
   * to learn, and the destination is the only decision a fork has.
   *
   * Everything else the request needs comes off the row, since a fork's agent
   * and directory are the source's — the dialog only carries enough of the
   * source to describe it, because the session list re-sorts under SSE while
   * a dialog is open.
   */
  function openForkDialog(session: EnrichedSession): void {
    openNewSession({
      cwd: sessionCwd(session),
      agent: session.agentType,
      fork: {
        sessionId: session.id,
        // The agent and the branch: between them they say which of a
        // directory's sessions this is, and the branch is also what a derived
        // worktree name is built from, so that preview is explained rather
        // than merely displayed.
        label: session.gitBranch
          ? `${session.agentType} · ${session.gitBranch}`
          : session.agentType,
        // A detached checkout reports the literal string "HEAD" here, which
        // is a branch column's honest answer and a naming rule's nonsense:
        // the daemon names a fork of one after the sha (`readCheckoutHead`),
        // so previewing `head-fork` promises a name nobody gets. Worse, the
        // preview is typeable — sent as an EXPLICIT name it would make the
        // second detached fork open the first one's checkout. Null instead,
        // which is the row's existing "a name is coming, just not one this
        // client can show" state. The label above keeps saying HEAD.
        branch: session.gitBranch === "HEAD" ? null : session.gitBranch,
        canWorktree: canForkIntoWorktree(session),
        pane: session.tmuxPane ?? null,
      },
    });
  }

  /**
   * Where a fork's new pane goes, in the daemon's own terms.
   *
   * The two destinations differ, and the difference is the point. A fork that
   * stays in the source's checkout is a sibling of THAT conversation, so a
   * split is taken out of the source's own pane (`target`) — which is what the
   * one-shot `F` always did. A fork into a worktree has left that context
   * behind, so it follows the ordinary spawn rule and splits the CALLER's pane
   * instead; an explicit `target` there would insert a window mid-session and
   * renumber everything after it.
   *
   * Falling back to `callerPane` also covers a source with no pane to sit
   * beside: with no placement at all the daemon runs a bare `new-window`, and
   * having no client of its own tmux picks its MRU session — so the window
   * lands somewhere unrelated and the jump afterwards drags the user there.
   */
  async function forkPlacement(
    draft: NewSessionDraft,
    fork: NewSessionFork,
  ): Promise<{
    split: "h" | "v" | false;
    target?: string;
    callerPane?: string;
  }> {
    let split = SPAWN_SPLIT[draft.placement];
    if (draft.destination !== "worktree" && split !== false && fork.pane) {
      return { split, target: fork.pane };
    }
    const callerPane = await resolveSpawnPane();
    // A sidebar alone in its window has nothing to split but itself, and the
    // daemon's placement-less `split-window` would halve the rail.
    if (split !== false && callerPane === null && props.sidebar) {
      split = false;
      store.actions.showToast("No pane to split here; opened a window");
    }
    return { split, callerPane: callerPane ?? undefined };
  }

  const [upgradeNoticeOpen, setUpgradeNoticeOpen] = createSignal(
    props.onUpgradeNoticeDismissed !== undefined,
  );
  function dismissUpgradeNotice(): void {
    setUpgradeNoticeOpen(false);
    props.onUpgradeNoticeDismissed?.();
  }

  /**
   * Whether an overlay currently owns the screen.
   *
   * The keyboard handler returns early for each of these before it reaches
   * the main switch, so they are already modal for keys. The mouse handlers
   * read the SAME predicate rather than repeating the list, because the
   * repeated list is what let two overlays ship modal for the keyboard and
   * transparent to clicks: neither this dialog nor the Worktrees panel was
   * added to it. A centered dialog leaves rows visible above and below, so
   * a click landing on one is a real click on a real row — in the one-shot
   * picker that meant switching panes and exiting, silently discarding a
   * half-filled dialog.
   */
  function modalOverlayOpen(): boolean {
    return (
      dialogOwnsInput() ||
      store.state.previewFocused ||
      store.state.worktrees !== null ||
      store.state.sourcePicker !== null
    );
  }

  /**
   * Whether a dialog over the views owns input: help, a confirmation, a
   * notice, the palette, or the new-session, Copy or handoff dialog. Each one
   * is answered ahead of the views in the keyboard handler, so nothing under
   * it may act either: not a row click (`modalOverlayOpen`), not a Worktrees
   * or PRs & issues body (`panelOwnsKeys`), and not a view switch from the strip
   * (`switchMainView`). One predicate, because three hand-kept lists drifted:
   * the handoff dialog was missing from two, so a strip click swapped PRs & issues
   * in under it, and the PRs & issues `n` opened a new-session dialog whose Enter the
   * handoff, answered first, took as its own.
   */
  function dialogOwnsInput(): boolean {
    return (
      store.state.showHelp ||
      store.state.confirmMode ||
      store.state.newSession !== null ||
      store.state.notice !== null ||
      upgradeNoticeOpen() ||
      store.state.copyDialog !== null ||
      store.state.handoffDialog !== null ||
      store.state.palette !== null
    );
  }

  function handleRowActivate(item: FlatItem, index: number) {
    activationToken++;
    if (modalOverlayOpen()) {
      return;
    }
    // A click is not a `j`/`k`: it ends a `V` range rather than extending
    // it, the way every key that is not a cursor move does.
    store.actions.endMarkRange();
    if (store.state.contextMenu || store.state.groupContextMenu) {
      store.actions.hideContextMenu();
      store.actions.hideGroupContextMenu();
      return;
    }
    withoutPaneFlash(() => store.actions.selectFlatItem(item, index));
    // A click while aiming a handoff picks that row, the same as Enter on it.
    // The alternative is the ordinary activation, which in the one-shot picker
    // switches panes and EXITS, losing both the pick and the surface it was
    // being made on.
    if (store.state.handoffPick) {
      commitHandoffPick();
      return;
    }
    activateItem(item);
  }

  /**
   * Whether the row whose menu is open has uncommitted work, once the daemon
   * has said. Null while unknown, and KEYED BY SESSION so a previous row's
   * answer can never gate a different row's menu.
   *
   * Asked lazily, per menu-open, rather than enriched onto every row: this is
   * one `git status` on an explicit, human-paced action, so it costs nothing
   * until someone asks and can never be stale. A dirty flag on the board
   * would mean a git spawn per session per scan, which is the cost the PR
   * resolver's cache and sweep exist to avoid.
   */
  const [menuDirty, setMenuDirty] = createSignal<{
    sessionId: string;
    dirty: boolean;
  } | null>(null);

  /**
   * Identity of a particular row-menu opening. The menu component stays
   * mounted when one open menu is replaced by another, so row identity alone
   * is not enough: reopening the same row must also clear pointer snapshots.
   */
  const [menuOpenGeneration, setMenuOpenGeneration] = createSignal(0);

  /**
   * Ask whether a row's checkout is dirty, for the menu gate.
   *
   * The answer arrives after the menu is already on screen, so the menu
   * reserves its height and freezes its pointer targets on first hover (see
   * `sessionMenuItems` and `ContextMenu`). There is deliberately no
   * placeholder or "checking…" row in the meantime: the item is simply
   * absent, so the menu never shows something that isn't actionable.
   *
   * The directory is named explicitly rather than left to the endpoint's
   * default, even though the two rules agree today. This client is what will
   * POST the move, and it decides the source directory here, from this
   * snapshot of the row; the daemon would answer from its own pane cache,
   * which can be a tick behind. Asking about a different checkout than the one
   * the move will run in is how a gate ends up offering an action that then
   * refuses — or hiding one that would have worked.
   */
  function refreshMenuDirty(
    session: EnrichedSession,
    openGeneration: number,
  ): void {
    const sessionId = session.id;
    setMenuDirty(null);
    const url = new URL(`${getDaemonUrl()}/sessions/${sessionId}/dirty`);
    url.searchParams.set("cwd", sessionCwd(session));
    fetch(url, {
      signal: AbortSignal.timeout(5_000),
    })
      .then(async (response) => {
        if (!response.ok) return;
        const data = (await response.json()) as { dirty?: boolean };
        // Only apply it if this PARTICULAR opening of that row's menu is
        // still live. Session identity alone is not enough: close/reopen on
        // the same row can leave the earlier request racing the new one.
        if (
          store.state.contextMenu?.sessionId !== sessionId ||
          menuOpenGeneration() !== openGeneration
        ) {
          return;
        }
        setMenuDirty({ sessionId, dirty: data.dirty === true });
      })
      .catch(() => {
        // Unreachable daemon, timeout, malformed body: leave it unknown, so
        // the item stays hidden rather than offering a move that can't run.
      });
  }

  function handleRowContextMenu(
    item: FlatItem,
    index: number,
    event: MouseEvent,
  ) {
    activationToken++;
    if (modalOverlayOpen() || store.state.handoffPick) {
      return;
    }
    store.actions.endMarkRange();
    store.actions.selectFlatItem(item, index);
    openRowMenu(item, event.x, event.y, false);
  }

  /**
   * Open the menu `item` owns at a screen position, lighting its first item
   * when `focusFirst` (the keyboard's way in; the pointer highlights by
   * hovering instead).
   *
   * Shared by the pointer and the `m` key so the two can only ever differ in
   * where the menu is anchored and whether a row starts lit. Everything that
   * makes a menu what it is — which menu, and the dirty question that gates
   * "Move changes" — happens once, here.
   *
   * The first item is resolved AFTER the menu is open, because the item lists
   * are built from the open menu's own state: there is no list to take a
   * first item from until the state names which row the menu belongs to.
   */
  function openRowMenu(
    item: FlatItem,
    x: number,
    y: number,
    focusFirst: boolean,
  ): void {
    const openGeneration = menuOpenGeneration() + 1;
    setMenuOpenGeneration(openGeneration);
    if (item.type === "session") {
      const session = item.filteredSession.session;
      store.actions.showContextMenu(session.id, x, y);
      // Same condition both consumers gate on (`sessionMenuItems` and
      // `sessionMenuReservedRows`): a background row has no move to offer, so
      // asking would spend a `git status -uall` on an answer nobody reads.
      if (session.trackingMode !== "background") {
        refreshMenuDirty(session, openGeneration);
      }
    } else if (isSyntheticGroupKey(item.groupKey)) {
      // Collapse, pin, kill, new-session, and worktrees are all no-ops or
      // the wrong group on a synthetic header, and an ordinary tmux session
      // has no agent to act on. Opening would draw an empty box.
      return;
    } else {
      store.actions.showGroupContextMenu(item.groupKey, x, y);
    }
    if (!focusFirst) return;
    const first = menuItems()[0];
    if (first) store.actions.setMenuHighlight(first.id);
  }

  /** The open menu's items, whichever menu that is, in the order they are
   *  drawn — the one list the keys, the highlight and the render all read. */
  function menuItems(): ContextMenuItem[] {
    if (store.state.contextMenu) return sessionMenuItems();
    if (store.state.groupContextMenu) return groupMenuItems();
    return [];
  }

  /** How the list answers where a row is on screen; see `SessionList`'s
   *  `onRowAnchor`. Undefined until the list has rows to draw. */
  let rowAnchor: RowAnchor | undefined;

  /**
   * The `m` key: open the selected row's menu, or close the one that is open.
   *
   * A toggle rather than a second way in, because `m` is also the key the
   * menu itself closes on — pressing it twice has to land somewhere sensible,
   * and reopening the menu you just dismissed is not it.
   *
   * The anchor comes from the list rather than from the row: only the list
   * knows where its rows currently are, and a menu that opened at a fixed
   * corner would leave the user to work out which row it belonged to.
   */
  function toggleRowMenu(): void {
    // Every overlay in this predicate already returns before the key switch
    // reaches `m`, so this is the second lock on the same door — kept because
    // the FIRST one is an ordering, and the comment on `modalOverlayOpen`
    // exists because an ordering is exactly what two overlays have already
    // been left out of. A menu opened under a dialog would be unreachable:
    // the dialog's key branch runs first, so nothing could dismiss it.
    if (modalOverlayOpen()) return;
    if (store.state.contextMenu || store.state.groupContextMenu) {
      store.actions.hideContextMenu();
      store.actions.hideGroupContextMenu();
      return;
    }
    const item = store.selectedFlatItem();
    if (!item) return;
    const anchor = rowAnchor?.(store.selectedIndex());
    // No anchor means no drawn list to anchor in, which is also a list with
    // nothing selected — so there is nothing to open a menu about.
    if (!anchor) return;
    // The first item lit: `m` is a keyboard action, and Enter has to have
    // somewhere to land the moment the menu appears.
    openRowMenu(item, anchor.x, anchor.y, true);
  }

  /**
   * Keys while a row menu is open.
   *
   * Only the ones the menu itself answers to are taken — navigation, Enter,
   * esc/`m`, and any item's own `key` accelerator; everything else closes
   * the menu and falls through to its ordinary meaning, which is what this
   * surface has always done with a menu on screen (a keypress means
   * attention has moved on). Returning true here means the key was the
   * menu's and the caller must stop.
   */
  function handleContextMenuKey(event: KeyEvent): boolean {
    const key = event.name;
    const items = menuItems();
    if (key === "j" || key === "down") {
      store.actions.moveMenuHighlight(
        1,
        items.map((i) => i.id),
      );
      return true;
    }
    if (key === "k" || key === "up") {
      store.actions.moveMenuHighlight(
        -1,
        items.map((i) => i.id),
      );
      return true;
    }
    if (key === "return" || key === "enter") {
      const menu = store.state.contextMenu ?? store.state.groupContextMenu;
      // Nothing lit (a menu the pointer opened), or an item that has since
      // left the list, means Enter has no target. Closing, or falling back to
      // whatever now sits in that row, would be a guess at what was meant.
      const highlighted = items.find((i) => i.id === menu?.highlight);
      // The item's own action closes the menu — every one of them does, and
      // doing it here as well would hide a menu the action meant to keep.
      highlighted?.action();
      return true;
    }
    if (key === "escape" || key === "m") {
      store.actions.hideContextMenu();
      store.actions.hideGroupContextMenu();
      return true;
    }
    // An item's own accelerator, for actions whose natural key means
    // something else on the list and so cannot ride the fall-through. Gated
    // to a bare keypress so a modified chord meant for something else (e.g.
    // Alt+H resizing the preview pane) doesn't get shadowed by an item whose
    // accelerator happens to share the same base key.
    const accelerated =
      !event.ctrl && !event.meta && !event.shift && !event.option
        ? items.find((i) => i.key === key)
        : undefined;
    if (accelerated) {
      // The action closes the menu itself, exactly as it does from Enter.
      accelerated.action();
      return true;
    }
    return false;
  }

  function contextMenuAttach() {
    const cm = store.state.contextMenu;
    if (!cm) return;
    const session = store.state.sessions.find((s) => s.id === cm.sessionId);
    store.actions.hideContextMenu();
    if (session?.tmuxPane) {
      store.actions.setActiveSessionId(session.id);
      selectPane(session.tmuxPane);
    }
  }

  function contextMenuConfirm(action: "kill" | "restart") {
    const cm = store.state.contextMenu;
    if (!cm) return;
    store.actions.hideContextMenu();
    store.actions.showConfirmDialog(cm.sessionId, action);
  }

  function groupContextMenuPin(edge: "top" | "bottom") {
    const cm = store.state.groupContextMenu;
    if (!cm) return;
    store.actions.hideGroupContextMenu();
    store.actions.moveGroupToEdge(cm.groupKey, edge);
  }

  function groupContextMenuRename() {
    const cm = store.state.groupContextMenu;
    if (!cm) return;
    store.actions.hideGroupContextMenu();
    store.actions.openRenamePrompt(cm.groupKey);
  }

  function groupContextMenuResetName() {
    const cm = store.state.groupContextMenu;
    if (!cm) return;
    store.actions.hideGroupContextMenu();
    store.actions.resetGroupName(cm.groupKey);
  }

  function groupContextMenuKill() {
    const cm = store.state.groupContextMenu;
    if (!cm) return;
    store.actions.hideGroupContextMenu();
    store.actions.showGroupKillDialog(cm.groupKey);
  }

  /**
   * Repo to scope the Worktrees panel to: the selected session's, or — when a
   * group header is selected — one from the group. The repo comes off a
   * session rather than the group key because a group key is a display label,
   * while `mainRepoRoot` is the same value for a worktree and its main
   * checkout, which is exactly what the panel keys off. Null lists every
   * known repo.
   */
  const [worktreeModal, setWorktreeModal] = createSignal(false);
  const [worktreeRepoPreview, setWorktreeRepoPreview] = createSignal(false);
  let worktreeMemory: ViewMemory | undefined;
  let sourceMemory: ViewMemory | undefined;
  const view = (): View =>
    store.state.worktrees
      ? "worktrees"
      : store.state.sourcePicker
        ? "start"
        : "sessions";
  /** Whether a Worktrees or PRs & issues body owns the keyboard: not while a dialog
   *  owns input (`dialogOwnsInput`), a handoff is aiming or the session
   *  search is typing, and not while its preview is focused (App scrolls
   *  that). A disabled body also yields its footer to App's, which shows the
   *  keys of whatever does own them. */
  const panelOwnsKeys = () =>
    !dialogOwnsInput() &&
    store.state.handoffPick === null &&
    !store.state.searchMode &&
    !store.state.previewFocused;
  /**
   * Whether open PR and issue totals are on screen, for the daemon to count
   * only then: the tab strip, a narrowed PRs & issues header, and a repo's
   * preview in Sessions or Worktrees. The sidebar has no strip and no
   * preview. Every place that draws `counts` has to be named here.
   */
  const drawsCounts = createMemo(() => {
    if (!props.sidebar && tabs) return true;
    if (view() === "start") return store.state.scope !== null;
    if (view() === "worktrees") return worktreeRepoPreview();
    return (
      !props.sidebar &&
      store.state.showPreview &&
      store.previewFocus().kind !== "lost" &&
      !store.focusedSession() &&
      !!store.selectedGroupHeader()?.repoRoot
    );
  });
  const repoFacts = createRepoFacts({
    connected: () => store.state.connectionState === "connected",
    sources: () => view() === "start",
    counts: drawsCounts,
    cwd: () => pickerCwd(),
    visible: () => isVisible() && (pickerVisibility?.visible() ?? true),
  });
  /**
   * Whether entering another view is refused now: under anything that owns
   * input, since the entry would leave that owner answering keys over a view
   * it is no longer drawn on, and the panel it opened disabled under it
   * (`panelOwnsKeys`). A handoff being aimed and the search input live on the
   * session list (Esc leaves either), and a removal prompt on the Worktrees
   * panel.
   *
   * Every way INTO a view asks this, not only the strip: the group menu's
   * Worktrees once opened the panel directly under a search, where the
   * panel's early return kept Esc from the search and the strip refused the
   * way back, so nothing recovered. The view keys need no check of their
   * own, because each owner here takes the keyboard ahead of them.
   */
  function viewEntryRefused(): boolean {
    return (
      dialogOwnsInput() ||
      store.state.handoffPick !== null ||
      store.state.searchMode ||
      worktreeModal()
    );
  }
  function switchMainView(next: View) {
    if (next === view() || viewEntryRefused()) return;
    // A focused preview belongs to the view it is in; the next view's
    // preview starts unfocused (and a strip click is how one gets here).
    store.actions.exitPreviewFocus();
    // So does a row menu: it is the session list's, and the panels answer
    // keys ahead of the branch that would dismiss it.
    store.actions.hideContextMenu();
    store.actions.hideGroupContextMenu();
    // And a `V` range: the panels answer keys ahead of the Esc that ends
    // it, and the list it ranges over is not on screen.
    store.actions.endMarkRange();
    // Null from Sessions, so the view opens on every repo; between the other
    // two the filter carries over.
    const scope = store.state.scope;
    if (next === "worktrees") store.actions.showWorktrees(scope);
    else if (next === "start") store.actions.showSourcePicker(scope);
    else {
      store.actions.hideWorktrees();
      store.actions.hideSourcePicker();
    }
  }
  /** `W`, `N` and the group menu's Worktrees: open the view on `repo`, or on
   *  every repo, saying so, when there is none to narrow to. The message has
   *  to hold for every such row: a plain folder, a synthetic header, a bare
   *  repo's worktree, an empty list. */
  function openOnRepo(next: "worktrees" | "start", repo: string | null) {
    if (next === "worktrees") store.actions.showWorktrees(repo);
    else store.actions.showSourcePicker(repo);
    if (!repo) store.actions.showToast("No repo selected, showing all", 3_000);
  }
  function refreshAll() {
    void repoFacts.refresh(true);
    sseClient?.disconnect();
    sseClient?.connect();
  }
  /**
   * The preview keys, for the Worktrees and PRs & issues views (Sessions has its
   * own cases in the main switch): `P` toggles, `Alt+H/L` resizes, `Ctrl+D/U`
   * pages and `Tab` focuses, the same keys meaning the same things in every
   * view. The panels hand them here through `onNavigate` before their own
   * handling.
   */
  function previewKey(event: KeyEvent): boolean {
    if (props.sidebar) return false;
    const key = event.name;
    if (event.ctrl && (key === "d" || key === "u")) {
      if (!previewBox()) return false;
      pagePreview(key === "d" ? 1 : -1);
      return true;
    }
    if (event.meta && (key === "h" || key === "l")) {
      if (!store.state.showPreview) return false;
      store.actions.resizePreview(key === "h" ? 5 : -5);
      return true;
    }
    if (event.ctrl || event.meta) return false;
    if (key === "P" || (key === "p" && event.shift)) {
      store.actions.togglePreview();
      return true;
    }
    // Only with something to scroll: a repo header in Worktrees draws a
    // summary with no body.
    if (key === "tab" && previewBox()) {
      store.actions.enterScrollFocus();
      return true;
    }
    return false;
  }
  /**
   * A focused Worktrees or PRs & issues preview: it has nothing to type into, so
   * focus is a scroll mode. Every key stops here, since the panel under it
   * is disabled while focused (`panelOwnsKeys`).
   */
  function handleFocusedPanelPreviewKey(event: KeyEvent): void {
    const key = event.name;
    const box = previewBox();
    if (key === "tab" || key === "escape") store.actions.exitPreviewFocus();
    else if (event.ctrl && (key === "d" || key === "u"))
      pagePreview(key === "d" ? 1 : -1);
    else if (event.meta && (key === "h" || key === "l"))
      store.actions.resizePreview(key === "h" ? 5 : -5);
    else if (event.ctrl || event.meta) return;
    else if (key === "j" || key === "down") box?.scrollBy(1);
    else if (key === "k" || key === "up") box?.scrollBy(-1);
    else if (key === "G" || (key === "g" && event.shift))
      box?.scrollTo(box.scrollHeight);
    else if (key === "g") box?.scrollTo(0);
    else if (key === "P" || (key === "p" && event.shift))
      store.actions.togglePreview();
  }
  function navigateView(event: KeyEvent, repo: string | null): boolean {
    if (previewKey(event)) {
      event.preventDefault();
      return true;
    }
    const key = event.name;
    const action = actionForKey(event);
    if (
      action?.id === "views" &&
      !event.meta &&
      !event.ctrl &&
      (key === "h" || key === "l")
    ) {
      if (props.sidebar) {
        if (key === "h") {
          store.actions.hideWorktrees();
          store.actions.hideSourcePicker();
        } else if (view() === "worktrees")
          store.actions.showSourcePicker(store.state.scope);
        else store.actions.showWorktrees(store.state.scope);
      } else if (tabs) switchMainView(nextView(view(), key === "h" ? -1 : 1));
    } else if (action?.id === "worktrees") openOnRepo("worktrees", repo);
    else if (action?.id === "start") openOnRepo("start", repo);
    else if (action?.id === "help") store.actions.toggleHelp();
    else if (action?.id === "palette" && !props.sidebar)
      store.actions.openPalette();
    else return false;
    event.preventDefault();
    return true;
  }

  /** A session by id, for the Worktrees preview's session lines. */
  const sessionsById = createMemo(
    () => new Map(store.state.sessions.map((s) => [s.id, s])),
  );
  const sessionById = (id: string) => sessionsById().get(id);

  /** What the open palette lists: the current view's commands, filtered. */
  const paletteMatches = createMemo(() => {
    const open = store.state.palette;
    if (!open) return [];
    return filterPalette(
      paletteCommands(view(), {
        sidebar: props.sidebar,
        reviewable: reviewEnabled,
        tabs,
      }),
      open.query,
    );
  });

  function movePaletteHighlight(delta: number) {
    const matches = paletteMatches();
    if (!matches.length) return;
    const at = paletteActiveIndex(
      matches,
      store.state.palette?.highlight ?? null,
    );
    const next = (at + delta + matches.length) % matches.length;
    store.actions.setPaletteHighlight(matches[next]!.command.id);
  }

  function runActivePaletteCommand() {
    const open = store.state.palette;
    const matches = paletteMatches();
    // Nothing matches: Enter does nothing, so the query can be corrected.
    if (!open || !matches.length) return;
    runPaletteCommand(
      matches[paletteActiveIndex(matches, open.highlight)]!.command.id,
    );
  }

  /**
   * Run a palette row. A keyed command presses its key: the palette closes
   * first, so the replay meets the same routing a typed key does (a panel's
   * own handler included), and it runs on the next microtask, after the
   * Enter that chose it has finished its own dispatch. A palette row can
   * therefore never do anything its key does not. Palette-only commands
   * have no key and run here.
   */
  function runPaletteCommand(id: string) {
    const command = paletteMatches().find((m) => m.command.id === id)?.command;
    store.actions.closePalette();
    if (!command) return;
    const keys = command.keys;
    if (keys) queueMicrotask(() => replayKeys(keys));
    else if (command.id in paletteOnly)
      paletteOnly[command.id as PaletteOnlyId]();
  }

  function replayKeys(keys: string) {
    for (const raw of keySequence(keys)) {
      const parsed = parseKeypress(raw);
      if (parsed) renderer.keyInput.processParsedKey(parsed);
    }
  }

  /** The palette-only commands. A `Record` over every id, so a command added
   *  to `PALETTE_ONLY` without a runner here does not compile. */
  const paletteOnly: Record<PaletteOnlyId, () => void> = {
    "groupBy:project": () => store.actions.setGroupBy("project"),
    "groupBy:cwd": () => store.actions.setGroupBy("cwd"),
    "groupBy:session": () => store.actions.setGroupBy("session"),
    "groupBy:window": () => store.actions.setGroupBy("window"),
    "groupBy:none": () => store.actions.setGroupBy("none"),
    resetGroupName: () => {
      const ctx = getGroupMoveContext(store.selectedFlatItem());
      if (ctx) store.actions.resetGroupName(ctx.groupKey);
      else store.actions.showToast("No group on this row");
    },
    copySessionId: () => void copySessionId(),
    openTranscript: () => void openTranscript(),
  };

  /** The agent's own session id (what `claude --resume` takes), or ccmux's
   *  where the agent has none. */
  async function copySessionId() {
    const session = store.selectedSession();
    if (!session) {
      store.actions.showToast("No session on this row");
      return;
    }
    const id = session.nativeSessionId ?? session.id;
    const result = await copyToClipboard(id, {
      osc52: (payload) => renderer.copyToClipboardOSC52(payload),
    });
    // The toast caps at 40 columns and a UUID alone is 36.
    store.actions.showToast(
      result.ok
        ? `Copied ${truncateMiddle(id, 32)}`
        : "Copy failed: no clipboard available",
      result.ok ? 2_500 : 4_000,
    );
  }

  /**
   * The selected session's last turns in a pager, read through the daemon's
   * transcript endpoint (every built-in agent has a reader) and rendered the
   * way `ccmux last` prints them. A pane capture is not a transcript, so an
   * agent without a readable one gets a toast rather than a screen grab.
   */
  async function openTranscript() {
    const session = store.selectedSession();
    if (!session) {
      store.actions.showToast("No session on this row");
      return;
    }
    try {
      const url = new URL(
        `${getDaemonUrl()}/sessions/${session.id}/transcript`,
      );
      url.searchParams.set("turns", String(MAX_TURNS));
      const response = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
      });
      const data = (await response.json()) as {
        source?: string;
        turns?: { role?: string; text?: string }[];
        error?: string;
      };
      if (!response.ok) {
        store.actions.showToast(
          `No transcript: ${data.error ?? `HTTP ${response.status}`}`,
          4_000,
        );
        return;
      }
      const turns = (data.turns ?? []).map((turn) => ({
        role: turn.role === "user" ? ("user" as const) : ("assistant" as const),
        text: turn.text ?? "",
      }));
      if (data.source !== "transcript" || !turns.some((t) => t.text.trim())) {
        store.actions.showToast("No transcript to open yet", 3_000);
        return;
      }
      const result = await openInPager(
        renderer,
        `${renderTurns(turns)}\n`,
        props.pager,
      );
      if (!result.ok) store.actions.showToast(result.error, 4_000);
    } catch {
      store.actions.showToast("Transcript failed: daemon unreachable", 4_000);
    }
  }

  /** `W` and `N` on the session list: the view on the selected row's repo. */
  function openOnSelection(next: "worktrees" | "start") {
    // A synthetic header (the `needs attention` band, the flat list's `sessions`
    // header) spans repositories, so its first member's repo would be an
    // arbitrary pick.
    const header = store.selectedGroupHeader();
    if (header && isSyntheticGroupKey(header.groupKey)) {
      openOnRepo(next, null);
      return;
    }
    openOnRepo(
      next,
      store.selectedSession()?.mainRepoRoot ??
        store.selectedGroupSessions().find((s) => s.mainRepoRoot)
          ?.mainRepoRoot ??
        null,
    );
  }

  function groupContextMenuWorktrees() {
    const cm = store.state.groupContextMenu;
    if (!cm) return;
    const header = store
      .flatItems()
      .find((item) => item.type === "header" && item.groupKey === cm.groupKey);
    store.actions.hideGroupContextMenu();
    if (
      !header ||
      header.type !== "header" ||
      isSyntheticGroupKey(header.groupKey)
    )
      return;
    // The strip's refusal, said aloud: a menu item that silently did nothing
    // would read as broken, where the strip's tab simply stays put.
    if (viewEntryRefused()) {
      if (store.state.searchMode)
        store.actions.showToast("Esc ends the search first");
      return;
    }
    const repo =
      header.members
        .map((member) => member.session)
        .find((session) => session.mainRepoRoot)?.mainRepoRoot ?? null;
    openOnRepo("worktrees", repo);
  }

  function groupContextMenuToggleCollapse() {
    const cm = store.state.groupContextMenu;
    if (!cm) return;
    store.actions.hideGroupContextMenu();
    store.actions.toggleGroupCollapse(cm.groupKey);
  }

  function contextMenuAttachAgent() {
    const cm = store.state.contextMenu;
    if (!cm) return;
    const session = store.state.sessions.find((s) => s.id === cm.sessionId);
    store.actions.hideContextMenu();
    if (session?.trackingMode === "background") {
      attachBackgroundAgent(session);
    }
  }

  function contextMenuOpenAgentView() {
    const cm = store.state.contextMenu;
    if (!cm) return;
    const session = store.state.sessions.find((s) => s.id === cm.sessionId);
    store.actions.hideContextMenu();
    if (session?.trackingMode === "background") {
      launchBackgroundWindow("Agent view", () => openAgentsWindow(session.cwd));
    }
  }

  function contextMenuFork() {
    const cm = store.state.contextMenu;
    if (!cm) return;
    const session = store.state.sessions.find((s) => s.id === cm.sessionId);
    store.actions.hideContextMenu();
    if (session && canForkSession(session)) openForkDialog(session);
  }

  function contextMenuNewSession() {
    const cm = store.state.contextMenu;
    if (!cm) return;
    const session = store.state.sessions.find((s) => s.id === cm.sessionId);
    store.actions.hideContextMenu();
    if (!session) return;
    // Works for paneless background rows too: their cwd is known, and
    // placement is resolved from the picker's launch pane, not the row's.
    openNewSession({ cwd: sessionCwd(session), agent: session.agentType });
  }

  /**
   * "Move changes to worktree": open the new-session dialog over this row's
   * checkout, in move-changes mode.
   *
   * The mode carries the rest of the prefill (destination locked to a new
   * worktree, the untracked-files choice), so this stays what it always was:
   * the row's cwd and agent, plus the one flag that says what the dialog is
   * for. Name and prompt are left editable, which is the point of routing
   * through the dialog rather than moving on the click.
   */
  function contextMenuMoveChanges() {
    const cm = store.state.contextMenu;
    if (!cm) return;
    const session = store.state.sessions.find((s) => s.id === cm.sessionId);
    store.actions.hideContextMenu();
    if (!session) return;
    openNewSession({
      cwd: sessionCwd(session),
      agent: session.agentType,
      moveChanges: true,
    });
  }

  function groupContextMenuNewSession() {
    const cm = store.state.groupContextMenu;
    if (!cm) return;
    // Through `newSessionContext`, the same resolver the `n` key uses: this
    // path used to take the first member's cwd unconditionally, so a header
    // grouped by tmux session or window answered one way to the keyboard and
    // another to the mouse. Located by the menu's own group key rather than
    // the selection, which SSE re-sorts underneath an open menu.
    const header = store
      .flatItems()
      .find((item) => item.type === "header" && item.groupKey === cm.groupKey);
    store.actions.hideGroupContextMenu();
    openNewSession(newSessionContext(header ?? null));
  }

  function contextMenuReview() {
    const cm = store.state.contextMenu;
    if (!cm) return;
    const session = store.state.sessions.find((s) => s.id === cm.sessionId);
    store.actions.hideContextMenu();
    if (session) reviewSession(session);
  }

  /**
   * Whether the transcript endpoint has any chance of answering for this row.
   *
   * It reads the agent's own transcript and degrades to a capture of the
   * session's pane, so a row with neither is the one case we can rule out from
   * here. Every other row is a question only the daemon can answer, and the
   * toast is where a refusal belongs. Hidden rather than disabled, as
   * everything else in this menu is.
   */
  function canCopyLastResponse(session: EnrichedSession | undefined): boolean {
    if (!session) return false;
    return session.tmuxPane != null || session.logPath != null;
  }

  /**
   * Put `turns` of this session's conversation on the clipboard.
   *
   * Asynchronous by design: the dialog is already closed when this starts, and
   * the toast is the only thing that reports how it went. Blocking the picker
   * on a daemon read would freeze every row over one row's transcript.
   *
   * `turns=1` is exactly one assistant entry (the frozen contract), so the
   * join below is a formality that keeps this honest if the endpoint ever
   * answers with more. Past one, the text is composed by the SAME renderer
   * `ccmux last` prints, so the two surfaces cannot drift into two formats for
   * the same exchange.
   */
  async function copyLastResponse(session: EnrichedSession, turns = 1) {
    store.actions.showToast(
      turns === 1 ? "Copying last response…" : `Copying last ${turns} turns…`,
      10_000,
    );
    try {
      const url = new URL(
        `${getDaemonUrl()}/sessions/${session.id}/transcript`,
      );
      url.searchParams.set("turns", String(turns));
      const response = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
      });
      const data = (await response.json()) as {
        source?: string;
        turns?: { role?: string; text?: string }[];
        truncated?: boolean;
        error?: string;
      };
      if (!response.ok) {
        // The endpoint's own refusals name the reason ("no readable transcript
        // and no tmux pane"); passing one through beats a generic failure.
        store.actions.showToast(
          `Copy failed: ${data.error ?? `HTTP ${response.status}`}`,
          4_000,
        );
        return;
      }
      const received = data.turns ?? [];
      const text =
        turns === 1
          ? received
              .map((turn) => turn.text ?? "")
              .join("\n\n")
              .trim()
          : renderTurns(
              received.map((turn) => ({
                role: turn.role === "user" ? "user" : "assistant",
                text: turn.text ?? "",
              })),
            );
      // Trimmed for the TEST only: a multi-turn payload keeps whatever
      // whitespace the CLI would have printed, byte for byte.
      if (!text.trim()) {
        store.actions.showToast("Nothing to copy: no response yet", 3_000);
        return;
      }
      const result = await copyToClipboard(text, {
        osc52: (payload) => renderer.copyToClipboardOSC52(payload),
      });
      if (!result.ok) {
        store.actions.showToast("Copy failed: no clipboard available", 4_000);
        return;
      }
      // What was copied is not always the whole clean response, and a user who
      // pastes a screen capture into a peer agent should have been told so
      // BEFORE they paste: a size guard dropped content, or there was no
      // transcript to read and this is what the pane happened to be showing.
      // Source wins over the generic flag: a pane capture is ALWAYS
      // truncated (the daemon sets both), and "(pane capture)" is the more
      // informative caveat since it implies incompleteness and names the
      // reason, so it must not be shadowed by the flag it always sets too.
      const caveat =
        data.source === "pane"
          ? " (pane capture)"
          : data.truncated
            ? " (truncated)"
            : "";
      // Short enough to stay on ONE line inside the toast's 40-column cap,
      // caveat and all: the wrap otherwise splits "(pane capture)" across two
      // lines, which is where a caveat stops reading as one.
      store.actions.showToast(
        `Copied ${text.length.toLocaleString()} chars${caveat}`,
        caveat ? 4_000 : 2_500,
      );
    } catch {
      store.actions.showToast("Copy failed: daemon unreachable", 4_000);
    }
  }

  function contextMenuCopyLastResponse() {
    const cm = store.state.contextMenu;
    if (!cm) return;
    const session = store.state.sessions.find((s) => s.id === cm.sessionId);
    store.actions.hideContextMenu();
    if (session) store.actions.openCopyDialog(session.id);
  }

  /** The row the open Copy dialog is copying FROM, or undefined once it has
   *  left the board (an SSE removal under an open dialog). */
  function copyDialogSession(): EnrichedSession | undefined {
    const open = store.state.copyDialog;
    if (!open) return undefined;
    return store.state.sessions.find((s) => s.id === open.sessionId);
  }

  /** Close the Copy dialog and start the copy it was configuring. */
  function commitCopyDialog(): void {
    const open = store.state.copyDialog;
    if (!open) return;
    const session = copyDialogSession();
    store.actions.closeCopyDialog();
    if (!session) {
      store.actions.showToast("The session being copied is gone", 4_000);
      return;
    }
    void copyLastResponse(session, open.turns);
  }

  /**
   * The Copy dialog's key model.
   *
   * It owns the turns selector's keys (`turns-selection.ts`: j/k, the arrows
   * and the digits), Enter and Escape; every other key closes it WITHOUT
   * copying and without acting on the board. That last half is where it parts
   * company with the row menu, whose dismissing key goes on to mean what it
   * always means: the menu is a small popup anchored beside a row, while this
   * is a modal box over the middle of the list, and a `x` that both dismissed
   * it and reached the board would be one keystroke from killing the row it
   * was copying.
   */
  function handleCopyDialogKey(
    event: KeyEvent,
    open: NonNullable<typeof store.state.copyDialog>,
  ): void {
    const key = event.name;
    event.preventDefault();

    const turns = applyTurnsKey(key, open);
    if (turns) {
      store.actions.setCopyDialogTurns(turns.turns, turns.pendingDigit);
      return;
    }
    if (key === "return" || key === "enter") {
      commitCopyDialog();
      return;
    }
    store.actions.closeCopyDialog();
  }

  /**
   * Enter the pick-a-target mode for the row whose menu is open.
   *
   * The item is only ever offered when another session is on the board, so
   * failing here is the race where the last one left between the menu being
   * drawn and this running. It is reported rather than swallowed, since the
   * mode visibly does not open.
   */
  function contextMenuHandoff() {
    const cm = store.state.contextMenu;
    if (!cm) return;
    const session = store.state.sessions.find((s) => s.id === cm.sessionId);
    store.actions.hideContextMenu();
    if (!session) return;
    if (!store.actions.beginHandoffPick(session.id)) {
      store.actions.showToast("No other session in view to hand off to", 3_000);
    }
  }

  /** The session a pick-mode handoff would come FROM, or undefined once it
   *  has left the board (an SSE removal under an open pick). */
  function handoffSource(): EnrichedSession | undefined {
    const pick = store.state.handoffPick;
    if (!pick) return undefined;
    return store.state.sessions.find((s) => s.id === pick.fromSessionId);
  }

  /** How a session is named in the handed-off toast, the Copy dialog's
   *  title, and the pick banner when the source has no pane to point at.
   *  Agent plus project is what tells two rows of the same board apart. */
  function handoffLabel(session: EnrichedSession): string {
    return session.project
      ? `${session.agentType} · ${session.project}`
      : session.agentType;
  }

  /**
   * One end of the Hand off dialog, tokenized the way the session list reads
   * a row: project:branch, agent, pane. The pane matters most where the rest
   * matters least — a same-project handoff differs by nothing else. Falls
   * back to the bare id the dialog still holds when the session has left the
   * board under it (Enter then reports the loss rather than sending).
   */
  function handoffEndpoint(
    session: EnrichedSession | undefined,
    fallbackId: string,
  ): HandoffEndpoint {
    if (!session) {
      return { context: fallbackId, agent: "", agentColor: "", pane: "" };
    }
    const project = session.project || session.id;
    return {
      context: session.gitBranch ? `${project}:${session.gitBranch}` : project,
      agent: getAgentDisplayName(session.agentType),
      agentColor: agentColorFor(session.agentType),
      pane: session.tmuxTarget ?? "",
    };
  }

  /**
   * Hand the source's last response to `to`, and say what the daemon did with
   * it.
   *
   * The three outcomes are the endpoint's, reported as they come: DELIVERED
   * (the target was idle and has the text now), QUEUED (the target was working
   * and gets it when the turn ends, which the row's own badge then shows), and
   * REFUSED. A refusal's reason is passed through verbatim rather than
   * rewritten: the guard stack refuses for reasons the user has to act on (a
   * target with a permission prompt up, a source with no readable transcript),
   * and a house-style summary of one of those is a worse sentence than the one
   * the daemon already wrote.
   *
   * An ambiguity refusal cannot happen here. Both ends are sent as session
   * IDs, which is the resolver's exact tier, so there is never a candidate
   * list to render: the pick IS the disambiguation.
   */
  async function handOffTo(
    from: EnrichedSession,
    to: EnrichedSession,
    turns: number,
    note: string,
  ) {
    const target = handoffLabel(to);
    store.actions.showToast(`Handing off to ${target}…`, 15_000);
    try {
      const response = await fetch(`${getDaemonUrl()}/handoff`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // `turns` is sent even when it is 1 (the endpoint's default), because
        // what this client promises is the count the dialog was showing, not
        // whatever the default becomes. A blank note is OMITTED rather than
        // sent empty: the header drops it either way, and a field that is not
        // there cannot be misread as one that was cleared.
        body: JSON.stringify({
          from: from.id,
          to: to.id,
          turns,
          ...(note.trim() ? { note } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await response.json()) as {
        status?: string;
        chars?: number;
        truncated?: boolean;
        error?: string;
      };
      if (!response.ok) {
        store.actions.showToast(
          `Handoff refused: ${data.error ?? `HTTP ${response.status}`}`,
          8_000,
        );
        return;
      }
      const size = `${(data.chars ?? 0).toLocaleString()} chars${
        data.truncated ? ", truncated" : ""
      }`;
      if (data.status === "queued") {
        store.actions.showToast(
          `Queued for ${target} (${size}); it lands when the turn ends`,
          5_000,
        );
        return;
      }
      store.actions.showToast(`Handed ${size} to ${target}`, 4_000);
    } catch {
      store.actions.showToast("Handoff failed: daemon unreachable", 4_000);
    }
  }

  /**
   * Pick the selected row as the handoff target and open the dialog that says
   * how much to send with it.
   *
   * Nothing is delivered here. Aiming settles WHO, and the dialog settles what
   * they get, which is why the pick mode ends at this point rather than at
   * delivery: one gesture, one Escape to leave it.
   *
   * The two rows the selection can be sitting on that are not a target (a
   * group header, and the source itself) keep the mode open: leaving it on a
   * keypress that was aimed at nothing would cost the user the whole gesture.
   */
  function commitHandoffPick(): void {
    const from = handoffSource();
    if (!from) {
      store.actions.endHandoffPick();
      store.actions.showToast("The session being handed off is gone", 4_000);
      return;
    }
    const to = store.selectedSession();
    if (!to) return;
    if (to.id === from.id) {
      store.actions.showToast("A session cannot hand off to itself", 3_000);
      return;
    }
    store.actions.openHandoffDialog(from.id, to.id);
  }

  /**
   * End a pick whose gesture has lost its meaning under it, and say why.
   *
   * Both reasons arrive as an SSE update with no keypress behind them: the
   * source leaving the board (killed from a pane, or closed elsewhere), and
   * the last row that was not the source leaving it. The banner naming the
   * source disappears with the row either way, while the mode itself would
   * stay armed and go on swallowing every key until the next Enter or Escape,
   * which reads as a hung picker. Ending it here is what hands the list back
   * to the keyboard; the toast is what explains a mode that closed itself.
   */
  createEffect(() => {
    const pick = store.state.handoffPick;
    if (!pick) return;
    if (!store.state.sessions.some((s) => s.id === pick.fromSessionId)) {
      store.actions.endHandoffPick();
      store.actions.showToast("The session being handed off is gone", 4_000);
      return;
    }
    // Measured over the VISIBLE rows, the same list the pick was opened
    // against: a target the board is not showing is not one the user can aim
    // at, so a mode with none left is the dead end `beginHandoffPick` refuses
    // to open in the first place.
    const hasTarget = store
      .flatItems()
      .some(
        (item) =>
          item.type === "session" &&
          item.filteredSession.session.id !== pick.fromSessionId,
      );
    if (hasTarget) return;
    store.actions.endHandoffPick();
    store.actions.showToast("No other session left to hand off to", 4_000);
  });

  /** An end of the open Hand off dialog, or undefined once that row has left
   *  the board (an SSE removal under an open dialog). */
  function handoffDialogSession(
    end: "fromSessionId" | "toSessionId",
  ): EnrichedSession | undefined {
    const open = store.state.handoffDialog;
    if (!open) return undefined;
    return store.state.sessions.find((s) => s.id === open[end]);
  }

  /** Close the Hand off dialog and send what it was configuring. */
  function commitHandoffDialog(): void {
    const open = store.state.handoffDialog;
    if (!open) return;
    const from = handoffDialogSession("fromSessionId");
    const to = handoffDialogSession("toSessionId");
    store.actions.closeHandoffDialog();
    // Either end can leave the board while the dialog is up. Reported rather
    // than sent by id anyway: the daemon would refuse it, and this says which
    // half of the gesture is gone before a round trip does.
    if (!from) {
      store.actions.showToast("The session being handed off is gone", 4_000);
      return;
    }
    if (!to) {
      store.actions.showToast("The session being handed off to is gone", 4_000);
      return;
    }
    void handOffTo(from, to, open.turns, open.note);
  }

  /**
   * The Hand off dialog's key model.
   *
   * Escape cancels the WHOLE handoff (the pick mode is already over by the
   * time this is open, so one Escape leaves the gesture entirely) and Enter
   * sends from either row, so the fast path stays the pick plus Enter. Tab is
   * the only field switch: the turns row binds the arrows to the count, the
   * same way the Copy dialog does, and rebinding them here would make two
   * identical-looking rows answer the same key differently. From the note the
   * keys an input does not consume (down/up, ctrl-n/ctrl-p) move as well,
   * exactly as they do in the new-session dialog's text fields.
   *
   * While the note has focus every remaining key is the input's, `j` and `3`
   * included; while the turns row has focus every unclaimed key is SWALLOWED
   * rather than dismissing the dialog (the Copy dialog's rule), because a
   * stray key next to a text field is far more likely to be someone starting
   * to type their note on the wrong row than someone asking to leave.
   */
  function handleHandoffDialogKey(
    event: KeyEvent,
    open: NonNullable<typeof store.state.handoffDialog>,
  ): void {
    const key = event.name;

    if (key === "escape") {
      store.actions.closeHandoffDialog();
      event.preventDefault();
      return;
    }
    if (key === "return" || key === "enter") {
      commitHandoffDialog();
      event.preventDefault();
      return;
    }
    if (key === "tab" || key === "backtab") {
      store.actions.toggleHandoffDialogField();
      event.preventDefault();
      return;
    }

    if (open.field === "note") {
      if (key === "down" || (key === "n" && event.ctrl)) {
        store.actions.setHandoffDialogField("turns");
        event.preventDefault();
      } else if (key === "up" || (key === "p" && event.ctrl)) {
        store.actions.setHandoffDialogField("turns");
        event.preventDefault();
      }
      // Everything else belongs to the input, which needs the key left alone.
      return;
    }

    const turns = applyTurnsKey(key, open);
    if (turns) {
      store.actions.setHandoffDialogTurns(turns.turns, turns.pendingDigit);
    }
    event.preventDefault();
  }

  function sessionMenuItems(): ContextMenuItem[] {
    // Paneless background rows get the launch actions (per-agent attach + the
    // global agent view) plus Kill, which stops the worker through the agent's
    // own supervisor CLI. Restart stays out: it is a pane-session concept that
    // does not apply.
    const cm = store.state.contextMenu;
    const session = cm
      ? store.state.sessions.find((s) => s.id === cm.sessionId)
      : undefined;
    const reviewItem: ContextMenuItem[] = reviewEnabled
      ? [
          {
            id: "review",
            label: "Review diff",
            hint: "d",
            color: theme.text,
            action: contextMenuReview,
          },
        ]
      : [];
    const copyItem: ContextMenuItem[] = canCopyLastResponse(session)
      ? [
          {
            // The id stays what it always was: it is identity, not copy, and
            // the keyboard highlight is stored as one (see `ContextMenuItem`).
            id: "copy-last-response",
            // The action it opens asks HOW MUCH to copy, so the item is the
            // verb alone; the dialog says the rest in full sentences it has
            // the width for.
            label: "Copy",
            hint: "y",
            color: theme.text,
            action: contextMenuCopyLastResponse,
          },
        ]
      : [];
    // Offered on every row that has somewhere to hand off TO, which is the
    // only half of the question this side can answer. Whether the SOURCE can
    // be read at all is the daemon's (nine readers, two of which find their
    // transcript from the cwd with no `logPath` on the row to check), so a
    // source it refuses is reported in the toast rather than guessed at here.
    const handoffItem: ContextMenuItem[] =
      session && store.state.sessions.some((s) => s.id !== session.id)
        ? [
            {
              id: "handoff-to",
              label: "Hand off",
              // Menu-local (`key`), unlike its neighbours' hints: on the
              // list itself `h` collapses a group.
              hint: "h",
              key: "h",
              color: theme.text,
              action: contextMenuHandoff,
            },
          ]
        : [];
    const newSessionItem: ContextMenuItem = {
      id: "new-session",
      label: "New session",
      hint: "n",
      color: theme.text,
      action: contextMenuNewSession,
    };
    const killItem: ContextMenuItem = {
      id: "kill",
      label: "Kill",
      hint: "x",
      color: theme.red,
      action: () => contextMenuConfirm("kill"),
    };
    if (session?.trackingMode === "background") {
      return [
        {
          id: "attach-agent",
          label: "Attach agent",
          hint: "enter",
          color: theme.green,
          action: contextMenuAttachAgent,
        },
        {
          id: "agent-view",
          label: "Open agent view",
          hint: "",
          color: theme.text,
          action: contextMenuOpenAgentView,
        },
        newSessionItem,
        ...reviewItem,
        ...copyItem,
        ...handoffItem,
        // Last here too: the destructive action is the one that must never
        // slide under a pointer (or a highlight) reaching for something else,
        // and the bottom is the only position nothing can be appended below.
        killItem,
      ];
    }
    // Only once the daemon has confirmed this row has uncommitted work.
    // Absent while unknown, and absent when clean: an item that offers to
    // move nothing, or that refuses on click, is the "reads as broken"
    // outcome hide-don't-disable exists to avoid.
    const dirty = menuDirty();
    const moveChangesItem: ContextMenuItem[] =
      session && dirty?.sessionId === session.id && dirty.dirty
        ? [
            {
              id: "move-changes",
              // Must fit ContextMenu's fixed 22-col box on ONE line: the
              // component computes its height as `items.length + 2`, so a
              // label that wraps renders two rows and silently breaks the
              // height (and therefore the clamping) for the whole menu. The
              // full phrase lives in the dialog this opens.
              label: "Move changes",
              hint: "",
              color: theme.text,
              action: contextMenuMoveChanges,
            },
          ]
        : [];
    // Hidden rather than disabled when the agent or the row can't be forked:
    // an item that is only ever there for Claude rows with hooks installed
    // would otherwise read as broken on every other row. Where the fork can
    // GO is the dialog's question, not this item's — a row outside a
    // repository still forks, just with nowhere to put a worktree.
    const forkItem: ContextMenuItem[] = canForkSession(session)
      ? [
          {
            id: "fork",
            label: "Fork",
            hint: "F",
            color: theme.text,
            action: contextMenuFork,
          },
        ]
      : [];
    // Ordered by what the actions DO, not by when they arrive: the things
    // that start something (attach, spawn, fork), then the things that read
    // (review the diff, copy the last response, hand that response to another
    // session), then the ones that move work about, and the two that end a
    // session last — Kill at the bottom, where a destructive action is hardest
    // to hit by accident.
    //
    // Two of these come and go under an open menu. "Move changes" appears
    // when the dirty check answers, and Fork disappears on an SSE update that
    // drops `nativeSessionId`. Neither is last any more, so each shifts the
    // rows below it. The keyboard highlight is stored as an item ID so it
    // follows the same action through that shift; once the pointer enters a
    // row, ContextMenu freezes the rendered list instead, because a pointer
    // addresses a screen coordinate and must never find a different action
    // there on mouse-down.
    return [
      {
        id: "attach",
        label: "Attach",
        hint: "enter",
        color: theme.green,
        action: contextMenuAttach,
      },
      newSessionItem,
      ...forkItem,
      ...reviewItem,
      ...copyItem,
      ...handoffItem,
      ...moveChangesItem,
      {
        id: "restart",
        label: "Restart",
        hint: "r",
        color: theme.text,
        action: () => contextMenuConfirm("restart"),
      },
      killItem,
    ];
  }

  /**
   * Rows the row menu holds for the "Move changes" item that may still
   * arrive. See `ContextMenu`'s `reservedRows`: this is what keeps a
   * bottom-clamped menu from sliding up as the dirty answer lands.
   *
   * About the BOX, not the item's own position, which is why it still reads
   * the same way now that the item lands mid-list rather than at the end: the
   * menu grows by one row whichever slot the row goes into, and a menu
   * clamped against the bottom edge grows upward — moving every row it
   * already had.
   *
   * Held from the moment the menu opens until it closes, and released only
   * once the item is actually IN the list — a menu that never gets the item
   * keeps the row of air, because taking it back moves the menu just as
   * surely as growing into it would.
   */
  function sessionMenuReservedRows(): number {
    const cm = store.state.contextMenu;
    const session = cm
      ? store.state.sessions.find((s) => s.id === cm.sessionId)
      : undefined;
    // Background rows never offer the move, so they have nothing to hold.
    if (!session || session.trackingMode === "background") return 0;
    const dirty = menuDirty();
    const shown = dirty?.sessionId === session.id && dirty.dirty;
    return shown ? 0 : 1;
  }

  function groupMenuItems(): ContextMenuItem[] {
    const cm = store.state.groupContextMenu;
    const isCollapsed = cm ? store.collapsedGroups().has(cm.groupKey) : false;
    return [
      {
        // One id for both labels: it is one action whose name reflects the
        // group's current state, and a highlight must not drop off it because
        // the group collapsed underneath.
        id: "collapse",
        label: isCollapsed ? "Expand" : "Collapse",
        hint: "enter",
        color: theme.text,
        action: groupContextMenuToggleCollapse,
      },
      {
        id: "new-session",
        label: "New session",
        hint: "n",
        color: theme.text,
        action: groupContextMenuNewSession,
      },
      {
        id: "rename",
        label: "Rename group",
        hint: "e",
        color: theme.text,
        action: groupContextMenuRename,
      },
      // Only where there is a name to undo; it splits a merged group back.
      ...(cm && store.groupHasAlias(cm.groupKey)
        ? [
            {
              id: "reset-name",
              label: "Reset name",
              hint: "",
              color: theme.text,
              action: groupContextMenuResetName,
            },
          ]
        : []),
      {
        id: "pin-top",
        label: "Pin to top",
        hint: "<",
        color: theme.text,
        action: () => groupContextMenuPin("top"),
      },
      {
        id: "pin-bottom",
        label: "Pin to bottom",
        hint: ">",
        color: theme.text,
        action: () => groupContextMenuPin("bottom"),
      },
      {
        id: "worktrees",
        label: "Worktrees",
        hint: "W",
        color: theme.text,
        action: groupContextMenuWorktrees,
      },
      {
        id: "kill-group",
        label: "Kill group",
        // Menu-local (`key`): on the list `x` kills the marked sessions when
        // any are marked, which may sit in another group, so the fall-through
        // could disagree with clicking this item. (`X` kills all in view.)
        hint: "x",
        key: "x",
        color: theme.red,
        action: groupContextMenuKill,
      },
    ];
  }

  /** The confirm dialog's label for a bulk target list: each row's pane,
   *  or its project when it has none. */
  function bulkTargetsLabel(sessions: EnrichedSession[]): string {
    return sessions
      .map((s) => s.tmuxTarget ?? s.tmuxPane ?? s.project)
      .join(", ");
  }

  /**
   * Restart one session by id, the way `killOrCancelSession` kills one:
   * the daemon call carries its own failure toast instead of floating a
   * rejected promise. A one-shot invoke has no meaningful restart, so its
   * row cancels instead (see `restartActionPath`).
   */
  function restartSession(id: string) {
    const session = store.state.sessions.find((s) => s.id === id);
    const path = session
      ? restartActionPath(session)
      : `/sessions/${id}/restart`;
    fetch(`${getDaemonUrl()}${path}`, { method: "POST" })
      .then(async (response) => {
        if (response.ok) return;
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        store.actions.showToast(
          `Restart failed: ${body?.error ?? response.statusText}`,
        );
      })
      .catch((err: unknown) => {
        store.actions.showToast(`Restart failed: ${errText(err)}`);
      });
  }

  /**
   * `i`: stop the turn each target is running, through the daemon's
   * `POST /sessions/:id/interrupt`, which types the agent's own interrupt
   * keys into its pane (Escape for most, Escape twice for OpenCode, Ctrl+C
   * for Cursor and Copilot). No confirmation: it stops a run, it ends
   * nothing.
   *
   * Rows that cannot or need not be interrupted are left out up front and
   * counted in the one toast the press ends in (see `interruptSkipReason`).
   * A double-tap is the daemon's to refuse: it tags each interrupted
   * session, and its 429 reads here as "just sent". `ensureSameServer()`
   * runs before anything is sent, as on every path that acts on a pane by
   * its `%N` id.
   */
  function interruptSessions(targets: readonly EnrichedSession[]): void {
    const skips: InterruptSkip[] = [];
    const toSend: EnrichedSession[] = [];
    for (const session of targets) {
      const reason = interruptSkipReason(session);
      if (reason) skips.push(reason);
      else toSend.push(session);
    }
    if (toSend.length === 0) {
      store.actions.showToast(interruptToast(0, skips), 3_000);
      return;
    }
    if (!ensureSameServer()) return;

    void Promise.all(
      toSend.map(async (session): Promise<string | null> => {
        try {
          const response = await fetch(
            `${getDaemonUrl()}/sessions/${session.id}/interrupt`,
            { method: "POST" },
          );
          if (response.ok) return null;
          const body = (await response.json().catch(() => null)) as {
            error?: string;
            reason?: string;
          } | null;
          skips.push(interruptSkipFromRefusal(body?.reason));
          return body?.error ?? response.statusText;
        } catch (err: unknown) {
          skips.push("failed");
          return errText(err);
        }
      }),
    ).then((errors) => {
      const sent = errors.filter((error) => error === null).length;
      // The one row's own words beat "1 failed" when that is all there was.
      const lone = targets.length === 1 && skips[0] === "failed";
      store.actions.showToast(
        lone ? `Interrupt failed: ${errors[0]}` : interruptToast(sent, skips),
        sent === targets.length ? 2_000 : 3_000,
      );
    });
  }

  /** Kill a normal session, but cancel an invoke-driven row cleanly
   *  (see killActionPath). A non-OK response (e.g. the daemon refusing to
   *  kill a background row with no stop command) surfaces via the same
   *  action-result toast as the other failure paths above, rather than
   *  silently dropping the failure. */
  function killOrCancelSession(id: string) {
    const session = store.state.sessions.find((s) => s.id === id);
    const path = session ? killActionPath(session) : `/sessions/${id}/kill`;
    fetch(`${getDaemonUrl()}${path}`, { method: "POST" })
      .then(async (response) => {
        if (response.ok) {
          // Every other row dies with its pane, which is feedback enough. A
          // background row is removed only once the supervisor drops it from
          // the roster, so without this `x` reads as having done nothing and
          // invites a retry.
          if (session?.trackingMode === "background") {
            store.actions.showToast("Stopping agent...");
          }
          return;
        }
        const body = (await response.json().catch(() => null)) as {
          error?: string;
        } | null;
        store.actions.showToast(
          `Kill failed: ${body?.error ?? response.statusText}`,
        );
      })
      .catch((err: unknown) => {
        store.actions.showToast(`Kill failed: ${errText(err)}`);
      });
  }

  // --- New session dialog (issue #65) ---

  /** Spawnable agents from the daemon; null until `/agents` answers. */
  const [spawnableAgents, setSpawnableAgents] = createSignal<
    SpawnableAgent[] | null
  >(null);
  const [agentsError, setAgentsError] = createSignal<string | null>(null);
  /** In-flight `/agents` fetch, so opening the dialog twice in quick
   *  succession doesn't issue two. Cleared when it settles, so each open
   *  refreshes — a days-old sidebar would otherwise never notice an agent
   *  installed since it started. */
  let agentsInFlight: Promise<void> | null = null;
  /** Drops a second Enter while a spawn is in flight, which would otherwise
   *  open two panes for one intent. */
  let spawnInFlight = false;

  /**
   * The pane to place the new session against. The sidebar must never target
   * its own rail (it persists, and splitting it halves the strip); an inline
   * picker must target exactly its own pane, because it vacates it on spawn
   * and anything else halves a bystander's pane instead.
   */
  const resolveSpawnPane = (): Promise<string | null> =>
    resolveLaunchPane({ excludeSelf: props.sidebar === true }).catch(
      () => null,
    );

  /**
   * Where the picker itself was launched from. `bin/ccmux` cds into the
   * package root for module resolution and carries the real invocation
   * directory in `CCMUX_CALLER_PWD`, so `process.cwd()` alone would start
   * every agent inside the ccmux install (same restoration as
   * `commands/spawn.ts`).
   */
  const pickerCwd = (): string => process.env.CCMUX_CALLER_PWD ?? process.cwd();

  /**
   * Refresh the agent list. Called on every dialog open, and kept off the
   * launch path: the picker is startup-sensitive and most launches never
   * open the dialog. Re-fetching per open is what lets a long-lived sidebar
   * pick up an agent installed since it started.
   */
  function ensureSpawnableAgents(): void {
    if (agentsInFlight) return;
    // Back to "loading" rather than leaving the previous error on screen: a
    // retry that still shows the old red line reads as not having retried.
    if (agentsError() !== null) {
      batch(() => {
        setAgentsError(null);
        setSpawnableAgents(null);
      });
    }
    agentsInFlight = fetch(`${getDaemonUrl()}/agents`)
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as {
          agents?: SpawnableAgent[];
          error?: string;
        } | null;
        if (!response.ok) {
          // The daemon is machine-wide and long-lived, so "new client, old
          // daemon" is the likeliest failure right after an upgrade — and
          // it presents as a 404, since `/agents` simply isn't routed yet.
          // A bare "HTTP 404" in the Agent field just looks broken, so name
          // the cause and the one-line fix (the same restart requirement
          // docs/architecture.md states for config-added agents).
          if (response.status === 404) {
            throw new Error(STALE_DAEMON_HINT);
          }
          throw new Error(body?.error ?? `HTTP ${response.status}`);
        }
        batch(() => {
          setAgentsError(null);
          setSpawnableAgents(body?.agents ?? []);
        });
      })
      .catch((err: unknown) => {
        // A daemon restarted mid-session must not leave the dialog
        // permanently empty, and the next open retries.
        batch(() => {
          setAgentsError(errText(err));
          setSpawnableAgents([]);
        });
      })
      .finally(() => {
        agentsInFlight = null;
      });
  }

  /**
   * The context a dialog opened over `item` inherits.
   *
   * cwd is derived, never asked: a session row means that session's
   * directory, a group header means the directory the group stands for, and
   * no selection at all falls back to where the picker was launched.
   *
   * A header only stands for a directory under a directory-shaped grouping.
   * Grouped by tmux session or window, its members can span unrelated
   * repositories, so the first member's cwd would be an arbitrary pick —
   * the picker's own directory is at least a defensible default.
   *
   * Every entry point (the `n` key, both context menus) routes through here,
   * so key and mouse cannot answer the same question differently.
   */
  function newSessionContext(item: FlatItem | null): {
    cwd: string;
    agent?: string;
  } {
    if (item?.type === "session") {
      const session = item.filteredSession.session;
      return { cwd: sessionCwd(session), agent: session.agentType };
    }
    if (
      item?.type === "header" &&
      !isSyntheticGroupKey(item.groupKey) &&
      GROUPINGS_BY_DIRECTORY.has(store.state.groupBy)
    ) {
      const members = item.members.map((member) => member.session);
      // A project group is repo-level: it holds the main checkout AND every
      // worktree hanging off it, and members are sorted by status then
      // activity, so `members[0]` is an arbitrary sibling worktree that can
      // change between two opens. The repo root is the directory the group
      // stands for, but only when the group PROVES it, which takes two
      // conditions:
      //
      // - Unanimous. The group key is a repo NAME (a basename), so ~/work/api
      //   and ~/oss/api share one group; picking whichever member carried a
      //   root would answer with one of two unrelated repositories depending
      //   on the sort.
      // - Not the home directory. A literal ~/.git (dotfiles initialized in
      //   $HOME) resolves every member's `mainRepoRoot` to $HOME while the
      //   group is labelled after a subdirectory, so "agreement" there means
      //   opening at the top of the user's home.
      //
      // Anything else falls back to a member's own cwd, which is at least a
      // directory one of the sessions is really in. `cwd` grouping keys off
      // the directory itself, so it always takes the member's.
      if (store.state.groupBy === "project") {
        const roots = new Set(
          members
            .map((member) => member.mainRepoRoot)
            .filter((root): root is string => Boolean(root)),
        );
        const [repoRoot] = roots;
        if (roots.size === 1 && repoRoot && repoRoot !== resolvedHomeDir()) {
          return { cwd: repoRoot };
        }
      }
      const first = members[0];
      if (first) return { cwd: sessionCwd(first) };
    }
    return { cwd: pickerCwd() };
  }

  function openNewSession(context: {
    cwd: string;
    agent?: string;
    moveChanges?: boolean;
    fork?: NewSessionFork;
    /** Start in this worktree, which is already on disk (issue #102). The
     *  Worktrees panel's own entry point; it is the working directory too, so
     *  `cwd` may simply repeat it. */
    existingWorktree?: string;
    /** Cut a worktree from this pull request's head (issue #151). The
     *  Worktrees panel's Enter on a PR row that is not checked out here. */
    pr?: NewSessionPR;
    /** Cut a worktree for this issue (issue #151). The source picker's Enter
     *  on an issue row that has no worktree yet. */
    issue?: NewSessionIssue;
    /** Origin marker set ONLY by the source picker's Enter: a cancel of this
     *  dialog returns to the picker with its filter and cursor intact. */
    returnToSources?: SourcesReturn;
    /** Origin marker set ONLY by the Worktrees panel (Enter, `n`): a cancel
     *  of this dialog returns to the panel, cursor on `cursor`, on the
     *  scope the panel showed (`scope`, null for all repos). */
    returnToWorktrees?: {
      scope: string | null;
      cursor: string;
    };
  }): void {
    // Mirrors `reviewSession`: refuse at the point of intent rather than
    // opening a dialog with a blank Directory row whose Enter round-trips
    // to a 400 from the daemon. A FORK is exempt: it sends no cwd at all (the
    // daemon reads the source's), so a row whose directory never reached this
    // client is still perfectly forkable, and refusing would break the `F`
    // key on it for the sake of one blank row.
    if (!context.cwd && !context.fork) {
      store.actions.showToast("Can't start here: no working directory");
      return;
    }
    // Fork mode inherits its agent from the source session and neither draws
    // nor submits the Agent field. Keep the per-open refresh for every mode
    // that actually offers that field, but do not pay for preferences/PATH
    // resolution on a fork dialog that cannot consume the answer.
    if (!context.fork) ensureSpawnableAgents();
    newSessionDialogSequence += 1;
    store.actions.openNewSessionDialog({
      cwd: context.cwd,
      // The row's own agent, else whatever was spawned last (persisted, so
      // it survives the one-shot picker exiting), else the first listed.
      agent:
        context.agent ??
        store.state.lastSpawnAgent ??
        spawnableAgents()?.[0]?.name ??
        "claude",
      moveChanges: context.moveChanges,
      fork: context.fork,
      existingWorktree: context.existingWorktree,
      pr: context.pr,
      issue: context.issue,
      returnToSources: context.returnToSources,
      returnToWorktrees: context.returnToWorktrees,
    });
  }

  /**
   * Escape/cancel on the new-session dialog. A dialog the Worktrees panel or
   * the source picker opened returns there with the cursor back on its row
   * (and, for the picker, its filter still applied); every other origin (n,
   * the row menus) just closes, and SUBMIT never comes back here at all,
   * because a successful spawn hands the board to the new session.
   */
  function cancelNewSession(): void {
    // The picker is checked first only because a draft can carry at most one
    // of the two: the dialog is opened by one surface, and each writes its
    // own marker. Ordering here is belt and braces, not a precedence rule.
    const sources = store.state.newSession?.returnToSources ?? null;
    const marker = store.state.newSession?.returnToWorktrees ?? null;
    store.actions.closeNewSessionDialog();
    // The view that opened the dialog stayed up behind it, so its row, scope
    // and filter are all still there: closing the dialog IS the return. The
    // markers below are the fallback for an origin that is no longer open.
    if (sources && store.state.sourcePicker) return;
    if (marker && store.state.worktrees) return;
    if (sources) {
      store.actions.showSourcePicker(
        sources.repo,
        sourcesReopenOptions(sources),
      );
      return;
    }
    if (marker) {
      store.actions.showWorktrees(marker.scope, {
        initialCursor: marker.cursor,
        isReturn: true,
      });
    }
  }

  // The dialog opens before `/agents` answers, and the row's own agent may
  // not even be spawnable here (detected by pane scanning, absent from
  // PATH). Reconcile once the list lands rather than leaving a draft that
  // would 400 on Enter.
  createEffect(() => {
    const list = spawnableAgents();
    const draft = store.state.newSession;
    if (!list || list.length === 0 || !draft) return;
    // Except in fork mode, where the agent is the SOURCE's and the request
    // never carries one. Reconciling there would rewrite the draft to name a
    // different agent than the session actually running — invisibly, since
    // the mode has no agent row.
    if (draft.fork) return;
    if (list.some((agent) => agent.name === draft.agent)) return;
    store.actions.setNewSessionAgent(list[0]!.name);
  });

  /**
   * The shared option accessor (`newSessionOptions`) with this surface's own
   * context filled in: the draft, the fetched agent list, and the same
   * height floor the dialog sizes itself against — below it the fields are
   * not on screen, and a number key must not act on choices nobody can see.
   */
  function optionFieldFor(
    field: NewSessionField,
  ): ReturnType<typeof newSessionOptions> {
    const draft = store.state.newSession;
    if (!draft) return null;
    return newSessionOptions(field, {
      draft,
      agents: spawnableAgents(),
      tooShort:
        appDims().height <
        newSessionFloorRows({
          moveChanges: draft.moveChanges,
          fork: draft.fork !== null,
          namesAWorktree: namesAWorktree(draft),
          existingWorktree: draft.existingWorktree !== null,
          pr: draft.pr !== null,
          issue: draft.issue !== null,
        }),
    });
  }

  /** `optionFieldFor` at the focused field, which is what the collapsed-mode
   *  keys act on. */
  function focusedOptionField(): ReturnType<typeof optionFieldFor> {
    const draft = store.state.newSession;
    return draft ? optionFieldFor(draft.field) : null;
  }

  /** Which key set the dialog is listening to, for the Footer's hint line —
   *  the same accessor the keys read, so the copy can never promise a key
   *  the routing would refuse. */
  const newSessionOptionMode = createMemo<"focused" | "dropdown" | undefined>(
    () => {
      const draft = store.state.newSession;
      if (!draft) return undefined;
      if (draft.dropdown) return "dropdown";
      return focusedOptionField() ? "focused" : undefined;
    },
  );

  /**
   * Commit `field`'s option at `index` and close its dropdown: the ONE write
   * path — the confirm keys, both 1-9 arms, the overlay's row clicks, and
   * the button row's confirm all funnel here. An index off the list commits
   * nothing and leaves any open dropdown up, so a `9` in a three-option list
   * stays a no-op.
   */
  function commitDropdown(field: NewSessionField, index: number): void {
    const resolved = optionFieldFor(field);
    const option = resolved?.options[index];
    if (!option) return;
    store.actions.setNewSessionOption(field, option.value);
    store.actions.closeNewSessionDropdown();
  }

  /** Clamped, not wrapping: in a three-item list, `k` teleporting to the
   *  bottom reads as a misfire rather than a nicety. */
  function moveNewSessionOption(delta: number): void {
    const draft = store.state.newSession;
    const resolved = focusedOptionField();
    if (!draft || !resolved) return;
    const next = Math.min(
      Math.max(resolved.selectedIndex + delta, 0),
      resolved.options.length - 1,
    );
    commitDropdown(draft.field, next);
  }

  /**
   * What to do once the current notice has been read — the picker's handover
   * to a pane that already exists, held back so the message is not carried
   * off screen by the exit it precedes. Null when the notice reports
   * something that has no next step.
   */
  let afterNotice: (() => void) | null = null;

  /** Acknowledge whatever the notice was reporting, then do what it was
   *  holding up. */
  function dismissNotice(): void {
    activationToken++;
    const next = afterNotice;
    afterNotice = null;
    store.actions.dismissNotice();
    next?.();
  }

  /**
   * What `POST /spawn` answers with, success or failure.
   *
   * One shape for both, because the halves overlap: a spawn that failed AFTER
   * relocating the changes carries the same `move` report a successful one
   * does, and it is the only place that says the user's work has left their
   * checkout. `stashSha`/`sourceRestored` describe a move that was refused
   * before that point. Every field is optional — an older daemon answers
   * without any of them (see the stale-daemon check in `reportMove`).
   */
  interface SpawnBody {
    paneId?: string;
    error?: string;
    worktree?: { name?: string };
    stashSha?: string;
    sourceRestored?: boolean;
    move?: MoveReport;
  }

  /**
   * The name a worktree-bound draft will travel under, or "" for an untouched
   * field. Settled by the daemon's own slug rule so that what the row showed
   * is what gets created.
   *
   * Empty is not "no name": it is the DERIVED state, which the daemon numbers
   * past a collision instead of opening what is already there. Only a typed
   * name travels.
   */
  function draftWorktreeName(draft: NewSessionDraft): string {
    return draft.worktreeName !== null ? slugify(draft.worktreeName) : "";
  }

  /**
   * A name was typed and nothing survives the slug rule (punctuation, a
   * non-Latin script). Refused rather than derived: the field would still be
   * showing the user's text while the worktree got a name they never chose.
   * The rule is named, because "why not" is the next question and the answer
   * is not guessable from the refusal.
   */
  function refuseUnslugifiableName(draft: NewSessionDraft): boolean {
    if (draft.worktreeName === null || draft.worktreeName.trim() === "") {
      return false;
    }
    if (draftWorktreeName(draft)) return false;
    store.actions.showToast(
      "A worktree name needs letters or numbers; clear the field to derive one",
      4000,
    );
    return true;
  }

  /**
   * Continue the dialog's source session (issue #70): the same conversation,
   * in the checkout it is already in or in a worktree of its own.
   *
   * Split from the spawn path rather than folded into it, because almost none
   * of that path applies: there is no agent to resolve, no prompt to check
   * against one, no cwd (the daemon reads the source's), and no last-agent to
   * remember. What it shares is the DIALOG — the same placement semantics and
   * the same derived-vs-explicit name.
   *
   * The one-at-a-time guard is the whole reason a landed fork is not simply
   * left to the daemon: one conversation must not become two panes because
   * Enter was pressed twice.
   */
  async function submitFork(draft: NewSessionDraft): Promise<void> {
    const fork = draft.fork;
    if (!fork) return;
    const toWorktree = draft.destination === "worktree";
    if (toWorktree && refuseUnslugifiableName(draft)) return;
    // Placement carries a `%N` from OUR tmux server; see `submitNewSession`.
    if (!ensureSameServer()) return;
    if (forkInFlight) {
      // Say so rather than dropping it silently, which is indistinguishable
      // from a dead key.
      store.actions.showToast("Fork already in progress");
      return;
    }
    forkInFlight = true;
    const dialogSequence = newSessionDialogSequence;
    const worktreeName = draftWorktreeName(draft);
    try {
      const placement = await forkPlacement(draft, fork);
      const response = await fetch(`${getDaemonUrl()}/spawn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fork: fork.sessionId,
          ...placement,
          // The jump below is this component's own exit path; letting the
          // daemon switch too would race it.
          detach: true,
          // Present even when empty, and absent entirely otherwise: the object
          // is what asks for a worktree at all, so a fork staying in the
          // source's checkout must not send one. Named only when one was
          // typed — left out, the daemon derives `<branch>-fork` from the
          // source checkout's own HEAD and numbers it past a collision, which
          // is what an untouched row asked for. Sent, it means that worktree
          // specifically, and an existing one of that name is opened rather
          // than sidestepped.
          worktree: toWorktree
            ? worktreeName
              ? { name: worktreeName }
              : {}
            : undefined,
        }),
        signal: AbortSignal.timeout(FORK_TIMEOUT_MS),
      });
      const body = (await response
        .json()
        .catch(() => null)) as SpawnBody | null;
      if (!response.ok || !body?.paneId) {
        // The dialog stays open: every refusal here (that name is taken, the
        // source is gone) is something to fix in the field still on screen.
        store.actions.showToast(
          `Fork failed: ${body?.error ?? response.statusText}`,
          4000,
        );
        return;
      }
      // The request may have outlived its dialog. An explicit dismissal or a
      // replacement draft means the user no longer wants this completion to
      // take over the picker, so neither close NOR navigate from stale work.
      const ownsDialog =
        newSessionDialogSequence === dialogSequence &&
        store.state.newSession?.fork?.sessionId === fork.sessionId;
      if (ownsDialog) {
        store.actions.closeNewSessionDialog();
      }
      // The daemon's name, not the row's preview: a derived name that collided
      // came back numbered.
      const created = body.worktree?.name;
      if (props.sidebar) {
        // The dialog's own convention, which an ordinary spawn from the rail
        // already follows: the sidebar is a board you watch, not a place you
        // launch from and leave. The toast is then the only account there is
        // of where the fork landed, so it says so even unnamed.
        store.actions.showToast(
          created
            ? `Forked into ${created}`
            : toWorktree
              ? "Forked into a new worktree"
              : "Forked in this checkout",
        );
        return;
      }
      if (!ownsDialog) {
        store.actions.showToast(
          created
            ? `Forked into ${created}`
            : toWorktree
              ? "Forked into a new worktree"
              : "Forked in this checkout",
        );
        return;
      }
      if (created) store.actions.showToast(`Forked into ${created}`);
      selectPane(body.paneId);
    } catch (err: unknown) {
      store.actions.showToast(`Fork failed: ${errText(err)}`, 4000);
    } finally {
      // In `finally`: a throw between the guard and the response would
      // otherwise latch the key for the rest of the picker's life.
      forkInFlight = false;
    }
  }

  /**
   * A spawn's pane, until its session row arrives over SSE and takes the
   * cursor. The row comes from the daemon's next scan, not the spawn reply,
   * so the selection waits for it, but not forever (`SPAWN_SELECT_MS`), and
   * never over the user: a cursor moved in the meantime, or a preview
   * focused, wins.
   */
  const [pendingSpawn, setPendingSpawn] = createSignal<{
    paneId: string;
    sessionId: string | null;
    headerKey: string | null;
  } | null>(null);
  function selectWhenArrives(paneId: string) {
    // Any session event pins a cursor resting on the band's fallback (the
    // spawned row's own arrival among them), and the check below would take
    // that pin for the user moving. Pin it first, so the snapshot holds it.
    store.actions.commitBandFallback();
    const pending = {
      paneId,
      sessionId: store.state.selectedSessionId,
      headerKey: store.selectedHeaderKey(),
    };
    setPendingSpawn(pending);
    setTimeout(
      () => setPendingSpawn((p) => (p?.paneId === paneId ? null : p)),
      SPAWN_SELECT_MS,
    );
  }
  createEffect(() => {
    const pending = pendingSpawn();
    if (!pending) return;
    // Preview focus is a choice of pane too: it types into the selected
    // session's, so a row that took the cursor now would send the rest of
    // the user's keys to an agent they did not pick.
    if (
      store.state.previewFocused ||
      store.state.selectedSessionId !== pending.sessionId ||
      store.selectedHeaderKey() !== pending.headerKey
    ) {
      setPendingSpawn(null);
      return;
    }
    const session = store.state.sessions.find(
      (s) => s.tmuxPane === pending.paneId,
    );
    if (!session) return;
    setPendingSpawn(null);
    // Only onto a row the list shows (expanding its group if collapsed); a
    // session `f` or a search hides leaves the selection alone.
    store.actions.revealSession(session.id);
  });

  async function submitNewSession(): Promise<void> {
    const draft = store.state.newSession;
    if (!draft) return;
    // Fork mode shares the dialog and almost nothing else; see above.
    if (draft.fork) {
      await submitFork(draft);
      return;
    }
    if (spawnInFlight) return;

    const list = spawnableAgents();
    if (list === null) {
      store.actions.showToast("Still loading agents...");
      return;
    }
    const agent = list.find((a) => a.name === draft.agent);
    if (!agent) {
      store.actions.showToast(
        agentsError() ?? "No agents available to spawn",
        3000,
      );
      return;
    }
    const prompt = draft.prompt.trim();
    if (prompt && !agent.supportsPrompt) {
      store.actions.showToast(
        `${agent.displayName} can't start with a prompt`,
        3000,
      );
      return;
    }
    // Whether this spawn CREATES a worktree, which is what everything below
    // turns on. A session started in one that already exists does not, and
    // says so ahead of the destination: that mode has no Where row to have
    // set it, so a `worktree` block built from a stale value would ask the
    // daemon to make a second checkout next to the one that was chosen.
    // A PR spawn is excluded even though it creates a worktree: the daemon
    // derives its name and its base from the PR, and `POST /spawn` refuses
    // `pr` alongside `worktree.name`, `worktree.base` and
    // `worktree.withChanges`. There is nothing for a `worktree` block to
    // carry that would not be a 400.
    const toWorktree =
      draft.existingWorktree === null &&
      draft.pr === null &&
      // An issue spawn is excluded on the same terms: `POST /spawn` refuses
      // `issue` alongside `worktree.name`, and derives the name itself.
      draft.issue === null &&
      draft.destination === "worktree";
    // The name the request will carry. Empty means an untouched field: let
    // the daemon derive one.
    const worktreeName = toWorktree ? draftWorktreeName(draft) : "";
    if (toWorktree && refuseUnslugifiableName(draft)) {
      return;
    }
    // With neither a name nor a prompt to derive one from there is nothing to
    // create. Refused here rather than posted: the daemon's own refusal reads
    // "pass one explicitly", which was CLI advice back when this dialog had
    // no field to act on it with.
    if (toWorktree && !worktreeName && !slugFromPrompt(prompt)) {
      store.actions.showToast(
        "Name the worktree, or type a prompt to derive one from",
        4000,
      );
      return;
    }
    // Placement carries a `%N` from OUR tmux server; against a daemon
    // watching a different one it would resolve to an unrelated pane, and
    // the agent would start where nobody is looking.
    if (!ensureSameServer()) return;

    // The sidebar spawns without stealing focus; the picker's whole purpose
    // is to put you in the new pane, so it jumps and gets out of the way.
    const detach = props.sidebar === true;
    // A slow spawn can outlive its dialog: Esc, or a replacement draft, means
    // the user has moved on, and the completion must not close, switch or
    // select over what they are doing now. Same rule as `submitFork`.
    const dialogSequence = newSessionDialogSequence;
    const ownsDialog = () =>
      newSessionDialogSequence === dialogSequence &&
      store.state.newSession !== null;
    spawnInFlight = true;
    let spawned: SpawnBody | null = null;
    try {
      const callerPane = await resolveSpawnPane();
      // A sidebar alone in its window has nothing to split but itself, and
      // the daemon's placement-less `split-window` would halve the rail.
      // Degrade to a new window and say so, rather than mangling the board.
      let split = SPAWN_SPLIT[draft.placement];
      if (split !== false && callerPane === null && props.sidebar) {
        split = false;
        store.actions.showToast("No pane to split here; opened a window");
      }
      const response = await fetch(`${getDaemonUrl()}/spawn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: agent.name,
          cwd: draft.cwd,
          split,
          // `callerPane`, not `target`: the daemon reads an explicit target
          // as "insert a window right here", which renumbers every later
          // window in the session and breaks `select-window -t N` muscle
          // memory. The picker only means "my session/pane" — which for a
          // split is still exactly this pane.
          callerPane: callerPane ?? undefined,
          prompt: prompt || undefined,
          detach,
          // The whole of a PR spawn's request: the daemon re-runs `lookupPR`,
          // refuses a PR that is no longer OPEN, derives the worktree name
          // with `slugForPR` and seeds the prompt under its own header. No
          // openness is proved here on purpose — a row seconds out of date
          // then fails with the daemon's own message rather than this
          // client's guess.
          pr: draft.pr?.number,
          // The whole of an issue spawn's request, for the same reason: the
          // daemon re-runs `lookupIssue`, refuses one that has been closed
          // since the list was read, derives the worktree name with
          // `slugForIssue` and seeds the prompt under its own header.
          issue: draft.issue?.number,
          // A name is sent only when one was TYPED. Left out, the daemon
          // derives it from the prompt by the same rule the row previews and
          // numbers it past a collision; sent, it means that worktree
          // specifically, and an existing one of that name is opened rather
          // than sidestepped. Posting the preview as if it had been typed
          // would silently swap the first behaviour for the second.
          //
          // In move-changes mode the same field carries the move: the daemon
          // routes creation through it, so the worktree is made once, with
          // the changes already in it.
          worktree: toWorktree
            ? {
                ...(worktreeName ? { name: worktreeName } : {}),
                ...(draft.moveChanges
                  ? { withChanges: true, untracked: draft.untracked }
                  : {}),
              }
            : undefined,
        }),
      });
      const body = (await response
        .json()
        .catch(() => null)) as SpawnBody | null;
      if (response.ok) {
        spawned = body ?? {};
      } else {
        // Leave the dialog open either way: most refusals here (agent can't
        // take a prompt, cwd is gone, that worktree name is taken) are
        // something the user can fix in the fields they are still looking at.
        // A PR spawn is the exception, and deliberately behaves the same: the
        // daemon re-runs `lookupPR`, so a PR that closed or merged since the
        // panel listed it refuses with nothing on this dialog to change. Esc
        // back to the panel is the remedy, and the daemon's own wording says
        // what happened.
        //
        // What changes is how the message is delivered. A move can fail with
        // the user's work parked in a stash, or after it has already been
        // relocated, and those hand them something to do afterwards — a
        // four-second toast that truncates a sha is the same as saying
        // nothing. The daemon's own text leads in both cases: it is written
        // to be actionable, and the fallback exists only for a body that
        // never arrived.
        const error = body?.error ?? response.statusText;
        const what = draft.moveChanges ? "Move failed" : "Spawn failed";
        // A notice that says where the user's work went is the one thing a
        // stale completion still shows: it is about their files, not the
        // view, and nothing else would tell them.
        if (body && failureNeedsAcknowledgement(body)) {
          store.actions.showNotice(what, [
            error,
            ...stashRecoveryLines(body),
            ...(body.move ? moveReportLines(body.move, draft.cwd) : []),
          ]);
        } else if (ownsDialog()) {
          store.actions.showToast(`${what}: ${error}`, 4000);
        }
      }
    } catch (err: unknown) {
      if (ownsDialog())
        store.actions.showToast(`Spawn failed: ${errText(err)}`, 4000);
    } finally {
      // Released only on the paths that leave the dialog open. A landed spawn
      // holds the guard until the draft is gone: the state write below is a
      // real file read, write and rename, and an Enter delivered during it
      // would otherwise pass BOTH guards and open a second pane.
      if (!spawned) spawnInFlight = false;
    }
    if (!spawned) return;
    // Const so the closures below keep the narrowing; `spawned` is the flag
    // the `finally` above writes.
    const landed = spawned;

    // The pane EXISTS from here on, so nothing below may report a spawn
    // failure. Remembering the agent is best-effort for exactly that reason:
    // an unwritable ~/.config would otherwise surface as "Spawn failed", and
    // the user — reasonably — would press Enter again and get a second pane.
    // Decided once the agent is remembered, the last await before acting:
    // an Esc during that write counts as moving on too.
    let owns = false;
    try {
      await store.actions.setLastSpawnAgent(agent.name).catch(() => {});
    } finally {
      owns = ownsDialog();
      if (owns) store.actions.closeNewSessionDialog();
      spawnInFlight = false;
    }
    if (!owns) {
      // Moved on: nothing visible, bar the one notice about the user's own
      // files (a move that left a stash or a split to rebuild).
      const notice = landedMoveNotice(draft, landed);
      if (notice) store.actions.showNotice(notice.title, notice.lines);
      return;
    }

    // A session started: the board is the session list now (ending any
    // Worktrees/PRs & issues view the dialog was opened over, and with it the repo
    // filter), with the cursor going to the new row as soon as it arrives.
    store.actions.hideWorktrees();
    store.actions.hideSourcePicker();
    if (landed.paneId) selectWhenArrives(landed.paneId);

    /** Hand the board over to the new pane, which is what the picker is for. */
    const enterPane = () => {
      // The daemon already selected the new pane's window; tell the other
      // boards so their active-row highlight doesn't lag a scan behind.
      if (landed.paneId) notifyActivePane(landed.paneId);
      if (!props.persistent) process.exit(0);
    };

    const notice = landedMoveNotice(draft, landed);
    if (notice) {
      // INTERPOSED, not instead of: the pane is real and the picker still
      // hands over to it, but not before the one thing that outlives the
      // spawn has been read. Exiting first would take the message with it.
      store.actions.showNotice(notice.title, notice.lines);
      if (!detach) afterNotice = enterPane;
      return;
    }
    if (detach) {
      // The daemon's name, not the row's preview: a derived name that
      // collided came back numbered, and a toast repeating the preview would
      // name a worktree the spawn did not land in.
      const created = landed.worktree?.name;
      // The sidebar never follows the pane, so this line is the only account
      // of an operation that emptied a checkout.
      const summary = landed.move ? ` · ${moveSummary(landed.move)}` : "";
      store.actions.showToast(
        created
          ? `Spawned ${agent.displayName} in ${created}${summary}`
          : `Spawned ${agent.displayName}${summary}`,
      );
      return;
    }
    enterPane();
  }

  /**
   * What a LANDED spawn still owes the user, or null when it owes nothing.
   *
   * Two cases, and both outlive the spawn. A move can complete and still leave
   * a stash entry to drop or a staged/unstaged split to rebuild; and a daemon
   * predating the move drops the keys it does not know, answers a perfectly
   * ordinary 200, and starts the agent in an empty worktree while the work
   * sits untouched where it always was. The missing report is the only
   * evidence there is for the second, which is why an absent `move` on a
   * request that asked for one is a failure and not a shrug.
   */
  function landedMoveNotice(
    draft: NonNullable<typeof store.state.newSession>,
    body: SpawnBody,
  ): { title: string; lines: string[] } | null {
    if (draft.moveChanges && !body.move) {
      return {
        title: "Changes were not moved",
        lines: [
          `The ccmux daemon is an older build that cannot move changes, so yours were not moved: they are still in ${draft.cwd}.`,
          "Restart it with `ccmux daemon restart` from this build, then move them again.",
        ],
      };
    }
    if (body.move && moveNeedsAcknowledgement(body.move)) {
      return {
        title: "Changes moved, with one thing left over",
        lines: moveReportLines(body.move, draft.cwd),
      };
    }
    return null;
  }

  /**
   * The open dropdown overlay owns every key while it is up: it is modal
   * within an already-modal dialog, so nothing here falls through to the
   * field handling below. Escape closes it without touching the draft, which
   * is why the dialog's own Escape (close the whole dialog) must not see it.
   */
  function handleDropdownKey(
    event: KeyEvent,
    open: { field: NewSessionField; index: number },
  ): void {
    const key = event.name;
    const field = optionFieldFor(open.field);

    // A field with nothing to offer (or one the terminal has shrunk out
    // from under) closes on any key rather than acting invisibly.
    if (!field || field.options.length === 0) {
      store.actions.closeNewSessionDropdown();
      event.preventDefault();
      return;
    }

    const count = field.options.length;
    // h/left mirror the l/right that opened it; like Escape they close
    // without committing the highlight.
    if (key === "escape" || key === "h" || key === "left") {
      store.actions.closeNewSessionDropdown();
    } else if (
      key === "return" ||
      key === "enter" ||
      // The keys that opened it confirm it: the standard combobox toggle,
      // and what a hand still resting on space/l expects.
      key === "space" ||
      key === "l" ||
      key === "right"
    ) {
      commitDropdown(open.field, Math.min(open.index, count - 1));
    } else if (key === "j" || key === "down") {
      store.actions.setNewSessionDropdownIndex((open.index + 1) % count);
    } else if (key === "k" || key === "up") {
      store.actions.setNewSessionDropdownIndex(
        (open.index - 1 + count) % count,
      );
    } else if (key >= "1" && key <= "9") {
      commitDropdown(open.field, parseInt(key, 10) - 1);
    }
    event.preventDefault();
  }

  function handleNewSessionKey(event: KeyEvent): void {
    const draft = store.state.newSession;
    if (!draft) return;
    const key = event.name;

    if (draft.dropdown !== null) {
      handleDropdownKey(event, draft.dropdown);
      return;
    }

    if (key === "escape") {
      cancelNewSession();
      event.preventDefault();
      return;
    }
    if (key === "return" || key === "enter") {
      void submitNewSession();
      event.preventDefault();
      return;
    }
    if (key === "tab" || key === "backtab") {
      store.actions.moveNewSessionField(
        key === "backtab" || event.shift ? -1 : 1,
      );
      event.preventDefault();
      return;
    }

    // A text input owns every remaining key while it has focus, so a prompt
    // (or a worktree name) can contain `j`, `3`, or anything else a field
    // shortcut would otherwise swallow. Field movement there is limited to
    // the keys the input doesn't consume, exactly as in search mode.
    if (draft.field === "prompt" || draft.field === "worktreeName") {
      if (key === "down" || (key === "n" && event.ctrl)) {
        store.actions.moveNewSessionField(1);
        event.preventDefault();
      } else if (key === "up" || (key === "p" && event.ctrl)) {
        store.actions.moveNewSessionField(-1);
        event.preventDefault();
      }
      return;
    }

    if (key === "j" || key === "down") {
      moveNewSessionOption(1);
    } else if (key === "k" || key === "up") {
      moveNewSessionOption(-1);
    } else if (key >= "1" && key <= "9") {
      commitDropdown(draft.field, parseInt(key, 10) - 1);
    } else if (key === "space" || key === "l" || key === "right") {
      // Space or l/right, not Enter: Enter is "spawn" from every field, and
      // an option field is often where focus sits, so taking it for the
      // dropdown would put an overlay between the most common flow (open,
      // Enter) and its spawn. This branch is unreachable from the text
      // fields, which returned above with every printable key intact.
      // `focusedOptionField` carries the mode and too-short-to-draw guards.
      const field = focusedOptionField();
      if (field && field.options.length > 0) {
        store.actions.openNewSessionDropdown(draft.field, field.selectedIndex);
      }
    }
    // Everything else is swallowed: the dialog is modal, and letting `q`
    // through would quit the picker mid-edit.
    event.preventDefault();
  }

  function confirmDialogAction() {
    const action = store.state.confirmAction;
    const sessionId = store.state.confirmSessionId;
    // Fired after the dialog is hidden, so what it does (reopen the
    // Worktrees panel) lands on a screen the dialog has already left.
    let afterResolve: (() => void) | undefined;
    if (action === "send-review" && sessionId) {
      const pending = pendingReviewNotes;
      pendingReviewNotes = null;
      afterResolve = pending?.onDone;
      if (pending?.sessionId === sessionId) {
        void deliverReviewNotes(sessionId, pending.notes, "confirm");
      }
    } else if (
      action === "kill-all" ||
      action === "kill-group" ||
      action === "restart-group"
    ) {
      const ids = store.state.confirmSessionIds;
      for (const id of ids) {
        if (action === "restart-group") restartSession(id);
        else killOrCancelSession(id);
      }
      // A confirmed bulk action spends its marks: a restarted row stays on
      // the board, and a mark left on it would make the next `x` or `r`
      // act on it again. A cancelled dialog never gets here, so it keeps
      // them.
      store.actions.markSessions(ids, true);
    } else if (action === "restart" && sessionId) {
      restartSession(sessionId);
    } else if (sessionId) {
      killOrCancelSession(sessionId);
    }
    store.actions.hideConfirmDialog();
    afterResolve?.();
  }

  /**
   * The confirm dialog's No/escape, shared by the key handler and the
   * dialog's own cancel. Pending review notes are consumed here so a
   * cancelled hand-back can never be delivered by a later confirm, and
   * their `onDone` still fires: a cancel resolves the round-trip exactly as
   * a confirm does, and the Worktrees panel reopen riding it must not be
   * lost with the notes.
   */
  function cancelConfirmDialog() {
    const wasReview = store.state.confirmAction === "send-review";
    const pending = pendingReviewNotes;
    pendingReviewNotes = null;
    store.actions.hideConfirmDialog();
    if (wasReview) pending?.onDone?.();
  }

  // Sidebar only: `ccmux sidebar` runs one full TUI process per tmux window,
  // but at most one window per attached session is on screen. Everything the
  // rest of this component gates on `isVisible()` is work whose only product
  // is pixels — spinner frames (a full-buffer redraw each), the tick that
  // refreshes relative time labels, the selected-pane flash.
  //
  // Trade-off: a refresh costs one `tmux display-message` spawn per sidebar
  // process, so every pane/window switch (an `active_pane` event) now pays N
  // debounced spawns — bounded by how fast a human switches panes — in
  // exchange for eliminating continuous redraws in every background window.
  // The picker is not gated here, since it is usually what the user is looking
  // at; only what it polls is (`pickerVisibility` below).
  //
  // Four signals drive a re-check, and it takes all four to cover every way a
  // window goes on or off screen: SSE `active_pane` events (the common case,
  // but the daemon suppresses them for ccmux's own panes), terminal dimension
  // changes (a client attach/detach resizes panes without a select hook),
  // keypresses in the sidebar (the heal for the suppressed-event case, since a
  // keypress means someone is looking at it), and the 30s safety poll inside
  // the primitive (catches an attach/detach that changed no dimension).
  const visibility = props.sidebar ? createWindowVisibility() : null;
  const isVisible = (): boolean => visibility?.visible() ?? true;

  // Picker only: a persistent picker can sit in a window nobody is viewing,
  // where polling the previewed pane is wasted, and polling repo facts keeps
  // the daemon asking GitHub. `active_pane` cannot be relied on for either
  // edge: the daemon suppresses the picker's own pane and repeats of the last
  // one, so going back to the pane you came from says nothing. Hence its own
  // short polls, the hidden one at the rate of the facts poll it replaces;
  // terminal focus events, where tmux has `focus-events` on, make both
  // immediate.
  const pickerVisibility = props.sidebar
    ? null
    : createWindowVisibility({
        fetch: fetchOwnWindowViewed,
        pollMs: 4000,
        hiddenPollMs: 2000,
      });
  const recheckPickerVisibility = () => pickerVisibility?.refresh();
  renderer.on("focus", recheckPickerVisibility);
  renderer.on("blur", recheckPickerVisibility);
  onCleanup(() => {
    renderer.off("focus", recheckPickerVisibility);
    renderer.off("blur", recheckPickerVisibility);
  });

  let sseClient: SSEClient | null = null;
  /**
   * Each view's preview scrollbox. One shared ref would outlive the box it
   * named: the Sessions preview unmounts off its view, and a panel's with
   * its panel (or when its cursor leaves a row for a header), so the scroll
   * keys read the live box of the view on screen, or none.
   */
  const previewBoxes: Partial<Record<View, ScrollBoxRenderable>> = {};
  /** What the focused footer calls the pinned session. */
  const focusedName = () => {
    const session = store.focusedSession();
    return session ? sessionName(session) : undefined;
  };
  /** A Lost pin's own label, or null while the preview is anything else. */
  const lostPinLabel = () => {
    const focus = store.previewFocus();
    return focus.kind === "lost" ? focus.label : null;
  };
  function previewBox(): ScrollBoxRenderable | undefined {
    const box = previewBoxes[view()];
    return store.state.showPreview && box && !box.isDestroyed ? box : undefined;
  }
  /** Ctrl+D/U: half a page of the current view's preview. */
  function pagePreview(direction: 1 | -1): void {
    const box = previewBox();
    if (!box) return;
    const half = Math.floor((box.viewport?.height ?? 10) / 2);
    box.scrollTo(box.scrollTop + direction * half);
  }
  let hydrationAbort: AbortController | null = null;
  let helpScrollbox: ScrollBoxRenderable | undefined;
  const [previewRefreshKey, setPreviewRefreshKey] = createSignal(0);
  /** Types a key into the focused preview's pane, in order. A key whose
   *  turn comes while its pin is Lost is dropped, since another process (a
   *  shell, once the agent has exited) may hold the pane by now. */
  const forwardKey = createKeySendQueue(async (pane, key) => {
    const focus = store.previewFocus();
    if (focus.kind === "lost" && focus.pane === pane) return;
    await sendKeys(pane, key);
    setPreviewRefreshKey((k) => k + 1);
  });
  const [initialDataReceived, setInitialDataReceived] = createSignal(false);

  onMount(() => {
    let hydratedFromSidebarState = false;
    let initialInitHandled = false;

    sseClient = new SSEClient({
      onInit: (sessions, activePaneId, invocations) => {
        markStartup("first_data");
        reportStartup();
        withoutPaneFlash(() => {
          store.actions.setSessions(sessions);
          const active = activePaneId
            ? sessions.find((s) => s.tmuxPane === activePaneId)
            : undefined;
          store.actions.setActivePaneId(activePaneId);
          store.actions.setActiveSessionId(active?.id ?? null);
          if (
            active &&
            !initialInitHandled &&
            !hydratedFromSidebarState &&
            !store.hasLocalSidebarActivity() &&
            store.state.selectedSessionId === null &&
            store.selectedHeaderKey() === null
          ) {
            store.actions.applySidebarSelection(active.id, null);
          }
          initialInitHandled = true;
        });
        setInitialDataReceived(true);
        // Reconcile invoke state against the daemon's init snapshot on every
        // (re)connect. SSE has no replay, so an `invocation_finished` missed
        // while the socket was down would otherwise strand the synthetic row
        // and inflate the in-flight count. Driven synchronously from `init`
        // (not a separate fetch) so it lands strictly before any later
        // `invocation_started`, leaving no window to prune a fresh worker.
        store.actions.reconcileInvocations(invocations ?? []);
      },
      onSessionCreated: (session) => {
        store.actions.addSession(session);
      },
      onSessionUpdated: (session) => {
        store.actions.updateSession(session);
      },
      onSessionRemoved: (sessionId) => {
        store.actions.removeSession(sessionId);
      },
      onInvocationStarted: (event) => {
        store.actions.startInvocation(event);
      },
      onInvocationFinished: (event) => {
        store.actions.finishInvocation(event);
      },
      onDaemonHealth: (health) => {
        store.actions.setDaemonHealth(health);
      },
      onOrdinaryTmuxSessions: (sessions) => {
        batch(() => {
          store.actions.setOrdinarySessions(sessions);
          // An agent spawned into the row under the cursor takes that row
          // away before its own arrives. That is not the user moving.
          setPendingSpawn(
            (p) =>
              p && {
                ...p,
                sessionId: store.state.selectedSessionId,
                headerKey: store.selectedHeaderKey(),
              },
          );
        });
      },
      onConnectionStateChange: (state) => {
        batch(() => {
          store.actions.setConnectionState(state);
          if (state === "connected") {
            store.actions.setError(null);
          }
        });
        // A reconnect can mean the daemon restarted onto a different server.
        if (state === "connected") refreshServerInfo();
      },
      onActivePane: (sessionId, paneId) => {
        const wasHidden = visibility ? !visibility.visible() : false;
        store.actions.setActivePaneId(paneId);
        store.actions.setActiveSessionId(sessionId);
        // Sync off-screen sidebars' cursor to the newly focused session so
        // switching tmux sessions/windows highlights and scrolls to the active
        // session on arrival, while leaving a visible sidebar's cursor (or an
        // already click-synced selection + scrollTop) alone.
        if (
          wasHidden &&
          sessionId &&
          store.state.selectedSessionId !== sessionId
        ) {
          hydratedFromSidebarState = true;
          withoutPaneFlash(() =>
            store.actions.applySidebarSelection(sessionId, null),
          );
        }
        // The daemon broadcasts this on every pane/window switch, which is
        // also every moment a sidebar can become visible or hidden. Debounced
        // inside the primitive.
        visibility?.refresh();
        recheckPickerVisibility();
      },
      onSidebarState: (
        selectedSessionId,
        selectedHeaderKey,
        version,
        senderId,
        scrollTop,
      ) => {
        // Ignore echo-back of our own broadcasts (stale version)
        if (!store.isSidebarVersionNewer(version, senderId)) return;
        hydratedFromSidebarState = true;
        withoutPaneFlash(() =>
          store.actions.applySidebarSelection(
            selectedSessionId,
            selectedHeaderKey,
            scrollTop,
          ),
        );
      },
      onError: (error) => {
        store.actions.setError(error);
      },
    });

    sseClient.connect();
    markStartup("sse_connected");

    // Learn the daemon's tmux server up front (also refreshed on SSE reconnect).
    refreshServerInfo();

    // Hydrate sidebar selection from daemon so new instances sync with existing ones.
    // Skip if the daemon has nothing to share so we don't clobber the active-pane default.
    if (props.sidebar) {
      hydrationAbort = new AbortController();
      const abortSignal = hydrationAbort.signal;
      fetch(`${getDaemonUrl()}/sidebar-state`, {
        signal: AbortSignal.any([abortSignal, AbortSignal.timeout(500)]),
      })
        .then((r) =>
          r.ok ? (r.json() as Promise<Record<string, unknown>>) : null,
        )
        .then((data) => {
          if (!data || abortSignal.aborted) return;
          const sessionId =
            typeof data.selectedSessionId === "string"
              ? data.selectedSessionId
              : null;
          const headerKey =
            typeof data.selectedHeaderKey === "string"
              ? data.selectedHeaderKey
              : null;
          const scrollTop =
            typeof data.scrollTop === "number" &&
            Number.isFinite(data.scrollTop)
              ? data.scrollTop
              : undefined;
          if (
            sessionId === null &&
            headerKey === null &&
            scrollTop === undefined
          ) {
            return;
          }
          if (hydratedFromSidebarState || store.hasLocalSidebarActivity()) {
            return;
          }
          hydratedFromSidebarState = true;
          withoutPaneFlash(() =>
            store.actions.applySidebarSelection(
              sessionId,
              headerKey,
              scrollTop,
            ),
          );
        })
        .catch(() => {});
    }
  });

  // Sidebar: flash selected pane if it's visible in the current window.
  // Debounced to avoid spawning tmux processes on every rapid j/k keypress,
  // and skipped outright while this window is off screen (an invisible flash
  // is pure cost). Tracks only the pane ID (not the full session object) so
  // SSE session data updates don't re-trigger the flash; visibility is read
  // untracked so regaining focus doesn't flash a pane the user didn't select.
  if (props.sidebar) {
    const flasher = createFlashScheduler({
      visible: () => untrack(isVisible),
    });
    const selectedPaneId = createMemo(() => {
      const id = store.state.selectedSessionId;
      if (!id) return null;
      return store.state.sessions.find((s) => s.id === id)?.tmuxPane ?? null;
    });
    createEffect(() => {
      const pane = selectedPaneId();
      if (!pane || suppressFlashOnce) return;
      flasher.schedule(pane);
    });
    onCleanup(() => flasher.cancel());
  }

  // Sidebar: persist a manually dragged pane width as the new sidebar.width
  // preference and propagate it to every other sidebar. Width changes settle
  // through a debounce; the persister itself tells user drags apart from
  // window resizes (which the window-resized hook re-pins).
  if (props.sidebar) {
    const dims = useSharedTerminalDimensions();
    const persistWidth = createSidebarWidthPersister();
    let widthSettleTimer: Timer | null = null;
    createEffect(
      on(
        () => `${dims().width}x${dims().height}`,
        () => {
          // A client attaching or detaching resizes panes but fires no tmux
          // select hook, so a dimension change is one of the few in-process
          // signals that visibility may have flipped.
          visibility?.refresh();
        },
        { defer: true },
      ),
    );
    createEffect(
      on(
        () => dims().width,
        (width) => {
          if (widthSettleTimer) clearTimeout(widthSettleTimer);
          widthSettleTimer = setTimeout(() => {
            widthSettleTimer = null;
            persistWidth(width);
          }, WIDTH_SETTLE_MS);
        },
        { defer: true },
      ),
    );
    onCleanup(() => {
      if (widthSettleTimer) clearTimeout(widthSettleTimer);
    });
  }

  // Sidebar: react to visibility changes.
  //   - A spinner frame bump is a full-buffer redraw, so a background sidebar
  //     animating `working` sessions burns CPU on an invisible surface. The
  //     refcount survives the pause, so icons resume in place.
  //   - Collect the heap once the window has stayed hidden: with the redraws
  //     gone, the process allocates too little for JSC's allocation-driven GC
  //     to ever run, so it can strand its boot-time high-water mark.
  if (props.sidebar) {
    const idleGc = createIdleGcScheduler();
    createEffect(() => {
      const visible = isVisible();
      setSpinnerPaused(!visible);
      idleGc.setVisible(visible);
    });
    onCleanup(() => {
      setSpinnerPaused(false);
      idleGc.cancel();
    });
  }

  // While the list is empty, re-ask the daemon now and then whether its tmux
  // server is reachable: the empty state is the only place the answer shows,
  // and `/server-info` is otherwise read only on (re)connect. Both directions
  // need it. A server lost mid-session reaps every row without any event that
  // says why, so the board would read "No sessions found"; and one that comes
  // back with no agents produces no session event, so the diagnostic (and an
  // orphaned server's recovery command) would outlive the fix. Gated on
  // visibility because a probe of a broken server spawns tmux, and a hidden
  // sidebar shows nothing; a healthy daemon answers from its cached socket.
  // `boardEmpty` is a boolean memo so session churn on a populated board never
  // re-runs the effect, and an empty one keeps a single steady interval.
  const boardEmpty = createMemo(() => store.flatItems().length === 0);
  createEffect(() => {
    if (!(boardEmpty() || store.state.tmuxSocketError) || !isVisible()) return;
    const timer = setInterval(refreshServerInfo, SERVER_INFO_RECHECK_MS);
    onCleanup(() => clearInterval(timer));
  });

  // Sync UI state across TUI instances: every picker and sidebar re-reads
  // state.json when another one writes it, so a rename, a pin, a collapse or
  // a group-by change in one surface reaches the rest. A picker used to skip
  // this, keeping launch-time state and, on its next write, putting it back
  // over whatever the others had saved since. `reloadUIState` skips keys
  // this instance still has queued, so its own pending change survives.
  onMount(() => {
    let disposed = false;
    try {
      const stopWatching = watchStateFile(STATE_FILE, async () => {
        const freshState = await getUIState();
        if (!disposed) store.actions.reloadUIState(freshState);
      });
      onCleanup(() => {
        disposed = true;
        void stopWatching();
      });
    } catch {
      // Keep local controls usable if the watcher cannot be created.
    }
  });

  // Adaptive tick: 1s when any session has a timestamp under 60s (seconds display),
  // 10s otherwise (minutes display only changes every 60s).
  // Re-evaluates the interval on each tick rather than on every session change.
  const FAST_TICK_MS = 1000;
  const SLOW_TICK_MS = 10_000;
  let currentTickMs = FAST_TICK_MS;
  let tickTimerId: Timer | undefined;

  function desiredTickMs(): number {
    // Nobody can read a background sidebar's time labels, and each tick
    // repaints the whole buffer. Stay on the slow cadence until it is on
    // screen again (which bumps the tick immediately, so labels catch up).
    if (!isVisible()) return SLOW_TICK_MS;

    const now = Date.now();
    const needsFastTick = store.state.sessions.some((s) => {
      const ts = s.lastUserInputAt ?? s.lastActivityAt;
      return ts && now - Date.parse(ts) < 60_000;
    });
    return needsFastTick ? FAST_TICK_MS : SLOW_TICK_MS;
  }

  function scheduleTick(ms: number) {
    if (tickTimerId) untrackInterval(tickTimerId);
    currentTickMs = ms;
    tickTimerId = trackInterval(runTick, ms);
  }

  function runTick() {
    store.bumpTick();
    const desiredMs = desiredTickMs();
    if (desiredMs !== currentTickMs) scheduleTick(desiredMs);
  }

  scheduleTick(currentTickMs);

  if (props.sidebar) {
    createEffect(
      on(
        () => isVisible(),
        (visible) => {
          if (!visible) return;
          // Catch up the relative time labels that the slow cadence let go
          // stale, then re-arm at whatever cadence the data now wants.
          runTick();
        },
        { defer: true },
      ),
    );
  }

  // Performance metrics (only when CCMUX_PERF=1)
  if (PERF_ENABLED) {
    startPerfReporter(renderer);
  }

  onCleanup(() => {
    activationToken++;
    hydrationAbort?.abort();
    sseClient?.disconnect();
    if (tickTimerId) untrackInterval(tickTimerId);
    stopPerfReporter();
  });

  const getSessionById = (id: string) => {
    return store.state.sessions.find((s) => s.id === id) || null;
  };

  /** Extract group context from the selected item for group move operations */
  const getGroupMoveContext = (item: FlatItem | null) => {
    if (!item?.groupKey) return null;
    // A synthetic header has no home group. A waiting session's groupKey is
    // also synthetic; its home group is resolved below, including a group
    // whose header is hidden because every member is waiting. An ordinary
    // tmux session is in no group at all.
    if (item.type !== "session" && isSyntheticGroupKey(item.groupKey))
      return null;
    return {
      groupKey:
        item.type === "session"
          ? groupKeyOf(
              item.filteredSession.session,
              store.state.groupBy,
              store.groupAliases(),
            )
          : item.groupKey,
      sessionId:
        item.type === "session" ? item.filteredSession.session.id : undefined,
    };
  };

  let pendingG = false;
  let pendingZ = false;

  useKeyboard((event: KeyEvent) => {
    activationToken++;
    // The daemon suppresses `active_pane` for ccmux's own panes, so a sidebar
    // that is its own window's active pane never gets the event that would
    // unhide it; a keypress is the only signal that it is being looked at.
    // Only the hidden gate needs healing: a sidebar already believed visible
    // would spend a `tmux display-message` per keystroke to re-confirm it.
    if (visibility && !visibility.visible()) visibility.refresh();
    if (pickerVisibility?.visible() === false) recheckPickerVisibility();

    const key = event.name;
    const armedZ = pendingZ;
    pendingZ = false;

    // First, and it swallows the key that dismissed it. This is raised over
    // whatever was already on screen (including the new-session dialog, which
    // stays open behind it), so a key that both dismissed the notice and
    // reached the dialog would act on a message the user had not read yet.
    if (store.state.notice) {
      dismissNotice();
      event.preventDefault();
      return;
    }

    // Only the keys it names (and `q`, the way out of every other surface)
    // dismiss it. The rest are swallowed, so typing ahead into a picker that
    // is still opening neither acts under it nor loses it unread.
    if (upgradeNoticeOpen()) {
      if (
        key === "return" ||
        key === "enter" ||
        key === "escape" ||
        key === "q"
      )
        dismissUpgradeNotice();
      event.preventDefault();
      return;
    }

    // The palette owns the keyboard while open. Only the keys that move,
    // run and close are taken here; text keys are left undefaulted for its
    // `<input>`, the way the PRs & issues filter is (and the panels, disabled while
    // it is up, ignore them).
    if (store.state.palette?.rename) {
      // The rename prompt: Enter commits, Esc cancels, and every other key
      // (`j`/`k` and the arrows included) is the input's, as text.
      if (key === "escape") store.actions.closePalette();
      else if (key === "return" || key === "enter")
        store.actions.commitRenamePrompt();
      else return;
      event.preventDefault();
      return;
    }
    if (store.state.palette) {
      if (key === "escape") store.actions.closePalette();
      else if (key === "up" || (key === "p" && event.ctrl))
        movePaletteHighlight(-1);
      else if (key === "down" || (key === "n" && event.ctrl))
        movePaletteHighlight(1);
      else if (key === "return" || key === "enter") runActivePaletteCommand();
      else if (key !== "tab") return;
      event.preventDefault();
      return;
    }

    if (store.state.showHelp) {
      if (key === "?" || key === "q" || key === "escape") {
        store.actions.hideHelp();
        event.preventDefault();
        return;
      }
      if (helpScrollbox && (key === "j" || key === "k")) {
        const delta = key === "j" ? 1 : -1;
        helpScrollbox.scrollTo(helpScrollbox.scrollTop + delta);
      }
      event.preventDefault();
      return;
    }

    if (store.state.confirmMode) {
      if (key === "y" || key === "Y" || key === "return" || key === "enter") {
        confirmDialogAction();
        event.preventDefault();
        return;
      }
      if (key === "n" || key === "N" || key === "escape") {
        cancelConfirmDialog();
        event.preventDefault();
        return;
      }
      event.preventDefault();
      return;
    }

    // Above the new-session dialog for the same reason the notice is: nothing
    // opens both, but a key that reached two overlays at once would act on the
    // one the user cannot see.
    if (store.state.copyDialog) {
      handleCopyDialogKey(event, store.state.copyDialog);
      return;
    }

    // Beside the Copy dialog, above the new-session dialog, and above the
    // pick-mode branch below: the pick is over by the time this is open, but
    // the ordering has to hold even so, or a key would reach a list the user
    // can no longer see the aim on.
    if (store.state.handoffDialog) {
      handleHandoffDialogKey(event, store.state.handoffDialog);
      return;
    }

    if (store.state.newSession) {
      handleNewSessionKey(event);
      return;
    }

    // Ahead of the panels, which are disabled while their preview has
    // focus: the keys scroll the preview instead.
    if (store.state.previewFocused && view() !== "sessions") {
      handleFocusedPanelPreviewKey(event);
      event.preventDefault();
      return;
    }

    // The Worktrees panel owns every key while it is up (it registers its own
    // handler), so nothing here may also act on them.
    if (store.state.worktrees) {
      return;
    }

    // The source picker likewise — and it must NOT preventDefault here, the
    // way a modal does: its filter is an `<input>`, and a key defaulted on
    // the way past would never reach it.
    if (store.state.sourcePicker) {
      return;
    }

    // Aiming a handoff owns the keyboard: the keys that move and choose keep
    // their meaning (that is the whole point of picking on the list itself)
    // and every other key is swallowed. Letting them through would put `x`
    // one keystroke from killing the session the user was pointing at.
    //
    // `q` cancels rather than being swallowed with the rest. It is the muscle
    // memory for leaving this surface, and a `q` that does nothing at all
    // reads as a hung picker; cancelling puts the user back where the next
    // `q` quits.
    if (store.state.handoffPick) {
      if (key === "j" || key === "down") store.actions.moveSelection(1);
      else if (key === "k" || key === "up") store.actions.moveSelection(-1);
      else if (key === "return" || key === "enter") commitHandoffPick();
      else if (key === "escape" || key === "q") store.actions.endHandoffPick();
      event.preventDefault();
      return;
    }

    if (store.state.contextMenu || store.state.groupContextMenu) {
      // The menu answers to its own keys first (j/k, enter, esc, m). Anything
      // else dismisses it and goes on to mean what it always means — a
      // keypress that is not the menu's is attention moving elsewhere, and
      // making the menu modal would strand a user who opened it by accident.
      if (handleContextMenuKey(event)) {
        event.preventDefault();
        return;
      }
      store.actions.hideContextMenu();
      store.actions.hideGroupContextMenu();
    }

    if (store.state.searchMode) {
      // The search input owns the text keys, so selection movement is limited
      // to the keys it does not consume: ctrl-n/ctrl-p and the arrows.
      if (key === "down" || (key === "n" && event.ctrl)) {
        store.actions.moveSelection(1);
        event.preventDefault();
        return;
      }
      if (key === "up" || (key === "p" && event.ctrl)) {
        store.actions.moveSelection(-1);
        event.preventDefault();
        return;
      }
      if (key === "escape") {
        store.actions.exitSearchMode();
        event.preventDefault();
        return;
      }
      if (key === "return" || key === "enter") {
        activateSearchResult();
        event.preventDefault();
        return;
      }
      return;
    }

    // Preview focus: every key stops here. Only a Bound pin forwards, and
    // to its own pane, never the cursor's (see `previewFocus` in the store).
    if (store.state.previewFocused) {
      const focus = store.previewFocus();
      // Shift+Tab is a key agents use (Claude's mode cycle), so a Bound pin
      // forwards it as BTab; everywhere else it leaves like Tab.
      const forwardsBackTab = focus.kind === "bound" && event.shift;
      if ((key === "tab" && !forwardsBackTab) || key === "escape") {
        store.actions.exitPreviewFocus();
      } else if (event.ctrl && (key === "n" || key === "p")) {
        store.actions.retargetPreviewFocus(key === "n" ? 1 : -1);
      } else if (focus.kind === "scroll") {
        handleFocusedPanelPreviewKey(event);
      } else if (event.meta && (key === "h" || key === "l")) {
        store.actions.resizePreview(key === "h" ? 5 : -5);
      } else if (event.ctrl && (key === "d" || key === "u")) {
        pagePreview(key === "d" ? 1 : -1);
      } else if (focus.kind === "bound" && ensureSameServer()) {
        forwardKey(focus.pane, event);
      }
      event.preventDefault();
      return;
    }

    // Clear pending g/z on any non-matching key
    if (key !== "g" && pendingG) {
      pendingG = false;
    }
    if (armedZ) {
      if (key === "m" && store.state.groupBy !== "none") {
        store.actions.collapseAll();
        event.preventDefault();
        return;
      }
      if (key === "r" && store.state.groupBy !== "none") {
        store.actions.expandAll();
        event.preventDefault();
        return;
      }
    }

    // The `V` range gesture lasts only while the cursor is moving. `V` and
    // Esc end it (Esc instead of quitting the picker); any other key that
    // is not a cursor move ends it and then means what it always means.
    // Either way the marks it made stay. Ending it here, ahead of every
    // other key, is what keeps a filter, a search or a view
    // change from reshaping the list under a range the next `j` would
    // rewrite.
    if (store.state.markRange) {
      if (key === "escape" || key === "V" || (key === "v" && event.shift)) {
        store.actions.endMarkRange();
        event.preventDefault();
        return;
      }
      if (!extendsMarkRange(event)) store.actions.endMarkRange();
    }

    switch (key) {
      case "J":
      case "j":
      case "down":
        if ((key === "J" || event.shift) && key !== "down") {
          const ctx = getGroupMoveContext(store.selectedFlatItem());
          if (ctx) store.actions.moveGroupDown(ctx.groupKey, ctx.sessionId);
        } else {
          store.actions.moveSelection(1);
        }
        event.preventDefault();
        break;

      case "K":
      case "k":
      case "up":
        if ((key === "K" || event.shift) && key !== "up") {
          const ctx = getGroupMoveContext(store.selectedFlatItem());
          if (ctx) store.actions.moveGroupUp(ctx.groupKey, ctx.sessionId);
        } else {
          store.actions.moveSelection(-1);
        }
        event.preventDefault();
        break;

      case "e": {
        // Rename the selected header's group, or the selected row's, the way
        // J/K and </> move it. `openRenamePrompt` says why when there is
        // nothing to rename (no grouping, a synthetic header).
        const item = store.selectedFlatItem();
        const ctx = getGroupMoveContext(item);
        store.actions.openRenamePrompt(ctx?.groupKey ?? item?.groupKey ?? "");
        event.preventDefault();
        break;
      }

      case "<": {
        const ctx = getGroupMoveContext(store.selectedFlatItem());
        if (ctx)
          store.actions.moveGroupToEdge(ctx.groupKey, "top", ctx.sessionId);
        event.preventDefault();
        break;
      }

      case ">": {
        const ctx = getGroupMoveContext(store.selectedFlatItem());
        if (ctx)
          store.actions.moveGroupToEdge(ctx.groupKey, "bottom", ctx.sessionId);
        event.preventDefault();
        break;
      }

      case "N":
      case "n":
        if (event.ctrl) {
          store.actions.moveSelection(1);
        } else if (key === "N" || event.shift) {
          // The key this switch reserved for "some later feature". The
          // mnemonic is exact: `n` starts something new from nothing, `N`
          // starts it from something that already exists on GitHub. Scoped
          // like `W` is, to the selected row's repo where there is one.
          //
          // Both spellings are matched for the reason `W`/`w` and `D`/`d`
          // are: terminals disagree about whether a shifted letter arrives
          // as `"N"` or as `"n"` with `shift` set.
          openOnSelection("start");
        } else {
          openNewSession(newSessionContext(store.selectedFlatItem()));
        }
        event.preventDefault();
        break;

      case "G":
      case "g":
        if (key === "G" || event.shift) {
          store.actions.setSelectedIndex(store.flatItems().length - 1);
          pendingG = false;
        } else if (pendingG) {
          store.actions.setSelectedIndex(0);
          pendingG = false;
        } else {
          pendingG = true;
        }
        event.preventDefault();
        break;

      case "return":
      case "enter": {
        const item = store.selectedFlatItem();
        if (item) activateItem(item);
        event.preventDefault();
        break;
      }

      case "space":
      case " ": {
        const item = store.selectedFlatItem();
        if (item?.type === "header") {
          store.actions.markSessions(item.members.map((m) => m.session.id));
        } else if (item?.type === "session")
          store.actions.markSessions([item.filteredSession.session.id]);
        event.preventDefault();
        break;
      }

      case "a":
      case "A":
        store.actions.markAllSessions(key === "A" || event.shift);
        event.preventDefault();
        break;

      case "t":
        store.actions.toggleOrdinarySessions();
        event.preventDefault();
        break;

      case "o": {
        const session = store.selectedSession();
        const pr = session ? branchPR(session, repoFacts.data().repos) : null;
        if (pr) liveEffects.openUrl(pr.href);
        else store.actions.showToast("No GitHub PR on this row");
        event.preventDefault();
        break;
      }

      case "X":
      case "x":
        if (key === "X" || event.shift) {
          const ids = store
            .flatItems()
            .flatMap((item) =>
              item.type === "session" ? [item.filteredSession.session.id] : [],
            );
          if (ids.length > 0) {
            store.actions.showConfirmDialog(null, "kill-all", ids);
          }
        } else {
          const marked = store.markedTargets();
          const sessionToKill = store.selectedSession();
          if (marked.length) {
            store.actions.showConfirmDialog(
              null,
              "kill-group",
              marked.map((s) => s.id),
              bulkTargetsLabel(marked),
            );
            break;
          }
          if (sessionToKill) {
            store.actions.showConfirmDialog(sessionToKill.id, "kill");
          } else if (store.selectedGroupHeader()) {
            store.actions.showGroupKillDialog(
              store.selectedGroupHeader()!.groupKey,
            );
          }
        }
        event.preventDefault();
        break;

      case "W":
      case "w":
        // Shift+W only, like every other capital action in this switch. Both
        // spellings are matched because the key arrives as name `"w"` with
        // `shift` set rather than as `"W"`; gating on the modifier is what
        // keeps a bare `w` from opening a surface that can delete.
        if (key !== "W" && !event.shift) break;
        // Scoped to the selected row's repo when there is one, so `W` on a
        // group behaves like the group menu's item; global otherwise. The
        // panel's own `s` widens from there.
        openOnSelection("worktrees");
        event.preventDefault();
        break;

      case "V":
      case "v":
        // Shift+V only, like every other capital action in this switch
        // (`W` above): the key arrives as `"V"` or as `"v"` with `shift`
        // set, and gating on the modifier keeps a bare `v` inert. It opens
        // a range of marks on the cursor row; the range guard above the
        // switch is what ends an open one.
        if (key !== "V" && !event.shift) break;
        store.actions.startMarkRange();
        event.preventDefault();
        break;

      case "m":
        // The keyboard's way into the right-click menus. Reached only with no
        // menu already open — the block above owns `m` while one is, so the
        // two halves of the toggle are never both live.
        toggleRowMenu();
        event.preventDefault();
        break;

      case "y": {
        // The row menu's Copy item on one key, opening the SAME dialog through
        // the same store action — a shortcut for a read that gets done over and
        // over, not a second copy path.
        const sessionToCopy = store.selectedSession();
        // Silent on a group header, like `r` and `x`; but on a real row with
        // nothing readable, say why. The menu HIDES its item in that case,
        // while a key that is advertised unconditionally has to answer.
        if (!event.shift && sessionToCopy) {
          if (canCopyLastResponse(sessionToCopy)) {
            store.actions.openCopyDialog(sessionToCopy.id);
          } else {
            store.actions.showToast(
              "Nothing to copy: no transcript and no pane",
              3_000,
            );
          }
        }
        // Shift+Y falls through deliberately, as `N` does: every other capital
        // in this switch is its own action, so treating `Y` as `y` would claim
        // a key some later feature wants.
        event.preventDefault();
        break;
      }

      case "/":
        store.actions.enterSearchMode();
        event.preventDefault();
        break;

      case "R":
      case "r":
        if (key === "R" || event.shift) {
          refreshAll();
        } else {
          // With marks, `r` restarts them behind one confirmation that
          // carries the count, the way `x` kills them; the dialog freezes
          // the ids, so a list change under it cannot retarget it. Rows a
          // restart cannot resume in place (invoke-driven, paneless) are
          // left out and named in a toast, never cancelled or sent to a
          // daemon that would refuse them.
          const marked = store.markedTargets();
          const sessionToRestart = store.selectedSession();
          if (marked.length) {
            const targets = marked.filter(bulkRestartable);
            const skipped = marked.length - targets.length;
            if (targets.length === 0) {
              store.actions.showToast(
                `Nothing to restart (${skipped} invoke or no pane)`,
              );
            } else {
              store.actions.showConfirmDialog(
                null,
                "restart-group",
                targets.map((s) => s.id),
                bulkTargetsLabel(targets),
              );
              if (skipped > 0)
                store.actions.showToast(
                  `Skipped ${skipped} (invoke or no pane)`,
                );
            }
          } else if (sessionToRestart) {
            store.actions.showConfirmDialog(sessionToRestart.id, "restart");
          }
        }
        event.preventDefault();
        break;

      case "i": {
        // Interrupt the turn: the marked rows when there are any, the way
        // `x` and `r` take them, otherwise the selected row. Silent on a
        // group header, like `r`. `interruptSessions` filters and explains.
        // Shift+I is left for a later action, as `y` leaves `Y`.
        if (!event.shift) {
          const marked = store.markedTargets();
          const selected = store.selectedSession();
          if (marked.length) interruptSessions(marked);
          else if (selected) interruptSessions([selected]);
        }
        event.preventDefault();
        break;
      }

      case "P":
      case "p":
        if (event.ctrl) {
          store.actions.moveSelection(-1);
          event.preventDefault();
        } else if (key === "P" || event.shift) {
          store.actions.togglePreview();
          event.preventDefault();
        } else {
          store.actions.cyclePrompt();
          event.preventDefault();
        }
        break;

      case "F":
      case "f":
        // Shift+F forks, bare `f` filters. Both spellings of the capital are
        // matched because terminals deliver it as name `"f"` with `shift`
        // set rather than as `"F"`; without the lowercase case the binding
        // would be unreachable.
        if (key === "F" || event.shift) {
          const sessionToFork = store.selectedSession();
          // Silent on a group header, like `r` and `x`; but on a real row
          // that can't be forked, say why. The help overlay lists `F`
          // unconditionally, so silence there reads as a broken key.
          if (sessionToFork) {
            if (canForkSession(sessionToFork)) openForkDialog(sessionToFork);
            else store.actions.showToast(forkRefusalReason(sessionToFork));
          }
        } else {
          store.actions.toggleHideIdle();
        }
        event.preventDefault();
        break;

      case "b":
        store.actions.cycleGroupBy();
        event.preventDefault();
        break;

      case "D":
      case "d":
      case "u":
        // Ctrl+D/U scroll the preview; a bare `d` reviews the working
        // tree, Shift+D the branch. Both spellings of the capital are
        // matched because terminals deliver it as name `"d"` with `shift`
        // set as readily as `"D"`; without the lowercase case the branch
        // review would be unreachable on half of them.
        if (event.ctrl && previewBox()) {
          pagePreview(key === "u" ? -1 : 1);
          event.preventDefault();
        } else if (key !== "u" && !event.ctrl && !props.sidebar) {
          const session = store.selectedSession();
          if (session) reviewSession(session, key === "D" || event.shift);
          event.preventDefault();
        }
        break;

      case "tab":
        // A row with a pane pins at once; a header or paneless row gets a
        // scroll focus, which needs a preview with a body to scroll.
        if (
          store.state.showPreview &&
          ((!store.selectedGroupHeader() &&
            store.selectedSession()?.tmuxPane) ||
            previewBox())
        ) {
          store.actions.enterPreviewFocus();
          event.preventDefault();
        }
        break;

      case "h":
      case "l":
        if (event.meta && store.state.showPreview)
          store.actions.resizePreview(key === "h" ? 5 : -5);
        else if (!event.meta && !props.sidebar && tabs)
          switchMainView(nextView(view(), key === "h" ? -1 : 1));
        event.preventDefault();
        break;

      case "-":
        if (store.state.groupBy !== "none") {
          store.actions.collapseAll();
          event.preventDefault();
        }
        break;

      case "=":
        if (store.state.groupBy !== "none") {
          store.actions.expandAll();
          event.preventDefault();
        }
        break;

      case "z":
        pendingZ = true;
        event.preventDefault();
        break;

      case "?":
        store.actions.toggleHelp();
        event.preventDefault();
        break;

      case ":":
        store.actions.openPalette();
        event.preventDefault();
        break;

      case "q":
      case "escape":
        if (key === "escape" && props.sidebar) break;
        if (props.sidebar) {
          const selfPane = process.env.TMUX_PANE;
          if (selfPane) {
            Bun.spawn(tmuxArgv("kill-pane", "-t", selfPane));
          }
        }
        process.exit(0);

      default:
        if (key >= "1" && key <= "9") {
          const idx = parseInt(key) - 1;
          const sessions = store
            .flatItems()
            .filter((i) => i.type === "session");
          if (idx < sessions.length) {
            const target = sessions[idx];
            if (
              target.type === "session" &&
              target.filteredSession.session.tmuxPane
            ) {
              selectPane(target.filteredSession.session.tmuxPane);
            }
          }
          event.preventDefault();
        }
        break;
    }
  });

  return (
    <TickContext.Provider
      value={{
        tick: store.tick,
      }}
    >
      <box flexDirection="column" width="100%" height="100%">
        <Show
          when={props.sidebar}
          fallback={
            <ViewStrip
              tabs={tabs}
              view={view()}
              scope={store.state.scope}
              sessions={store.filteredSessions().length}
              total={
                store.state.hideIdle ||
                (store.state.searchMode && store.state.searchQuery)
                  ? store.sortedSessions().length
                  : undefined
              }
              hideIdle={store.state.hideIdle}
              connectionState={store.state.connectionState}
              daemonDegraded={store.state.daemonHealth.degraded}
              waiting={store.waitingCount()}
              invokeInFlight={store.invocationInFlightCount()}
              marked={view() === "sessions" ? store.markedTargets().length : 0}
              facts={repoFacts.data().repos}
              onView={switchMainView}
            />
          }
        >
          <Header
            sessionCount={store.filteredSessions().length}
            totalCount={
              store.state.hideIdle ||
              (store.state.searchMode && store.state.searchQuery)
                ? store.sortedSessions().length
                : undefined
            }
            hideIdle={store.state.hideIdle}
            connectionState={store.state.connectionState}
            daemonDegraded={store.state.daemonHealth.degraded}
            dimmed={store.state.previewFocused}
            invokeInFlight={store.invocationInFlightCount()}
            marked={store.markedTargets().length}
            markRange={store.state.markRange !== null}
          />
        </Show>

        <Show when={store.state.searchMode}>
          <SearchInput
            value={store.state.searchQuery}
            onChange={(value) => store.actions.setSearchQuery(value)}
            onSubmit={activateSearchResult}
          />
        </Show>

        {/* The mode's only chrome: one line saying whose response is in hand
            and what the mode wants aimed. It sits where the search input
            does, above the list the pick is being made on. The pane alone
            names the source — the aimed row was just picked FROM this very
            list, and the dialog that follows names both ends in full — and
            the keys are the footer's pick arm's; the sidebar has no footer
            to carry them, so its short form keeps the keys. */}
        <Show when={handoffSource()}>
          {(from: () => EnrichedSession) => (
            <box paddingLeft={1} height={1}>
              <Text fg={theme.mauve}>
                {props.sidebar
                  ? `${HANDOFF_BADGE} pick target · enter · esc`
                  : `${HANDOFF_BADGE} Hand off from ${from().tmuxTarget ?? handoffLabel(from())} · pick a target`}
              </Text>
            </box>
          )}
        </Show>

        <Show when={store.state.error}>
          <box paddingLeft={1} height={1}>
            <Text fg={theme.red}>
              {connectionErrorText(store.state.error ?? "")}
            </Text>
          </box>
        </Show>

        <box flexDirection="row" flexGrow={1}>
          <SessionList
            items={store.flatItems()}
            repoFacts={repoFacts.data()}
            marks={store.state.markedSessions}
            selectedIndex={store.selectedIndex()}
            iconStyle={store.state.iconStyle}
            showPreview={store.state.showPreview}
            previewWidth={store.state.previewWidth}
            activePaneId={store.state.activePaneId}
            activeSessionId={store.state.activeSessionId}
            columns={store.state.columns}
            ageFadeAfter={store.state.ageFadeAfter}
            columnHeader={showColumnHeader(store.state.columnHeader)}
            topLineComesAndGoes={!tabs}
            promptLines={store.state.promptLines}
            // The same "a query is narrowing the list" the flat items are
            // built from, so the block yields exactly when rows carry
            // highlights to show instead.
            searchActive={store.state.searchQuery.trim().length > 0}
            breakpoints={store.state.breakpoints}
            dimmed={store.state.previewFocused}
            sidebar={props.sidebar}
            promptDisplay={store.state.promptDisplay}
            loading={!initialDataReceived()}
            socketError={store.state.tmuxSocketError}
            onActivate={handleRowActivate}
            onContextMenu={handleRowContextMenu}
            onRowAnchor={(resolve) => (rowAnchor = resolve)}
            scrollSync={store.scrollSync()}
            onScrollMoved={
              props.sidebar
                ? (top) => store.actions.setLocalScrollTop(top)
                : undefined
            }
            // A wheel at either end moves no offset, so it never reaches
            // `onUserScroll`, yet it is still a newer action than the click.
            onWheel={props.sidebar ? () => activationToken++ : undefined}
            onUserScroll={
              props.sidebar
                ? (top) => {
                    activationToken++;
                    store.actions.syncSidebarScroll(top);
                  }
                : undefined
            }
            onScrollTopReader={(fn) => {
              readSidebarScrollTop = fn;
            }}
          />
          {/* Only in Sessions: under a panel it would keep capturing the
              selected pane, and its scrollbox would take the panel's keys. */}
          <Show
            when={
              !props.sidebar && store.state.showPreview && view() === "sessions"
            }
          >
            {/* A pinned focus shows its own session, drawn or not; only
                an unpinned preview follows the cursor (and its headers).
                A Lost pin captures nothing (see LostPreview). */}
            <Show
              when={lostPinLabel() === null}
              fallback={
                <LostPreview
                  label={lostPinLabel() ?? ""}
                  width={store.state.previewWidth}
                />
              }
            >
              <Show
                when={!store.focusedSession() && store.selectedGroupHeader()}
                fallback={
                  <Preview
                    session={store.focusedSession() ?? store.selectedSession()}
                    emptyText={
                      store.selectedFlatItem()?.type === "ordinary"
                        ? "No agent in this tmux session"
                        : undefined
                    }
                    facts={repoFacts.data().repos}
                    headerPR={repoFacts.data().headerPR}
                    onScrollboxRef={(ref) => (previewBoxes.sessions = ref)}
                    iconStyle={store.state.iconStyle}
                    width={store.state.previewWidth}
                    focused={
                      store.previewFocus().kind === "bound" ||
                      store.previewFocus().kind === "scroll"
                    }
                    refreshKey={previewRefreshKey()}
                    visible={pickerVisibility?.visible()}
                    searchQuery={
                      store.state.searchMode
                        ? store.state.searchQuery
                        : undefined
                    }
                  />
                }
              >
                {(header: () => Extract<FlatItem, { type: "header" }>) => (
                  <GroupPreview
                    header={header()}
                    facts={repoFacts.data().repos}
                    headerPR={repoFacts.data().headerPR}
                    sessions={store.selectedGroupSessions()}
                    onScrollboxRef={(ref) => (previewBoxes.sessions = ref)}
                    iconStyle={store.state.iconStyle}
                    width={store.state.previewWidth}
                  />
                )}
              </Show>
            </Show>
          </Show>
        </box>

        <Show when={!props.sidebar}>
          <Footer
            searchMode={store.state.searchMode}
            confirmMode={store.state.confirmMode}
            helpMode={store.state.showHelp}
            previewFocused={store.state.previewFocused}
            previewFocusKind={store.previewFocus().kind}
            previewFocusName={focusedName()}
            groupBy={store.state.groupBy}
            newSessionMode={store.state.newSession !== null}
            newSessionOption={newSessionOptionMode()}
            handoffPickMode={store.state.handoffPick !== null}
            handoffDialogMode={store.state.handoffDialog !== null}
            copyDialogMode={store.state.copyDialog !== null}
            markRangeMode={store.state.markRange !== null}
            markedCount={store.markedTargets().length}
            paletteMode={store.state.palette !== null}
            renameMode={store.state.palette?.rename !== undefined}
            view={view()}
            tabs={tabs}
          />
        </Show>

        <Show when={store.state.worktrees}>
          {(panel: () => NonNullable<typeof store.state.worktrees>) => (
            <WorktreesPanel
              onModalChange={setWorktreeModal}
              onRepoPreview={setWorktreeRepoPreview}
              activeSessionId={store.state.activeSessionId}
              facts={repoFacts.data()}
              showPreview={!props.sidebar && store.state.showPreview}
              previewWidth={store.state.previewWidth}
              previewFocused={store.state.previewFocused}
              onPreviewScrollbox={(ref) => (previewBoxes.worktrees = ref)}
              sessionById={sessionById}
              memory={
                worktreeMemory?.scope === store.state.scope
                  ? worktreeMemory
                  : undefined
              }
              onRemember={(value) => {
                worktreeMemory = value;
              }}
              embedded={!props.sidebar}
              tabs={tabs}
              enabled={panelOwnsKeys()}
              onNavigate={navigateView}
              onScope={store.actions.setScope}
              onRefresh={refreshAll}
              onNew={(cwd) => {
                const scope = store.state.scope;
                // The panel stays up behind the dialog, dimmed.
                openNewSession({
                  cwd,
                  returnToWorktrees: {
                    scope,
                    cursor: worktreeMemory?.cursor ?? cwd,
                  },
                });
              }}
              onRestart={(id) => store.actions.showConfirmDialog(id, "restart")}
              onKillAll={(ids) => {
                if (ids.length)
                  store.actions.showConfirmDialog(
                    null,
                    "kill-group",
                    ids,
                    "Sessions in these worktrees",
                  );
              }}
              repo={store.state.scope}
              cwd={pickerCwd()}
              compact={props.sidebar}
              iconStyle={store.state.iconStyle}
              initialCursor={panel().initialCursor}
              isReturn={panel().isReturn}
              onClose={store.actions.hideWorktrees}
              onJump={jumpToWorktreeSession}
              onSpawn={spawnInWorktree}
              effects={liveEffects}
              // Review suspends the renderer into a full-screen tool, which
              // the sidebar has neither the room nor the focus for — the same
              // reason its `d` key is inert on a session row.
              onReview={props.sidebar ? undefined : reviewWorktree}
              dimmed={store.state.newSession !== null}
            />
          )}
        </Show>

        <Show when={store.state.sourcePicker}>
          {(picker: () => NonNullable<typeof store.state.sourcePicker>) => (
            <SourcePicker
              facts={repoFacts.data()}
              activeSessionId={store.state.activeSessionId}
              effects={liveEffects}
              showPreview={!props.sidebar && store.state.showPreview}
              previewWidth={store.state.previewWidth}
              previewFocused={store.state.previewFocused}
              onPreviewScrollbox={(ref) => (previewBoxes.start = ref)}
              memory={
                sourceMemory?.scope === store.state.scope
                  ? sourceMemory
                  : undefined
              }
              onRemember={(value) => {
                sourceMemory = value;
              }}
              embedded={!props.sidebar}
              tabs={tabs}
              enabled={panelOwnsKeys()}
              onNavigate={navigateView}
              onScope={store.actions.setScope}
              onRefresh={refreshAll}
              onNew={(cwd) => {
                const marker = sourcesReturn({
                  repoRoot: store.state.scope ?? cwd,
                  cursor: sourceMemory?.cursor ?? "",
                  filter: sourceMemory?.filter ?? "",
                });
                // PRs & issues stays up behind the dialog, dimmed.
                openNewSession({ cwd, returnToSources: marker });
              }}
              onRestart={(id) => store.actions.showConfirmDialog(id, "restart")}
              onKill={(ids) =>
                store.actions.showConfirmDialog(
                  null,
                  "kill-group",
                  ids,
                  "Sessions on these checkouts",
                )
              }
              onReview={
                props.sidebar
                  ? undefined
                  : (target) =>
                      reviewWorktree({
                        ...target,
                        panelScope: store.state.scope,
                        returnToSources: sourcesReturn({
                          repoRoot: store.state.scope ?? target.path,
                          cursor: target.cursor,
                          filter: target.filter,
                        }),
                      })
              }
              dimmed={store.state.newSession !== null}
              repo={store.state.scope}
              cwd={pickerCwd()}
              compact={props.sidebar}
              iconStyle={store.state.iconStyle}
              initialCursor={picker().initialCursor}
              initialFilter={
                picker().initialFilter ||
                (sourceMemory?.scope === store.state.scope
                  ? sourceMemory.filter
                  : undefined)
              }
              origin={picker().origin}
              onClose={closeSourcePicker}
              onPickPR={spawnFromSourcePR}
              onPickIssue={spawnFromSourceIssue}
              onOpenWorktree={openWorktreeFromSources}
            />
          )}
        </Show>

        <Show when={store.state.confirmMode}>
          <ConfirmationDialog
            session={getSessionById(store.state.confirmSessionId || "")}
            action={store.state.confirmAction}
            sessionCount={
              store.state.confirmAction === "send-review"
                ? pendingReviewNoteCount()
                : store.state.confirmAction === "kill-group" ||
                    store.state.confirmAction === "kill-all" ||
                    store.state.confirmAction === "restart-group"
                  ? store.state.confirmSessionIds.length
                  : store.filteredSessions().length
            }
            groupLabel={store.state.confirmLabel ?? undefined}
            onConfirm={confirmDialogAction}
            onCancel={cancelConfirmDialog}
          />
        </Show>

        <Show when={store.state.newSession}>
          {(draft: () => NonNullable<typeof store.state.newSession>) => (
            <NewSessionDialog
              draft={draft()}
              agents={spawnableAgents()}
              agentsError={agentsError()}
              onFocusField={store.actions.setNewSessionField}
              onOpenDropdown={store.actions.openNewSessionDropdown}
              onCloseDropdown={store.actions.closeNewSessionDropdown}
              onSelectOption={commitDropdown}
              onPromptInput={store.actions.setNewSessionPrompt}
              onWorktreeNameInput={store.actions.setNewSessionWorktreeName}
              onSubmit={() => void submitNewSession()}
              onCancel={cancelNewSession}
            />
          )}
        </Show>

        {/* Over the new-session dialog on purpose: the dialog is left open so
            a refused move can be corrected in place, and this is the record of
            what that refusal left behind. */}
        <Show when={store.state.notice}>
          {(notice: () => NonNullable<typeof store.state.notice>) => (
            <NoticeDialog
              title={notice().title}
              lines={notice().lines}
              onDismiss={dismissNotice}
            />
          )}
        </Show>

        <Show when={upgradeNoticeOpen()}>
          <UpgradeNotice onDismiss={dismissUpgradeNotice} />
        </Show>

        <Show when={store.state.copyDialog}>
          {(copy: () => NonNullable<typeof store.state.copyDialog>) => (
            <CopyDialog
              // The row can leave the board under an open dialog; the dialog
              // stays (Enter then reports the loss rather than copying), so
              // the title falls back to the id it still holds.
              label={(() => {
                const session = copyDialogSession();
                return session ? handoffLabel(session) : copy().sessionId;
              })()}
              turns={copy().turns}
              onSubmit={commitCopyDialog}
              onCancel={store.actions.closeCopyDialog}
            />
          )}
        </Show>

        <Show when={store.state.handoffDialog}>
          {(handoff: () => NonNullable<typeof store.state.handoffDialog>) => (
            <HandoffDialog
              from={handoffEndpoint(
                handoffDialogSession("fromSessionId"),
                handoff().fromSessionId,
              )}
              to={handoffEndpoint(
                handoffDialogSession("toSessionId"),
                handoff().toSessionId,
              )}
              turns={handoff().turns}
              note={handoff().note}
              field={handoff().field}
              onNoteInput={store.actions.setHandoffDialogNote}
              onFocusField={store.actions.setHandoffDialogField}
              onSubmit={commitHandoffDialog}
              onCancel={store.actions.closeHandoffDialog}
            />
          )}
        </Show>

        <Show when={store.state.showHelp}>
          <HelpOverlay
            sidebar={props.sidebar}
            reviewable={reviewEnabled}
            view={view()}
            tabs={tabs}
            onScrollboxRef={(ref) => (helpScrollbox = ref)}
          />
        </Show>
        <Show when={store.state.contextMenu}>
          {(cm: () => NonNullable<typeof store.state.contextMenu>) => (
            <ContextMenu
              openGeneration={menuOpenGeneration()}
              x={cm().x}
              y={cm().y}
              items={sessionMenuItems()}
              reservedRows={sessionMenuReservedRows()}
              highlight={cm().highlight}
              onClose={store.actions.hideContextMenu}
            />
          )}
        </Show>

        <Show when={store.state.groupContextMenu}>
          {(cm: () => NonNullable<typeof store.state.groupContextMenu>) => (
            <ContextMenu
              openGeneration={menuOpenGeneration()}
              x={cm().x}
              y={cm().y}
              items={groupMenuItems()}
              highlight={cm().highlight}
              onClose={store.actions.hideGroupContextMenu}
            />
          )}
        </Show>

        <Show when={store.state.palette?.rename}>
          {(rename: () => { groupKey: string; label: string }) => (
            <RenamePrompt
              label={rename().label}
              value={store.state.palette?.query ?? ""}
              onInput={(name) => store.actions.setPaletteQuery(name)}
              onSubmit={() => store.actions.commitRenamePrompt()}
              mergesInto={store.renameMergeTarget()}
            />
          )}
        </Show>
        <Show when={store.state.palette?.rename ? null : store.state.palette}>
          {(open: () => NonNullable<typeof store.state.palette>) => (
            <CommandPalette
              query={open().query}
              matches={paletteMatches()}
              highlight={open().highlight}
              onQuery={(query) => store.actions.setPaletteQuery(query)}
              onSubmit={runActivePaletteCommand}
              onRun={runPaletteCommand}
            />
          )}
        </Show>

        {/* Transient feedback, rendered in every mode: the one-shot and persistent
            pickers need the switch-failure toast too, not just the sidebar. */}
        <Show when={store.state.toastMessage}>
          <Toast message={store.state.toastMessage!} fit={store.toastFit()} />
        </Show>
      </box>
    </TickContext.Provider>
  );
}
