import { hostname } from "node:os";
import { basename } from "node:path";
import { BUILTIN_AGENTS } from "./agents";
import type { SummaryTitleRule } from "./agents";
import { stripTerminalNoise } from "./strip-ansi";

/**
 * Built once. The daemon asks for a session's summary on every enrich and
 * again on every scan tick's `syncPaneSummaries`, so a linear scan of the
 * agent table per call would land in a hot path.
 */
const RULES = new Map<string, SummaryTitleRule>(
  BUILTIN_AGENTS.flatMap((a) =>
    a.summaryTitle ? [[a.name, a.summaryTitle]] : [],
  ),
);

/**
 * This machine's name, read once. tmux seeds a new pane's title with it, so
 * every visible session on a scan tick would otherwise pay a syscall to learn
 * the same string.
 */
const HOSTNAME = hostname();

/**
 * How much of a normalized title any rule sees. A title is free text another
 * process wrote, and a rule that backtracks badly on some shape would turn a
 * long one into a stall on every scan tick. Well above any real summary:
 * Codex caps its own title at 240 characters.
 */
const MAX_TITLE_LENGTH = 512;

/**
 * The summary as it will be stored and rendered: no escape sequences, no
 * runs of whitespace, no surrounding space.
 *
 * A pane title is free text the agent wrote, exactly like the prompt, and it
 * reaches us through the same `#{pane_title}` read that can carry an escape
 * an agent embedded. Deliberately NOT the TUI's `normalizePrompt`: that one
 * also unwraps Claude's `<command-name>` log markup, which is a property of
 * Claude's JSONL transcript and has no business being applied to a title.
 *
 * The reduction itself is `stripTerminalNoise`, shared with the TUI's prompt
 * cell, which faces the same escape-carrying free text; its own comment
 * carries the why. A title's practical residue, once tmux's own validation
 * has had its say, is the lone ESC and C1 end of what that helper sweeps.
 */
function normalizeTitle(text: string): string {
  return stripTerminalNoise(text);
}

const CODEX_TITLE_METRIC = /^(?:Context \d{1,3}% left|weekly \d{1,3}% left|5h \d{1,3}% left|\d+(?:\.\d+)?[KMB]? used)$/;

function normalizeCodexTitle(title: string, paneCwd: string | null | undefined): string {
  const approvalPrefix = /^[\u25CF\u2800-\u28FF\s]*(?:\[ [!.] \] Action Required \| )?/.exec(title)?.[0] ?? "";
  const fields = title.slice(approvalPrefix.length).split(" | ");
  if (fields.length <= 2) return title;

  let metricStart = fields.length;
  while (metricStart > 2 && CODEX_TITLE_METRIC.test(fields[metricStart - 1])) {
    metricStart--;
  }
  if (metricStart === fields.length) {
    if (fields.length !== 3 || !paneCwd || fields[1] !== basename(paneCwd) || !/^[A-Za-z0-9._/-]+$/.test(fields[2])) return title;
  } else if (metricStart > 3) return title;
  if (fields.slice(2, metricStart).some((field) => field === "")) return title;
  return approvalPrefix + fields.slice(0, 2).join(" | ");
}

/**
 * The agent's own summary of what a session is doing, read off its tmux pane
 * title, or null when this agent writes nothing worth showing.
 *
 * Pure, and deliberately in `src/lib` rather than the TUI: the DAEMON runs it,
 * once per enrich, and ships the result as `EnrichedSession.summary`. Clients
 * render the shipped field; nothing in the TUI re-derives it.
 *
 * Built-in rules only. Custom agents get no summary for now (a rule shape on
 * `AgentConfig` can come when someone asks), so the lookup reads
 * `BUILTIN_AGENTS` directly, which also means a user who overrides `claude`
 * to recolor it cannot accidentally drop the rule.
 *
 * `host` is injectable for tests only; production always wants this machine.
 */
export function summaryFromPaneTitle(
  agentType: string | null | undefined,
  paneTitle: string | null | undefined,
  paneCwd: string | null | undefined,
  host: string = HOSTNAME,
): string | null {
  if (!agentType || !paneTitle) return null;
  const rule = RULES.get(agentType);
  if (!rule) return null;

  // Normalize the WHOLE title, not just the capture: every rule anchors on
  // `^`, so an escape sequence ahead of the agent's own marker would defeat
  // the match itself. Idempotent, so the capture comes out clean too.
  const title = normalizeTitle(paneTitle).slice(0, MAX_TITLE_LENGTH);
  if (title === "") return null;
  if (rule.empty?.some((re) => re.test(title))) return null;

  const matchTitle = agentType === "codex" ? normalizeCodexTitle(title, paneCwd) : title;
  const text = rule.match.exec(matchTitle)?.[1]?.trim();
  if (!text) return null;
  if (rule.empty?.some((re) => re.test(text))) return null;
  if (rule.cwdBasenameIsEmpty && paneCwd && text === basename(paneCwd)) {
    return null;
  }
  // A pane whose agent never sets a title keeps tmux's hostname seed forever
  // (`allow-set-title off` is one way to get there), and a permissive rule
  // like cursor's would read that as the session's summary. Both spellings,
  // since tmux may seed the short name while `os.hostname()` answers the FQDN
  // or the reverse; case-insensitive because the two do not always agree
  // there either.
  const lower = text.toLowerCase();
  const lowerHost = host.toLowerCase();
  if (lower === lowerHost || lower === lowerHost.split(".")[0]) return null;
  return lower;
}
