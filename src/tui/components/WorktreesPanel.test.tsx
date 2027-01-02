import { RGBA, TextAttributes } from "@opentui/core";
import { applyTheme, resetTheme, theme } from "../theme";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createSignal } from "solid-js";
import type { RepoFactsResponse } from "../../daemon/repo-facts";
import { testRender } from "@opentui/solid";
import { createMockKeys, createMockMouse } from "@opentui/core/testing";
import { deliverEscape, findScrollBoxes, wheelTraps } from "./test-helpers";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorktreeRow } from "../../daemon/worktree-list";
import type { ViewMemory } from "../actions";
import type {
  PruneCandidate,
  WorktreeSession,
  ScanResponse,
  PruneOutcome,
  PruneRunResult,
} from "../../daemon/worktree-prune";
import {
  WorktreesPanel,
  type WorktreesPanelProps,
  worktreeHoldsPath,
  clipboardArgv,
  copyToClipboard,
  partitionSelection,
  resetScanCache,
  pruneFullySucceeded,
  cachedScanFor,
  describeSessions,
  describeRemoval,
  fitTwoLineDetail,
  fitTwoLineName,
  markAllNote,
  removalDetails,
  removalRefusal,
  removalTargets,
  type WorktreePanelRow,
} from "./WorktreesPanel";
type Setup = Awaited<ReturnType<typeof testRender>>;
let setup: Setup | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  fetchSpy?.mockRestore();
  resetScanCache();
});
function row(overrides: Partial<WorktreeRow> = {}): WorktreeRow {
  return {
    path: "/repo/wt/alpha",
    repoRoot: "/repo",
    repoName: "repo",
    name: "alpha",
    branch: "feat/alpha",
    detached: false,
    isMain: false,
    locked: false,
    dirty: { dirty: false, modified: 0, untracked: 0 },
    upstream: {
      upstream: "origin/feat/alpha",
      gone: false,
      ahead: 0,
      behind: 0,
    },
    sessions: [],
    ...overrides,
  };
}

function mainRow(overrides: Partial<WorktreeRow> = {}): WorktreeRow {
  return row({
    path: "/repo",
    name: "main checkout",
    branch: "main",
    isMain: true,
    ...overrides,
  });
}

function session(overrides: Partial<WorktreeSession> = {}): WorktreeSession {
  return {
    id: "s1",
    agentType: "claude",
    status: "idle",
    tmuxPane: "%1",
    tmuxTarget: "w:0.1",
    pid: 1,
    ...overrides,
  };
}

function candidate(overrides: Partial<PruneCandidate> = {}): PruneCandidate {
  return {
    path: "/repo/wt/alpha",
    repoRoot: "/repo",
    repoName: "repo",
    name: "alpha",
    branch: "feat/alpha",
    reason: "pr-merged",
    detail: "PR #68 merged",
    pr: null,
    dirty: false,
    modified: 0,
    untracked: 0,
    ignoredFiles: [],
    ignoredDirs: [],
    branchDeletion: "force",
    adminDir: null,
    sessions: [],
    ...overrides,
  };
}

/** A mark is the row's only sign that it is picked: body text and bold, so it
 *  out-reads the number it replaces in every theme. */
function expectBrightestMark() {
  const mark = setup!
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .find((span) => span.text.includes("✓"))!;
  expect(mark.fg.toInts()).toEqual(RGBA.fromHex(theme.text).toInts());
  expect(mark.attributes & TextAttributes.BOLD).toBeTruthy();
}

describe("worktreeHoldsPath", () => {
  it("treats symlink aliases of candidates, targets, and registered children as the same checkout", () => {
    const directory = realpathSync(
      mkdtempSync(join(tmpdir(), "ccmux-owner-alias-")),
    );
    const parent = join(directory, "repo");
    const child = join(parent, ".worktrees", "child");
    const alias = join(directory, "alias");
    mkdirSync(join(child, "src"), { recursive: true });
    symlinkSync(parent, alias, "dir");
    const childAlias = join(alias, ".worktrees", "child");
    try {
      expect(
        worktreeHoldsPath(child, join(childAlias, "src"), [parent, child]),
      ).toBe(true);
      expect(
        worktreeHoldsPath(childAlias, join(child, "src"), [parent, child]),
      ).toBe(true);
      expect(
        worktreeHoldsPath(parent, join(child, "src"), [parent, childAlias]),
      ).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("holds its registered root and descendants", () => {
    const root = "/repo/checkouts/feature";
    const roots = ["/repo", root];
    expect(worktreeHoldsPath(root, root, roots)).toBe(true);
    expect(worktreeHoldsPath(root, `${root}/src`, roots)).toBe(true);
  });

  it("does not hold a same-prefix sibling", () => {
    const root = "/repo/checkouts/feature";
    expect(
      worktreeHoldsPath(root, "/repo/checkouts/feature-two/src", [root]),
    ).toBe(false);
  });

  it("does not hold an ancestor, unrelated path, or empty candidate", () => {
    const root = "/repo/checkouts/feature";
    expect(worktreeHoldsPath(root, "/repo/checkouts", [root])).toBe(false);
    expect(worktreeHoldsPath(root, "/elsewhere", [root])).toBe(false);
    expect(worktreeHoldsPath(root, "", [root])).toBe(false);
  });

  it("normalizes traversal before deciding ownership", () => {
    const root = "/repo/checkouts/feature";
    expect(worktreeHoldsPath(root, `${root}/../feature/src`, [root])).toBe(
      true,
    );
    expect(worktreeHoldsPath(root, `${root}/../other`, [root])).toBe(false);
  });

  it("assigns a custom nested checkout and its descendants to that checkout", () => {
    const parent = "/repo/custom/layout/parent";
    const child = `${parent}/arbitrary/deep/child`;
    const roots = ["/repo", parent, child];
    expect(worktreeHoldsPath(parent, `${child}/src`, roots)).toBe(false);
    expect(worktreeHoldsPath(child, `${child}/src`, roots)).toBe(true);
  });

  it("uses the deepest registered checkout when worktrees are nested repeatedly", () => {
    const parent = "/repo/custom/parent";
    const child = `${parent}/nested/child`;
    const deepest = `${child}/nested/grandchild`;
    const roots = ["/repo", parent, child, deepest];
    const sessionPath = `${deepest}/packages/app`;
    expect(worktreeHoldsPath(parent, sessionPath, roots)).toBe(false);
    expect(worktreeHoldsPath(child, sessionPath, roots)).toBe(false);
    expect(worktreeHoldsPath(deepest, sessionPath, roots)).toBe(true);
  });

  it("keeps unregistered descendants with their containing worktree", () => {
    const parent = "/repo/custom/layout/parent";
    expect(
      worktreeHoldsPath(parent, `${parent}/unregistered/descendant/src`, [
        "/repo",
        parent,
      ]),
    ).toBe(true);
  });
});

describe("clipboardArgv", () => {
  it("uses pbcopy on macOS and refuses elsewhere", () => {
    expect(clipboardArgv("darwin")).toEqual(["pbcopy"]);
    expect(clipboardArgv("linux")).toBeNull();
  });
});

describe("copyToClipboard", () => {
  const osc52 = (supported: boolean, accepted = true) => {
    const copied: string[] = [];
    return {
      copied,
      writer: {
        isOsc52Supported: () => supported,
        copyToClipboardOSC52: (text: string) => {
          if (accepted) copied.push(text);
          return accepted;
        },
      },
    };
  };

  // Both channels, not one with the other as fallback: OSC 52 reports success
  // for a sequence it merely WROTE, so a terminal that drops it would leave a
  // preferred-OSC-52 copy silently empty on the machine where pbcopy works.
  // The platform is pinned in every case: the local channel is
  // darwin-conditional, so a test that read the host's real platform would
  // pass on a mac and fail on Linux CI.
  it("writes through both channels when both are available", () => {
    const { writer, copied } = osc52(true);
    const spawns: string[][] = [];
    const how = copyToClipboard(
      "/wt/x",
      writer,
      (argv) => {
        spawns.push(argv);
        return true;
      },
      "darwin",
    );
    expect(how).toEqual({ osc52: true, local: true });
    expect(copied).toEqual(["/wt/x"]);
    expect(spawns).toEqual([["pbcopy"]]);
  });

  it("still copies locally when the terminal has no OSC 52", () => {
    const { writer } = osc52(false);
    const how = copyToClipboard("/wt/x", writer, () => true, "darwin");
    expect(how).toEqual({ osc52: false, local: true });
  });

  // Inside tmux, OSC 52 is advertised and then refused without
  // `set-clipboard on`.
  it("records a refused OSC 52 write as not copied", () => {
    const { writer } = osc52(true, false);
    const how = copyToClipboard("/wt/x", writer, () => true, "darwin");
    expect(how).toEqual({ osc52: false, local: true });
  });

  it("never spawns a local helper off macOS", () => {
    const { writer } = osc52(true);
    const spawns: string[][] = [];
    const how = copyToClipboard(
      "/wt/x",
      writer,
      (argv) => {
        spawns.push(argv);
        return true;
      },
      "linux",
    );
    expect(how).toEqual({ osc52: true, local: false });
    expect(spawns).toEqual([]);
  });

  it("reports nothing copied rather than claiming a copy that never happened", () => {
    const { writer } = osc52(false);
    expect(copyToClipboard("/wt/x", writer, () => false, "darwin")).toEqual({
      osc52: false,
      local: false,
    });
    expect(copyToClipboard("/wt/x", null, () => false, "darwin")).toEqual({
      osc52: false,
      local: false,
    });
  });
});

describe("partitionSelection", () => {
  const clean = candidate({ path: "/a" });
  const dirty = candidate({ path: "/b", dirty: true, untracked: 1 });

  it("removes a selected clean worktree", () => {
    const { removable, blockedDirty } = partitionSelection(
      [clean],
      new Set(["/a"]),
      new Set(),
    );
    expect(removable.map((c) => c.path)).toEqual(["/a"]);
    expect(blockedDirty).toEqual([]);
  });

  // Selecting a dirty row is not enough on its own — this is the gate that
  // keeps uncommitted work from riding along with a bulk selection.
  it("holds back a selected dirty worktree with no opt-in", () => {
    const { removable, blockedDirty } = partitionSelection(
      [clean, dirty],
      new Set(["/a", "/b"]),
      new Set(),
    );
    expect(removable.map((c) => c.path)).toEqual(["/a"]);
    expect(blockedDirty.map((c) => c.path)).toEqual(["/b"]);
  });

  it("removes a dirty worktree once it carries its own opt-in", () => {
    const { removable, blockedDirty } = partitionSelection(
      [dirty],
      new Set(["/b"]),
      new Set(["/b"]),
    );
    expect(removable.map((c) => c.path)).toEqual(["/b"]);
    expect(blockedDirty).toEqual([]);
  });

  it("ignores an opt-in for a row that was never selected", () => {
    const { removable, blockedDirty } = partitionSelection(
      [dirty],
      new Set(),
      new Set(["/b"]),
    );
    expect(removable).toEqual([]);
    expect(blockedDirty).toEqual([]);
  });
});

async function mount(
  opts: {
    rows?: WorktreeRow[];
    scan?: () => Promise<ScanResponse>;
    list?: (url: URL) => Promise<Response>;
    run?: () => Promise<Response>;
    repo?: string | null;
    isReturn?: boolean;
    facts?: RepoFactsResponse;
    copyResult?: { osc52: boolean; local: boolean };
    openResult?: boolean;
    cursor?: string;
    width?: number;
    height?: number;
    enabled?: boolean;
    embedded?: boolean;
    activeSessionId?: string;
    compact?: boolean;
    showPreview?: boolean;
    memory?: ViewMemory;
    onNavigate?: WorktreesPanelProps["onNavigate"];
    iconStyle?: WorktreesPanelProps["iconStyle"];
  } = {},
) {
  const posts: Record<string, unknown>[] = [],
    copies: string[] = [],
    reviews: boolean[] = [],
    scopes: (string | null)[] = [],
    jumps: string[] = [],
    newDirs: string[] = [],
    spawnRoots: (readonly string[])[] = [],
    urls: string[] = [],
    kills: string[][] = [];
  let closes = 0;
  let memory: ViewMemory | undefined;
  let scanCalls = 0,
    refreshes = 0;
  const [repo, setRepo] = createSignal(opts.repo ?? null);
  const [facts, setFacts] = createSignal(opts.facts);
  const reads: URL[] = [];
  fetchSpy?.mockRestore();
  const worktrees = opts.rows ?? [mainRow(), row()];
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: unknown,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      return (
        opts.run?.() ??
        Response.json({ outcomes: [], state: [], dryRun: false })
      );
    }
    reads.push(new URL(url));
    if (url.includes("prune-candidates")) {
      scanCalls++;
      return Response.json(
        await (opts.scan?.() ??
          Promise.resolve({ candidates: [candidate()], skipped: [] })),
      );
    }
    if (opts.list) return opts.list(new URL(url));
    return Response.json({
      repos: [{ repoRoot: "/repo", repoName: "repo", worktrees }],
    });
  }) as typeof fetch);
  setup = await testRender(
    () => (
      <WorktreesPanel
        activeSessionId={opts.activeSessionId}
        repo={repo()}
        isReturn={opts.isReturn}
        facts={facts()}
        iconStyle={opts.iconStyle}
        cwd="/repo"
        initialCursor={opts.cursor}
        embedded={opts.embedded}
        enabled={opts.enabled}
        compact={opts.compact}
        showPreview={opts.showPreview}
        memory={opts.memory}
        onRemember={(value) => (memory = value)}
        onNavigate={opts.onNavigate}
        onKillAll={(ids) => kills.push(ids)}
        onClose={() => closes++}
        onJump={(s) => jumps.push(s.id)}
        onSpawn={(t) => {
          newDirs.push(t.cwd);
          spawnRoots.push(t.sameRepoRegisteredRoots);
        }}
        onReview={(t) => reviews.push(t.branch ?? false)}
        onScope={(scope) => scopes.push(scope)}
        onNew={(cwd) => newDirs.push(cwd)}
        onRefresh={() => refreshes++}
        effects={{
          openUrl: (url) => {
            urls.push(url);
            return opts.openResult ?? true;
          },
          copyText: (text) => {
            copies.push(text);
            return opts.copyResult ?? { local: true, osc52: true };
          },
        }}
      />
    ),
    { width: opts.width ?? 96, height: opts.height ?? 30 },
  );
  const keys = createMockKeys(setup.renderer);
  const mouse = createMockMouse(setup.renderer);
  const frame = async () => {
    await new Promise((done) => setTimeout(done, 0));
    await setup!.renderOnce();
    return setup!.captureCharFrame();
  };
  await frame();
  return {
    keys,
    mouse,
    frame,
    posts,
    copies,
    reviews,
    scopes,
    jumps,
    newDirs,
    spawnRoots,
    urls,
    kills,
    closes: () => closes,
    memory: () => memory,
    reads,
    setScope: setRepo,
    setFacts,
    scanCalls: () => scanCalls,
    refreshes: () => refreshes,
  };
}
describe("Worktrees view", () => {
  it("ends the group header's rule on the rows' last column", async () => {
    // Rows in this panel run to the scrollbox viewport's last column (they
    // have no right padding), so the rule must too. Both shells: the picker
    // view (no border, one cell of panel padding on the right) and the
    // sidebar overlay (a border cell on each side plus that padding).
    for (const [embedded, lastColumn] of [
      [true, 80 - 1],
      [false, 80 - 1 - 1],
    ] as const) {
      const h = await mount({ width: 80, embedded });
      // The viewport measurement lands the frame after the first layout.
      await h.frame();
      const lines = (await h.frame()).split("\n");
      const header = lines.find((l) => /▾ repo \(2\) ─+/.test(l));
      expect(header).toBeDefined();
      const rule = header!.replace(/[│█\s]+$/, "");
      expect(rule.endsWith("─")).toBe(true);
      expect(rule.length).toBe(lastColumn);
      setup?.renderer.destroy();
    }
  });

  it("paints local rows before classification and keeps the path cursor as it arrives", async () => {
    let finish!: (scan: ScanResponse) => void;
    const h = await mount({
      cursor: row().path,
      scan: () =>
        new Promise((done) => {
          finish = done;
        }),
    });
    expect(await h.frame()).toContain("alpha+");
    expect(await h.frame()).toContain("scanning");
    finish({ candidates: [candidate()], skipped: [] });
    await h.frame();
    await h.keys.pressKey("y");
    expect(h.copies).toEqual([row().path]);
    expect(await h.frame()).toContain("PR #68 merged");
  });
  it("uses one line, the shared prefix, and no PR tab", async () => {
    const h = await mount({ cursor: row().path });
    const frame = await h.frame();
    expect(frame).toContain(" 2   alpha+");
    expect(frame).toContain("⌂ main checkout");
    expect(frame).not.toContain("Pull Requests");
    expect(
      frame
        .split("\n")
        .filter((l) => l.includes("alpha+") || l.includes("PR #68 merged")),
    ).toHaveLength(1);
  });
  it("uses the index column for marks and A clears them", async () => {
    const h = await mount({ cursor: row().path });
    await h.keys.pressKey(" ");
    expect(await h.frame()).toContain(" ✓");
    expectBrightestMark();
    await h.keys.pressKey("j");
    await h.frame();
    expectBrightestMark();
    await h.keys.pressKey("A");
    expect(await h.frame()).toContain(" 2");
  });
  it("marks every row of a header while Enter alone folds it", async () => {
    const h = await mount({ cursor: row().path });
    await h.keys.pressKey("g");
    await h.keys.pressKey("g");
    await h.keys.pressKey(" ");
    expect((await h.frame()).match(/✓/g)).toHaveLength(2);
    await h.keys.pressEnter();
    expect(await h.frame()).not.toContain("alpha+");
    await h.keys.pressEnter();
    expect(await h.frame()).toContain("alpha+");
  });
  it("reviews working tree with d and branch with D; neither opts into deletion", async () => {
    const h = await mount({ cursor: row().path });
    await h.keys.pressKey("d");
    await h.keys.pressKey("D");
    expect(h.reviews).toEqual([false, true]);
    expect(h.posts).toEqual([]);
  });
  it("asks about dirty work before the final confirmation and carries exact consent", async () => {
    const c = candidate({
      dirty: true,
      modified: 1,
      sessions: [session()],
      ignoredFiles: [".env"],
    });
    const h = await mount({
      cursor: c.path,
      scan: async () => ({ candidates: [c], skipped: [] }),
    });
    await h.keys.pressKey("x");
    expect(await h.frame()).toContain("Delete uncommitted work");
    expect(await h.frame()).toContain("Y include N skip");
    expect(h.posts).toEqual([]);
    await h.keys.pressKey("y");
    expect(await h.frame()).toContain("ending 1 idle agent session");
    expect(await h.frame()).toContain("1 ignored file go too");
    expect(h.posts).toEqual([]);
    await h.keys.pressKey("y");
    await h.frame();
    expect(h.posts[0]?.allowDirty).toEqual([c.path]);
    expect(h.posts[0]?.allowEndIdle).toEqual([c.path]);
  });
  it("does not delete a dirty row declined at the dirty question", async () => {
    const h = await mount({
      cursor: row().path,
      scan: async () => ({
        candidates: [candidate({ dirty: true })],
        skipped: [],
      }),
    });
    await h.keys.pressKey("x");
    await h.keys.pressKey("n");
    await h.keys.pressKey("y");
    expect(h.posts).toEqual([]);
  });
  it("Escape cancels dirty consent and a later removal asks again", async () => {
    const h = await mount({
      cursor: row().path,
      scan: async () => ({
        candidates: [candidate({ dirty: true })],
        skipped: [],
      }),
    });
    await h.keys.pressKey("x");
    await deliverEscape(setup!.renderer);
    await h.keys.pressKey("x");
    expect(await h.frame()).toContain("Delete uncommitted work");
    expect(h.posts).toEqual([]);
  });
  it("refuses an unclassified mark instead of silently removing a subset", async () => {
    const h = await mount({ cursor: "/repo" });
    await h.keys.pressKey(" ");
    await h.keys.pressKey("j");
    await h.keys.pressKey(" ");
    await h.keys.pressKey("x");
    expect(await h.frame()).toContain(
      "Marked main checkout cannot be removed; Space clears its mark",
    );
    expect(h.posts).toEqual([]);
  });
  it("ignores action keys under an owning modal", async () => {
    const h = await mount({ enabled: false, cursor: row().path });
    await h.keys.pressKey("x");
    await h.keys.pressKey("y");
    expect(h.posts).toEqual([]);
    expect(h.copies).toEqual([]);
  });
  it("uses R for refresh and s for scope, leaving Tab out of scope", async () => {
    const h = await mount();
    await h.keys.pressTab();
    expect(h.scopes).toEqual([]);
    await h.keys.pressKey("s");
    await h.frame();
    expect(h.scopes).toEqual(["/repo"]);
    await h.keys.pressKey("R");
    await h.frame();
    expect(h.refreshes()).toBe(1);
    expect(h.scanCalls()).toBe(3);
  });
  it("n starts a new session in the current checkout", async () => {
    const h = await mount({ cursor: row().path });
    await h.keys.pressKey("n");
    expect(h.newDirs).toEqual([row().path]);
  });
  it("sends the repo's registered roots with an Enter spawn", async () => {
    const h = await mount({ cursor: row().path });
    await h.keys.pressEnter();
    expect(h.newDirs).toEqual([row().path]);
    expect(h.spawnRoots).toEqual([[mainRow().path, row().path]]);
  });
  it("scrolls the keyed cursor past the fold at sidebar width", async () => {
    const worktrees = Array.from({ length: 40 }, (_, i) =>
      row({ path: `/repo/${i}`, name: `work-${i}`, branch: `work-${i}` }),
    );
    const h = await mount({ rows: worktrees, width: 30, height: 30 });
    for (let i = 0; i < 35; i++) await h.keys.pressKey("j");
    expect(await h.frame()).toContain("work-35");
    await h.keys.pressKey("y");
    expect(h.copies).toEqual(["/repo/35"]);
  });
});

it("does not promise branch deletion for a closed PR whose branch is kept", async () => {
  const h = await mount({
    rows: [row()],
    scan: async () => ({
      candidates: [candidate({ reason: "pr-closed", branchDeletion: "none" })],
      skipped: [],
      open: [],
    }),
  });
  h.keys.pressKey("x");
  expect(await h.frame()).toContain("Delete alpha?");
  expect(await h.frame()).not.toContain("and its branch");
});

it("reserves the bar for the active session while the cursor can move elsewhere", async () => {
  const h = await mount({
    rows: [row({ sessions: [session()] }), mainRow()],
    activeSessionId: "s1",
  });
  expect(await h.frame()).toContain("▎2 ● alpha");
  h.keys.pressKey("k");
  expect(await h.frame()).toContain("▎2 ● alpha");
  h.keys.pressKey("y");
  expect(h.copies).toEqual(["/repo"]);
});

it("keeps tracking, locks, dirty counts and all attached agents on one row", async () => {
  const h = await mount({
    width: 160,
    rows: [
      mainRow(),
      row({
        locked: true,
        dirty: { dirty: true, modified: 2, untracked: 1 },
        upstream: {
          upstream: "origin/alpha",
          gone: false,
          ahead: 3,
          behind: 2,
        },
        sessions: [
          session(),
          session({ id: "s2", status: "waiting" }),
          session({ id: "s3", status: "working" }),
        ],
      }),
    ],
    scan: async () => ({ candidates: [], skipped: [] }),
  });
  const frame = await h.frame();
  const line = frame.split("\n").find((l) => l.includes("alpha+")) ?? "";
  for (const field of [
    "locked",
    "2 modified",
    "1 untracked",
    "↑3",
    "↓2",
    "3 agents, 1 waiting",
  ])
    expect(line).toContain(field);
});

it("preserves dirty and session facts from classification while the local snapshot catches up", async () => {
  const h = await mount({
    width: 160,
    scan: async () => ({
      candidates: [candidate({ dirty: true, sessions: [session()] })],
      skipped: [],
    }),
  });
  const line =
    (await h.frame()).split("\n").find((l) => l.includes("alpha+")) ?? "";
  expect(line).toContain("uncommitted work");
  expect(line).toContain("Claude");
  expect(line).not.toContain("ends it");
});

function outcome(overrides: Partial<PruneOutcome> = {}): PruneOutcome {
  return {
    path: row().path,
    repoRoot: "/repo",
    branch: "feat/alpha",
    reason: "pr-merged",
    removed: true,
    trashPath: null,
    branchDeleted: true,
    panesClosed: [],
    steps: [{ step: "remove worktree", ok: true, detail: "removed" }],
    ...overrides,
  };
}
function runResult(outcomes: PruneOutcome[]): PruneRunResult {
  return { outcomes, state: [], dryRun: false };
}
function listResponse(rows: WorktreeRow[]) {
  return Response.json({
    repos: [...new Set(rows.map((r) => r.repoRoot))].map((root) => ({
      repoRoot: root,
      repoName: root.split("/").pop(),
      worktrees: rows.filter((r) => r.repoRoot === root),
    })),
  });
}
function destroyPanel() {
  setup?.renderer.destroy();
  setup = undefined;
}

describe("Worktrees read and effect regressions", () => {
  it("keeps local rows actionable after classification fails, and R retries both reads", async () => {
    let fail = true;
    const h = await mount({
      cursor: row().path,
      scan: async () => {
        if (fail) throw new Error("classification unavailable");
        return { candidates: [candidate()], skipped: [] };
      },
    });
    expect(await h.frame()).toContain("classification unavailable");
    await h.keys.pressEnter();
    expect(h.newDirs).toEqual([row().path]);
    await h.keys.pressKey("x");
    expect(h.posts).toEqual([]);
    fail = false;
    await h.keys.pressKey("R");
    expect(await h.frame()).not.toContain("classification unavailable");
    expect(h.reads.filter((u) => u.pathname === "/worktrees")).toHaveLength(2);
    expect(h.scanCalls()).toBe(2);
    await h.keys.pressKey("x");
    expect(await h.frame()).toContain("Delete alpha");
  });
  // A bulk removal names its worktrees twice (targets, then the agents it
  // ends), and in a short sidebar the confirm grew past the screen, taking
  // the title and the Y/N row with it. Fitting it must cut the names, never a
  // consequence: ignored files are disclosed nowhere else.
  for (const height of [20, 14]) {
    it(`keeps the removal confirm's title, consequences and Y/N on a 30x${height} sidebar`, async () => {
      const names = [
        "fix-sidebar-parking-renderer",
        "feat-worktree-prune-dialogs",
        "issue-214-opencode-v2-plugin",
        "refactor-session-ref-resolver",
      ];
      const h = await mount({
        width: 30,
        height,
        rows: [
          mainRow(),
          ...names.map((name, i) =>
            row({
              path: `/repo/wt/${name}`,
              name,
              branch: `feat/${name}`,
              sessions: [session({ id: `s${i}` })],
            }),
          ),
        ],
        scan: async () => ({
          candidates: names.map((name, i) =>
            candidate({
              path: `/repo/wt/${name}`,
              name,
              branch: `feat/${name}`,
              ignoredFiles: [".env"],
              sessions: [session({ id: `s${i}` })],
            }),
          ),
          skipped: [],
        }),
      });
      await h.frame();
      await h.keys.pressKey("a");
      await h.frame();
      await h.keys.pressKey("x");
      const frame = await h.frame();
      expect(frame).toContain("Remove worktrees?");
      expect(frame).toContain("Delete 4 worktrees and 4");
      expect(frame).toContain("4 ignored files go too");
      // Wrapped across two rows at this width.
      expect(frame).toContain("ending 4 idle agent");
      expect(frame).toContain("sessions");
      expect(frame).toContain("Y confirm");
      expect(frame).toContain("N cancel");
    });
  }

  // `a` marks what classification says can go, so without an answer it has
  // nothing to mark from and must leave the marks it would replace alone.
  for (const outcome of ["pending", "failed"] as const) {
    it(`keeps existing marks when a is pressed while classification is ${outcome}`, async () => {
      const beta = row({ path: "/repo/wt/beta", name: "beta", branch: "b" });
      const both = {
        candidates: [
          candidate(),
          candidate({ path: beta.path, name: "beta", branch: "b" }),
        ],
        skipped: [],
      };
      let next: (() => Promise<ScanResponse>) | null = null;
      const h = await mount({
        rows: [mainRow(), row(), beta],
        cursor: row().path,
        scan: () => (next ? next() : Promise.resolve(both)),
      });
      // Mark alpha, leave the cursor on beta.
      await h.keys.pressKey(" ");
      await h.keys.pressKey("j");
      let finish!: (scan: ScanResponse) => void;
      next =
        outcome === "pending"
          ? () =>
              new Promise((done) => {
                finish = done;
              })
          : async () => {
              throw new Error("classification unavailable");
            };
      await h.keys.pressKey("R");
      await h.frame();
      await h.keys.pressKey("a");
      expect(await h.frame()).toContain(
        outcome === "pending"
          ? "Waiting for removal classification"
          : "Removal scan failed; R retries",
      );
      if (outcome === "pending") finish(both);
      else {
        next = null;
        await h.keys.pressKey("R");
      }
      await h.frame();
      // The removal is still the marked alpha, not the cursor's beta.
      await h.keys.pressKey("x");
      const frame = await h.frame();
      expect(frame).toContain("Delete alpha");
      expect(frame).not.toContain("beta?");
    });
  }
  for (const status of [404, 500]) {
    it(`surfaces a local ${status} failure and recovers on R`, async () => {
      let fail = true;
      const h = await mount({
        list: async () =>
          fail ? new Response("", { status }) : listResponse([row()]),
      });
      expect(await h.frame()).not.toContain("alpha+");
      expect(await h.frame()).toContain(status === 404 ? "daemon" : "500");
      fail = false;
      await h.keys.pressKey("R");
      expect(await h.frame()).toContain("alpha+");
      expect(h.scanCalls()).toBe(2);
    });
  }
  for (const change of ["refresh", "scope"]) {
    it(`ignores stale local and classification responses after ${change}`, async () => {
      let oldList!: (value: Response) => void;
      let oldScan!: (value: ScanResponse) => void;
      let lists = 0,
        scans = 0;
      const fresh = row({
        name: "fresh",
        path: "/other/fresh",
        repoRoot: "/other",
        branch: "fresh",
      });
      const h = await mount({
        list: () =>
          ++lists === 1
            ? new Promise((resolve) => {
                oldList = resolve;
              })
            : Promise.resolve(listResponse([fresh])),
        scan: () =>
          ++scans === 1
            ? new Promise((resolve) => {
                oldScan = resolve;
              })
            : Promise.resolve({ candidates: [], skipped: [] }),
      });
      if (change === "refresh") await h.keys.pressKey("R");
      else h.setScope("/other");
      expect(await h.frame()).toContain("fresh+");
      oldList(listResponse([row()]));
      oldScan({ candidates: [candidate()], skipped: [] });
      const frame = await h.frame();
      expect(frame).toContain("fresh+");
      expect(frame).not.toContain("alpha+");
      expect(frame).not.toContain("merged");
      if (change === "scope")
        expect(
          h.reads
            .slice(-2)
            .every((u) => u.searchParams.get("repo") === "/other"),
        ).toBe(true);
    });
  }
  it("keeps a path cursor across a reordered reload and reseeds when that path disappears", async () => {
    const beta = row({ path: "/repo/beta", name: "beta" });
    let rows = [row(), beta];
    const h = await mount({
      cursor: beta.path,
      list: async () => listResponse(rows),
    });
    rows = [beta, row()];
    await h.keys.pressKey("R");
    await h.frame();
    await h.keys.pressKey("y");
    expect(h.copies).toEqual([beta.path]);
    rows = [row()];
    await h.keys.pressKey("R");
    await h.frame();
    await h.keys.pressKey("y");
    expect(h.copies).toEqual([beta.path, row().path]);
  });
  for (const copied of [
    { local: false, osc52: false },
    { local: true, osc52: false },
    { local: false, osc52: true },
  ]) {
    it(`reports actual clipboard outcome ${JSON.stringify(copied)}`, async () => {
      const h = await mount({ cursor: row().path, copyResult: copied });
      await h.keys.pressKey("y");
      expect(await h.frame()).toContain(
        copied.local || copied.osc52
          ? "copied alpha"
          : "copy needs OSC 52 or pbcopy",
      );
      expect(h.copies).toEqual([row().path]);
    });
  }
  for (const opened of [true, false]) {
    it(`opens the cached branch PR despite a different local tip, reporting ${opened}`, async () => {
      const href = "https://github.com/o/r/pull/7";
      const h = await mount({
        cursor: row().path,
        rows: [row({ tip: "local-ahead" })],
        openResult: opened,
        facts: {
          headerPR: true,
          repos: [
            {
              repoRoot: "/repo",
              repoName: "repo",
              branchPRs: {
                "feat/alpha": {
                  value: [{ id: "7", href }],
                  stale: false,
                  updatedAt: 1,
                },
              },
            },
          ],
        },
      });
      await h.keys.pressKey("o");
      expect(h.urls).toEqual([href]);
      expect(await h.frame()).toContain(
        opened ? `opened ${href}` : "no browser opener here",
      );
    });
  }
  it("does not invoke the browser when no PR is known", async () => {
    const h = await mount({ cursor: row().path });
    await h.keys.pressKey("o");
    expect(h.urls).toEqual([]);
    expect(await h.frame()).toContain("No GitHub PR on this row");
  });
});

describe("Worktrees removal outcomes and cache", () => {
  it("requires a nonempty run with every removal and step successful", () => {
    expect(
      pruneFullySucceeded(runResult([outcome(), outcome({ path: "/other" })])),
    ).toBe(true);
    for (const results of [
      [],
      [outcome({ removed: false })],
      [outcome({ error: "refused" })],
      [
        outcome({
          steps: [
            { step: "delete branch", ok: false, detail: "branch refused" },
          ],
        }),
      ],
    ]) {
      expect(pruneFullySucceeded(runResult(results))).toBe(false);
    }
  });
  it("reuses cached classification only in its exact scope", () => {
    const scan = { candidates: [candidate()], skipped: [], open: [] };
    expect(cachedScanFor(null, null)).toBeNull();
    expect(cachedScanFor({ scope: "/repo", scan }, "/repo")).toBe(scan);
    expect(cachedScanFor({ scope: "/repo", scan }, null)).toBeNull();
    expect(cachedScanFor({ scope: null, scan }, "/repo")).toBeNull();
    expect(cachedScanFor({ scope: null, scan }, null)).toBe(scan);
  });
  for (const isReturn of [true, false]) {
    it(`${isReturn ? "reuses" : "ignores"} completed classification on ${isReturn ? "return" : "plain"} open`, async () => {
      await mount();
      destroyPanel();
      const h = await mount({
        isReturn,
        cursor: row().path,
        scan: () => new Promise(() => {}),
      });
      expect(h.scanCalls()).toBe(isReturn ? 0 : 1);
      await h.keys.pressKey("x");
      expect((await h.frame()).includes("Delete alpha")).toBe(isReturn);
      if (isReturn) {
        deliverEscape(setup!.renderer);
        await h.keys.pressKey("R");
        await h.frame();
        expect(h.scanCalls()).toBe(1);
      }
    });
  }
  it("does not reuse a failed scan or a successful scan from another scope", async () => {
    await mount({
      scan: async () => {
        throw new Error("failed scan");
      },
    });
    destroyPanel();
    const retry = await mount({ isReturn: true, repo: "/repo" });
    expect(retry.scanCalls()).toBe(1);
    destroyPanel();
    const other = await mount({ isReturn: true, repo: "/other" });
    expect(other.scanCalls()).toBe(1);
  });
  it("does not let an unmounted read replace the return cache", async () => {
    let finish!: (value: ScanResponse) => void;
    await mount({
      repo: "/old",
      scan: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    destroyPanel();
    await mount({ repo: "/new" });
    finish({ candidates: [], skipped: [] });
    await new Promise((done) => setTimeout(done, 0));
    destroyPanel();
    const h = await mount({ repo: "/new", isReturn: true });
    expect(h.scanCalls()).toBe(0);
  });
  it("reloads after full success, keeps the success notice, and invalidates cached classification", async () => {
    let scans = 0,
      removed = false;
    const h = await mount({
      cursor: row().path,
      list: async () =>
        listResponse(removed ? [mainRow()] : [mainRow(), row()]),
      scan: () =>
        ++scans === 1
          ? Promise.resolve({ candidates: [candidate()], skipped: [] })
          : new Promise(() => {}),
      run: async () => {
        removed = true;
        return Response.json(runResult([outcome()]));
      },
    });
    await h.keys.pressKey("x");
    await h.keys.pressKey("y");
    const frame = await h.frame();
    expect(frame).toContain("removed 1 worktree");
    expect(frame).not.toContain("alpha+");
    expect(h.refreshes()).toBe(1);
    destroyPanel();
    const returned = await mount({
      isReturn: true,
      scan: () => new Promise(() => {}),
    });
    expect(returned.scanCalls()).toBe(1);
  });
  describe("the success note's two seconds", () => {
    // Only the notes' own timers run on this clock: the renderer needs the
    // real one.
    let now = 0;
    let timers = new Map<object, { due: number; run: () => void }>();
    let spies: { mockRestore(): void }[] = [];
    beforeEach(() => {
      now = 0;
      timers = new Map();
      const { setTimeout: realSet, clearTimeout: realClear } = globalThis;
      spies = [
        spyOn(globalThis, "setTimeout").mockImplementation(((
          run: () => void,
          ms?: number,
          ...args: unknown[]
        ) => {
          if (ms !== 2_000) return realSet(run, ms, ...args);
          const id = {};
          timers.set(id, { due: now + ms, run });
          return id;
        }) as unknown as typeof setTimeout),
        spyOn(globalThis, "clearTimeout").mockImplementation(((
          id: ReturnType<typeof setTimeout>,
        ) => {
          if (!timers.delete(id as object)) realClear(id);
        }) as typeof clearTimeout),
      ];
    });
    afterEach(() => spies.forEach((spy) => spy.mockRestore()));

    /** Removes alpha, up to the note being on screen. */
    async function removeAlpha(
      opts: {
        width?: number;
        compact?: boolean;
        reload?: () => Promise<Response>;
        rescan?: () => Promise<ScanResponse>;
      } = {},
    ) {
      let removed = false;
      const h = await mount({
        width: opts.width ?? 120,
        compact: opts.compact,
        cursor: row().path,
        list: async () =>
          removed
            ? (opts.reload?.() ??
              listResponse([mainRow(), row({ path: "/repo/wt/b", name: "b" })]))
            : listResponse([mainRow(), row()]),
        scan: () =>
          removed
            ? (opts.rescan?.() ??
              Promise.resolve({ candidates: [], skipped: [] }))
            : Promise.resolve({ candidates: [candidate()], skipped: [] }),
        run: async () => {
          removed = true;
          return Response.json(runResult([outcome()]));
        },
      });
      await h.keys.pressKey("x");
      await h.keys.pressKey("y");
      drawn = h.frame;
      return h;
    }
    let drawn: () => Promise<string>;
    /** Moves the notes' clock, then draws whatever settled. */
    async function after(ms: number) {
      now += ms;
      for (const [id, timer] of timers)
        if (timer.due <= now) {
          timers.delete(id);
          timer.run();
        }
      return drawn();
    }

    for (const [width, compact] of [
      [120, false],
      [80, false],
      [40, false],
      [32, true],
      [30, true],
    ] as const)
      it(`leaves for the full hints at ${width} columns`, async () => {
        const h = await removeAlpha({ width, compact });
        const noted = await after(0);
        const note = width < 42 ? "removed 1  " : "removed 1 worktree  ";
        expect(noted).toContain(note);
        // The refresh has landed, and the note outlived it.
        expect(noted).not.toContain("alpha+");
        expect(h.refreshes()).toBe(1);
        expect(await after(1_900)).toContain(note);
        const gone = await after(200);
        expect(gone).not.toContain("removed");
        expect(gone).toContain("s ");
      });

    it("gives way to a newer flash, which gets its own two seconds", async () => {
      const h = await removeAlpha();
      await after(1_500);
      await h.keys.pressKey("o");
      expect(await after(1_900)).toContain("No GitHub PR on this row");
      expect(await after(200)).not.toContain("No GitHub PR on this row");
    });

    it("never takes down a refusal that replaced it", async () => {
      const h = await removeAlpha();
      await after(500);
      await h.keys.pressKey("x");
      const refused = await after(0);
      expect(refused).not.toContain("removed 1 worktree");
      expect(refused).toContain("The main checkout cannot be removed");
      expect(await after(5_000)).toContain("The main checkout cannot be removed");
    });

    it("never takes down the error of a reload that failed", async () => {
      await removeAlpha({
        reload: async () => new Response("", { status: 500 }),
      });
      const failed = await after(0);
      expect(failed).not.toContain("removed 1 worktree");
      expect(failed).toContain("500");
      expect(await after(5_000)).toContain("500");
    });

    it("uncovers a scan still running, and a scan that failed", async () => {
      await removeAlpha({ rescan: () => new Promise(() => {}) });
      expect(await after(0)).toContain("removed 1 worktree");
      expect(await after(2_100)).toContain("scanning…");
      destroyPanel();
      await removeAlpha({ rescan: () => Promise.reject(new Error("no gh")) });
      expect(await after(0)).toContain("removed 1 worktree");
      expect(await after(2_100)).toContain("no gh");
      expect(await after(5_000)).toContain("no gh");
    });
  });
  for (const result of [
    runResult([]),
    runResult([
      outcome(),
      outcome({
        path: "/repo/blocked",
        removed: false,
        error: "worktree became busy",
        steps: [{ step: "recheck", ok: false, detail: "active agent" }],
      }),
    ]),
  ]) {
    it(`retains the outcome screen for ${result.outcomes.length ? "partial failure" : "an empty run"} until explicitly reloaded`, async () => {
      const h = await mount({
        cursor: row().path,
        run: async () => Response.json(result),
      });
      await h.keys.pressKey("x");
      await h.keys.pressKey("y");
      const frame = await h.frame();
      expect(frame).toContain("enter back");
      if (result.outcomes.length) {
        expect(frame).toContain("Removed 1 of 2 worktrees");
        expect(frame).toContain("worktree became busy");
      } else expect(frame).toContain("No worktrees were removed");
      expect(h.scanCalls()).toBe(1);
      await h.keys.pressEnter();
      await h.frame();
      expect(h.scanCalls()).toBe(2);
    });
  }
  it("reads a removed line in a light theme, and leaves a failure red", async () => {
    try {
      applyTheme("catppuccin-latte");
      const h = await mount({
        cursor: row().path,
        run: async () =>
          Response.json(
            runResult([
              outcome(),
              outcome({
                path: "/repo/blocked",
                removed: false,
                error: "worktree became busy",
                steps: [{ step: "recheck", ok: false, detail: "active agent" }],
              }),
            ]),
          ),
      });
      await h.keys.pressKey("x");
      await h.keys.pressKey("y");
      await h.frame();
      const fg = (text: string) =>
        setup!
          .captureSpans()
          .lines.flatMap((line) => line.spans)
          .findLast((span) => span.text.includes(text))
          ?.fg.toInts();
      const ints = (color: string) => RGBA.fromHex(color).toInts();
      // `subtext` is 4.37:1 on Latte's own background.
      expect(fg("removed with branch")).toEqual(ints(theme.text));
      expect(fg("worktree became busy")).toEqual(ints(theme.red));
    } finally {
      resetTheme();
    }
  });
  it("keeps a removal in flight when a refresh's list lands under it", async () => {
    // `R`, then `x` `y` before the refreshed list answers: the list landing
    // mid-removal must not put the panel back on its list with the action
    // keys live while the POST is still out.
    let lists = 0;
    let releaseList: () => void = () => {};
    const refreshedList = new Promise<void>((done) => {
      releaseList = done;
    });
    let finishRun: (response: Response) => void = () => {};
    const run = new Promise<Response>((done) => {
      finishRun = done;
    });
    let removed = false;
    const h = await mount({
      cursor: row().path,
      list: async () => {
        if (++lists === 2) await refreshedList;
        return listResponse(removed ? [mainRow()] : [mainRow(), row()]);
      },
      run: () => run,
    });
    await h.keys.pressKey("R");
    // The refresh's classification answers; only its list is held.
    expect(await h.frame()).toContain("alpha+");
    await h.keys.pressKey("x");
    await h.keys.pressKey("y");
    expect(await h.frame()).toContain("Removing worktrees…");
    expect(h.posts).toHaveLength(1);
    releaseList();
    let frame = await h.frame();
    expect(frame).toContain("Removing worktrees…");
    expect(frame).not.toContain("alpha+");
    // The keys stay inert until the run answers: no second removal, no new
    // session, no copy.
    await h.keys.pressKey("x");
    await h.keys.pressKey("y");
    await h.keys.pressKey("n");
    await h.keys.pressKey("y");
    await h.frame();
    expect(h.posts).toHaveLength(1);
    expect(h.newDirs).toEqual([]);
    expect(h.copies).toEqual([]);
    removed = true;
    finishRun(Response.json(runResult([outcome()])));
    frame = await h.frame();
    expect(frame).not.toContain("Removing worktrees…");
    expect(frame).toContain("removed 1 worktree");
  });
  it("reports a failed removal request and allows an explicit retry of the reads", async () => {
    const h = await mount({
      cursor: row().path,
      run: async () =>
        Response.json({ error: "recheck refused" }, { status: 409 }),
    });
    await h.keys.pressKey("x");
    await h.keys.pressKey("y");
    expect(await h.frame()).toContain("recheck refused");
    expect(h.refreshes()).toBe(0);
    await h.keys.pressKey("R");
    expect(await h.frame()).toContain("alpha+");
  });
  for (const width of [120, 40]) {
    it(`tells a failed removal from a failed read in a narrowed panel at ${width} columns`, async () => {
      let listFails = false;
      const h = await mount({
        repo: "/repo",
        cursor: row().path,
        embedded: true,
        width,
        run: async () =>
          Response.json({ error: "recheck refused" }, { status: 409 }),
        list: async () =>
          listFails
            ? new Response("", { status: 500 })
            : Response.json({
                repos: [
                  { repoRoot: "/repo", repoName: "repo", worktrees: [row()] },
                ],
              }),
      });
      await h.keys.pressKey("x");
      await h.keys.pressKey("y");
      const removal = await h.frame();
      expect(removal).toContain("Removal failed in repo");
      expect(removal).not.toContain("Couldn't read worktrees");
      listFails = true;
      await h.keys.pressKey("R");
      const read = await h.frame();
      expect(read).toContain("Couldn't read worktrees in repo");
      expect(read).not.toContain("Removal failed");
    });
  }
  it("sends exact scoped paths, caller context and empty consent for an agent-free clean row", async () => {
    const previous = process.env.TMUX_PANE;
    process.env.TMUX_PANE = "%987";
    try {
      const h = await mount({ repo: "/repo", cursor: row().path });
      await h.keys.pressKey("x");
      await h.keys.pressKey("y");
      await h.frame();
      expect(h.posts).toEqual([
        {
          paths: [row().path],
          allowDirty: [],
          allowEndIdle: [],
          source: "picker",
          repo: "/repo",
          cwd: "/repo",
          callerPane: "%987",
        },
      ]);
    } finally {
      if (previous === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = previous;
    }
  });
  it("omits caller pane when not running inside tmux", async () => {
    const previous = process.env.TMUX_PANE;
    delete process.env.TMUX_PANE;
    try {
      const h = await mount({ cursor: row().path });
      await h.keys.pressKey("x");
      await h.keys.pressKey("y");
      await h.frame();
      expect(Object.hasOwn(h.posts[0]!, "callerPane")).toBe(false);
    } finally {
      if (previous !== undefined) process.env.TMUX_PANE = previous;
    }
  });
  it("keeps dirty and session consequences readable at sidebar width", async () => {
    const c = candidate({
      dirty: true,
      modified: 1,
      sessions: [session()],
      ignoredFiles: [".env"],
    });
    const h = await mount({
      width: 30,
      height: 30,
      cursor: c.path,
      scan: async () => ({ candidates: [c], skipped: [] }),
    });
    await h.keys.pressKey("x");
    expect((await h.frame()).replace(/│/g, " ").replace(/\s+/g, " ")).toContain(
      "Delete uncommitted work?",
    );
    await h.keys.pressKey("y");
    const frame = (await h.frame()).replace(/│/g, " ").replace(/\s+/g, " ");
    expect(frame).toContain("1 idle agent session");
    expect(frame).toContain("1 ignored file");
    expect(h.posts).toEqual([]);
  });
});

describe("Worktrees scrollbar thumb", () => {
  const width = 120;
  const many = (n: number) => [
    mainRow(),
    ...Array.from({ length: n - 1 }, (_, i) =>
      row({ path: `/repo/wt/r${i}`, name: `r${i}`, branch: `feat/r${i}` }),
    ),
  ];
  // Half-cells, the unit the slider sizes its thumb in.
  const thumb = (frame: string) =>
    frame
      .split("\n")
      .map((line) => [...line][width - 2])
      .reduce(
        (n, c) => n + (c === "█" ? 2 : c === "▀" || c === "▄" ? 1 : 0),
        0,
      );
  it("sizes to viewport over content on first render", async () => {
    const h = await mount({
      rows: many(61),
      width,
      height: 40,
      embedded: true,
    });
    // 62 lines (header + 61 rows) in a 37-line viewport (the footer bar
    // takes two): 74 * 37 / 62 = 44. The pinned slider drew 3; OpenTUI's
    // clamp alone draws 37 (half).
    expect(thumb(await h.frame())).toBe(44);
  });
  it("resizes when the list grows from fitting and when it shrinks", async () => {
    let rows = many(10);
    const h = await mount({
      width,
      height: 40,
      embedded: true,
      list: async () => listResponse(rows),
    });
    expect(await h.frame()).toContain("r8+");
    expect(thumb(await h.frame())).toBe(0);
    rows = many(61);
    await h.keys.pressKey("R");
    await h.frame();
    expect(thumb(await h.frame())).toBe(44);
    rows = many(45);
    await h.keys.pressKey("R");
    await h.frame();
    // 74 * 37 / 46 = 59.5, floored to 59, where the clamp would again draw 37.
    expect(thumb(await h.frame())).toBe(59);
  });
});

describe("status glyphs", () => {
  it("draws a waiting worktree with the session list's icon, not the background diamond", async () => {
    const h = await mount({
      width: 120,
      rows: [
        mainRow(),
        row({ sessions: [session({ id: "s2", status: "waiting" })] }),
      ],
      scan: async () => ({ candidates: [], skipped: [] }),
    });
    const line =
      (await h.frame()).split("\n").find((l) => l.includes("alpha")) ?? "";
    expect(line).toContain("■");
    expect(line).not.toContain("◆");
  });

  it("uses the same glyphs in the compact agent count", () => {
    const waiting = [
      session({ status: "waiting" }),
      session({ id: "s2", status: "idle" }),
    ];
    expect(describeSessions(waiting, true)).toBe("2 (1■)");
    expect(
      describeSessions(
        [session({ status: "working" }), session({ id: "s2" })],
        true,
      ),
    ).toBe("2 (1◐)");
  });
});

describe("two-line rows", () => {
  const NAMES = ["checkout-form", "search-index", "rate-limits", "a11y"];
  const rows = () => [
    mainRow(),
    ...NAMES.map((name, i) =>
      row({
        path: `/repo/wt/${name}`,
        name,
        branch: `feat/${name}`,
        dirty: { dirty: true, modified: 2, untracked: 1 },
        sessions: i === 0 ? [session()] : [],
      }),
    ),
  ];
  const scan = async (): Promise<ScanResponse> => ({
    candidates: [],
    skipped: [],
    open: NAMES.slice(0, 2).map((name, i) => ({
      path: `/repo/wt/${name}`,
      repoRoot: "/repo",
      branch: `feat/${name}`,
      pr: {
        number: 41 + i,
        state: "OPEN",
        url: `https://example.test/${41 + i}`,
        title: "",
      },
    })),
  });
  /** A row's two lines, found by its name. */
  const pair = (frame: string, name: string) => {
    const lines = frame.split("\n");
    const at = lines.findIndex((l) => l.includes(name));
    return [lines[at] ?? "", lines[at + 1] ?? ""] as const;
  };

  for (const embedded of [true, false])
    for (const width of [30, 35, 40])
      it(`puts the facts and agent under the name at ${width} columns${embedded ? "" : " in a border"}`, async () => {
        const h = await mount({
          width,
          embedded,
          compact: !embedded,
          rows: rows(),
          scan,
        });
        const frame = await h.frame();
        const [name, detail] = pair(frame, "checkout-form+");
        expect(name).not.toContain("#41");
        expect(detail).toContain("#41 open");
        expect(detail).toContain("3 dirty");
        // The agent's name gives way before a fact does; its glyph stays.
        expect(name).toContain("2 ● checkout-form+");
        if (width >= 40) expect(detail).toContain("Claude");
        // Nothing pushes the border, or wraps past it.
        for (const line of frame.split("\n").filter(Boolean)) {
          expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
          if (!embedded && /^│/.test(line)) expect(line).toMatch(/│$/);
        }
        // A short name leaves room for its whole branch.
        expect(pair(frame, "a11y+")[0]).toContain("feat/a11y");
        // Nothing to say about the main checkout, so no blank line for it.
        expect(pair(frame, "main checkout")[1]).toContain("checkout-form+");
        expect(wheelTraps(setup!.renderer)).toEqual([]);
      });

  for (const width of [80, 120])
    it(`keeps one line per row at ${width} columns`, async () => {
      const h = await mount({ width, embedded: true, rows: rows(), scan });
      const frame = await h.frame();
      const lines = frame.split("\n");
      const at = lines.findIndex((l) => l.includes("checkout-form+"));
      expect(lines[at]).toContain("feat/checkout");
      expect(lines[at]).toContain("PR #41 open");
      expect(lines[at]).toContain("Claude");
      expect(lines[at + 1]).toContain("search-index+");
      expect(lines[at + 2]).toContain("rate-limits+");
    });

  it("follows the list's own width when the preview takes half of 80", async () => {
    const h = await mount({
      width: 80,
      embedded: true,
      showPreview: true,
      rows: rows(),
      scan,
    });
    const [name, detail] = pair(await h.frame(), "checkout-form+");
    expect(name).not.toContain("#41");
    expect(detail).toContain("#41 open");
  });

  it("selects the row under a click on either of its lines, scrolled or not", async () => {
    const h = await mount({
      width: 35,
      height: 10,
      embedded: true,
      rows: rows(),
      scan,
    });
    for (const [name, line] of [
      ["checkout-form", 1],
      ["search-index", 0],
      ["search-index", 1],
    ] as const) {
      const lines = (await h.frame()).split("\n");
      const at = lines.findIndex((l) => l.includes(`${name}+`));
      await h.mouse.click(8, at + line);
      expect(h.memory()?.cursor).toBe(`/repo/wt/${name}`);
    }
    h.keys.pressKey("G");
    await h.frame();
    const lines = (await h.frame()).split("\n");
    expect(lines.join("\n")).not.toContain("main checkout");
    const at = lines.findIndex((l) => l.includes("rate-limits+"));
    await h.mouse.click(8, at + 1);
    expect(h.memory()?.cursor).toBe("/repo/wt/rate-limits");
  });

  for (const height of [10, 11])
    it(`keeps both lines of the cursor's row on screen at ${height} rows`, async () => {
      const h = await mount({
        width: 35,
        height,
        embedded: true,
        rows: rows(),
        scan,
      });
      await h.frame();
      const steps = [...Array(6).fill("j"), ...Array(6).fill("k")];
      for (const key of steps) {
        h.keys.pressKey(key);
        await h.frame();
        const frame = await h.frame();
        const name = h.memory()?.cursor?.split("/").at(-1);
        if (!name || !NAMES.includes(name)) continue;
        const [first, second] = pair(frame, `${name}+`);
        expect(first).toContain(`${name}+`);
        expect(second).toMatch(/dirty|modified/);
      }
    });

  it("keeps the cursor's row whole when its second line arrives late", async () => {
    let answer!: (value: ScanResponse) => void;
    const many = Array.from({ length: 12 }, (_, i) =>
      row({ path: `/repo/wt/w${i}`, name: `w${i}`, branch: `w${i}` }),
    );
    const h = await mount({
      width: 35,
      height: 12,
      embedded: true,
      rows: many,
      cursor: "/repo/wt/w11",
      scan: () => new Promise<ScanResponse>((done) => (answer = done)),
    });
    await h.frame();
    answer({
      candidates: [],
      skipped: many.map((r) => ({
        ...candidate(),
        path: r.path,
        reason: "branch not pushed",
      })),
      open: [],
    });
    await h.frame();
    await h.frame();
    expect(pair(await h.frame(), "w11+")[1]).toContain("branch not pushed");
  });

  it("finds and picks the right row while a search is open", async () => {
    const h = await mount({ width: 35, embedded: true, rows: rows(), scan });
    h.keys.pressKey("/");
    await h.frame();
    await h.keys.typeText("feat/");
    // Typing left the main checkout for the first match.
    h.keys.pressArrow("down");
    const frame = await h.frame();
    expect(frame).not.toContain("main checkout");
    expect(pair(frame, "search-index+")[1]).toContain("#42 open");
    h.keys.pressEnter();
    expect(h.newDirs).toEqual(["/repo/wt/search-index"]);
  });

  it("starts a second line that fills the row under the name", async () => {
    // Enough rows to show the scrollbar, which takes the spare column.
    const reason = "a reason long enough to be cut at the edge";
    const many = Array.from({ length: 12 }, (_, i) =>
      row({ path: `/repo/wt/w${i}`, name: `w${i}`, branch: `w${i}` }),
    );
    const h = await mount({
      width: 35,
      height: 12,
      embedded: true,
      rows: many,
      scan: async () => ({
        candidates: [],
        skipped: many.map((r) => ({ ...candidate(), path: r.path, reason })),
        open: [],
      }),
    });
    await h.frame();
    const [name, detail] = pair(await h.frame(), "w1+");
    expect(detail.indexOf("a reason")).toBe(name.indexOf("w1+"));
    expect(detail).toContain("…");
  });

  it("leaves a wheeled list where it is when a facts poll changes nothing", async () => {
    const facts = (): RepoFactsResponse => ({
      headerPR: true,
      repos: [{ repoRoot: "/repo", repoName: "repo" }],
    });
    const h = await mount({
      width: 35,
      height: 10,
      embedded: true,
      rows: rows(),
      scan,
      facts: facts(),
    });
    await h.frame();
    const box = findScrollBoxes(setup!.renderer)[0]!;
    box.scrollTo(3);
    await h.frame();
    expect(box.scrollTop).toBe(3);
    h.setFacts(facts());
    await h.frame();
    expect(box.scrollTop).toBe(3);
  });

  it("starts both lines on one column beside a preview, and with wide icons", async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      row({
        path: `/repo/wt/w${i}`,
        name: `w${i}-a-long-worktree-name-to-fill-it`,
        branch: `feat/w${i}-a-long-branch-name-to-fill-it`,
        dirty: { dirty: true, modified: 1, untracked: 0 },
        sessions: [session({ id: `s${i}` })],
      }),
    );
    for (const opts of [
      { width: 80, showPreview: true },
      { width: 35, iconStyle: "emoji" },
    ] as const) {
      const h = await mount({
        height: 12,
        embedded: true,
        rows: many,
        scan: async () => ({ candidates: [], skipped: [] }),
        ...opts,
      });
      await h.frame();
      const [name, detail] = pair(await h.frame(), "w1-a-long");
      const column = (line: string, text: string) =>
        Bun.stringWidth(line.slice(0, line.indexOf(text)));
      expect(column(detail, "1 modified")).toBe(column(name, "w1-a-long"));
      expect(column(name, "w1-a-long")).toBe("iconStyle" in opts ? 6 : 5);
      // The branch ends before the gap and the scrollbar's column.
      if ("showPreview" in opts) expect(name).toMatch(/feat\/\S*… {2}│/);
      expect(wheelTraps(setup!.renderer)).toEqual([]);
      setup!.renderer.destroy();
    }
  });

  it("keeps a lone agent's name when the icons are off", async () => {
    const h = await mount({
      width: 30,
      embedded: true,
      iconStyle: "none",
      rows: rows(),
      scan,
    });
    expect(pair(await h.frame(), "checkout-form+")[1]).toContain("Claude");
  });

  it("highlights both lines of the cursor's row, and marks both when active", async () => {
    const h = await mount({
      width: 40,
      embedded: true,
      rows: rows(),
      cursor: "/repo/wt/checkout-form",
      activeSessionId: "s1",
      scan,
    });
    const frame = await h.frame();
    const [name, detail] = pair(frame, "checkout-form+");
    expect(name).toMatch(/^▎/);
    expect(detail).toMatch(/^▎/);
    const at = frame.split("\n").indexOf(name);
    const spans = setup!.captureSpans().lines;
    const bg = (line: number) => spans[line]!.spans[0]!.bg.toString();
    expect(bg(at)).toBe(bg(at + 1));
    expect(bg(at)).not.toBe(bg(at + 2));
  });
});

describe("fitTwoLineName", () => {
  it("shares the line when both are long, and moves a branch it cannot fit", () => {
    // 40 columns: twenty for the name, the rest for the branch.
    expect(fitTwoLineName(29, "feat/some-distinct-branch", 33)).toEqual({
      name: 20,
      branch: 11,
      moved: "",
    });
    // 30 columns: the name takes the line.
    expect(fitTwoLineName(29, "feat/some-distinct-branch", 21)).toEqual({
      name: 21,
      branch: 0,
      moved: "feat/some-distinct-branch",
    });
    expect(fitTwoLineName(6, "feat/alpha", 21)).toEqual({
      name: 6,
      branch: 10,
      moved: "",
    });
    expect(fitTwoLineName(6, "", 21).moved).toBe("");
  });
});

describe("fitTwoLineDetail", () => {
  const phrases = [
    { text: "PR #68 merged", short: "#68 merged", fg: "a" },
    { text: "2 modified", short: "3 dirty", fg: "b" },
    { text: "1 untracked", short: "", fg: "b" },
  ];
  const text = (
    width: number,
    agents = { text: "Claude", optional: true },
    moved: string | null = null,
  ) => {
    const fitted = fitTwoLineDetail(
      phrases,
      agents,
      moved ? { text: moved, fg: "c" } : null,
      width,
    );
    return [fitted.facts.map((f) => f.text).join(""), fitted.agents];
  };
  it("shortens the facts, then drops a lone agent's name, never a count", () => {
    expect(text(46)).toEqual([
      "PR #68 merged  2 modified  1 untracked",
      "Claude",
    ]);
    expect(text(33)).toEqual(["#68 merged  3 dirty", "Claude"]);
    expect(text(21)).toEqual(["#68 merged  3 dirty", ""]);
    // Dropped for the fact it makes room for, even when the last still is cut.
    expect(
      fitTwoLineDetail(
        [...phrases, { text: "↑3 ↓2", fg: "d" }],
        { text: "Claude", optional: true },
        null,
        21,
      ).facts.map((f) => f.text),
    ).toEqual(["#68 merged", "  3 dirty"]);
    expect(text(21, { text: "3 (1■)", optional: false })).toEqual([
      "#68 merged",
      "3 (1■)",
    ]);
  });
  it("keeps a lone agent's name when dropping it shows no more", () => {
    const fitted = fitTwoLineDetail(
      [
        { text: "PR #12 ✓ approved", short: "#12 ✓ approved", fg: "a" },
        { text: "3 modified", short: "3 dirty", fg: "b" },
      ],
      { text: "Codex", optional: true },
      null,
      21,
    );
    expect(fitted.facts.map((f) => f.text)).toEqual(["#12 ✓ approved"]);
    expect(fitted.agents).toBe("Codex");
  });
  it("gives a moved branch only the room the facts leave", () => {
    const none = { text: "", optional: false };
    expect(text(60, none, "feat/some-distinct-branch")[0]).toBe(
      "PR #68 merged  2 modified  1 untracked  feat/some-distinct-…",
    );
    expect(text(32, none, "feat/some-distinct-branch")[0]).toBe(
      "#68 merged  3 dirty  feat/some-…",
    );
    expect(text(40, none, "feat/some-distinct-branch")[0]).toBe(
      "PR #68 merged  2 modified  1 untracked",
    );
  });
});

describe("table layout", () => {
  it("lines names, branches and agent counts up down the list", async () => {
    const h = await mount({
      width: 120,
      rows: [
        mainRow(),
        row({
          path: "/repo/wt/a",
          name: "a",
          branch: "feat/short",
          sessions: [session()],
        }),
        row({
          path: "/repo/wt/longer-name",
          name: "longer-name",
          branch: "feat/a-longer-branch",
          sessions: [session(), session({ id: "s2", status: "waiting" })],
        }),
      ],
      scan: async () => ({ candidates: [], skipped: [] }),
    });
    const lines = (await h.frame()).split("\n");
    const short = lines.find((l) => l.includes(" a+"))!;
    const long = lines.find((l) => l.includes("longer-name+"))!;
    // The branch column starts on the same column on both rows.
    expect(short.indexOf("feat/short")).toBe(long.indexOf("feat/a-longer"));
    // The agents column is right-aligned to one edge.
    const end = (line: string, text: string) =>
      line.indexOf(text) + text.length;
    expect(end(short, "Claude")).toBe(end(long, "1 waiting"));
  });

  // The default sidebar is 30 columns. The name and the agent count are what
  // a row is for, so a long name takes the first line and the branch moves to
  // the second, beside the count.
  for (const [width, count] of [
    [30, 12],
    [26, 2],
  ] as const) {
    it(`keeps the name and the whole agent count in a ${width}-column sidebar`, async () => {
      const sessions = Array.from({ length: count }, (_, i) =>
        session({ id: `s${i}`, status: "waiting" }),
      );
      const h = await mount({
        width,
        rows: [
          mainRow(),
          row({
            path: "/repo/wt/a-very-long-worktree-name-here",
            name: "a-very-long-worktree-name-here",
            branch: "feat/some-distinct-branch",
            sessions,
          }),
          row({ path: "/repo/wt/short", name: "short", branch: "fix/other" }),
        ],
        scan: async () => ({ candidates: [], skipped: [] }),
      });
      await h.frame();
      const lines = (await h.frame()).split("\n");
      const at = lines.findIndex((l) => l.includes("a-very"));
      expect(lines[at]).toMatch(/a-very\S*…/);
      // The branch the name left no room for leads the second line.
      expect(lines[at + 1]).toMatch(/^│ {5}feat\/\S*…/);
      expect(lines[at + 1]).toContain(`${count} (${count}■)`);
    });
  }

  it("leaves the main + N worktrees facts off the group header", async () => {
    const h = await mount({
      width: 120,
      rows: [mainRow(), row()],
      facts: {
        headerPR: true,
        repos: [
          {
            repoRoot: "/repo",
            repoName: "repo",
            worktrees: {
              updatedAt: 1,
              stale: false,
              value: {
                repoRoot: "/repo",
                repoName: "repo",
                worktrees: [
                  { path: "/repo", branch: "main", isMain: true },
                  { path: "/repo/wt/alpha", branch: "alpha", isMain: false },
                ],
              },
            },
          },
        ],
      },
      scan: async () => ({ candidates: [], skipped: [] }),
    });
    expect(await h.frame()).not.toContain("main + 1 worktree");
  });
});

describe("WorktreesPanel removal result", () => {
  const TRASH = "/repo/wt/.ccmux-trash-alpha-2026";
  const mixed = [
    outcome({
      steps: [
        {
          step: "deleting ignored",
          ok: true,
          detail: "1 ignored dir (notes/)",
        },
        { step: "move aside", ok: true, detail: TRASH },
      ],
    }),
    outcome({
      path: "/repo/wt/docs-typos",
      branch: "docs/typos",
      branchDeleted: false,
      steps: [
        {
          step: "delete branch",
          ok: false,
          detail:
            "docs/typos kept: error: the branch 'docs/typos' is not fully merged",
        },
      ],
    }),
    outcome({
      path: "/repo/wt/spike-grpc",
      removed: false,
      branchDeleted: false,
      error: "something is running in this worktree; nothing was deleted",
      steps: [
        {
          step: "refused",
          ok: false,
          detail: "%7 (nvim) is live in this directory",
        },
      ],
    }),
  ];
  async function results(width: number, embedded = true, outcomes = mixed) {
    const h = await mount({
      cursor: row().path,
      run: async () => Response.json(runResult(outcomes)),
      width,
      height: 24,
      embedded,
    });
    await h.keys.pressKey("x");
    await h.keys.pressKey("y");
    await h.frame();
    return h;
  }

  it("shows one aligned line per worktree, and no raw output", async () => {
    const h = await results(120);
    const frame = await h.frame();
    const at = (needle: string) =>
      frame.split("\n").find((line) => line.includes(needle)) ?? "";
    expect(frame).toContain("Removed 2 of 3 worktrees");
    expect(at("✓ alpha")).toMatch(/✓ alpha {7}removed with branch feat\/alpha/);
    expect(at("! docs-typos")).toContain(
      "! docs-typos  removed; branch docs/typos kept: not fully merged",
    );
    expect(at("✗ spike-grpc")).toContain(
      "✗ spike-grpc  not removed: something is running in this worktree (%7 nvim)",
    );
    expect(frame).not.toContain(".ccmux-trash");
    expect(frame).not.toContain("error:");
  });

  for (const embedded of [true, false]) {
    it(`has one footer, with the keys that work (${embedded ? "picker" : "overlay"})`, async () => {
      const frame = await (await results(100, embedded)).frame();
      expect(frame).toContain("enter back · d full log · j/k scroll");
      expect(frame).not.toContain("space mark");
      expect(frame).not.toContain("x remove");
    });
  }

  it("wraps under the name at a narrow width without losing the reason", async () => {
    const h = await results(36);
    const frame = await h.frame();
    const text = frame.replace(/\s+/g, " ");
    expect(text).toContain("✓ alpha: removed with branch");
    expect(text).toContain("kept: not fully merged");
    expect(text).toContain("(%7 nvim)");
    expect(frame).toContain("enter back · d full log");
    expect(wheelTraps(setup!.renderer)).toEqual([]);
  });

  it("opens and closes the full log with d", async () => {
    const h = await results(120);
    await h.keys.pressKey("d");
    const open = await h.frame();
    expect(open).toContain(`✓ move aside: ${TRASH}`);
    // The directories a removal took are named nowhere else.
    expect(open).toContain("1 ignored dir (notes/)");
    expect(open).toContain("! refused: %7 (nvim) is live in this directory");
    expect(open).toContain("d hide log");
    expect(wheelTraps(setup!.renderer)).toEqual([]);
    await h.keys.pressKey("d");
    expect(await h.frame()).not.toContain(".ccmux-trash");
  });

  it("doesn't log ignored files as deleted when the removal was refused", async () => {
    const ignored = (dir: string) => ({
      step: "deleting ignored",
      ok: true,
      detail: `1 ignored dir (${dir}/)`,
    });
    const h = await results(120, true, [
      outcome({
        removed: false,
        error: "something is running in this worktree; nothing was deleted",
        steps: [
          ignored("kept"),
          {
            step: "refused",
            ok: false,
            detail: "%7 (nvim) is live in this directory",
          },
        ],
      }),
      // A delete that failed partway may have taken them, so it still says so.
      outcome({
        path: "/repo/wt/partway",
        removed: false,
        error: "EACCES: permission denied",
        steps: [
          ignored("partway"),
          { step: "remove in place", ok: false, detail: "EACCES" },
        ],
      }),
    ]);
    await h.keys.pressKey("d");
    const frame = await h.frame();
    expect(frame).toContain("! refused: %7 (nvim) is live in this directory");
    expect(frame).not.toContain("(kept/)");
    expect(frame).toContain("deleting ignored: 1 ignored dir (partway/)");
  });
});

// OpenTUI 0.8 hands a wheel notch to the innermost scroller that can still
// move, and a `<text>` wrapped past a `height={1}` box is one: the list stayed
// at offset 0 for a notch per hidden line while the row walked through them.
describe("WorktreesPanel prune results wheel", () => {
  const failure = (name: string) =>
    outcome({
      path: `/home/erp/.t3/worktrees/ccmux/${name}`,
      removed: false,
      steps: [
        {
          step: "remove worktree",
          ok: false,
          detail: `fatal: '${name}' contains modified or untracked files, use --force to delete it`,
        },
      ],
    });

  async function narrowResults() {
    const outcomes = Array.from({ length: 12 }, (_, i) =>
      failure(`fix-prune-results-${i}`),
    );
    const harness = await mount({
      cursor: row().path,
      run: async () => Response.json(runResult(outcomes)),
      width: 36,
      height: 16,
    });
    await harness.keys.pressKey("x");
    await harness.keys.pressKey("y");
    await harness.frame();
    await harness.frame();
    const [box] = findScrollBoxes(setup!.renderer);
    return { harness, box: box! };
  }

  const lines = (frame: string) => frame.split("\n");
  const lineOf = (frame: string, needle: string) => {
    const y = lines(frame).findIndex((line) => line.includes(needle));
    expect(y, `"${needle}" is not on screen`).toBeGreaterThanOrEqual(0);
    return y;
  };

  it("moves the list on the first notch over a wrapped detail", async () => {
    const { harness, box } = await narrowResults();
    const before = await harness.frame();
    expect(box.scrollTop).toBe(0);

    await harness.mouse.scroll(12, lineOf(before, "contains"), "down");
    const after = await harness.frame();

    expect(box.scrollTop).toBe(1);
    // The list moved as one: every row went up a line, and none of them
    // scrolled its own text out from under the row.
    // Compared over the viewport's columns only: the thumb beside it moves
    // with the scroll too.
    const top = box.viewport.y;
    const text = (line: string | undefined) =>
      [...(line ?? "")]
        .slice(0, box.viewport.x + box.viewport.width)
        .join("");
    expect(text(lines(after)[top])).toBe(text(lines(before)[top + 1]));
  });

  it("moves the list when the notch lands on a continuation line", async () => {
    const { harness, box } = await narrowResults();
    const before = await harness.frame();

    await harness.mouse.scroll(12, lineOf(before, "files, use"), "down");
    await harness.frame();

    expect(box.scrollTop).toBe(1);
  });

  it("wheels back up to the top", async () => {
    const { harness, box } = await narrowResults();
    const y = lineOf(await harness.frame(), "contains");

    await harness.mouse.scroll(12, y, "down");
    await harness.mouse.scroll(12, y, "down");
    await harness.frame();
    expect(box.scrollTop).toBe(2);

    await harness.mouse.scroll(12, y, "up");
    await harness.frame();
    expect(box.scrollTop).toBe(1);
  });

  it("keeps the whole path and error readable at a narrow width", async () => {
    const { harness } = await narrowResults();
    const frame = await harness.frame();

    // The name is what tells two outcomes apart and the tail is the reason,
    // and this screen is the only place either is shown, so a row fitted down
    // to one line would stop the wheel fight by losing the answer.
    expect(frame).toContain("fix-prune-results-0");
    expect(frame.replace(/[\s│█]+/g, " ")).toContain("delete it");
    expect(frame).toContain("enter back");
    expect(wheelTraps(setup!.renderer)).toEqual([]);
  });
});

describe("removal wording", () => {
  const entry = (
    over: {
      isMain?: boolean;
      name?: string;
      reason?: string;
      removable?: boolean;
      sessions?: number;
    } = {},
  ) =>
    ({
      row: { isMain: over.isMain ?? false, name: over.name ?? "alpha" },
      skip: over.reason ? { reason: over.reason } : null,
      candidate: over.removable
        ? candidate({
            sessions: Array.from({ length: over.sessions ?? 0 }, () =>
              session(),
            ),
          })
        : null,
    }) as WorktreePanelRow;

  it("names a refused mark and how to clear it", () => {
    expect(
      removalRefusal([entry({ reason: "locked" })], "marks", "done"),
    ).toBe("Marked alpha is not removable: locked; Space clears its mark");
    expect(
      removalRefusal(
        [entry({ isMain: true }), entry({ name: "bravo" }), entry()],
        "marks",
        "done",
      ),
    ).toBe(
      "Marked bravo (+2 more) is not removable: its branch has not been merged; Space clears its mark",
    );
  });

  it("says why an unmarked row cannot go", () => {
    expect(removalRefusal([entry({ isMain: true })], "row", "done")).toBe(
      "The main checkout cannot be removed",
    );
    expect(removalRefusal([entry({ reason: "locked" })], "row", "done")).toBe(
      "Not removable: locked",
    );
    expect(removalRefusal([entry()], "row", "pending")).toBe(
      "Not removable: still scanning",
    );
    expect(removalRefusal([entry()], "row", "failed")).toBe(
      "Not removable: removal scan failed; R retries",
    );
    expect(removalRefusal([entry()], "row", "done")).toBe(
      "Not removable: its branch has not been merged",
    );
  });

  it("says what a marks, and what it left", () => {
    const rows = [
      entry({ isMain: true }),
      entry({ removable: true }),
      entry({ removable: true, sessions: 1 }),
      entry({ reason: "locked" }),
    ];
    expect(markAllNote(rows, "done")).toBe(
      "marked 2 removable (1 ends an idle agent); 1 not removable",
    );
    expect(markAllNote([entry({ removable: true })], "done")).toBe(
      "marked 1 removable",
    );
    expect(markAllNote([entry({ isMain: true })], "pending")).toBe(
      "Waiting for removal classification",
    );
    expect(markAllNote([entry({ isMain: true })], "failed")).toBe(
      "Removal scan failed; R retries",
    );
    expect(markAllNote([entry({ isMain: true })], "done")).toBe(
      "Nothing here is removable",
    );
  });

  it("names the worktrees whose idle agents a removal ends", () => {
    expect(
      removalDetails({
        includedDirty: 0,
        blockedDirty: 0,
        ignoredFiles: 0,
        endingSessions: 2,
        endingIn: ["g-two", "g-three"],
      }),
    ).toEqual(["ending 2 idle agent sessions in g-two, g-three"]);
  });

  it("names a lone target in the headline", () => {
    expect(describeRemoval(1, 1, "alpha-wt")).toBe(
      "Delete alpha-wt and its branch?",
    );
    expect(describeRemoval(1, 0, "alpha-wt")).toBe("Delete alpha-wt?");
    expect(describeRemoval(2, 2, "alpha-wt")).toBe(
      "Delete 2 worktrees and 2 branches?",
    );
  });

  it("lists several targets and caps the list", () => {
    expect(removalTargets(["a"])).toEqual([]);
    expect(removalTargets(["a", "b"])).toEqual(["a, b"]);
    expect(removalTargets(["a", "b", "c", "d", "e"])).toEqual([
      "a, b, c +2 more",
    ]);
  });
});

describe("bulk removal", () => {
  const paths = ["/repo/wt/alpha", "/repo/wt/bravo", "/repo/wt/charlie"];
  const rows = () => [
    mainRow(),
    ...paths.map((path) =>
      row({ path, name: path.split("/").at(-1)!, branch: path }),
    ),
  ];
  const scanned = (over: Partial<PruneCandidate>[] = []) =>
    Promise.resolve({
      candidates: paths.map((path, i) =>
        candidate({
          path,
          name: path.split("/").at(-1)!,
          branch: path,
          ...over[i],
        }),
      ),
      skipped: [],
    });

  it("removes the repo's removable rows from its header, past the main checkout", async () => {
    const h = await mount({ rows: rows(), scan: () => scanned() });
    await h.frame();
    await h.keys.pressKey("g");
    await h.keys.pressKey("g");
    await h.keys.pressKey("x");
    const frame = await h.frame();
    expect(frame).toContain("Delete 3 worktrees and 3 branches?");
    expect(frame).toContain("alpha, bravo, charlie");
    await h.keys.pressKey("y");
    await h.frame();
    expect(h.posts[0]?.paths).toEqual(paths);
  });

  it("marks only what can go, so a marks every removable row at once", async () => {
    const h = await mount({ rows: rows(), scan: () => scanned() });
    await h.frame();
    await h.keys.pressKey("a");
    await h.keys.pressKey("x");
    expect(await h.frame()).toContain("Delete 3 worktrees");
  });

  it("sends the consent with the run, for exactly the picked rows", async () => {
    const h = await mount({
      rows: rows(),
      scan: () =>
        scanned([
          {},
          { dirty: true, modified: 1 },
          { sessions: [session()] },
        ]),
    });
    await h.frame();
    await h.keys.pressKey("a");
    await h.keys.pressKey("x");
    await h.frame();
    await h.keys.pressKey("y"); // Include bravo, the dirty one.
    await h.frame();
    await h.keys.pressKey("y"); // Confirm.
    await h.frame();
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]).toMatchObject({
      paths,
      allowDirty: ["/repo/wt/bravo"],
      allowEndIdle: ["/repo/wt/charlie"],
    });
  });

  it("names a declined dirty row on the confirm and leaves it out of the run", async () => {
    const h = await mount({
      rows: rows(),
      scan: () => scanned([{}, { dirty: true, modified: 1 }]),
    });
    await h.frame();
    await h.keys.pressKey("a");
    await h.keys.pressKey("x");
    await h.frame();
    await h.keys.pressKey("n");
    const frame = await h.frame();
    expect(frame).toContain("skipping 1 dirty worktree (declined)");
    await h.keys.pressKey("y");
    await h.frame();
    expect(h.posts[0]?.paths).toEqual([paths[0], paths[2]]);
    expect(h.posts[0]?.allowDirty).toEqual([]);
  });

  it("says what a marked, including rows whose idle agents would end", async () => {
    const h = await mount({
      rows: rows(),
      scan: () => scanned([{}, {}, { sessions: [session()] }]),
    });
    await h.frame();
    await h.keys.pressKey("a");
    expect(await h.frame()).toContain(
      "marked 3 removable (1 ends an idle agent)",
    );
    await h.keys.pressKey("x");
    expect(await h.frame()).toContain("ending 1 idle agent session in charlie");
  });

  it("reports a failed scan instead of waiting on it", async () => {
    const h = await mount({
      rows: rows(),
      scan: async () => {
        throw new Error("scan exploded");
      },
    });
    await h.frame();
    await h.keys.pressKey("a");
    expect(await h.frame()).toContain("Removal scan failed; R retries");
    await h.keys.pressKey("j");
    await h.keys.pressKey("x");
    expect(await h.frame()).toContain(
      "Not removable: removal scan failed; R retries",
    );
    expect(h.posts).toEqual([]);
  });

  it("keeps the marks when the confirm is cancelled", async () => {
    const h = await mount({ rows: rows(), scan: () => scanned() });
    await h.frame();
    await h.keys.pressKey("a");
    await h.keys.pressKey("x");
    await h.frame();
    await h.keys.pressKey("n");
    const frame = await h.frame();
    expect(frame).not.toContain("Delete 3 worktrees");
    expect(frame).toContain("✓");
    expect(h.posts).toEqual([]);
  });

  it("shows why the scan skipped a row", async () => {
    const h = await mount({
      rows: rows(),
      scan: () =>
        Promise.resolve({
          candidates: [],
          skipped: [
            {
              path: paths[0]!,
              repoRoot: "/repo",
              branch: "feat/alpha",
              reason: "has unpushed commits",
            },
          ],
        }),
    });
    expect(await h.frame()).toContain("has unpushed commits");
  });
});

describe("Worktrees search", () => {
  const web = (name: string, over: Partial<WorktreeRow> = {}) =>
    row({
      path: `/orbit-web/wt/${name}`,
      repoRoot: "/orbit-web",
      repoName: "orbit-web",
      name,
      branch: `feat/${name}`,
      ...over,
    });
  const rows = () => [
    web("main checkout", { path: "/orbit-web", branch: "main", isMain: true }),
    web("login-form", { sessions: [session()] }),
    web("xray-nav"),
    web("cache", { branch: "fix/stale-reads" }),
    web("limits", {
      path: "/api-server/wt/limits",
      repoRoot: "/api-server",
      repoName: "api-server",
    }),
  ];
  const paths = ["login-form", "xray-nav", "cache"].map(
    (name) => `/orbit-web/wt/${name}`,
  );
  const scan = async (): Promise<ScanResponse> => ({
    candidates: paths.map((path, i) =>
      candidate({
        path,
        name: path.split("/").at(-1)!,
        pr: {
          number: 41 + i,
          url: "u",
          state: "MERGED",
          title: ["Add the sign-in form", "Keyboard shortcuts", "Reads"][i],
        },
      }),
    ),
    skipped: [],
  });
  const facts: RepoFactsResponse = {
    headerPR: true,
    repos: [
      {
        repoRoot: "/api-server",
        repoName: "api-server",
        branchPRs: {
          "feat/limits": {
            updatedAt: 0,
            stale: false,
            value: [{ id: "17", href: "u", title: "Throttle noisy clients" }],
          },
        },
      },
    ],
  };
  const list = async (url: URL) =>
    listResponse(
      rows()
        .map((r) => ({ ...r, repoName: r.repoRoot.slice(1) }))
        .filter((r) =>
          [null, r.repoRoot].includes(url.searchParams.get("repo")),
        ),
    );
  const open = async (opts: Parameters<typeof mount>[0] = {}) => {
    const h = await mount({ list, scan, facts, cursor: paths[1], ...opts });
    await h.frame();
    return h;
  };
  const search = async (h: Awaited<ReturnType<typeof open>>, text: string) => {
    h.keys.pressKey("/");
    await h.frame();
    await h.keys.typeText(text);
    return h.frame();
  };
  const escape = () => deliverEscape(setup!.renderer);
  /** The names of the rows on screen. */
  const listed = (frame: string) =>
    ["main checkout", "login-form", "xray-nav", "cache", "limits"].filter(
      (name) =>
        frame.includes(name === "main checkout" ? `⌂ ${name}` : `${name}+`),
    );

  it("types every letter that is a shortcut, over a row that could go", async () => {
    const navigated: string[] = [];
    const h = await open({
      onNavigate: (event) => {
        navigated.push(event.name);
        return false;
      },
    });
    h.keys.pressKey("/");
    await h.frame();
    navigated.length = 0;
    // One at a time: `x` then `y` is what used to delete the worktree.
    for (const key of "xyYXnNasAdDrRozmgGqWhlPj 19-=:?") {
      h.keys.pressKey(key);
      expect(await h.frame()).not.toContain("Remove worktrees?");
    }
    expect(await h.frame()).toContain("/ xyYXnNasAdDrRozmgGqWhlPj 19-=:?");
    expect(navigated).toEqual([]);
    expect(h.posts).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(h.copies).toEqual([]);
    expect(h.newDirs).toEqual([]);
    expect(h.jumps).toEqual([]);
    expect(h.scopes).toEqual([]);
    expect(h.reviews).toEqual([]);
    expect(h.refreshes()).toBe(0);
    expect(h.closes()).toBe(0);
    expect(h.memory()?.marks).toEqual([]);
  });

  it("matches the name, branch, repo, and PR number and title", async () => {
    for (const [query, names] of [
      ["XRAY", ["xray-nav"]],
      ["stale-reads", ["cache"]],
      ["main checkout", ["main checkout"]],
      ["api-serv", ["limits"]],
      ["#42", ["xray-nav"]],
      ["pr #17", ["limits"]],
      // Neither title is on a row: one comes with the scan, one with the facts.
      ["sign-in", ["login-form"]],
      ["noisy", ["limits"]],
    ] as const) {
      const h = await open();
      expect([query, listed(await search(h, query))]).toEqual([
        query,
        [...names],
      ]);
      destroyPanel();
    }
  });

  it("counts what matched, drops the other repos, and Esc brings them back", async () => {
    const h = await open();
    const frame = await search(h, "feat/");
    expect(frame).toContain("▾ api-server (1)");
    expect(frame).toContain("▾ orbit-web (2)");
    await h.keys.typeText("x");
    const narrower = await h.frame();
    expect(narrower).toContain("▾ orbit-web (1)");
    expect(narrower).not.toContain("api-server");
    expect(narrower).toContain("type to search");

    escape();
    const cleared = await h.frame();
    expect(cleared).not.toContain("Filter worktrees");
    expect(cleared).toContain("▾ orbit-web (4)");
    expect(listed(cleared)).toHaveLength(5);
    // The first Esc left the search, not the view.
    expect(h.closes()).toBe(0);
    escape();
    expect(h.closes()).toBe(1);
  });

  it("looks only in the repo the filter is on, and s still flips it after", async () => {
    const h = await open({ repo: "/orbit-web" });
    expect(await search(h, "limits")).toContain(
      'Nothing matches "limits" in orbit-web',
    );
    // `s` is a letter until the input closes.
    await h.keys.typeText("s");
    expect(h.scopes).toEqual([]);
    escape();
    await h.frame();
    h.keys.pressKey("s");
    await h.frame();
    expect(h.scopes).toEqual([null]);
    expect(listed(await search(h, "limits"))).toEqual(["limits"]);
    await h.keys.typeText("zzz");
    expect(await h.frame()).toContain('Nothing matches "limitszzz" ');
  });

  it("goes to what it found on Enter, from a header or a folded repo too", async () => {
    const h = await open();
    h.keys.pressKey("g");
    h.keys.pressKey("g");
    h.keys.pressKey("-");
    expect(listed(await h.frame())).toEqual([]);
    expect(listed(await search(h, "l"))).toContain("limits");
    await h.keys.typeText("ogin");
    expect(listed(await h.frame())).toEqual(["login-form"]);
    h.keys.pressEnter();
    expect(h.jumps).toEqual(["s1"]);
  });

  it("opens the folded repo of the row it was on when Esc closes it", async () => {
    const h = await open();
    h.keys.pressKey("-");
    // It starts on api-server's match, and moves past the next header: only
    // the row the cursor ends on decides what opens.
    await search(h, "feat/");
    h.keys.pressKey("n", { ctrl: true });
    h.keys.pressKey("n", { ctrl: true });
    const found = h.memory()?.cursor;
    escape();
    const frame = await h.frame();
    expect(found).toBe(paths[0]);
    expect(h.memory()?.cursor).toBe(found);
    expect(listed(frame)).toEqual([
      "main checkout",
      "login-form",
      "xray-nav",
      "cache",
    ]);
    expect(h.memory()?.collapsed).toEqual(["/api-server"]);
  });

  it("leaves folded repos closed when Esc finds no row under the cursor", async () => {
    const h = await open();
    h.keys.pressKey("-");
    // Up from the only match is its repo's header.
    await search(h, "login");
    h.keys.pressArrow("up");
    expect(h.memory()?.cursor).toBe("repo:/orbit-web");
    escape();
    expect(listed(await h.frame())).toEqual([]);
    expect(h.memory()?.cursor).toBe("repo:/orbit-web");

    await search(h, "zzz");
    escape();
    expect(listed(await h.frame())).toEqual([]);
    expect(h.memory()?.collapsed).toHaveLength(2);
  });

  // `x` `y` typed after the removal ends would ask for, and answer, another.
  for (const [ending, respond, shown] of [
    ["finishes", () => Response.json(runResult([outcome()])), "xray-nav+"],
    [
      "keeps one",
      () =>
        Response.json(
          runResult([outcome({ removed: false, error: "worktree is busy" })]),
        ),
      "worktree is busy",
    ],
    [
      "fails",
      () => Response.json({ error: "recheck refused" }, { status: 409 }),
      "recheck refused",
    ],
  ] as const)
    it(`keeps typing when the removal it was opened during ${ending}`, async () => {
      let finish: (response: Response) => void = () => {};
      const run = new Promise<Response>((done) => {
        finish = done;
      });
      const navigated: string[] = [];
      const h = await open({
        run: () => run,
        onNavigate: (event) => {
          navigated.push(event.name);
          return false;
        },
      });
      h.keys.pressKey("x");
      await h.frame();
      h.keys.pressKey("y");
      await h.frame();
      navigated.length = 0;
      await search(h, "x");
      expect(await h.frame()).toContain("Removing worktrees…");
      h.keys.pressEnter();
      finish(respond());
      await h.frame();
      expect(await h.frame()).toContain(shown);
      // One at a time, each one a shortcut or an answer on some screen.
      for (const key of "ray-navyhlqrRnXs") {
        h.keys.pressKey(key);
        expect(await h.frame()).not.toContain("Remove worktrees?");
      }
      expect(await h.frame()).toContain("/ xray-navyhlqrRnXs");
      expect(h.posts).toHaveLength(1);
      expect(navigated).toEqual([]);
      expect(h.jumps).toEqual([]);
      expect(h.newDirs).toEqual([]);
      expect(h.kills).toEqual([]);
      expect(h.scopes).toEqual([]);
      expect(h.copies).toEqual([]);
      expect(h.closes()).toBe(0);
    });

  it("keeps its place when an arrow is pressed on an empty result", async () => {
    const h = await open();
    await search(h, "zzz");
    h.keys.pressArrow("down");
    escape();
    await h.frame();
    expect(h.memory()?.cursor).toBe(paths[1]);
  });

  it("shows why a removal failed while the input is open, and picks nothing there", async () => {
    const h = await open({
      cursor: paths[0],
      run: async () =>
        Response.json({ error: "recheck refused" }, { status: 409 }),
    });
    h.keys.pressKey("x");
    await h.frame();
    h.keys.pressKey("y");
    await h.frame();
    const frame = await search(h, "login");
    expect(frame).toContain("Removal failed");
    expect(frame).toContain("recheck refused");
    h.keys.pressEnter();
    expect(h.jumps).toEqual([]);
    expect(h.newDirs).toEqual([]);
  });

  it("goes back to the list to search from the removal results", async () => {
    const h = await open({
      run: async () =>
        Response.json({
          outcomes: [outcome({ removed: false, error: "worktree is busy" })],
          state: [],
          dryRun: false,
        }),
    });
    h.keys.pressKey("x");
    await h.frame();
    h.keys.pressKey("y");
    expect(await h.frame()).toContain("worktree is busy");
    expect(listed(await search(h, "cache"))).toEqual(["cache"]);
  });

  it("leaves the preview where it is when nothing matches", async () => {
    const h = await open({ embedded: true, showPreview: true, width: 120 });
    const line = (frame: string) =>
      frame.split("\n").findIndex((l) => l.includes("│"));
    const before = line(await search(h, "xray"));
    expect(before).toBeGreaterThan(-1);
    await h.keys.typeText("zzz");
    const frame = await h.frame();
    expect(frame).toContain("Nothing matches");
    expect(line(frame)).toBe(before);
  });

  it("moves with the arrows and ctrl-n/ctrl-p while typing", async () => {
    const h = await open({ cursor: paths[0] });
    await search(h, "orbit-web");
    h.keys.pressArrow("down");
    expect(h.memory()?.cursor).toBe(paths[1]);
    h.keys.pressKey("n", { ctrl: true });
    expect(h.memory()?.cursor).toBe(paths[2]);
    h.keys.pressArrow("up");
    h.keys.pressKey("p", { ctrl: true });
    expect(h.memory()?.cursor).toBe(paths[0]);
  });

  it("keeps marks a search hides, and confirms the full count once it is closed", async () => {
    const h = await open();
    h.keys.pressKey("a");
    const frame = await search(h, "xray");
    expect(frame.match(/✓/g)).toHaveLength(1);
    await h.keys.typeText("x");
    expect(await h.frame()).not.toContain("Remove worktrees?");
    escape();
    expect((await h.frame()).match(/✓/g)).toHaveLength(3);
    h.keys.pressKey("x");
    const confirm = await h.frame();
    expect(confirm).toContain("Delete 3 worktrees");
    expect(confirm).toContain("login-form, xray-nav, cache");
    expect(h.posts).toEqual([]);
  });

  it("keeps typing after a click on a row", async () => {
    const h = await open();
    const frame = await search(h, "orbit");
    const line = frame.split("\n").findIndex((l) => l.includes("cache+"));
    await h.mouse.click(12, line);
    expect(h.memory()?.cursor).toBe(paths[2]);
    await h.keys.typeText("-web");
    expect(await h.frame()).toContain("/ orbit-web");
  });

  it("reopens on a carried query with the input focused", async () => {
    const h = await open({
      memory: {
        scope: null,
        cursor: paths[2]!,
        marks: [],
        collapsed: [],
        filter: "cach",
      },
    });
    expect(listed(await h.frame())).toEqual(["cache"]);
    await h.keys.typeText("e");
    expect(await h.frame()).toContain("/ cache");
    expect(h.memory()?.filter).toBe("cache");
  });

  it("searches in the sidebar's panel at 32 columns", async () => {
    const h = await open({ compact: true, width: 32, repo: "/orbit-web" });
    const frame = await search(h, "#42");
    expect(frame).toContain("Worktrees · orbit-web");
    expect(frame).toContain("/ #42");
    expect(frame).toContain("▾ orbit-web (1)");
    expect(frame).toContain("type to search");
    await h.keys.typeText("x");
    expect(await h.frame()).toContain('Nothing matches "#42x"');
    expect(h.posts).toEqual([]);
  });
});

describe("removable group", () => {
  const at = (name: string, repo = "/repo") => `${repo}/wt/${name}`;
  const wt = (name: string, over: Partial<WorktreeRow> = {}) =>
    row({ path: at(name), name, branch: `feat/${name}`, ...over });
  const other = (name: string, over: Partial<WorktreeRow> = {}) =>
    wt(name, {
      path: at(name, "/other"),
      repoRoot: "/other",
      repoName: "other",
      ...over,
    });
  const gone = (path: string) =>
    candidate({
      path,
      name: path.split("/").at(-1)!,
      reason: "upstream-gone",
      detail: "upstream gone",
    });
  /** Git's order, with what can go scattered through it. */
  const rows = () => [
    mainRow(),
    wt("alpha"),
    wt("bravo"),
    wt("charlie"),
    wt("delta"),
  ];
  const removable = [at("alpha"), at("charlie")];
  const scanOf = (paths: string[]): ScanResponse => ({
    candidates: paths.map(gone),
    skipped: [],
  });
  const PLAIN = ["main", "alpha", "bravo", "charlie", "delta"];
  const GROUPED = [
    "main",
    "bravo",
    "delta",
    "removable (2)",
    "alpha",
    "charlie",
  ];
  /** The rows and labels on screen, top to bottom. */
  const listed = (frame: string) =>
    frame.split("\n").flatMap((line) => {
      const label = /─ (removable \(\d+\)) ─/.exec(line);
      const name = /(⌂ main)|([a-z]+)\+/.exec(line);
      return label ? [label[1]!] : name ? [name[2] ?? "main"] : [];
    });
  const lineOf = (frame: string, text: string) =>
    frame.split("\n").findIndex((line) => line.includes(text));
  /** A mount whose scan is held until `answer`. Each read replaces it. */
  const held = async (opts: Parameters<typeof mount>[0] = {}) => {
    let settle!: { done: (s: ScanResponse) => void; fail: (e: Error) => void };
    const h = await mount({
      rows: rows(),
      scan: () =>
        new Promise<ScanResponse>((done, fail) => {
          settle = { done, fail };
        }),
      ...opts,
    });
    return {
      ...h,
      answer: async (paths: string[] = removable) => {
        settle.done(scanOf(paths));
        await h.frame();
        return h.frame();
      },
      fail: async () => {
        settle.fail(new Error("offline"));
        await h.frame();
        return h.frame();
      },
    };
  };

  it("collects each repo's removable rows below the rest, and only once the scan answers", async () => {
    const h = await held({
      rows: undefined,
      list: async () =>
        listResponse([
          ...rows(),
          other("main checkout", {
            path: "/other",
            branch: "main",
            isMain: true,
          }),
          other("echo"),
        ]),
    });
    expect(listed(await h.frame())).toEqual(["main", "echo", ...PLAIN]);
    const frame = await h.answer();
    expect(listed(frame)).toEqual(["main", "echo", ...GROUPED]);
    // The numbers follow the rows, past the label.
    expect(frame).toContain(" 5   delta+");
    expect(frame).toContain(" 6   alpha+");
    for (const name of ["alpha+", "charlie+"])
      expect(frame.split("\n")[lineOf(frame, name)]).toContain("branch gone");
  });

  it("holds exactly the rows a marks", async () => {
    const h = await held();
    await h.answer();
    h.keys.pressKey("a");
    const frame = await h.frame();
    const label = lineOf(frame, "removable (2)");
    const marked = frame
      .split("\n")
      .flatMap((line, i) => (line.includes("✓") ? [i] : []));
    expect(marked).toEqual([label + 1, label + 2]);
    expect(h.memory()?.marks).toEqual(removable);
  });

  it("shows an answer that is not a list as a failed read", async () => {
    const h = await mount({
      width: 160,
      embedded: true,
      list: async () => Response.json({}),
    });
    await h.frame();
    expect(await h.frame()).toContain("TypeError");
    h.keys.pressKey("x");
    expect(await h.frame()).not.toContain("Remove worktrees?");
  });

  it("keeps the plain list when the scan fails", async () => {
    const h = await held();
    const frame = await h.fail();
    expect(listed(frame)).toEqual(PLAIN);
    expect(frame).not.toContain("a mark removable");
  });

  it("goes back to the plain list on a refresh until the new scan answers", async () => {
    const h = await held({ cursor: at("charlie") });
    await h.answer();
    h.keys.pressKey(" ");
    h.keys.pressKey("R");
    expect(listed(await h.frame())).toEqual(PLAIN);
    // Not removable while unclassified, whatever the last scan said.
    h.keys.pressKey("x");
    expect(await h.frame()).not.toContain("Remove worktrees?");
    expect(listed(await h.answer([at("bravo")]))).toEqual([
      "main",
      "alpha",
      "charlie",
      "delta",
      "removable (1)",
      "bravo",
    ]);
    expect(h.memory()?.cursor).toBe(at("charlie"));
    expect(h.memory()?.marks).toEqual([at("charlie")]);
  });

  it("goes back to the plain list after a removal until the new scan answers", async () => {
    let live = rows();
    const h = await held({
      cursor: at("alpha"),
      list: async () => listResponse(live),
      run: async () => {
        live = live.filter((r) => r.name !== "alpha");
        return Response.json(runResult([outcome()]));
      },
    });
    await h.answer();
    h.keys.pressKey("x");
    await h.frame();
    h.keys.pressKey("y");
    await h.frame();
    expect(h.posts[0]?.paths).toEqual([at("alpha")]);
    expect(listed(await h.frame())).toEqual([
      "main",
      "bravo",
      "charlie",
      "delta",
    ]);
    expect(listed(await h.answer([at("charlie")]))).toEqual([
      "main",
      "bravo",
      "delta",
      "removable (1)",
      "charlie",
    ]);
  });

  it("keeps the cursor and the marks on their worktrees when rows move", async () => {
    const h = await held({ cursor: at("alpha") });
    h.keys.pressKey(" ");
    h.keys.pressKey("j");
    h.keys.pressKey("j");
    expect(h.memory()?.cursor).toBe(at("charlie"));
    const frame = await h.answer();
    expect(h.memory()?.cursor).toBe(at("charlie"));
    expect(h.memory()?.marks).toEqual([at("alpha")]);
    expect(frame.split("\n")[lineOf(frame, "alpha+")]).toContain("✓");
    h.keys.pressKey("y");
    expect(h.copies).toEqual([at("charlie")]);
    // The mark, not whichever row now sits where it was.
    h.keys.pressKey("x");
    expect(await h.frame()).toContain("Delete alpha and its branch?");
  });

  for (const [key, acted] of [
    ["x", (h: { posts: { paths?: unknown }[] }) => h.posts[0]?.paths],
    ["y", (h: { copies: string[] }) => h.copies],
  ] as const)
    it(`acts on the cursor's worktree when ${key} lands before the regroup is drawn`, async () => {
      let settle!: (scan: ScanResponse) => void;
      const h = await mount({
        rows: rows(),
        cursor: at("alpha"),
        scan: () => new Promise((done) => (settle = done)),
      });
      settle(scanOf(removable));
      // Settled, not painted: the frame on screen is still the plain list.
      await new Promise((done) => setTimeout(done, 0));
      expect(listed(setup!.captureCharFrame())).toEqual(PLAIN);
      h.keys.pressKey(key);
      if (key === "x") {
        await h.frame();
        h.keys.pressKey("y");
        await h.frame();
      }
      expect(acted(h)).toEqual([at("alpha")]);
    });

  it("is a label: the cursor steps over it and a click on it does nothing", async () => {
    const h = await held({ cursor: at("delta"), embedded: true });
    const frame = await h.answer();
    h.keys.pressKey("j");
    expect(h.memory()?.cursor).toBe(at("alpha"));
    h.keys.pressKey("k");
    expect(h.memory()?.cursor).toBe(at("delta"));
    const before = h.memory();
    const label = lineOf(frame, "removable (2)");
    for (const x of [1, 8, 60]) await h.mouse.click(x, label);
    expect(h.memory()).toEqual(before);
    // The row under it is still the row a click there picks.
    await h.mouse.click(8, label + 1);
    expect(h.memory()?.cursor).toBe(at("alpha"));
    h.keys.pressKey("j");
    expect(h.memory()?.cursor).toBe(at("charlie"));
    expect(wheelTraps(setup!.renderer)).toEqual([]);
  });

  it("numbers and scrolls rows as drawn, with the label's line counted", async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      wt(`w${String.fromCharCode(97 + (i % 26))}${i > 25 ? "z" : ""}`),
    );
    const last = many.at(-1)!.path;
    const h = await held({
      rows: many,
      cursor: many[0]!.path,
      width: 32,
      height: 14,
      compact: true,
    });
    // The cursor's own row goes to the bottom, and stays in view.
    const frame = await h.answer([many[0]!.path]);
    expect(listed(frame).slice(-2)).toEqual(["removable (1)", "wa"]);
    h.keys.pressKey("k");
    expect(h.memory()?.cursor).toBe(last);
    h.keys.pressKey("g");
    h.keys.pressKey("g");
    expect(await h.frame()).toContain(" 1   wb+");
    h.keys.pressKey("G");
    expect(listed(await h.frame()).at(-1)).toBe("wa");
    h.keys.pressKey("1");
    expect(h.newDirs).toEqual([many[1]!.path]);
  });

  it("offers a in the footer only while a removable row is listed", async () => {
    const h = await held({ width: 120, embedded: true });
    expect(await h.frame()).not.toContain("a mark removable");
    const footer = (await h.answer()).trimEnd().split("\n").at(-1)!;
    for (const hint of ["a mark removable", "x remove", "/ search"])
      expect(footer).toContain(hint);
    h.keys.pressKey("-");
    const folded = await h.frame();
    expect(folded).toContain("▸ repo (5)");
    expect(listed(folded)).toEqual([]);
    expect(folded).not.toContain("a mark removable");
  });

  it("drops a from the footer while a removal runs, when it does nothing", async () => {
    const h = await held({
      cursor: at("alpha"),
      width: 130,
      embedded: true,
      run: () => new Promise<Response>(() => {}),
    });
    expect(await h.answer()).toContain("a mark removable");
    h.keys.pressKey("x");
    await h.frame();
    h.keys.pressKey("y");
    const frame = await h.frame();
    expect(frame).toContain("Removing worktrees…");
    expect(frame).not.toContain("a mark removable");
  });

  it("counts what a search leaves, and goes when it leaves none", async () => {
    const h = await held();
    await h.answer();
    h.keys.pressKey("/");
    await h.frame();
    await h.keys.typeText("feat/a");
    expect(listed(await h.frame())).toEqual(["removable (1)", "alpha"]);
    deliverEscape(setup!.renderer);
    h.keys.pressKey("/");
    await h.frame();
    await h.keys.typeText("bravo");
    expect(listed(await h.frame())).toEqual(["bravo"]);
  });

  it("leaves what Space and x do on a repo header alone", async () => {
    const h = await held();
    await h.answer();
    h.keys.pressKey("g");
    h.keys.pressKey("g");
    h.keys.pressKey("x");
    expect(await h.frame()).toContain("alpha, charlie");
    h.keys.pressKey("n");
    h.keys.pressKey(" ");
    expect(new Set(h.memory()?.marks)).toEqual(
      new Set(rows().map((r) => r.path)),
    );
  });

  for (const [width, compact] of [
    [120, false],
    [80, false],
    [40, false],
    [32, true],
    [30, true],
  ] as const)
    it(`keeps the label on one line, to the rows' last column, at ${width}${compact ? " in the sidebar" : ""}`, async () => {
      const h = await held({ width, compact, embedded: !compact });
      const lines = (await h.answer()).split("\n");
      const label = lines.filter((line) => line.includes("removable ("));
      expect(label).toHaveLength(1);
      const end = (line: string) => line.replace(/[│\s]+$/, "").length;
      expect(label[0]).toContain("   ─ removable (2) ──");
      expect(end(label[0]!)).toBe(
        end(lines.find((line) => line.includes("▾ repo"))!),
      );
      expect(listed(lines.join("\n"))).toEqual(GROUPED);
    });
});
