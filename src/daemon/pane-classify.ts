import type { AttentionType, TmuxPane } from "../types/session";
import { CLAUDE_AGENT_DEF, type AgentDef } from "../lib/agents";
import { paneFooter } from "../lib/interrupt";
import { detectTerminalStatus, matchTerminalRule } from "./terminal-detector";
import { tryCapturePane } from "./pane-io";
import { stripAnsi } from "../lib/strip-ansi";

type PaneState = "plan_approval" | "working" | "waiting" | "idle" | "active";

export interface PaneDetectionResult {
  state: PaneState;
  attentionType: AttentionType;
  pendingTool: string | null;
}

function paneDetectionResult(
  state: PaneState,
  attentionType: AttentionType = null,
  pendingTool: string | null = null,
): PaneDetectionResult {
  return { state, attentionType, pendingTool };
}

/**
 * Classify pane title using universal agent status signals.
 *
 * Title can prove working, never idle. Claude Code ≥2.1.236 writes a static
 * ✳ title under a multiplexer for the whole turn, so a leading ✳ is no
 * information (issue #204). Positive working signals:
 *
 * - Braille spinner (U+2800-U+28FF) as first char → "working"
 * - Half-circle busy glyphs ◐◑◓◒ (U+25D0-U+25D3) as first char → "working"
 * - Otherwise, including ✳ (U+2733) → "unknown"
 */
export function classifyPaneTitle(title: string | null): "working" | "unknown" {
  if (!title || title.length === 0) return "unknown";
  const cp = title.codePointAt(0)!;
  if (cp >= 0x2800 && cp <= 0x28ff) return "working";
  if (cp >= 0x25d0 && cp <= 0x25d3) return "working";
  return "unknown";
}

/**
 * Interactive shells. Split out of {@link NON_AGENT_COMMANDS} because two
 * callers need different questions answered: "is an agent running here"
 * (shells AND editors say no) versus "is anything running here at all" (an
 * editor says YES — someone is editing a file in this directory, which is
 * exactly the live work the prune guard refuses to delete under).
 */
const SHELL_COMMANDS = [
  "zsh",
  "bash",
  "fish",
  "sh",
  "dash",
  "ksh",
  "nu",
  "pwsh",
];

/**
 * Foreground commands meaning no agent runs at the pane: a bare shell (a typed
 * Reply would EXECUTE as a command) or a terminal editor (keystrokes land as
 * normal-mode commands). Single owner for both idle-detection and the
 * notification-action liveness guard, so they can't drift. Bare names only; a
 * login shell's dash ("-zsh") is stripped before lookup.
 */
const NON_AGENT_COMMANDS = new Set([...SHELL_COMMANDS, "nvim", "vim", "vi"]);

/** Bare command name, with a login shell's leading dash ("-zsh") stripped. */
function bareCommand(command: string): string {
  return command.replace(/^-/, "");
}

/** True when the pane's foreground command is a shell or terminal editor, not a
 *  running agent. Strips a leading dash (login-shell "-zsh") before lookup. */
export function isNonAgentCommand(command: string | null): boolean {
  if (!command) return false;
  return NON_AGENT_COMMANDS.has(bareCommand(command));
}

/**
 * True when the pane is sitting at a bare interactive shell — nothing running
 * but the prompt itself. Deliberately NARROWER than
 * {@link isNonAgentCommand}: an editor is not an agent, but it is somebody
 * working.
 */
export function isShellCommand(command: string | null): boolean {
  if (!command) return false;
  return SHELL_COMMANDS.includes(bareCommand(command));
}

/**
 * Lines terminating a Claude prompt's command/option block (the plan picker's
 * "Would you like to proceed?" included). Single owner, shared by the
 * permission-context extractor (`notify-context.ts`) and
 * `classifyClaudePromptPane`, so the two can't drift.
 */
export const PROMPT_TERMINATOR_RE =
  /(requires approval|do you want to proceed|would you like to proceed|do you want to make this edit|do you want to create)/i;

/** A numbered option row ("1.", "2.", ...) after optional box/caret chrome. */
const OPTION_ROW_RE = /(^|\s)\d+\.\s/;

/**
 * The same option row, but ANCHORED at the start of its line. Used where a
 * match must survive being the ONLY evidence a prompt is live
 * ({@link showsIdleClaudeComposer}), which the unanchored form is too loose
 * for: it also matches a number mid-sentence, and the line directly under an
 * idle composer is Claude's echo of the last prompt ("💬 1. fix the parser"),
 * which would then read as a live picker forever.
 *
 * A wrapped option keeps its number on the FIRST line and indents its
 * continuation without one (verified live at 22 columns on Claude Code
 * 2.1.222), so anchoring costs nothing at any pane width.
 */
const OPTION_LINE_RE = /^[\s│┃|>❯▶»]*\d{1,2}\.\s/;

/**
 * True when a captured pane looks like Claude's AskUserQuestion picker: a
 * "Type something." choice plus an "Enter to select" footer. Mirrors the
 * `terminalRules` question anchors in `src/lib/agents.ts`. Used delivery-time to
 * disambiguate the shared `permission_prompt` marker (docs/agent-adapters.md),
 * and by `classifyClaudePromptPane` to fail closed when a picker sits below a
 * lingering terminator.
 */
export function matchesQuestionPickerSignature(paneText: string): boolean {
  const lower = paneText.toLowerCase();
  return lower.includes("type something.") && lower.includes("enter to select");
}

/**
 * Classify the CURRENT Claude prompt at the pane's bottom as a plan-approval
 * picker or a plain permission prompt, or null when no active prompt is present.
 * BOTTOM-ANCHORED on the LAST terminator, so a stale plan footer higher in
 * scrollback can't misclassify a fresh prompt below it (the both-directions
 * failure the stored `pendingTool` suffers). Pure, used by BOTH the press-time
 * handler guard (`handleNotificationAction`) and the notifier offer
 * (`buildNotificationContext`), so the offer and the enforcement can't disagree.
 *
 * A question picker (AskUserQuestion) renders no terminator of its own, so below
 * a lingering terminator its option rows would read as a permission prompt; the
 * below-region is checked against the picker signature first, returning null so
 * approve/deny fail closed.
 */
export function classifyClaudePromptPane(
  paneText: string,
): "plan_approval" | "permission" | null {
  const lines = paneText.split("\n");
  let termIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PROMPT_TERMINATOR_RE.test(lines[i])) {
      termIdx = i;
      break;
    }
  }
  if (termIdx < 0) return null;

  const below = lines.slice(termIdx + 1);
  // Option rows below a lingering terminator belong to the picker (which has no
  // terminator of its own), not this prompt. null fails approve/deny closed; the
  // notifier's `answer` falls back to the stored type. Below-region only:
  // matching the WHOLE capture would regress the inverse layout (a stale picker
  // ABOVE a live permission prompt).
  if (matchesQuestionPickerSignature(below.join("\n"))) return null;
  const belowText = below.join("\n").toLowerCase();
  // The plan picker is the only prompt offering an "auto mode" option and the
  // only one whose footer shows the `/.claude/plans/` path.
  if (
    belowText.includes("use auto mode") ||
    belowText.includes("/.claude/plans/")
  ) {
    return "plan_approval";
  }
  // A permission prompt shows its numbered Yes/No options below the terminator.
  if (below.some((line) => OPTION_ROW_RE.test(line))) return "permission";
  return null;
}

/**
 * True when a captured Claude pane positively shows an EMPTY, LIVE composer:
 * a line that is nothing but the prompt glyph, with no prompt of any kind
 * rendered BELOW it.
 *
 * What that proves is NO PROMPT IS UP, which is not the same as "the agent is
 * idle": Claude keeps the composer on screen while it works (verified live on
 * 2.1.222), so a caller that needs idle-versus-working must get that from the
 * log and use this only to retire a wait.
 *
 * This is the only evidence that can retire a `waiting_permission` marker no
 * hook will ever update (Escape fires none), so it is deliberately POSITIVE.
 * "No permission pattern matched" would not do: Claude's own permission prompt
 * matches none of its `terminalRules`. It renders "Do you want to proceed?"
 * plus numbered options and nothing else (verified live on Claude Code
 * 2.1.222), so a rules-only test reads a live prompt as an idle pane.
 *
 * BELOW the LAST composer line, not over the whole capture, for symmetric
 * reasons. A dismissed prompt is ERASED from the pane while the composer's own
 * earlier frames stay in scrollback, so residual prompt text above the live
 * composer is history (the same lingering-text trap the ambiguous-permission
 * correction documents) and anything prompt-shaped below it outlived the
 * composer and is live.
 *
 * A composer holding typed text does not match the glyph-only pattern, so a
 * half-written reply keeps the session `waiting`. That is the correct failure
 * direction throughout: staying `waiting` too long is a slow row, while
 * clearing a live prompt's attention indicator loses the prompt and leaves a
 * queued handoff to be typed into it, where the default option is usually Yes.
 *
 * `readyPattern` is the caller's, not a default, so an agent config that
 * carries none says so and gets no downgrade rather than being measured
 * against a glyph it never renders.
 */
export function showsIdleClaudeComposer(
  paneText: string,
  readyPattern: RegExp | undefined,
): boolean {
  if (!readyPattern) return false;
  const lines = stripAnsi(paneText).replace(/\n+$/, "").split("\n");
  let promptIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    // Reset for /g-flagged user overrides; `.test()` is stateful.
    readyPattern.lastIndex = 0;
    if (readyPattern.test(lines[i])) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx < 0) return false;

  const belowLines = lines.slice(promptIdx + 1);
  const below = belowLines.join("\n");
  // Three independent readings of "a prompt is live below the composer", none
  // of which covers the others.
  //
  // The terminal rules catch the pickers, whose widget strings no other prompt
  // carries. `active` and `working` both mean "nothing prompt-shaped below":
  // a spinner status line under the composer (a user statusline carrying a
  // duration, or Claude's own line rendered below an empty prompt) is chrome,
  // not a live prompt, and must not hold a stale `waiting_permission` marker.
  // Only `waiting`/`plan_approval` are evidence of a prompt.
  const belowState = classifyPaneContent(below).state;
  if (belowState !== "active" && belowState !== "working") return false;
  // The terminator plus its option block catches the permission and plan
  // prompts, which match no rule at all.
  if (classifyClaudePromptPane(below) !== null) return false;
  // And an option row on its own catches what BOTH of those miss, which is the
  // case that makes this check a safety requirement rather than a belt: the
  // terminator is matched per LINE against a five-phrase whitelist, and
  // `capturePane` deliberately omits `-J`, so a pane narrow enough to wrap "Do
  // you want to proceed?" mid-phrase (verified live at 22 columns) hides a
  // fully live prompt from every check above, as would any future prompt
  // wording Claude adds. Option rows are short, so they survive wrapping at
  // any plausible width, and every interactive Claude prompt has them. A false
  // match here only holds the row at `waiting`, which is where it already was.
  return !belowLines.some((line) => OPTION_LINE_RE.test(line));
}

/**
 * Every frame Claude Code's animated spinner can draw, as the union of its
 * three tables (read from the 2.1.322 to 2.1.328 binaries; each plays forward
 * then reversed):
 *
 * - default, every TERM except xterm-ghostty, so the one under tmux:
 *   `· ✢ * ✶ ✻ ✽`. Its ASCII `*` is a real frame, not a fallback; missing it
 *   read one capture in six as "nothing in flight" and ended live turns.
 * - xterm-ghostty: `· ✢ ✳ ✶ ✻ ✻`
 * - older macOS builds: `· ✢ ✳ ✶ ✻ ✽`
 *
 * A new frame belongs here, not hand-added to a regex below.
 */
const CLAUDE_SPINNER_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "*"] as const;

/**
 * The static glyph Claude draws in place of the cycle under
 * `prefersReducedMotion`. On Linux it is also the assistant-message bullet at
 * column 0, which is why it gets the stricter {@link REDUCED_MOTION_STATUS_RE}
 * instead of joining {@link CLAUDE_SPINNER_FRAMES}.
 */
const CLAUDE_REDUCED_MOTION_FRAME = "●";

function regexCharClass(chars: readonly string[]): string {
  return `[${chars.map((c) => c.replace(/[\\\]^-]/g, "\\$&")).join("")}]`;
}

/**
 * Claude's in-turn status line: a spinner frame plus elapsed time in
 * parentheses, e.g. `· Mustering… (9m 19s · ↓ 23.1k tokens)`. The post-turn
 * `✻ Baked for 28s` has no parenthesized duration and must not match.
 * `[\s\S]{0,80}?` lets a wrap sit between the glyph and the duration.
 *
 * Anchored to the start of a line (`^` under `/m`) with a following space,
 * because that is where Claude renders BOTH the spinner line and the
 * post-turn line (column 0 in the 2.1.274 capture; assistant text and tool
 * output are indented by two). Without the anchor `·` — Claude's universal
 * chrome separator — matches ordinary output such as
 * `⎿  Ran 12 tests · 3 files (4s)` or a user statusline, which would pin a
 * finished session at `working` and swallow its Finished notification. The
 * same anchor keeps an indented markdown `* item (5m)` from reading as the
 * ASCII frame.
 */
const WORKING_STATUS_RE = new RegExp(
  `^${regexCharClass(CLAUDE_SPINNER_FRAMES)} [\\s\\S]{0,80}?\\(\\s*\\d+\\s*[hms]\\b`,
  "m",
);

/**
 * The reduced-motion status line, in the spinner's own full shape: the
 * message ends in `…` (Claude appends it to every verb and task form), then a
 * parenthesized Claude duration (`45s`, `1m 35s`, `2h 3m`) closed by the
 * block's `·` separator or its `)`. A Linux assistant line such as
 * `● Ran the suite · 3 files (4s)` or `● Polling every 30s… (5m max)` fails
 * one of those.
 *
 * The shape alone is not enough, because a reply can have it too
 * (`● Build is running… (45s)`), and a `working` verdict on a finished turn
 * is a pin: the pane-tracked arm writes `working` on it every tick. So it is
 * tested only against {@link lineAboveComposer}, the one place the live
 * spinner sits. Anchored to the start of that candidate, not of a line.
 */
const REDUCED_MOTION_STATUS_RE = new RegExp(
  `^${CLAUDE_REDUCED_MOTION_FRAME} [^\\n]{1,80}?…\\s*\\(\\s*\\d+[hms](?:\\s+\\d+[hms])*\\s*[·)]`,
);

/**
 * The composer's top rule: a rule line with the composer's mode glyph on the
 * line right under it, empty or holding typed text. The glyph is `❯` (`>` on
 * older builds), or `!` while the draft is in shell mode: typing `!` first
 * swaps the glyph, so `! git status` sits where `❯` was (verified live on
 * 2.1.332). Missing a mode here finds no composer, which reads a live
 * reduced-motion turn as finished. The rule under the prompt line is followed
 * by the mode hints instead, and a past prompt in the transcript has no rule
 * above it, so the last match is the live composer.
 */
const COMPOSER_RULE_RE = /^─{3,}\s*$/;
const COMPOSER_PROMPT_RE = /^[>❯!](?:\s|$)/;
const COLUMN_ZERO_RE = /^\S/;

/**
 * The last column-0 line above the live composer's top rule, which is where
 * Claude draws its spinner line while a turn runs and its `✻ Baked for 47s`
 * line once it ends. Indented lines are skipped: the spinner's own tip row
 * (`  ⎿ Tip: …`) and right-aligned notices sit between it and the rule. When
 * that line is the parenthesized half of a spinner line that wrapped, the
 * column-0 line before it is joined on. Null without a composer in view.
 */
function lineAboveComposer(lines: readonly string[]): string | null {
  for (let rule = lines.length - 2; rule >= 0; rule--) {
    if (!COMPOSER_RULE_RE.test(lines[rule])) continue;
    if (!COMPOSER_PROMPT_RE.test(lines[rule + 1])) continue;
    const above: string[] = [];
    for (let i = rule - 1; i >= 0 && above.length < 2; i--) {
      if (COLUMN_ZERO_RE.test(lines[i])) above.unshift(lines[i]);
    }
    const last = above.at(-1);
    if (last === undefined) return null;
    return last.startsWith("(") ? above.join("\n") : last;
  }
  return null;
}

function hasWorkingStatusLine(content: string): boolean {
  const text = stripAnsi(content).replace(/\n+$/, "");
  const lines = text.split("\n").slice(-15);
  if (WORKING_STATUS_RE.test(lines.join("\n"))) return true;
  const candidate = lineAboveComposer(lines);
  return candidate !== null && REDUCED_MOTION_STATUS_RE.test(candidate);
}

/**
 * Classify pane content into a PaneState based on visible patterns.
 */
export function classifyPaneContent(content: string): PaneDetectionResult {
  if (content.includes("/.claude/plans/")) {
    return paneDetectionResult("plan_approval", "plan_approval");
  }

  const detected = detectTerminalStatus(content, CLAUDE_AGENT_DEF);
  if (detected.status === "waiting") {
    return paneDetectionResult(
      "waiting",
      detected.attentionType,
      detected.pendingTool,
    );
  }

  if (hasWorkingStatusLine(content)) {
    return paneDetectionResult("working");
  }

  return paneDetectionResult("active");
}

/**
 * Whether a fresh capture of an agent's visible screen still shows a turn
 * running: the interrupt route's check before each key after the first,
 * since the row it holds can lag the pane by a scan (a turn that ended on
 * its own between two keys would take the next one at its idle composer).
 *
 * Positive evidence only. Claude: `esc to interrupt` in the footer under the
 * composer (what its INSERT-mode prelude Escape leaves there), or its
 * spinner status line. Any other agent: one of its `working` terminal rules,
 * matched in the same footer (OpenCode draws `esc interrupt` under its
 * composer's bottom edge), so an answer quoting the control does not pass.
 * A custom agent whose control is not in its footer reads as not running,
 * which cuts its sequence short rather than sending a key blind. `null`
 * when the agent has no rule that could say so; the caller then has only
 * the row to go on.
 */
export function paneShowsTurnRunning(
  content: string,
  agent: AgentDef,
): boolean | null {
  if (agent.name === "claude") {
    return (
      paneFooter(stripAnsi(content)).includes("esc to interrupt") ||
      classifyPaneContent(content).state === "working"
    );
  }
  if (!agent.terminalRules.some((rule) => rule.status === "working")) {
    return null;
  }
  // The footer only: an answer above the composer can quote the control
  // (`esc interrupt`), and the turn it quotes from has ended.
  return (
    matchTerminalRule(paneFooter(stripAnsi(content)), agent)?.status ===
    "working"
  );
}

/**
 * Detect pane state using tiered signals:
 *
 * 1. Shell/editor foreground command → idle (Claude not running)
 * 2. Braille / ◐◑ title spinner → working
 * 3. Unknown title (including static ✳ under tmux) or no pane data →
 *    content capture: waiting/plan, else a spinner status line → working,
 *    else active.
 *
 * Title never proves idle, so `active` ("Claude is up, nothing in flight") is
 * what both consumers read as the end of a turn: the native stale-pane loop
 * (`resolveNativeClaudeStates`) idles a stale `working` session on it, and
 * `reconcilePaneTrackedClaudeSession` idles a `working` or `waiting`
 * pane-tracked row on it — for that arm this is the ONLY idle source, since
 * the watcher is a deliberate no-op for Claude in `claude-no-hooks` mode.
 *
 * Null means no verdict: tmux could not capture the pane. Because `active` is
 * an end-of-turn signal, reading that failure as an empty screen would end a
 * live turn. That happened at the onset of a socket-deleted outage, when the
 * agent's pid is alive, the pane list is empty, and every capture fails.
 * Both consumers leave the row untouched on null.
 */
export async function detectPaneState(
  paneId: string,
  pane?: TmuxPane,
): Promise<PaneDetectionResult | null> {
  if (pane) {
    if (isNonAgentCommand(pane.currentCommand)) {
      return paneDetectionResult("idle");
    }

    const titleState = classifyPaneTitle(pane.paneTitle);
    if (titleState === "working") {
      return paneDetectionResult("working");
    }
  }

  const content = await tryCapturePane(paneId, 20);
  return content === null ? null : classifyPaneContent(content);
}
