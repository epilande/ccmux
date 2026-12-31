import { describe, expect, it } from "bun:test";
import { RepoFactsCache, wireRepoFacts } from "./repo-facts";
import type { WorktreeRepo } from "./worktree-list";
import { associatedBranchPRs, PR_LIST_LIMIT, type OpenPR } from "./pr-list";
import type { SourceResult } from "./gh-spawn-source";
import type { GitRun } from "./worktree-git";

function identityGit(branch: string): GitRun {
  return async (_cwd, args) => {
    if (args[0] === "rev-parse") {
      return { exitCode: 0, stderr: "", stdout: "local-ahead\n" };
    }
    if (args[0] === "config") {
      const key = args[args.length - 1] ?? "";
      const value = key.endsWith(".merge") ? `refs/heads/${branch}` : "origin";
      return { exitCode: 0, stderr: "", stdout: `${value}\n` };
    }
    if (args[0] === "remote") {
      return { exitCode: 0, stderr: "", stdout: "git@github.com:o/r.git\n" };
    }
    return { exitCode: 1, stderr: "unexpected", stdout: "" };
  };
}

const repo: WorktreeRepo = {
  repoRoot: "/repo",
  repoName: "repo",
  worktrees: [],
};
const pr: OpenPR = {
  number: 2,
  title: "change",
  url: "https://github.com/o/r/pull/2",
  author: "dev",
  isDraft: false,
  reviewDecision: null,
  ciStatus: "passing",
  headRefName: "feature",
  headRefOid: "abc",
  headRepository: { owner: "o", name: "r" },
};
const failed = { ok: false as const, error: "gh unavailable" };
function harness() {
  let now = 0;
  let enabled = true;
  let answer: SourceResult<OpenPR[]> = { ok: true, value: [pr] };
  const calls = { local: 0, prs: 0, issues: 0, counts: 0 };
  const cache = new RepoFactsCache({
    now: () => now,
    roots: async () => ["/repo"],
    headerPR: async () => enabled,
    local: async () => {
      calls.local++;
      return repo;
    },
    prs: async () => {
      calls.prs++;
      return answer;
    },
    issues: async () => {
      calls.issues++;
      return { ok: true, value: [] };
    },
    counts: async () => {
      calls.counts++;
      return { ok: true, value: { prs: 1, issues: 0 } };
    },
  });
  return {
    cache,
    calls,
    advance: (ms: number) => {
      now += ms;
    },
    fail: () => {
      answer = failed;
    },
    succeed: () => {
      answer = { ok: true, value: [] };
    },
    disable: () => {
      enabled = false;
    },
  };
}
describe("repo facts", () => {
  it("has no value or stale marker before any lookup succeeds", async () => {
    const h = harness();
    h.fail();
    await h.cache.refresh(["/repo"]);
    expect(h.cache.snapshot(["/repo"])[0]?.prs).toBeUndefined();
    expect(h.cache.snapshot(["/repo"])[0]?.worktrees?.value).toEqual(repo);
  });
  it("keeps the source lists off the wire and everything else on it", async () => {
    const h = harness();
    await h.cache.refresh(["/repo"]);
    const snapshot = h.cache.snapshot(["/repo"]);
    expect(snapshot[0]?.prs?.value).toEqual([pr]);
    const [wire] = wireRepoFacts(snapshot);
    expect(wire).not.toHaveProperty("prs");
    expect(wire).not.toHaveProperty("issues");
    expect(wire?.worktrees?.value).toEqual(repo);
    expect(h.cache.snapshot(["/repo"])[0]?.prs?.value).toEqual([pr]);
  });
  it("retains a successful value as stale after a failure, and recovers to zero", async () => {
    const h = harness();
    await h.cache.refresh(["/repo"]);
    h.fail();
    h.advance(60_001);
    await h.cache.refresh(["/repo"]);
    expect(h.cache.snapshot(["/repo"])[0]?.prs).toEqual({
      value: [pr],
      updatedAt: 0,
      stale: true,
    });
    h.succeed();
    h.advance(60_001);
    await h.cache.refresh(["/repo"]);
    expect(h.cache.snapshot(["/repo"])[0]?.prs?.value).toEqual([]);
    expect(h.cache.snapshot(["/repo"])[0]?.prs?.stale).toBe(false);
  });
  it("settles a repo with no remote, and swaps it with the counts either way", async () => {
    let now = 0;
    const none = { ok: false as const, error: "none", noRemote: true as const };
    type Counts = { prs: number; issues: number };
    let answer: SourceResult<Counts> = none;
    const list = async () =>
      answer.ok ? { ok: true as const, value: [pr] } : answer;
    const cache = new RepoFactsCache({
      now: () => now,
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => ({
        ...repo,
        worktrees: [{ path: "/repo", branch: "feature", isMain: true }],
      }),
      counts: async () => answer,
      prs: list,
      issues: async () => (answer.ok ? { ok: true, value: [] } : answer),
      associate: async (_root, _branch, prs) => ({ ok: true, value: prs }),
    });
    const next = async (result: SourceResult<Counts>) => {
      answer = result;
      now += 60_001;
      await cache.refresh(["/repo"], false, { counts: true });
      return cache.snapshot(["/repo"])[0]!;
    };

    const settled = await next(none);
    expect(settled.noRemote).toEqual({
      value: true,
      updatedAt: now,
      stale: false,
    });
    expect(settled.counts).toBeUndefined();
    // A remote was added, and the lookup on it fails: no longer settled.
    expect((await next(failed)).noRemote?.stale).toBe(true);
    const counted = await next({ ok: true, value: { prs: 1, issues: 0 } });
    expect(counted.noRemote).toBeUndefined();
    expect(counted.counts?.value).toEqual({ prs: 1, issues: 0 });
    expect(counted.branchPRs?.feature?.value).toHaveLength(1);
    // The remote was removed: its PRs go rather than turn stale.
    const removed = await next(none);
    expect(removed.counts).toBeUndefined();
    expect(removed.noRemote?.stale).toBe(false);
    expect(removed.branchPRs?.feature).toMatchObject({
      value: [],
      stale: false,
    });
  });
  describe("a repo in github.exclude", () => {
    /** Two repos on one cache, `/excluded` covered by the setting until
     *  `allow()`. Every GitHub dependency counts its calls per repo. */
    function excludeHarness() {
      let now = 0;
      let excluded = true;
      const calls: Record<string, string[]> = { "/repo": [], "/excluded": [] };
      const seen = (root: string, what: string) => calls[root]?.push(what);
      let release: (() => void) | undefined;
      let hold = false;
      const cache = new RepoFactsCache({
        now: () => now,
        roots: async () => ["/repo", "/excluded"],
        headerPR: async () => true,
        excluded: (root) => excluded && root === "/excluded",
        local: async (root) => ({
          repoRoot: root,
          repoName: root.slice(1),
          worktrees: [{ path: root, branch: "feature", isMain: true }],
        }),
        prs: async (root) => {
          seen(root, "prs");
          if (hold && root === "/excluded") {
            await new Promise<void>((done) => {
              release = done;
            });
          }
          return { ok: true, value: [pr] };
        },
        issues: async (root) => {
          seen(root, "issues");
          return { ok: true, value: [] };
        },
        counts: async (root) => {
          seen(root, "counts");
          return { ok: true, value: { prs: 1, issues: 3 } };
        },
        branchPRs: async (root) => {
          seen(root, "branchPRs");
          return { ok: true, value: [pr] };
        },
        associate: async (_root, _branch, prs) => ({ ok: true, value: prs }),
      });
      const read = async () => {
        now += 60_001;
        await cache.refresh(["/repo", "/excluded"], false, {
          sources: true,
          counts: true,
        });
        const [normal, other] = cache.snapshot(["/repo", "/excluded"]);
        return { normal: normal!, other: other! };
      };
      return {
        cache,
        calls,
        read,
        exclude: () => {
          excluded = true;
        },
        allow: () => {
          excluded = false;
        },
        holdPRs: () => {
          hold = true;
        },
        releasePRs: () => release?.(),
      };
    }

    it("asks GitHub nothing about it, and everything about its neighbour", async () => {
      const h = excludeHarness();
      const { normal, other } = await h.read();
      expect(h.calls["/excluded"]).toEqual([]);
      expect(h.calls["/repo"]?.sort()).toEqual(["counts", "issues", "prs"]);
      expect(normal.excluded).toBeUndefined();
      expect(normal.counts?.value).toEqual({ prs: 1, issues: 3 });
      expect(normal.branchPRs?.feature?.value).toHaveLength(1);
      // Settled, with nothing GitHub would have supplied beside it.
      expect(other.excluded).toMatchObject({ value: true, stale: false });
      expect(other.counts).toBeUndefined();
      expect(other.noRemote).toBeUndefined();
      expect(other.prs).toBeUndefined();
      expect(other.issues).toBeUndefined();
      expect(other.branchPRs).toBeUndefined();
      // The local worktree list is not a GitHub fact, and still arrives.
      expect(other.worktrees?.value.worktrees).toHaveLength(1);
      // Forced, it still asks nothing.
      await h.cache.refresh(["/excluded"], true, {
        sources: true,
        counts: true,
      });
      expect(h.calls["/excluded"]).toEqual([]);
    });

    it("is settled on the first read, with nobody drawing totals", async () => {
      const h = excludeHarness();
      await h.cache.refresh(["/excluded"]);
      const [facts] = wireRepoFacts(h.cache.snapshot(["/excluded"]));
      expect(facts?.excluded).toMatchObject({ value: true, stale: false });
    });

    it("keeps one settled answer across reads rather than restamping it", async () => {
      const h = excludeHarness();
      const first = (await h.read()).other.excluded;
      expect((await h.read()).other.excluded).toBe(first);
    });

    it("drops what GitHub said once the repo is excluded, and asks again once it is not", async () => {
      const h = excludeHarness();
      h.allow();
      const before = (await h.read()).other;
      expect(before.excluded).toBeUndefined();
      expect(before.counts?.value).toEqual({ prs: 1, issues: 3 });
      expect(before.branchPRs?.feature?.value).toHaveLength(1);
      const asked = h.calls["/excluded"]!.length;

      h.exclude();
      const during = (await h.read()).other;
      expect(during.excluded?.stale).toBe(false);
      expect(during.counts).toBeUndefined();
      expect(during.prs).toBeUndefined();
      expect(during.issues).toBeUndefined();
      expect(during.branchPRs).toBeUndefined();
      expect(h.calls["/excluded"]).toHaveLength(asked);

      h.allow();
      const after = (await h.read()).other;
      expect(after.excluded).toBeUndefined();
      expect(after.counts?.value).toEqual({ prs: 1, issues: 3 });
      expect(after.branchPRs?.feature?.value).toHaveLength(1);
      expect(h.calls["/excluded"]!.length).toBeGreaterThan(asked);
    });

    it("asks again at once when the exclusion is undone inside the timer's interval", async () => {
      const h = excludeHarness();
      h.allow();
      await h.read();
      const asked = h.calls["/excluded"]!.length;
      const want = { sources: true, counts: true };
      // No clock advance: both edits land well inside the 60s interval.
      h.exclude();
      await h.cache.refresh(["/excluded"], false, want);
      h.allow();
      await h.cache.refresh(["/excluded"], false, want);
      const [facts] = h.cache.snapshot(["/excluded"]);
      expect(h.calls["/excluded"]!.length).toBeGreaterThan(asked);
      expect(facts?.excluded).toBeUndefined();
      expect(facts?.counts?.value).toEqual({ prs: 1, issues: 3 });
    });

    it("drops an answer that lands after the repo was excluded", async () => {
      const h = excludeHarness();
      h.allow();
      h.holdPRs();
      const reading = h.read();
      // `gh` is still running for the PR list when the setting is edited.
      await Bun.sleep(0);
      expect(h.calls["/excluded"]).toContain("prs");
      h.exclude();
      h.releasePRs();
      const { other } = await reading;
      expect(other.prs).toBeUndefined();
      expect(other.counts).toBeUndefined();
      expect(other.branchPRs).toBeUndefined();
    });
  });

  it("applies an exclusion to a repo still queued behind slow reads", async () => {
    let out = "/d";
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const roots = ["/a", "/b", "/c", "/d", "/e"];
    const cache = new RepoFactsCache({
      roots: async () => roots,
      headerPR: async () => false,
      excluded: (root) => root === out,
      local: async (root) => {
        await gate;
        return { repoRoot: root, repoName: root.slice(1), worktrees: [] };
      },
      prs: async () => ({ ok: true, value: [] }),
      issues: async () => ({ ok: true, value: [] }),
    });
    const shown = () =>
      cache.snapshot(roots).flatMap((r) => (r.excluded ? [r.repoRoot] : []));
    const reads = [cache.refresh(roots)];
    await Bun.sleep(0);
    expect(shown()).toEqual(["/d"]);
    out = "/e";
    reads.push(cache.refresh(roots));
    await Bun.sleep(0);
    expect(shown()).toEqual(["/e"]);
    release();
    await Promise.all(reads);
  });
  it("starts no queued lookup once the repo is excluded", async () => {
    const many = Array.from({ length: PR_LIST_LIMIT }, () => pr);
    for (const [at, expected] of [
      ["never", ["prs", "issues", "counts", "default", "main", "feature"]],
      // While a timer read runs, with the forced one queued behind it.
      ["list", ["prs", "issues", "counts"]],
      // Between the list landing and the branch lookups it feeds.
      ["default", ["prs", "issues", "counts", "default"]],
      ["upstream", ["prs", "issues", "counts", "default"]],
    ] as const) {
      let excluded = false;
      let release!: () => void;
      const gate = new Promise<void>((done) => {
        release = done;
      });
      const asked: string[] = [];
      const cache = new RepoFactsCache({
        roots: async () => ["/repo"],
        headerPR: async () => true,
        excluded: () => excluded,
        local: async () => ({
          repoRoot: "/repo",
          repoName: "repo",
          worktrees: [{ path: "/repo", branch: "feature", isMain: true }],
        }),
        prs: async () => {
          asked.push("prs");
          await gate;
          return { ok: true, value: many };
        },
        issues: async () => {
          asked.push("issues");
          return { ok: true, value: [] };
        },
        counts: async () => {
          asked.push("counts");
          return { ok: true, value: { prs: 99, issues: 0 } };
        },
        defaultBranch: async () => {
          asked.push("default");
          if (at === "default") excluded = true;
          return { ok: true, value: "trunk" };
        },
        upstream: async () => {
          if (at === "upstream") excluded = true;
          return "main";
        },
        branchPRs: async (_root, name) => {
          asked.push(name);
          return { ok: true, value: [] };
        },
        associate: async (_root, _branch, prs) => ({ ok: true, value: prs }),
      });
      const want = { sources: true, counts: true };
      const reads = [cache.refresh(["/repo"], false, want)];
      await Bun.sleep(0);
      if (at === "list") {
        reads.push(cache.refresh(["/repo"], true, want));
        await Bun.sleep(0);
        excluded = true;
      }
      release();
      await Promise.all(reads);
      expect({ at, asked: asked.sort() }).toEqual({
        at,
        asked: [...expected].sort(),
      });
      expect(cache.snapshot(["/repo"])[0]?.excluded !== undefined).toBe(
        at !== "never",
      );
    }
  });
  it("joins concurrent refreshes and throttles key repeat", async () => {
    const h = harness();
    await Promise.all([
      h.cache.refresh(["/repo"], true),
      h.cache.refresh(["/repo"], true),
    ]);
    expect(h.calls.prs).toBe(1);
    await h.cache.refresh(["/repo"], true);
    expect(h.calls.prs).toBe(1);
    h.advance(2_001);
    await h.cache.refresh(["/repo"], true);
    expect(h.calls.prs).toBe(2);
  });
  it("runs a forced refresh after an in-flight timer read instead of joining it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const refreshes: boolean[] = [];
    const cache = new RepoFactsCache({
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => repo,
      prs: async (_root, refresh) => {
        refreshes.push(refresh);
        if (!refresh) await gate;
        return { ok: true, value: refresh ? [pr] : [] };
      },
      issues: async () => ({ ok: true, value: [] }),
    });
    const timer = cache.refresh(["/repo"]);
    await new Promise((done) => setTimeout(done, 0));
    const forced = cache.refresh(["/repo"], true);
    const joined = cache.refresh(["/repo"], true);
    release();
    await Promise.all([timer, forced, joined]);
    expect(refreshes).toEqual([false, true]);
    expect(cache.snapshot(["/repo"])[0]?.prs?.value).toEqual([pr]);
  });
  it("keeps ordinary reads fresh until the timer interval", async () => {
    const h = harness();
    await h.cache.refresh(["/repo"]);
    h.advance(20_000);
    await h.cache.refresh(["/repo"]);
    expect(h.calls.local).toBe(1);
    h.advance(40_001);
    await h.cache.refresh(["/repo"]);
    expect(h.calls.local).toBe(2);
  });
  it("disables background GitHub lookups while allowing Start to request sources", async () => {
    const h = harness();
    h.disable();
    await h.cache.refresh(["/repo"]);
    expect(h.calls).toEqual({ local: 1, prs: 0, issues: 0, counts: 0 });
    // Counts alone do not switch GitHub back on.
    await h.cache.refresh(["/repo"], false, { counts: true });
    expect(h.calls).toEqual({ local: 1, prs: 0, issues: 0, counts: 0 });
    h.advance(10_001);
    await h.cache.refresh(["/repo"], false, { sources: true });
    expect(h.calls).toEqual({ local: 1, prs: 1, issues: 1, counts: 0 });
    await h.cache.refresh(["/repo"], false, { sources: true, counts: true });
    expect(h.calls).toEqual({ local: 1, prs: 1, issues: 1, counts: 1 });
  });
  it("reads PRs but neither issues nor counts for a client drawing neither", async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) {
      await h.cache.refresh(["/repo"]);
      h.advance(60_001);
    }
    expect(h.calls).toEqual({ local: 3, prs: 3, issues: 0, counts: 0 });
    // Nor does a forced refresh ask for what is not on screen.
    await h.cache.refresh(["/repo"], true);
    expect(h.calls).toEqual({ local: 4, prs: 4, issues: 0, counts: 0 });
  });
  it("reads issues and counts as soon as a client draws them", async () => {
    const h = harness();
    await h.cache.refresh(["/repo"]);
    h.advance(100);
    await h.cache.refresh(["/repo"], false, { counts: true });
    expect(h.calls).toMatchObject({ prs: 1, issues: 0, counts: 1 });
    expect(h.cache.snapshot(["/repo"])[0]?.counts?.value.prs).toBe(1);
    await h.cache.refresh(["/repo"], false, { sources: true });
    expect(h.calls).toMatchObject({ prs: 1, issues: 1, counts: 1 });
  });
  it("keeps what one client draws refreshing while another reads less", async () => {
    const h = harness();
    // Two pickers and a sidebar, each polling every 2s for three minutes.
    for (let i = 0; i < 90; i++) {
      await h.cache.refresh(["/repo"], false, { sources: true });
      await h.cache.refresh(["/repo"], false, { counts: true });
      await h.cache.refresh(["/repo"]);
      h.advance(2_000);
    }
    expect(h.calls).toMatchObject({ prs: 3, issues: 3, counts: 3 });
  });
  it("stops reading issues and counts once nobody draws them, keeping the answer", async () => {
    const h = harness();
    await h.cache.refresh(["/repo"], false, { sources: true, counts: true });
    expect(h.calls).toMatchObject({ issues: 1, counts: 1 });
    for (let i = 0; i < 90; i++) {
      h.advance(2_000);
      await h.cache.refresh(["/repo"]);
    }
    expect(h.calls).toMatchObject({ prs: 4, issues: 1, counts: 1 });
    // A dropped fact would read to the TUI as a restarted daemon.
    expect(h.cache.snapshot(["/repo"])[0]?.counts).toMatchObject({
      value: { prs: 1, issues: 0 },
      stale: false,
    });
  });
  it("publishes the local answer while GitHub is still pending", async () => {
    let resolve!: (answer: SourceResult<OpenPR[]>) => void;
    const pending = new Promise<SourceResult<OpenPR[]>>((done) => {
      resolve = done;
    });
    const cache = new RepoFactsCache({
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => repo,
      prs: () => pending,
      issues: async () => failed,
    });
    const load = cache.refresh(["/repo"]);
    await new Promise((done) => setTimeout(done, 0));
    expect(cache.snapshot(["/repo"])[0]?.worktrees?.value).toEqual(repo);
    expect(cache.snapshot(["/repo"])[0]?.prs).toBeUndefined();
    resolve({ ok: true, value: [pr] });
    await load;
    expect(cache.snapshot(["/repo"])[0]?.prs?.value).toEqual([pr]);
  });
  function timed(interval: number, now?: () => number) {
    const counter = { calls: 0 };
    const cache = new RepoFactsCache(
      {
        roots: async () => ["/repo"],
        headerPR: async () => false,
        local: async () => {
          counter.calls++;
          return repo;
        },
        prs: async () => failed,
        issues: async () => failed,
        now,
      },
      interval,
    );
    return { cache, counter };
  }
  it("refreshes on the timer and stops on shutdown", async () => {
    const { cache, counter } = timed(10);
    cache.snapshot(["/repo"]);
    const reading = setInterval(() => cache.snapshot(["/repo"]), 5);
    cache.start();
    try {
      await new Promise((done) => setTimeout(done, 45));
      expect(counter.calls).toBeGreaterThan(1);
    } finally {
      cache.stop();
      clearInterval(reading);
    }
    const stopped = counter.calls;
    await new Promise((done) => setTimeout(done, 30));
    expect(counter.calls).toBe(stopped);
  });
  it("leaves the timer idle while nobody reads snapshots", async () => {
    let clock = 0;
    const { cache, counter } = timed(10, () => clock);
    cache.start();
    try {
      await new Promise((done) => setTimeout(done, 35));
      expect(counter.calls).toBe(0);
      cache.snapshot(["/repo"]);
      await new Promise((done) => setTimeout(done, 25));
      expect(counter.calls).toBeGreaterThan(0);
      const read = counter.calls;
      clock = 21;
      await new Promise((done) => setTimeout(done, 25));
      expect(counter.calls).toBe(read);
    } finally {
      cache.stop();
    }
  });
});

describe("branch facts", () => {
  const localRepo: WorktreeRepo = {
    ...repo,
    worktrees: [
      {
        repoRoot: "/repo",
        repoName: "repo",
        path: "/repo/wt",
        name: "wt",
        branch: "feature",
        tip: "local-ahead",
        detached: false,
        isMain: false,
        locked: false,
        dirty: { dirty: false, modified: 0, untracked: 0 },
        upstream: null,
        sessions: [],
      },
    ],
  };
  it("keeps matching upstream PRs when local-ahead, excluding namesake forks", async () => {
    const cache = new RepoFactsCache({
      associate: (root, branch, prs) =>
        associatedBranchPRs(root, branch, prs, identityGit(branch)),
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => localRepo,
      prs: async () => ({
        ok: true,
        value: [
          pr,
          { ...pr, number: 3 },
          { ...pr, number: 4, headRepository: { owner: "fork", name: "r" } },
        ],
      }),
      issues: async () => failed,
    });
    await cache.refresh(["/repo"]);
    expect(
      cache.snapshot(["/repo"])[0]?.branchPRs?.feature?.value.map((p) => p.id),
    ).toEqual(["2", "3"]);
    // What the Worktrees search matches beside the number.
    expect(
      cache.snapshot(["/repo"])[0]?.branchPRs?.feature?.value[0]?.title,
    ).toBe("change");
  });
  it("looks beyond a capped repository snapshot, retains stale branch results, then clears a closed PR", async () => {
    let now = 0;
    let branchAnswer: SourceResult<OpenPR[]> = {
      ok: true,
      value: [
        pr,
        { ...pr, number: 4, headRepository: { owner: "fork", name: "r" } },
      ],
    };
    let branchReads = 0;
    const cache = new RepoFactsCache({
      now: () => now,
      associate: (root, branch, prs) =>
        associatedBranchPRs(root, branch, prs, identityGit(branch)),
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => localRepo,
      prs: async () => ({
        ok: true,
        value: Array.from({ length: 50 }, (_, i) => ({
          ...pr,
          number: i + 100,
          headRefName: "other",
        })),
      }),
      issues: async () => failed,
      branchPRs: async (root, branch) => {
        expect([root, branch]).toEqual(["/repo", "feature"]);
        branchReads++;
        return branchAnswer;
      },
    });
    await cache.refresh(["/repo"]);
    expect(cache.snapshot(["/repo"])[0]?.branchPRs?.feature?.value[0]?.id).toBe(
      "2",
    );
    expect(
      cache.snapshot(["/repo"])[0]?.branchPRs?.feature?.value,
    ).toHaveLength(1);
    expect(branchReads).toBe(1);
    branchAnswer = failed;
    now = 60_001;
    await cache.refresh(["/repo"]);
    expect(cache.snapshot(["/repo"])[0]?.branchPRs?.feature?.stale).toBe(true);
    expect(
      cache.snapshot(["/repo"])[0]?.branchPRs?.feature?.value,
    ).toHaveLength(1);
    branchAnswer = { ok: true, value: [] };
    now += 60_001;
    await cache.refresh(["/repo"]);
    expect(cache.snapshot(["/repo"])[0]?.branchPRs?.feature).toEqual({
      value: [],
      updatedAt: now,
      stale: false,
    });
  });
  it("does not trust a total nobody has refreshed to vouch for a full list", async () => {
    let now = 0;
    let branchReads = 0;
    const cache = new RepoFactsCache({
      now: () => now,
      associate: async (_root, _branch, prs) => ({ ok: true, value: prs }),
      upstream: async (_root, branch) => branch,
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => localRepo,
      prs: async () => ({
        ok: true,
        value: Array.from({ length: 50 }, (_, i) => ({ ...pr, number: i + 1 })),
      }),
      issues: async () => failed,
      counts: async () => ({ ok: true, value: { prs: 50, issues: 0 } }),
      branchPRs: async () => {
        branchReads++;
        return { ok: true, value: [{ ...pr, number: 99 }] };
      },
    });
    // The total says the 50 listed are all of them.
    await cache.refresh(["/repo"], false, { counts: true });
    expect(branchReads).toBe(0);
    // An hour later, with the counts off screen, there may be a 51st.
    now += 3_600_000;
    await cache.refresh(["/repo"]);
    expect(branchReads).toBe(1);
    expect(
      cache.snapshot(["/repo"])[0]?.branchPRs?.feature?.value.map((p) => p.id),
    ).toEqual(["99"]);
  });
  it("finds a capped branch's PR under its own name when it tracks main", async () => {
    const queried: string[] = [];
    const trackingMain: GitRun = async (cwd, args) =>
      args[0] === "config" && args[args.length - 1]?.endsWith(".merge")
        ? { exitCode: 0, stderr: "", stdout: "refs/heads/main\n" }
        : args[0] === "rev-parse"
          ? { exitCode: 0, stderr: "", stdout: "abc\n" }
          : identityGit("feature")(cwd, args);
    const cache = new RepoFactsCache({
      associate: (root, branch, prs) =>
        associatedBranchPRs(root, branch, prs, trackingMain),
      upstream: async () => "main",
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => localRepo,
      prs: async () => ({
        ok: true,
        value: Array.from({ length: 50 }, (_, i) => ({
          ...pr,
          number: i + 100,
          headRefName: "other",
          headRefOid: "other",
        })),
      }),
      issues: async () => failed,
      branchPRs: async (_root, branch) => {
        queried.push(branch);
        return { ok: true, value: branch === "feature" ? [pr] : [] };
      },
    });
    await cache.refresh(["/repo"]);
    expect(queried.sort()).toEqual(["feature", "main"]);
    expect(
      cache.snapshot(["/repo"])[0]?.branchPRs?.feature?.value.map((p) => p.id),
    ).toEqual(["2"]);
  });
  it("never badges or queries the default branch of a capped repo", async () => {
    const queried: string[] = [];
    let trunk: SourceResult<string> = { ok: true, value: "trunk" };
    let now = 0;
    const cache = new RepoFactsCache({
      now: () => now,
      // Every PR would match, so only the default-branch rule can hold one back.
      associate: async (_root, _branch, prs) => ({ ok: true, value: prs }),
      upstream: async () => "trunk",
      defaultBranch: async () => trunk,
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => ({
        ...repo,
        worktrees: [
          { path: "/repo", branch: "trunk", isMain: true },
          { path: "/repo-feature", branch: "feature", isMain: false },
        ],
      }),
      prs: async () => ({
        ok: true,
        value: Array.from({ length: 50 }, (_, i) => ({ ...pr, number: i + 1 })),
      }),
      issues: async () => failed,
      branchPRs: async (_root, branch) => {
        queried.push(branch);
        return { ok: true, value: [pr] };
      },
    });
    await cache.refresh(["/repo"]);
    const facts = () => cache.snapshot(["/repo"])[0]?.branchPRs;
    // `feature` tracks trunk, and is still only asked about by its own name.
    expect(queried).toEqual(["feature"]);
    expect(facts()?.trunk).toEqual({ value: [], updatedAt: 0, stale: false });
    expect(facts()?.feature?.value.map((p) => p.id)).toEqual(["2"]);

    // Unknown is not "none": nothing is queried that might be the default.
    trunk = failed;
    now = 60_001;
    await cache.refresh(["/repo"]);
    expect(queried).toEqual(["feature"]);
    expect(facts()?.feature?.stale).toBe(true);
    expect(facts()?.feature?.value.map((p) => p.id)).toEqual(["2"]);
  });
  it("badges no default branch from a complete list either", async () => {
    const cache = new RepoFactsCache({
      associate: async (_root, _branch, prs) => ({ ok: true, value: prs }),
      defaultBranch: async () => ({ ok: true, value: "feature" }),
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => localRepo,
      prs: async () => ({ ok: true, value: [pr] }),
      issues: async () => failed,
    });
    await cache.refresh(["/repo"]);
    expect(cache.snapshot(["/repo"])[0]?.branchPRs?.feature?.value).toEqual([]);
  });
  for (const name of ["constructor", "toString", "__proto__"]) {
    it(`does not fabricate stale facts for an unanswered ${name} branch`, async () => {
      const local = {
        ...localRepo,
        worktrees: [
          localRepo.worktrees[0]!,
          { ...localRepo.worktrees[0]!, branch: name },
        ],
      };
      const cache = new RepoFactsCache({
        associate: (root, branch, prs) =>
          associatedBranchPRs(root, branch, prs, identityGit(branch)),
        roots: async () => ["/repo"],
        headerPR: async () => true,
        local: async () => local,
        prs: async () => ({
          ok: true,
          value: Array.from({ length: 50 }, () => pr),
        }),
        issues: async () => failed,
        branchPRs: async (_root, branch) =>
          branch === name ? failed : { ok: true, value: [pr] },
      });
      await cache.refresh(["/repo"]);
      const branches = cache.snapshot(["/repo"])[0]!.branchPRs!;
      expect(Object.hasOwn(branches, "feature")).toBe(true);
      expect(Object.hasOwn(branches, name)).toBe(false);
    });
  }
  it("leaves branch facts absent when GitHub has never answered", async () => {
    const cache = new RepoFactsCache({
      associate: (root, branch, prs) =>
        associatedBranchPRs(root, branch, prs, identityGit(branch)),
      roots: async () => ["/repo"],
      headerPR: async () => true,
      local: async () => localRepo,
      prs: async () => failed,
      issues: async () => failed,
    });
    await cache.refresh(["/repo"]);
    expect(cache.snapshot(["/repo"])[0]?.branchPRs).toBeUndefined();
  });
});
