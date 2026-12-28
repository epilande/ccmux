/**
 * Copilot CLI transcript reader
 * (`~/.copilot/session-state/<uuid>/events.jsonl`).
 * Classification lives in `transcript-classifiers/copilot.ts`.
 */

import { classifyCopilotLine } from "../transcript-classifiers/copilot";
import type { TranscriptReader } from "../transcript-read";
import { foldJsonlTurns } from "../transcript-read";

export { classifyCopilotLine };

export const copilotTranscriptReader: TranscriptReader = {
  agentType: "copilot",
  async read(session, turns) {
    if (!session.logPath) return null;
    return foldJsonlTurns(session.logPath, turns, classifyCopilotLine);
  },
};
