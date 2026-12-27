import type { Component } from "solid-js";
import { Show } from "solid-js";
import { MouseButton } from "@opentui/core";
import { truncateText } from "../utils/format";
import { theme } from "../theme";
import { HighlightedText } from "./HighlightedText";
import { Text } from "./Text";

interface OrdinarySessionItemProps {
  name: string;
  /** The name with a search's matched characters wrapped in `<b>`. */
  highlight?: string | null;
  selected: boolean;
  /** Columns the row is laid out in. */
  width: number;
  dimmed?: boolean;
  onActivate?: () => void;
}

/** Lines the name up under its section header's label, past the triangle. */
const INDENT = 3;

/** One tmux session with no agent in it: its name, on one line. */
export const OrdinarySessionItem: Component<OrdinarySessionItemProps> = (
  props,
) => {
  const c = (color: string) => (props.dimmed ? theme.border : color);
  return (
    <box
      width="100%"
      height={1}
      paddingLeft={INDENT}
      paddingRight={1}
      backgroundColor={
        props.selected && !props.dimmed ? theme.surface : undefined
      }
      onMouseDown={(event) => {
        if (event.button !== MouseButton.LEFT) return;
        event.preventDefault();
        event.stopPropagation();
        props.onActivate?.();
      }}
    >
      <Show
        when={props.highlight}
        fallback={
          <Text fg={c(theme.text)} wrapMode="none">
            {truncateText(props.name, Math.max(1, props.width - INDENT - 1))}
          </Text>
        }
      >
        <HighlightedText
          text={props.highlight ?? ""}
          highlightColor={c(theme.yellow)}
          baseColor={c(theme.text)}
        />
      </Show>
    </box>
  );
};
