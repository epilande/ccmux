/**
 * Claude Code transcript reader (`~/.claude/projects/<enc>/<sid>.jsonl`).
 * Classification lives in `transcript-classifiers/claude.ts`.
 */

import { classifyClaudeLine } from "../transcript-classifiers/claude";
import type { TranscriptReader } from "../transcript-read";
import { foldJsonlTurns } from "../transcript-read";

export { classifyClaudeLine };

export const claudeTranscriptReader: TranscriptReader = {
  agentType: "claude",
  async read(session, turns) {
    if (!session.logPath) return null;
    return foldJsonlTurns(session.logPath, turns, classifyClaudeLine);
  },
};
