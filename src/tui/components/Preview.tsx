import type { Component } from "solid-js";
import {
  createSignal,
  createEffect,
  createMemo,
  For,
  on,
  Show,
  onCleanup,
} from "solid-js";
import { useSharedTerminalDimensions } from "../utils/use-shared-dimensions";
import type {
  StyledText,
  TextRenderable,
  ScrollBoxRenderable,
} from "@opentui/core";
import type { EnrichedSession, SubagentState } from "../../types";
import type { BranchPR } from "../../types/session";
import type { WireRepoFacts } from "../../daemon/repo-facts";
import { badgeColor, badgeText, branchPRs } from "../utils/repo-facts";
import { fitSegments, type RowSegment } from "./row-segments";
import type { IconStyle } from "../../lib/icons";
import { capturePane } from "../utils/tmux";
import { isSameServerCached } from "../utils/server-guard";
import { readLastAssistantTurn } from "../utils/transcript";
import {
  parseAnsiToStyledText,
  highlightSearchMatches,
} from "../utils/ansi-renderer";
import { getStatusColor } from "./StatusBadge";
import { getEffectiveStatus } from "../../daemon/status-machine";
import { useStatusIcon } from "../utils/useStatusIcon";
import { theme } from "../theme";
import { useTick } from "../store";
import {
  formatDuration,
  formatRelativeTime,
  formatSubagentName,
  formatVersion,
  displayWidth,
  shortenCwd,
  truncateMiddle,
  truncateText,
} from "../utils/format";
import { sessionName } from "../utils/session-name";
import { Text } from "./Text";
import { PreviewFrame, previewContentWidth } from "./PreviewFrame";

/**
 * One row of the preview's Agents section: activity spinner, the agent's
 * human name (parsed from its transcript filename), and runtime since spawn.
 * The duration is anchored to `startedAt`, never last-activity; a null
 * `startedAt` renders no duration rather than silently swapping metrics.
 * Both `working` and `waiting` subagents render as activity; a subagent's
 * `waiting` is an unresolved tool_use (usually a tool mid-execution), not a
 * prompt for the user (see `getEffectiveStatus`).
 */
const SubagentRow: Component<{
  sub: SubagentState;
  iconStyle?: IconStyle;
}> = (props) => {
  const { tick } = useTick();
  const icon = useStatusIcon(
    () => "working",
    () => null,
    () => props.iconStyle,
    () => undefined,
  );
  // Re-evaluated on the 1s tick so the runtime counts up live.
  const runtime = createMemo((): string => {
    void tick();
    return props.sub.startedAt
      ? formatDuration(Date.now() - new Date(props.sub.startedAt).getTime())
      : "";
  });
  return (
    <box flexDirection="row">
      <Text fg={theme.peach}>{"  " + icon()}</Text>
      <box flexGrow={1} paddingLeft={1}>
        <Text fg={theme.text}>{formatSubagentName(props.sub.agentId)}</Text>
      </box>
      <Text fg={theme.overlay}>{runtime()}</Text>
    </box>
  );
};
/**
 * Peek body for a paneless background (background-agent) row. There is no
 * tmux pane to capture, so surface the agent's own record instead: the ask
 * (`intent`, arriving as `lastPrompt`), the Haiku `detail`, live `inFlight`
 * progress while working, the full `output.result`, the final assistant
 * turn read lazily from the JSONL transcript (`logPath`) once done, and the
 * linked PRs from `children[]`. Read-only on Claude's state; the one action
 * is Enter, which attaches to the agent (`claude attach`), the place a
 * blocked agent can be answered.
 *
 * Publishes its scrollbox through `onScrollboxRef` like the pane and group
 * previews: App's Ctrl+U/D scroll whichever box was published last, so a
 * peek that stays silent leaves those keys on the previous row's box.
 */
const BackgroundPeek: Component<{
  session: EnrichedSession;
  onScrollboxRef?: (ref: ScrollBoxRenderable) => void;
}> = (props) => {
  const prs = () =>
    (props.session.backgroundChildren ?? []).filter((c) => c.kind === "pr");
  const result = () => {
    const r = props.session.backgroundResult;
    // Avoid echoing detail twice when result === detail.
    return r && r !== props.session.backgroundDetail ? r : null;
  };

  const progress = () => {
    if (props.session.status !== "working") return null;
    const f = props.session.backgroundInFlight;
    if (!f) return null;
    const parts: string[] = [];
    if (typeof f.tasks === "number" && f.tasks > 0) {
      parts.push(`${f.tasks} running`);
    }
    if (typeof f.queued === "number" && f.queued > 0) {
      parts.push(`${f.queued} queued`);
    }
    if (Array.isArray(f.kinds) && f.kinds.length > 0) {
      parts.push(f.kinds.join(", "));
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  };

  // Lazy client-side transcript read: done agents only, and only while this
  // row is the one previewed (the component exists only for the selected
  // session). The unconditional clear keeps a previous row's transcript from
  // rendering under this row while its read is in flight; the logPath guard
  // on resolve drops a stale read racing a row switch.
  const [lastTurn, setLastTurn] = createSignal<string | null>(null);
  createEffect(() => {
    const path = props.session.logPath;
    void props.session.updatedAt; // re-read when the session updates
    setLastTurn(null);
    if (props.session.status !== "idle" || !path) return;
    readLastAssistantTurn(path)
      .then((text) => {
        if (props.session.logPath === path) setLastTurn(text);
      })
      .catch(() => {});
  });
  const transcript = () => {
    const t = lastTurn();
    // The result is often the final turn verbatim; don't echo it twice.
    return t && t !== props.session.backgroundResult ? t : null;
  };

  const footer = () =>
    props.session.status === "waiting"
      ? "enter: attach agent to respond"
      : "enter: attach agent";

  return (
    <scrollbox
      flexGrow={1}
      stickyScroll={false}
      ref={(r: ScrollBoxRenderable) => {
        props.onScrollboxRef?.(r);
      }}
    >
      <box flexDirection="column">
        <Show when={props.session.lastPrompt}>
          <Text fg={theme.overlay}>Task</Text>
          <Text fg={theme.subtext}>{props.session.lastPrompt!}</Text>
          <Text fg={theme.border}>{""}</Text>
        </Show>
        <Show
          when={props.session.backgroundDetail}
          fallback={<Text fg={theme.overlay}>No summary yet</Text>}
        >
          <Text fg={theme.text}>{props.session.backgroundDetail!}</Text>
        </Show>
        <Show when={progress()}>
          <Text fg={theme.subtext}>{progress()!}</Text>
        </Show>
        <Show when={result()}>
          <Text fg={theme.border}>{""}</Text>
          <Text fg={theme.subtext}>{result()!}</Text>
        </Show>
        {/* Stable wrapper: the transcript resolves async, and a bare <Show>
            appearing after first render would be appended to the END of the
            parent box (opentui insertion anchor), landing below the footer.
            The always-mounted box pins its slot in the column order. */}
        <box flexDirection="column">
          <Show when={transcript()}>
            <Text fg={theme.border}>{""}</Text>
            <Text fg={theme.overlay}>Last reply</Text>
            <Text fg={theme.subtext}>{transcript()!}</Text>
          </Show>
        </box>
        <Show when={prs().length > 0}>
          <Text fg={theme.border}>{""}</Text>
          <Text fg={theme.subtext}>Pull requests:</Text>
          <For each={prs()}>
            {(pr) => (
              <Text fg={theme.mauve}>
                {"  "}
                {`#${pr.id}`} {pr.href}
              </Text>
            )}
          </For>
        </Show>
        <Text fg={theme.border}>{""}</Text>
        <Text fg={theme.overlay}>{footer()}</Text>
      </box>
    </scrollbox>
  );
};

/**
 * Sentinel occupying the last-captured slot while the pane is in the
 * failed-capture state. A symbol can never equal a captured string, so a
 * recovery to any real content (even content identical to what rendered
 * before the failure) always repaints, while consecutive failures dedupe
 * the same way identical successful captures do: the focused poll loop
 * backs off to its max delay instead of re-spawning `tmux capture-pane`
 * against a dead pane every 500ms until the daemon's liveness sweep
 * unbinds the row (issue #114).
 */
const CAPTURE_FAILED = Symbol("ccmux.preview.capture-failed");

/**
 * Sentinel for the cross-server refusal state: the daemon's pane `%N` belongs
 * to a different tmux server, so capturing it here would render some OTHER
 * pane's content (issue #113). Dedupes through `applyCapture` like the failed
 * state, so the focused poll loop still backs off while refused.
 */
const CROSS_SERVER = Symbol("ccmux.preview.cross-server");

/**
 * Debounce window (ms) between a selection change and the pane capture it
 * triggers. Holding j/k through a session list would otherwise fire one
 * `tmux capture-pane` per row landed on; nothing observes the intermediate
 * rows' content, so only the row the selection settles on needs a capture
 * (issue #55).
 */
const SELECTION_CAPTURE_DEBOUNCE_MS = 80;

/**
 * Follow-up captures (ms) after a status change, on top of the immediate one.
 * The status can arrive before the agent draws its question, and nothing
 * announces the drawing, so look again a fixed number of times (issue #329).
 */
const STATUS_CAPTURE_DELAYS_MS = [500, 2000];

/**
 * The preview header's metadata row, as colored segments in reading order:
 * `project:branch (worktree) · PR #206 ✓ · 2 agents · version · target · age`.
 *
 * The PR badge and the agent count sit right after the branch so a narrow
 * preview cuts the version, target and age first; the branch is capped so
 * a long one cannot push them off either. Pure, and fitted to `width`
 * as a whole (OpenTUI wraps rather than clips).
 */
export function metadataSegments(
  session: EnrichedSession,
  prs: BranchPR[],
  width: number,
): RowSegment[] {
  const sep = (text: string) => ` · ${text}`;
  const lead: RowSegment[] = [];
  const pr = prs.map((p) => badgeText(p)).join(" ");
  if (pr) lead.push({ text: pr, fg: badgeColor(prs) });
  const agents = session.subagents?.length ?? 0;
  if (agents)
    lead.push({
      text: `${agents} agent${agents === 1 ? "" : "s"}`,
      fg: theme.peach,
    });
  const tail: RowSegment[] = [];
  if (session.version)
    tail.push({ text: formatVersion(session.version), fg: theme.overlay });
  if (session.tmuxTarget)
    tail.push({ text: session.tmuxTarget, fg: theme.overlay });
  if (session.lastUserInputAt)
    tail.push({
      text: formatRelativeTime(new Date(session.lastUserInputAt)),
      fg: theme.overlay,
    });

  const segments: RowSegment[] = [];
  if (session.gitBranch) {
    const branch = session.isWorktree
      ? `${session.project}:${session.gitBranch} (worktree)`
      : `${session.project}:${session.gitBranch}`;
    const leadWidth = lead.reduce(
      (n, segment) => n + displayWidth(sep(segment.text)),
      0,
    );
    segments.push({
      text: truncateText(branch, Math.max(8, width - leadWidth)),
      fg: theme.subtext,
    });
  }
  for (const segment of [...lead, ...tail])
    segments.push({
      ...segment,
      text: segments.length ? sep(segment.text) : segment.text,
    });
  return fitSegments(segments, width);
}

interface PreviewProps {
  session: EnrichedSession | null;
  /** What to say with no `session`, when the cursor is on a row that has no
   *  preview. */
  emptyText?: string;
  /** Repo facts, for the header's PR badge (the list's own answer). */
  facts?: WireRepoFacts[];
  /** `headerFacts.pr`: false hides PR badges everywhere, here included. */
  headerPR?: boolean;
  onScrollboxRef?: (ref: ScrollBoxRenderable) => void;
  iconStyle?: IconStyle;
  width: number;
  focused?: boolean;
  refreshKey?: number;
  searchQuery?: string;
  /**
   * Focused-poll backoff bounds in ms (defaults 500/2000). Injectable so
   * tests can observe the backoff without multi-second waits.
   */
  pollDelays?: { min: number; max: number };
  /** Overrides `STATUS_CAPTURE_DELAYS_MS`, so tests need not wait it out. */
  statusCaptureDelays?: number[];
}

/**
 * tmux captures a pane's whole height, so output that has not reached the
 * bottom arrives followed by blank lines (styled ones too, under `-e`). The
 * preview sticks to the bottom and would show only those.
 */
export function trimTrailingBlankLines(text: string): string {
  // `:` too: tmux writes SGR subparameters colon-separated (`ESC[4:3m`).
  return text.replace(/(?:\n(?:\x1b\[[0-9;:]*m|[ \t])*)+$/, "");
}

export const Preview: Component<PreviewProps> = (props) => {
  const dims = useSharedTerminalDimensions();
  const separatorWidth = createMemo(() =>
    previewContentWidth(dims().width, props.width),
  );
  const [content, setContent] = createSignal<StyledText | null>(null);
  let textRef: TextRenderable | undefined;
  // Raw capture from the last refresh (or a sentinel while the pane is
  // unreadable or refused); lets refreshPane skip the ANSI re-parse (and the
  // focused-poll loop back off) when the pane is silent or stays in one state.
  let lastCaptured:
    | string
    | typeof CAPTURE_FAILED
    | typeof CROSS_SERVER
    | null = null;
  // Captures can overlap and finish out of order, so each takes a number and
  // one older than what is already painted is dropped.
  let captureSeq = 0;
  let paintedSeq = 0;

  // Fold one capture outcome into the dedupe state: repaint (and report
  // "changed" to the poll loop) only on a transition, whether between two
  // different contents or into/out of a sentinel state.
  const applyCapture = (
    next: string | typeof CAPTURE_FAILED | typeof CROSS_SERVER,
    rendered: string,
  ): boolean => {
    if (next === lastCaptured) return false;
    lastCaptured = next;
    setContent(parseAnsiToStyledText(rendered));
    return true;
  };

  const refreshPane = async (): Promise<boolean> => {
    const tmuxPane = props.session?.tmuxPane;
    if (!tmuxPane) {
      lastCaptured = null;
      setContent(null);
      return false;
    }
    // Cached verdict (utils/server-guard.ts): a cross-server `%N` would
    // capture the wrong pane, so refuse before spawning tmux at all. Defer a
    // microtask first so the refusal resolves asynchronously like every real
    // capture; a synchronous setContent during the mount effect would run
    // before the content <Show>'s text ref exists and paint nothing.
    if (!isSameServerCached()) {
      await Promise.resolve();
      if (props.session?.tmuxPane !== tmuxPane) return false;
      return applyCapture(CROSS_SERVER, "Pane is on a different tmux server");
    }
    const seq = ++captureSeq;
    // capturePane throws on a dead pane; fold to null so the stale-resolve guard
    // handles both. null is unambiguous: a live but empty pane resolves to "".
    const paneContent = await capturePane(tmuxPane, 30).catch(() => null);
    // Drop a stale resolve: the selection moved panes while we awaited. Applying
    // it would paint under the new row and corrupt `lastCaptured`. Mirrors the
    // BackgroundPeek logPath guard above.
    if (props.session?.tmuxPane !== tmuxPane || seq < paintedSeq) return false;
    paintedSeq = seq;
    if (paneContent === null) {
      return applyCapture(CAPTURE_FAILED, "Failed to capture pane");
    }
    const trimmed = trimTrailingBlankLines(paneContent);
    return applyCapture(trimmed, trimmed);
  };

  createEffect(() => {
    const tmuxPane = props.session?.tmuxPane;
    if (!tmuxPane) {
      lastCaptured = null;
      setContent(null);
      return;
    }

    lastCaptured = null;
    setContent(null);
    // Debounce the capture (~80ms): this effect reruns on every selection
    // change, so holding j/k through N rows would otherwise spawn N
    // `tmux capture-pane` calls whose results the stale-resolve guard above
    // immediately discards. Only the row the user actually lands on needs
    // a capture.
    const timer = setTimeout(() => {
      void refreshPane();
    }, SELECTION_CAPTURE_DEBOUNCE_MS);
    onCleanup(() => clearTimeout(timer));
  });

  // Forced re-capture: the parent bumps refreshKey when it knows the pane
  // just changed underneath us (e.g. review notes delivered to the agent's
  // composer), so the user sees the outcome without focusing the preview.
  // `on(..., {defer})` tracks only the key: mount and selection changes are
  // already captured by the effects above, and an unfocused preview stays a
  // still picture outside this and the status refresh below.
  createEffect(
    on(
      () => props.refreshKey,
      () => {
        if (props.session?.tmuxPane) refreshPane();
      },
      { defer: true },
    ),
  );

  // Re-capture when the selected session's status changes, so the question is
  // on screen when the row says waiting. Memos, so other session updates never
  // get here; a pane change is left to the selection effect, and cancels the
  // old row's follow-ups.
  const pane = createMemo(() => props.session?.tmuxPane);
  const status = createMemo(() => props.session?.status);
  createEffect(
    on([pane, status], ([tmuxPane], prev) => {
      if (!tmuxPane || prev?.[0] !== tmuxPane) return;
      void refreshPane();
      const delays = props.statusCaptureDelays ?? STATUS_CAPTURE_DELAYS_MS;
      const timers = delays.map((ms) => setTimeout(refreshPane, ms));
      onCleanup(() => timers.forEach(clearTimeout));
    }),
  );

  // Background refresh while focused (catches external output). Polls at
  // 500ms while the pane is changing, doubling up to 2s while it is quiet
  // so a silent pane costs 30 captures/min instead of 120.
  createEffect(() => {
    if (!props.focused || !props.session?.tmuxPane) return;

    const MIN_DELAY = props.pollDelays?.min ?? 500;
    const MAX_DELAY = props.pollDelays?.max ?? 2000;
    let delay = MIN_DELAY;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const changed = await refreshPane();
      if (disposed) return;
      delay = changed ? MIN_DELAY : Math.min(delay * 2, MAX_DELAY);
      timer = setTimeout(tick, delay);
    };
    timer = setTimeout(tick, delay);
    onCleanup(() => {
      disposed = true;
      clearTimeout(timer);
    });
  });

  // Bypass reconciler's string conversion by setting content directly on ref
  createEffect(() => {
    let styledContent = content();
    if (textRef && styledContent) {
      try {
        const query = props.searchQuery?.trim();
        if (query) {
          styledContent = highlightSearchMatches(
            styledContent,
            query,
            theme.border,
          );
        }
        textRef.content = styledContent;
      } catch {
        textRef = undefined;
      }
    }
  });

  const effective = () => {
    const s = props.session;
    if (!s) return null;
    return getEffectiveStatus(s);
  };

  const attentionState = () => props.session?.attentionState ?? null;

  const statusColor = () => {
    const s = props.session;
    if (!s) return theme.overlay;
    const attn = attentionState();
    if (s.status === "idle" && attn) return theme.green;
    const eff = effective();
    if (!eff) return theme.overlay;
    return getStatusColor(eff.status, eff.attentionType);
  };

  const statusIcon = useStatusIcon(
    () => effective()?.status ?? "idle",
    () => effective()?.attentionType ?? null,
    () => props.iconStyle,
    attentionState,
  );

  const statusText = () => {
    const s = props.session;
    if (!s) return "";
    const attn = attentionState();
    const eff = effective();
    // Lifted state (lead idle, subagents running) reads "agents",
    // matching the row's StatusBadge.
    if (eff?.status === "working" && eff.fromSubagent) return "agents";
    return s.status === "idle" && attn ? "done" : (eff?.status ?? "");
  };

  /**
   * What the session's name may spend on the header's first row.
   *
   * Both cells of that row used to be unbounded, so Yoga's default shrink
   * split the overflow between them and a long name ate the status
   * badge. The badge is the row's fixed part (it is what the row exists to
   * report), so it keeps its width and the name truncates into whatever is
   * left, one column of gap included. Every other header row is already
   * truncated to `separatorWidth`; this is the one that was not.
   */
  const statusBadge = createMemo(() => `${statusIcon()} ${statusText()}`);

  const nameWidth = createMemo(() =>
    Math.max(1, separatorWidth() - displayWidth(statusBadge()) - 1),
  );

  /** Live subagents for the Agents section; capped so a large fan-out
   * doesn't crowd out the pane content below. */
  const AGENTS_SHOWN_MAX = 4;
  const liveSubagents = () => props.session?.subagents ?? [];

  /**
   * The agent's own summary of what this session is doing
   * (`EnrichedSession.summary`, derived daemon-side from the pane title),
   * on the agents that publish one. Renders as its own header line so the
   * preview names the session's work, not just the project it sits in.
   */
  const title = () => props.session?.summary ?? null;

  const metadata = createMemo(() => {
    const s = props.session;
    if (!s) return [];
    const prs = props.headerPR === false ? [] : branchPRs(s, props.facts ?? []);
    return metadataSegments(s, prs, separatorWidth());
  });

  return (
    <PreviewFrame width={props.width} focused={props.focused}>
      <Show
        when={props.session}
        fallback={
          <Text fg={theme.overlay}>
            {props.emptyText ?? "Select a session to preview"}
          </Text>
        }
      >
        {/* Each header field is one locked row. Directory and metadata used
            to wrap inside a title()?5:4 budget; Yoga then shrank the
            summary wrapper and the directory painted over the title
            (`/tmp/.../apilayout`). Truncate to the column and pin
            height=1 / flexShrink=0 so wrap cannot steal a neighbour. */}
        <box height={title() ? 5 : 4} flexDirection="column" flexShrink={0}>
          <box flexDirection="row" height={1} flexShrink={0}>
            <box flexGrow={1}>
              <Text fg={theme.text} wrapMode="none">
                <b>
                  {truncateMiddle(sessionName(props.session!), nameWidth())}
                </b>
              </Text>
            </box>
            <Text fg={statusColor()} wrapMode="none" flexShrink={0}>
              {statusIcon()} {statusText()}
            </Text>
          </box>
          {/* Stable wrapper: a summary can land after first render (enrich
              arrives over SSE), and a bare <Show> mounted late would append
              to the END of the parent box (opentui insertion anchor),
              landing the title under the separator. The always-mounted box
              pins its slot in the column order. Same fix pattern as the
              transcript slot in BackgroundPeek. height 0 when empty so the
              four-row header does not keep a blank gap. */}
          <box height={title() ? 1 : 0} flexDirection="column" flexShrink={0}>
            <Show when={title()}>
              <Text fg={theme.text} wrapMode="none">
                {truncateText(title() ?? "", separatorWidth())}
              </Text>
            </Show>
          </box>
          <box height={1} flexShrink={0}>
            <Text fg={theme.subtext} wrapMode="none">
              {truncateMiddle(
                shortenCwd(props.session!.paneCwd ?? props.session!.cwd),
                separatorWidth(),
              )}
            </Text>
          </box>
          <box height={1} flexShrink={0} flexDirection="row">
            <For each={metadata()}>
              {(segment) => (
                <Text fg={segment.fg} wrapMode="none">
                  {segment.text}
                </Text>
              )}
            </For>
          </box>
          <box height={1} flexShrink={0}>
            <Text fg={theme.border}>{"─".repeat(separatorWidth())}</Text>
          </box>
        </box>

        <Show when={liveSubagents().length > 0}>
          <box flexDirection="column" flexShrink={0}>
            <Text fg={theme.subtext}>
              <b>Agents ({liveSubagents().length})</b>
            </Text>
            <For each={liveSubagents().slice(0, AGENTS_SHOWN_MAX)}>
              {(sub) => <SubagentRow sub={sub} iconStyle={props.iconStyle} />}
            </For>
            <Show when={liveSubagents().length > AGENTS_SHOWN_MAX}>
              <Text fg={theme.overlay}>
                {"  "}+{liveSubagents().length - AGENTS_SHOWN_MAX} more
              </Text>
            </Show>
            <Text fg={theme.border}>{"─".repeat(separatorWidth())}</Text>
          </box>
        </Show>

        <Show when={props.session!.tmuxPane}>
          <Show
            when={content()}
            fallback={<Text fg={theme.overlay}>Loading...</Text>}
          >
            <scrollbox
              flexGrow={1}
              stickyScroll={true}
              stickyStart="bottom"
              ref={(r: ScrollBoxRenderable) => {
                props.onScrollboxRef?.(r);
              }}
            >
              <Text
                fg={theme.text}
                wrapMode="none"
                ref={(r: TextRenderable) => (textRef = r)}
              />
            </scrollbox>
          </Show>
        </Show>

        <Show when={!props.session!.tmuxPane}>
          <Show
            when={props.session!.trackingMode === "background"}
            fallback={<Text fg={theme.overlay}>No tmux pane associated</Text>}
          >
            <BackgroundPeek
              session={props.session!}
              onScrollboxRef={props.onScrollboxRef}
            />
          </Show>
        </Show>
      </Show>
    </PreviewFrame>
  );
};
