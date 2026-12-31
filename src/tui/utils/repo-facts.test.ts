import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoot, createSignal } from "solid-js";
import { describe, expect, it, jest, spyOn } from "bun:test";
import { associatedBranchPRs, type OpenPR } from "../../daemon/pr-list";
import { runGit } from "../../daemon/worktree-git";
import {
  badgeColor,
  badgeText,
  branchPRs,
  createRepoFacts,
  factsCount,
  mergeRepoFacts,
  suppliedKeys,
} from "./repo-facts";
import type { WireRepoFacts } from "../../daemon/repo-facts";
import { theme } from "../theme";
import type { BranchPR } from "../../types/session";

const pr: BranchPR = {
  id: "1",
  href: "https://github.com/o/r/pull/1",
  ciStatus: "passing",
};
describe("repo fact presentation", () => {
  it("keeps the daemon's association when branch facts are missing or empty", () => {
    const session = {
      mainRepoRoot: "/repo",
      worktreeRoot: "/repo/wt",
      gitBranch: "feature",
      branchPRs: [pr],
    };
    const facts = (value: BranchPR[], stale = false) => [
      {
        repoRoot: "/repo",
        repoName: "repo",
        branchPRs: { feature: { value, updatedAt: 1, stale } },
      },
    ];
    expect(branchPRs(session, [])).toEqual([pr]);
    expect(branchPRs(session, facts([]))).toEqual([pr]);
    expect(branchPRs(session, facts([], true))).toEqual([pr]);
    // A cached answer that names a PR is proven, so it wins.
    const proven = { ...pr, id: "9" };
    expect(branchPRs(session, facts([proven]))).toEqual([
      { ...proven, stale: false },
    ]);
    // With no daemon answer, an empty entry is still no badge.
    expect(branchPRs({ ...session, branchPRs: undefined }, facts([]))).toEqual(
      [],
    );
  });
  it("retains multiple PRs and marks only previously successful facts stale", () => {
    const session = {
      mainRepoRoot: "/repo",
      worktreeRoot: "/repo/wt",
      gitBranch: "feature",
    };
    const prs = branchPRs(session, [
      {
        repoRoot: "/repo",
        repoName: "repo",
        branchPRs: {
          feature: {
            value: [pr, { ...pr, id: "2" }],
            updatedAt: 1,
            stale: true,
          },
        },
      },
    ]);
    expect(prs.map((p) => p.id)).toEqual(["1", "2"]);
    expect(prs.every((p) => p.stale)).toBe(true);
    expect(badgeText(prs[0]!)).toBe("PR #1 ✓ ~");
    expect(badgeText(null, true)).toBe("");
  });
  it("lets failing checks and requested changes dominate passing checks", () => {
    expect(badgeColor([pr, { ...pr, ciStatus: "failing" }])).toBe(theme.red);
    expect(badgeColor([{ ...pr, reviewDecision: "CHANGES_REQUESTED" }])).toBe(
      theme.red,
    );
    expect(badgeText({ ...pr, reviewDecision: "CHANGES_REQUESTED" })).toContain(
      "changes",
    );
  });
});

for (const name of ["constructor", "toString", "__proto__"]) {
  it(`ignores inherited branch properties for ${name}, but accepts a real cached answer`, () => {
    const session = {
      mainRepoRoot: "/repo",
      worktreeRoot: "/repo",
      gitBranch: name,
    };
    const repo = { repoRoot: "/repo", repoName: "repo", branchPRs: {} };
    expect(branchPRs(session, [repo])).toEqual([]);
    repo.branchPRs = JSON.parse(
      JSON.stringify({
        [name]: {
          value: [{ id: "7", href: "https://github.com/o/r/pull/7" }],
          stale: false,
          updatedAt: 1,
        },
      }),
    );
    expect(branchPRs(session, [repo]).map((pr) => pr.id)).toEqual(["7"]);
  });
}

it("does not manufacture associations from a namesake PR in the repository list", () => {
  const source = {
    number: 2,
    title: "namesake",
    url: "https://github.com/o/r/pull/2",
    author: null,
    isDraft: false,
    reviewDecision: null,
    ciStatus: "none" as const,
    headRefName: "feature",
    headRefOid: "different",
  };
  expect(
    branchPRs(
      {
        mainRepoRoot: "/repo",
        worktreeRoot: "/repo",
        gitBranch: "feature",
        branchPRs: [pr],
      },
      [
        {
          repoRoot: "/repo",
          repoName: "repo",
          prs: { value: [source], updatedAt: 1, stale: false },
        },
      ],
    ),
  ).toEqual([pr]);
});

/** A repo as a warm daemon answers it: worktrees, counts and one branch. */
function warm(root: string, worktrees = 3, updatedAt = 1): WireRepoFacts {
  return {
    repoRoot: root,
    repoName: root.slice(1),
    worktrees: {
      value: {
        repoRoot: root,
        repoName: root.slice(1),
        worktrees: Array.from({ length: worktrees }, (_, n) => ({
          path: `${root}/${n}`,
          branch: `b${n}`,
          isMain: n === 0,
        })),
      },
      updatedAt,
      stale: false,
    },
    counts: { value: { prs: 4, issues: 5 }, updatedAt, stale: false },
    branchPRs: { b1: { value: [pr], updatedAt, stale: false } },
  };
}
/** A repo as a restarted daemon first answers it: its cache is cold. */
function bare(root: string): WireRepoFacts {
  return { repoRoot: root, repoName: root.slice(1) };
}

describe("mergeRepoFacts", () => {
  it("passes the first answer through untouched", () => {
    const next = [warm("/repo")];
    expect(mergeRepoFacts([], next)).toBe(next);
  });
  it("keeps each fact a cold daemon has not recomputed yet, marked stale", () => {
    const previous = [warm("/repo")];
    const [merged] = mergeRepoFacts(previous, [bare("/repo")]);
    expect(merged?.worktrees).toEqual({
      ...previous[0]!.worktrees!,
      stale: true,
    });
    expect(merged?.counts).toEqual({ ...previous[0]!.counts!, stale: true });
    expect(merged?.branchPRs?.b1).toEqual({
      ...previous[0]!.branchPRs!.b1!,
      stale: true,
    });
    // The fact on screen is not mutated in place.
    expect(previous[0]!.worktrees!.stale).toBe(false);
  });
  it("takes each fresh fact as soon as it arrives, one key at a time", () => {
    const previous = mergeRepoFacts([warm("/repo")], [bare("/repo")]);
    const fresh = warm("/repo", 5, 2);
    const partial: WireRepoFacts = {
      ...bare("/repo"),
      worktrees: fresh.worktrees,
      branchPRs: { b2: { value: [], updatedAt: 2, stale: false } },
    };
    const [merged] = mergeRepoFacts(previous, [partial]);
    expect(merged?.worktrees).toBe(fresh.worktrees!);
    expect(merged?.counts?.stale).toBe(true);
    expect(merged?.branchPRs?.b1?.stale).toBe(true);
    expect(merged?.branchPRs?.b2).toBe(partial.branchPRs!.b2!);
    const complete: WireRepoFacts = {
      ...fresh,
      branchPRs: { ...fresh.branchPRs, b2: partial.branchPRs!.b2! },
    };
    const [settled] = mergeRepoFacts([merged!], [complete]);
    expect(settled).toBe(complete);
  });
  it("keeps a fresh answer's own stale fact as the daemon sent it", () => {
    const next = warm("/repo", 3, 2);
    next.counts = { ...next.counts!, stale: true };
    expect(mergeRepoFacts([warm("/repo")], [next])[0]).toBe(next);
  });
  it("holds a repo the answer does not list only when named, carrying its facts as they were", () => {
    const previous = [warm("/repo"), warm("/other", 6), warm("/third")];
    const merged = mergeRepoFacts(
      previous,
      [bare("/repo")],
      new Set(suppliedKeys(previous.slice(0, 2))),
    );
    expect(merged.map((r) => r.repoRoot)).toEqual(["/repo", "/other"]);
    // Inside the hold nothing is marked yet: not the held repo, and not the
    // listed one's missing facts either.
    expect(merged[0]!.worktrees).toBe(previous[0]!.worktrees!);
    const other = merged[1]!;
    expect(other.worktrees?.value.worktrees).toHaveLength(6);
    expect(other.worktrees?.stale).toBe(false);
    expect(other.counts?.stale).toBe(false);
    expect(other.branchPRs?.b1?.stale).toBe(false);
    // Once the hold ends, the next answer that still omits it drops it.
    expect(
      mergeRepoFacts(merged, [warm("/repo")]).map((r) => r.repoRoot),
    ).toEqual(["/repo"]);
  });
  it("holds a named repo even with no facts, so a total it made partial stays partial", () => {
    const previous = [warm("/repo"), bare("/other")];
    expect(
      mergeRepoFacts(
        previous,
        [warm("/repo")],
        new Set(suppliedKeys(previous)),
      ),
    ).toEqual([warm("/repo"), bare("/other")]);
    expect(
      mergeRepoFacts(previous, [warm("/repo")]).map((r) => r.repoRoot),
    ).toEqual(["/repo"]);
  });
  it("carries a repo's missing remote through a restart, and never beside counts", () => {
    const local: WireRepoFacts = {
      ...bare("/repo"),
      noRemote: { value: true, updatedAt: 1, stale: false },
    };
    const held = new Set(suppliedKeys([local]));
    expect(
      mergeRepoFacts([local], [bare("/repo")], held)[0]?.noRemote?.stale,
    ).toBe(false);
    expect(mergeRepoFacts([local], [bare("/repo")])[0]?.noRemote?.stale).toBe(
      true,
    );
    expect(mergeRepoFacts([local], [warm("/repo")])[0]).toEqual(warm("/repo"));
    expect(mergeRepoFacts([warm("/repo")], [local])[0]?.counts).toBeUndefined();
  });
  it("drops a repo's counts and badges the moment it is excluded, with no stale mark", () => {
    const excluded: WireRepoFacts = {
      ...bare("/repo"),
      worktrees: warm("/repo").worktrees,
      excluded: { value: true, updatedAt: 9, stale: false },
    };
    // The daemon sends `excluded` in place of counts and branch PRs. Read as
    // a cold restart, that would carry both over, stale, for good.
    const [merged] = mergeRepoFacts([warm("/repo")], [excluded]);
    expect(merged).toBe(excluded);
    expect(merged?.counts).toBeUndefined();
    expect(merged?.branchPRs).toBeUndefined();
    // Even inside a restart hold that names every old fact.
    const held = new Set(suppliedKeys([warm("/repo")]));
    expect(mergeRepoFacts([warm("/repo")], [excluded], held)[0]).toBe(excluded);
    expect(factsCount([excluded], "start")).toBeUndefined();
    expect(factsCount([excluded, warm("/other")], "start")).toBe(
      factsCount([warm("/other")], "start"),
    );
  });
  it("carries an exclusion through a restart, and drops it once the repo is let back in", () => {
    const excluded: WireRepoFacts = {
      ...bare("/repo"),
      excluded: { value: true, updatedAt: 1, stale: false },
    };
    const held = new Set(suppliedKeys([excluded]));
    expect(
      mergeRepoFacts([excluded], [bare("/repo")], held)[0]?.excluded?.stale,
    ).toBe(false);
    // No restart to wait out: a running daemon that stops sending it has let
    // the repo back in, whether or not anyone is polling its counts.
    expect(
      mergeRepoFacts([excluded], [bare("/repo")])[0]?.excluded,
    ).toBeUndefined();
    expect(mergeRepoFacts([excluded], [warm("/repo")])[0]).toEqual(
      warm("/repo"),
    );
  });
  it("leaves a repo the fresh answer no longer lists out", () => {
    expect(
      mergeRepoFacts([warm("/repo"), warm("/other")], [warm("/repo")]).map(
        (r) => r.repoRoot,
      ),
    ).toEqual(["/repo"]);
  });
});

it("with no daemon id to tell a restart by, keeps a missing fact on screen, marked stale at once", async () => {
  let answer: WireRepoFacts[] = [warm("/repo")];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({
      repos: answer,
      headerPR: true,
    })) as unknown as typeof fetch);
  let dispose = () => {};
  const cache = createRoot((d) => {
    dispose = d;
    return createRepoFacts({
      connected: () => false,
      sources: () => false,
      counts: () => false,
      cwd: () => "/repo",
    });
  });
  try {
    await cache.refresh();
    expect(cache.data().repos[0]?.worktrees?.stale).toBe(false);
    answer = [bare("/repo")];
    await cache.refresh();
    const held = cache.data().repos[0];
    expect(held?.worktrees?.value.worktrees).toHaveLength(3);
    expect(held?.worktrees?.stale).toBe(true);
    expect(held?.counts?.stale).toBe(true);
    answer = [warm("/repo", 4, 2)];
    await cache.refresh();
    expect(cache.data().repos[0]?.worktrees?.value.worktrees).toHaveLength(4);
    expect(cache.data().repos[0]?.worktrees?.stale).toBe(false);
  } finally {
    dispose();
    fetchSpy.mockRestore();
  }
});

/** A `createRepoFacts` whose answers, daemon id and clock the test sets
 *  (fake timers: `Date.now` and every timer advance together). The
 *  connection never changes: a restart under the SSE grace period never
 *  leaves `connected`, so the daemon id is what reveals it. */
function restartHarness(first: WireRepoFacts[], daemonId = "A") {
  jest.useFakeTimers();
  /** `unreachable`: every poll fails, as with the daemon down. */
  const state = { answer: first, daemonId, unreachable: false };
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
    if (state.unreachable) throw new TypeError("Unable to connect");
    return Response.json({
      repos: state.answer,
      headerPR: true,
      daemonId: state.daemonId,
    });
  }) as unknown as typeof fetch);
  let dispose = () => {};
  const cache = createRoot((d) => {
    dispose = d;
    return createRepoFacts({
      connected: () => false,
      sources: () => false,
      counts: () => false,
      cwd: () => "/repo",
    });
  });
  return {
    state,
    cache,
    roots: () => cache.data().repos.map((r) => r.repoRoot),
    dispose: () => dispose(),
    /** Answer as `daemonId` with `repos`. */
    answer: async (daemonId: string, repos: WireRepoFacts[]) => {
      state.daemonId = daemonId;
      state.answer = repos;
      await cache.refresh();
    },
    close: () => {
      dispose();
      fetchSpy.mockRestore();
      jest.useRealTimers();
    },
  };
}

describe("the hold after a daemon restart", () => {
  it("holds a repo the new daemon has not found yet, for a window opened by its first answer", async () => {
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    try {
      await h.cache.refresh();
      // The new daemon's first answer lists only the caller's repo, bare.
      await h.answer("B", [bare("/repo")]);
      expect(h.roots()).toEqual(["/repo", "/other"]);
      expect(h.cache.data().repos[0]?.worktrees?.stale).toBe(false);
      expect(h.cache.data().repos[1]?.worktrees?.stale).toBe(false);
      jest.advanceTimersByTime(9_000);
      await h.cache.refresh();
      expect(h.roots()).toEqual(["/repo", "/other"]);
      jest.advanceTimersByTime(2_000);
      await h.cache.refresh();
      expect(h.roots()).toEqual(["/repo"]);
      expect(h.cache.data().repos[0]?.worktrees?.stale).toBe(true);
    } finally {
      h.close();
    }
  });
  it("drops repos at once when the running daemon answers with an empty board", async () => {
    // A caller outside any repo whose last session exits: the same daemon
    // answers with no repos, and that is the truth, not a cold cache.
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    try {
      await h.cache.refresh();
      await h.answer("A", []);
      expect(h.roots()).toEqual([]);
    } finally {
      h.close();
    }
  });
  it("holds through a new daemon's first answer even when it is warm and partial", async () => {
    // The caller's own repo can already be warm in the new daemon's first
    // answer; nothing in the content says a restart happened.
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    try {
      await h.cache.refresh();
      await h.answer("B", [warm("/repo", 3, 2)]);
      expect(h.roots()).toEqual(["/repo", "/other"]);
      expect(h.cache.data().repos[0]?.worktrees?.stale).toBe(false);
      expect(h.cache.data().repos[1]?.worktrees?.stale).toBe(false);
    } finally {
      h.close();
    }
  });
  it("holds through an empty first answer from a new daemon", async () => {
    // A caller outside any repo: the new daemon has not found the sessions'
    // repos yet, so it lists none.
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    try {
      await h.cache.refresh();
      await h.answer("B", []);
      expect(h.roots()).toEqual(["/repo", "/other"]);
      expect(h.cache.data().repos.some((r) => r.worktrees?.stale)).toBe(false);
    } finally {
      h.close();
    }
  });
  it("expires the held repos at the deadline with no successful answer after it", async () => {
    // The daemon goes away again mid-window (or the sidebar hides, or the
    // stream drops): no poll succeeds, and the held repo must still go.
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    try {
      await h.cache.refresh();
      await h.answer("B", [warm("/repo", 3, 2)]);
      expect(h.roots()).toEqual(["/repo", "/other"]);
      h.state.unreachable = true;
      jest.advanceTimersByTime(4_000);
      await h.cache.refresh();
      expect(h.roots()).toEqual(["/repo", "/other"]);
      jest.advanceTimersByTime(6_000);
      expect(h.roots()).toEqual(["/repo"]);
      // Against the latest answer accepted: its facts are untouched.
      expect(h.cache.data().repos[0]?.worktrees?.stale).toBe(false);
    } finally {
      h.close();
    }
  });
  it("marks at the deadline only what the new daemon still has not produced", async () => {
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    const repo = (root: string) =>
      h.cache.data().repos.find((r) => r.repoRoot === root);
    try {
      await h.cache.refresh();
      // /repo's worktrees are back fresh, its counts and branch not yet;
      // /other is listed but bare.
      const fresh = warm("/repo", 3, 2);
      await h.answer("B", [
        { ...bare("/repo"), worktrees: fresh.worktrees },
        bare("/other"),
      ]);
      expect(repo("/repo")?.counts?.stale).toBe(false);
      expect(repo("/other")?.worktrees?.stale).toBe(false);
      // No poll needed: the deadline itself marks them.
      h.state.unreachable = true;
      jest.advanceTimersByTime(10_000);
      expect(repo("/repo")?.worktrees).toEqual(fresh.worktrees!);
      expect(repo("/repo")?.counts?.stale).toBe(true);
      expect(repo("/repo")?.branchPRs?.b1?.stale).toBe(true);
      expect(repo("/other")?.worktrees?.stale).toBe(true);
      expect(repo("/other")?.counts?.stale).toBe(true);
    } finally {
      h.close();
    }
  });
  it("keeps the first deadline for what stays unconfirmed across a second restart", async () => {
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    const repo = (root: string) =>
      h.cache.data().repos.find((r) => r.repoRoot === root);
    try {
      await h.cache.refresh();
      // Daemon B lists /repo with fresh counts only, and never /other.
      const fresh = warm("/repo", 3, 2);
      await h.answer("B", [{ ...bare("/repo"), counts: fresh.counts }]);
      jest.advanceTimersByTime(8_000);
      // Daemon C restarts inside the window and has nothing yet.
      await h.answer("C", [bare("/repo")]);
      jest.advanceTimersByTime(2_000);
      // The first deadline: whatever no daemon has confirmed since the first
      // restart is settled now, not 10s after the second one.
      expect(h.roots()).toEqual(["/repo"]);
      expect(repo("/repo")?.worktrees?.stale).toBe(true);
      expect(repo("/repo")?.branchPRs?.b1?.stale).toBe(true);
      // B's counts get a window of their own, from C's first answer.
      expect(repo("/repo")?.counts?.stale).toBe(false);
      jest.advanceTimersByTime(8_000);
      expect(repo("/repo")?.counts?.stale).toBe(true);
    } finally {
      h.close();
    }
  });
  it("keeps a fact that was already stale before the restart stale", async () => {
    const before = warm("/repo");
    before.counts = { ...before.counts!, stale: true };
    const h = restartHarness([before]);
    try {
      await h.cache.refresh();
      await h.answer("B", [bare("/repo")]);
      expect(h.cache.data().repos[0]?.counts?.stale).toBe(true);
      expect(h.cache.data().repos[0]?.worktrees?.stale).toBe(false);
    } finally {
      h.close();
    }
  });
  it("never marks a fact the new daemon sends back inside the window", async () => {
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    const marked = () =>
      h.cache
        .data()
        .repos.some(
          (r) =>
            r.worktrees?.stale ||
            r.counts?.stale ||
            Object.values(r.branchPRs ?? {}).some((f) => f.stale),
        );
    try {
      await h.cache.refresh();
      await h.answer("B", [bare("/repo")]);
      expect(marked()).toBe(false);
      jest.advanceTimersByTime(3_000);
      await h.answer("B", [bare("/repo"), bare("/other")]);
      expect(marked()).toBe(false);
      jest.advanceTimersByTime(3_000);
      await h.answer("B", [warm("/repo", 3, 2), warm("/other", 6, 2)]);
      expect(marked()).toBe(false);
      jest.advanceTimersByTime(5_000);
      expect(marked()).toBe(false);
      expect(h.roots()).toEqual(["/repo", "/other"]);
    } finally {
      h.close();
    }
  });
  it("stops the deadline when disposed", async () => {
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    try {
      await h.cache.refresh();
      await h.answer("B", [bare("/repo")]);
      h.dispose();
      // A cleared deadline never fires: the disposed data stays as it was.
      jest.advanceTimersByTime(11_000);
      expect(h.roots()).toEqual(["/repo", "/other"]);
    } finally {
      h.close();
    }
  });
  it("stops holding a root once the new daemon has listed it", async () => {
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    try {
      await h.cache.refresh();
      await h.answer("B", [bare("/repo")]);
      expect(h.roots()).toEqual(["/repo", "/other"]);
      // The new daemon finds /other, then it leaves scope (its last session
      // exits) inside the window: that is the truth, not a cold cache.
      await h.answer("B", [bare("/repo"), bare("/other")]);
      await h.answer("B", [bare("/repo")]);
      expect(h.roots()).toEqual(["/repo"]);
    } finally {
      h.close();
    }
  });
  it("holds only the roots that were on screen before the restart", async () => {
    const h = restartHarness([warm("/repo")]);
    try {
      await h.cache.refresh();
      // A repo the new daemon brings up for the first time, then drops.
      await h.answer("B", [warm("/repo", 3, 2), warm("/new", 2, 2)]);
      await h.answer("B", [warm("/repo", 3, 2)]);
      expect(h.roots()).toEqual(["/repo"]);
    } finally {
      h.close();
    }
  });
  it("does not extend the window when an empty answer arrives during it", async () => {
    const h = restartHarness([warm("/repo"), warm("/other", 6)]);
    try {
      await h.cache.refresh();
      await h.answer("B", [bare("/repo")]);
      await h.answer("B", [warm("/repo", 3, 2)]);
      jest.advanceTimersByTime(6_000);
      // Read from content alone, a warm repo going missing looked like
      // another restart, and pushed the deadline out.
      await h.answer("B", []);
      jest.advanceTimersByTime(5_000);
      await h.cache.refresh();
      expect(h.roots()).toEqual([]);
    } finally {
      h.close();
    }
  });
});

it("never lets an older poll overwrite a newer applied refresh and ignores disposed requests", async () => {
  const pending: ((response: Response) => void)[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    (() =>
      new Promise<Response>((resolve) =>
        pending.push(resolve),
      )) as unknown as typeof fetch,
  );
  let dispose = () => {};
  const cache = createRoot((d) => {
    dispose = d;
    return createRepoFacts({
      connected: () => false,
      sources: () => false,
      counts: () => false,
      cwd: () => "/repo",
    });
  });
  const answer = (name: string) =>
    Response.json({
      repos: [{ repoRoot: `/${name}`, repoName: name }],
      headerPR: true,
    });
  try {
    const older = cache.refresh();
    const newer = cache.refresh(true);
    pending[1]!(answer("new"));
    await newer;
    pending[0]!(answer("old"));
    await older;
    expect(cache.data().repos[0]?.repoName).toBe("new");
    const late = cache.refresh();
    dispose();
    pending[2]!(answer("disposed"));
    await late;
    expect(cache.data().repos[0]?.repoName).toBe("new");
  } finally {
    dispose();
    fetchSpy.mockRestore();
  }
});

it("keeps the applied value when a poll answers with identical facts", async () => {
  const body = {
    repos: [{ repoRoot: "/repo", repoName: "repo" }],
    headerPR: true,
  };
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json(body)) as unknown as typeof fetch);
  let dispose = () => {};
  const cache = createRoot((d) => {
    dispose = d;
    return createRepoFacts({
      connected: () => false,
      sources: () => false,
      counts: () => false,
      cwd: () => "/repo",
    });
  });
  try {
    await cache.refresh();
    const first = cache.data();
    await cache.refresh();
    expect(cache.data()).toBe(first);
  } finally {
    dispose();
    fetchSpy.mockRestore();
  }
});

it("stops polling while hidden and catches up when shown", async () => {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({ repos: [], headerPR: true })) as unknown as typeof fetch);
  const [visible, setVisible] = createSignal(false);
  let dispose = () => {};
  createRoot((d) => {
    dispose = d;
    return createRepoFacts({
      connected: () => true,
      sources: () => false,
      counts: () => false,
      cwd: () => "/repo",
      visible,
    });
  });
  try {
    await new Promise((done) => setTimeout(done, 0));
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    setVisible(true);
    await new Promise((done) => setTimeout(done, 0));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
    fetchSpy.mockRestore();
  }
});

it("keeps the badge on a branch pushed without -u that has one local commit", async () => {
  const root = mkdtempSync(join(tmpdir(), "ccmux-pushed-no-upstream-"));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const git = async (cwd: string, ...args: string[]) => {
    const result = await runGit(cwd, ["-c", "commit.gpgsign=false", ...args]);
    expect(result.exitCode).toBe(0);
    return result.stdout.trim();
  };
  try {
    await git(root, "init", "--bare", "-b", "main", remote);
    await git(root, "init", "-b", "main", work);
    await git(work, "config", "user.name", "Test");
    await git(work, "config", "user.email", "test@example.com");
    await git(work, "commit", "--allow-empty", "-m", "init");
    await git(work, "remote", "add", "origin", remote);
    await git(work, "switch", "-c", "feature");
    await git(work, "commit", "--allow-empty", "-m", "PR head");
    const pushed = await git(work, "rev-parse", "HEAD");
    // No `-u`: the push leaves branch.feature.{remote,merge} unset.
    await git(work, "push", "origin", "feature");
    await git(work, "commit", "--allow-empty", "-m", "Local work");
    expect(
      (await runGit(work, ["config", "--get", "branch.feature.remote"]))
        .exitCode,
    ).toBe(1);

    const open: OpenPR = {
      number: 7,
      title: "feature",
      url: "https://github.com/owner/project/pull/7",
      author: "owner",
      isDraft: false,
      reviewDecision: null,
      ciStatus: "passing",
      headRefName: "feature",
      headRefOid: pushed,
      headRepository: { owner: "owner", name: "project" },
    };
    // The cause: neither the tip nor a tracking config proves the PR, so the
    // repo-facts cache stores an empty SUCCESS for the branch.
    const associated = await associatedBranchPRs(work, "feature", [open]);
    expect(associated).toEqual({ ok: true, value: [] });

    // The daemon's per-session lookup (`gh pr list --head feature`) still
    // found it by name, and that answer must survive the empty entry.
    const daemon: BranchPR = {
      id: "7",
      href: open.url,
      ciStatus: "passing",
      reviewDecision: null,
    };
    expect(
      branchPRs(
        {
          mainRepoRoot: work,
          worktreeRoot: work,
          gitBranch: "feature",
          branchPRs: [daemon],
        },
        [
          {
            repoRoot: work,
            repoName: "work",
            branchPRs: {
              feature: {
                // Converted the way RepoFactsCache stores it.
                value: (associated.ok ? associated.value : []).map((pr) => ({
                  id: String(pr.number),
                  href: pr.url,
                  ciStatus: pr.ciStatus,
                  reviewDecision: pr.reviewDecision,
                })),
                updatedAt: 1,
                stale: false,
              },
            },
          },
        ],
      ),
    ).toEqual([daemon]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("reading counts as they come on screen", () => {
  /** A connected cache, with the `counts` param of every read it makes. */
  function reader(initial: boolean) {
    jest.useFakeTimers();
    const reads: boolean[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      url: URL,
    ) => {
      reads.push(url.searchParams.get("counts") === "1");
      return Response.json({ repos: [], headerPR: true });
    }) as unknown as typeof fetch);
    const [counts, setCounts] = createSignal(initial);
    const dispose = createRoot((d) => {
      createRepoFacts({
        connected: () => true,
        sources: () => false,
        counts,
        cwd: () => "/repo",
      });
      return d;
    });
    return {
      reads,
      setCounts,
      dispose: () => {
        dispose();
        fetchSpy.mockRestore();
        jest.useRealTimers();
      },
    };
  }

  it("asks for them soon after, and again once they can have arrived", () => {
    const h = reader(false);
    try {
      expect(h.reads).toEqual([false]);
      h.setCounts(true);
      jest.advanceTimersByTime(1_100);
      expect(h.reads).toEqual([false, true, true]);
    } finally {
      h.dispose();
    }
  });

  it("asks for nothing when they only pass by", () => {
    const h = reader(false);
    try {
      for (let i = 0; i < 5; i++) {
        h.setCounts(true);
        jest.advanceTimersByTime(5);
        h.setCounts(false);
      }
      jest.advanceTimersByTime(1_100);
      expect(h.reads).toEqual([false]);
    } finally {
      h.dispose();
    }
  });
});
