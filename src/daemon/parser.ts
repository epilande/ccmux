import { closeSync, openSync, readSync } from "fs";
import type { BaseLogEntry, LogEntry } from "../types";
import { deriveProject } from "./project-derivation";

/** Keyed by every variant, so adding one to {@link LogEntry} without listing
 *  it here fails to compile rather than quietly parsing it as unknown. */
const KNOWN_LOG_ENTRY_TYPES: Record<
  Exclude<LogEntry["type"], "unknown">,
  true
> = {
  progress: true,
  result: true,
  assistant: true,
  user: true,
  summary: true,
  system: true,
  "queue-operation": true,
};

/**
 * Narrow one parsed JSONL value onto the closed {@link LogEntry} union. A
 * `type` outside the known variants becomes `{ type: "unknown", rawType }`
 * (every other field kept), so consumers can switch exhaustively; a
 * non-object line (a bare `null`, a number) is not an entry and is dropped.
 */
function toLogEntry(value: unknown): LogEntry | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const rawType = typeof record.type === "string" ? record.type : "";
  if (Object.hasOwn(KNOWN_LOG_ENTRY_TYPES, rawType)) return value as LogEntry;
  return { ...(value as BaseLogEntry), type: "unknown", rawType };
}

export function parseLogEntries(content: string): LogEntry[] {
  const lines = content.trim().split("\n");
  const entries: LogEntry[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // Skip malformed lines
    }
    const entry = toLogEntry(parsed);
    if (entry) entries.push(entry);
  }

  return entries;
}

/**
 * Read the last N entries from a log file
 * Uses backwards chunking to avoid loading the entire file into memory
 *
 * `maxBytes` caps how far back the doubling window may grow: entries with
 * huge payloads (large tool results) can make "the last N entries" span
 * megabytes, and each doubling re-reads and re-parses the whole window.
 * Callers on a latency-sensitive path (the TUI peek) pass a ceiling and
 * accept fewer entries.
 *
 * Parses to EOF: a last line with no trailing newline still counts when it
 * is complete JSON (a half-written one fails to parse and is skipped). That
 * is right for a read that resumes nothing, like the transcript peek; a read
 * that seeds an incremental offset wants {@link readLogTailWithOffset}.
 */
export async function readLogTail(
  path: string,
  maxEntries: number,
  maxBytes?: number,
): Promise<LogEntry[]> {
  return (await readTailWindow(path, maxEntries, maxBytes, false)).entries;
}

/**
 * {@link readLogTail}, plus the byte offset an incremental read should resume
 * from so it sees every entry after the ones returned, and none of them twice.
 *
 * `endOffset` is just past the last newline-terminated line in the window
 * read, or the window's start when it holds none. It comes from the SAME read
 * as the entries, never from a later stat: bytes appended after the read sit
 * past it, and a trailing line with no newline yet is left out of both the
 * entries and the offset (unlike {@link readLogTail}), so
 * {@link readLogIncremental}, which also stops at the last newline, picks it
 * up whole once it completes. A read error answers an empty tail at offset 0,
 * which makes the caller's next pass re-read from the start.
 */
export async function readLogTailWithOffset(
  path: string,
  maxEntries: number,
  maxBytes?: number,
): Promise<{ entries: LogEntry[]; endOffset: number }> {
  return readTailWindow(path, maxEntries, maxBytes, true);
}

/**
 * The backwards-doubling tail read both of the above share. With
 * `terminatedOnly`, the entries stop at the last newline, matching the
 * offset; without it they run to EOF and the offset is meaningless to the
 * caller.
 */
async function readTailWindow(
  path: string,
  maxEntries: number,
  maxBytes: number | undefined,
  terminatedOnly: boolean,
): Promise<{ entries: LogEntry[]; endOffset: number }> {
  try {
    const file = Bun.file(path);
    const size = file.size;

    if (size === 0) return { entries: [], endOffset: 0 };

    const limit =
      maxBytes !== undefined ? Math.min(size, Math.max(0, maxBytes)) : size;
    if (limit === 0) return { entries: [], endOffset: size };

    const CHUNK_SIZE = 64 * 1024;
    let readSize = Math.min(CHUNK_SIZE, limit);
    let entries: LogEntry[] = [];
    let endOffset = size;

    while (entries.length < maxEntries && readSize <= limit) {
      const start = Math.max(0, size - readSize);
      // Bytes, not text: the window may start mid-character, and the offset
      // must count the file's bytes, not a decode's replacement characters.
      const bytes = new Uint8Array(await file.slice(start, size).arrayBuffer());
      const lastNewline = bytes.lastIndexOf(0x0a);
      endOffset = start + lastNewline + 1;
      const parsed = terminatedOnly
        ? bytes.subarray(0, lastNewline + 1)
        : bytes;
      const lines = new TextDecoder().decode(parsed).split("\n");
      if (start > 0) lines.shift(); // Discard potentially partial first line

      entries = parseLogEntries(lines.join("\n"));

      if (entries.length >= maxEntries || readSize >= limit) break;
      readSize = Math.min(readSize * 2, limit);
    }

    return { entries: entries.slice(-maxEntries), endOffset };
  } catch {
    return { entries: [], endOffset: 0 };
  }
}

/**
 * Read the timestamp of the first entry in a JSONL log (the head), used to
 * derive a subagent's spawn time. Returns null when no early entry carries
 * a `timestamp` or on read error.
 */
export function readFirstEntryTimestamp(path: string): string | null {
  return scanTranscriptHead(path, 64 * 1024, (entry) =>
    typeof entry.timestamp === "string" && entry.timestamp.length > 0
      ? entry.timestamp
      : null,
  );
}

/**
 * Both head facts a subagent needs — its spawn timestamp and the directory
 * it is working in — from ONE scan.
 *
 * Separate from {@link readFirstEntryTimestamp} rather than replacing it,
 * because the two windows differ for a reason: a timestamp is on the very
 * first line, while the cwd-bearing line is often a huge pasted entry a few
 * lines in (see {@link readTranscriptCwd}'s 256 KB default and the corpus
 * measurement above it). Callers that only want the timestamp should keep
 * paying the smaller read.
 *
 * The scan stops as soon as both are known; a head carrying only one still
 * returns that one, because the accumulator outlives the early exit.
 */
export function readFirstEntryFacts(
  path: string,
  initialBytes = 256 * 1024,
): { timestamp: string | null; cwd: string | null } {
  const facts: { timestamp: string | null; cwd: string | null } = {
    timestamp: null,
    cwd: null,
  };
  scanTranscriptHead(path, initialBytes, (entry) => {
    if (
      facts.timestamp === null &&
      typeof entry.timestamp === "string" &&
      entry.timestamp.length > 0
    ) {
      facts.timestamp = entry.timestamp;
    }
    if (
      facts.cwd === null &&
      typeof entry.cwd === "string" &&
      entry.cwd.length > 0
    ) {
      facts.cwd = entry.cwd;
    }
    // Non-null ends the scan, so only claim done once both are in hand.
    return facts.timestamp !== null && facts.cwd !== null ? true : null;
  });
  return facts;
}

/**
 * Extract session ID (UUID) from log file path
 * Path format: ~/.claude/projects/<encoded-path>/<uuid>.jsonl
 */
export function extractSessionIdFromPath(path: string): string | null {
  const match = path.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i,
  );
  return match ? match[1] : null;
}

/**
 * Extract encoded project path from log file path
 * Path format: ~/.claude/projects/<encoded-path>/<uuid>.jsonl
 *
 * Returns the raw encoded path (e.g., "-Users-name-Code-project-name")
 * without decoding, to avoid lossy conversion of hyphens to slashes.
 */
export function extractEncodedProjectPath(logPath: string): string | null {
  const parts = logPath.split("/");
  const projectsIndex = parts.findIndex((p) => p === "projects");

  if (projectsIndex === -1 || projectsIndex >= parts.length - 2) {
    return null;
  }

  return parts[projectsIndex + 1];
}

/**
 * Decode an encoded project path from the file system path
 * Claude encodes paths by replacing / with -
 */
export function decodeProjectPath(encoded: string): string {
  // Encoded format: -Users-name-project becomes /Users/name/project
  if (encoded.startsWith("-")) {
    return encoded.replace(/-/g, "/");
  }
  return encoded;
}

/**
 * Extract project name and cwd from a log file path
 */
export function extractProjectInfo(logPath: string): {
  project: string;
  cwd: string;
} {
  // Path format: ~/.claude/projects/<encoded-path>/<uuid>.jsonl
  const parts = logPath.split("/");
  const projectsIndex = parts.findIndex((p) => p === "projects");

  if (projectsIndex === -1 || projectsIndex >= parts.length - 2) {
    return { project: "unknown", cwd: "/" };
  }

  const encodedPath = parts[projectsIndex + 1];
  const cwd = decodeProjectPath(encodedPath);
  const project = deriveProject(cwd, "unknown");

  return { project, cwd };
}

/**
 * Peek a transcript's early entries for the raw `cwd` field (the raw cwd
 * is the authoritative match key; the encoded project dir name is only a
 * grouping pre-filter, and its encoding is many-to-one). The cwd appears
 * on the first user/assistant entry,
 * typically within the first few lines — leading `mode`/meta entries carry
 * none — so a bounded head read suffices. Returns null when no early entry
 * carries a cwd (e.g. a transcript with no turns yet) or on read error.
 *
 * Sync by design: the binder consumes this through a pure observation
 * callback, and the read is a single bounded page-in of a local file.
 */
export function readTranscriptCwd(
  path: string,
  initialBytes = 256 * 1024,
): string | null {
  return scanTranscriptHead(path, initialBytes, (entry) =>
    typeof entry.cwd === "string" && entry.cwd.length > 0 ? entry.cwd : null,
  );
}

/**
 * Hard ceiling on how far `scanTranscriptHead` will grow its read window.
 * Measured over a 496-transcript corpus, the cwd-bearing line itself (one
 * giant pasted entry, typically at line index 2 or 3) ran 264 KB to 626 KB;
 * this leaves generous headroom above that without growing unbounded on a
 * pathological file.
 */
const TRANSCRIPT_HEAD_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Scan a transcript's head for the first entry `extract` accepts, expanding
 * the read window (doubling from `initialBytes`) until 50 complete lines
 * are available, EOF is reached, or `TRANSCRIPT_HEAD_MAX_BYTES` is hit.
 *
 * A fixed-size read is unsafe here: a single JSONL line can be hundreds of
 * KB (one giant pasted entry), and when it straddles the read boundary the
 * trailing-partial-line drop throws the whole line away, including
 * whatever `extract` was looking for. The 50-line cap is the real logical
 * limit ("early entries only") — the byte window is just how far we have
 * to read to be sure we saw them, so it grows rather than staying fixed.
 *
 * Tolerates malformed lines. Returns null when no early entry matches or
 * on read error.
 *
 * Sync by design: callers need a bounded page-in of a local file (the
 * binder consumes `readTranscriptCwd` through a pure observation
 * callback).
 */
function scanTranscriptHead<T>(
  path: string,
  initialBytes: number,
  extract: (entry: Record<string, unknown>) => T | null,
): T | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    let readSize = Math.min(initialBytes, TRANSCRIPT_HEAD_MAX_BYTES);
    for (;;) {
      const buf = Buffer.alloc(readSize);
      const bytes = readSync(fd, buf, 0, readSize, 0);
      const head = buf.toString("utf-8", 0, bytes);
      const lines = head.split("\n");
      const atEof = bytes < readSize;
      // Drop a trailing partial line unless the whole file fit in the window.
      const complete = atEof ? lines : lines.slice(0, -1);
      const atCeiling = readSize >= TRANSCRIPT_HEAD_MAX_BYTES;
      if (complete.length < 50 && !atEof && !atCeiling) {
        readSize = Math.min(readSize * 2, TRANSCRIPT_HEAD_MAX_BYTES);
        continue;
      }
      for (const line of complete.slice(0, 50)) {
        if (!line.trim()) continue;
        try {
          const value = extract(JSON.parse(line) as Record<string, unknown>);
          if (value !== null) return value;
        } catch {
          // Skip malformed lines.
        }
      }
      return null;
    }
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Read the first newline-terminated line of a file without loading the rest.
 *
 * Tries a 64 KB head first; on no newline, expands to `maxBytes` (default 1
 * MB). Returns `null` when the first line still doesn't fit, or on read
 * error. Used to extract `session_meta` from Codex rollouts whose `payload.
 * instructions` field can carry inlined `AGENTS.md` content well over 64 KB.
 */
export async function readFirstLine(
  path: string,
  maxBytes = 1024 * 1024,
): Promise<string | null> {
  try {
    const file = Bun.file(path);
    const initial = Math.min(64 * 1024, file.size);
    let head = await file.slice(0, initial).text();
    let newlineIdx = head.indexOf("\n");
    if (newlineIdx === -1 && initial < file.size && initial < maxBytes) {
      const expanded = Math.min(maxBytes, file.size);
      head = await file.slice(0, expanded).text();
      newlineIdx = head.indexOf("\n");
    }
    if (newlineIdx === -1) return null;
    return head.slice(0, newlineIdx);
  } catch {
    return null;
  }
}

/**
 * Read incremental log entries starting from a byte offset
 * Uses Bun.file().slice() to only read bytes from the offset, avoiding full file load
 */
export async function readLogIncremental(
  path: string,
  fromOffset: number,
): Promise<{ entries: LogEntry[]; newOffset: number }> {
  try {
    const file = Bun.file(path);
    const size = file.size;

    if (fromOffset >= size) {
      return { entries: [], newOffset: fromOffset };
    }

    const blob = file.slice(fromOffset);
    const newContent = await blob.text();
    const lastNewline = newContent.lastIndexOf("\n");
    if (lastNewline === -1) {
      return { entries: [], newOffset: fromOffset };
    }

    const completeContent = newContent.slice(0, lastNewline + 1);
    const entries = parseLogEntries(completeContent);
    const bytesConsumed = Buffer.byteLength(completeContent, "utf-8");

    return { entries, newOffset: fromOffset + bytesConsumed };
  } catch {
    return { entries: [], newOffset: fromOffset };
  }
}
