/**
 * Notification body enrichment: extract a short plain-text description of WHAT
 * a session is waiting on (the pending command / question) or, for a finished
 * session, its closing words, so the notification body shows real context
 * under the event line the subtitle already carries.
 *
 * Fail-open by contract: any read/parse error, an unsupported agent, or a
 * missing source returns `null`, and the caller keeps the base body. The
 * text is agent-derived and travels through the argv-safe delivery path, so
 * this module normalizes control characters (keeping only `\n`) and caps the
 * length — the notifier renders `\n` verbatim.
 *
 * Both permission and question read the pane first on Claude: it does NOT
 * flush the gated `tool_use` (permission or AskUserQuestion) to its JSONL
 * until AFTER the user responds, so during the wait the transcript knows
 * nothing about the pending tool — for a question its tail still holds the
 * PREVIOUS turn's assistant text, confidently-wrong if trusted. The rendered
 * pane prompt is the only live source (and for permission it also reflects
 * post-hook rewrites of the command, which the transcript would not). The
 * transcript tail is used only for a plain-text question with no picker,
 * whose assistant message IS flushed and current.
 */

import { classifyClaudeUserEntry } from "./adapters/claude/user-entry";
import { parseLogEntries } from "./parser";
import { readTranscriptTail, claudeEntryTexts } from "./transcript-search";
import { stripControlChars } from "./notify-text";
import { capturePane } from "./pane-io";
import { isPlanApprovalWait } from "./notification-action";
import {
  PROMPT_TERMINATOR_RE,
  classifyClaudePromptPane,
  matchesQuestionPickerSignature,
} from "./pane-classify";
import type { LogEntry, ToolUseBlock } from "../types/log";

/** Minimal shape this module reads off a session (keeps it testable without
 *  the full `Session` type). */
export interface NotifyContextSession {
  agentType: string;
  logPath: string | null;
  attentionType: "permission" | "question" | "plan_approval" | null;
  /** Tool the pending permission is for; feeds the caller's base
   *  "Needs permission: <tool>" line (the context body reads the pane). */
  pendingTool: string | null;
  /** tmux pane id (e.g. `%418`) the session runs in. The permission-context
   *  path captures this pane; null means we can't read the prompt. */
  tmuxPane: string | null;
  /** The session's last submitted prompt, the finished-context fallback when
   *  no assistant closing words can be read from the transcript. */
  lastPrompt: string | null;
}

/** Injected so tests can stub the tmux read. */
export interface NotifyContextDeps {
  capturePane?: (paneId: string, lines?: number) => Promise<string>;
}

/**
 * `body` is the enrichment appended to the base line (null keeps the base).
 * `reclassifyAs` corrects a stored `permission` wait to its true type at
 * delivery time, so the notifier renders the right actions before the next
 * scan's reconciler correction lands. Two cases both arrive stored as
 * `permission`: Claude's AskUserQuestion picker (really a `question`) and an
 * ExitPlanMode wait (really `plan_approval`; see `buildNotificationContext`).
 */
export interface NotificationContext {
  body: string | null;
  reclassifyAs?: "question" | "plan_approval";
}

/** Only the last slice of the transcript is scanned — the last assistant
 *  turn is always at the very tail. */
const CONTEXT_TAIL_BYTES = 128 * 1024;
/** Trailing pane lines to capture for the question picker (its choices +
 *  "Enter to select" footer fit comfortably). The permission/plan path uses the
 *  deeper `PLAN_PANE_CAPTURE_LINES` below. */
const PANE_CAPTURE_LINES = 30;
/** Deeper capture for plan waits: the ExitPlanMode plan box top ("Here is
 *  Claude's plan:") sits ~46 lines above the picker, so a 30-line capture
 *  reaches the picker but not the plan body. 60 covers both. */
const PLAN_PANE_CAPTURE_LINES = 60;
/** Waiting-context caps: multi-line is fine (macOS renders `\n`), but keep it
 *  glanceable. The finished context (closing words) clamps tighter, below. */
const MAX_CONTEXT_LINES = 4;
const MAX_CONTEXT_CHARS = 300;
/** Finished-context caps: an assistant turn's closing words can run long, so
 *  clamp it tighter than the waiting command/question block. */
const MAX_FINISHED_LINES = 2;
const MAX_FINISHED_CHARS = 200;
/** Upper bound on lines pulled from the prompt's command block, before the
 *  final clamp — guards against grabbing an unbounded run if the shape is off. */
const MAX_BLOCK_LINES = 8;

/**
 * Strip control characters (keeping `\n`) and clamp to `maxLines` / `maxChars`
 * with an ellipsis. Null when nothing printable survives.
 */
function clampBody(
  raw: string,
  maxLines: number,
  maxChars: number,
): string | null {
  const normalized = stripControlChars(raw.replace(/\r\n?/g, "\n"), {
    keepNewlines: true,
  });
  const lines = normalized.split("\n");
  let clipped = false;

  let kept = lines;
  if (kept.length > maxLines) {
    kept = kept.slice(0, maxLines);
    clipped = true;
  }
  let text = kept.join("\n").trimEnd();
  if (text.length > maxChars) {
    text = text.slice(0, maxChars).trimEnd();
    clipped = true;
  }
  if (text.trim().length === 0) return null;
  return clipped ? `${text}…` : text;
}

/**
 * Strip box-drawing borders and the selection caret from one captured pane
 * line, then trim. Claude renders the permission prompt inside a rounded box,
 * so raw lines look like `│ Bash command        │`; a border-only line
 * collapses to "" and acts as a block boundary in the extractor.
 */
function cleanPromptLine(line: string): string {
  return line
    .replace(/[─-╿❯]/g, " ")
    .replace(/｜/g, " ")
    .trim();
}

/**
 * A full-width separator rule row (the divider Claude renders around an Edit /
 * Write diff, and the rounded-box borders): the RAW line holds a horizontal
 * box-drawing dash and collapses to "" once box chrome is stripped. Dropped
 * entirely before block collection — unlike a real interior blank ("│   │"),
 * a rule must NOT split the command block, so the Edit body keeps
 * "Edit file / <path> / <diff>" across its dividers.
 */
const RULE_CHARS = /[─━┄┅┈┉╌╍═╾╼]/;
function isSeparatorRule(raw: string): boolean {
  return RULE_CHARS.test(raw) && cleanPromptLine(raw) === "";
}

/**
 * Extract the command block from a captured Claude permission prompt. The
 * shape is: a header line (e.g. "Bash command"), the indented command and
 * one-line description, a terminator ("Do you want to proceed?"), then the
 * numbered options. Anchor on the terminator and collect the non-blank lines
 * directly above it — the command block without the redundant options.
 * Returns null on any shape mismatch so the caller keeps the bare
 * "Needs permission: <tool>" line.
 */
export function extractPermissionPrompt(paneText: string): string | null {
  // Drop separator rules first (see RULE_CHARS); real interior blanks
  // survive as "" and still bound the block.
  const lines = paneText
    .split("\n")
    .filter((raw) => !isSeparatorRule(raw))
    .map(cleanPromptLine);

  let termIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PROMPT_TERMINATOR_RE.test(lines[i])) {
      termIdx = i;
      break;
    }
  }
  if (termIdx < 0) return null;

  // Skip blank/stacked-terminator lines directly above the anchor ("This
  // command requires approval" sits right above "Do you want to proceed?"),
  // then collect the contiguous command block. Anchoring on the LAST
  // terminator ignores a stale earlier prompt in scrollback.
  const isBoundary = (line: string): boolean =>
    line === "" || PROMPT_TERMINATOR_RE.test(line);
  let i = termIdx - 1;
  while (i >= 0 && isBoundary(lines[i])) i--;
  const block: string[] = [];
  while (i >= 0 && !isBoundary(lines[i]) && block.length < MAX_BLOCK_LINES) {
    block.unshift(lines[i]);
    i--;
  }
  if (block.length === 0) return null;

  return clampBody(block.join("\n"), MAX_CONTEXT_LINES, MAX_CONTEXT_CHARS);
}

/** Header Claude renders above the ExitPlanMode plan box. */
const PLAN_HEADER_RE = /here is claude.s plan:/i;

/**
 * Extract the plan body from a captured ExitPlanMode pane, the fallback when
 * the transcript's `input.plan` is unavailable (see `buildPlanContext`). The box
 * renders below a "Here is Claude's plan:" header: header, top rule, plan
 * content, bottom rule, ~10 blank padding lines, picker. Anchor on the LAST
 * header (last-wins, like the sibling extractors) so a stale plan box higher in
 * scrollback can't shadow a fresh one below it (two can share one capture in
 * the refine flow); then read DOWN from the top rule to the bottom rule,
 * dropping padding, clamped. Returns null when no header is in the capture (a
 * very long plan scrolled its top off).
 */
export function extractPlanPrompt(paneText: string): string | null {
  const rawLines = paneText.split("\n");
  let headerIdx = -1;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (PLAN_HEADER_RE.test(rawLines[i])) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return null;

  // Skip to the top box rule, then collect content until the bottom rule (or
  // the block cap), dropping blank padding.
  let i = headerIdx + 1;
  while (i < rawLines.length && !isSeparatorRule(rawLines[i])) i++;
  i++; // step over the top rule
  const block: string[] = [];
  for (; i < rawLines.length && block.length < MAX_BLOCK_LINES; i++) {
    if (isSeparatorRule(rawLines[i])) break; // bottom rule closes the box
    const cleaned = cleanPromptLine(rawLines[i]);
    if (cleaned === "") continue;
    block.push(cleaned);
  }
  if (block.length === 0) return null;

  return clampBody(block.join("\n"), MAX_CONTEXT_LINES, MAX_CONTEXT_CHARS);
}

/** A captured Claude AskUserQuestion option-picker line, e.g. "1. Blue" (after
 *  `cleanPromptLine` strips the leading `❯` caret). The captured group is the
 *  option number; the picker always numbers its first real option "1.". */
const OPTION_LINE_RE = /^(\d+)\.\s/;
/** Header chip line the picker renders above the question (e.g. "☐ Fav color");
 *  a checkbox glyph, not the question itself, so it's skipped. */
const CHECKBOX_LINE_RE = /^[☐☑☒]/;

/**
 * Extract the question text from a captured AskUserQuestion picker: a header
 * (an optional "☐ <title>" chip then the question line) above a numbered
 * option list. Anchors on the LAST line rendering as option "1." — the start
 * of the bottom-most option block — which isolates the live picker from a
 * stale scrollback picker AND from a prose numbered list in Claude's own
 * output (the same stale-scrollback reason `extractPermissionPrompt` anchors
 * on the LAST terminator). Collects the non-chip header lines above it,
 * stopping at an option line (a prose list), and prefers the nearest
 * "?"-terminated line, else the nearest header line. Returns null on any
 * shape mismatch so the caller falls back to the base body.
 */
export function extractQuestionPrompt(paneText: string): string | null {
  const lines = paneText.split("\n").map(cleanPromptLine);

  let blockStartIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = OPTION_LINE_RE.exec(lines[i]);
    if (match && match[1] === "1") {
      blockStartIdx = i;
      break;
    }
  }
  if (blockStartIdx <= 0) return null;

  // Walk up from the block, keeping header lines closest-first. Stop at an
  // option line so a prose numbered list above the header is excluded.
  const header: string[] = [];
  for (let i = blockStartIdx - 1; i >= 0; i--) {
    const line = lines[i];
    if (line === "") continue;
    if (CHECKBOX_LINE_RE.test(line)) continue;
    if (OPTION_LINE_RE.test(line)) break;
    header.push(line);
  }
  if (header.length === 0) return null;

  const question = header.find((line) => line.endsWith("?")) ?? header[0];
  return clampBody(question, MAX_CONTEXT_LINES, MAX_CONTEXT_CHARS);
}

/**
 * The newest assistant text in the tail, but ONLY when it is still the last
 * conversational text there. Walking back to the most recent text-bearing entry
 * (each entry's texts are single-role: user string, or assistant text blocks),
 * a user-role newest text means the assistant turn we'd otherwise quote is stale
 * (an interrupted/denied turn's "[Request interrupted by user]" marker, or a
 * fresh prompt), so return null. A slash command or an injected message also
 * starts a turn, but `claudeEntryTexts` reports no text for either, so they are
 * checked by kind. Guards both the finished body and the
 * question-tail fallback against quoting a superseded turn.
 */
function lastAssistantTextIfCurrent(entries: LogEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "user") {
      const kind = classifyClaudeUserEntry(entry);
      if (kind === "command" || kind === "injected") return null;
    }
    const texts = claudeEntryTexts(entry);
    if (texts.length === 0) continue;
    const newest = texts[texts.length - 1];
    return newest.role === "assistant" ? newest.text : null;
  }
  return null;
}

/**
 * Shared transcript-tail pipeline: read the tail, parse it, run `extract` over
 * the entries, and clamp the result to `maxLines` / `maxChars`. `extract`
 * returning null (stale/absent content) yields null. Fail-open: any read/parse
 * error returns null so the caller can fall through.
 */
async function extractFromTranscriptTail(
  logPath: string,
  extract: (entries: LogEntry[]) => string | null,
  maxLines: number,
  maxChars: number,
): Promise<string | null> {
  try {
    const content = await readTranscriptTail(logPath, CONTEXT_TAIL_BYTES);
    const text = extract(parseLogEntries(content));
    if (text === null) return null;
    return clampBody(text, maxLines, maxChars);
  } catch {
    return null;
  }
}

function assistantTextFromTranscript(
  logPath: string,
  maxLines: number,
  maxChars: number,
): Promise<string | null> {
  return extractFromTranscriptTail(
    logPath,
    lastAssistantTextIfCurrent,
    maxLines,
    maxChars,
  );
}

/**
 * Permission context from an already-captured pane (`paneText`; null fails open
 * to a null body). If no terminator is found but the pane shows the
 * AskUserQuestion picker signature, the wait is really a question wearing the
 * shared `permission_prompt` marker — return the question body plus
 * `reclassifyAs: "question"` so the notifier renders Reply. The caller captures
 * once and shares the text, so plan/permission/question decide off ONE capture.
 */
function buildPermissionContext(paneText: string | null): NotificationContext {
  if (paneText === null) return { body: null };
  const permission = extractPermissionPrompt(paneText);
  if (permission !== null) return { body: permission };
  if (matchesQuestionPickerSignature(paneText)) {
    return { body: extractQuestionPrompt(paneText), reclassifyAs: "question" };
  }
  return { body: null };
}

/**
 * Question context: the rendered option picker on the pane, falling back to
 * the transcript tail only when the pane shows no picker (a plain-text
 * question). See the module doc for why the transcript can't be trusted
 * during a picker wait.
 */
async function buildQuestionContext(
  session: NotifyContextSession,
  capture: (paneId: string, lines?: number) => Promise<string>,
): Promise<string | null> {
  if (session.tmuxPane) {
    try {
      const fromPane = extractQuestionPrompt(
        await capture(session.tmuxPane, PANE_CAPTURE_LINES),
      );
      if (fromPane !== null) return fromPane;
    } catch {
      // Pane unreadable — fall through to the transcript tail.
    }
  }
  return questionFromTranscript(session);
}

/** The transcript-tail half of {@link buildQuestionContext}: a plain-text
 *  question IS the tail's last assistant text, so the shared pipeline's
 *  stale-tail guard leaves it intact while rejecting a superseded turn. */
async function questionFromTranscript(
  session: NotifyContextSession,
): Promise<string | null> {
  if (!session.logPath) return null;
  return assistantTextFromTranscript(
    session.logPath,
    MAX_CONTEXT_LINES,
    MAX_CONTEXT_CHARS,
  );
}

/**
 * The `input.plan` markdown of the CURRENT `ExitPlanMode` wait, or null. The
 * tool_use reaches the JSONL only nondeterministically during the wait (see the
 * plan-approval bullet in docs/agent-adapters.md), so this is preferred when
 * present and `extractPlanPrompt` covers the pane when not. Currency guard, mirroring
 * {@link lastAssistantTextIfCurrent}: a newer USER turn than the ExitPlanMode
 * tool_use means the wait was already answered, so return null rather than quote
 * a stale plan — covering both a typed user message (string content) and a plan
 * RESOLUTION (an array-form user turn carrying a `tool_result`, which
 * `claudeEntryTexts` reports as no text). Shape-guarded so a schema-invalid line
 * yields null, not a throw.
 */
function currentExitPlanModePlan(entries: LogEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    // A real typed user message newer than the plan supersedes it.
    const texts = claudeEntryTexts(entry);
    if (texts.length > 0 && texts[texts.length - 1].role === "user") {
      return null;
    }
    // An array-form user turn newer than the plan is its resolution: approving or
    // rejecting-with-feedback writes a `tool_result` reply to the plan's tool_use.
    // A live wait has none newer than its tool_use, so meeting one first proves
    // the newest ExitPlanMode was already resolved — fail closed to the pane.
    if (entry.type === "user") {
      // These start a turn too, though they have no text above. An injected
      // message can land during a live plan wait; the pane covers that case.
      const kind = classifyClaudeUserEntry(entry);
      if (kind === "command" || kind === "injected") return null;
      const content = entry.message?.content;
      if (
        Array.isArray(content) &&
        content.some((item) => item?.type === "tool_result")
      ) {
        return null;
      }
    }
    if (entry.type !== "assistant") continue;
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j];
      if (block && block.type === "tool_use") {
        const toolUse = block as ToolUseBlock;
        if (toolUse.name === "ExitPlanMode") {
          const plan = toolUse.input?.plan;
          return typeof plan === "string" && plan.length > 0 ? plan : null;
        }
      }
    }
  }
  return null;
}

/**
 * Plan-approval context: the transcript `input.plan` FIRST when present, else
 * `extractPlanPrompt` over the pane (see `currentExitPlanModePlan` for why both
 * paths exist). The pane read needs a deeper capture than a permission prompt
 * (plan box top ~46 lines above the picker), supplied by the caller via
 * `PLAN_PANE_CAPTURE_LINES`. Returns `reclassifyAs: "plan_approval"` only when
 * the wait was STORED as a permission, so the subtitle rebuilds from "Needs
 * permission" to "Plan ready for review".
 */
async function buildPlanContext(
  session: NotifyContextSession,
  paneText: string | null,
): Promise<NotificationContext> {
  let body = session.logPath
    ? await extractFromTranscriptTail(
        session.logPath,
        currentExitPlanModePlan,
        MAX_CONTEXT_LINES,
        MAX_CONTEXT_CHARS,
      )
    : null;
  if (body === null && paneText !== null) {
    body = extractPlanPrompt(paneText);
  }
  return session.attentionType === "permission"
    ? { body, reclassifyAs: "plan_approval" }
    : { body };
}

/**
 * Build the context for a waiting `session`: an enrichment `body` plus an
 * optional delivery-time `reclassifyAs`. Claude only; other agents return an
 * empty body. See `buildPlanContext` / `buildPermissionContext` /
 * `buildQuestionContext` for the per-type sourcing.
 */
export async function buildNotificationContext(
  session: NotifyContextSession,
  deps: NotifyContextDeps = {},
): Promise<NotificationContext> {
  if (session.agentType !== "claude") return { body: null };
  const capture = deps.capturePane ?? capturePane;

  // Plan vs permission is decided off the LIVE pane, not the stored
  // attentionType/pendingTool, which is unreliable in BOTH directions: a live
  // plan wait usually arrives with pendingTool null (marker null tool + deferred
  // log tool_use, so isPlanApprovalWait is false), and a permission wait right
  // after a plan wait can carry a stale "ExitPlanMode" pendingTool (the cascade
  // carries the tool name forward). So `classifyClaudePromptPane` is
  // authoritative, and only a failed/absent capture falls back to the predicate
  // (the offer is fail-open; the press-time handler is the real enforcement
  // point). A question picker classifies as null here and falls through to
  // buildPermissionContext, which reclassifies it. The capture is deeper than
  // the plain permission path so `buildPlanContext` can extract the plan box.
  if (isPlanApprovalWait(session) || session.attentionType === "permission") {
    let paneText: string | null = null;
    if (session.tmuxPane) {
      try {
        paneText = await capture(session.tmuxPane, PLAN_PANE_CAPTURE_LINES);
      } catch {
        paneText = null;
      }
    }
    const paneKind =
      paneText === null ? null : classifyClaudePromptPane(paneText);
    const isPlan =
      paneKind === "plan_approval" ||
      (paneKind === null && isPlanApprovalWait(session));
    return isPlan
      ? buildPlanContext(session, paneText)
      : buildPermissionContext(paneText);
  }
  if (session.attentionType === "question") {
    return { body: await buildQuestionContext(session, capture) };
  }
  return { body: null };
}

/**
 * Build the context body for a FINISHED session: what the agent last said, so a
 * "Finished" notification shows the turn's closing words instead of just the
 * bare event line. The ladder:
 *   1. Claude with a `logPath`: the last assistant text off the transcript
 *      tail. Unlike a wait, a finished turn IS flushed to the JSONL, so the
 *      tail is current (see the module doc for why a wait can't trust it).
 *      Skipped when the tail's newest text is a user turn (interrupted/denied,
 *      or a fresh prompt): the shared pipeline returns null and we fall through
 *      rather than quoting the previous turn's answer.
 *   2. Any agent: the session's `lastPrompt` (what the user asked for). The
 *      transcript read is fail-open on its own, so a deleted/unreadable logPath
 *      reaches this step instead of skipping the rest of the ladder.
 *   3. Else null (the caller keeps a bare payload; the subtitle carries the
 *      event).
 * Clamped tighter than the waiting context. Fail-open: any error returns null.
 */
export async function buildFinishedContext(
  session: NotifyContextSession,
): Promise<string | null> {
  try {
    if (session.agentType === "claude" && session.logPath) {
      const fromTranscript = await assistantTextFromTranscript(
        session.logPath,
        MAX_FINISHED_LINES,
        MAX_FINISHED_CHARS,
      );
      if (fromTranscript !== null) return fromTranscript;
    }
    if (session.lastPrompt) {
      return clampBody(
        session.lastPrompt,
        MAX_FINISHED_LINES,
        MAX_FINISHED_CHARS,
      );
    }
    return null;
  } catch {
    return null;
  }
}
