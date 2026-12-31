import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

/**
 * `github.exclude`: the repos ccmux never asks GitHub about in the
 * background.
 *
 * Each entry is a path or a glob, matched against a repo's MAIN checkout
 * root, so one entry covers the repo and every worktree of it. Matching is
 * by path and never by remote or `owner/repo`: the point is a way out for
 * the repos `gh` cannot answer for (GitLab, Gitea, an unauthenticated GHE)
 * or should not be asked about (mirrors, archives), and reading a remote to
 * decide is itself the guess the setting exists to avoid.
 *
 * Globs are `Bun.Glob`'s: `*` stays inside one path segment and `**` crosses
 * them, so `~/work/*` is the repos directly under `~/work` and `~/work/**`
 * is every repo below it. A plain path is that one repo, not a prefix.
 */

/** What an excluded repo's lists and totals say in place of an answer. Also
 *  the `error` an older client shows, so it has to read as a sentence. */
export const GITHUB_EXCLUDED_MESSAGE = "Excluded by github.exclude";

/** The shape `ccmux config set` and its error text describe. */
export const GITHUB_EXCLUDE_SHAPE =
  "a JSON array of repo paths or globs, each absolute or starting with ~/ or **/";

export interface GithubExclude {
  /** Whether the repo with this main checkout root is excluded. */
  matches(mainRepoRoot: string | null | undefined): boolean;
  /** No usable entry: nothing can match. */
  empty: boolean;
  /** One line per part of the value that was ignored, empty when it is all
   *  usable. An ignored entry excludes nothing; the rest still apply. */
  problems: string[];
}

/** Excludes nothing. What an unset or unusable value compiles to. */
export const NO_GITHUB_EXCLUDE: GithubExclude = nothingExcluded([]);

function nothingExcluded(problems: string[]): GithubExclude {
  return { matches: () => false, empty: true, problems };
}

/**
 * Why `entry` cannot be an exclude entry, or null when it can.
 *
 * An entry that is neither absolute, home-relative, nor led by a `**`
 * segment could never match an absolute root, so it is refused rather than
 * kept as a line that silently does nothing.
 */
export function githubExcludeEntryProblem(entry: unknown): string | null {
  if (typeof entry !== "string") return "is not a string";
  if (!entry.trim()) return "is empty";
  if (/[\x00-\x1f\x7f]/.test(entry)) return "contains a control character";
  if (
    entry === "~" ||
    entry.startsWith("~/") ||
    entry.startsWith("**/") ||
    isAbsolute(entry)
  )
    return null;
  return "must be absolute or start with ~/ or **/";
}

/** Whether `value` is a usable `github.exclude` in full, for `config set`. */
export function isGithubExclude(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => githubExcludeEntryProblem(entry) === null)
  );
}

function stripTrailingSlashes(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

/**
 * `pattern` with its leading literal directories resolved through symlinks.
 *
 * A main checkout root comes from git already realpath'd, so an entry typed
 * through a symlink (`/home/me/...` where `/home` links to `/var/home`, or
 * macOS's `/tmp`) would never match as written. Only the segments ahead of
 * the first glob character can be resolved; the nearest ancestor that exists
 * is, and the rest is appended as typed.
 */
function physicalSpelling(
  pattern: string,
  realpath: (path: string) => string,
): string {
  const segments = pattern.split("/");
  const magic = segments.findIndex((segment) => /[*?[\]{}]/.test(segment));
  const literal = magic === -1 ? segments.length : magic;
  let ancestor = segments.slice(0, literal).join("/") || "/";
  let suffix = segments.slice(literal).join("/");
  for (;;) {
    try {
      const real = realpath(ancestor);
      return suffix ? join(real, suffix) : real;
    } catch {
      const parent = dirname(ancestor);
      if (parent === ancestor) return pattern;
      suffix = suffix ? join(basename(ancestor), suffix) : basename(ancestor);
      ancestor = parent;
    }
  }
}

export interface CompileGithubExcludeOptions {
  /** `~` expands to this. Pass the realpath'd home the roots are spelled
   *  with (`resolvedHomeDir`). */
  home: string;
  /** Injectable for tests; defaults to `realpathSync`. */
  realpath?: (path: string) => string;
}

/**
 * Compile a raw `github.exclude` value, as read from `ccmux.json`, into a
 * matcher. The value is unvalidated: a hand-edited file can hold anything.
 */
export function compileGithubExclude(
  value: unknown,
  options: CompileGithubExcludeOptions,
): GithubExclude {
  if (value === undefined || value === null) return NO_GITHUB_EXCLUDE;
  // A bare string is refused rather than read as one entry, the same call
  // `resolveClaudeConfigDirs` makes: accepting it would make the array shape
  // optional in one place and required in `config set`.
  if (!Array.isArray(value)) {
    return nothingExcluded([
      `expected ${GITHUB_EXCLUDE_SHAPE}; nothing is excluded`,
    ]);
  }
  const realpath = options.realpath ?? realpathSync;
  const problems: string[] = [];
  const exact = new Set<string>();
  const globs: Bun.Glob[] = [];
  for (const entry of value) {
    const problem = githubExcludeEntryProblem(entry);
    if (problem !== null) {
      problems.push(`ignoring entry ${JSON.stringify(entry)}: ${problem}`);
      continue;
    }
    const typed = entry as string;
    const expanded = stripTrailingSlashes(
      typed === "~"
        ? options.home
        : typed.startsWith("~/")
          ? join(options.home, typed.slice(2))
          : isAbsolute(typed)
            ? normalize(typed)
            : typed,
    );
    const spellings = new Set([expanded]);
    if (isAbsolute(expanded)) {
      spellings.add(physicalSpelling(expanded, realpath));
    }
    for (const spelling of spellings) {
      // Equality first, so a real directory whose name holds a glob
      // character (`repo[1]`) is still excluded by its own path.
      exact.add(spelling);
      globs.push(new Bun.Glob(spelling));
    }
  }
  if (exact.size === 0) return nothingExcluded(problems);
  return {
    problems,
    empty: false,
    matches(mainRepoRoot) {
      if (!mainRepoRoot) return false;
      const root = stripTrailingSlashes(mainRepoRoot);
      return exact.has(root) || globs.some((glob) => glob.match(root));
    },
  };
}

/**
 * {@link compileGithubExclude} from the `github` preference as a whole, which
 * a hand-edited file can make anything at all.
 */
export function githubExcludeFrom(
  github: unknown,
  options: CompileGithubExcludeOptions,
): GithubExclude {
  if (github === undefined || github === null) return NO_GITHUB_EXCLUDE;
  if (typeof github !== "object" || Array.isArray(github)) {
    return nothingExcluded([
      "github must be an object; nothing is excluded",
    ]);
  }
  return compileGithubExclude(
    (github as { exclude?: unknown }).exclude,
    options,
  );
}
