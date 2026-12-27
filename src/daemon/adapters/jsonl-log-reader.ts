import type { SessionState } from "../../types/session";
import type { FullDerivation, IncrementalDerivation } from "../log-adapter";

/**
 * Shared file reading and offset tracking for agents whose session log is one
 * append-only JSONL file read from the start (Codex, Copilot). Each adapter
 * supplies its own line parsing and state folding as a {@link JsonlLogFormat}.
 *
 * Claude reads a bounded tail instead, so it keeps its own reader in
 * `../parser.ts` (`readLogTailWithOffset` / `readLogIncremental`). Both follow
 * the same offset rule, stated on {@link readCompleteLines}.
 */
export interface JsonlLogFormat<Entry> {
  createInitialState(): SessionState;
  /** Parse newline-delimited content, skipping lines that don't parse. */
  parseEntries(content: string): Entry[];
  applyEntries(prev: SessionState, entries: Entry[]): SessionState;
}

/**
 * Read `source` up to and including its last newline.
 *
 * `byteLength` is how far an offset may advance, and it always comes from the
 * bytes this read returned, never from a separate stat. The agent can append
 * at any moment: a size taken after the read would skip whatever landed in
 * between, and one past a half-written last line would lose that line for
 * good. Counting raw bytes, not decoded text, also keeps the offset exact when
 * a line holds invalid UTF-8.
 */
async function readCompleteLines(
  source: Blob,
): Promise<{ content: string; byteLength: number; hasPartialLine: boolean }> {
  const bytes = new Uint8Array(await source.arrayBuffer());
  const byteLength = bytes.lastIndexOf(0x0a) + 1;
  return {
    content: new TextDecoder().decode(bytes.subarray(0, byteLength)),
    byteLength,
    hasPartialLine: byteLength < bytes.length,
  };
}

/** `LogAdapter.deriveFullState` for a JSONL log. */
export async function deriveFullFromJsonl<Entry>(
  path: string,
  format: JsonlLogFormat<Entry>,
): Promise<FullDerivation> {
  const initial = format.createInitialState();
  try {
    const { content, byteLength, hasPartialLine } = await readCompleteLines(
      Bun.file(path),
    );
    // Only a half-written first line so far: nothing to derive, and recording
    // offset 0 would write the placeholder over live state on every pass until
    // the line completes. `failed` leaves the session alone and retries.
    if (byteLength === 0 && hasPartialLine) {
      return { state: initial, newOffset: 0, failed: true };
    }
    return {
      state: format.applyEntries(initial, format.parseEntries(content)),
      newOffset: byteLength,
    };
  } catch {
    return { state: initial, newOffset: 0, failed: true };
  }
}

/** `LogAdapter.deriveIncrementalState` for a JSONL log. */
export async function deriveIncrementalFromJsonl<Entry>(
  path: string,
  offset: number,
  prev: SessionState,
  format: JsonlLogFormat<Entry>,
): Promise<IncrementalDerivation> {
  try {
    const file = Bun.file(path);
    if (offset >= file.size) {
      return { state: prev, newOffset: offset, hasNewEntries: false };
    }
    const { content, byteLength } = await readCompleteLines(file.slice(offset));
    const newOffset = offset + byteLength;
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
