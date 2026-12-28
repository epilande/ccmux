/**
 * OpenCode classifiers. Unlike the JSONL agents, OpenCode's conversation
 * lives in SQLite (`message`/`part` on 1.x, `session_message` on 2.x). A
 * "line" here is one message row (1.x) or one typed session_message row
 * (2.x), not a file line. The turn fold still owns pairing and the 2.x
 * idle-bounded state machine; these functions only answer "is this row
 * user text, assistant text, or skip".
 */

import type { LineMeaning } from "../transcript-read";
import { SKIP_LINE } from "../transcript-read";

export interface OpenCodePart {
  type?: unknown;
  text?: unknown;
  reason?: unknown;
}

/**
 * Join a message's `text` parts. When `maxBytes` is set, a part longer than
 * that is skipped (the JSONL fold's oversized-line analogue) and
 * `truncated` is set. The classifier itself does not size-guard; the
 * reader's fold does.
 */
export function joinOpenCodeTextParts(
  parts: ReadonlyArray<OpenCodePart>,
  maxBytes?: number,
): { text: string; truncated: boolean } {
  let truncated = false;
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type !== "text") continue;
    if (typeof part.text !== "string" || part.text.length === 0) continue;
    if (maxBytes !== undefined && part.text.length > maxBytes) {
      truncated = true;
      continue;
    }
    chunks.push(part.text);
  }
  return { text: chunks.join("\n\n"), truncated };
}

function hasOpenCodeStopFinish(parts: ReadonlyArray<OpenCodePart>): boolean {
  return parts.some((p) => p.type === "step-finish" && p.reason === "stop");
}

/** A 2.x step's `content[]` items, minus anything that is not an object
 *  (one malformed item must not lose the whole transcript). */
export function openCode2ContentParts(content: unknown): OpenCodePart[] {
  if (!Array.isArray(content)) return [];
  return content.filter(
    (item): item is OpenCodePart => !!item && typeof item === "object",
  );
}

/**
 * Classify one OpenCode 1.x `message.data` blob plus its `part` rows.
 * An assistant message only counts when a sibling part is
 * `step-finish` / `reason: "stop"` (the SQL analogue of the JSONL readers'
 * "unanswered prompt" rule). Tool/reasoning parts never contribute text.
 */
export function classifyOpenCode1Message(
  data: unknown,
  parts: ReadonlyArray<OpenCodePart>,
): LineMeaning {
  if (!data || typeof data !== "object") return SKIP_LINE;
  const role = (data as { role?: unknown }).role;
  if (role !== "assistant" && role !== "user") return SKIP_LINE;
  if (role === "assistant" && !hasOpenCodeStopFinish(parts)) return SKIP_LINE;
  const { text } = joinOpenCodeTextParts(parts);
  if (!text) return SKIP_LINE;
  return { kind: role, text };
}

/**
 * Classify one OpenCode 2.x `session_message` row. `idle` is a turn
 * boundary, not conversational text, so it classifies as skip — the 2.x
 * fold still treats it as a state-machine event.
 */
export function classifyOpenCode2Row(type: string, data: unknown): LineMeaning {
  if (!data || typeof data !== "object") return SKIP_LINE;
  const record = data as { text?: unknown; content?: unknown };

  if (type === "assistant") {
    const { text } = joinOpenCodeTextParts(
      openCode2ContentParts(record.content),
    );
    if (!text) return SKIP_LINE;
    return { kind: "assistant", text };
  }

  if (type === "user") {
    const text = typeof record.text === "string" ? record.text : "";
    if (!text) return SKIP_LINE;
    return { kind: "user", text };
  }

  return SKIP_LINE;
}
