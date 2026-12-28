/**
 * Gemini CLI message classifier. Gemini transcripts are a whole-file JSON
 * document (`{messages[]}`), not JSONL; each `messages[]` entry is still
 * one classified unit the turn fold and the search fold can share.
 *
 * A completed reply is `type: "gemini"` with a plain-string `content`;
 * `info`/`error` entries are skipped.
 *
 * Format drift found vs the research notes (2026-08-03): the notes describe
 * a user entry's `content` as a JSON-STRINGIFIED array needing a second
 * `JSON.parse`. Every real sample checked here (spanning Feb-Aug 2026)
 * instead carries a native array of `{text}` objects, never a string. Both
 * are handled defensively (string content is parsed as JSON, falling back
 * to using it verbatim if that fails) since the documented shape may still
 * appear on another machine or CLI version.
 */

import type { LineMeaning } from "../transcript-read";
import { SKIP_LINE } from "../transcript-read";

/** User `content` is normally a native array of `{text}` blocks; the
 *  research notes describe a JSON-stringified variant, handled defensively. */
function extractGeminiUserText(content: unknown): string {
  let blocks: unknown = content;
  if (typeof content === "string") {
    try {
      blocks = JSON.parse(content);
    } catch {
      return content.trim();
    }
  }
  if (!Array.isArray(blocks)) return "";
  const parts: string[] = [];
  for (const block of blocks) {
    if (
      block &&
      typeof block === "object" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("\n").trim();
}

export function classifyGeminiMessage(entry: unknown): LineMeaning {
  if (!entry || typeof entry !== "object") return SKIP_LINE;
  const message = entry as {
    type?: unknown;
    timestamp?: unknown;
    content?: unknown;
  };
  const timestamp =
    typeof message.timestamp === "string" ? message.timestamp : undefined;

  if (message.type === "gemini") {
    const text =
      typeof message.content === "string" ? message.content.trim() : "";
    if (!text) return SKIP_LINE;
    return { kind: "assistant", text, timestamp };
  }

  if (message.type === "user") {
    const text = extractGeminiUserText(message.content);
    if (!text) return SKIP_LINE;
    return { kind: "user", text, timestamp };
  }

  return SKIP_LINE;
}
