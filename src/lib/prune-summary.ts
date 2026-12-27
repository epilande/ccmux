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
    .replace(/, \w+ '[^']*'(?: -> '[^']*')?/, "");
}

/**
 * The fact a refusal's error leaves out, from the step that recorded it: how
 * many files, which pane, which process. A detail in no known shape adds
 * nothing, and the error still stands on its own.
 */
function refusalFact(steps: PruneStep[]): string | null {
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
    if (fact) return fact;
  }
  return null;
}

function failureText(outcome: PruneOutcome): string {
  const failed = outcome.steps.find((step) => !step.ok);
  const reason = shortError(
    outcome.error ?? failed?.detail ?? "no reason was reported",
  )
    // "not removed" already says it.
    .replace(/(?:; nothing was deleted| \(nothing was deleted\))$/, "");
  const fact = outcome.error ? refusalFact(outcome.steps) : null;
  // The one thing a refusal can still have done.
  const stopped = outcome.steps.some((s) => s.step === "stop agent" && s.ok);
  return (
    `not removed: ${reason}${fact ? ` (${fact})` : ""}` +
    (stopped ? "; its agent was already stopped" : "")
  );
}

/** What a removal left behind, from a step that failed after or around it. */
function leftover(outcome: PruneOutcome, { step, detail }: PruneStep): string {
  switch (step) {
    case "delete branch": {
      const kept = `${outcome.branch} kept: `;
      const why = shortError(
        detail.startsWith(kept) ? detail.slice(kept.length) : detail,
      ).replace(/^the branch '.*' is not fully merged.*$/, "not fully merged");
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
      return "tmux could not be checked for running panes";
    case "close pane":
      return `pane ${detail} could not be closed`;
    case "move aside":
      return "deleted in place";
    default:
      return `${step} failed: ${shortError(detail)}`;
  }
}

/** Names carry their repo only when the run spans several. */
export function summarizePrune(
  outcomes: PruneOutcome[],
  alwaysNameRepo = false,
): PruneLine[] {
  const nameRepo =
    alwaysNameRepo || new Set(outcomes.map((o) => o.repoRoot)).size > 1;
  return outcomes.map((outcome) => {
    const name =
      (nameRepo ? `${basename(outcome.repoRoot)}/` : "") +
      basename(outcome.path);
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
