import { describe, expect, it } from "bun:test";
import {
  compileGithubExclude,
  githubExcludeEntryProblem,
  githubExcludeFrom,
  isGithubExclude,
  NO_GITHUB_EXCLUDE,
} from "./github-exclude";

const HOME = "/home/me";
/** No symlinks anywhere: every path is its own realpath. */
const options = { home: HOME, realpath: (path: string) => path };
const compile = (value: unknown) => compileGithubExclude(value, options);

describe("compileGithubExclude", () => {
  it("excludes nothing when unset", () => {
    for (const value of [undefined, null, []]) {
      const exclude = compile(value);
      expect(exclude.empty).toBe(true);
      expect(exclude.problems).toEqual([]);
      expect(exclude.matches("/home/me/work/api")).toBe(false);
    }
    expect(compile(undefined)).toBe(NO_GITHUB_EXCLUDE);
  });

  it("matches a plain path as that one repo, not as a prefix", () => {
    const exclude = compile(["/srv/mirrors/linux"]);
    expect(exclude.empty).toBe(false);
    expect(exclude.matches("/srv/mirrors/linux")).toBe(true);
    expect(exclude.matches("/srv/mirrors/linux/")).toBe(true);
    expect(exclude.matches("/srv/mirrors/linux/tools")).toBe(false);
    expect(exclude.matches("/srv/mirrors/linux-next")).toBe(false);
    expect(exclude.matches("/srv/mirrors")).toBe(false);
  });

  it("ignores a trailing slash on the entry", () => {
    expect(compile(["/srv/mirrors/linux/"]).matches("/srv/mirrors/linux")).toBe(
      true,
    );
  });

  it("normalizes an absolute entry the way it does a ~/ one", () => {
    for (const entry of [
      "/home/me//work/./api",
      "/home/me/old/../work/api/",
      "~//work/./api",
      "~/old/../work/api/",
    ])
      expect(compile([entry]).matches("/home/me/work/api")).toBe(true);
    const glob = compile(["/home/me//old/../work/gl-*"]);
    expect(glob.matches("/home/me/work/gl-runner")).toBe(true);
    expect(glob.matches("/home/me/old/gl-runner")).toBe(false);
  });

  it("expands ~ to the home it was given", () => {
    const exclude = compile(["~/work/gitlab-api", "~"]);
    expect(exclude.matches("/home/me/work/gitlab-api")).toBe(true);
    expect(exclude.matches("/home/me")).toBe(true);
    expect(exclude.matches("/home/other/work/gitlab-api")).toBe(false);
    // Only a leading `~` is home: one inside a path is a name.
    expect(compile(["/srv/~/x"]).matches("/home/me/x")).toBe(false);
  });

  it("keeps * inside one segment and lets ** cross them", () => {
    const direct = compile(["~/work/*"]);
    expect(direct.matches("/home/me/work/api")).toBe(true);
    expect(direct.matches("/home/me/work/.dotfiles")).toBe(true);
    expect(direct.matches("/home/me/work/team/api")).toBe(false);
    expect(direct.matches("/home/me/work")).toBe(false);

    const below = compile(["~/work/**"]);
    expect(below.matches("/home/me/work/api")).toBe(true);
    expect(below.matches("/home/me/work/team/api")).toBe(true);
    expect(below.matches("/home/me/work")).toBe(false);
    expect(below.matches("/home/me/workshop/api")).toBe(false);
  });

  it("matches a name glob, a leading ** and a brace list", () => {
    const exclude = compile(["~/code/gl-*", "**/mirror", "/srv/{a,b}"]);
    expect(exclude.matches("/home/me/code/gl-runner")).toBe(true);
    expect(exclude.matches("/home/me/code/gh-runner")).toBe(false);
    expect(exclude.matches("/anywhere/at/all/mirror")).toBe(true);
    expect(exclude.matches("/mirror")).toBe(true);
    expect(exclude.matches("/anywhere/mirror/child")).toBe(false);
    expect(exclude.matches("/srv/b")).toBe(true);
    expect(exclude.matches("/srv/c")).toBe(false);
  });

  it("excludes a real directory whose name holds a glob character by its own path", () => {
    const exclude = compile(["/srv/repo[1]"]);
    expect(exclude.matches("/srv/repo[1]")).toBe(true);
    // And still as the glob it also is.
    expect(exclude.matches("/srv/repo1")).toBe(true);
  });

  it("is case sensitive", () => {
    expect(compile(["/srv/Api"]).matches("/srv/api")).toBe(false);
  });

  it("never matches a repo with no known root", () => {
    const exclude = compile(["/**"]);
    expect(exclude.matches("/any/repo")).toBe(true);
    expect(exclude.matches(null)).toBe(false);
    expect(exclude.matches(undefined)).toBe(false);
    expect(exclude.matches("")).toBe(false);
  });

  it("also matches the entry as git spells it, through a symlinked parent", () => {
    // `/home` links to `/var/home`: git reports the root under `/var/home`.
    const realpath = (path: string) => {
      if (path === "/home/me/work" || path === "/home/me/work/api")
        return path.replace("/home", "/var/home");
      throw new Error("ENOENT");
    };
    const literal = compileGithubExclude(["/home/me/work/api"], {
      home: HOME,
      realpath,
    });
    expect(literal.matches("/var/home/me/work/api")).toBe(true);
    expect(literal.matches("/home/me/work/api")).toBe(true);

    // Only the directories ahead of the first glob character can resolve.
    const glob = compileGithubExclude(["/home/me/work/gl-*"], {
      home: HOME,
      realpath,
    });
    expect(glob.matches("/var/home/me/work/gl-runner")).toBe(true);

    // The repo itself is gone: its nearest existing ancestor is resolved.
    const missing = compileGithubExclude(["/home/me/work/gone/deep"], {
      home: HOME,
      realpath,
    });
    expect(missing.matches("/var/home/me/work/gone/deep")).toBe(true);
  });

  it("keeps the entry as typed when nothing on its path resolves", () => {
    const exclude = compileGithubExclude(["/nowhere/repo"], {
      home: HOME,
      realpath: () => {
        throw new Error("ENOENT");
      },
    });
    expect(exclude.matches("/nowhere/repo")).toBe(true);
  });

  it("reports a value that is not an array and excludes nothing", () => {
    for (const value of ["~/work/api", { a: 1 }, 7, true]) {
      const exclude = compile(value);
      expect(exclude.empty).toBe(true);
      expect(exclude.matches("/home/me/work/api")).toBe(false);
      expect(exclude.problems).toHaveLength(1);
      expect(exclude.problems[0]).toContain("JSON array");
    }
  });

  it("skips a bad entry, reports it, and keeps the rest", () => {
    const exclude = compile(["work/api", 7, "", "~/work/api", "~other/x"]);
    expect(exclude.matches("/home/me/work/api")).toBe(true);
    expect(exclude.problems).toEqual([
      'ignoring entry "work/api": must be absolute or start with ~/ or **/',
      "ignoring entry 7: is not a string",
      'ignoring entry "": is empty',
      'ignoring entry "~other/x": must be absolute or start with ~/ or **/',
    ]);
  });

  it("is empty when every entry was bad", () => {
    const exclude = compile(["work/api"]);
    expect(exclude.empty).toBe(true);
    expect(exclude.problems).toHaveLength(1);
  });
});

describe("githubExcludeFrom", () => {
  it("reads exclude off the github preference", () => {
    const exclude = githubExcludeFrom({ exclude: ["~/work/*"] }, options);
    expect(exclude.matches("/home/me/work/api")).toBe(true);
  });

  it("excludes nothing without a github preference or an exclude key", () => {
    expect(githubExcludeFrom(undefined, options)).toBe(NO_GITHUB_EXCLUDE);
    expect(githubExcludeFrom(null, options)).toBe(NO_GITHUB_EXCLUDE);
    expect(githubExcludeFrom({}, options)).toBe(NO_GITHUB_EXCLUDE);
  });

  it("reports a github preference that is not an object", () => {
    for (const github of ["~/work/*", ["~/work/*"], 7]) {
      const exclude = githubExcludeFrom(github, options);
      expect(exclude.empty).toBe(true);
      expect(exclude.problems).toEqual([
        "github must be an object; nothing is excluded",
      ]);
    }
  });
});

describe("config set validation", () => {
  it("accepts absolute, home-relative and **-led entries", () => {
    expect(isGithubExclude([])).toBe(true);
    expect(isGithubExclude(["/srv/x", "~/x", "~", "**/x", "/srv/*"])).toBe(
      true,
    );
  });

  it("refuses anything else, whole", () => {
    expect(isGithubExclude("~/x")).toBe(false);
    expect(isGithubExclude(["~/x", "relative/x"])).toBe(false);
    expect(isGithubExclude(["~/x", 3])).toBe(false);
    expect(isGithubExclude([" "])).toBe(false);
    expect(isGithubExclude(["/srv/x\n"])).toBe(false);
    expect(isGithubExclude(["owner/repo"])).toBe(false);
  });

  it("names why an entry is refused", () => {
    expect(githubExcludeEntryProblem("/srv/x")).toBeNull();
    expect(githubExcludeEntryProblem("owner/repo")).toBe(
      "must be absolute or start with ~/ or **/",
    );
    expect(githubExcludeEntryProblem("/srv/\u0007x")).toBe(
      "contains a control character",
    );
  });
});
