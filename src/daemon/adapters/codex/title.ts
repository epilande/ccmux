import { CODEX_TITLE_THREAD_ID } from "../../../lib/agents";

const THREAD_ID_SEGMENT = new RegExp(`^${CODEX_TITLE_THREAD_ID}$`);

/** The spinner frame or mic dot Codex joins to a segment with a space. */
const SEGMENT_DECORATION = /^[\u25CF\u2800-\u28FF\s]+|[\u2800-\u28FF\s]+$/g;

/**
 * The thread a Codex pane is showing, read from the `thread-id` item of its
 * `[tui].terminal_title`, or null when the title doesn't carry one. Codex cuts
 * the id to 29 characters, so this is a PREFIX of the session id.
 *
 * Only a whole ` | ` segment counts, since a thread name is free text and can
 * mention another session's id. The last one wins, because `ccmux setup` puts
 * the item after the name.
 */
export function codexTitleThreadId(
  title: string | null | undefined,
): string | null {
  if (!title) return null;
  for (const segment of title.split(" | ").reverse()) {
    const text = segment.replace(SEGMENT_DECORATION, "");
    if (THREAD_ID_SEGMENT.test(text)) return text.replace(/\.+$/, "");
  }
  return null;
}
