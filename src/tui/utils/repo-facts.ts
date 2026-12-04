import { createEffect, createSignal, onCleanup } from "solid-js";
import { prColorOf } from "../components/session-columns";
import { theme } from "../theme";
import { getDaemonUrl } from "../../lib/config";
import type {
  RepoFact,
  RepoFactsResponse,
  RepoFacts,
  WireRepoFacts,
} from "../../daemon/repo-facts";
import type { BranchPR, EnrichedSession } from "../../types/session";

function staled<T>(fact: RepoFact<T>): RepoFact<T> {
  return fact.stale ? fact : { ...fact, stale: true };
}

/** `repo` with every fact `prior` had and it lacks, carried over stale, or
 *  `repo` itself when there is nothing to carry. */
function carryFacts(prior: WireRepoFacts, repo: WireRepoFacts): WireRepoFacts {
  const merged: WireRepoFacts = { ...repo };
  let carried = false;
  if (!repo.worktrees && prior.worktrees) {
    merged.worktrees = staled(prior.worktrees);
    carried = true;
  }
  if (!repo.counts && prior.counts) {
    merged.counts = staled(prior.counts);
    carried = true;
  }
  const branches = Object.entries(prior.branchPRs ?? {}).filter(
    ([branch]) => !repo.branchPRs || !Object.hasOwn(repo.branchPRs, branch),
  );
  if (branches.length) {
    merged.branchPRs = {
      ...Object.fromEntries(
        branches.map(([branch, fact]) => [branch, staled(fact)]),
      ),
      ...repo.branchPRs,
    };
    carried = true;
  }
  return carried ? merged : repo;
}

/**
 * Fold a fresh `/repo-facts` answer over the facts already on screen.
 *
 * A running daemon never deletes a fact it once had (a failed refresh only
 * marks it stale), so a fact missing from the fresh answer for a repo it
 * still lists means a NEW daemon whose cache is still cold. Replacing the
 * data wholesale blanked every count, the group label and the PR badges for
 * the seconds the new daemon took to recompute them. Each such fact is kept
 * instead, marked stale (drawn with `~`), until the fresh answer carries it.
 * There is no expiry: a fact the new daemon can never produce again stays
 * stale, as a failed refresh leaves it on the daemon itself.
 *
 * A repo the answer does not list at all is normally gone from scope (its
 * last session exited), and is dropped. Only a root in `hold` is kept, with
 * every fact stale: for a short window after a restarted daemon's first
 * answer, `hold` names the roots on screen before the restart that the new
 * daemon has not listed yet. It lists only the caller's own repo until its
 * first scan has found the sessions, and dropping the rest then shows a
 * smaller count with no `~`, which reads as real.
 */
export function mergeRepoFacts(
  previous: WireRepoFacts[],
  next: WireRepoFacts[],
  hold: ReadonlySet<string> = new Set(),
): WireRepoFacts[] {
  if (!previous.length) return next;
  const before = new Map(previous.map((repo) => [repo.repoRoot, repo]));
  const merged = next.map((repo) => {
    const prior = before.get(repo.repoRoot);
    return prior ? carryFacts(prior, repo) : repo;
  });
  if (!hold.size) return merged;
  const listed = new Set(next.map((repo) => repo.repoRoot));
  for (const prior of previous) {
    if (listed.has(prior.repoRoot) || !hold.has(prior.repoRoot)) continue;
    const bare = { repoRoot: prior.repoRoot, repoName: prior.repoName };
    const held = carryFacts(prior, bare);
    // A repo with no fact to keep adds nothing but a `~` to every count.
    if (held !== bare) merged.push(held);
  }
  return merged;
}

/**
 * How long after a restarted daemon's first answer a repo missing from the
 * answers is held.
 *
 * A restart is told by the answer's `daemonId` changing, not by its content
 * and not by the SSE connection. Content cannot tell: a running daemon's
 * empty board looks like a cold one, and a new daemon can answer with the
 * caller's own repo already warm. The connection cannot either: a restart
 * that takes under the SSE client's grace period never leaves `connected`,
 * and the polls can reach the new daemon before the stream notices.
 */
const RESTART_HOLD_MS = 10_000;

export function createRepoFacts(options: {
  connected: () => boolean;
  sources: () => boolean;
  cwd: () => string;
  /** A hidden sidebar stops polling and catches up when shown again. */
  visible?: () => boolean;
}) {
  const [data, setData] = createSignal<RepoFactsResponse>({
    repos: [],
    headerPR: true,
  });
  let generation = 0;
  let requestId = 0;
  let appliedRequest = 0;
  let appliedBody = "";
  /** Whether an answer has been applied, and which daemon sent the last. */
  let answeredOnce = false;
  let daemonId: string | undefined;
  /** The roots the last applied answer listed. */
  let listed = new Set<string>();
  /**
   * The roots the restart hold may still keep (`mergeRepoFacts`): those on
   * screen before the restart that the new daemon has not listed yet. Each
   * leaves as soon as an answer lists it, so a repo the new daemon has
   * found and then drops (its last session exited) goes at once.
   */
  let held = new Set<string>();
  /**
   * The hold's deadline: a one-shot timer of its own rather than a time
   * checked on each answer, because the hold has to end on time with no
   * successful poll after it, while the daemon is down again, the stream
   * has dropped or a sidebar is hidden.
   */
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  function endHold() {
    clearTimeout(holdTimer);
    holdTimer = undefined;
    held = new Set();
  }
  function openHold() {
    endHold();
    held = new Set(data().repos.map((repo) => repo.repoRoot));
    holdTimer = setTimeout(() => {
      endHold();
      // Whatever the last accepted answer did not list was only held.
      const current = data();
      const repos = current.repos.filter((repo) => listed.has(repo.repoRoot));
      if (repos.length !== current.repos.length) setData({ ...current, repos });
    }, RESTART_HOLD_MS);
  }
  onCleanup(endHold);
  async function refresh(force = false) {
    const current = generation;
    const request = ++requestId;
    const url = new URL(
      `${getDaemonUrl()}/repo-facts${force ? "/refresh" : ""}`,
    );
    url.searchParams.set("cwd", options.cwd());
    if (options.sources()) url.searchParams.set("sources", "1");
    try {
      const response = await fetch(url, {
        method: force ? "POST" : "GET",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return;
      const body = await response.text();
      const next = JSON.parse(body) as RepoFactsResponse;
      if (
        current === generation &&
        request > appliedRequest &&
        Array.isArray(next.repos)
      ) {
        appliedRequest = request;
        if (answeredOnce && next.daemonId !== daemonId) openHold();
        answeredOnce = true;
        daemonId = next.daemonId;
        // Most polls repeat the last answer; an identical one must not hand
        // every row a new object to reconcile.
        if (body === appliedBody) return;
        appliedBody = body;
        listed = new Set(next.repos.map((repo) => repo.repoRoot));
        for (const root of listed) held.delete(root);
        if (holdTimer && !held.size) endHold();
        setData({
          ...next,
          repos: mergeRepoFacts(data().repos, next.repos, held),
        });
      }
    } catch {
      /* An old or unreachable daemon contributes no facts. */
    }
  }
  createEffect(() => {
    const connected = options.connected();
    const visible = options.visible?.() ?? true;
    void options.sources();
    generation++;
    onCleanup(() => {
      generation++;
    });
    if (!connected || !visible) return;
    void refresh();
    const timer = setInterval(() => void refresh(), 2_000);
    onCleanup(() => clearInterval(timer));
  });
  return { data, refresh };
}
/**
 * Branch badges describe association; checkout routing separately requires
 * SHA proof.
 *
 * A cached answer replaces the daemon's per-session one only when it NAMES a
 * PR. An empty one means "unproven", not "none": `associatedBranchPRs` needs
 * the local tip to equal the PR head or a tracking config naming its branch,
 * and a branch pushed without `-u` that then gains a local commit has
 * neither, while `gh pr list --head` still finds its PR by name.
 */
export function branchPRs(
  session: Pick<
    EnrichedSession,
    "mainRepoRoot" | "worktreeRoot" | "gitBranch" | "branchPRs"
  >,
  facts: RepoFacts[],
): BranchPR[] {
  const repo = facts.find(
    (r) => r.repoRoot === (session.mainRepoRoot ?? session.worktreeRoot),
  );
  const cached =
    session.gitBranch &&
    repo?.branchPRs &&
    Object.hasOwn(repo.branchPRs, session.gitBranch)
      ? repo.branchPRs[session.gitBranch]
      : undefined;
  if (cached?.value.length)
    return cached.value.map((pr) => ({ ...pr, stale: cached.stale }));
  return session.branchPRs ?? [];
}
export function branchPR(
  session: EnrichedSession,
  facts: RepoFacts[],
): BranchPR | null {
  return branchPRs(session, facts)[0] ?? null;
}
export function factsText(facts: RepoFacts | undefined): string {
  const count =
    facts?.worktrees?.value.worktrees.filter((w) => !w.isMain).length ?? 0;
  return count
    ? `main + ${count} worktree${count === 1 ? "" : "s"}${facts?.worktrees?.stale ? " ~" : ""}`
    : "";
}
export function badgeText(pr: BranchPR | null, stale = false): string {
  if (!pr) return "";
  const check =
    pr.ciStatus === "passing"
      ? " ✓"
      : pr.ciStatus === "failing"
        ? " ✗"
        : pr.ciStatus === "pending"
          ? " ◐"
          : "";
  const review =
    pr.reviewDecision === "CHANGES_REQUESTED"
      ? " changes"
      : pr.reviewDecision === "APPROVED"
        ? " approved"
        : "";
  return `PR #${pr.id}${check}${review}${stale || pr.stale ? " ~" : ""}`;
}

export function badgeColor(prs: BranchPR[]): string {
  const states = prs.map(prColorOf);
  return states.includes("red")
    ? theme.red
    : states.includes("yellow")
      ? theme.yellow
      : states.includes("green")
        ? theme.green
        : theme.mauve;
}
