import { afterEach, describe, expect, it } from "bun:test";
import { testRender } from "@opentui/solid";
import { TickContext } from "../store";
import { buildFlatItems } from "../utils/grouping";
import { displayWidth } from "../utils/format";
import type { ColumnsConfig } from "../../lib/preferences";
import { SessionList } from "./SessionList";
import { mockEnrichedSession } from "./test-helpers";

type Setup = Awaited<ReturnType<typeof testRender>>;
let setup: Setup | undefined;

afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
});

interface Options {
  width: number;
  sidebar?: boolean;
  preview?: boolean;
  columns?: ColumnsConfig;
  overrides?: Parameters<typeof mockEnrichedSession>[0];
  groupBy?: Parameters<typeof buildFlatItems>[1];
  /** More rows, each beside its own overrides. */
  others?: Parameters<typeof mockEnrichedSession>[0][];
  /** Extra idle rows, enough of them to make the list scroll. */
  filler?: number;
}

/** A waiting row through SessionList, whose scrollbox takes columns a bare
 *  SessionItem never loses. */
async function render(opts: Options): Promise<string[]> {
  const make = (
    id: string,
    overrides: Parameters<typeof mockEnrichedSession>[0],
  ) => ({
    session: mockEnrichedSession({
      id,
      project: "notes",
      cwd: "/work/repos/notes",
      paneCwd: "/work/repos/notes",
      gitBranch: "feat/offline-sync",
      agentType: "codex",
      version: "0.180.0",
      lastActivityAt: new Date().toISOString(),
      ...overrides,
    }),
    highlights: null,
  });
  const rows = [
    make("wait", {
      status: "waiting",
      attentionType: "permission",
      pendingTool: "Command",
      summary: "Sync offline edits",
      tmuxTarget: "ccmux:1.5",
      ...opts.overrides,
    }),
    ...(opts.others ?? []).map((o, i) => make(`other-${i}`, o)),
    ...Array.from({ length: opts.filler ?? 0 }, (_, i) =>
      make(`idle-${i}`, { summary: "Other", tmuxTarget: `ccmux:2.${i}` }),
    ),
  ];
  setup = await testRender(
    () => (
      <TickContext.Provider value={{ tick: () => 0 }}>
        <SessionList
          items={buildFlatItems(
            rows,
            opts.groupBy ?? "project",
            new Set(),
            false,
          )}
          selectedIndex={1}
          sidebar={opts.sidebar}
          showPreview={opts.preview}
          previewWidth={40}
          columns={opts.columns}
        />
      </TickContext.Provider>
    ),
    { width: opts.width, height: 14 },
  );
  await setup.renderOnce();
  await setup.renderOnce();
  const lines = setup.captureCharFrame().split("\n");
  setup.renderer.destroy();
  setup = undefined;
  return lines;
}

/** Fails when `text` is missing, or drawn cut with anything but `…` after
 *  it. With `mayDrop`, a row too tight for it may leave it out. */
function expectWholeOrMarked(
  line: string,
  text: string,
  at: string,
  mayDrop = false,
): void {
  let shared = text.length;
  while (shared > 0 && !line.includes(text.slice(0, shared))) shared--;
  const ok =
    shared === text.length ||
    (shared > 0 && line.includes(text.slice(0, shared) + "…")) ||
    (mayDrop && shared < 2);
  expect(ok, `${at}: ${line.trimEnd()}`).toBe(true);
}

/** The README demo's sidebar: fixed cells that fill a 32-column rail. */
const EXTRA_FIELDS: ColumnsConfig = {
  row1: {
    left: ["index", "status:short", "project"],
    right: ["agent", "pane"],
  },
};

describe("row truncation", () => {
  for (const filler of [0, 12]) {
    const list = filler ? "a scrolling list" : "a short list";

    it(`marks every cut in the picker, in ${list}`, async () => {
      for (const preview of [false, true]) {
        for (let width = 60; width <= 190; width += 10) {
          const at = `${width} columns, preview ${preview}`;
          const lines = await render({ width, preview, filler });
          const row = lines.find((l) => l.includes("■"))!;
          // Beside a preview the project name alone can take the row.
          const tight = preview && width < 80;
          expectWholeOrMarked(row, "Sync offline edits", at, tight);
          expectWholeOrMarked(row, "feat/offline-sync", at, tight);
          expect(row, at).toContain("ccmux:1.5");
        }
      }
    });

    it(`marks every cut in the sidebar, in ${list}`, async () => {
      for (const columns of [undefined, EXTRA_FIELDS]) {
        for (let width = 24; width <= 44; width += 2) {
          const at = `${width} columns`;
          const lines = await render({
            width,
            sidebar: true,
            columns,
            filler,
          });
          const row = lines.findIndex((l) => l.includes("■"));
          expectWholeOrMarked(lines[row + 1]!, "Sync offline edits", at);
          // `!` draws exactly as before, a status cell beside it or not.
          expect(lines[row], at).toContain("!");
          // A session and window with no pane names another place.
          expect(lines.join("\n"), at).not.toMatch(/:1(?!\.5)/);
          expect(lines.join("\n"), at).toContain(":1.5");
        }
      }
    });
  }

  it("keeps the branch and summary readable at the usual picker widths", async () => {
    for (const [width, preview] of [
      [80, false],
      [150, false],
      [150, true],
      [190, false],
      [190, true],
    ] as const) {
      const lines = await render({ width, preview });
      const row = lines.find((l) => l.includes("■"))!;
      expect(row, `${width} ${preview}`).toContain("feat/offline");
      expect(row, `${width} ${preview}`).toContain("Sync offlin");
    }
  });

  it("marks a cut in free-width cells and in wide text", async () => {
    const columns: ColumnsConfig = {
      row1: { left: ["status", "branch", "cwd"], right: ["pane"] },
      row2: { left: ["summary"], right: ["branch"] },
    };
    for (let width = 40; width <= 90; width += 5) {
      const lines = await render({
        width,
        sidebar: true,
        columns,
        overrides: { summary: "同期オフライン編集を保存する" },
      });
      const row = lines.findIndex((l) => l.includes("■"));
      const at = `${width} columns`;
      expectWholeOrMarked(lines[row]!, "feat/offline-sync", at);
      expectWholeOrMarked(lines[row]!, "/work/repos/notes", at);
      expectWholeOrMarked(lines[row + 1]!, "同期オフライン編集を保存する", at);
      expectWholeOrMarked(lines[row + 1]!, "feat/offline-sync", at);
      for (const line of lines)
        expect(displayWidth(line.trimEnd()), at).toBeLessThanOrEqual(width);
    }
  });

  it("never cuts the pane number in a group that drops the session name", async () => {
    for (let width = 18; width <= 34; width++) {
      const lines = await render({
        width,
        sidebar: true,
        columns: EXTRA_FIELDS,
        groupBy: "session",
        overrides: {
          status: "idle",
          attentionType: null,
          pendingTool: null,
          tmuxTarget: "ccmux:1.10",
        },
      });
      const row = lines.find((l) => l.includes("●"))!;
      expect(row, `${width} columns`).toMatch(/(Codex|cx) *(…|1\.10)? *$/);
    }
  });

  it("never cuts the pane number on a crowded, scrolling picker row", async () => {
    for (const preview of [false, true]) {
      for (let width = 34; width <= 90; width++) {
        const lines = await render({
          width,
          preview,
          filler: 12,
          overrides: {
            tmuxTarget: "ccmux:1.10",
            pendingTool: "AskUserQuestion",
            branchPRs: [{ id: "351", href: "https://example.com/351" }],
          },
        });
        const row = lines.find((l) => l.includes("■"))!;
        const at = `${width} columns, preview ${preview}: ${row}`;
        expect(row, at).not.toMatch(/:1(?!\.10)/);
      }
    }
  });

  it("marks a fixed cell's cut", async () => {
    const lines = await render({
      width: 140,
      overrides: { version: "20260101.1234.5" },
    });
    expect(lines.join("\n")).toContain("v20260101…");
  });
});

describe("the sidebar's agent and pane columns", () => {
  const others = [
    { agentType: "claude", status: "idle", tmuxTarget: "ccmux:2.1" },
    { agentType: "opencode", status: "working", tmuxTarget: "ccmux:2.3" },
    { agentType: "codex", status: "idle", tmuxTarget: "ccmux:3.2" },
  ] as const;
  const draw = async (width: number) => {
    const lines = await render({
      width,
      sidebar: true,
      columns: EXTRA_FIELDS,
      others: [...others],
    });
    const rows = ["1.5", "2.1", "2.3", "3.2"].map(
      // The waiting row's full target line, when it has one, comes later.
      (pane) => lines.find((l) => l.includes(`:${pane}`))!,
    );
    return { lines, rows };
  };

  it("keeps every window and pane number, on one right edge", async () => {
    for (let width = 24; width <= 44; width++) {
      const { lines, rows } = await draw(width);
      const at = `${width} columns:\n${lines.join("\n")}`;
      const ends = rows.map((row) => row.trimEnd().length);
      expect(new Set(ends).size, at).toBe(1);
      // One form for all: whole, or cut to the same name.
      const names = rows.map((row) => row.match(/(\S*):\d\.\d/)![1]);
      expect(new Set(names).size, at).toBe(1);
      if (width >= 27) expect(names[0], at).toBe("ccmux");
      else expect(names[0], at).toEndWith("…");
    }
  });

  it("switches every agent to its code before cutting a pane", async () => {
    for (const width of [24, 28, 30]) {
      const { rows } = await draw(width);
      const at = `${width} columns`;
      const starts = rows.map((row) => row.search(/\b(cx|cc|oc)\b/));
      expect(starts[0], at).toBeGreaterThan(0);
      expect(new Set(starts).size, at).toBe(1);
    }
    // With room for the names, they stay.
    const { rows } = await draw(36);
    expect(rows[2]).toContain("OpenCode");
  });
});

describe("the band's target line in the sidebar", () => {
  it("starts under row 2's text", async () => {
    for (const width of [30, 32]) {
      const lines = await render({ width, sidebar: true });
      const row = lines.findIndex((l) => l.includes("■"));
      expect(lines[row + 2]!.indexOf("ccmux:1.5")).toBe(
        lines[row + 1]!.indexOf("Sync"),
      );
    }
  });

  it("starts at the row's own edge when nothing indents row 2", async () => {
    const lines = await render({
      width: 32,
      sidebar: true,
      columns: { row1: { left: ["index", "status"], right: ["agent"] } },
    });
    const row = lines.findIndex((l) => l.includes("■"));
    expect(lines[row + 1]!.indexOf("Sync")).toBe(1);
    expect(lines[row + 2]!.indexOf("ccmux:1.5")).toBe(1);
  });

  it("yields to a pane cell, and the next row moves up", async () => {
    for (const width of [30, 32]) {
      const lines = await render({
        width,
        sidebar: true,
        columns: EXTRA_FIELDS,
        filler: 1,
      });
      const row = lines.findIndex((l) => l.includes("■"));
      expect(lines[row]).toContain("ccmux:1.5");
      expect(lines[row + 1]).toContain("Sync");
      expect(lines[row + 2]).toContain("notes (1)");
    }
  });

  it("stays when the pane cell shortens the session name", async () => {
    const lines = await render({
      width: 30,
      sidebar: true,
      columns: EXTRA_FIELDS,
      overrides: { tmuxTarget: "my-long-api:1.5" },
      filler: 1,
    });
    const row = lines.findIndex((l) => l.includes("■"));
    expect(lines[row]).toContain("…:1.5");
    expect(lines[row + 2]).toContain("my-long-api:1.5");
    expect(lines[row + 3]).toContain("notes (1)");
  });

  it("comes back when the rail has no room for the pane cell", async () => {
    const lines = await render({
      width: 20,
      sidebar: true,
      columns: EXTRA_FIELDS,
    });
    const row = lines.findIndex((l) => l.includes("■"));
    expect(lines[row]).not.toContain(":1");
    expect(lines[row + 2]).toContain("…:1.5");
  });
});
