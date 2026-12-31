import type { RepoSourceCounts } from "./repo-source-counts";
import { basename } from "node:path";
import {
  associatedBranchPRs,
  PR_LIST_LIMIT,
  upstreamHeadName,
  type OpenPR,
} from "./pr-list";
import type { BranchPR } from "../types/session";
import type { OpenIssue } from "./issue-list";
import type { SourceResult } from "./gh-spawn-source";
import type { WorktreeInventory } from "./worktree-list";
import { mapWithConcurrency } from "../lib/concurrency";

export interface RepoFact<T> {
  value: T;
  updatedAt: number;
  stale: boolean;
}
export interface RepoFacts {
  repoRoot: string;
  repoName: string;
  worktrees?: RepoFact<WorktreeInventory>;
  prs?: RepoFact<OpenPR[]>;
  issues?: RepoFact<OpenIssue[]>;
  counts?: RepoFact<RepoSourceCounts>;
  /** The repo has no GitHub remote, so there is nothing to count: the settled
   *  alternative to `counts`, never beside it. */
  noRemote?: RepoFact<true>;
  /** The repo is in `github.exclude`, so GitHub is never asked about it:
   *  settled like `noRemote`, and beside neither it nor `counts`. */
  excluded?: RepoFact<true>;
  branchPRs?: Record<string, RepoFact<BranchPR[]>>;
}
/** What `/repo-facts` sends. The source lists stay daemon-side for branch
 *  association; PRs & issues reads its own through `/prs` and `/issues`. */
export type WireRepoFacts = Omit<RepoFacts, "prs" | "issues">;
export interface RepoFactsResponse {
  repos: WireRepoFacts[];
  headerPR: boolean;
  /** This daemon instance, fixed for its lifetime. A TUI compares it across
   *  answers: a change means a restarted daemon, whose cache starts cold.
   *  Absent from a daemon older than the field. */
  daemonId?: string;
}
export function wireRepoFacts(repos: RepoFacts[]): WireRepoFacts[] {
  return repos.map(({ prs: _prs, issues: _issues, ...rest }) => rest);
}
/** What the client reading a snapshot is drawing beyond PR badges. Each costs
 *  `gh` calls of its own, so it is refreshed only while some client asks. */
export interface FactsInterest {
  /** PRs & issues is open: the source lists, even with `headerFacts.pr` off. */
  sources?: boolean;
  /** Open PR and issue totals are on screen. */
  counts?: boolean;
}
/** How long one read keeps its interest alive. Clients poll every 2 seconds. */
const INTEREST_MS = 10_000;

interface Dependencies {
  roots: () => Promise<string[]>;
  local: (root: string) => Promise<WorktreeInventory | null>;
  /** Whether `github.exclude` covers this repo. Read on every refresh and
   *  again as each answer lands, so an edit applies without a restart. */
  excluded?: (root: string) => boolean;
  prs: (root: string, refresh: boolean) => Promise<SourceResult<OpenPR[]>>;
  issues: (
    root: string,
    refresh: boolean,
  ) => Promise<SourceResult<OpenIssue[]>>;
  counts?: (root: string) => Promise<SourceResult<RepoSourceCounts>>;
  branchPRs?: (
    root: string,
    branch: string,
    refresh?: boolean,
  ) => Promise<SourceResult<OpenPR[]>>;
  associate?: typeof associatedBranchPRs;
  upstream?: (root: string, branch: string) => Promise<string>;
  /** The repo's default branch, which never carries a badge. */
  defaultBranch?: (root: string) => Promise<SourceResult<string>>;
  headerPR: () => Promise<boolean>;
  now?: () => number;
}

/** Read-through snapshots never await GitHub. Each source publishes independently;
 * a failure preserves only an answer that really succeeded, marked stale.
 * The timer runs only while snapshots are being read: with no client
 * watching, it would spend the user's GitHub quota for nobody. The issue
 * list and the totals are narrower still, see {@link FactsInterest}. */
export class RepoFactsCache {
  private facts = new Map<string, RepoFacts>();
  private inFlight = new Map<
    string,
    { promise: Promise<void>; force: boolean }
  >();
  private attempted = new Map<string, number>();
  /** Per repo, when each interest lapses. A read only ever extends these, so
   *  a client that wants less never cancels what another one is drawing. */
  private interest = {
    sources: new Map<string, number>(),
    counts: new Map<string, number>(),
  };
  private timer: ReturnType<typeof setInterval> | undefined;
  private readAt: number | undefined;
  private now: () => number;
  constructor(
    private deps: Dependencies,
    private intervalMs = 60_000,
  ) {
    this.now = deps.now ?? Date.now;
  }
  snapshot(roots: string[]): RepoFacts[] {
    this.readAt = this.now();
    return roots.map(
      (root) =>
        this.facts.get(root) ?? {
          repoRoot: root,
          repoName: basename(root),
        },
    );
  }
  start(): void {
    if (this.timer) return;
    const tick = async () => {
      if (
        this.readAt === undefined ||
        this.now() - this.readAt > 2 * this.intervalMs
      )
        return;
      const roots = await this.deps.roots();
      await this.refresh(roots);
    };
    void tick().catch(() => {});
    this.timer = setInterval(
      () => void tick().catch(() => {}),
      this.intervalMs,
    );
    this.timer.unref();
  }
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
  async refresh(
    roots: string[],
    force = false,
    want: FactsInterest = {},
  ): Promise<void> {
    // From when the client asked, not when a busy worker reaches the repo.
    const until = this.now() + INTEREST_MS;
    for (const root of roots) {
      if (want.sources) this.interest.sources.set(root, until);
      if (want.counts) this.interest.counts.set(root, until);
    }
    const headerPR = await this.deps.headerPR();
    // Every repo before any lookup: one queued behind slow reads would keep
    // showing what it was before the edit.
    for (const root of roots) this.settleExcluded(root);
    await mapWithConcurrency([...new Set(roots)], 3, async (root) => {
      const wanted = (kind: keyof FactsInterest) =>
        (this.interest[kind].get(root) ?? 0) > this.now();
      const excluded = () => this.deps.excluded?.(root) === true;
      const sources = !excluded() && wanted("sources");
      const github = !excluded() && (headerPR || sources);
      const facts = this.settleExcluded(root);
      const update = <K extends "worktrees" | "prs" | "issues">(
        key: K,
        read: () => Promise<
          RepoFacts[K] extends RepoFact<infer T> | undefined ? T | null : never
        >,
      ) =>
        this.run(`${root}\n${key}`, force, async () => {
          // Excluded while this was queued: nothing is asked.
          if (key !== "worktrees" && excluded()) return;
          try {
            const value = await read();
            // Excluded while this was in flight: the answer is dropped.
            if (key !== "worktrees" && excluded()) return;
            if (value === null) throw new Error("unavailable");
            // The generic key and value are correlated by the read signature.
            Object.assign(facts, {
              [key]: { value, updatedAt: this.now(), stale: false },
            });
          } catch {
            const previous = facts[key];
            if (previous)
              Object.assign(facts, { [key]: { ...previous, stale: true } });
          }
        });
      /** The totals, or that the repo has no remote to count on. The two
       *  replace each other, and any other failure leaves whichever is there
       *  marked stale. */
      const updateCounts = (
        read: () => Promise<SourceResult<RepoSourceCounts>>,
      ) =>
        this.run(`${root}\ncounts`, force, async () => {
          if (excluded()) return;
          const result = await read().catch(() => null);
          if (excluded()) return;
          const fresh = { updatedAt: this.now(), stale: false };
          if (result?.ok) {
            facts.counts = { value: result.value, ...fresh };
            delete facts.noRemote;
          } else if (result?.noRemote) {
            facts.noRemote = { value: true, ...fresh };
            delete facts.counts;
          } else {
            if (facts.counts) facts.counts = { ...facts.counts, stale: true };
            if (facts.noRemote)
              facts.noRemote = { ...facts.noRemote, stale: true };
          }
        });
      /** A source list, empty for a repo with no remote. */
      const listed = <T>(result: SourceResult<T[]>): T[] | null =>
        result.ok ? result.value : result.noRemote ? [] : null;
      await Promise.all([
        update("worktrees", () => this.deps.local(root)),
        ...(github && this.deps.counts && wanted("counts")
          ? [updateCounts(() => this.deps.counts!(root))]
          : []),
        ...(github
          ? [
              update("prs", async () =>
                listed(await this.deps.prs(root, force)),
              ),
            ]
          : []),
        ...(sources
          ? [
              update("issues", async () =>
                listed(await this.deps.issues(root, force)),
              ),
            ]
          : []),
      ]);
      if (github && !excluded()) {
        const branches = [
          ...new Set(
            facts.worktrees?.value.worktrees
              .map((tree) => tree.branch)
              .filter(
                (branch): branch is string => !!branch && branch !== "HEAD",
              ) ?? [],
          ),
        ];
        let asked: Promise<SourceResult<string>> | undefined;
        const defaultBranch = async (): Promise<string | null> => {
          if (!this.deps.defaultBranch) return null;
          const answer = await (asked ??= this.deps.defaultBranch(root));
          if (!answer.ok) throw new Error(answer.error);
          return answer.value;
        };
        await mapWithConcurrency(branches, 3, (branch) =>
          this.run(`${root}\nbranch:${branch}`, force, async () => {
            if (excluded()) return;
            const previous =
              facts.branchPRs && Object.hasOwn(facts.branchPRs, branch)
                ? facts.branchPRs[branch]
                : undefined;
            try {
              const all = facts.prs;
              if (!all || all.stale) throw new Error("unavailable");
              // Nothing to match means nothing to rule out, so a repo with no
              // PRs (or no remote) never asks.
              const trunk = all.value.length ? await defaultBranch() : null;
              if (excluded()) return;
              if (trunk === branch) {
                // An empty answer rather than none: the TUI carries a missing
                // one over from the daemon before a restart.
                facts.branchPRs = {
                  ...facts.branchPRs,
                  [branch]: { value: [], updatedAt: this.now(), stale: false },
                };
                return;
              }
              // A full repo snapshot can answer every branch without another
              // request. At the display cap, query the branch independently so
              // older PRs on an active checkout cannot disappear from badges.
              // Totals nobody is drawing stop refreshing without going stale,
              // so an old one cannot vouch for the list.
              const complete =
                all.value.length < PR_LIST_LIMIT ||
                (facts.counts &&
                  !facts.counts.stale &&
                  this.now() - facts.counts.updatedAt <= 2 * this.intervalMs &&
                  facts.counts.value.prs <= all.value.length);
              const result = complete
                ? { ok: true as const, value: all.value }
                : await this.branchQuery(root, branch, trunk, force);
              if (!result?.ok) throw new Error("unavailable");
              const associated = await (
                this.deps.associate ?? associatedBranchPRs
              )(root, branch, result.value);
              if (!associated.ok) throw new Error("unavailable");
              if (excluded()) return;
              const value = associated.value.map((pr) => ({
                id: String(pr.number),
                href: pr.url,
                title: pr.title,
                ciStatus: pr.ciStatus,
                reviewDecision: pr.reviewDecision,
              }));
              facts.branchPRs = {
                ...facts.branchPRs,
                [branch]: { value, updatedAt: this.now(), stale: false },
              };
            } catch {
              if (previous && !excluded())
                facts.branchPRs = {
                  ...facts.branchPRs,
                  [branch]: { ...previous, stale: true },
                };
            }
          }),
        );
      }
      // Again, for a repo excluded while its lookups were running: the ones
      // that had already landed are dropped with the ones still to land.
      this.settleExcluded(root);
    });
  }
  /** A repo's facts, with `github.exclude` applied. Decided here rather than
   *  by a lookup, so it is settled on the first read and whoever is or is not
   *  drawing totals. Everything GitHub said before the repo was excluded goes
   *  with it: a count or a badge left behind would be drawn as current. */
  private settleExcluded(root: string): RepoFacts {
    const facts: RepoFacts = this.facts.get(root) ?? {
      repoRoot: root,
      repoName: basename(root),
    };
    this.facts.set(root, facts);
    if (this.deps.excluded?.(root) !== true) {
      if (!facts.excluded) return facts;
      delete facts.excluded;
      // Allowed again: ask now, not once the timer comes round to a repo it
      // last asked about before the exclusion.
      for (const key of this.attempted.keys())
        if (key.startsWith(`${root}\n`)) this.attempted.delete(key);
      return facts;
    }
    facts.excluded ??= { value: true, updatedAt: this.now(), stale: false };
    delete facts.counts;
    delete facts.noRemote;
    delete facts.prs;
    delete facts.issues;
    delete facts.branchPRs;
    return facts;
  }
  /** A branch cut from origin/main tracks `main`, so its PR is only found under
   *  its own name; query both when the upstream head differs. Never the
   *  default branch: forks open PRs from theirs, and none are this branch's. */
  private async branchQuery(
    root: string,
    branch: string,
    trunk: string | null,
    force: boolean,
  ): Promise<SourceResult<OpenPR[]> | undefined> {
    const lookup = this.deps.branchPRs;
    if (!lookup) return undefined;
    const upstream = await (this.deps.upstream ?? upstreamHeadName)(
      root,
      branch,
    );
    // Excluded while git was answering.
    if (this.deps.excluded?.(root)) return undefined;
    const names =
      upstream === branch || upstream === trunk ? [branch] : [upstream, branch];
    const results = await Promise.all(
      names.map((name) => lookup(root, name, force)),
    );
    const byNumber = new Map<number, OpenPR>();
    for (const result of results) {
      if (!result.ok) return result;
      for (const pr of result.value) byNumber.set(pr.number, pr);
    }
    return { ok: true, value: [...byNumber.values()] };
  }
  private run(
    key: string,
    force: boolean,
    read: () => Promise<void>,
  ): Promise<void> {
    const pending = this.inFlight.get(key);
    if (pending && (pending.force || !force)) return pending.promise;
    const last = this.attempted.get(key);
    if (
      !pending &&
      last !== undefined &&
      this.now() - last < (force ? 2_000 : this.intervalMs)
    )
      return Promise.resolve();
    this.attempted.set(key, this.now());
    // A forced read queues behind a timer read rather than racing it, so the
    // older answer can never land last.
    const promise: Promise<void> = (pending?.promise ?? Promise.resolve())
      .catch(() => {})
      .then(read)
      .finally(() => {
        if (this.inFlight.get(key)?.promise === promise)
          this.inFlight.delete(key);
      });
    this.inFlight.set(key, { promise, force });
    return promise;
  }
}
