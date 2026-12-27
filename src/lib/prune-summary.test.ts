import { describe, expect, it } from "bun:test";
import { pruneHeadline, summarizePrune } from "./prune-summary";
import type {
  PruneOutcome,
  PruneRunResult,
  PruneStep,
} from "../daemon/worktree-prune";

const TRASH = "/repo/wt/.ccmux-trash-alpha-2026-01-01T00-00-00-000Z";

function outcome(overrides: Partial<PruneOutcome> = {}): PruneOutcome {
  return {
    path: "/repo/wt/alpha",
    repoRoot: "/repo",
    branch: "feat/alpha",
    reason: "pr-merged",
    removed: true,
    trashPath: TRASH,
    branchDeleted: true,
    panesClosed: [],
    steps: [
      { step: "deleting ignored", ok: true, detail: "1 ignored dir (dist/)" },
      { step: "move aside", ok: true, detail: `${TRASH} (deleted later)` },
      { step: "git worktree prune", ok: true, detail: "/repo" },
      { step: "delete branch", ok: true, detail: "feat/alpha (git branch -D)" },
    ],
    ...overrides,
  };
}

function refused(error: string, ...steps: PruneStep[]): PruneOutcome {
  return outcome({
    removed: false,
    trashPath: null,
    branchDeleted: false,
    error,
    steps,
  });
}

const failed = (step: string, detail: string): PruneStep => ({
  step,
  ok: false,
  detail,
});

const one = (o: PruneOutcome) => summarizePrune([o])[0]!;

function headline(...outcomes: PruneOutcome[]): string {
  const result: PruneRunResult = { outcomes, state: [], dryRun: false };
  return pruneHeadline(result);
}

describe("summarizePrune", () => {
  it("says a clean removal in one line, with no path or git command", () => {
    expect(one(outcome())).toEqual({
      state: "removed",
      name: "alpha",
      text: "removed with branch feat/alpha",
    });
    expect(one(outcome({ branchDeleted: false })).text).toBe("removed");
    expect(one(outcome({ branch: null, branchDeleted: false })).text).toBe(
      "removed",
    );
  });

  it("gives a mixed bulk run one line per worktree, in run order", () => {
    const lines = summarizePrune([
      outcome(),
      outcome({
        path: "/repo/wt/bravo",
        branch: "docs/typos",
        branchDeleted: false,
        steps: [
          failed(
            "delete branch",
            "docs/typos kept: error: the branch 'docs/typos' is not fully merged",
          ),
        ],
      }),
      {
        ...refused(
          "something is running in this worktree; nothing was deleted",
          failed(
            "refused",
            "%7 (nvim) is live in this directory (a bare shell would not have blocked it)",
          ),
        ),
        path: "/repo/wt/charlie",
      },
    ]);
    expect(lines.map((l) => `${l.state} ${l.name}: ${l.text}`)).toEqual([
      "removed alpha: removed with branch feat/alpha",
      "partial bravo: removed; branch docs/typos kept: not fully merged",
      "failed charlie: not removed: something is running in this worktree (%7 nvim)",
    ]);
  });

  it("names the repo only when the run spans several, or when asked", () => {
    const other = outcome({ repoRoot: "/code/other", path: "/wt/alpha" });
    expect(summarizePrune([outcome(), other]).map((l) => l.name)).toEqual([
      "repo/alpha",
      "other/alpha",
    ]);
    expect(summarizePrune([outcome()], true)[0]!.name).toBe("repo/alpha");
  });

  it("uses the path when two worktrees share a name", () => {
    const twin = outcome({ path: "/repo/other/alpha" });
    const third = outcome({ path: "/repo/wt/bravo" });
    expect(summarizePrune([outcome(), twin, third]).map((l) => l.name)).toEqual(
      ["/repo/wt/alpha", "/repo/other/alpha", "bravo"],
    );
  });

  it("reads the wording of a git older than 2.43", () => {
    const step = failed(
      "delete branch",
      "feat/alpha kept: error: The branch 'feat/alpha' is not fully merged.",
    );
    expect(one(outcome({ branchDeleted: false, steps: [step] })).text).toBe(
      "removed; branch feat/alpha kept: not fully merged",
    );
  });

  it("finishes the reason for a branch its upstream does not have yet", () => {
    const step = failed(
      "delete branch",
      "feat/alpha kept: warning: not deleting branch 'feat/alpha' that is not yet merged to",
    );
    expect(one(outcome({ branchDeleted: false, steps: [step] })).text).toBe(
      "removed; branch feat/alpha kept: not merged into its upstream",
    );
  });

  it("names every process that would not stop, and an unreadable status", () => {
    const stuck = (pid: number) =>
      failed("stop agent", `claude pid ${pid} did not exit`);
    expect(one(refused("stuck", stuck(4), stuck(5))).text).toBe(
      "not removed: stuck (claude pid 4, claude pid 5)",
    );
    const blind = failed("refused", "0 modified, 0 untracked appeared");
    expect(one(refused("became dirty", blind)).text).toBe(
      "not removed: became dirty (git status could not be read)",
    );
  });

  it("adds the counts and the process a refusal's error leaves out", () => {
    expect(
      one(
        refused(
          "has uncommitted or untracked changes and was not opted in",
          failed(
            "refused",
            "2 modified, 1 untracked; needs an explicit dirty opt-in",
          ),
        ),
      ).text,
    ).toBe(
      "not removed: has uncommitted or untracked changes and was not opted in (2 modified, 1 untracked)",
    );
    expect(
      one(
        refused(
          "its agent could not be stopped even after SIGKILL; nothing was deleted",
          failed(
            "stop agent",
            "claude pid 42 did not exit after SIGTERM or SIGKILL; this worktree will be refused",
          ),
          failed("refused", "a live process may still be writing"),
        ),
      ).text,
    ).toBe(
      "not removed: its agent could not be stopped even after SIGKILL (claude pid 42)",
    );
  });

  it("says when a refused removal had already ended the agent", () => {
    expect(
      one(
        refused(
          "became dirty after it was listed; nothing was deleted",
          { step: "stop agent", ok: true, detail: "claude pid 42 exited" },
          failed("refused", "0 modified, 1 untracked appeared since the scan"),
        ),
      ).text,
    ).toBe(
      "not removed: became dirty after it was listed (0 modified, 1 untracked); an agent was already stopped",
    );
  });

  it("trims the noise off filesystem and git errors, not their meaning", () => {
    expect(
      one(
        refused(
          `EACCES: permission denied, rename '/repo/wt/alpha' -> '${TRASH}' (nothing was deleted)`,
        ),
      ).text,
    ).toBe("not removed: EACCES: permission denied");
    expect(
      one(
        refused(
          "EACCES: permission denied, rename '/o'brien/a' -> '/o'brien/b'",
        ),
      ).text,
    ).toBe("not removed: EACCES: permission denied");
    // Half a tree is not an intact one, so this part is never trimmed.
    expect(
      one(
        refused(
          "EBUSY: resource busy or locked, unlink '/repo/wt/alpha/a' (the directory still exists but its contents may be partially deleted)",
        ),
      ).text,
    ).toBe(
      "not removed: EBUSY: resource busy or locked (the directory still exists but its contents may be partially deleted)",
    );
  });

  it("falls back to the failed step, then says there was no reason", () => {
    const silent = outcome({
      removed: false,
      steps: [failed("remove worktree", "fatal: it is locked\nhint: unlock")],
    });
    expect(one(silent).text).toBe("not removed: it is locked");
    expect(one({ ...silent, steps: [] }).text).toBe(
      "not removed: no reason was reported",
    );
  });

  it("keeps the path of a copy that could not be deleted", () => {
    const line = one(
      outcome({
        steps: [
          failed(
            "delete trash",
            `${TRASH} still exists: EACCES: permission denied, rmdir '${TRASH}/x'`,
          ),
        ],
      }),
    );
    expect(line.state).toBe("partial");
    expect(line.text).toBe(
      `removed with branch feat/alpha; files left in ${TRASH} (EACCES: permission denied)`,
    );
  });

  it("explains every other step that can fail around a removal", () => {
    const text = (step: string, detail: string) =>
      one(outcome({ branchDeleted: false, steps: [failed(step, detail)] }))
        .text;
    expect(
      text(
        "live-pane check skipped",
        "tmux could not be listed (no server); removal proceeded unchecked",
      ),
    ).toBe(
      "removed; running panes were not checked: tmux could not be listed (no server)",
    );
    expect(text("close pane", "main:2.1")).toBe(
      "removed; pane main:2.1 could not be closed",
    );
    expect(text("move aside", "EXDEV: cross-device link")).toBe(
      "removed; deleted in place, could not be moved aside (EXDEV: cross-device link)",
    );
    expect(text("git worktree prune", "fatal: bad object\nmore")).toBe(
      "removed; git worktree prune failed: bad object",
    );
  });
});

describe("pruneHeadline", () => {
  it("counts what went, and out of how many when some did not", () => {
    expect(headline(outcome())).toBe("Removed 1 worktree");
    expect(headline(outcome(), outcome())).toBe("Removed 2 worktrees");
    expect(headline(outcome(), refused("busy"))).toBe(
      "Removed 1 of 2 worktrees",
    );
    expect(headline(refused("busy"))).toBe("Removed 0 of 1 worktree");
    expect(headline()).toBe("No worktrees were removed");
  });
});
