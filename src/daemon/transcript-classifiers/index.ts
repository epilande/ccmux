/**
 * Shared per-agent transcript line classification.
 *
 * The two consumers genuinely differ in what they *do* with a classified
 * line — `foldJsonlTurns` (and the OpenCode/Gemini folds) assemble turns;
 * `transcript-search` emits flat `{role, text}` snippets — but they must
 * agree on what a line *is*. A transcript format shift is therefore one
 * classifier to update, with both folds covered by the same tests.
 *
 * OpenCode 1.x is the odd one: a message is `{data, parts}`, not a single
 * JSON value, so `classifyOpenCode1Message` is not in {@link LINE_CLASSIFIERS}.
 */

import type { LineMeaning } from "../transcript-read";
import { classifyAntigravityLine } from "./antigravity";
import { classifyClaudeLine } from "./claude";
import { classifyCodexLine } from "./codex";
import { classifyCopilotLine } from "./copilot";
import { classifyCursorLine } from "./cursor";
import { classifyGeminiMessage } from "./gemini";
import { classifyPiFamilyLine } from "./pi-family";

export { classifyAntigravityLine } from "./antigravity";
export { classifyClaudeLine } from "./claude";
export { classifyCodexLine } from "./codex";
export { classifyCopilotLine } from "./copilot";
export { classifyCursorLine } from "./cursor";
export { classifyGeminiMessage } from "./gemini";
export { classifyOpenCode1Message, classifyOpenCode2Row } from "./opencode";
export { classifyPiFamilyLine } from "./pi-family";

export type LineClassifier = (entry: unknown) => LineMeaning;

/**
 * Classifiers keyed by `agentType` for every built-in whose transcript
 * unit is a single JSON value (JSONL line, or Gemini `messages[]` entry).
 * pi and omp share a schema, so they share a function.
 */
export const LINE_CLASSIFIERS: ReadonlyMap<string, LineClassifier> = new Map([
  ["claude", classifyClaudeLine],
  ["codex", classifyCodexLine],
  ["copilot", classifyCopilotLine],
  ["cursor", classifyCursorLine],
  ["pi", classifyPiFamilyLine],
  ["omp", classifyPiFamilyLine],
  ["antigravity", classifyAntigravityLine],
  ["gemini", classifyGeminiMessage],
]);

/** Searchable conversational text from one classified line. */
export interface RoleText {
  role: "user" | "assistant";
  text: string;
}

/**
 * Flat search fold over a classified line. `skip` contributes nothing.
 * Codex's `task_complete` is `authoritative` — it repeats `last_agent_message`
 * already present as `agent_message` fragments — so the search fold drops
 * it rather than indexing the same turn twice. The turn fold uses that
 * flag as the whole-turn text instead of the fragments.
 */
export function roleTextsFromMeaning(meaning: LineMeaning): RoleText[] {
  if (meaning.kind === "skip") return [];
  if (meaning.kind === "assistant" && meaning.authoritative) return [];
  return [{ role: meaning.kind, text: meaning.text }];
}
