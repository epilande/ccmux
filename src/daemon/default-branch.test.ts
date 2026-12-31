import { describe, expect, it } from "bun:test";
import { defaultBranchOf } from "./default-branch";
import type { GhRun } from "./gh-spawn-source";
import type { GitRun } from "./worktree-git";

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const failed = { exitCode: 1, stdout: "", stderr: "" };

/** `commonDir` keys the module's cache, so each test takes its own. */
const git =
  (commonDir: string, originHead?: string): GitRun =>
  async (_cwd, args) => {
    if (args[0] === "symbolic-ref")
      return originHead ? ok(`refs/remotes/origin/${originHead}\n`) : failed;
    return ok(`${commonDir}\n`);
  };

describe("defaultBranchOf", () => {
  it("reads origin/HEAD without asking GitHub", async () => {
    const run: GhRun = async () => {
      throw new Error("gh was asked");
    };
    expect(
      await defaultBranchOf("/a", run, git("/a/.git", "release/next")),
    ).toEqual({ ok: true, value: "release/next" });
  });

  it("asks GitHub once per repo when origin/HEAD is not recorded", async () => {
    let asked = 0;
    const run: GhRun = async () => {
      asked++;
      return ok("trunk\n");
    };
    const answers = await Promise.all([
      defaultBranchOf("/b", run, git("/b/.git")),
      defaultBranchOf("/b-worktree", run, git("/b/.git")),
    ]);
    expect(answers).toEqual([
      { ok: true, value: "trunk" },
      { ok: true, value: "trunk" },
    ]);
    expect(asked).toBe(1);
  });

  it("is unknown when an old git echoes the flag instead of a path", async () => {
    let asked = 0;
    const run: GhRun = async () => {
      asked++;
      return ok("trunk\n");
    };
    const answer = await defaultBranchOf(
      "/d",
      run,
      git("--path-format=absolute\n.git"),
    );
    expect(answer.ok).toBe(false);
    expect(asked).toBe(0);
  });

  it("is unknown, not absent, when neither can say", async () => {
    const answer = await defaultBranchOf(
      "/c",
      async () => failed,
      git("/c/.git"),
    );
    expect(answer.ok).toBe(false);
  });
});
