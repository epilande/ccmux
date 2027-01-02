import type { RepoFactsResponse } from "../../daemon/repo-facts";
import { branchPRs, factsText } from "../utils/repo-facts";
import type { Accessor, Component, Setter } from "solid-js";
import {
  createComputed,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import type { MouseEvent, ScrollBoxRenderable } from "@opentui/core";
import { useSharedTerminalDimensions } from "../utils/use-shared-dimensions";
import type { EnrichedSession, TmuxSocketError } from "../../types";
import type { IconStyle } from "../../lib/icons";
import type {
  ColumnsConfig,
  BreakpointConfig,
  PromptDisplay,
} from "../../lib/preferences";
import {
  DEFAULT_BREAKPOINTS,
  DEFAULT_PROMPT_DISPLAY,
} from "../../lib/preferences";
import {
  type FlatItem,
  flatItemIdentity,
  NEEDS_YOU_GROUP_KEY,
  ORDINARY_GROUP_KEY,
  getSessionIndex,
  groupSources,
  scrollTarget,
  itemVisualHeight,
  toVisualLine,
} from "../utils/grouping";
import { SessionItem } from "./SessionItem";
import { OrdinarySessionItem } from "./OrdinarySessionItem";
import { GroupHeader, type HeaderNotice } from "./GroupHeader";
import type { HeaderCells, ResolvedColumns } from "./session-columns";
import {
  resolveLayout,
  applyPromptDisplay,
  columnHeaderCells,
  labelsToolCell,
  TOOL_LABEL,
  prColumnWidth,
  sizePrColumn,
  windowColumnWidth,
  sizeWindowColumn,
  sameColumns,
  sizePaneCells,
  drawsPaneTarget,
  hasHeaderLabels,
  rowHasContent,
  normalizePrompt,
  promptBlockWidth,
  withoutPrompt,
  withoutFlexText,
  EMPTY_PROMPT_BLOCK,
  PROMPT_BLOCK_MIN_WIDTH,
} from "./session-columns";
import { createPromptBlockCache } from "./prompt-block-cache";
import { theme } from "../theme";
import { TEXT_ROLES } from "../text-roles";
import { Text } from "./Text";
import {
  socketErrorMessage,
  socketRecoveryHint,
  type SocketRecoveryHint,
} from "../../lib/tmux-socket";
import { displayWidth, padStartWidth } from "../utils/format";

interface SessionListProps {
  items: FlatItem[];
  repoFacts?: RepoFactsResponse;
  marks?: Set<string>;
  selectedIndex: number;
  iconStyle?: IconStyle;
  showPreview?: boolean;
  previewWidth: number;
  activePaneId?: string | null;
  activeSessionId?: string | null;
  columns?: ColumnsConfig;
  breakpoints?: BreakpointConfig;
  dimmed?: boolean;
  ageFadeAfter?: number;
  sidebar?: boolean;
  /**
   * Draw the column-header line above the rows. The list still withholds it
   * on a terminal below the `md` breakpoint, and when the resolved layout
   * leaves nothing to label.
   */
  columnHeader?: boolean;
  /** The picker with its tabs off, whose top line exists only while it has a
   *  signal: its coming or going must not undo the user's own scroll. */
  topLineComesAndGoes?: boolean;
  /** Prompt display mode (cycled by the `p` key): inline, own row, or off. */
  promptDisplay?: PromptDisplay;
  /** Height of the wrapped prompt block, in lines. 0 (the default) is off. */
  promptLines?: number;
  /**
   * Whether a search query is currently narrowing the list.
   *
   * The block yields to the one-line `prompt` cell while it is: that cell is
   * the only place a row draws its match highlights, the older-prompt match
   * line, the transcript snippet and the `[pane]`/`[transcript]`/`[cwd]`
   * source tag, and a result with no visible reason for matching is worse
   * than a prompt with less room.
   */
  searchActive?: boolean;
  loading?: boolean;
  /** Set when the daemon cannot reach its tmux server; replaces the empty
   *  state, which would otherwise read as "no agents are running". */
  socketError?: TmuxSocketError | null;
  onActivate?: (item: FlatItem, index: number) => void;
  onContextMenu?: (item: FlatItem, index: number, event: MouseEvent) => void;
  /**
   * Hands the parent a way to ASK where a row currently sits on screen, for
   * the keyboard path that opens a row menu without a pointer to anchor on.
   *
   * A pull rather than a push: the answer changes with every scroll, resize
   * and row that grows a subtitle, and a pushed one would either be stale by
   * the time a key was pressed or cost a callback per frame to keep fresh.
   * This is the only place the geometry is known — the row heights, the
   * scroll offset and the viewport's own position all live here.
   */
  onRowAnchor?: (resolve: RowAnchor) => void;
  /** Cross-sidebar vertical scroll synchronization signal */
  scrollSync?: { top: number; generation: number } | null;
  /** Fired on every wheel notch over the list, including one that moves
   *  nothing because the offset is already at that end */
  onWheel?: () => void;
  /** Fired only on user-initiated scroll (mouse wheel / scrollbar) */
  onUserScroll?: (scrollTop: number) => void;
  /** Fired whenever scrollTop changes (user or programmatic) */
  onScrollMoved?: (scrollTop: number) => void;
  /** Hands parent a synchronous reader for the live scrollTop */
  onScrollTopReader?: (read: () => number) => void;
}

/** Where a flat-item row is on screen right now, or null when it is not
 *  drawn (no list, or an index outside it). */
export type RowAnchor = (index: number) => { x: number; y: number } | null;

/**
 * Whether a row represents the active tmux pane. Guards `tmuxPane !== null`
 * so a paneless synthetic invoke row (tmuxPane null) never equals a null
 * `activePaneId` and gets falsely highlighted as the active pane.
 */
export function isActivePaneRow(
  session: { tmuxPane: string | null },
  activePaneId: string | null | undefined,
): boolean {
  return session.tmuxPane !== null && session.tmuxPane === activePaneId;
}

/**
 * The marker a renamed or merged group's header carries after its count, so
 * the list itself says a group is not under its derived name: the sidebar
 * and a picker with the preview closed have nothing else that does. It is
 * the header's `notice`, so it never drops: `from px-api` or `3 sources`
 * (the group preview's vocabulary) where the label still fits beside it,
 * else a single `*`. Dimmed where the theme allows (`TEXT_ROLES`), with its
 * own color on a selected row's raised background.
 */
export function aliasNotice(
  item: Extract<FlatItem, { type: "header" }>,
): HeaderNotice | undefined {
  const sources = groupSources(item.groupKey, item.rawKeys);
  if (!sources) return undefined;
  return {
    text:
      sources.length === 1 ? `from ${sources[0]}` : `${sources.length} sources`,
    short: "*",
    color: TEXT_ROLES.groupMarker.fg(),
    selectedColor: TEXT_ROLES.groupMarkerSelected.fg(),
  };
}

/** Columns a keyboard-opened row menu is inset from the list's left edge, so
 *  the row it belongs to is still identifiable underneath it. */
const ROW_MENU_INDENT = 2;

export const SessionList: Component<SessionListProps> = (props) => {
  let scrollboxRef: ScrollBoxRenderable | undefined;
  const promptBlockCache = createPromptBlockCache(normalizePrompt);
  const [scrollboxLayout, setScrollboxLayout] = createSignal(0);
  // Columns the scrollbox's viewport is narrower than the list: the
  // scrollbar and content inset the rows are laid out inside. The header
  // line renders OUTSIDE the scrollbox and pads by this much on the right so
  // its cells end on the same column the rows' do.
  const [viewportInset, setViewportInset] = createSignal(0);
  const dims = useSharedTerminalDimensions();
  const effectiveWidth = () =>
    props.showPreview
      ? Math.floor((dims().width * (100 - props.previewWidth)) / 100)
      : dims().width;

  /**
   * Whether rows draw the wrapped block at all, decided ONCE for the list.
   *
   * The same answer has to reach two places (the block itself, and the
   * `prompt` cell the block replaces) and they must never disagree, or a
   * width where the block yields would show no prompt at all. So the three
   * ways it yields (turned off, a search is running, a rail too narrow for a
   * readable wrap) live here rather than at either use site.
   */
  const blockActive = () =>
    (props.promptLines ?? 0) > 0 &&
    // `promptDisplay: "off"` means no prompt anywhere, and the `p` key cycles
    // it live — so it hides the block too rather than leaving one prompt
    // surface the toggle cannot reach.
    props.promptDisplay !== "off" &&
    !props.searchActive &&
    promptBlockWidth(effectiveWidth()) >= PROMPT_BLOCK_MIN_WIDTH;

  // Resolved once here for every row (the layout is identical across
  // rows at a given width/config) and passed down to each SessionItem.
  // The scroll-target math below reads the same object, so row heights
  // and scroll positions can't disagree.
  const displayed = createMemo(() => {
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

  const enriched = (item: Extract<FlatItem, { type: "session" }>) =>
    enrichedSession(item.filteredSession.session);
  function enrichedSession(session: EnrichedSession) {
    if (!props.repoFacts) return session;
    return {
      ...session,
      branchPRs: props.repoFacts.headerPR
        ? branchPRs(session, props.repoFacts.repos)
        : [],
    };
  }

  /**
   * One width for the list's right-side `pr` column (see `sizePrColumn`).
   * Its own memo so that a list update which changes no badge, which is
   * nearly every one, leaves the number, and so the layout, untouched. The
   * sidebar keeps its badge sized per row: it has no header to label the
   * column, and a 30-column rail cannot spare a blank one.
   */
  const prWidth = createMemo(() => {
    if (props.sidebar) return 0;
    const entry = displayed().row1.right.find((e) => e.field === "pr");
    if (!entry) return 0;
    return prColumnWidth(
      props.items.flatMap((item) =>
        item.type === "session" ? [enriched(item)] : [],
      ),
      entry.mode,
    );
  });

  /**
   * One width for the list's window column (see `sizeWindowColumn`): 3
   * columns while every index is below 100, wider once a 3-digit or
   * larger index shows up. Unlike the `pr` width above, the sidebar
   * needs it too, because the window field can be opted into the
   * sidebar layout. Every session
   * in the list counts, not just the visible rows: a collapsed group holds
   * members on its header, so scanning only session rows would widen
   * the column from 3 to 4 when the group expands.
   */
  const windowWidth = createMemo(() => {
    const layout = displayed();
    const rows = [
      ...layout.row1.left,
      ...layout.row1.right,
      ...layout.row2.left,
      ...layout.row2.right,
    ];
    if (!rows.some((e) => e.field === "window")) return 0;
    return windowColumnWidth(
      props.items.flatMap((item) =>
        item.type === "session"
          ? [enriched(item)]
          : item.type === "header"
            ? item.members.map((fs) => fs.session)
            : [],
      ),
    );
  });

  const widthSized = createMemo(() => {
    const sized = props.sidebar
      ? displayed()
      : sizePrColumn(displayed(), prWidth());
    return sizeWindowColumn(sized, windowWidth());
  });

  /**
   * The list's layout. On a tight sidebar its `agent` and `pane` columns take
   * one width for every row (see `sizePaneCells`), collapsed members included
   * for the reason `windowWidth` gives. Equal layouts keep the old object, so
   * an update that changes no width remounts no cell.
   */
  const layout = createMemo(
    () => {
      const cols = widthSized();
      const cells = [cols.row1, cols.row2].flatMap((r) => [
        ...r.left,
        ...r.right,
      ]);
      if (!props.sidebar || !cells.some((e) => e.field === "pane")) return cols;
      const sessions = props.items.flatMap((item) =>
        item.type === "session"
          ? [enriched(item)]
          : item.type === "header"
            ? item.members.map((fs) => enrichedSession(fs.session))
            : [],
      );
      return sizePaneCells(
        cols,
        sessions,
        effectiveWidth(),
        true,
        props.iconStyle,
      );
    },
    undefined,
    { equals: (a, b) => !!a && !!b && sameColumns(a, b) },
  );

  /**
   * The layout for a row whose block is drawn and whose agent DID write a
   * summary: the block renders the same text a `prompt` cell would, so that
   * cell goes, while `summary` keeps its place on the identity line.
   */
  const withBlock = createMemo(() => withoutPrompt(layout()));

  /**
   * The layout for a row whose block is drawn and whose agent wrote NO
   * summary: its `summary` cell could only fall back to the prompt, which is
   * exactly what the block below is already printing, so the row lays out
   * with no flexible text cell at all.
   */
  const withBlockNoSummary = createMemo(() => withoutFlexText(layout()));

  /**
   * The layout THIS row is measured and drawn by.
   *
   * Per row rather than per list because the block's yield rule is a property
   * of the session: two rows in one list can disagree about whether their
   * flexible cell would merely repeat the block. Both the height math below
   * and the `layout` prop read this same call, so a row can never be measured
   * by one shape and drawn by another.
   */
  const rowLayout = (session: EnrichedSession): ResolvedColumns => {
    if (!blockActive()) return layout();
    // `== null`, not `=== null`: a picker on this build can be talking to a
    // daemon that predates the field (the machine-wide daemon runs whatever
    // was linked until it auto-restarts), and `undefined` there means "no
    // summary", not "a summary I must make room for". Every other read of
    // the field is loose or truthy for the same reason.
    return session.summary == null ? withBlockNoSummary() : withBlock();
  };

  /**
   * The wrapped prompt block, resolved HERE rather than in the row, for the
   * same reason `layout` is: the scroll math below and the renderer must
   * agree on the row's height, and the only way they cannot disagree is to
   * derive both from one array. The row draws exactly these lines; the row
   * is exactly this many lines tall.
   *
   * Memoized per session (see `prompt-block-cache.ts`): the measurement pass
   * asks for every preceding row's block on every call, and an unchanged
   * session must hand back the same array so the row's `<For>` stays still.
   */
  const promptBlock = (session: EnrichedSession): string[] => {
    if (!blockActive()) return EMPTY_PROMPT_BLOCK;
    // Raw, not normalized: the cache normalizes on a miss, so the two regex
    // passes do not run on every one of the measurement pass's reads.
    return promptBlockCache.lines(
      session.id,
      session.lastPrompt ?? "",
      promptBlockWidth(effectiveWidth()),
      props.promptLines ?? 0,
    );
  };

  // The cache only ever grows by session id, so retire the ids that left.
  createEffect(() => {
    promptBlockCache.retain(
      props.items.flatMap((item) =>
        item.type === "session" ? [item.filteredSession.session.id] : [],
      ),
    );
  });

  const sessionLines = (
    _: EnrichedSession,
    item: Extract<FlatItem, { type: "session" }>,
  ) => {
    // What the row itself is given: a PR badge takes room the pane cell needs.
    const session = enriched(item);
    const layout = rowLayout(session);
    const bandTarget =
      props.sidebar &&
      item.groupKey === NEEDS_YOU_GROUP_KEY &&
      session.tmuxTarget &&
      !drawsPaneTarget(layout, session);
    return (
      1 +
      (rowHasContent(session, layout.row2) ? 1 : 0) +
      promptBlock(session).length +
      (bandTarget ? 1 : 0)
    );
  };

  let initialScrollDone = false;
  let prevViewportHeight = 0;
  let prevTerminalHeight = 0;
  let prevLayout: ResolvedColumns | undefined;
  let prevBlockKey = "";
  let prevItems: FlatItem[] | undefined;
  let prevSelectedIndex = -1;
  let prevSelectedKey: string | null = null;
  let prevSelectedSpan = "";
  let prevSyncGeneration = 0;
  let pendingLayoutScroll = false;
  let suppressSelectionScroll = false;
  /** The user, here or in a peer sidebar, chose an offset for the current
   *  selection, so a layout that moves the selected row must not override it. */
  let userScrolled = false;
  let scrollInputActive = false;

  /** Marks scroll changes as the user's while one input event is dispatched.
   *  OpenTUI scrolls synchronously on input, but also moves the offset itself
   *  when layout shrinks, and emits the same `change` for both. */
  function markScrollInput(): void {
    scrollInputActive = true;
    queueMicrotask(() => {
      scrollInputActive = false;
    });
  }

  createEffect(() => {
    // Re-run once the scrollbox gets real dimensions (and on later resizes).
    // The scrollbox mounts in the same update that delivers the first
    // sessions, so this effect's initial run can land before yoga has
    // measured it: scrollTo clamps against a zero-size viewport/content and
    // the initial scroll-into-view is silently lost.
    void scrollboxLayout();
    const items = props.items;
    const index = props.selectedIndex;
    const sync = props.scrollSync ?? null;
    // Not `layout()`: another row's update can resize its columns, and that
    // must not pull a list the user scrolled back to the selected row.
    const currentLayout = widthSized();
    const currentBlockKey = blockActive()
      ? `${props.promptLines ?? 0}:${promptBlockWidth(effectiveWidth())}`
      : "off";
    if (!scrollboxRef || items.length === 0) return;

    const viewportHeight = scrollboxRef.viewport?.height ?? 0;
    const contentHeight = scrollboxRef.content?.height ?? 0;
    if (viewportHeight <= 0 || contentHeight <= 0) return;

    const validIndex = index >= 0 && index < items.length;
    // One row changed because a line above the list came or went, not the
    // search box (two rows) or the terminal. Compared only on a change: the terminal's size is known a
    // layout before the viewport's. A cursor already off screen then is one
    // the user scrolled away from, and stays where they left it.
    const terminalHeight = dims().height;
    const keepsUserScroll =
      !!props.topLineComesAndGoes &&
      validIndex &&
      Math.abs(viewportHeight - prevViewportHeight) === 1 &&
      terminalHeight === prevTerminalHeight &&
      scrollTarget(
        items,
        index,
        scrollboxRef.scrollTop,
        prevViewportHeight,
        sessionLines,
      ) !== null;
    if (viewportHeight !== prevViewportHeight)
      prevTerminalHeight = terminalHeight;
    const selectedKey = validIndex ? flatItemIdentity(items[index]!) : null;
    // The lines the selected row occupies. They move on a resort, but also
    // under an unchanged index when rows above it, or the row itself, grow.
    const selectedSpan = validIndex
      ? `${toVisualLine(items, index, sessionLines)}:${itemVisualHeight(items, index, sessionLines)}`
      : "";

    if (sync && sync.generation !== prevSyncGeneration) {
      prevSyncGeneration = sync.generation;
      initialScrollDone = true;
      prevViewportHeight = viewportHeight;
      prevLayout = currentLayout;
      prevBlockKey = currentBlockKey;
      prevItems = items;
      prevSelectedIndex = index;
      const selectionUnchanged = selectedKey === prevSelectedKey;
      if (!selectionUnchanged) userScrolled = false;
      prevSelectedKey = selectedKey;
      prevSelectedSpan = selectedSpan;
      pendingLayoutScroll = false;
      suppressSelectionScroll = false;
      const topBefore = scrollboxRef.scrollTop;
      scrollboxRef.scrollTo(sync.top);
      // A sync does not say why the peer is at this offset. With the selection
      // out of view, or unchanged while the offset moved, the peer scrolled.
      const top = scrollboxRef.scrollTop;
      if (
        (selectionUnchanged && top !== topBefore) ||
        (validIndex &&
          scrollTarget(items, index, top, viewportHeight, sessionLines) !==
            null)
      ) {
        userScrolled = true;
      }
      return;
    }

    if (!validIndex) {
      prevLayout = currentLayout;
      prevBlockKey = currentBlockKey;
      pendingLayoutScroll = false;
      return;
    }

    if (suppressSelectionScroll) {
      suppressSelectionScroll = false;
      pendingLayoutScroll = false;
      initialScrollDone = true;
      prevViewportHeight = viewportHeight;
      prevLayout = currentLayout;
      prevBlockKey = currentBlockKey;
      prevItems = items;
      prevSelectedIndex = index;
      if (selectedKey !== prevSelectedKey) userScrolled = false;
      prevSelectedKey = selectedKey;
      prevSelectedSpan = selectedSpan;
      return;
    }

    const isInitialLayout = !initialScrollDone;
    const viewportResized =
      !isInitialLayout &&
      viewportHeight !== prevViewportHeight &&
      !keepsUserScroll;
    const layoutChanged =
      !isInitialLayout &&
      (currentLayout !== prevLayout || currentBlockKey !== prevBlockKey);
    const selectionChanged =
      !isInitialLayout &&
      (items === prevItems
        ? index !== prevSelectedIndex || selectedKey !== prevSelectedKey
        : selectedKey !== prevSelectedKey);
    if (selectionChanged) userScrolled = false;
    const selectedRowMoved =
      !isInitialLayout && selectedSpan !== prevSelectedSpan && !userScrolled;

    if (layoutChanged) {
      pendingLayoutScroll = true;
    }
    if (selectionChanged) {
      pendingLayoutScroll = false;
    }

    initialScrollDone = true;
    prevViewportHeight = viewportHeight;
    prevLayout = currentLayout;
    prevBlockKey = currentBlockKey;
    prevItems = items;
    prevSelectedIndex = index;
    prevSelectedKey = selectedKey;
    prevSelectedSpan = selectedSpan;

    if (
      !isInitialLayout &&
      !viewportResized &&
      !selectionChanged &&
      !selectedRowMoved &&
      !pendingLayoutScroll
    ) {
      return;
    }

    const target = scrollTarget(
      items,
      index,
      scrollboxRef.scrollTop,
      viewportHeight,
      sessionLines,
    );
    if (target === null) {
      pendingLayoutScroll = false;
    } else {
      scrollboxRef.scrollTo(target);
      userScrolled = false;
      pendingLayoutScroll = contentHeight < target + viewportHeight;
    }
  });

  /**
   * The screen position of row `index`, for a menu opened from the keyboard.
   *
   * The same visual-line arithmetic the scroll effect above runs, less the
   * scroll offset and plus the viewport's own origin — so the answer is in
   * the absolute screen coordinates a mouse event would have carried, which
   * is what `ContextMenu` clamps against.
   */
  const rowAnchor: RowAnchor = (index) => {
    const scrollbox = scrollboxRef;
    if (!scrollbox || index < 0 || index >= props.items.length) return null;
    const line =
      toVisualLine(props.items, index, sessionLines) - scrollbox.scrollTop;
    return {
      // Indented off the list's left edge: the menu covers the row it belongs
      // to either way, and leaving the selection marker and status glyph
      // visible is what says WHICH row it came from.
      x: scrollbox.viewport.x + ROW_MENU_INDENT,
      y: scrollbox.viewport.y + line,
    };
  };

  const headerFacts = (item: Extract<FlatItem, { type: "header" }>) => {
    const root = item.repoRoot;
    if (
      !root ||
      !item.members.every(
        (m) => (m.session.mainRepoRoot ?? m.session.worktreeRoot) === root,
      )
    )
      return undefined;
    return props.repoFacts?.repos.find((r) => r.repoRoot === root);
  };
  /**
   * Rows are keyed by {@link flatItemIdentity}, not by FlatItem object: a
   * search keystroke rebuilds every row's highlights, and a band move changes
   * a row's group, and either would otherwise remount the row. A kept row
   * reads its current item through `item()`, so every prop below, and both
   * handlers, must read it at use time rather than capture it at mount.
   */
  // Written by the memo that `For` reads, so a row created in this pass starts
  // from this pass's item.
  let itemByKey = new Map<string, FlatItem>();
  const rowSetters = new Map<string, Setter<FlatItem>>();
  const itemKeys = createMemo(() => {
    itemByKey = new Map(props.items.map((i) => [flatItemIdentity(i), i]));
    return [...itemByKey.keys()];
  });
  // One plain pass hands each kept row its new item. A setter given the same
  // object notifies nobody, and the store returns the same object for a row
  // it did not change, so a rebuild reaches only the rows that did change.
  // A key on its way out is skipped, leaving `For` to dispose the row.
  createComputed(() => {
    itemKeys();
    for (const [key, set] of rowSetters) {
      const item = itemByKey.get(key);
      if (item) set(() => item);
    }
  });
  const renderItem = (key: string, index: Accessor<number>) => {
    const [item, setItem] = createSignal(itemByKey.get(key)!);
    rowSetters.set(key, setItem);
    onCleanup(() => {
      if (rowSetters.get(key) === setItem) rowSetters.delete(key);
    });
    const onActivate = props.onActivate
      ? () => {
          suppressSelectionScroll = true;
          try {
            props.onActivate!(item(), index());
          } finally {
            suppressSelectionScroll = false;
          }
        }
      : undefined;
    const onContextMenu = props.onContextMenu
      ? (event: MouseEvent) => props.onContextMenu!(item(), index(), event)
      : undefined;

    // A key never changes type (its prefix names it), so one check holds.
    if (item().type === "header") {
      const header = () => item() as Extract<FlatItem, { type: "header" }>;
      return (
        <>
          <GroupHeader
            label={header().label}
            count={header().count}
            // The viewport's width, scrollbar or not, as the label budget.
            // The rule itself is sized by layout.
            width={effectiveWidth() - viewportInset()}
            facts={factsText(headerFacts(header()))}
            notice={aliasNotice(header())}
            collapsed={header().collapsed}
            selected={index() === props.selectedIndex}
            members={header().members}
            iconStyle={props.iconStyle}
            dimmed={props.dimmed}
            onActivate={onActivate}
            onContextMenu={onContextMenu}
          />
        </>
      );
    }
    if (item().type === "ordinary") {
      const row = () => item() as Extract<FlatItem, { type: "ordinary" }>;
      return (
        <OrdinarySessionItem
          name={row().tmuxSession.name}
          highlight={row().highlight}
          selected={index() === props.selectedIndex}
          width={effectiveWidth() - viewportInset()}
          dimmed={props.dimmed}
          onActivate={onActivate}
        />
      );
    }
    const row = () => item() as Extract<FlatItem, { type: "session" }>;
    const fs = () => row().filteredSession;
    return (
      <SessionItem
        session={enriched(row())}
        marked={props.marks?.has(fs().session.id)}
        selected={index() === props.selectedIndex}
        index={getSessionIndex(props.items, index())}
        highlights={fs().highlights}
        transcriptSnippet={
          fs().transcriptMatch ? fs().transcriptSnippet : undefined
        }
        matchSource={fs().primarySource}
        iconStyle={props.iconStyle}
        showPreview={props.showPreview}
        previewWidth={props.previewWidth}
        isActivePane={isActivePaneRow(fs().session, props.activePaneId)}
        isActiveSession={fs().session.id === props.activeSessionId}
        layout={rowLayout(fs().session)}
        promptBlock={promptBlock(fs().session)}
        dimmed={props.dimmed}
        sidebar={props.sidebar}
        needsYou={row().groupKey === NEEDS_YOU_GROUP_KEY}
        sharedTmuxSession={row().sharedTmuxSession}
        ageFadeAfter={props.ageFadeAfter}
        onActivate={onActivate}
        onContextMenu={onContextMenu}
      />
    );
  };

  // The head is the quietest line on screen on purpose: the strip above it
  // owns weight and accent, rows own semantic color, and the head is told
  // apart by being dimmer than both (the subtext color, lowercase). Caps,
  // bold, underline and a rule beneath were all tried; each either fought
  // the strip for its cue or cost a row. Not the overlay color: that is
  // under 4.5:1 on base in every built-in theme (2.3:1 in latte), and these
  // labels are read, not decoration.
  const headerFg = () => (props.dimmed ? theme.border : theme.subtext);

  /**
   * Header cells for THIS layout, or null when no line should draw. Read off
   * the same `layout()` the rows use (post prompt-mode), so an inline
   * collapse that moves `pr` next to the project moves the labels with it.
   * While the wrapped prompt block is on, rows drop the `prompt` cell
   * (`withBlock`). The header follows that summary-row layout. A row with
   * no summary also drops the flex cell, so its right edge can sit left of
   * the labels; that case is the exception, not a second header.
   */
  const headerCells = createMemo(() => {
    if (!props.columnHeader || props.sidebar) return null;
    // The labels name an agent row's cells; with only ordinary tmux sessions
    // listed there are none.
    if (props.items[0]?.groupKey === ORDINARY_GROUP_KEY) return null;
    const md = props.breakpoints?.md ?? DEFAULT_BREAKPOINTS.md;
    // The TERMINAL's width, not the list's: with the preview open the list
    // lays out a smaller breakpoint, whose labels still fit or blank cell by
    // cell (`labelFor`). Only a line with nothing left to label is withheld.
    if (dims().width < md) return null;
    const row1 = blockActive() ? withBlock().row1 : layout().row1;
    const cells = columnHeaderCells(row1, props.iconStyle);
    const tool = labelsToolCell(
      row1,
      cells,
      props.items.flatMap((item) =>
        item.type === "session" ? [item.filteredSession.session] : [],
      ),
    );
    return hasHeaderLabels(cells) || tool ? { ...cells, tool } : null;
  });

  return (
    <box
      flexDirection="column"
      width={props.showPreview ? `${100 - props.previewWidth}%` : "100%"}
      flexShrink={1}
    >
      <Show when={props.items.length > 0 && headerCells()}>
        {(cells: () => HeaderCells & { tool: boolean }) => (
          // Same geometry as a row: the item's 1-column padding either side
          // (the left one is where the active `▎` draws), cells one gap
          // apart, right-side labels right-aligned in their fixed boxes.
          <box
            flexDirection="row"
            gap={1}
            width="100%"
            height={1}
            paddingLeft={1}
            paddingRight={1 + viewportInset()}
          >
            <For each={cells().left}>
              {(cell) =>
                cell.width > 0 ? (
                  <box width={cell.width} flexShrink={0}>
                    <Text fg={headerFg()}>{cell.text}</Text>
                  </box>
                ) : (
                  <box flexGrow={1} flexShrink={1}>
                    <Text fg={headerFg()}>{cell.text}</Text>
                  </box>
                )
              }
            </For>
            <Show when={!cells().left.some((c) => c.width === 0)}>
              <box flexGrow={1} flexShrink={1} />
            </Show>
            {/* Ends where every row's tool cell ends: one gap before the
                first right-side cell. */}
            <Show when={cells().tool}>
              <box width={displayWidth(TOOL_LABEL)} flexShrink={0}>
                <Text fg={headerFg()}>{TOOL_LABEL}</Text>
              </box>
            </Show>
            {/* `span` is the label box when it differs from the column: a
                borrowed label fills its box exactly, starting on its own
                column, and the lender's label still ends on its own. */}
            <For each={cells().right}>
              {(cell) => (
                <box width={cell.span ?? cell.width} flexShrink={0}>
                  <Text fg={headerFg()}>
                    {padStartWidth(cell.text, cell.span ?? cell.width)}
                  </Text>
                </box>
              )}
            </For>
          </box>
        )}
      </Show>
      <Show
        when={props.items.length > 0}
        fallback={
          <Show when={!props.loading}>
            <box paddingLeft={1} paddingTop={1}>
              <Show
                when={props.socketError}
                fallback={<Text fg={theme.overlay}>No sessions found</Text>}
              >
                {(error: () => TmuxSocketError) => (
                  <box flexDirection="column" gap={1}>
                    <Text fg={theme.red}>
                      {socketErrorMessage(error().attemptedSocket)}
                    </Text>
                    <Show when={socketRecoveryHint(error())}>
                      {(hint: () => SocketRecoveryHint) => (
                        <box flexDirection="column">
                          <Text fg={theme.subtext}>{hint().reason}</Text>
                          <Text fg={theme.text}>{hint().command}</Text>
                        </box>
                      )}
                    </Show>
                  </box>
                )}
              </Show>
            </box>
          </Show>
        }
      >
        <scrollbox
          ref={(r: ScrollBoxRenderable) => {
            scrollboxRef = r;
            // Disable drag-edge auto-scrolling so a mid-click tmux window switch
            // (which steals focus before MouseUp reaches this pane) can never
            // leave an 80-Hz runaway scroll timer running to the bottom.
            const autoScrollFields = r as unknown as {
              autoScrollThresholdVertical: number;
              autoScrollThresholdHorizontal: number;
            };
            autoScrollFields.autoScrollThresholdVertical = -1;
            autoScrollFields.autoScrollThresholdHorizontal = -1;
            initialScrollDone = false;
            prevViewportHeight = 0;
            pendingLayoutScroll = false;
            userScrolled = false;
            // Handed up here rather than on mount: with no rows there is no
            // scrollbox at all (see the fallback above), and a resolver
            // published before it existed would answer null for the list's
            // whole life.
            props.onRowAnchor?.(rowAnchor);
            props.onScrollTopReader?.(() => r.scrollTop);
            r.verticalScrollBar.on("change", () => {
              props.onScrollMoved?.(r.scrollTop);
              if (scrollInputActive) {
                userScrolled = true;
                pendingLayoutScroll = false;
                props.onUserScroll?.(r.scrollTop);
              }
            });
            // The root's resize fires before its children are measured, so
            // listen on the two nodes whose sizes the scroll effect reads.
            const bump = () => {
              setScrollboxLayout((v) => v + 1);
              setViewportInset(Math.max(0, r.width - r.viewport.width));
            };
            r.viewport.on("resize", bump);
            r.content.on("resize", bump);
          }}
          flexGrow={1}
          onMouse={(event) => {
            if (event.type === "scroll") props.onWheel?.();
            // Wheel notches, and presses and drags on the scrollbar.
            if (
              event.type === "scroll" ||
              event.type === "down" ||
              event.type === "drag" ||
              event.type === "up"
            ) {
              markScrollInput();
            }
          }}
          onKeyDown={markScrollInput}
        >
          <For each={itemKeys()}>{(key, index) => renderItem(key, index)}</For>
        </scrollbox>
      </Show>
    </box>
  );
};
