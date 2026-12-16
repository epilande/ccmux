import { renderJqGuard } from "../jq-requirement";

/**
 * No jq means no marker. Still answer Antigravity with `{}` and exit 0, and
 * leave the breadcrumb that `ccmux setup --status` and the daemon report.
 */
const JQ_GUARD = renderJqGuard(
  "antigravity",
  `echo '{}'
  exit 0`,
);

function markerScript(state: "working" | "idle"): string {
  return `#!/bin/bash
# ccmux-antigravity-hook v1
# Antigravity passes the full parent environment to hooks. Never print it.
MARKERS_DIR="\${CCMUX_HOME:-$HOME/.config/ccmux}/session-pids"
INPUT=$(cat 2>/dev/null) || INPUT=""

${JQ_GUARD}

SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.conversationId // empty' 2>/dev/null) || SESSION_ID=""
TRANSCRIPT_PATH=$(printf '%s' "$INPUT" | jq -r '.transcriptPath // empty' 2>/dev/null) || TRANSCRIPT_PATH=""
if [ -n "$SESSION_ID" ]; then
  mkdir -p "$MARKERS_DIR" 2>/dev/null || true
  AGY_TTY=$(ps -p $PPID -o tty= 2>/dev/null | tr -d ' ') || AGY_TTY=""
  MARKER_FILE="$MARKERS_DIR/antigravity-$SESSION_ID.json"
  # Stamps use jq's fractional "now", never whole-second "date +%s".
  if [ -f "$MARKER_FILE" ]; then
    jq --arg state "${state}" --arg pid "$PPID" \\
      --arg tty "\${AGY_TTY:-unknown}" --arg transcript "$TRANSCRIPT_PATH" \\
      '. + {state: $state, state_timestamp: now, timestamp: now} | if .pid == null then .pid = ($pid|tonumber) else . end | if .tty == null or .tty == "" then .tty = $tty else . end | if $transcript != "" then .transcript_path = $transcript else . end' \\
      "$MARKER_FILE" > "$MARKER_FILE.tmp" 2>/dev/null && mv "$MARKER_FILE.tmp" "$MARKER_FILE" 2>/dev/null || true
  else
    jq -nc --arg state "${state}" --arg sid "$SESSION_ID" \\
      --arg pid "$PPID" --arg tty "\${AGY_TTY:-unknown}" --arg transcript "$TRANSCRIPT_PATH" \\
      '{agent_type: "antigravity", pid: ($pid|tonumber), tty: $tty, session_id: $sid, state: $state, state_timestamp: now, timestamp: now} | if $transcript != "" then .transcript_path = $transcript else . end' \\
      > "$MARKER_FILE.tmp" 2>/dev/null && mv "$MARKER_FILE.tmp" "$MARKER_FILE" 2>/dev/null || true
  fi
fi

echo '{}'
exit 0
`;
}

export const PREINVOCATION_HOOK_SCRIPT = markerScript("working");
export const STOP_HOOK_SCRIPT = markerScript("idle");
