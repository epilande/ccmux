/**
 * Shared extraction of Claude-shaped `{type: "text", text}` content blocks.
 * thinking / tool_use / toolCall / anything else is skipped. Used by the
 * Claude, Cursor, and pi-family classifiers so a block-array format shift
 * is one function, not three.
 */

export function collectTextBlocks(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as { type?: unknown; text?: unknown };
    if (typed.type !== "text") continue;
    if (typeof typed.text === "string" && typed.text.length > 0) {
      parts.push(typed.text);
    }
  }
  return parts.join("\n");
}
