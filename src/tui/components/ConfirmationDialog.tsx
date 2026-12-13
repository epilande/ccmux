import type { Component } from "solid-js";
import { createMemo } from "solid-js";
import { useSharedTerminalDimensions } from "../utils/use-shared-dimensions";
import { MouseButton } from "@opentui/core";
import type { Session } from "../../types";
import type { ConfirmAction } from "../store";
import { truncateText } from "../utils/format";
import { theme } from "../theme";
import { Text } from "./Text";

const MAX_WIDTH = 50;
const MIN_WIDTH = 24;
const HEIGHT = 7;

interface ConfirmationDialogProps {
  session: (Session & { tmuxTarget?: string | null }) | null;
  action: ConfirmAction | null;
  sessionCount?: number;
  groupLabel?: string;
  onConfirm?: () => void;
  onCancel?: () => void;
}

export const ConfirmationDialog: Component<ConfirmationDialogProps> = (
  props,
) => {
  const title = createMemo(() => {
    switch (props.action) {
      case "kill-all":
        return "Kill All Sessions?";
      case "kill-group":
        return "Kill Sessions?";
      case "restart":
        return "Restart Session?";
      case "restart-group":
        return "Restart Sessions?";
      case "send-review":
        return "Send review comments";
      default:
        return "Kill Session?";
    }
  });

  const subtitle = createMemo(() => {
    if (props.action === "send-review") {
      const n = props.sessionCount ?? 0;
      const agent = props.session?.agentType ?? "agent";
      return `Send ${n} comment${n === 1 ? "" : "s"} to ${agent}?`;
    }
    if (props.action === "kill-group" || props.action === "restart-group") {
      const n = props.sessionCount ?? 0;
      const label = props.groupLabel || "group";
      return `${n} session${n !== 1 ? "s" : ""} · ${label}`;
    }
    if (props.action === "kill-all") {
      const n = props.sessionCount ?? 0;
      return `(${n} session${n !== 1 ? "s" : ""})`;
    }
    const session = props.session;
    if (!session) return "Unknown session";
    // Agents sharing a worktree share a project, so agent and pane come first
    // and survive truncation.
    return [
      session.agentType,
      session.tmuxTarget ?? session.tmuxPane,
      session.project || session.cwd || session.id,
    ]
      .filter(Boolean)
      .join(" · ");
  });

  const dims = useSharedTerminalDimensions();
  const width = () =>
    Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, dims().width - 4));
  const height = () => Math.min(Math.max(1, dims().height), HEIGHT);

  return (
    <box
      position="absolute"
      /* Centered by arithmetic rather than a 50% offset and a negative
         margin, which disagree by a row when dialog and terminal are both
         odd-height (see `NoticeDialog`). The width clamp is what keeps this
         box inside a 30-column sidebar. */
      top={Math.max(0, Math.floor((dims().height - height()) / 2))}
      left={Math.max(0, Math.floor((dims().width - width()) / 2))}
      width={width()}
      height={height()}
      backgroundColor={theme.base}
      borderStyle="single"
      borderColor={theme.border}
      flexDirection="column"
      justifyContent="center"
      alignItems="center"
    >
      <Text fg={theme.text}>
        <strong>{truncateText(title(), Math.max(1, width() - 4))}</strong>
      </Text>
      <box height={1} />
      <Text fg={theme.subtext}>
        {truncateText(subtitle(), Math.max(1, width() - 4))}
      </Text>
      <box height={1} />
      <box flexDirection="row">
        <box
          flexDirection="row"
          onMouseDown={(event) => {
            if (event.button === MouseButton.LEFT) props.onConfirm?.();
          }}
        >
          <Text fg={theme.green}>
            <strong>Y</strong>
          </Text>
          <Text fg={theme.overlay}> confirm </Text>
        </box>
        <box
          flexDirection="row"
          onMouseDown={(event) => {
            if (event.button === MouseButton.LEFT) props.onCancel?.();
          }}
        >
          <Text fg={theme.red}>
            <strong>N</strong>
          </Text>
          <Text fg={theme.overlay}> cancel</Text>
        </box>
      </box>
    </box>
  );
};
