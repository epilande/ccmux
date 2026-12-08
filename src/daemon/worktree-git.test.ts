import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isMergedInto,
  parseUpstreamTrack,
  readRepoPlacement,
  readUpstreamStates,
  resolvePhysicalPath,
  runGit,
  type GitResult,
  type GitRun,
} from "./worktree-git";

/**
 * Upstream tracking, which the Worktrees panel reads for ahead/behind and the
 * prune scan reads for `[gone]`.
 *
 * The end-to-end case at the bottom drives REAL git against throwaway repos
 * under the OS temp dir, because the parse below is an assumption about
 * git's output format and only git can confirm it.
 */

let root: string;

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await runGit(cwd, args);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
  }
  return res.stdout.trim();
}

async function makeClone(name: string, remote: string): Promise<string> {
  const path = join(root, name);
  await git(root, ["clone", remote, path]);
  await git(path, ["config", "user.email", "test@example.com"]);
  await git(path, ["config", "user.name", "Test"]);
  return path;
}

async function commit(repo: string, file: string): Promise<void> {
  writeFileSync(join(repo, file), `${file}\n`);
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-m", file]);
}

/** A `GitRun` that answers one canned `for-each-ref` result. */
function stubGit(stdout: string, exitCode = 0): GitRun {
  return async (): Promise<GitResult> => ({ exitCode, stdout, stderr: "" });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccmux-worktree-git-test-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("runGit deadlines", () => {
  it.each([false, true])(
    "bounds hung reads even if the process exited: %s",
    async (exited) => {
      const kill = mock(() => {});
      const output = new ReadableStream<Uint8Array>();
      const error = new ReadableStream<Uint8Array>();
      const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({
        stdout: output,
        stderr: error,
        exited: exited ? Promise.resolve(0) : new Promise<number>(() => {}),
        kill,
      })) as unknown as typeof Bun.spawn);
      try {
        expect(
          await runGit(root, ["worktree", "list", "--porcelain"], 10),
        ).toEqual({
          exitCode: 124,
          stdout: "",
          stderr: "git timed out after 10ms",
          timedOut: true,
        });
        expect(kill).toHaveBeenCalledWith("SIGKILL");
      } finally {
        spawn.mockRestore();
      }
      // A later call is independent of the timed-out read.
      expect((await runGit(root, ["--version"])).exitCode).toBe(0);
    },
  );
});

/**
 * A bounded read may be killed at its deadline, so it must not take git's
 * optional locks: `git status` refreshes and rewrites the index by default,
 * and a kill in the middle of that leaves `index.lock` behind, blocking the
 * user's next commit.
 */
describe("bounded git reads", () => {
  it("do not rewrite the index", async () => {
    const repo = join(root, "repo");
    await git(root, ["init", "-q", repo]);
    writeFileSync(join(repo, "a.txt"), "a\n");
    await git(repo, ["add", "a.txt"]);
    await git(repo, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qm",
      "a",
    ]);
    // Same content, different stat: status has an index entry to refresh.
    utimesSync(join(repo, "a.txt"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    const index = join(repo, ".git", "index");
    const before = statSync(index).ino;

    const res = await runGit(repo, ["status", "--porcelain"], 10_000);

    expect(res.exitCode).toBe(0);
    expect(statSync(index).ino).toBe(before);
  });
});

describe("parseUpstreamTrack", () => {
  it("reads ahead on its own", () => {
    expect(parseUpstreamTrack("[ahead 2]")).toEqual({
      gone: false,
      ahead: 2,
      behind: 0,
    });
  });

  it("reads behind on its own", () => {
    expect(parseUpstreamTrack("[behind 3]")).toEqual({
      gone: false,
      ahead: 0,
      behind: 3,
    });
  });

  it("reads both from a diverged branch", () => {
    expect(parseUpstreamTrack("[ahead 2, behind 3]")).toEqual({
      gone: false,
      ahead: 2,
      behind: 3,
    });
  });

  // A gone upstream carries no counts, and reporting the two zeros as "in
  // sync" would be the wrong reading of them.
  it("reads gone, with no counts", () => {
    expect(parseUpstreamTrack("[gone]")).toEqual({
      gone: true,
      ahead: 0,
      behind: 0,
    });
  });

  it("reads an empty track as in sync", () => {
    expect(parseUpstreamTrack("")).toEqual({
      gone: false,
      ahead: 0,
      behind: 0,
    });
  });
});

describe("readUpstreamStates", () => {
  it("maps every branch's upstream, counts and gone flag", async () => {
    const states = await readUpstreamStates(
      "/repo",
      stubGit(
        [
          "main\torigin/main\t",
          "feat/ahead\torigin/feat/ahead\t[ahead 2]",
          "feat/both\torigin/feat/both\t[ahead 1, behind 4]",
          "feat/gone\torigin/feat/gone\t[gone]",
          "feat/local\t\t",
          "",
        ].join("\n"),
      ),
    );

    expect(states.get("main")).toEqual({
      upstream: "origin/main",
      gone: false,
      ahead: 0,
      behind: 0,
    });
    expect(states.get("feat/ahead")).toEqual({
      upstream: "origin/feat/ahead",
      gone: false,
      ahead: 2,
      behind: 0,
    });
    expect(states.get("feat/both")).toEqual({
      upstream: "origin/feat/both",
      gone: false,
      ahead: 1,
      behind: 4,
    });
    expect(states.get("feat/gone")).toEqual({
      upstream: "origin/feat/gone",
      gone: true,
      ahead: 0,
      behind: 0,
    });
  });

  // A purely local branch has no upstream to have lost, so it is never gone.
  it("reports a branch with no upstream as not gone", async () => {
    const states = await readUpstreamStates(
      "/repo",
      stubGit("feat/local\t\t\n"),
    );
    expect(states.get("feat/local")).toEqual({
      upstream: null,
      gone: false,
      ahead: 0,
      behind: 0,
    });
  });

  it("returns nothing when for-each-ref fails", async () => {
    const states = await readUpstreamStates("/repo", stubGit("", 128));
    expect(states.size).toBe(0);
  });

  // Pins the assumption the parse rests on: this IS what git prints for a
  // branch that has commits of its own and commits waiting upstream.
  it("reports real ahead and behind counts from git", async () => {
    const remote = join(root, "remote.git");
    await mkdir(root, { recursive: true });
    await git(root, ["init", "--bare", "--initial-branch=main", remote]);

    const seed = await makeClone("seed", remote);
    await commit(seed, "README.md");
    await git(seed, ["push", "-u", "origin", "main"]);

    const mine = await makeClone("mine", remote);
    // Someone else moves the branch on: two commits this checkout lacks.
    await commit(seed, "theirs-1.txt");
    await commit(seed, "theirs-2.txt");
    await git(seed, ["push"]);
    // And one of my own that is not pushed.
    await commit(mine, "mine.txt");
    await git(mine, ["fetch"]);

    const states = await readUpstreamStates(mine);

    expect(states.get("main")).toEqual({
      upstream: "origin/main",
      gone: false,
      ahead: 1,
      behind: 2,
    });
  });
});

/**
 * Where a directory physically is, which is what the prune gate places a
 * session by. These run against the real filesystem, since the cases are
 * about what `realpath` can and cannot see.
 */
describe("resolvePhysicalPath", () => {
  it("resolves an existing path through its symlinks", async () => {
    const real = join(root, "real");
    mkdirSync(real);
    symlinkSync(real, join(root, "alias"));

    expect(await resolvePhysicalPath(join(root, "alias"), 1_000)).toEqual({
      known: true,
      path: realpathSync(real),
    });
  });

  it("places a deleted directory by the part of it that still exists", async () => {
    const real = join(root, "real");
    mkdirSync(real);
    symlinkSync(real, join(root, "alias"));

    expect(
      await resolvePhysicalPath(join(root, "alias", "build", "out"), 1_000),
    ).toEqual({
      known: true,
      path: join(realpathSync(real), "build", "out"),
    });
  });

  it("follows a dangling link to where its target was", async () => {
    const real = join(root, "real");
    mkdirSync(real);
    symlinkSync(join(real, "gone"), join(root, "dangling"));

    expect(
      await resolvePhysicalPath(join(root, "dangling", "deeper"), 1_000),
    ).toEqual({
      known: true,
      path: join(realpathSync(real), "gone", "deeper"),
    });
  });

  /**
   * A relative link is read against the directory it physically sits in,
   * never the spelling that led to it. Here the link is reached through
   * `alias -> wt/subdir`, so its `..` is `wt`, not `alias`'s parent. Taken
   * lexically, the agent lands outside the worktree it is still inside.
   */
  describe("a relative link reached through another link", () => {
    function layout(): { wt: string; cwd: string } {
      const wt = join(root, "wt");
      mkdirSync(join(wt, "subdir"), { recursive: true });
      mkdirSync(join(wt, "deleted"));
      symlinkSync("../deleted", join(wt, "subdir", "link"));
      symlinkSync(join(wt, "subdir"), join(root, "alias"));
      return { wt, cwd: join(root, "alias", "link", "deeper") };
    }

    // A control: realpath answers this one whole.
    it("places it inside the worktree while the target exists", async () => {
      const { wt, cwd } = layout();

      expect(await resolvePhysicalPath(cwd, 1_000)).toEqual({
        known: true,
        path: join(realpathSync(wt), "deleted", "deeper"),
      });
    });

    it("still places it inside the worktree once the target is deleted", async () => {
      const { wt, cwd } = layout();
      rmSync(join(wt, "deleted"), { recursive: true });

      expect(await resolvePhysicalPath(cwd, 1_000)).toEqual({
        known: true,
        path: join(realpathSync(wt), "deleted", "deeper"),
      });
    });
  });

  // `..` is only meaningful against a directory that exists: past a missing
  // one, nothing says where it leads.
  it("cannot place a path that climbs out of a missing directory", async () => {
    const wt = join(root, "wt");
    mkdirSync(wt);

    // Spelled out: `join` would collapse the `..` before it got here.
    const at = await resolvePhysicalPath(`${wt}/gone/../x`, 1_000);

    expect(at.known).toBe(false);
  });

  // tmux's own spelling of a deleted cwd, a plain missing component.
  it("places tmux's `(deleted)` spelling by the directory that holds it", async () => {
    const wt = join(root, "wt");
    mkdirSync(wt);

    expect(
      await resolvePhysicalPath(join(wt, "build (deleted)"), 1_000),
    ).toEqual({ known: true, path: join(realpathSync(wt), "build (deleted)") });
  });

  it("cannot place a path through a symlink loop", async () => {
    const loop = join(root, "loop");
    symlinkSync(loop, loop);

    const at = await resolvePhysicalPath(join(loop, "inside"), 1_000);

    expect(at.known).toBe(false);
  });

  it("cannot place a relative path", async () => {
    expect((await resolvePhysicalPath("some/dir", 1_000)).known).toBe(false);
  });
});

/** Which repository a directory is in, as git says it, never guessed. */
describe("readRepoPlacement", () => {
  it("names the repository's common git dir", async () => {
    const repo = join(root, "repo");
    await git(root, ["init", "-q", repo]);

    expect(await readRepoPlacement(repo, runGit)).toEqual({
      kind: "repo",
      commonDir: join(realpathSync(repo), ".git"),
    });
  });

  it("is outside only on git's own word", async () => {
    // Under the OS temp dir, which is in no repository.
    const plain = join(root, "plain");
    mkdirSync(plain);

    // Bounded, as the daemon runs it: that pins the C locale the match
    // depends on.
    expect(
      await readRepoPlacement(plain, (cwd, args) => runGit(cwd, args, 10_000)),
    ).toEqual({ kind: "outside" });
  });

  it("is unknown for a directory git cannot enter", async () => {
    const placement = await readRepoPlacement(join(root, "missing"), runGit);

    expect(placement.kind).toBe("unknown");
  });

  // git says "cannot change to '<path>'" for a directory it cannot enter,
  // and the path is the caller's: one that happens to contain the phrase
  // git uses for "outside any repository" must not read as that answer.
  it("is unknown for a deleted directory whose path contains git's outside-repo phrase", async () => {
    const parent = join(root, "not a git repository");
    mkdirSync(parent);

    const placement = await readRepoPlacement(join(parent, "gone"), runGit);

    expect(placement.kind).toBe("unknown");
  });

  it("is unknown when git timed out, whatever it exited with", async () => {
    const placement = await readRepoPlacement(root, async () => ({
      exitCode: 124,
      stdout: "",
      stderr: "git timed out after 10ms",
      timedOut: true,
    }));

    expect(placement).toEqual({
      kind: "unknown",
      reason: "git timed out after 10ms",
    });
  });
});

describe("isMergedInto", () => {
  // The tips are what tell a brand-new worktree (its branch sitting on the
  // base tip) from a merged one. Without them, ancestry alone says "merged"
  // for both, so a failed read must not fall through to it.
  it("says not merged when the branch tips cannot be read", async () => {
    const git: GitRun = async (_cwd, args) =>
      args[0] === "rev-parse"
        ? { exitCode: 124, stdout: "", stderr: "timed out", timedOut: true }
        : { exitCode: 0, stdout: "", stderr: "" };

    expect(await isMergedInto(root, "feat", ["main"], git)).toBe(false);
  });
});
