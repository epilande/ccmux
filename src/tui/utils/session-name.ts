import type { EnrichedSession } from "../../types";

/** Last path segment of an absolute path; null for a null/empty path. */
export function pathTail(path: string | null | undefined): string | null {
  if (!path) return null;
  return path.split("/").filter(Boolean).at(-1) ?? null;
}

/**
 * The repo a worktree row belongs to, for the `<repo>/<worktree>` label.
 * Null for anything that isn't a worktree, for the case where the two
 * segments would read the same (a worktree directory named after its repo),
 * where the plain path parts say more, and for a worktree whose
 * `mainRepoRoot` the daemon couldn't resolve (a worktree of a bare repo).
 *
 * Sourced from `mainRepoRoot` only (git's own answer, via the daemon), with
 * no `project` fallback: `project` is a cwd basename in exactly the cases
 * where `mainRepoRoot` is null, so falling back to it would fabricate a
 * `<repo>/<worktree>` label out of a directory name that isn't a repo.
 */
export function worktreeRepoName(
  session: EnrichedSession,
  worktreeName: string,
): string | null {
  if (!session.isWorktree) return null;
  const repo = pathTail(session.mainRepoRoot);
  if (!repo || repo === worktreeName) return null;
  return repo;
}

/**
 * What the preview header, the focused footer and a Lost pin call a session:
 * `<repo>/<worktree>` for a worktree, as its row spells it, else the project
 * alone, so a name never doubles. A main checkout goes by its repo even from
 * a subdirectory, where the row shows the directory. Cut it with
 * `truncateMiddle`: losing either end would leave two repos' same-named
 * worktrees, or two worktrees of one repo, reading the same.
 */
export function sessionName(session: EnrichedSession): string {
  if (!session.isWorktree) return session.project;
  const worktree =
    pathTail(session.worktreeRoot) ??
    pathTail(session.paneCwd ?? session.cwd) ??
    session.project;
  const repo = worktreeRepoName(session, worktree);
  return repo ? `${repo}/${worktree}` : worktree;
}
