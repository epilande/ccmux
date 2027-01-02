import { describe, it, expect, afterEach, spyOn } from "bun:test";
import { testRender } from "@opentui/solid";
import { createMockMouse, MouseButtons } from "@opentui/core/testing";
import { batch, createSignal } from "solid-js";
import { RGBA } from "@opentui/core";
import { theme } from "../theme";
import { SessionList, isActivePaneRow } from "./SessionList";
import { createTUIStore, TickContext } from "../store";
import {
  mockEnrichedSession,
  emptySummary,
  membersFromSummary,
  expectContentSizedThumb,
  findScrollBoxes,
  scrollbarThumb,
  wheelTraps,
} from "./test-helpers";
import {
  buildFlatItems,
  flatItemIdentity,
  NEEDS_YOU_GROUP_KEY,
  type FlatItem,
} from "../utils/grouping";
import { getAgentShortCode } from "../../lib/agents";
import { displayWidth } from "../utils/format";

type Setup = Awaited<ReturnType<typeof testRender>>;
let setup: Setup;
let fetchSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  setup?.renderer.destroy();
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
});

function makeHeader(label: string, count: number, groupKey?: string): FlatItem {
  return {
    type: "header",
    groupKey: groupKey ?? label,
    label,
    count,
    collapsed: false,
    members: membersFromSummary({ ...emptySummary(), idle: count }),
  };
}

function makeSessionItem(
  id: string,
  groupKey: string,
  overrides?: Parameters<typeof mockEnrichedSession>[0],
): FlatItem {
  return {
    type: "session",
    groupKey,
    filteredSession: {
      session: mockEnrichedSession({ id, ...overrides }),
      highlights: null,
    },
  };
}

describe("SessionList shared repository facts", () => {
  const rows = (roots: string[]) =>
    roots.map((root, index) => ({
      session: mockEnrichedSession({
        id: root,
        project: `project-${index}`,
        cwd: root,
        mainRepoRoot: root,
        tmuxTarget: "dev:1.0",
      }),
      highlights: null,
    }));
  const facts: import("../../daemon/repo-facts").RepoFactsResponse = {
    headerPR: true,
    repos: [
      {
        repoRoot: "/code/a",
        repoName: "a",
        worktrees: {
          updatedAt: 1,
          stale: false,
          value: {
            repoRoot: "/code/a",
            repoName: "a",
            worktrees: [
              { path: "/code/a", branch: "main", isMain: true },
              { path: "/code/a-one", branch: "one", isMain: false },
              { path: "/code/a-two", branch: "two", isMain: false },
            ],
          },
        },
      },
    ],
  };

  it("renders updated shared counts without starting a second worktree request", async () => {
    const [data, setData] = createSignal<typeof facts>({
      repos: [],
      headerPR: true,
    });
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ repos: [] }),
    );
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <SessionList
            items={buildFlatItems(
              rows(["/code/a"]),
              "project",
              new Set(),
              false,
            )}
            repoFacts={data()}
            selectedIndex={0}
            previewWidth={30}
          />
        </TickContext.Provider>
      ),
      { width: 120, height: 20 },
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("main + 2 worktrees");
    setData(facts);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("main + 2 worktrees");
    setData({ repos: [], headerPR: true });
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("main + 2 worktrees");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps a row's PR badge, labeled, when branch facts found no association", async () => {
    // A branch pushed without `-u` that then gained a local commit: the
    // daemon's per-session lookup found PR #7 by name, while the repo-facts
    // cache could prove nothing and stored an empty answer for the branch.
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ repos: [] }),
    );
    const session = mockEnrichedSession({
      id: "s1",
      project: "a",
      cwd: "/code/a",
      mainRepoRoot: "/code/a",
      gitBranch: "feature",
      tmuxTarget: "dev:1.0",
      branchPRs: [
        {
          id: "7",
          href: "https://github.com/o/a/pull/7",
          ciStatus: "passing",
          reviewDecision: null,
        },
      ],
    });
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <SessionList
            items={buildFlatItems(
              [{ session, highlights: null }],
              "none",
              new Set(),
              false,
            )}
            repoFacts={{
              headerPR: true,
              repos: [
                {
                  repoRoot: "/code/a",
                  repoName: "a",
                  branchPRs: {
                    feature: { value: [], updatedAt: 1, stale: false },
                  },
                },
              ],
            }}
            columnHeader
            selectedIndex={0}
            previewWidth={30}
          />
        </TickContext.Provider>
      ),
      { width: 120, height: 8 },
    );
    await setup.renderOnce();
    await setup.renderOnce();
    const lines = setup.captureCharFrame().split("\n");
    const row = lines.find((l) => l.includes("dev:1.0"))!;
    const header = lines.find((l) => l.includes("version"))!;
    expect(row).toContain("#7");
    // The badge is a column now: its label ends where the badge does.
    expect(header.indexOf(" pr ") + " pr".length).toBe(
      row.indexOf("#7") + "#7".length,
    );
  });

  it("omits shared facts for cwd, tmux, mixed-repo, or attention-only headers", async () => {
    const [items, setItems] = createSignal<FlatItem[]>([]);
    fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ repos: [] }),
    );
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <SessionList
            items={items()}
            repoFacts={facts}
            selectedIndex={0}
            previewWidth={30}
          />
        </TickContext.Provider>
      ),
      { width: 120, height: 20 },
    );
    for (const groupBy of ["cwd", "session", "window", "none"] as const) {
      setItems(buildFlatItems(rows(["/code/a"]), groupBy, new Set(), false));
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("main + 2 worktrees");
    }
    setItems(
      buildFlatItems(
        rows(["/code/a"]).map((row) => ({
          ...row,
          session: { ...row.session, status: "waiting" },
        })),
        "project",
        new Set(),
        false,
      ),
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("main + 2 worktrees");
    setItems(
      buildFlatItems(
        rows(["/code/a", "/code/b"]).map((row) => ({
          ...row,
          session: { ...row.session, project: "same-name" },
        })),
        "project",
        new Set(),
        false,
      ),
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("main + 2 worktrees");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

async function renderList(
  items: FlatItem[],
  selectedIndex = 0,
  columns?: import("../../lib/preferences").ColumnsConfig,
  width = 80,
  sidebar = false,
) {
  const [tick] = createSignal(0);
  setup = await testRender(
    () => (
      <TickContext.Provider value={{ tick }}>
        <SessionList
          items={items}
          selectedIndex={selectedIndex}
          previewWidth={30}
          columns={columns}
          sidebar={sidebar}
        />
      </TickContext.Provider>
    ),
    { width, height: 20 },
  );
  await setup.renderOnce();
  return setup.captureCharFrame();
}

/** Empty-list render with a socket diagnostic in play. */
async function renderEmptyWithSocketError(
  socketError: import("../../types").TmuxSocketError | null,
) {
  const [tick] = createSignal(0);
  setup = await testRender(
    () => (
      <TickContext.Provider value={{ tick }}>
        <SessionList
          items={[]}
          selectedIndex={0}
          previewWidth={30}
          socketError={socketError}
        />
      </TickContext.Provider>
    ),
    { width: 80, height: 20 },
  );
  await setup.renderOnce();
  return setup.captureCharFrame();
}

describe("SessionList scrollbar thumb", () => {
  const list = (n: number): FlatItem[] => [
    makeHeader("proj", n),
    ...Array.from({ length: n }, (_, i) =>
      makeSessionItem(`s${i}`, "proj", { cwd: `/code/s${i}` }),
    ),
  ];

  async function mount(items: () => FlatItem[], height: number) {
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionList items={items()} selectedIndex={0} previewWidth={30} />
        </TickContext.Provider>
      ),
      { width: 80, height },
    );
  }

  /** Two passes: one lays out and fires the resize listeners, one draws. */
  async function frame() {
    await setup.renderOnce();
    await setup.renderOnce();
    const [box] = findScrollBoxes(setup.renderer);
    return { frame: setup.captureCharFrame(), box: box! };
  }

  it("sizes the thumb to the list on first render", async () => {
    // Over one viewport and under two: the range OpenTUI clamps to half.
    await mount(() => list(15), 12);
    const f = await frame();
    expectContentSizedThumb(f.frame, f.box);
  });

  it("follows the list as it grows past the viewport", async () => {
    const [items, setItems] = createSignal(list(3));
    await mount(items, 12);
    let f = await frame();
    expect(scrollbarThumb(f.frame, f.box).expected).toBe(0);
    setItems(list(40));
    f = await frame();
    expectContentSizedThumb(f.frame, f.box);
  });

  it("re-sizes across a resize round trip", async () => {
    await mount(() => list(15), 30);
    let f = await frame();
    expect(scrollbarThumb(f.frame, f.box).expected).toBe(0);
    setup.resize(80, 12);
    f = await frame();
    const small = expectContentSizedThumb(f.frame, f.box);
    setup.resize(80, 30);
    f = await frame();
    expect(scrollbarThumb(f.frame, f.box)).toEqual({ drawn: 0, expected: 0 });
    setup.resize(80, 12);
    f = await frame();
    expect(expectContentSizedThumb(f.frame, f.box)).toBe(small);
  });
});

describe("SessionList", () => {
  it("renders empty state message", async () => {
    const frame = await renderList([]);
    expect(frame).toContain("No sessions found");
  });

  it("replaces the empty state with the unreachable-server diagnostic", async () => {
    // "No sessions found" would report a misaimed socket as an absence of
    // agents, which is the whole reason the reporter in #95 saw nothing.
    const frame = await renderEmptyWithSocketError({
      attemptedSocket: "/private/tmp/tmux-501/work",
      message: "no server running",
    });
    expect(frame).toContain("tmux server unreachable at");
    expect(frame).toContain("/private/tmp/tmux-501/work");
    expect(frame).not.toContain("No sessions found");
  });

  it("adds the recovery command when the daemon found an orphaned server", async () => {
    const frame = await renderEmptyWithSocketError({
      attemptedSocket: "/private/tmp/tmux-501/default",
      message:
        "error connecting to /private/tmp/tmux-501/default (No such file or directory)",
      orphanedServerPid: 19086,
    });
    expect(frame).toContain("tmux server unreachable at");
    expect(frame).toContain("tmux (pid 19086) is still running");
    expect(frame).toContain("kill -USR1 19086");
  });

  it("shows no recovery command for a plain unreachable server", async () => {
    const frame = await renderEmptyWithSocketError({
      attemptedSocket: "/private/tmp/tmux-501/work",
      message: "no server running",
    });
    expect(frame).not.toContain("kill -USR1");
  });

  it("keeps the plain empty state when the server is reachable", async () => {
    const frame = await renderEmptyWithSocketError(null);
    expect(frame).toContain("No sessions found");
    expect(frame).not.toContain("unreachable");
  });

  it("aligns the agent column across waiting and idle rows", async () => {
    // The waiting row carries an attention label the idle row does not. The
    // right-side metadata (agent) is fixed-width at the row end, so it stays
    // aligned regardless: the label eats into the flexible middle, not the
    // right columns.
    const items: FlatItem[] = [
      makeSessionItem("s1", "proj", {
        cwd: "/code/app-one",
        gitBranch: "main",
        status: "waiting",
        attentionType: "permission",
        pendingTool: "Bash(git status)",
      }),
      makeSessionItem("s2", "proj", {
        cwd: "/code/app-two",
        gitBranch: "main",
      }),
    ];
    // Wide enough that both paths fit with room to spare, so the label eats
    // slack, not the path.
    const frame = await renderList(items, 0, undefined, 120);
    const agentLines = frame.split("\n").filter((l) => l.includes("Claude"));
    expect(agentLines.length).toBe(2);
    const cols = agentLines.map((l) => l.indexOf("Claude"));
    expect(cols[0]).toBe(cols[1]);
    // Both rows keep their full path:branch (no clipped mid-word).
    expect(frame).toContain("app-one:main");
    expect(frame).toContain("app-two:main");
  });

  it("keeps the status column aligned across rows with and without a tmux target", async () => {
    // The row with no target renders a blank window cell instead of
    // dropping the column, so the status dot sits at the same offset on
    // both rows. Explicit columns: `window` is opt-in, not a sidebar
    // default, so this test pins the field's blank cell, not the defaults.
    const items: FlatItem[] = [
      makeSessionItem("w1", "dev", { tmuxTarget: "dev:1.0" }),
      makeSessionItem("w2", "dev", { tmuxTarget: null }),
    ];
    const frame = await renderList(
      items,
      0,
      { row1: { left: ["index", "window", "status", "project"] } },
      30,
      true,
    );
    const rows = frame.split("\n").filter((l) => l.includes("●"));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.indexOf("●")).toBe(rows[1]!.indexOf("●"));
  });

  it("renders a 3-digit window index in full through the list", async () => {
    const items: FlatItem[] = [
      makeSessionItem("w100", "dev", { tmuxTarget: "dev:100.0" }),
      makeSessionItem("w2", "dev", { tmuxTarget: "dev:2.0" }),
    ];
    const frame = await renderList(
      items,
      0,
      // Explicit columns: `window` is opt-in, not a sidebar default.
      { row1: { left: ["index", "window", "status", "project"] } },
      30,
      true,
    );
    const rows = frame.split("\n").filter((l) => l.includes("●"));
    expect(rows).toHaveLength(2);
    // The whole list widens the window column to 4, so 100 reads as `:100`,
    // not clipped to `:10`, and the status dots still line up.
    expect(rows[0]).toContain(":100");
    expect(rows[0]!.indexOf("●")).toBe(rows[1]!.indexOf("●"));
  });

  it("renders a 3-digit window index in full on the right side", async () => {
    // The right side budgets through the same resolved entry.width the
    // left side does: entryRightWidth returns entry.width first, and
    // SessionList pins it to 4 for a 3-digit window before rendering.
    // A fallback of 3 here would clip `:100` to `:10`.
    const items: FlatItem[] = [
      makeSessionItem("w100", "dev", { tmuxTarget: "dev:100.0" }),
      makeSessionItem("w2", "dev", { tmuxTarget: "dev:2.0" }),
    ];
    const frame = await renderList(
      items,
      0,
      // Explicit columns: `window` is opt-in, not a sidebar default.
      {
        row1: {
          left: ["index", "status", "project"],
          right: ["pr:short", "agent:short", "window"],
        },
      },
      30,
      true,
    );
    const rows = frame.split("\n").filter((l) => l.includes("●"));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain(":100");
    expect(rows[0]!.indexOf("●")).toBe(rows[1]!.indexOf("●"));
  });

  it("keeps :N in one column with and without a PR badge in the README order (pr, agent, window)", async () => {
    // The sidebar sizes the `pr` cell to each row's own badge, so a right
    // side cell placed before `pr` moves 3 columns between a row with
    // `#25` and one without. With `window` last it cannot move.
    const items: FlatItem[] = [
      makeSessionItem("with-pr", "dev", {
        tmuxTarget: "dev:3.0",
        branchPRs: [{ id: "25", href: "https://github.com/x/y/pull/25" }],
      }),
      makeSessionItem("no-pr", "dev", { tmuxTarget: "dev:4.0" }),
    ];
    const frame = await renderList(
      items,
      0,
      {
        row1: {
          left: ["index", "status", "project"],
          right: ["pr:short", "agent:short", "window"],
        },
      },
      30,
      true,
    );
    const rows = frame.split("\n").filter((l) => l.includes("●"));
    expect(rows).toHaveLength(2);
    const withPr = rows.find((l) => l.includes(":3"))!;
    const noPr = rows.find((l) => l.includes(":4"))!;
    // The badge must actually render on one row and not the other, or
    // equal columns would prove nothing.
    expect(withPr).toContain("#25");
    expect(noPr).not.toContain("#25");
    expect(withPr.indexOf(":3")).toBe(noPr.indexOf(":4"));
  });

  it("renders a 4-digit window index in full through the list", async () => {
    const items: FlatItem[] = [
      makeSessionItem("w1234", "dev", { tmuxTarget: "dev:1234.0" }),
      makeSessionItem("w2", "dev", { tmuxTarget: "dev:2.0" }),
    ];
    const frame = await renderList(
      items,
      0,
      // Explicit columns: `window` is opt-in, not a sidebar default.
      { row1: { left: ["index", "window", "status", "project"] } },
      30,
      true,
    );
    const rows = frame.split("\n").filter((l) => l.includes("●"));
    expect(rows).toHaveLength(2);
    // `:1234` needs 5 columns. A width capped at 4 cannot show it whole.
    expect(rows[0]).toContain(":1234");
    expect(rows[0]!.indexOf("●")).toBe(rows[1]!.indexOf("●"));
  });

  it("keeps the window column at 4 with a 3-digit window inside a collapsed group", async () => {
    // The collapsed group's members are not visible rows, but they still
    // count for the column width: otherwise the column would jump from 3
    // to 4 when the group expands.
    const items: FlatItem[] = [
      {
        type: "header",
        groupKey: "dev",
        label: "dev",
        count: 2,
        collapsed: true,
        members: [
          {
            session: mockEnrichedSession({
              id: "w100",
              tmuxTarget: "dev:100.0",
            }),
            highlights: null,
          },
          {
            session: mockEnrichedSession({
              id: "w2",
              tmuxTarget: "dev:2.0",
            }),
            highlights: null,
          },
        ],
      },
      makeSessionItem("w1", "other", {
        tmuxTarget: "other:1.0",
        cwd: "/code/solo",
      }),
    ];
    const frame = await renderList(
      items,
      0,
      // Explicit columns: `window` is opt-in, not a sidebar default.
      { row1: { left: ["index", "window", "status", "project"] } },
      30,
      true,
    );
    // The collapsed header also draws a status dot, so pick out the
    // visible session row by its project name.
    const rows = frame
      .split("\n")
      .filter((l) => l.includes("●") && l.includes("solo"));
    expect(rows).toHaveLength(1);
    // The visible row's window column is 4 wide, so its status dot sits
    // one column further right than with a 3-wide column.
    expect(rows[0]!.indexOf("●")).toBe(8);
  });

  it("lets an unlabeled row's prompt extend into the label's space", async () => {
    // Per-row label width (not a list-wide reservation): the idle row has no
    // trailing label, so its inline prompt runs further right than the waiting
    // sibling's, whose prompt truncates earlier to leave room for the label.
    const prompt =
      "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda";
    const items: FlatItem[] = [
      makeSessionItem("s1", "proj", {
        cwd: "/code/app",
        gitBranch: "main",
        status: "waiting",
        attentionType: "permission",
        pendingTool: "Bash(git status)",
        lastPrompt: prompt,
      }),
      makeSessionItem("s2", "proj", {
        cwd: "/code/app",
        gitBranch: "main",
        lastPrompt: prompt,
      }),
    ];
    // Default prompt display is inline, so the prompt rides row 1.
    const frame = await renderList(items, 0, undefined, 90);
    const lines = frame.split("\n");
    const waitingLine = lines.find((l) => l.includes("Bash(git"))!;
    const idleLine = lines.find(
      (l) => l.includes("alpha") && !l.includes("Bash(git"),
    )!;
    expect(waitingLine).toBeDefined();
    expect(idleLine).toBeDefined();
    // Count how many prompt words survive on each row. The idle row has no
    // trailing label, so more of the prompt fits before it truncates.
    const words = prompt.split(" ");
    const shown = (l: string) => words.filter((w) => l.includes(w)).length;
    expect(shown(idleLine)).toBeGreaterThan(shown(waitingLine));
    // Concretely: the idle row reaches "theta"; the waiting row stops before it.
    expect(idleLine).toContain("theta");
    expect(waitingLine).not.toContain("theta");
  });

  it("renders group header", async () => {
    const items: FlatItem[] = [
      makeHeader("myproject", 2),
      makeSessionItem("s1", "myproject"),
      makeSessionItem("s2", "myproject"),
    ];
    const frame = await renderList(items);
    expect(frame).toContain("myproject");
    expect(frame).toContain("(2)");
  });

  it("renders session items", async () => {
    const items: FlatItem[] = [
      makeHeader("proj", 1),
      makeSessionItem("s1", "proj", {
        project: "my-app",
        cwd: "/code/my-app",
      }),
    ];
    const frame = await renderList(items, 1);
    expect(frame).toContain("my-app");
  });

  it("renders mixed-height sessions (collapsed vs expanded rows)", async () => {
    const items: FlatItem[] = [
      makeHeader("proj", 2),
      makeSessionItem("s1", "proj", {
        cwd: "/code/collapsed",
        lastPrompt: null,
      }),
      makeSessionItem("s2", "proj", {
        cwd: "/code/expanded",
        lastPrompt: "has a prompt",
      }),
    ];
    const frame = await renderList(items, 0, { row2: { left: ["prompt"] } });
    expect(frame).toContain("collapsed");
    expect(frame).toContain("expanded");
    expect(frame).toContain("has a prompt");
  });

  it("scrolls the initial selection into view when it starts below the viewport", async () => {
    // Regression: the scrollbox mounts in the same update that delivers the
    // first sessions, so the scroll effect's first run happens before yoga
    // measures it and scrollTo clamps to 0. The resize listener must re-fire
    // the effect once real dimensions exist.
    const items: FlatItem[] = [
      makeHeader("proj", 12),
      ...Array.from({ length: 12 }, (_, i) =>
        makeSessionItem(`s${i}`, "proj", {
          cwd: i === 11 ? "/code/target-end" : `/code/filler-${i}`,
          lastPrompt: `prompt ${i}`,
        }),
      ),
    ];
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          {/* Force the two-row layout so each session is tall enough for the
              selection to start well below the viewport (the scenario this
              regression guards). */}
          <SessionList
            items={items}
            selectedIndex={12}
            previewWidth={30}
            promptDisplay="row2"
          />
        </TickContext.Provider>
      ),
      { width: 80, height: 12 },
    );
    // First pass lays out the freshly mounted scrollbox (fires resize); the
    // second pass renders the re-applied scroll position.
    await setup.renderOnce();
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("target-end");
    expect(frame).not.toContain("filler-0");
  });

  it("preserves manual wheel scroll across SSE item updates when selected session does not change", async () => {
    const buildItems = (promptSuffix: string): FlatItem[] => [
      makeHeader("proj", 12),
      ...Array.from({ length: 12 }, (_, i) =>
        makeSessionItem(`s${i}`, "proj", {
          cwd: i === 11 ? "/code/target-end" : `/code/filler-${i}`,
          lastPrompt: `prompt ${i} ${promptSuffix}`,
        }),
      ),
    ];
    const [items, setItems] = createSignal(buildItems("v1"));
    const [selectedIndex, setSelectedIndex] = createSignal(12);
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionList
            items={items()}
            selectedIndex={selectedIndex()}
            previewWidth={30}
            promptDisplay="row2"
          />
        </TickContext.Provider>
      ),
      { width: 80, height: 12 },
    );
    await setup.renderOnce();
    await setup.renderOnce();
    const [box] = findScrollBoxes(setup.renderer);
    expect(box!.scrollTop).toBeGreaterThan(0);

    // User scrolls up to the top with mouse wheel while s11 remains selected
    box!.scrollTo(0);
    await setup.renderOnce();
    expect(box!.scrollTop).toBe(0);
    expect(setup.captureCharFrame()).toContain("filler-0");

    // SSE session_updated arrives (new items array, same selected session s11)
    setItems(buildItems("v2"));
    await setup.renderOnce();
    await setup.renderOnce();
    expect(box!.scrollTop).toBe(0);
    expect(setup.captureCharFrame()).toContain("filler-0");

    // Explicit selection change to s10 DOES scroll it into view
    setSelectedIndex(11);
    await setup.renderOnce();
    expect(box!.scrollTop).toBeGreaterThan(0);
  });

  it("updates index-dependent props reactively when an earlier item is inserted without recreating existing FlatItems", async () => {
    const s1 = makeSessionItem("s1", "proj", { cwd: "/code/one" });
    const s2 = makeSessionItem("s2", "proj", { cwd: "/code/two" });
    const [items, setItems] = createSignal<FlatItem[]>([s1, s2]);
    const calls: Array<{ id: string; index: number }> = [];
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionList
            items={items()}
            selectedIndex={0}
            previewWidth={30}
            onActivate={(item, index) => {
              if (item.type === "session") {
                calls.push({ id: item.filteredSession.session.id, index });
              }
            }}
          />
        </TickContext.Provider>
      ),
      { width: 80, height: 20 },
    );
    await setup.renderOnce();

    // Insert s0 before s1 while keeping s1 and s2 FlatItem references intact
    const s0 = makeSessionItem("s0", "proj", { cwd: "/code/zero" });
    setItems([s0, s1, s2]);
    await setup.renderOnce();

    // Click s1 (now at row 1): index passed to onActivate must be 1, not stale 0
    await setup.mockMouse.click(3, 1);
    expect(calls).toEqual([{ id: "s1", index: 1 }]);
  });

  it("applies synced scrollTop verbatim and disables drag auto-scroll on scrollbox", async () => {
    const items: FlatItem[] = [
      makeHeader("proj", 20),
      ...Array.from({ length: 20 }, (_, i) =>
        makeSessionItem(`s${i}`, "proj", {
          cwd: `/code/item-${i}`,
          lastPrompt: `prompt ${i}`,
        }),
      ),
    ];
    const [scrollSync, setScrollSync] = createSignal<{
      top: number;
      generation: number;
    } | null>({ top: 7, generation: 1 });
    const userScrolls: number[] = [];
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionList
            items={items}
            selectedIndex={5}
            previewWidth={30}
            promptDisplay="row2"
            scrollSync={scrollSync()}
            onUserScroll={(top) => userScrolls.push(top)}
          />
        </TickContext.Provider>
      ),
      { width: 80, height: 12 },
    );
    await setup.renderOnce();
    await setup.renderOnce();
    const [box] = findScrollBoxes(setup.renderer);
    // Exact scrollTop=7 applied instead of scrollTarget's minimum scroll
    expect(box!.scrollTop).toBe(7);
    // Drag auto-scroll disabled so mid-click window switches cannot runaway scroll
    expect(
      (box as unknown as { autoScrollThresholdVertical: number })
        .autoScrollThresholdVertical,
    ).toBe(-1);
    // Programmatic sync must not echo back through onUserScroll
    expect(userScrolls).toEqual([]);

    // Updating scrollSync generation moves scrollTop verbatim again
    setScrollSync({ top: 3, generation: 2 });
    await setup.renderOnce();
    expect(box!.scrollTop).toBe(3);
    expect(userScrolls).toEqual([]);
  });

  it("clears suppressSelectionScroll after clicking an already-selected row so subsequent keyboard navigation scrolls", async () => {
    const items: FlatItem[] = [
      makeHeader("proj", 14),
      ...Array.from({ length: 14 }, (_, i) =>
        makeSessionItem(`s${i}`, "proj", {
          cwd: `/code/item-${i}`,
          lastPrompt: `prompt ${i}`,
        }),
      ),
    ];
    const [selectedIndex, setSelectedIndex] = createSignal(1);
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionList
            items={items}
            selectedIndex={selectedIndex()}
            previewWidth={30}
            promptDisplay="row2"
            onActivate={(_item, idx) => {
              // Clicking row 1 when selectedIndex is already 1 is a reactive no-op
              setSelectedIndex(idx);
            }}
          />
        </TickContext.Provider>
      ),
      { width: 80, height: 10 },
    );
    await setup.renderOnce();
    await setup.renderOnce();
    const [box] = findScrollBoxes(setup.renderer);
    expect(box!.scrollTop).toBe(0);

    // Click already-selected row 1 (y=1 right below header)
    await setup.mockMouse.click(3, 1);
    await setup.renderOnce();
    expect(box!.scrollTop).toBe(0);

    // Next programmatic/keyboard jump to off-screen row 13 MUST scroll into view
    setSelectedIndex(13);
    await setup.renderOnce();
    expect(box!.scrollTop).toBeGreaterThan(0);
  });

  it("routes clicks to onActivate with the right item and index", async () => {
    const items: FlatItem[] = [
      makeHeader("proj", 2),
      makeSessionItem("s1", "proj"),
      makeSessionItem("s2", "proj"),
    ];
    const calls: Array<{ item: FlatItem; index: number }> = [];
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionList
            items={items}
            selectedIndex={0}
            previewWidth={30}
            onActivate={(item, index) => calls.push({ item, index })}
          />
        </TickContext.Provider>
      ),
      { width: 80, height: 20 },
    );
    await setup.renderOnce();

    // Header is at row 0; session rows follow.
    await setup.mockMouse.click(3, 0);
    await setup.mockMouse.click(3, 1);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.item.type).toBe("header");
    expect(calls[0]?.index).toBe(0);
    expect(calls[1]?.item.type).toBe("session");
    expect(calls[1]?.index).toBe(1);
  });

  it("routes right-clicks to onContextMenu with the right item, index, and coords", async () => {
    const items: FlatItem[] = [
      makeHeader("proj", 2),
      makeSessionItem("s1", "proj"),
      makeSessionItem("s2", "proj"),
    ];
    const calls: Array<{ type: string; index: number; x: number; y: number }> =
      [];
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionList
            items={items}
            selectedIndex={0}
            previewWidth={30}
            onContextMenu={(item, index, event) =>
              calls.push({
                type: item.type,
                index,
                x: event.x,
                y: event.y,
              })
            }
          />
        </TickContext.Provider>
      ),
      { width: 80, height: 20 },
    );
    await setup.renderOnce();

    await setup.mockMouse.click(4, 0, MouseButtons.RIGHT);
    await setup.mockMouse.click(6, 1, MouseButtons.RIGHT);

    expect(calls).toEqual([
      { type: "header", index: 0, x: 4, y: 0 },
      { type: "session", index: 1, x: 6, y: 1 },
    ]);
  });

  it("draws every group header as a one-line rule, with no divider row", async () => {
    const items: FlatItem[] = [
      makeHeader("group1", 1),
      makeSessionItem("s1", "group1"),
      makeHeader("group2", 1),
      makeSessionItem("s2", "group2"),
    ];
    const frame = await renderList(items);
    const lines = frame.split("\n");
    const group1Line = lines.findIndex((l) => l.includes("group1"));
    const group2Line = lines.findIndex((l) => l.includes("group2"));
    expect(group1Line).toBeGreaterThanOrEqual(0);
    expect(group2Line).toBeGreaterThan(group1Line);
    // The header line carries the rule itself...
    expect(lines[group1Line]).toMatch(/group1 \(1\) ─+/);
    expect(lines[group2Line]).toMatch(/group2 \(1\) ─+/);
    // ...so no line between the groups is a bare rule.
    for (let i = group1Line + 1; i < group2Line; i++) {
      expect(lines[i].trim()).not.toMatch(/^─+$/);
    }
    // The rule ends on the column the rows' last cell does: the header is
    // sized from the scrollbox viewport, not a guess at the scrollbar. The
    // viewport inset lands the frame after the first layout, as in the app.
    await setup.renderOnce();
    const settled = setup.captureCharFrame().split("\n");
    const header = settled[group1Line].replace(/█\s*$/, "").trimEnd();
    const row = settled[group1Line + 1].replace(/█\s*$/, "").trimEnd();
    expect(header).toMatch(/─$/);
    expect(header.length).toBe(row.length);
  });

  it("recalculates scroll target when row layout grows so selected row stays in view", async () => {
    const items: FlatItem[] = Array.from({ length: 10 }, (_, i) =>
      makeSessionItem(`s${i}`, "g", {
        cwd: `/Users/test/Code/proj-${i}`,
        lastPrompt: `prompt-${i}`,
      }),
    );
    const [promptDisplay, setPromptDisplay] = createSignal<"off" | "row2">(
      "off",
    );
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <SessionList
            items={items}
            selectedIndex={9}
            previewWidth={0}
            promptDisplay={promptDisplay()}
          />
        </TickContext.Provider>
      ),
      { width: 80, height: 12 },
    );
    await setup.renderOnce();
    await setup.renderOnce();

    const [box] = findScrollBoxes(setup.renderer);
    expect(box!.scrollTop).toBe(0);
    expect(setup.captureCharFrame()).toContain("proj-9");

    // Enabling row2 doubles each session row height (10 -> 20 lines in a 12-line
    // viewport), pushing selected row 9 below the fold unless scroll recalculates.
    setPromptDisplay("row2");
    await setup.renderOnce();
    await setup.renderOnce();

    expect(box!.scrollTop).toBe(8);
    expect(setup.captureCharFrame()).toContain("proj-9");
    expect(setup.captureCharFrame()).toContain("prompt-9");
  });
});

describe("SessionList user scroll", () => {
  const rows = (n: number): FlatItem[] =>
    Array.from({ length: n }, (_, i) =>
      makeSessionItem(`s${i}`, "g", {
        project: `row-${i}`,
        cwd: `/code/row-${i}`,
      }),
    );

  async function mount(count: number, selected = 0) {
    const [items, setItems] = createSignal(rows(count));
    const [index, setIndex] = createSignal(selected);
    const [scrollSync, setScrollSync] = createSignal<{
      top: number;
      generation: number;
    } | null>(null);
    const userScrolls: number[] = [];
    const moves: number[] = [];
    let wheels = 0;
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <SessionList
            items={items()}
            selectedIndex={index()}
            previewWidth={0}
            promptLines={3}
            scrollSync={scrollSync()}
            onWheel={() => wheels++}
            onUserScroll={(top) => userScrolls.push(top)}
            onScrollMoved={(top) => moves.push(top)}
          />
        </TickContext.Provider>
      ),
      { width: 60, height: 12 },
    );
    await frames();
    const [box] = findScrollBoxes(setup.renderer);
    return {
      box: box!,
      items,
      setItems,
      setIndex,
      setScrollSync,
      /** Resort the list so the row at `from` lands at `to`, still selected. */
      async moveSelected(from: number, to: number) {
        const next = [...items()];
        next.splice(to, 0, ...next.splice(from, 1));
        batch(() => {
          setItems(next);
          setIndex(to);
        });
        await frames();
      },
      /** Give the rows in [from, to) a prompt, and so a wrapped block. */
      async growRows(from: number, to: number) {
        setItems(
          items().map((item, i) =>
            i >= from && i < to
              ? makeSessionItem(`s${i}`, "g", {
                  project: `row-${i}`,
                  cwd: `/code/row-${i}`,
                  lastPrompt: "wrapped prompt text ".repeat(12),
                })
              : item,
          ),
        );
        await frames();
      },
      userScrolls,
      moves,
      wheels: () => wheels,
      mouse: createMockMouse(setup.renderer),
    };
  }

  async function frames() {
    for (let i = 0; i < 3; i++) await setup.renderOnce();
  }

  it("reports a wheel notch", async () => {
    const { mouse, userScrolls, wheels } = await mount(50);
    await mouse.scroll(5, 5, "down");
    await frames();
    expect(userScrolls).toEqual([1]);
    expect(wheels()).toBe(1);
  });

  it.each([
    { end: "top", direction: "up" },
    { end: "bottom", direction: "down" },
  ] as const)(
    "reports a wheel clamped at the $end without reporting a scroll",
    async ({ end, direction }) => {
      const { mouse, box, setScrollSync, userScrolls, moves, wheels } =
        await mount(50);
      const max = box.scrollHeight - box.viewport.height;
      expect(max).toBeGreaterThan(0);
      const top = end === "top" ? 0 : max;
      setScrollSync({ top, generation: 1 });
      await frames();
      expect(box.scrollTop).toBe(top);
      // A peer's sync is not a wheel.
      expect(wheels()).toBe(0);
      moves.length = 0;

      await mouse.scroll(5, 5, direction);
      await frames();

      expect(box.scrollTop).toBe(top);
      expect(wheels()).toBe(1);
      expect(userScrolls).toEqual([]);
      expect(moves).toEqual([]);
    },
  );

  it("reports a scrollbar press", async () => {
    const { mouse, box, userScrolls } = await mount(50);
    await mouse.click(box.x + box.width - 1, box.y + box.height - 1);
    await frames();
    expect(box.scrollTop).toBeGreaterThan(0);
    expect(userScrolls).toContain(box.scrollTop);
  });

  it("records a layout clamp without reporting it as user scroll", async () => {
    const { box, items, setItems, userScrolls, moves, wheels, mouse } =
      await mount(50);
    await mouse.scroll(5, 5, "down");
    await frames();
    expect(box.scrollTop).toBe(1);
    expect(wheels()).toBe(1);
    userScrolls.length = 0;
    moves.length = 0;

    setItems(items().slice(0, 10));
    await frames();

    expect(box.scrollTop).toBe(0);
    expect(moves).toEqual([0]);
    expect(userScrolls).toEqual([]);
    expect(wheels()).toBe(1);
  });

  describe("when rows change height under an unchanged selection", () => {
    const rowIsVisible = (n: number) =>
      new RegExp(`row-${n}\\b`).test(setup.captureCharFrame());

    it("keeps the selected row in view as rows above it grow", async () => {
      const { growRows, box, userScrolls } = await mount(30, 8);
      expect(rowIsVisible(8)).toBe(true);
      const before = box.scrollTop;
      await growRows(0, 8);
      expect(box.scrollTop).toBeGreaterThan(before);
      expect(rowIsVisible(8)).toBe(true);
      expect(userScrolls).toEqual([]);
    });

    it("keeps the selected row whole as it grows itself", async () => {
      const { growRows, box } = await mount(30, 11);
      const before = box.scrollTop;
      await growRows(11, 12);
      expect(box.scrollTop).toBe(before + 3);
      expect(rowIsVisible(11)).toBe(true);
    });

    it("leaves the offset alone when only rows below it grow", async () => {
      const { growRows, box } = await mount(30, 8);
      const before = box.scrollTop;
      await growRows(9, 30);
      expect(box.scrollTop).toBe(before);
    });

    it("leaves the offset alone after a user scroll", async () => {
      const { growRows, box, mouse } = await mount(30, 8);
      await mouse.scroll(5, 5, "down");
      await frames();
      const before = box.scrollTop;
      await growRows(0, 8);
      expect(box.scrollTop).toBe(before);
    });

    it("leaves the offset alone after a peer sidebar's scroll", async () => {
      const { growRows, box, setScrollSync } = await mount(30, 8);
      setScrollSync({ top: 15, generation: 1 });
      await frames();
      await growRows(0, 8);
      expect(box.scrollTop).toBe(15);
    });
  });

  it("leaves the offset alone when another row's tool call resizes the sidebar's columns", async () => {
    const sidebarRows = (waiting: boolean) =>
      Array.from({ length: 30 }, (_, i) =>
        makeSessionItem(`s${i}`, "g", {
          project: `row-${i}`,
          cwd: `/code/row-${i}`,
          agentType: "opencode",
          tmuxTarget: `dev:1.${i}`,
          ...(waiting && i === 20
            ? {
                status: "waiting" as const,
                attentionType: "permission" as const,
                pendingTool: "Command",
              }
            : {}),
        }),
      );
    const [items, setItems] = createSignal(sidebarRows(false));
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <SessionList
            items={items()}
            selectedIndex={0}
            sidebar
            previewWidth={0}
            columns={{
              row1: {
                left: ["status:short", "project"],
                right: ["agent", "pane"],
              },
            }}
          />
        </TickContext.Provider>
      ),
      { width: 28, height: 12 },
    );
    await frames();
    const [box] = findScrollBoxes(setup.renderer);
    const mouse = createMockMouse(setup.renderer);
    for (let i = 0; i < 6; i++) await mouse.scroll(5, 5, "down");
    await frames();
    const before = box!.scrollTop;
    const drawn = setup.captureCharFrame();
    expect(before).toBeGreaterThan(2);

    setItems(sidebarRows(true));
    await frames();
    // The columns did resize, which is what used to scroll the list.
    expect(setup.captureCharFrame()).not.toBe(drawn);
    expect(box!.scrollTop).toBe(before);
  });

  describe("when a resort moves the selected row", () => {
    const rowIsVisible = () => /row-0\b/.test(setup.captureCharFrame());

    it("keeps it in view", async () => {
      const { moveSelected, userScrolls } = await mount(30);
      expect(rowIsVisible()).toBe(true);
      await moveSelected(0, 29);
      expect(rowIsVisible()).toBe(true);
      await moveSelected(29, 0);
      expect(rowIsVisible()).toBe(true);
      expect(userScrolls).toEqual([]);
    });

    it("keeps it in view when new rows push it past the old content", async () => {
      const { setItems, items, setIndex } = await mount(15);
      batch(() => {
        const [selected, ...rest] = items();
        setItems([...rest, ...rows(30).slice(15), selected!]);
        setIndex(29);
      });
      await frames();
      expect(rowIsVisible()).toBe(true);
    });

    it("leaves the offset alone after a user scroll, until the selection changes", async () => {
      const { moveSelected, mouse, box, setIndex } = await mount(30);
      await mouse.scroll(5, 5, "down");
      await frames();
      await moveSelected(0, 29);
      expect(box.scrollTop).toBe(1);

      setIndex(2);
      await frames();
      setIndex(29);
      await frames();
      expect(rowIsVisible()).toBe(true);
      await moveSelected(29, 0);
      expect(rowIsVisible()).toBe(true);
    });

    it("leaves the offset alone after a peer sidebar's scroll", async () => {
      const { moveSelected, box, setScrollSync } = await mount(30);
      setScrollSync({ top: 9, generation: 1 });
      await frames();
      expect(rowIsVisible()).toBe(false);
      await moveSelected(0, 29);
      expect(box.scrollTop).toBe(9);
    });

    it("leaves the offset alone after a peer scroll that kept it in view", async () => {
      const { moveSelected, box, setIndex, setScrollSync } = await mount(30);
      setIndex(5);
      await frames();
      setScrollSync({ top: 2, generation: 1 });
      await frames();
      expect(setup.captureCharFrame()).toMatch(/row-5\b/);
      await moveSelected(5, 29);
      expect(box.scrollTop).toBe(2);
    });

    it("follows again once a resize has overridden the user's scroll", async () => {
      const { moveSelected, mouse } = await mount(30);
      await mouse.scroll(5, 5, "down");
      await frames();
      setup.resize(60, 14);
      await frames();
      expect(rowIsVisible()).toBe(true);
      await moveSelected(0, 29);
      expect(rowIsVisible()).toBe(true);
    });
  });
});

describe("isActivePaneRow", () => {
  it("never marks a paneless invoke row active, even when activePaneId is null", () => {
    // The bug this guards: tmuxPane null === activePaneId null would be true,
    // falsely highlighting every paneless synthetic invoke row as active.
    expect(isActivePaneRow({ tmuxPane: null }, null)).toBe(false);
    expect(isActivePaneRow({ tmuxPane: null }, undefined)).toBe(false);
    expect(isActivePaneRow({ tmuxPane: null }, "%1")).toBe(false);
  });

  it("marks a real row active only when its pane matches activePaneId", () => {
    expect(isActivePaneRow({ tmuxPane: "%1" }, "%1")).toBe(true);
    expect(isActivePaneRow({ tmuxPane: "%1" }, "%2")).toBe(false);
    expect(isActivePaneRow({ tmuxPane: "%1" }, null)).toBe(false);
  });
});

describe("SessionList column header", () => {
  async function renderHeaderCase(opts: {
    columnHeader: boolean;
    width?: number;
    sidebar?: boolean;
    promptLines?: number;
    summary?: string | null;
    showPreview?: boolean;
  }) {
    const [tick] = createSignal(0);
    const items = [
      makeSessionItem("s1", "g", {
        tmuxTarget: "main:1.1",
        tmuxPane: "%1",
        agentType: "claude",
        summary: opts.summary,
        lastPrompt: "wrap this prompt under the row",
      }),
    ];
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionList
            items={items}
            selectedIndex={0}
            previewWidth={30}
            columnHeader={opts.columnHeader}
            sidebar={opts.sidebar}
            promptLines={opts.promptLines}
            showPreview={opts.showPreview}
          />
        </TickContext.Provider>
      ),
      { width: opts.width ?? 100, height: 8 },
    );
    await setup.renderOnce();
    // The header pads its right edge by the scrollbox's measured inset, which
    // the scrollbox reports from its first layout; the frame that reads it
    // is the next one, exactly as in the live picker.
    await setup.renderOnce();
    return setup.captureCharFrame().split("\n");
  }

  it("draws the labels above the rows when asked, at md and up", async () => {
    const lines = await renderHeaderCase({ columnHeader: true });
    const header = lines.find((l) => l.includes("pane") && l.includes("age"));
    expect(header).toBeDefined();
    expect(header).toContain("status");
    expect(header).toContain("project");
    expect(header).toContain("agent");
  });

  it("ends each right-side label on the column its cell ends on", async () => {
    const lines = await renderHeaderCase({ columnHeader: true });
    const header = lines.find((l) => l.includes("pane") && l.includes("age"))!;
    const row = lines.find((l) => l.includes("main:1.1"))!;
    // `age` is the last cell on both lines, right-aligned to the same edge.
    expect(header.trimEnd().length).toBe(row.trimEnd().length);
    // The pane target is right-aligned in its 12-column cell, so its last
    // character sits under the last character of `pane`.
    const paneEnd = header.indexOf("pane") + "pane".length;
    const targetEnd = row.indexOf("main:1.1") + "main:1.1".length;
    expect(paneEnd).toBe(targetEnd);
    // The status glyph and the label share a start column.
    expect(header.indexOf("status")).toBe(row.search(/[●○◐◯◌]/));
  });

  it("follows the block layout, which drops the prompt cell", async () => {
    const lines = await renderHeaderCase({
      columnHeader: true,
      promptLines: 2,
      summary: "wrote a summary",
    });
    const header = lines.find((l) => l.includes("pane") && l.includes("age"))!;
    const row = lines.find((l) => l.includes("main:1.1"))!;
    expect(header).not.toContain("prompt");
    const paneEnd = header.indexOf("pane") + "pane".length;
    const targetEnd = row.indexOf("main:1.1") + "main:1.1".length;
    expect(paneEnd).toBe(targetEnd);
  });

  it("draws the labels in subtext", async () => {
    await renderHeaderCase({ columnHeader: true });
    const label = setup
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .find((span) => span.text.includes("pane"));
    expect(label?.fg.toInts()).toEqual(RGBA.fromHex(theme.subtext).toInts());
  });

  it("keeps the labels that fit when the preview narrows the list", async () => {
    // 100 columns with a 30% preview: the list lays out at 70, below `md`,
    // but the terminal is not, so the smaller layout's labels still draw.
    const lines = await renderHeaderCase({
      columnHeader: true,
      width: 100,
      showPreview: true,
    });
    const header = lines.find((l) => l.includes("pane") && l.includes("age"))!;
    expect(header).toBeDefined();
    expect(header).toContain("status");
    // The two-column short agent code keeps its label: `agent` starts on
    // the column the code does, borrowing the pane cell's unused width.
    const row = lines.find((l) => l.includes("main:1.1"))!;
    const code = getAgentShortCode("claude");
    expect(header.indexOf("agent")).toBe(row.indexOf(` ${code} `) + 1);
    // `pane` still ends where its column does.
    expect(header.indexOf("pane") + "pane".length).toBe(
      row.indexOf("main:1.1") + "main:1.1".length,
    );
  });

  it("stays off when not asked, in the sidebar, and below md", async () => {
    const off = await renderHeaderCase({ columnHeader: false });
    expect(off.some((l) => l.includes("status"))).toBe(false);
    const sidebar = await renderHeaderCase({
      columnHeader: true,
      sidebar: true,
    });
    expect(sidebar.some((l) => l.includes("status"))).toBe(false);
    const narrow = await renderHeaderCase({ columnHeader: true, width: 79 });
    expect(narrow.some((l) => l.includes("status"))).toBe(false);
  });
});

// OpenTUI hands a wheel notch to the innermost scroller that can still move,
// and a cell wrapped past its one-line row is one: at 60 columns the prompt
// cell took a notch per row it hid a word on, before the list moved at all.
describe("SessionList wheel", () => {
  const PROMPT = "reconcile the worktree prune results wheel handling";
  const rows = () =>
    Array.from({ length: 30 }, (_, i) =>
      makeSessionItem(`s${i}`, "g", {
        lastPrompt: PROMPT,
        project: "fix-prune-results-wheel",
        cwd: `/home/erp/.t3/worktrees/ccmux/fix-prune-results-wheel-${i}`,
        gitBranch: `fix/prune-results-wheel-${i}`,
        tmuxTarget: `ccmux:${i}.1`,
        isWorktree: true,
      }),
    );

  async function mount(width: number) {
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <SessionList items={rows()} selectedIndex={0} previewWidth={0} />
        </TickContext.Provider>
      ),
      { width, height: 12 },
    );
    await setup.renderOnce();
    await setup.renderOnce();
    return setup.captureCharFrame();
  }

  for (const width of [30, 36, 40, 60, 80]) {
    it(`leaves no cell that can take the wheel at ${width} columns`, async () => {
      await mount(width);
      expect(wheelTraps(setup.renderer)).toEqual([]);
    });
  }

  // An emoji is two columns, so a status cell budgeted for a one-column glyph
  // wraps its own label: `💤 idle` is 7 wide. `wrapMode="none"` alone would
  // stop the wheel fight by clipping it to `💤 idl`, hence asserting the words.
  describe("emoji status badges", () => {
    const badges: {
      name: string;
      session: Parameters<typeof mockEnrichedSession>[0];
      short: string;
      full: string;
    }[] = [
      {
        name: "idle",
        session: { status: "idle" },
        short: "idle",
        full: "idle",
      },
      {
        name: "working",
        session: { status: "working" },
        short: "work",
        full: "working",
      },
      {
        name: "finished",
        session: { status: "idle", attentionState: "unread" },
        short: "done",
        full: "done",
      },
      {
        name: "permission wait",
        session: { status: "waiting", attentionType: "permission" },
        short: "wait",
        full: "waiting",
      },
      {
        name: "plan approval",
        session: { status: "waiting", attentionType: "plan_approval" },
        short: "wait",
        full: "waiting",
      },
      {
        name: "generic wait",
        session: { status: "waiting" },
        short: "wait",
        full: "waiting",
      },
      {
        name: "background worker",
        session: { status: "working", trackingMode: "background" },
        short: "work",
        full: "working",
      },
      {
        name: "background idle",
        session: { status: "idle", trackingMode: "background" },
        short: "idle",
        full: "idle",
      },
      {
        name: "invoke running",
        session: { originInvocationStatus: "running" },
        short: "work",
        full: "working",
      },
      {
        name: "invoke success",
        session: { originInvocationStatus: "succeeded" },
        short: "done",
        full: "done",
      },
      {
        name: "invoke failure",
        session: { originInvocationStatus: "failed" },
        short: "fail",
        full: "failed",
      },
      {
        name: "invoke cancelled",
        session: { originInvocationStatus: "cancelled" },
        short: "canc",
        full: "cancel",
      },
    ];

    async function mountBadges(
      mode: "icon" | "short" | "full",
      session: Parameters<typeof mockEnrichedSession>[0],
    ) {
      const items = Array.from({ length: 30 }, (_, i) =>
        makeSessionItem(`s${i}`, "g", session),
      );
      setup = await testRender(
        () => (
          <TickContext.Provider value={{ tick: () => 0 }}>
            <SessionList
              items={items}
              selectedIndex={0}
              previewWidth={0}
              iconStyle="emoji"
              columns={{
                row1: {
                  left: [{ field: "status", mode }, "project"],
                  right: [],
                },
              }}
            />
          </TickContext.Provider>
        ),
        { width: 80, height: 12 },
      );
      await setup.renderOnce();
      await setup.renderOnce();
      return setup.captureCharFrame();
    }

    for (const badge of badges) {
      for (const mode of ["short", "full"] as const) {
        it(`keeps the ${mode} ${badge.name} badge whole`, async () => {
          const frame = await mountBadges(mode, badge.session);
          expect(wheelTraps(setup.renderer)).toEqual([]);
          expect(frame).toContain(badge[mode]);
        });
      }
    }

    it("keeps row 2 under the project column past a wide badge", async () => {
      const items = Array.from({ length: 3 }, (_, i) =>
        makeSessionItem(`s${i}`, "g", {
          status: "idle",
          lastPrompt: "rowtwo",
        }),
      );
      setup = await testRender(
        () => (
          <TickContext.Provider value={{ tick: () => 0 }}>
            <SessionList
              items={items}
              selectedIndex={0}
              previewWidth={0}
              iconStyle="emoji"
              promptDisplay="row2"
              columns={{
                row1: {
                  left: [{ field: "status", mode: "short" }, "project"],
                  right: [],
                },
              }}
            />
          </TickContext.Provider>
        ),
        { width: 40, height: 12 },
      );
      await setup.renderOnce();
      await setup.renderOnce();
      const lines = setup.captureCharFrame().split("\n");
      const row1 = lines.findIndex((line) => line.includes("myapp"));
      expect(row1).toBeGreaterThanOrEqual(0);
      const row2 = lines[row1 + 1]!;
      expect(row2).toContain("rowtwo");

      expect(displayWidth(row2.slice(0, row2.indexOf("rowtwo")))).toBe(
        displayWidth(lines[row1]!.slice(0, lines[row1]!.indexOf("myapp"))),
      );
    });

    it("gives a two-column glyph a two-column icon cell", async () => {
      const frame = await mountBadges("icon", { status: "idle" });
      expect(wheelTraps(setup.renderer)).toEqual([]);
      expect(frame).toContain("💤");
    });

    it("moves the list on the first notch over a short badge", async () => {
      const frame = await mountBadges("short", { status: "idle" });
      const lines = frame.split("\n");
      const y = lines.findIndex((line) => line.includes("💤"));
      expect(y).toBeGreaterThanOrEqual(0);
      const [box] = findScrollBoxes(setup.renderer);
      expect(box!.scrollTop).toBe(0);

      await createMockMouse(setup.renderer).scroll(5, y, "down");
      await setup.renderOnce();

      expect(box!.scrollTop).toBe(1);
    });
  });

  it("moves the list on the first notch over a squeezed prompt", async () => {
    const frame = await mount(60);
    const line = frame.split("\n").find((text) => text.includes("reconcile"));
    expect(line).toBeDefined();
    const y = frame.split("\n").indexOf(line!);
    const [box] = findScrollBoxes(setup.renderer);
    expect(box!.scrollTop).toBe(0);

    await createMockMouse(setup.renderer).scroll(
      line!.indexOf("reconcile"),
      y,
      "down",
    );
    await setup.renderOnce();

    expect(box!.scrollTop).toBe(1);
  });
});

describe("SessionList row identity", () => {
  const T0 = Date.parse("2024-01-15T12:00:00Z");
  const sessions = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      mockEnrichedSession({
        id: `row-${i}`,
        project: `repo-${i % 3}`,
        summary: `#${i} rendering fix`,
        lastUserInputAt: new Date(T0 - i * 60_000).toISOString(),
      }),
    );

  async function mount(
    onActivate?: (item: FlatItem, index: number) => void,
  ): Promise<ReturnType<typeof createTUIStore>> {
    let store!: ReturnType<typeof createTUIStore>;
    setup = await testRender(
      () => {
        store = createTUIStore({
          groupBy: "project",
          searchPaneContent: false,
          searchTranscript: false,
        });
        store.actions.setSessions(sessions(9));
        return (
          <TickContext.Provider value={{ tick: () => 0 }}>
            <SessionList
              items={store.flatItems()}
              selectedIndex={store.selectedIndex()}
              previewWidth={30}
              onActivate={onActivate}
            />
          </TickContext.Provider>
        );
      },
      { width: 100, height: 40 },
    );
    await setup.renderOnce();
    return store;
  }

  /** Each row's renderable by its FlatItem identity. `For` draws one child
   *  per item, in item order. */
  function rowsByKey(store: ReturnType<typeof createTUIStore>) {
    const rows = findScrollBoxes(setup.renderer)[0]!.content.getChildren();
    const items = store.flatItems();
    expect(rows).toHaveLength(items.length);
    return new Map(items.map((item, i) => [flatItemIdentity(item), rows[i]]));
  }

  /** Keys whose row is a new renderable. Keys, not renderables, so a failure
   *  prints a list instead of diffing two render trees. */
  const remounted = (
    before: Map<string, unknown>,
    after: Map<string, unknown>,
  ) =>
    [...after]
      .filter(([key, row]) => before.get(key) !== row)
      .map(([key]) => key);

  /** The session numbers in the order the frame draws them. */
  const drawnOrder = () =>
    [...setup.captureCharFrame().matchAll(/#(\d+) render/g)].map(
      (m) => `row-${m[1]}`,
    );
  const itemOrder = (store: ReturnType<typeof createTUIStore>) =>
    store
      .flatItems()
      .flatMap((i) =>
        i.type === "session" ? [i.filteredSession.session.id] : [],
      );

  it("keeps every row mounted across a search keystroke, drawing the new match", async () => {
    const store = await mount();
    store.actions.setSearchQuery("render");
    await setup.renderOnce();
    const before = rowsByKey(store);

    store.actions.setSearchQuery("renderi");
    await setup.renderOnce();
    const after = rowsByKey(store);

    expect(after.size).toBe(before.size);
    expect(remounted(before, after)).toEqual([]);
    // A kept row shows this keystroke's match, not the last one's.
    const spans = setup.captureSpans().lines.flatMap((l) => l.spans);
    expect(spans.filter((s) => s.text === "renderi")).toHaveLength(9);
    expect(spans.some((s) => s.text === "render")).toBe(false);
    expect(drawnOrder()).toEqual(itemOrder(store));
  });

  it("keeps a row mounted when it moves into the needs-you band, and hands it over as it is now", async () => {
    const calls: FlatItem[] = [];
    const store = await mount((item) => calls.push(item));
    const before = rowsByKey(store);

    const moved = sessions(9)[7]!;
    store.actions.updateSession({
      ...moved,
      status: "waiting",
      attentionType: "permission",
    });
    await setup.renderOnce();
    const after = rowsByKey(store);

    // Only the band's own header is new.
    expect(remounted(before, after)).toEqual([`header:${NEEDS_YOU_GROUP_KEY}`]);
    expect(store.flatItems()[1]?.type === "session").toBe(true);
    expect(drawnOrder()).toEqual(itemOrder(store));
    expect(drawnOrder()[0]).toBe("row-7");

    // The kept row's handler reads the item it has now, in the band.
    await setup.mockMouse.click(3, 1);
    const clicked = calls.at(-1);
    expect(clicked?.type === "session" && clicked.groupKey).toBe(
      NEEDS_YOU_GROUP_KEY,
    );
  });
});
