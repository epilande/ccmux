import type { Component } from "solid-js";
import { createMemo, For } from "solid-js";
import { MouseButton } from "@opentui/core";
import { useSharedTerminalDimensions } from "../utils/use-shared-dimensions";
import { truncateText, wrapText } from "../utils/format";
import { theme } from "../theme";
import { Text } from "./Text";

const MAX_WIDTH = 64;
const MIN_WIDTH = 24;
const KEY_WIDTH = 8;
/** Border (2), title, hint. */
const CHROME_ROWS = 4;

const CHANGED_KEYS = [
  ["space", "marks a session or group (it collapsed groups)"],
  ["enter", "on a group header collapses or expands it"],
  ["h / l", "switch view tabs (they collapsed and expanded)"],
] as const;

const SETTINGS = [
  "ccmux config set showTabs false",
  "ccmux config set columnHeader never",
];

interface Row {
  key?: string;
  text: string;
  accent?: boolean;
}

const BLANK: Row = { text: "" };

/**
 * What changed under a 1.4 user's fingers, shown once by the picker (see
 * `lib/upgrade-notice.ts`).
 *
 * Not a `NoticeDialog`: that one takes any key, and this opens with the
 * picker, where a key typed ahead out of habit would dismiss for good a
 * message nobody had read. Rows are pre-wrapped for its reason, though: the
 * height has to be known before layout, or the overflow draws past the border.
 */
export const UpgradeNotice: Component<{ onDismiss: () => void }> = (props) => {
  const dims = useSharedTerminalDimensions();
  const width = () =>
    Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, dims().width - 4));
  const contentWidth = () => Math.max(1, width() - 4);

  const rows = createMemo((): Row[] => {
    const wrapped = (text: string, indent: number) =>
      wrapText(text, Math.max(1, contentWidth() - indent));
    const keys = CHANGED_KEYS.flatMap(([key, text]) =>
      wrapped(text, KEY_WIDTH).map((line, i): Row => ({
        key: i === 0 ? key : "",
        text: line,
      })),
    );
    const settings = [
      ...wrapped(
        "Prefer the simpler 1.4 layout? Optional (reopen after):",
        0,
      ).map((text): Row => ({ text })),
      ...SETTINGS.flatMap((command) =>
        wrapped(command, 1).map(
          (line): Row => ({ text: ` ${line}`, accent: true }),
        ),
      ),
    ];
    const room = Math.max(1, dims().height - CHROME_ROWS);
    const spaced = [BLANK, ...keys, BLANK, ...settings, BLANK];
    if (spaced.length <= room) return spaced;
    // A short popup gives up the blank lines before any of the words.
    return [...keys, ...settings].slice(0, room);
  });
  const height = () => Math.min(dims().height, CHROME_ROWS + rows().length);

  return (
    <box
      position="absolute"
      top={Math.max(0, Math.floor((dims().height - height()) / 2))}
      left={Math.max(0, Math.floor((dims().width - width()) / 2))}
      width={width()}
      height={height()}
      backgroundColor={theme.base}
      borderStyle="single"
      borderColor={theme.border}
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
      onMouseDown={(event) => {
        if (event.button === MouseButton.LEFT) props.onDismiss();
      }}
    >
      <box height={1}>
        <Text fg={theme.text}>
          <strong>
            {truncateText("ccmux 1.5: some keys changed", contentWidth())}
          </strong>
        </Text>
      </box>
      <For each={rows()}>
        {(row) => (
          <box height={1} flexDirection="row">
            {row.key !== undefined && (
              <box width={KEY_WIDTH} height={1} flexShrink={0}>
                <Text fg={theme.mauve}>{row.key}</Text>
              </box>
            )}
            <Text fg={row.accent ? theme.blue : theme.text} wrapMode="none">
              {row.text}
            </Text>
          </box>
        )}
      </For>
      <box height={1}>
        <Text fg={theme.overlay}>
          {truncateText(
            "enter or esc to dismiss, then ? for every key",
            contentWidth(),
          )}
        </Text>
      </box>
    </box>
  );
};
