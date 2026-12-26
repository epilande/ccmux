import { describe, expect, it } from "bun:test";
import { mockEnrichedSession } from "../components/test-helpers";
import { sessionName } from "./session-name";

describe("sessionName", () => {
  const checkout = (repo: string, root: string, cwd = root) =>
    mockEnrichedSession({
      project: repo,
      cwd,
      isWorktree: root !== `/code/${repo}`,
      mainRepoRoot: `/code/${repo}`,
      worktreeRoot: root,
    });

  it("names a worktree with its repo", () => {
    expect(sessionName(checkout("orbit-web", "/trees/a/fix-auth"))).toBe(
      "orbit-web/fix-auth",
    );
    expect(sessionName(checkout("lunar-api", "/trees/b/fix-auth"))).toBe(
      "lunar-api/fix-auth",
    );
  });

  it("names the worktree, not the directory a pane moved into", () => {
    const session = checkout("orbit-web", "/trees/fix-auth");
    session.paneCwd = "/trees/fix-auth/src/tui";
    expect(sessionName(session)).toBe("orbit-web/fix-auth");
  });

  it("names a main checkout by its repo alone, from a subdirectory too", () => {
    expect(sessionName(checkout("orbit-web", "/code/orbit-web"))).toBe(
      "orbit-web",
    );
    expect(
      sessionName(
        checkout("orbit-web", "/code/orbit-web", "/code/orbit-web/src"),
      ),
    ).toBe("orbit-web");
  });

  it("does not double a worktree named like its repo", () => {
    expect(sessionName(checkout("orbit-web", "/trees/orbit-web"))).toBe(
      "orbit-web",
    );
  });

  it("names a directory outside any repo by its project", () => {
    expect(
      sessionName(mockEnrichedSession({ project: "notes", cwd: "/tmp/notes" })),
    ).toBe("notes");
  });

  it("names a bare repo's worktree without inventing a repo", () => {
    const session = checkout("main", "/code/orbit.git/main");
    session.mainRepoRoot = null;
    expect(sessionName(session)).toBe("main");
  });
});
