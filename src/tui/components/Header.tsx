import type { Component } from "solid-js";
import type { ConnectionState } from "../utils/sse";
import { theme } from "../theme";
import { Text } from "./Text";

interface HeaderProps {
  sessionCount: number;
  totalCount?: number;
  hideIdle?: boolean;
  /** Repo root the list is narrowed to; the sidebar has no strip to show it. */
  scope?: string | null;
  connectionState: ConnectionState;
  /** Daemon scans have been failing long enough to serve stale state;
   *  surfaces a warning segment when true. */
  daemonDegraded?: boolean;
  dimmed?: boolean;
  /** Count of `ccmux invoke` workers currently in flight (Claude +
   *  subprocess). Shown only when nonzero. */
  invokeInFlight?: number;
  /** Marked rows `x` and `r` would act on. Shown only when nonzero: the
   *  sidebar draws no footer, so this is its only count of them. */
  marked?: number;
  /** A `V` range is open: the marked count gains a `V` prefix, the
   *  sidebar's only cue that `j`/`k` are still extending it. */
  markRange?: boolean;
}

/** Connection-dot color by state. A function (not a module const) so it reads
 * the live `theme` after `applyTheme` instead of freezing the default palette
 * at import time. */
export function dotColor(state: ConnectionState): string {
  const colors: Record<ConnectionState, string> = {
    connected: theme.green,
    reconnecting: theme.yellow,
    disconnected: theme.red,
  };
  return colors[state];
}

export const Header: Component<HeaderProps> = (props) => {
  const c = (color?: string) => (props.dimmed ? theme.border : color);
  return (
    <box width="100%" height={1} paddingLeft={1} paddingRight={1}>
      <box flexDirection="row" width="100%">
        <Text flexShrink={0} fg={c(dotColor(props.connectionState))}>
          ●{" "}
        </Text>
        <Text flexShrink={0} fg={c(theme.text)}>
          <b>Sessions</b>
        </Text>
        <Text flexShrink={0} fg={c(theme.overlay)}>
          {" "}
          ({props.sessionCount}
          {props.totalCount != null ? `/${props.totalCount}` : ""})
        </Text>
        {/* Compact and ahead of every other signal: a 30-column rail with
            `f` on still has room for `✓4` (or `V✓4` mid-range), which says
            what `x` and `r` will act on. */}
        {props.marked ? (
          <Text
            flexShrink={0}
            fg={c(props.markRange ? theme.blue : theme.subtext)}
          >
            {" "}
            {props.markRange ? "V" : ""}✓{props.marked}
          </Text>
        ) : null}
        {props.hideIdle && (
          <Text flexShrink={0} fg={c(theme.yellow)}>
            {" "}
            [active]
          </Text>
        )}
        {props.invokeInFlight ? (
          <Text flexShrink={0} fg={c(theme.peach)}>
            {" "}
            · {props.invokeInFlight} invoking
          </Text>
        ) : null}
        {props.daemonDegraded ? (
          <Text flexShrink={0} fg={c(theme.yellow)}>
            {" "}
            ⚠ daemon degraded: scans failing
          </Text>
        ) : null}
        {/* The only segment allowed to shrink: a long repo name gives way
            before any signal does. */}
        {props.scope ? (
          <Text fg={c(theme.blue)}> {props.scope.split("/").pop()}</Text>
        ) : null}
      </box>
    </box>
  );
};
