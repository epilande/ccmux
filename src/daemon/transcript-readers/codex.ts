/**
 * Codex transcript reader (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 * Classification lives in `transcript-classifiers/codex.ts`.
 */

import { classifyCodexLine } from "../transcript-classifiers/codex";
import type { TranscriptReader } from "../transcript-read";
import { foldJsonlTurns } from "../transcript-read";

export { classifyCodexLine };

export const codexTranscriptReader: TranscriptReader = {
  agentType: "codex",
  async read(session, turns) {
    if (!session.logPath) return null;
    return foldJsonlTurns(session.logPath, turns, classifyCodexLine);
  },
};
