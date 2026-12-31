import { isAbsolute } from "node:path";
import {
  ghProblem,
  runGh,
  type GhRun,
  type SourceResult,
} from "./gh-spawn-source";
import { RepoAnswerCache } from "./repo-answer-cache";
import { runMetadataGit, type GitRun } from "./worktree-git";

const ORIGIN_PREFIX = "refs/remotes/origin/";

/** GitHub's answers, keyed by git common dir so linked worktrees share one. A
 *  default branch rarely moves, so a success is held far longer than a list's;
 *  a failure is held as long as one, so a refresh recovers both together. */
const askedCache = new RepoAnswerCache<string>({
  ttlMs: 60 * 60_000,
  failureTtlMs: 15_000,
});

/**
 * The name of the repo's default branch, whatever it is called.
 *
 * `origin/HEAD` answers without the network when it is recorded, which a clone
 * does. A repo made with `git init` and pushed may have none, so GitHub is
 * asked then. A failure means unknown: a caller must not read it as "not the
 * default branch".
 */
export async function defaultBranchOf(
  cwd: string,
  run: GhRun = runGh,
  git: GitRun = runMetadataGit,
): Promise<SourceResult<string>> {
  const head = await git(cwd, [
    "symbolic-ref",
    "--quiet",
    `${ORIGIN_PREFIX}HEAD`,
  ]);
  const ref = head.stdout.trim();
  if (head.exitCode === 0 && ref.startsWith(ORIGIN_PREFIX))
    return { ok: true, value: ref.slice(ORIGIN_PREFIX.length) };

  const common = await git(cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const commonDir = common.stdout.trim();
  // git before 2.31 echoes the path-format flag back and still exits 0, which
  // would file every repo under one key.
  if (common.exitCode !== 0 || !isAbsolute(commonDir))
    return { ok: false, error: "Cannot read the repository" };
  return askedCache.answer(commonDir, false, () => askGitHub(cwd, run));
}

async function askGitHub(
  cwd: string,
  run: GhRun,
): Promise<SourceResult<string>> {
  const result = await run(cwd, [
    "repo",
    "view",
    "--json",
    "defaultBranchRef",
    "--jq",
    ".defaultBranchRef.name",
  ]);
  const problem = ghProblem("repo view", result);
  if (problem) return { ok: false, error: problem };
  const name = result.stdout.trim();
  return name
    ? { ok: true, value: name }
    : { ok: false, error: "GitHub did not name a default branch" };
}
