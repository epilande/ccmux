import { basename } from "node:path";
import type {
  PruneOutcome,
  PruneRunResult,
  PruneStep,
} from "../daemon/worktree-prune";

/**
 * One worktree's removal result, in a line. `removed` went cleanly, `partial`
 * went but left something behind, `failed` is still there.
 */
export interface PruneLine {
  state: "removed" | "partial" | "failed";
  name: string;
  text: string;
}

/**
 * The first line of a git, tmux or filesystem error, without the parts that
 * say nothing here: git's `error:` label, and the errno's syscall and path
 * (`EACCES: permission denied, unlink '/a/b'`).
 */
function shortError(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line
    .replace(/^(?:fatal|error): /, "")
    .replace(/^(E[A-Z]+: .*?), \w+ '.*'/, "$1");
}

/**
 * The facts a refusal's error leaves out, from the steps that recorded them:
 * how many files, which pane, which processes. A detail in no known shape adds
 * nothing, and the error still stands on its own.
 */
function refusalFacts(steps: PruneStep[]): string {
  const facts: string[] = [];
  for (const { ok, step, detail } of steps) {
    if (ok) continue;
    const fact =
      step === "refused"
        ? (/^\d+ modified, \d+ untracked/.exec(detail)?.[0] ??
          /^(.+?) (?:is|are) live in this directory/
            .exec(detail)?.[1]
            ?.replace(/ \(([^()]*)\)/g, " $1"))
        : step === "stop agent"
          ? /^\S+ pid \d+/.exec(detail)?.[0]
          : null;
    // Dirty with nothing counted is a `git status` that failed.
    if (fact === "0 modified, 0 untracked")
      facts.push("git status could not be read");
    else if (fact) facts.push(fact);
  }
  return facts.join(", ");
}

function failureText(outcome: PruneOutcome): string {
  const failed = outcome.steps.find((step) => !step.ok);
  const reason = shortError(
    outcome.error ?? failed?.detail ?? "no reason was reported",
  )
    // "not removed" already says it.
    .replace(/(?:; nothing was deleted| \(nothing was deleted\))$/, "");
  const facts = outcome.error ? refusalFacts(outcome.steps) : "";
  // The one thing a refusal can still have done.
  const stopped = outcome.steps.some((s) => s.step === "stop agent" && s.ok);
  return (
    `not removed: ${reason}${facts ? ` (${facts})` : ""}` +
    (stopped ? "; an agent was already stopped" : "")
  );
}

/**
 * What happened to the ignored files a `deleting ignored` step names. The
 * daemon records that step before its last checks, so a refusal after it kept
 * them all, and a delete that failed partway may or may not have taken them.
 */
export function ignoredFate({
  removed,
  steps,
}: PruneOutcome): "deleted" | "may have deleted" | "kept" {
  const partway = steps.some(
    (s) => !s.ok && ["remove in place", "delete trash"].includes(s.step),
  );
  if (partway) return "may have deleted";
  return removed ? "deleted" : "kept";
}

/** What a removal left behind, from a step that failed after or around it. */
function leftover(outcome: PruneOutcome, { step, detail }: PruneStep): string {
  switch (step) {
    case "delete branch": {
      const kept = `${outcome.branch} kept: `;
      const why = shortError(
        detail.startsWith(kept) ? detail.slice(kept.length) : detail,
      )
        .replace(/^the branch '.*' is not fully merged.*$/i, "not fully merged")
        // git wraps this one, and the daemon keeps its first line only.
        .replace(
          /^warning: not deleting branch '.*' that is not yet merged to$/,
          "not merged into its upstream",
        );
      return `branch ${outcome.branch} kept: ${why}`;
    }
    case "delete trash": {
      const at = `${outcome.trashPath} still exists: `;
      const why = detail.startsWith(at)
        ? ` (${shortError(detail.slice(at.length))})`
        : "";
      return `files left in ${outcome.trashPath}${why}`;
    }
    case "live-pane check skipped":
      return `running panes were not checked: ${shortError(detail).replace("; removal proceeded unchecked", "")}`;
    case "close pane":
      return `pane ${detail} could not be closed`;
    case "move aside":
      return `deleted in place, could not be moved aside (${shortError(detail)})`;
    default:
      return `${step} failed: ${shortError(detail)}`;
  }
}

/**
 * Names carry their repo only when the run spans several, and are the whole
 * path when two worktrees would still read the same.
 */
export function summarizePrune(
  outcomes: PruneOutcome[],
  alwaysNameRepo = false,
): PruneLine[] {
  const nameRepo =
    alwaysNameRepo || new Set(outcomes.map((o) => o.repoRoot)).size > 1;
  const names = outcomes.map(
    (o) => (nameRepo ? `${basename(o.repoRoot)}/` : "") + basename(o.path),
  );
  return outcomes.map((outcome, i) => {
    const short = names[i]!;
    const shared = names.filter((n) => n === short).length > 1;
    const name = shared ? outcome.path : short;
    if (!outcome.removed)
      return { state: "failed", name, text: failureText(outcome) };
    const left = outcome.steps
      .filter((step) => !step.ok)
      .map((step) => leftover(outcome, step));
    if (outcome.error) left.unshift(shortError(outcome.error));
    const text =
      outcome.branchDeleted && outcome.branch
        ? `removed with branch ${outcome.branch}`
        : "removed";
    return left.length > 0
      ? { state: "partial", name, text: `${text}; ${left.join("; ")}` }
      : { state: "removed", name, text };
  });
}

/** `Removed 2 of 3 worktrees`, or without the total when they all went. */
export function pruneHeadline(result: PruneRunResult): string {
  const total = result.outcomes.length;
  const removed = result.outcomes.filter((o) => o.removed).length;
  if (total === 0) return "No worktrees were removed";
  const of = removed === total ? "" : ` of ${total}`;
  return `Removed ${removed}${of} worktree${total === 1 ? "" : "s"}`;
}

export const PRUNE_MARKS: Record<PruneLine["state"], string> = {
  removed: "✓",
  partial: "!",
  failed: "✗",
};
