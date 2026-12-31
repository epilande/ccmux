import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { prColorOf } from "../components/session-columns";
import { theme } from "../theme";
import { getDaemonUrl } from "../../lib/config";
import type {
  RepoFact,
  RepoFactsResponse,
  RepoFacts,
  WireRepoFacts,
} from "../../daemon/repo-facts";
import { ISSUE_LIST_LIMIT } from "../../daemon/issue-list";
import { PR_LIST_LIMIT } from "../../daemon/pr-list";
import type { BranchPR, EnrichedSession } from "../../types/session";

/**
 * How many rows `view` has across `facts`, or in `repoRoot` alone. The strip
 * counts with it, and the narrowed group headers take their total from it.
 * A repo that never answered, has no GitHub remote, or is in
 * `github.exclude` adds nothing rather than blanking the total for every
 * other repo; undefined when none did.
 */
export function factsCount(
  facts: RepoFacts[],
  view: "worktrees" | "start",
  repoRoot?: string,
): number | undefined {
  const values = facts.flatMap((r) => {
    if (repoRoot !== undefined && r.repoRoot !== repoRoot) return [];
    if (view === "worktrees")
      return r.worktrees ? [r.worktrees.value.worktrees.length] : [];
    return r.counts ? [r.counts.value.prs + r.counts.value.issues] : [];
  });
  return values.length ? values.reduce((n, v) => n + v, 0) : undefined;
}

/**
 * The `of 18` a group header adds while its view is narrowed to `scope`:
 * undefined with every repo showing, or before any repo has answered. Never
 * below `count`, which is read live where the facts are polled.
 */
export function narrowedTotal(
  facts: RepoFacts[] | undefined,
  view: "worktrees" | "start",
  scope: string | null,
  count: number,
): number | undefined {
  if (scope === null) return undefined;
  const total = factsCount(facts ?? [], view);
  return total === undefined ? undefined : Math.max(total, count);
}

/**
 * How many are open in a repo whose PRs & issues list was cut at its cap, for
 * its header's `(100 of 1193)`: undefined when the whole list is loaded, or
 * no total is known to say otherwise. Only a list AT its cap takes its total
 * from the counts, which are polled apart from the lists and drift by a row.
 */
export function cappedTotal(
  facts: RepoFacts[] | undefined,
  repoRoot: string,
  loaded: { prs: number; issues: number },
): number | undefined {
  const counts = facts?.find((r) => r.repoRoot === repoRoot)?.counts?.value;
  if (!counts) return undefined;
  const open = (count: number, limit: number, total: number) =>
    count >= limit ? Math.max(count, total) : count;
  const total =
    open(loaded.prs, PR_LIST_LIMIT, counts.prs) +
    open(loaded.issues, ISSUE_LIST_LIMIT, counts.issues);
  return total > loaded.prs + loaded.issues ? total : undefined;
}

function staled<T>(fact: RepoFact<T>): RepoFact<T> {
  return fact.stale ? fact : { ...fact, stale: true };
}

/**
 * The key the restart hold tracks a value under: a repo's own entry (`name`
 * omitted), or one of its facts (`worktrees`, `counts`, `noRemote`,
 * `branch:<name>`).
 */
function holdKey(root: string, name?: string): string {
  return name === undefined ? root : `${root}\0${name}`;
}

/** The hold key of every value `repos` supplies: each repo listed, and each
 *  fact it carries. */
export function suppliedKeys(repos: WireRepoFacts[]): string[] {
  return repos.flatMap((repo) => [
    holdKey(repo.repoRoot),
    ...(repo.worktrees ? [holdKey(repo.repoRoot, "worktrees")] : []),
    ...(repo.counts ? [holdKey(repo.repoRoot, "counts")] : []),
    ...(repo.noRemote ? [holdKey(repo.repoRoot, "noRemote")] : []),
    ...(repo.excluded ? [holdKey(repo.repoRoot, "excluded")] : []),
    ...Object.keys(repo.branchPRs ?? {}).map((branch) =>
      holdKey(repo.repoRoot, `branch:${branch}`),
    ),
  ]);
}

/** `repo` with every fact `prior` had and it lacks, carried over (as it was
 *  when `hold` has its key, marked stale otherwise), or `repo` itself when
 *  there is nothing to carry. */
function carryFacts(
  prior: WireRepoFacts,
  repo: WireRepoFacts,
  hold: ReadonlySet<string>,
): WireRepoFacts {
  const carry = <T>(name: string, fact: RepoFact<T>) =>
    hold.has(holdKey(prior.repoRoot, name)) ? fact : staled(fact);
  const merged: WireRepoFacts = { ...repo };
  let carried = false;
  if (!repo.worktrees && prior.worktrees) {
    merged.worktrees = carry("worktrees", prior.worktrees);
    carried = true;
  }
  // One settled answer in three shapes: a fresh one of any kind replaces
  // them all, so counts never outlive the remote they were read from, nor
  // the edit that put the repo in `github.exclude`.
  if (!repo.counts && !repo.noRemote && !repo.excluded) {
    if (prior.counts) {
      merged.counts = carry("counts", prior.counts);
      carried = true;
    }
    if (prior.noRemote) {
      merged.noRemote = carry("noRemote", prior.noRemote);
      carried = true;
    }
    // Read from the config, not from GitHub, so only a restarted daemon can
    // be yet to send it. A running one that stops has let the repo back in.
    if (prior.excluded && hold.has(holdKey(prior.repoRoot, "excluded"))) {
      merged.excluded = prior.excluded;
      carried = true;
    }
  }
  // An excluded repo has no badges to wait for: the daemon dropped them on
  // purpose, and carrying the old ones would keep them on screen for good.
  const branches = repo.excluded
    ? []
    : Object.entries(prior.branchPRs ?? {}).filter(
        ([branch]) => !repo.branchPRs || !Object.hasOwn(repo.branchPRs, branch),
      );
  if (branches.length) {
    merged.branchPRs = {
      ...Object.fromEntries(
        branches.map(([branch, fact]) => [
          branch,
          carry(`branch:${branch}`, fact),
        ]),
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
 * marks it stale), except to swap `counts`, `noRemote` and `excluded` for
 * each other, which `carryFacts` treats as one, and to drop `excluded` once
 * the repo is let back in. So any other fact missing from the fresh answer
 * for a repo it still lists means a NEW daemon whose cache is still cold.
 * Replacing the data wholesale blanked every count, the group label and the
 * PR badges for the seconds the new daemon took to recompute them. Each such
 * fact is kept instead until the fresh answer carries it.
 *
 * `hold` names, by `suppliedKeys`, the values a restart hold still covers:
 * those a previous daemon supplied that the new one has not sent again, for
 * the first few seconds after the restart. A kept fact in it is shown
 * exactly as it was, since the new daemon is expected to send it again any
 * moment and a `~` on every count for a routine restart read as something
 * wrong. (A fact already stale before the restart keeps its `~`.) A kept
 * fact outside it, which is every one once its deadline has passed, is
 * marked stale: drawn with `~`, it says the count could not be confirmed.
 * There is no expiry: a fact the new daemon never produces again stays
 * stale, as a failed refresh leaves it on the daemon itself.
 *
 * A repo the answer does not list at all is normally gone from scope (its
 * last session exited), and is dropped. Only a repo in `hold` is kept, even
 * one with no facts (its absence still makes a total partial, `~`): a new
 * daemon lists only the caller's own repo until its first scan has found
 * the sessions, and dropping the rest then shows a smaller count, or loses
 * the partial marker, which reads as real.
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
    return prior ? carryFacts(prior, repo, hold) : repo;
  });
  if (!hold.size) return merged;
  const listed = new Set(next.map((repo) => repo.repoRoot));
  for (const prior of previous) {
    if (listed.has(prior.repoRoot) || !hold.has(holdKey(prior.repoRoot)))
      continue;
    const bare = { repoRoot: prior.repoRoot, repoName: prior.repoName };
    merged.push(carryFacts(prior, bare, hold));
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

/** Counts have to stay on screen this long to be asked for, so a cursor
 *  passing over a repo header on its way elsewhere costs no `gh` call. */
const COUNTS_SETTLE_MS = 150;
/** A poll returns before the count query it starts, which takes about half a
 *  second, so counts coming on screen are read again this soon. */
const COUNTS_CATCH_UP_MS = 700;

export function createRepoFacts(options: {
  connected: () => boolean;
  /** PRs & issues is open. */
  sources: () => boolean;
  /** Open PR and issue totals are on screen; the daemon counts only then. */
  counts: () => boolean;
  cwd: () => string;
  /** A hidden sidebar or picker stops polling and catches up when shown. */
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
  /** The last applied answer, as the daemon sent it (nothing carried). */
  let answered: WireRepoFacts[] = [];
  /**
   * The restart hold, as a deadline per value (`suppliedKeys`). A daemon id
   * change gives every value the previous daemon supplied a window of
   * RESTART_HOLD_MS, and each leaves as soon as an answer supplies it again:
   * a repo the new daemon has found and then drops (its last session
   * exited) goes at once. A value still pending from an earlier restart
   * keeps its deadline: a second restart inside the window must not buy
   * more time for what no daemon has confirmed since the first.
   */
  const pending = new Map<string, number>();
  /**
   * Fires at the earliest pending deadline: a one-shot timer of its own
   * rather than a time checked on each answer, because the hold has to end
   * on time with no successful poll after it, while the daemon is down
   * again, the stream has dropped or a sidebar is hidden.
   */
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    clearTimeout(holdTimer);
    holdTimer = undefined;
    if (!pending.size) return;
    const deadline = Math.min(...pending.values());
    holdTimer = setTimeout(expire, Math.max(0, deadline - Date.now()));
  }
  function expire() {
    holdTimer = undefined;
    const now = Date.now();
    for (const [key, deadline] of pending)
      if (deadline <= now) pending.delete(key);
    // Fold the last accepted answer over the screen with what is still
    // pending: a repo it did not list whose window passed goes, and a fact
    // it still lacks whose window passed stays, marked stale.
    const current = data();
    const repos = mergeRepoFacts(
      current.repos,
      answered,
      new Set(pending.keys()),
    );
    if (
      repos.length !== current.repos.length ||
      repos.some((repo, i) => repo !== current.repos[i])
    )
      setData({ ...current, repos });
    schedule();
  }
  function restarted() {
    const deadline = Date.now() + RESTART_HOLD_MS;
    for (const key of suppliedKeys(answered))
      if (!pending.has(key)) pending.set(key, deadline);
    schedule();
  }
  onCleanup(() => clearTimeout(holdTimer));
  async function refresh(force = false) {
    const current = generation;
    const request = ++requestId;
    const url = new URL(
      `${getDaemonUrl()}/repo-facts${force ? "/refresh" : ""}`,
    );
    url.searchParams.set("cwd", options.cwd());
    if (options.sources()) url.searchParams.set("sources", "1");
    if (options.counts()) url.searchParams.set("counts", "1");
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
        if (answeredOnce && next.daemonId !== daemonId) restarted();
        answeredOnce = true;
        daemonId = next.daemonId;
        // Most polls repeat the last answer; an identical one must not hand
        // every row a new object to reconcile.
        if (body === appliedBody) return;
        appliedBody = body;
        answered = next.repos;
        const before = pending.size;
        for (const key of suppliedKeys(next.repos)) pending.delete(key);
        if (pending.size !== before) schedule();
        setData({
          ...next,
          repos: mergeRepoFacts(
            data().repos,
            next.repos,
            new Set(pending.keys()),
          ),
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
    // Untracked: counts coming or going must not restart the poll.
    untrack(() => void refresh());
    const timer = setInterval(() => void refresh(), 2_000);
    onCleanup(() => clearInterval(timer));
  });
  // Counts leaving the screen need no poll: the interest just lapses.
  createEffect(() => {
    if (!options.counts() || !options.connected()) return;
    if (!(options.visible?.() ?? true)) return;
    const timers = [
      COUNTS_SETTLE_MS,
      COUNTS_SETTLE_MS + COUNTS_CATCH_UP_MS,
    ].map((ms) => setTimeout(() => void refresh(), ms));
    onCleanup(() => timers.forEach(clearTimeout));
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
