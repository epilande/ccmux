import type { SessionState } from "../../types/session";
import type { FullDerivation, IncrementalDerivation } from "../log-adapter";

/** The agent-specific half of a JSONL log: its line format and what it means. */
export interface JsonlLogFormat<Entry> {
  createInitialState(): SessionState;
  parseEntries(content: string): Entry[];
  applyEntries(prev: SessionState, entries: Entry[]): SessionState;
}

/**
 * Read the newline-terminated lines from `offset` on, plus the offset just
 * past the last of them.
 *
 * The offset comes from the SAME bytes as the content, never from a stat: a
 * line appended after the read sits past it, and a line still being written
 * is left out of both, so the next read picks either up whole. It counts the
 * file's bytes rather than re-encoding the decoded text, which differs in
 * length when the file holds a BOM or invalid UTF-8.
 */
async function readCompleteLines(
  path: string,
  offset: number,
): Promise<{ content: string; newOffset: number }> {
  const file = Bun.file(path);
  const bytes = await (offset > 0 ? file.slice(offset) : file).bytes();
  const end = bytes.lastIndexOf(0x0a) + 1;
  return {
    content: new TextDecoder().decode(bytes.subarray(0, end)),
    newOffset: offset + end,
  };
}

/** `LogAdapter.deriveFullState` for a log read from its first line. */
export async function deriveFullJsonlState<Entry>(
  path: string,
  format: JsonlLogFormat<Entry>,
): Promise<FullDerivation> {
  const initial = format.createInitialState();
  let read: { content: string; newOffset: number };
  try {
    read = await readCompleteLines(path, 0);
  } catch {
    return { state: initial, newOffset: 0, failed: true };
  }
  const entries = format.parseEntries(read.content);
  return {
    state: format.applyEntries(initial, entries),
    newOffset: read.newOffset,
  };
}

/** `LogAdapter.deriveIncrementalState` for the same log. */
export async function deriveIncrementalJsonlState<Entry>(
  path: string,
  offset: number,
  prev: SessionState,
  format: JsonlLogFormat<Entry>,
): Promise<IncrementalDerivation> {
  try {
    if (offset >= Bun.file(path).size) {
      return { state: prev, newOffset: offset, hasNewEntries: false };
    }
    const { content, newOffset } = await readCompleteLines(path, offset);
    const entries = format.parseEntries(content);
    if (entries.length === 0) {
      return { state: prev, newOffset, hasNewEntries: false };
    }
    return {
      state: format.applyEntries(prev, entries),
      newOffset,
      hasNewEntries: true,
    };
  } catch {
    return { state: prev, newOffset: offset, hasNewEntries: false };
  }
}
