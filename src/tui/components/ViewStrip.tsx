import { createMemo, For, Show, type Component } from "solid-js";
import type { RepoFacts } from "../../daemon/repo-facts";
import { factsCount } from "../utils/repo-facts";
import { VIEWS, VIEW_NAMES, viewTitle, type View } from "../actions";
import { theme } from "../theme";
import { Text } from "./Text";
import type { ConnectionState } from "../utils/sse";
import { displayWidth, truncateText } from "../utils/format";
import { useSharedTerminalDimensions } from "../utils/use-shared-dimensions";
import { dotColor } from "./Header";

/** Board-wide signals the strip carries at its right edge. Every field is
 *  optional and silent when healthy, so the default strip is just the
 *  views. */
export interface StripStatus {
  connectionState?: ConnectionState;
  /** Daemon scans have been failing long enough to serve stale state. */
  daemonDegraded?: boolean;
  /** Sessions waiting for the user, in every repo and whatever `f` or a
   *  search hides. The same in every view: off Sessions it is the only sign
   *  that an agent needs an answer. */
  waiting?: number;
  /** `ccmux invoke` workers in flight. A Claude invoke has no row of its
   *  own, so this count is the only place it shows. */
  invokeInFlight?: number;
  /** `f` is hiding idle sessions. */
  hideIdle?: boolean;
  /** Marked session rows `x` and `r` would act on. The caller passes it
   *  only in Sessions: the other views keep marks of their own. */
  marked?: number;
}

export interface RightSegment {
  text: string;
  fg: string;
}

/** Between two signals, and between the last signal and the scope. */
const SEP = " · ";
const SCOPE_PREFIX = "scope: ";
/** Columns the right end spends around its content: the space that ends the
 *  rule's fill. Nothing follows the scope's name: the strip ends on it, at
 *  the last column, the way it starts on "Sessions" at the first. */
const RIGHT_DRESSING = 1;
/** The rule stub drawn before every tab but the first. */
const TAB_STUB = "── ";
/** The stub when a signal needs the columns, so the names can stay whole. */
const TIGHT_TAB_STUB = "─ ";

/** Columns the tabs take: each one's stub, name, count and the space after
 *  it. The first tab starts flush at column 0, so it has no stub. */
function tabsWidth(tabs: Record<View, FittedTab>, stub: string): number {
  return VIEWS.reduce(
    (n, v) =>
      n +
      (v === VIEWS[0] ? 0 : stub.length) +
      1 +
      displayWidth(tabs[v].name) +
      displayWidth(tabs[v].count),
    0,
  );
}
/** Columns the title takes, with the space before the rule. */
function titleWidth(title: string): number {
  return title ? displayWidth(title) + 1 : 0;
}
/** Rule cells kept between the tabs and the right end, so the two never
 *  run together as `PRs & issues  api-server`. */
const MIN_FILL = 1;

/** What the last tab becomes when the signals need its columns. */
const SHORT_START_NAME = "PRs";

/** Not `⚠` (what the sidebar's Header uses): it carries the Emoji property,
 *  so OpenTUI draws it two cells wide while tmux gives it one, and a strip
 *  whose right edge moves leaves the orphaned cell stale (`⚠d degraded`
 *  after a search narrowed the count). `▲` is one cell everywhere. */
const WARN = "▲";

/** One tab as fitted: the name it shows and its count (`""` when dropped). */
export interface FittedTab {
  name: string;
  count: string;
}

/** The whole strip as fitted to its width. */
export interface StripFit {
  tabs: Record<View, FittedTab>;
  /** The rule drawn before every tab but the first. */
  stub: string;
  /** What stands in the tabs' place with `showTabs` off, `""` for nothing. */
  title: string;
  signals: RightSegment[];
  /** Between the items of the right end: ` · `, or a space when tight. */
  sep: string;
  /** `scope: ` or `""`. */
  prefix: string;
  /** The narrowed repo's name, `""` for all repos or when dropped. */
  scope: string;
}

/**
 * Fit the strip into `width` columns, giving way in this order until the
 * line fits:
 * 1. The `scope: ` prefix drops.
 * 2. `N invoking` drops, then `active`; then `N marked` shrinks to `✓N`,
 *    `N waiting` to `■N`, and the connection and degraded words to `●` and
 *    `▲`. Those four forms are never dropped: `x` still acts on the marks, an
 *    agent still needs an answer, and a broken connection or a degraded
 *    daemon outranks anything else here.
 * 3. Every tab drops its count.
 * 4. The repo's name is cut, then dropped. The group header and the footer
 *    still say what the view is narrowed to.
 * 5. The rules between tabs lose a cell, which at 40 columns is what lets
 *    one signal (`■2`) sit beside the three full names.
 * 6. `PRs & issues` becomes `PRs`, with the rules whole again, then the ` · `
 *    between signals a space. The three full names fit in 40 columns, so
 *    there only a signal can ask for this.
 *
 * The fit is not told which view is active: the active tab differs only in
 * color and weight, so switching views never moves a label.
 *
 * With `title` set (the tabs are off) the line is that title and the
 * signals: `n/total shown` drops first, the other signals give way as in
 * step 2, then the title is cut, then step 6's separator.
 */
export function fitStrip(input: {
  /** Each tab's count as drawn after its name (` (6)`), or `""`. */
  counts: Record<View, string>;
  status: StripStatus;
  /** The narrowed repo's name, or `""` for all repos. */
  scopeName: string;
  /** Replaces the tabs and the scope; `""` leaves only the signals. */
  title?: string;
  /** `n/total` while `f` or a search hides sessions, for the line without
   *  tabs. With them on, the Sessions tab's own count says it. */
  shown?: string;
  width: number;
}): StripFit {
  const { status } = input;
  const connection =
    status.connectionState && status.connectionState !== "connected"
      ? status.connectionState
      : null;
  // Each signal lists its forms from fullest to smallest; "" means dropped.
  type Signal = { forms: string[]; fg: string; shrink: number };
  const signals: Signal[] = [];
  // `shrink` orders the signal steps (lower shrinks first).
  if (connection)
    signals.push({
      forms: [`● ${connection}`, "●"],
      fg: dotColor(connection),
      shrink: 4,
    });
  if (status.daemonDegraded)
    signals.push({
      forms: [`${WARN} degraded`, WARN],
      fg: theme.yellow,
      shrink: 5,
    });
  // `■` in red is the mark a waiting row and its group header carry.
  if (status.waiting)
    signals.push({
      forms: [`${status.waiting} waiting`, `■${status.waiting}`],
      fg: theme.red,
      shrink: 3,
    });
  if (status.invokeInFlight)
    signals.push({
      forms: [`${status.invokeInFlight} invoking`, ""],
      fg: theme.peach,
      shrink: 0,
    });
  if (input.shown)
    signals.push({
      forms: [`${input.shown} shown`, ""],
      fg: theme.subtext,
      shrink: -1,
    });
  if (status.hideIdle)
    signals.push({ forms: ["active", ""], fg: theme.subtext, shrink: 1 });
  if (status.marked)
    signals.push({
      forms: [`${status.marked} marked`, `✓${status.marked}`],
      fg: theme.subtext,
      shrink: 2,
    });
  const level = signals.map(() => 0);
  const shown = (): RightSegment[] =>
    signals
      .map((s, i) => ({ text: s.forms[level[i]!]!, fg: s.fg }))
      .filter((s) => s.text);

  const tabs = Object.fromEntries(
    VIEWS.map((v) => [v, { name: VIEW_NAMES[v], count: input.counts[v] }]),
  ) as Record<View, FittedTab>;
  let prefix = SCOPE_PREFIX;
  let sep = SEP;
  let stub = TAB_STUB;
  const tabless = input.title !== undefined;
  let title = input.title ?? "";
  let scope = tabless ? "" : input.scopeName;

  const used = () => {
    const tabCols = tabless ? titleWidth(title) : tabsWidth(tabs, stub);
    const parts = [
      ...shown().map((s) => s.text),
      ...(scope ? [prefix + scope] : []),
    ];
    const rightCols = parts.length
      ? parts.reduce((n, p) => n + displayWidth(p), 0) +
        (parts.length - 1) * sep.length +
        RIGHT_DRESSING +
        MIN_FILL
      : 0;
    return tabCols + rightCols;
  };
  const fits = () => used() <= input.width;

  const signalSteps = signals
    .map((s, i) => ({ i, shrink: s.shrink }))
    .sort((x, y) => x.shrink - y.shrink)
    .map(
      ({ i }) =>
        () =>
          (level[i] = signals[i]!.forms.length - 1),
    );
  const tablessSteps = [
    ...signalSteps,
    () => {
      const room = input.width - (used() - displayWidth(title));
      title = room < 1 ? "" : truncateText(title, room);
    },
    () => (sep = " "),
  ];
  const tabSteps = [
    () => (prefix = ""),
    ...signalSteps,
    () => VIEWS.forEach((v) => (tabs[v].count = "")),
    () => {
      // Below two columns the name would be a lone `…`.
      const room = input.width - (used() - displayWidth(scope));
      scope = room < 2 ? "" : truncateText(scope, room);
    },
    () => (stub = TIGHT_TAB_STUB),
    () => {
      tabs.start.name = SHORT_START_NAME;
      stub = TAB_STUB;
    },
    () => (sep = " "),
  ];
  for (const step of tabless ? tablessSteps : tabSteps) {
    if (fits()) break;
    step();
  }
  return {
    tabs,
    stub,
    title,
    signals: shown(),
    sep,
    prefix: scope ? prefix : "",
    scope,
  };
}

/**
 * The view strip is a titled RULE, not a row of chips: `Sessions (2) ──
 * Worktrees (4/18) ── PRs & issues (6/24) ───── scope: orbit-web`. Drawn
 * that way so the line above the list reads as chrome at a glance. A row of
 * names on a plain background looked like one more data row, and the
 * column-header line that follows it (see `SessionList`) then had nothing to
 * set it apart from. The first tab starts flush at column 0 with no rule
 * before it.
 *
 * The active view is marked by its label alone: its name and count are bold
 * `theme.text`, where the others are plain subtext. Not an accent, because in
 * most built-in themes `theme.blue` contrasts less than subtext does. The
 * rules between tabs are all the same `theme.border` `──`, so switching views
 * changes colors and weight but never a column. The count rides after the name
 * (`(2)`, or `(2/8)` while the repo filter, `f` or a search hides rows).
 *
 * The right end is empty while every repo is showing. Narrowed, it ends on
 * `scope: <repo>` at the last column; the prefix is there because bare at
 * the right edge the name read as a column label over the last column.
 * Sessions is never narrowed, so its count never carries a repo's share.
 *
 * Board-wide signals (see `StripStatus`) sit inside the rule's right end,
 * ahead of the scope and joined to it by the same ` · `: `──── ●
 * reconnecting · 1 invoking · scope: orbit-web`. A healthy board draws none
 * of them.
 *
 * With the tabs off (`showTabs`), Worktrees and PRs & issues are named the way
 * the sidebar's overlays name them, `Worktrees · orbit-web ─────`, with the
 * signals at the right end as ever. Sessions has no title, so there the line
 * exists only while a signal does, and the list has the row otherwise.
 */
export const ViewStrip: Component<
  StripStatus & {
    /** The `showTabs` preference; absent means on. */
    tabs?: boolean;
    view: View;
    /** The repo Worktrees and PRs & issues are narrowed to, or null. */
    scope: string | null;
    /** Sessions in the list as filtered. */
    sessions: number;
    /** Sessions before `f` or a search hid any; shown as `(n/total)`. */
    total?: number;
    facts: RepoFacts[];
    onView: (view: View) => void;
  }
> = (props) => {
  const dims = useSharedTerminalDimensions();
  const tabless = () => props.tabs === false;
  const count = (view: View): number | string | undefined => {
    if (view === "sessions")
      return props.total == null
        ? props.sessions
        : `${props.sessions}/${props.total}`;
    const total = factsCount(props.facts, view);
    if (!props.scope) return total;
    // Narrowed: the total says how much the filter is hiding, the same way
    // the Sessions count does.
    const shown = factsCount(props.facts, view, props.scope);
    return shown === undefined ? undefined : `${shown}/${total ?? shown}`;
  };
  // Over every repo: a narrowed count shows their total too. A repo with no
  // GitHub remote, or one in `github.exclude`, has settled that it has
  // nothing to count, so it is as confirmed as one that sent its counts.
  const stale = (view: View) =>
    view !== "sessions" &&
    props.facts.some((r) => {
      const fact =
        view === "worktrees"
          ? r.worktrees
          : (r.counts ?? r.noRemote ?? r.excluded);
      return !fact || fact.stale;
    });
  // The name and its count are separate runs so the count can go quieter.
  const countText = (view: View) =>
    count(view) === undefined
      ? ""
      : ` (${count(view)}${stale(view) ? "~" : ""})`;
  const fit = createMemo(() =>
    fitStrip({
      counts: {
        sessions: countText("sessions"),
        worktrees: countText("worktrees"),
        start: countText("start"),
      },
      status: props,
      ...(tabless()
        ? props.view === "sessions"
          ? {
              title: "",
              shown:
                props.total != null && props.sessions < props.total
                  ? `${props.sessions}/${props.total}`
                  : undefined,
            }
          : { title: viewTitle(props.view, props.scope, dims().width) }
        : {}),
      scopeName: props.scope?.split("/").pop() ?? "",
      // No padding either side: the first tab starts at column 0, and the
      // scope's name ends on the last.
      width: dims().width,
    }),
  );
  const leftWidth = () =>
    tabless() ? titleWidth(fit().title) : tabsWidth(fit().tabs, fit().stub);
  const rightWidth = () => {
    const width = rightNodes()
      .flat()
      .reduce((n, span) => n + displayWidth(span.text), 0);
    return width ? width + RIGHT_DRESSING : 0;
  };
  /** The right end as text nodes, each a run of colored spans. */
  const rightNodes = (): RightSegment[][] => {
    const { signals, sep, prefix, scope } = fit();
    const nodes: RightSegment[][] = signals.map((seg) => [seg]);
    if (scope)
      nodes.push([
        ...(prefix ? [{ text: prefix, fg: theme.subtext }] : []),
        { text: scope, fg: theme.blue },
      ]);
    nodes.forEach((node, i) => {
      if (i < nodes.length - 1) node.push({ text: sep, fg: theme.overlay });
    });
    return nodes;
  };
  /** A tab's name and its count, as fitted. */
  const tabLabel = (view: View) =>
    fit().tabs[view].name + fit().tabs[view].count;
  const fill = () => Math.max(0, dims().width - leftWidth() - rightWidth());
  /** Without tabs or a title, only a signal is worth a line. */
  const drawn = () =>
    !tabless() || fit().title !== "" || fit().signals.length > 0;
  return (
    <box
      visible={drawn()}
      height={1}
      width="100%"
      paddingLeft={0}
      paddingRight={0}
      flexDirection="row"
    >
      {/* On a strip too narrow for everything the tabs are what clips: the
          signals behind them are the ones that must stay. */}
      <box height={1} flexDirection="row" flexShrink={1} overflow="hidden">
        <Show when={fit().title}>
          <Text fg={theme.text}>
            <b>{fit().title}</b>{" "}
          </Text>
        </Show>
        <For each={tabless() ? [] : VIEWS}>
          {(view) => (
            <box
              height={1}
              flexDirection="row"
              flexShrink={0}
              onMouseDown={() => props.onView(view)}
            >
              {/* The rules BETWEEN tabs, all alike: the first tab has none
                before it, and no tab gets an accent of its own. */}
              <Show when={view !== VIEWS[0]}>
                <Text fg={theme.border}>{fit().stub}</Text>
              </Show>
              {/* The label, count included, is one run: bold text while
                active, subtext otherwise. Neither changes its width, so
                switching views never moves the strip. */}
              <Text fg={view === props.view ? theme.text : theme.subtext}>
                <Show when={view === props.view} fallback={tabLabel(view)}>
                  <b>{tabLabel(view)}</b>
                </Show>
              </Text>
              <Text> </Text>
            </box>
          )}
        </For>
      </box>
      {/* The gap before the right end rides on the rule's text: the renderer
          drops a text node's leading space and keeps a trailing one. */}
      <Text fg={theme.border} flexShrink={0}>
        {"─".repeat(fill()) + (rightWidth() ? " " : "")}
      </Text>
      {/* One text node per item, each carrying the separator that FOLLOWS
          it (the last carries none): dynamic children inside a single text node
          are appended rather than inserted in place (a signal arriving after
          the scope drew behind it), and a node's leading space is dropped. */}
      <For each={rightNodes()}>
        {(node) => (
          <Text flexShrink={0}>
            <For each={node}>
              {(span) => <span style={{ fg: span.fg }}>{span.text}</span>}
            </For>
          </Text>
        )}
      </For>
    </box>
  );
};
