/**
 * Cursor CLI transcript reader
 * (`~/.cursor/projects/<slug>/agent-transcripts/<cid>/<cid>.jsonl`).
 * Classification lives in `transcript-classifiers/cursor.ts`.
 */

import { classifyCursorLine } from "../transcript-classifiers/cursor";
import type { TranscriptReader } from "../transcript-read";
import { foldJsonlTurns } from "../transcript-read";

export { classifyCursorLine };

export const cursorTranscriptReader: TranscriptReader = {
  agentType: "cursor",
  async read(session, turns) {
    if (!session.logPath) return null;
    return foldJsonlTurns(session.logPath, turns, classifyCursorLine);
  },
};
