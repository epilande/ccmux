/**
 * Antigravity transcript reader. Marker `transcript_path` is wired to
 * `session.logPath` VERBATIM (usually `.../logs/transcript.jsonl`) with no
 * pre-resolution — this reader owns full-vs-plain resolution AT READ TIME:
 * if the path's basename is `transcript.jsonl` and a sibling
 * `transcript_full.jsonl` exists next to it, that sibling is read instead
 * (the two differ in `tool_calls.args` quoting; the plain file may be all
 * that exists yet when the marker is first wired, so resolving at read time
 * rather than once, at wiring time, matters).
 *
 * Classification lives in `transcript-classifiers/antigravity.ts`.
 */

import { basename, dirname, join } from "path";
import { classifyAntigravityLine } from "../transcript-classifiers/antigravity";
import type { TranscriptReader } from "../transcript-read";
import { foldJsonlTurns } from "../transcript-read";

export { classifyAntigravityLine };

const FULL_TRANSCRIPT_NAME = "transcript_full.jsonl";
const PLAIN_TRANSCRIPT_NAME = "transcript.jsonl";

/** Prefer the sibling `transcript_full.jsonl` when the marker points at the
 *  plain file and the full one exists; otherwise read the path as given. */
async function resolveTranscriptPath(path: string): Promise<string> {
  if (basename(path) !== PLAIN_TRANSCRIPT_NAME) return path;
  const fullPath = join(dirname(path), FULL_TRANSCRIPT_NAME);
  try {
    if (await Bun.file(fullPath).exists()) return fullPath;
  } catch {
    // fall through to the plain path
  }
  return path;
}

export const antigravityTranscriptReader: TranscriptReader = {
  agentType: "antigravity",
  async read(session, turns) {
    if (!session.logPath) return null;
    const path = await resolveTranscriptPath(session.logPath);
    return foldJsonlTurns(path, turns, classifyAntigravityLine);
  },
};
