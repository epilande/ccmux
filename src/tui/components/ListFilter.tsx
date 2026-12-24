import type { KeyEvent, MouseEvent } from "@opentui/core";
import type { Component } from "solid-js";
import { theme } from "../theme";
import { Text } from "./Text";

/**
 * The `/` search the Worktrees and PRs & issues views share: its input row,
 * its keys, how a query matches and what an empty result says. Each view
 * keeps its own query and cursor, and supplies the text its rows match on.
 */

/** Case-insensitive substring over everything a row can be matched on. An
 *  empty query matches every row. No fuzzy scoring: a list whose ranking a
 *  user cannot predict is a list they read all of anyway. */
export function matchesFilter(haystack: string, query: string): boolean {
  return haystack.toLowerCase().includes(query.trim().toLowerCase());
}

/** What a list says when its query matches nothing. It names the narrowed
 *  repo (`scopeName`), because at 40 columns nothing else does while the
 *  filter is open, and the match may be in another repo. */
export function noMatchText(query: string, scopeName: string | null): string {
  return `Nothing matches "${query.trim()}"${scopeName ? ` in ${scopeName}` : ""}`;
}

/** The preview keys that carry no text, so the filter can pass them on. */
function isPreviewKey(event: KeyEvent): boolean {
  const key = event.name;
  if (event.ctrl) return key === "d" || key === "u";
  if (event.meta) return key === "h" || key === "l";
  return key === "tab";
}

/**
 * A key while the filter is open. The input owns every text key, so only the
 * keys handled here may be `preventDefault`ed: a handler that defaults
 * everything kills typing dead.
 */
export function handleFilterKey(
  event: KeyEvent,
  on: {
    move: (delta: number) => void;
    /** Esc. Drops the query along with the row that shows it, as
     *  `exitSearchMode` does for the session search: a query that outlived
     *  its row would leave the list narrowed for no visible reason. */
    clear: () => void;
    /** Enter. PICKS rather than merely blurring the input: the filter exists
     *  to reach a row, so the keystroke that ends typing is the one that acts
     *  on what typing found. */
    pick: () => void;
    /** `Tab` focuses the preview, `Ctrl+D/U` and `Alt+H/L` scroll and size
     *  it, so a filtered result can be read without leaving the filter. `P`
     *  is a letter here, and so is every other key App's view keys take. */
    preview: (event: KeyEvent) => void;
  },
): void {
  const key = event.name;
  if (key === "down" || (key === "n" && event.ctrl)) on.move(1);
  else if (key === "up" || (key === "p" && event.ctrl)) on.move(-1);
  else if (key === "escape") on.clear();
  else if (key === "return" || key === "enter") on.pick();
  else {
    if (isPreviewKey(event)) on.preview(event);
    return;
  }
  event.preventDefault();
}

/** The filter's row, in the session search's own shape: the `/ ` prefix and
 *  a placeholder. Draw it only while the filter is open. */
export const FilterInput: Component<{
  value: string;
  onInput: (value: string) => void;
  placeholder: string;
  /** Not while a dialog owns the keys: Enter in the filter opens one with
   *  the filter still up, and two focused inputs would both take the
   *  keystrokes. */
  enabled: boolean;
  /** The persistent view, whose root has no right padding of its own. */
  embedded?: boolean;
}> = (props) => (
  <box
    width="100%"
    height={1}
    flexShrink={0}
    flexDirection="row"
    paddingRight={props.embedded ? 1 : 0}
  >
    <Text fg={theme.overlay} width={2}>
      {"/ "}
    </Text>
    <input
      value={props.value}
      onInput={props.onInput}
      focused={props.enabled}
      // `focused` only applies on change, and OpenTUI focuses what a left
      // click lands on: behind a dialog, a click here would move the
      // dialog's typing into this hidden filter.
      onMouseDown={(event: MouseEvent) => {
        if (!props.enabled) event.preventDefault();
      }}
      placeholder={props.placeholder}
      placeholderColor={theme.overlay}
      textColor={theme.text}
      focusedTextColor={theme.text}
      cursorColor={theme.blue}
      backgroundColor="transparent"
      focusedBackgroundColor="transparent"
      width="100%"
    />
  </box>
);
