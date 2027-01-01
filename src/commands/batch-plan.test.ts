import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_AGENTS } from "../lib/agents";
import type { GhRun } from "../daemon/gh-spawn-source";
import { runGit } from "../daemon/worktree-git";
import {
  expandBatch,
  parseList,
  parseVar,
  planBatch,
  renderTemplate,
  type BatchSpec,
  type PlanDeps,
} from "./batch-plan";
import { renderPlan } from "./batch";

function spec(overrides: Partial<BatchSpec> = {}): BatchSpec {
  return {
    agents: ["claude"],
    issues: [],
    prs: [],
    vars: [],
    cwd: "/repo",
    ...overrides,
  };
}

function errorsOf(result: { ok: boolean; errors?: string[] }): string {
  expect(result.ok).toBe(false);
  return (result.errors ?? []).join("\n");
}

describe("parseVar / parseList", () => {
  it("splits a key from its comma-separated values", () => {
    expect(parseVar("topic=auth, billing")).toEqual({
      key: "topic",
      values: ["auth", "billing"],
    });
    expect(parseVar("expr=a=b").values).toEqual(["a=b"]);
  });

  it("refuses what would spawn an agent nobody meant to", () => {
    expect(() => parseList("a,,b")).toThrow("Empty value");
    expect(() => parseList("")).toThrow("Empty value");
    expect(() => parseList("a,b,a")).toThrow("'a' is listed twice");
  });

  it("refuses a malformed or reserved key", () => {
    expect(() => parseVar("topic")).toThrow("Expected key=value");
    expect(() => parseVar("a b=c")).toThrow("Expected key=value");
    for (const key of ["agent", "issue", "pr"]) {
      expect(() => parseVar(`${key}=1`)).toThrow("already a variable");
    }
  });
});

describe("renderTemplate", () => {
  it("fills known names and leaves other braces alone", () => {
    expect(
      renderTemplate('{a} {"json": {}} { a } {{a}} {{"x": {"y": 1}}}', {
        a: "1",
      }),
    ).toBe('1 {"json": {}} { a } {a} {{"x": {"y": 1}}}');
  });

  it("never expands a value that looks like a variable", () => {
    expect(renderTemplate("{a}{b}", { a: "{b}", b: "x" })).toBe("{b}x");
  });
});

describe("expandBatch", () => {
  it("multiplies every axis and fills in both templates", () => {
    const result = expandBatch(
      spec({
        agents: ["claude", "codex"],
        vars: [
          { key: "topic", values: ["auth", "api"] },
          { key: "try", values: ["1", "2"] },
        ],
        prompt: "{agent}: fix {topic}",
        worktree: "{agent}-{topic}-{try}",
      }),
    );
    if (!result.ok) throw new Error(result.errors.join());
    expect(result.value.map((u) => u.worktree)).toEqual([
      "claude-auth-1",
      "claude-auth-2",
      "claude-api-1",
      "claude-api-2",
      "codex-auth-1",
      "codex-auth-2",
      "codex-api-1",
      "codex-api-2",
    ]);
    expect(result.value[4]).toMatchObject({
      index: 5,
      agent: "codex",
      prompt: "codex: fix auth",
    });
  });

  it("offers {issue} and {pr} only with their axis", () => {
    const issue = expandBatch(spec({ issues: [7], prompt: "do {issue}" }));
    expect(issue.ok && issue.value[0].prompt).toBe("do 7");
    expect(
      errorsOf(expandBatch(spec({ issues: [7], prompt: "do {pr}" }))),
    ).toContain("Unknown variable {pr} in --prompt (known: agent, issue)");
  });

  it("names every unknown variable, in both templates", () => {
    const errors = errorsOf(
      expandBatch(spec({ prompt: "{topc} {{fine}}", worktree: "{nope}" })),
    );
    expect(errors).toContain("{topc} in --prompt");
    expect(errors).toContain("{nope} in --worktree");
    expect(errors).not.toContain("Unknown variable {fine}");
  });

  it("refuses contradictions between flags", () => {
    expect(errorsOf(expandBatch(spec({ issues: [1], prs: [2] })))).toContain(
      "--issue and --pr cannot be used together",
    );
    expect(
      errorsOf(expandBatch(spec({ issues: [1], worktree: "x" }))),
    ).toContain("--issue cannot be used with --worktree");
    expect(errorsOf(expandBatch(spec({ prs: [1], base: "dev" })))).toContain(
      "--base cannot be used with --pr",
    );
    expect(errorsOf(expandBatch(spec({ prompt: "x" })))).toContain(
      "needs a worktree per unit",
    );
    expect(
      errorsOf(
        expandBatch(
          spec({
            worktree: "{a}",
            vars: [
              { key: "a", values: ["1"] },
              { key: "a", values: ["2"] },
            ],
          }),
        ),
      ),
    ).toContain("--var a is given twice");
  });
});

describe("planBatch", () => {
  let root: string;
  let repo: string;

  async function git(...args: string[]): Promise<void> {
    const res = await runGit(repo, args);
    if (res.exitCode !== 0) throw new Error(res.stderr);
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ccmux-batch-plan-")));
    repo = join(root, "repo");
    mkdirSync(repo);
    await git("init", "--initial-branch=main");
    await git("config", "user.email", "test@example.com");
    await git("config", "user.name", "Test");
    await git("config", "commit.gpgsign", "false");
    writeFileSync(join(repo, "a.txt"), "a\n");
    await git("add", "a.txt");
    await git("commit", "-m", "init");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const ghCalls: string[] = [];
  /** Issues and PRs under 900 exist; PR branches are `head-<n>`, apart from
   *  81 and 82, which share one. */
  const gh: GhRun = async (_cwd, args) => {
    ghCalls.push(args.slice(0, 3).join(" "));
    const number = Number(args[2]);
    if (number >= 900) {
      return { exitCode: 1, stdout: "", stderr: `no such number ${number}` };
    }
    const shared = {
      number,
      title: `Title ${number}`,
      url: `https://github.com/o/r/${args[0]}/${number}`,
      state: "OPEN",
    };
    return {
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify(
        args[0] === "issue"
          ? shared
          : {
              ...shared,
              headRefName: number > 80 ? "shared" : `head-${number}`,
              baseRefName: "main",
              isCrossRepository: false,
            },
      ),
    };
  };

  function plan(overrides: Partial<BatchSpec>, deps: Partial<PlanDeps> = {}) {
    ghCalls.length = 0;
    return planBatch(spec({ cwd: repo, ...overrides }), {
      agents: BUILTIN_AGENTS,
      gh,
      which: (command) => (command === "gemini" ? null : `/bin/${command}`),
      ...deps,
    });
  }

  async function planned(overrides: Partial<BatchSpec>) {
    const result = await plan(overrides);
    if (!result.ok) throw new Error(result.errors.join("\n"));
    return result.value;
  }

  it("names worktrees the way the daemon will, and creates nothing", async () => {
    const units = await planned({
      worktree: "{t}",
      prompt: "x",
      vars: [{ key: "t", values: ["Fix Auth!", "api"] }],
    });
    expect(units.map((u) => [u.worktreeName, u.branch])).toEqual([
      ["fix-auth", "fix-auth"],
      ["api", "api"],
    ]);
    expect(existsSync(join(repo, ".claude"))).toBe(false);
  });

  it("refuses names that only the daemon's slug makes equal", async () => {
    const errors = errorsOf(
      await plan({
        worktree: "{t}",
        vars: [{ key: "t", values: ["Fix A", "fix-a"] }],
      }),
    );
    expect(errors).toContain("Units 1 (claude t=Fix A), 2 (claude t=fix-a)");
    expect(errors).toContain("branch 'fix-a'");
  });

  it("refuses names equal up to the slug cap", async () => {
    const long = "a".repeat(200);
    expect(
      errorsOf(
        await plan({
          worktree: "{t}",
          vars: [{ key: "t", values: [`${long}1`, `${long}2`] }],
        }),
      ),
    ).toContain("would share");
  });

  it("refuses an axis missing from --worktree", async () => {
    expect(
      errorsOf(await plan({ agents: ["claude", "codex"], worktree: "same" })),
    ).toContain("would share branch 'same', putting 2 agents in one checkout");
  });

  it("refuses two agents on one PR, and two PRs on one branch", async () => {
    expect(
      errorsOf(await plan({ agents: ["claude", "codex"], prs: [5] })),
    ).toContain("would share branch 'head-5'");
    expect(errorsOf(await plan({ prs: [81, 82] }))).toContain(
      "would share branch 'shared'",
    );
  });

  // The daemon reopens an issue's worktree rather than numbering a second.
  it("refuses two agents on one issue", async () => {
    expect(
      errorsOf(await plan({ agents: ["claude", "codex"], issues: [5] })),
    ).toContain("would share issue #5");
  });

  it("lets a bare --worktree share a name, since the daemon numbers it", async () => {
    const units = await planned({
      agents: ["claude", "codex"],
      worktree: true,
      prompt: "fix the bug now",
    });
    expect(units.map((u) => [u.worktreeName, u.derivedName])).toEqual([
      ["fix-the-bug", true],
      ["fix-the-bug", true],
    ]);
  });

  it("looks each issue up once and shows the seeded prompt", async () => {
    const units = await planned({ issues: [3, 4], prompt: "Fix #{issue}." });
    expect(ghCalls.sort()).toEqual(["issue view 3", "issue view 4"]);
    expect(units[0]).toMatchObject({
      worktreeName: "issue-3-title-3",
      prompt: "Fix #3.",
      fullPrompt:
        "Issue #3: Title 3\nhttps://github.com/o/r/issue/3\n\nFix #3.",
    });
  });

  it("says which existing worktree a unit reopens", async () => {
    await git("worktree", "add", "-b", "api", join(root, "elsewhere"));
    const [unit] = await planned({ worktree: "api" });
    expect(unit.reuses).toBe(join(root, "elsewhere"));
  });

  it("says when a PR opens the main checkout", async () => {
    await git("checkout", "-b", "head-5");
    const units = await planned({ prs: [5] });
    expect(units[0]).toMatchObject({ reuses: repo, reusesMain: true });
    expect(renderPlan(units)).toContain(`${repo} (exists, main checkout)`);
  });

  // The daemon refuses it, after earlier units have been spawned.
  it("refuses a PR whose local branch does not track it", async () => {
    await git("branch", "head-5");
    expect(errorsOf(await plan({ prs: [5] }))).toContain(
      "'head-5' already exists and is not set up to track PR #5",
    );
  });

  it("refuses a name checked out in the main checkout", async () => {
    expect(errorsOf(await plan({ worktree: "main" }))).toContain(
      "checked out in the main checkout",
    );
  });

  it("reports every lookup and agent problem at once", async () => {
    const errors = errorsOf(
      await plan({ agents: ["claud", "gemini"], issues: [901, 3, 902] }),
    );
    expect(errors).toContain("Unknown agent: claud");
    expect(errors).toContain("gemini is not on PATH");
    expect(errors.indexOf("no such number 901")).toBeLessThan(
      errors.indexOf("no such number 902"),
    );
  });

  it("refuses a prompt, base or directory the spawn would", async () => {
    const at = { worktree: "x" };
    expect(errorsOf(await plan({ ...at, prompt: " " }))).toContain(
      "must not be empty",
    );
    expect(errorsOf(await plan({ ...at, base: "nope" }))).toContain(
      "Base ref not found: nope",
    );
    expect(errorsOf(await plan({ ...at, cwd: root }))).toContain(
      "Not inside a git repository",
    );
    expect(errorsOf(await plan({ ...at, cwd: join(root, "no") }))).toContain(
      "Directory does not exist",
    );
    expect(
      errorsOf(
        await plan({ worktree: "{v}", vars: [{ key: "v", values: ["!!"] }] }),
      ),
    ).toContain("no usable characters");
  });
});
