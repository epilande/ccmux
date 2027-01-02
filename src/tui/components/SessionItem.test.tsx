import { describe, it, expect, afterEach } from "bun:test";
import { testRender } from "@opentui/solid";
import { MouseButtons } from "@opentui/core/testing";
import {
  RGBA,
  TextAttributes,
  type CapturedFrame,
  type CapturedSpan,
} from "@opentui/core";
import { createSignal } from "solid-js";
import { SessionItem, alignText } from "./SessionItem";
import { abbreviateTarget } from "./session-columns";
import { TickContext } from "../store";
import { theme } from "../theme";
import { mockEnrichedSession } from "./test-helpers";
import { displayWidth } from "../utils/format";
import { HANDOFF_BADGE } from "./session-columns";
import type { EnrichedSession } from "../../types";

type Setup = Awaited<ReturnType<typeof testRender>>;
let setup: Setup;

afterEach(() => {
  setup?.renderer.destroy();
});

async function renderItem(
  props: {
    session?: EnrichedSession;
    selected?: boolean;
    index?: number;
    sidebar?: boolean;
    isActiveSession?: boolean;
    columns?: import("../../lib/preferences").ColumnsConfig;
    promptDisplay?: import("../../lib/preferences").PromptDisplay;
    highlights?: import("./SessionItem").SessionItemHighlights | null;
    transcriptSnippet?: string;
    matchSource?: import("../utils/grouping").MatchSource;
  },
  width = 100,
  height = 3,
) {
  const [tick] = createSignal(0);
  const session = props.session ?? mockEnrichedSession();
  setup = await testRender(
    () => (
      <TickContext.Provider value={{ tick }}>
        <SessionItem
          session={session}
          selected={props.selected ?? false}
          index={props.index ?? 0}
          previewWidth={30}
          sidebar={props.sidebar}
          isActiveSession={props.isActiveSession}
          columns={props.columns}
          promptDisplay={props.promptDisplay}
          highlights={props.highlights}
          transcriptSnippet={props.transcriptSnippet}
          matchSource={props.matchSource}
        />
      </TickContext.Provider>
    ),
    { width, height },
  );
  await setup.renderOnce();
  return setup.captureCharFrame();
}

/** Start column of the first span on line 0 containing `needle`, plus the
 *  span itself. captureCharFrame() is text-only, so placement and styling
 *  have to be read off captureSpans(): spans arrive in visual order, each
 *  with its display width, so walking them gives every span's column. */
function spanStartOnLine0(
  frame: CapturedFrame,
  needle: string,
): { span: CapturedSpan; start: number } {
  let offset = 0;
  for (const span of frame.lines[0]!.spans) {
    if (span.text.includes(needle)) return { span, start: offset };
    offset += span.width;
  }
  throw new Error(`span containing "${needle}" not found on line 0`);
}

describe("SessionItem", () => {
  it("renders session index 1 for first item", async () => {
    const frame = await renderItem({ index: 0 });
    expect(frame).toContain(" 1 ");
  });

  it("renders session index 5 for fifth item", async () => {
    const frame = await renderItem({ index: 4 });
    expect(frame).toContain(" 5 ");
  });

  it("renders no shortcut digit for index >= 9", async () => {
    // Index 9 = 10th session, no keyboard shortcut
    const frame0 = await renderItem({ index: 0 });
    const frame9 = await renderItem({ index: 9 });
    // First session has "1", tenth should not have "10"
    expect(frame0).toContain(" 1 ");
    expect(frame9).not.toContain(" 10 ");
  });

  it("renders project dirname", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ cwd: "/Users/test/Code/myapp" }),
    });
    expect(frame).toContain("myapp");
  });

  it("renders git branch", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ gitBranch: "main" }),
    });
    expect(frame).toContain(":main");
  });

  it("renders worktree indicator", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ gitBranch: "feat", isWorktree: true }),
    });
    expect(frame).toContain(":feat+");
  });

  it("does not render worktree indicator when not worktree", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ gitBranch: "feat", isWorktree: false }),
    });
    expect(frame).toContain(":feat");
    expect(frame).not.toContain(":feat+");
  });

  it("labels a worktree row with its repo, not its parent directory", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        cwd: "/Users/test/Code/ccmux/.claude/worktrees/parking",
        mainRepoRoot: "/Users/test/Code/ccmux",
        project: "ccmux",
        isWorktree: true,
      }),
    });
    expect(frame).toContain("ccmux/parking");
    expect(frame).not.toContain("worktrees/parking");
  });

  it("keeps the repo on a worktree row in compact (dirname) mode", async () => {
    // Compact mode drops path context, but the repo is identity: without it
    // two same-named worktrees of different repos render identically.
    const frame = await renderItem({
      session: mockEnrichedSession({
        cwd: "/Users/test/Code/ccmux/.claude/worktrees/parking",
        mainRepoRoot: "/Users/test/Code/ccmux",
        project: "ccmux",
        isWorktree: true,
      }),
      columns: { row1: { left: [{ field: "project", mode: "dirname" }] } },
    });
    expect(frame).toContain("ccmux/parking");
  });

  it("names the worktree from its root when the pane sits in a subdirectory", async () => {
    // A pane that `cd`s into the worktree renders `ccmux/tui` otherwise:
    // a worktree nobody created, asserted confidently by the repo prefix.
    const frame = await renderItem({
      session: mockEnrichedSession({
        cwd: "/Users/test/Code/ccmux/.claude/worktrees/parking/src/tui",
        worktreeRoot: "/Users/test/Code/ccmux/.claude/worktrees/parking",
        mainRepoRoot: "/Users/test/Code/ccmux",
        project: "ccmux",
        isWorktree: true,
      }),
    });
    expect(frame).toContain("ccmux/parking");
    expect(frame).not.toContain("ccmux/tui");
  });

  it("renders the plain path when the worktree is named after its repo", async () => {
    // `ccmux/ccmux` says nothing twice; the path is more informative.
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          cwd: "/Users/test/Code/trees/ccmux",
          worktreeRoot: "/Users/test/Code/trees/ccmux",
          mainRepoRoot: "/Users/test/Code/ccmux",
          project: "ccmux",
          isWorktree: true,
        }),
      },
      140,
    );
    expect(frame).not.toContain("ccmux/ccmux");
    expect(frame).toContain("trees/ccmux");
  });

  it("does not fabricate a repo prefix when mainRepoRoot is null (O1)", async () => {
    // A worktree of a bare repo (or a `--separate-git-dir` layout) has no
    // main checkout, so mainRepoRoot is genuinely null (S5). `project` in
    // that case is just the pane cwd's basename, not a repo name - a stale
    // `?? session.project` fallback here would fabricate a `<repo>/<worktree>`
    // label out of it. Pane cwd basename ("featx") deliberately differs from
    // the worktree root's tail ("wt") so the `repo === worktreeName` guard
    // can't accidentally suppress the fabrication and mask the bug.
    //
    // Dirname (compact) mode: a real repoPrefix survives width pressure and
    // compact mode (see the earlier "keeps the repo... in compact mode"
    // test), so this is where a fabricated one would be most visible.
    const frame = await renderItem({
      session: mockEnrichedSession({
        cwd: "/Users/test/Code/host/wt/src/featx",
        worktreeRoot: "/Users/test/Code/host/wt",
        mainRepoRoot: null,
        project: "featx",
        isWorktree: true,
      }),
      columns: { row1: { left: [{ field: "project", mode: "dirname" }] } },
    });
    expect(frame).not.toContain("featx/wt");
    expect(frame).not.toContain("wt");
  });

  it("falls back to the plain path for a non-worktree row", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          cwd: "/Users/test/Code/ccmux",
          mainRepoRoot: "/Users/test/Code/ccmux",
          project: "ccmux",
          isWorktree: false,
        }),
      },
      140,
    );
    expect(frame).toContain("Code/ccmux");
  });

  it("renders idle status", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ status: "idle" }),
    });
    expect(frame).toContain("● idle");
  });

  it("renders the invoke badge for a running subprocess invoke row", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        agentType: "codex",
        status: "working",
        tmuxPane: null,
        originInvocationId: "inv_run1",
        originInvocationStatus: "running",
      }),
    });
    // A running invoke renders the active "working" badge (matching a normal
    // working session by design). It is not a terminal outcome, so it shows no
    // ✓/✗; the succeeded/failed cases below assert the invoke-specific path.
    expect(frame).toContain("working");
    expect(frame).not.toContain("✓");
    expect(frame).not.toContain("✗");
  });

  it("renders the invoke badge for a succeeded invoke row", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        agentType: "codex",
        status: "idle",
        attentionState: "unread",
        tmuxPane: null,
        originInvocationId: "inv_ok1",
        originInvocationStatus: "succeeded",
      }),
    });
    expect(frame).toContain("✓");
    expect(frame).toContain("done");
  });

  it("renders the invoke badge for a failed invoke row", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        agentType: "codex",
        status: "idle",
        attentionState: "unread",
        tmuxPane: null,
        originInvocationId: "inv_bad1",
        originInvocationStatus: "failed",
      }),
    });
    expect(frame).toContain("✗");
    expect(frame).toContain("failed");
  });

  it("uses the normal status badge for a real session (no invoke status)", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ status: "working" }),
    });
    // Normal working badge, not the invoke spinner/labels
    expect(frame).toContain("working");
    expect(frame).not.toContain("✓");
    expect(frame).not.toContain("✗");
  });

  it("renders attention label for waiting permission", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        status: "waiting",
        attentionType: "permission",
      }),
    });
    expect(frame).toContain("Permission");
  });

  it("renders attention label for pending tool", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        status: "waiting",
        attentionType: "permission",
        pendingTool: "Edit",
      }),
    });
    expect(frame).toContain("Edit");
    // pendingTool takes priority over "Permission"
    expect(frame).not.toContain("Permission");
  });

  it("right-aligns attention label adjacent to agent column", async () => {
    const width = 160;
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          status: "waiting",
          attentionType: "permission",
          agentType: "claude",
        }),
      },
      width,
    );
    const line = frame.split("\n").find((l) => l.includes("Permission"));
    expect(line).toBeDefined();
    const permIdx = line!.indexOf("Permission");
    const claudeIdx = line!.indexOf("Claude");
    // Permission must sit in the right half (not pinned to project column)
    expect(permIdx).toBeGreaterThan(width / 2);
    // Permission must be immediately before the agent column (small gap)
    expect(claudeIdx).toBeGreaterThan(permIdx);
    expect(claudeIdx - (permIdx + "Permission".length)).toBeLessThan(5);
  });

  it("renders subagent count", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        status: "idle",
        subagents: [
          {
            agentId: "sub1",
            status: "working",
            attentionType: null,
            pendingTool: null,
            lastActivityAt: null,
            startedAt: null,
          },
          {
            agentId: "sub2",
            status: "idle",
            attentionType: null,
            pendingTool: null,
            lastActivityAt: null,
            startedAt: null,
          },
        ],
      }),
    });
    expect(frame).toContain("2 Agent");
  });

  it("badges a row a handoff is queued for, and only while it is", async () => {
    const queued = {
      pendingHandoff: {
        fromSessionId: "s9",
        queuedAt: "2024-01-15T12:00:00Z",
      },
    };
    expect(
      await renderItem({ session: mockEnrichedSession(queued) }),
    ).toContain(HANDOFF_BADGE);
    // The same row without the field: the badge is the daemon's fact, not a
    // decoration the row wears by default.
    expect(await renderItem({ session: mockEnrichedSession() })).not.toContain(
      HANDOFF_BADGE,
    );
    // And it survives the sidebar, where the subagent count does not.
    expect(
      await renderItem(
        { session: mockEnrichedSession(queued), sidebar: true },
        30,
      ),
    ).toContain(HANDOFF_BADGE);
  });

  it("keeps the badge beside the attention label, not over it", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        status: "waiting",
        attentionType: "permission",
        pendingHandoff: {
          fromSessionId: "s9",
          queuedAt: "2024-01-15T12:00:00Z",
        },
      }),
    });
    const line = frame.split("\n").find((l) => l.includes("Permission"))!;
    expect(line).toBeDefined();
    // Both drawn, the badge after the label: the cell reserves room for the
    // pair, so neither overwrites the other.
    expect(line.indexOf(HANDOFF_BADGE)).toBeGreaterThan(
      line.indexOf("Permission"),
    );
  });

  it("ellipsizes an attention label longer than the cap", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          status: "waiting",
          attentionType: "permission",
          pendingTool: "Bash(git status --porcelain)",
        }),
      },
      160,
    );
    // Capped to 12 chars with an ellipsis; the full tool string never shows.
    expect(frame).toContain("…");
    expect(frame).not.toContain("Bash(git status --porcelain)");
  });

  it("ellipsizes a long path instead of clipping it mid-word", async () => {
    // At a narrow width the dirname no longer fits; it must show `…`, not a
    // silent hard clip like "claude-tool".
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          cwd: "/Users/epilande/Code/epilande/claude-toolkit",
          gitBranch: "main",
        }),
      },
      40,
    );
    expect(frame).toContain("…");
    expect(frame).toContain("claude-to");
    expect(frame).not.toContain("claude-toolkit");
  });

  it("shows agent column at wide width", async () => {
    const frame = await renderItem(
      { session: mockEnrichedSession({ agentType: "claude" }) },
      160,
    );
    expect(frame).toContain("Claude");
  });

  it("keeps sibling columns on the row when a search highlight overflows the project cell", async () => {
    // A search highlight renders untruncated, so the cell must flex-clip it
    // instead of shoving siblings off-row (see SessionItem's `highlightUnbounded`).
    const longPath = "/Users/epilande/Code/" + "a".repeat(180);
    const frame = await renderItem(
      {
        session: mockEnrichedSession({ agentType: "claude", cwd: longPath }),
        highlights: { project: longPath },
      },
      160,
    );
    // The agent column survives at the row's right edge.
    expect(frame).toContain("Claude");
  });

  it("hides agent column at narrow width", async () => {
    const frame = await renderItem(
      { session: mockEnrichedSession({ agentType: "claude" }) },
      60,
    );
    expect(frame).not.toContain("Claude");
  });

  it("calls onActivate when clicked", async () => {
    const [tick] = createSignal(0);
    let calls = 0;
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionItem
            session={mockEnrichedSession()}
            selected={false}
            index={0}
            previewWidth={30}
            onActivate={() => {
              calls++;
            }}
          />
        </TickContext.Provider>
      ),
      { width: 100, height: 3 },
    );
    await setup.renderOnce();
    await setup.mockMouse.click(5, 0);
    expect(calls).toBe(1);
  });

  it("right-click fires onContextMenu, not onActivate", async () => {
    const [tick] = createSignal(0);
    let activateCalls = 0;
    let contextMenuCalls = 0;
    let lastX = -1;
    let lastY = -1;
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionItem
            session={mockEnrichedSession()}
            selected={false}
            index={0}
            previewWidth={30}
            onActivate={() => {
              activateCalls++;
            }}
            onContextMenu={(event) => {
              contextMenuCalls++;
              lastX = event.x;
              lastY = event.y;
            }}
          />
        </TickContext.Provider>
      ),
      { width: 100, height: 3 },
    );
    await setup.renderOnce();
    await setup.mockMouse.click(7, 0, MouseButtons.RIGHT);

    expect(contextMenuCalls).toBe(1);
    expect(activateCalls).toBe(0);
    expect(lastX).toBe(7);
    expect(lastY).toBe(0);
  });

  it("left-click does not fire onContextMenu", async () => {
    const [tick] = createSignal(0);
    let activateCalls = 0;
    let contextMenuCalls = 0;
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionItem
            session={mockEnrichedSession()}
            selected={false}
            index={0}
            previewWidth={30}
            onActivate={() => {
              activateCalls++;
            }}
            onContextMenu={() => {
              contextMenuCalls++;
            }}
          />
        </TickContext.Provider>
      ),
      { width: 100, height: 3 },
    );
    await setup.renderOnce();
    await setup.mockMouse.click(5, 0, MouseButtons.LEFT);

    expect(activateCalls).toBe(1);
    expect(contextMenuCalls).toBe(0);
  });
});

describe("SessionItem sidebar mode", () => {
  it("shows the index in sidebar mode so marking has a visible column", async () => {
    const frame = await renderItem({ index: 0, sidebar: true }, 30);
    expect(frame).toContain(" 1 ");
  });

  it("shows project dirname in sidebar mode", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({ cwd: "/Users/test/Code/myapp" }),
        sidebar: true,
      },
      30,
    );
    expect(frame).toContain("myapp");
  });

  it("renders agent short code (not full name) in sidebar mode", async () => {
    const frame = await renderItem(
      { session: mockEnrichedSession({ agentType: "claude" }), sidebar: true },
      30,
    );
    expect(frame).toContain("cc");
    expect(frame).not.toContain("Claude");
  });

  it("renders prompt and time on row 2 in sidebar mode by default", async () => {
    const oneMinuteAgo = new Date(Date.now() - 60_000).toISOString();
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          lastPrompt: "fix the bug",
          lastActivityAt: oneMinuteAgo,
        }),
        sidebar: true,
      },
      30,
    );
    const lines = frame.split("\n");
    expect(lines[1]).toContain("fix the bug");
    expect(lines[1]).toContain("1m");
  });

  it("does not render the pane target in sidebar mode by default", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          tmuxTarget: "dev:1.0",
          lastPrompt: "fix the bug",
        }),
        sidebar: true,
      },
      30,
    );
    expect(frame).not.toContain("dev:1.0");
  });

  it("renders the tmux window index in its own column in sidebar mode", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({ tmuxTarget: "dev:12.0" }),
        index: 0,
        sidebar: true,
        // Explicit columns: `window` is opt-in, not a sidebar default,
        // so this test pins the field's rendering, not the defaults.
        columns: { row1: { left: ["index", "window", "status", "project"] } },
      },
      30,
    );
    const lines = frame.split("\n");
    // Row 1 is `index, window, status, project`: quick-jump 1, then :12.
    expect(lines[0]).toMatch(/1\s+:12\s/);
  });

  it("renders a blank window cell when the session has no tmux target", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({ tmuxTarget: null }),
        index: 0,
        sidebar: true,
        // Explicit columns: `window` is opt-in, not a sidebar default.
        columns: { row1: { left: ["index", "window", "status", "project"] } },
      },
      30,
    );
    const lines = frame.split("\n");
    // No index to show, but the cell still takes its 3 columns: the five
    // characters between the quick-jump number and the status dot are all
    // spaces, and the dot sits at offset 7, exactly where it sits on a
    // row with an index (` 1 :12 ● ...`).
    expect(lines[0]!.slice(2, 7)).toBe("     ");
    expect(lines[0]!.indexOf("●")).toBe(7);
    expect(lines[0]).toContain("myapp");
  });

  it("updates the window cell when the session moves to another window", async () => {
    const [tick] = createSignal(0);
    const [session, setSession] = createSignal(
      mockEnrichedSession({ tmuxTarget: "dev:3.0" }),
    );
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionItem
            session={session()}
            selected={false}
            index={0}
            previewWidth={30}
            sidebar
            // Explicit columns: `window` is opt-in, not a sidebar default.
            columns={{
              row1: { left: ["index", "window", "status", "project"] },
            }}
          />
        </TickContext.Provider>
      ),
      { width: 30, height: 3 },
    );
    await setup.renderOnce();
    let lines = setup.captureCharFrame().split("\n");
    expect(lines[0]).toMatch(/1\s+:3\s/);
    // `move-window` 3 -> 8: the row re-sorts, and the cell must follow
    // without a remount. Reading the index once at mount would keep
    // showing 3 until a reconnect.
    setSession(mockEnrichedSession({ tmuxTarget: "dev:8.0" }));
    await setup.renderOnce();
    lines = setup.captureCharFrame().split("\n");
    expect(lines[0]).toMatch(/1\s+:8\s/);
    expect(lines[0]).not.toMatch(/1\s+:3\s/);
  });

  it("renders the window cell dimmed on the right side of the row when placed there", async () => {
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionItem
            session={mockEnrichedSession({ tmuxTarget: "dev:3.0" })}
            selected={false}
            index={0}
            previewWidth={30}
            sidebar
            // Explicit columns: `window` is opt-in, not a sidebar default.
            // The README recommends the right side, so this test pins that
            // the cell renders there, dimmed, and after the project cell
            // rather than next to the jump key.
            columns={{
              row1: {
                left: ["index", "status", "project"],
                right: ["pr:short", "agent:short", "window"],
              },
            }}
          />
        </TickContext.Provider>
      ),
      { width: 30, height: 3 },
    );
    await setup.renderOnce();
    const spans = setup.captureSpans();
    const { span: windowSpan, start: windowStart } = spanStartOnLine0(
      spans,
      ":3",
    );
    // Dimmed, unlike the jump key: the DIM attribute is what makes `:3`
    // read as a window instead of a second row number. A bare toContain
    // would pass with `:3` on the left and never check the dimming.
    expect(windowSpan.attributes & TextAttributes.DIM).not.toBe(0);
    const { span: indexSpan } = spanStartOnLine0(spans, "1");
    expect(indexSpan.attributes & TextAttributes.DIM).toBe(0);
    // On the right: after the project text ends, and last, after the agent code.
    const { span: projectSpan, start: projectStart } = spanStartOnLine0(
      spans,
      "myapp",
    );
    const { start: agentStart } = spanStartOnLine0(spans, "cc");
    expect(windowStart).toBeGreaterThanOrEqual(
      projectStart + projectSpan.width,
    );
    expect(windowStart).toBeGreaterThan(agentStart);
  });

  it("renders the short PR label on row 1 in sidebar mode", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          branchPRs: [{ id: "66", href: "https://github.com/x/y/pull/66" }],
        }),
        sidebar: true,
      },
      30,
    );
    const lines = frame.split("\n");
    expect(lines[0]).toContain("#66");
    expect(lines[0]).not.toContain("PR #66");
  });

  it("collapses sidebar row 2 when only time has data", async () => {
    const oneMinuteAgo = new Date(Date.now() - 60_000).toISOString();
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          lastPrompt: null,
          lastActivityAt: oneMinuteAgo,
        }),
        sidebar: true,
      },
      30,
    );
    const lines = frame.split("\n");
    expect(lines[1].trim()).toBe("");
  });

  it("collapses sidebar row 2 when prompt and time are both missing", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          lastPrompt: null,
          lastActivityAt: null,
          lastUserInputAt: null,
        }),
        sidebar: true,
      },
      30,
    );
    const lines = frame.split("\n");
    expect(lines[1].trim()).toBe("");
  });

  it("shows ! for attention instead of full label", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          status: "waiting",
          attentionType: "permission",
        }),
        sidebar: true,
      },
      30,
    );
    expect(frame).toContain("!");
    expect(frame).not.toContain("Permission");
  });

  it("right-aligns ! adjacent to agent short code in sidebar", async () => {
    const width = 30;
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          status: "waiting",
          attentionType: "permission",
          agentType: "claude",
        }),
        sidebar: true,
      },
      width,
    );
    const line = frame
      .split("\n")
      .find((l) => l.includes("!") && l.includes("cc"));
    expect(line).toBeDefined();
    const exclamIdx = line!.indexOf("!");
    const ccIdx = line!.indexOf("cc");
    // ! sits in the right half, immediately before the agent code
    expect(exclamIdx).toBeGreaterThan(width / 2);
    expect(ccIdx).toBeGreaterThan(exclamIdx);
    expect(ccIdx - (exclamIdx + 1)).toBeLessThan(5);
  });

  it("shows active indicator for active session", async () => {
    const frame = await renderItem(
      { sidebar: true, isActiveSession: true },
      30,
    );
    expect(frame).toContain("▎");
  });

  it("hides active indicator for inactive session", async () => {
    const frame = await renderItem(
      { sidebar: true, isActiveSession: false },
      30,
    );
    expect(frame).not.toContain("▎");
  });

  it("hides subagent count in sidebar mode", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          status: "idle",
          subagents: [
            {
              agentId: "sub1",
              status: "working",
              attentionType: null,
              pendingTool: null,
              lastActivityAt: null,
              startedAt: null,
            },
          ],
        }),
        sidebar: true,
      },
      30,
    );
    expect(frame).not.toContain("Agent");
  });
});

describe("SessionItem row 2 (subtitle)", () => {
  it("renders lastPrompt on row 2 when present", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "refactor this file" }),
      columns: { row2: { left: ["prompt"] } },
      promptDisplay: "row2",
    });
    expect(frame).toContain("refactor this file");
  });

  it("normalizes whitespace in prompt", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt: "multi\n  line\t  prompt",
      }),
      columns: { row2: { left: ["prompt"] } },
      promptDisplay: "row2",
    });
    expect(frame).toContain("multi line prompt");
    expect(frame).not.toContain("multi\n");
  });

  it("collapses to height 1 when row 2 has no content", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: null }),
    });
    const lines = frame.split("\n");
    expect(lines[0].trim()).not.toBe("");
    expect(lines[1].trim()).toBe("");
  });

  it("renders 2 lines when prompt present", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "do the thing" }),
      columns: { row2: { left: ["prompt"] } },
      promptDisplay: "row2",
    });
    const lines = frame.split("\n");
    expect(lines[0].trim()).not.toBe("");
    expect(lines[1]).toContain("do the thing");
  });

  it("renders cwd subtitle when configured and present", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        cwd: "/Users/test/Code/deep/nested",
        paneCwd: "/Users/test/Code/deep/nested",
      }),
      columns: { row2: { left: ["cwd"] } },
      promptDisplay: "row2",
    });
    expect(frame).toContain("nested");
  });

  it("renders branch subtitle when configured and present", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ gitBranch: "feature/xyz" }),
      columns: { row2: { left: ["branch"] } },
      promptDisplay: "row2",
    });
    expect(frame).toContain("feature/xyz");
  });

  it("marks a worktree on the standalone branch column too", async () => {
    // The default project cell appends `+`; moving branch to its own column
    // used to drop the indicator silently.
    const frame = await renderItem({
      session: mockEnrichedSession({ gitBranch: "feature/xyz" }),
      columns: { row2: { left: ["branch"] } },
      promptDisplay: "row2",
    });
    expect(frame).not.toContain("feature/xyz+");

    const worktreeFrame = await renderItem({
      session: mockEnrichedSession({
        gitBranch: "feature/xyz",
        isWorktree: true,
      }),
      columns: { row2: { left: ["branch"] } },
      promptDisplay: "row2",
    });
    expect(worktreeFrame).toContain("feature/xyz+");
  });

  it("collapses row 2 when configured subtitle has no data", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ gitBranch: null }),
      columns: { row2: { left: ["branch"] } },
      promptDisplay: "row2",
    });
    const lines = frame.split("\n");
    expect(lines[1].trim()).toBe("");
  });

  it("renders split subtitle with right-side field", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt: "hi",
        tmuxTarget: "dev:1.0",
      }),
      columns: { row2: { left: ["prompt"], right: ["pane"] } },
      promptDisplay: "row2",
    });
    expect(frame).toContain("hi");
    expect(frame).toContain("dev:1.0");
  });

  it("renders lastPrompt inline on row 1 with the default layout", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "fix the daemon race" }),
    });
    const lines = frame.split("\n");
    // Default is inline: the prompt rides row 1 and row 2 stays collapsed.
    expect(lines[0]).toContain("fix the daemon race");
    expect(lines[1].trim()).toBe("");
  });

  it("reduces slash-command markup to the command line", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt:
          "<command-name>/code-review</command-name> <command-message>code-review</command-message> <command-args>--fix</command-args>",
      }),
    });
    expect(frame).toContain("/code-review --fix");
    expect(frame).not.toContain("<command-name>");
  });

  it("unwraps local-command stdout markup", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt: "<local-command-stdout>Cancelled</local-command-stdout>",
      }),
    });
    expect(frame).toContain("Cancelled");
    expect(frame).not.toContain("<local-command-stdout>");
  });

  it("renders the matched older prompt line when only prompts highlights match", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt: "the newest message",
        prompts: ["please refactor the parser", "the newest message"],
      }),
      highlights: {
        lastPrompt: null,
        // A single highlighted prompt line (substring match, one <b> span).
        prompts: "please <b>refactor the parser</b>",
      },
    });
    // The older matched prompt surfaces (markup stripped), not the newest.
    expect(frame).toContain("please refactor the parser");
    expect(frame).not.toContain("the newest message");
    expect(frame).not.toContain("<b>");
  });

  it("renders the transcript snippet when a transcript-only match has no prompt highlight", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt: "the newest message",
      }),
      // No lastPrompt and no prompts highlight: the transcript snippet is the
      // only signal for why the row matched, so it renders in the prompt cell.
      highlights: { lastPrompt: null },
      // Distinctive head token: the cell truncates to its budget, so assert on
      // the leading text that survives the clip rather than the whole snippet.
      transcriptSnippet: "ZZHIT from the assistant transcript",
    });
    expect(frame).toContain("ZZHIT");
    expect(frame).not.toContain("the newest message");
  });

  it("tags a pane-ranked match with a dim [pane] cue in the prompt cell", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "the newest message" }),
      // A pane-content match leaves no highlight anywhere on the row.
      highlights: null,
      matchSource: "pane",
    });
    expect(frame).toContain("[pane]");
    expect(frame).toContain("the newest message");
  });

  it("tags a transcript-ranked match alongside its snippet", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "the newest message" }),
      highlights: { lastPrompt: null },
      transcriptSnippet: "ZZHIT from the assistant transcript",
      matchSource: "transcript",
    });
    expect(frame).toContain("[transcript]");
    expect(frame).toContain("ZZHIT");
  });

  it("tags a cwd-ranked match whose highlights carry no visible field", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "the newest message" }),
      // A cwd fuzzy match builds a highlights object, but the cwd markup is
      // not rendered by any cell, so the tag must still appear.
      highlights: {
        project: null,
        cwd: "/Users/test/<b>Code</b>/myapp",
        gitBranch: null,
        lastPrompt: null,
        prompts: null,
      },
      matchSource: "cwd",
    });
    expect(frame).toContain("[cwd]");
  });

  it("renders no tag for identity or prompt matches (highlights already visible)", async () => {
    const identityFrame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "the newest message" }),
      highlights: { project: "<b>myapp</b>" },
      matchSource: "identity",
    });
    expect(identityFrame).not.toContain("[identity]");

    const promptFrame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt: "the newest message",
        prompts: ["please refactor the parser", "the newest message"],
      }),
      highlights: {
        lastPrompt: null,
        prompts: "please <b>refactor the parser</b>",
      },
      matchSource: "prompt",
    });
    expect(promptFrame).not.toContain("[prompt]");
  });

  it("suppresses the tag when a visible highlight already explains the match", async () => {
    // Primary source is cwd (a higher tier), but the prompt substring also
    // matched and renders highlighted; the row explains itself without a tag.
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "check the shared-dir now" }),
      highlights: {
        project: null,
        cwd: "/tmp/<b>shared-dir</b>",
        gitBranch: null,
        lastPrompt: "check the <b>shared-dir</b> now",
        prompts: null,
      },
      matchSource: "cwd",
    });
    expect(frame).not.toContain("[cwd]");
    expect(frame).toContain("check the shared-dir now");
  });

  it("prefers a prompt highlight over the transcript snippet when both are present", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt: "the newest message",
        prompts: ["please refactor the parser", "the newest message"],
      }),
      highlights: {
        lastPrompt: null,
        prompts: "please <b>refactor the parser</b>",
      },
      transcriptSnippet: "unrelated transcript snippet",
    });
    // The prompt-match line wins the ladder; the transcript snippet stays hidden.
    expect(frame).toContain("please refactor the parser");
    expect(frame).not.toContain("unrelated transcript snippet");
  });

  it("windows a highlight whose match sits beyond the prompt budget (leading ellipsis)", async () => {
    // The match is deep past any row budget at width 100; the head must clip
    // to a leading "…" so the row stays a single line instead of wrapping.
    const lead = "EARLYMARKER " + "x".repeat(300);
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          lastPrompt: `${lead} NEEDLE tail`,
        }),
        highlights: {
          lastPrompt: `${lead} <b>NEEDLE</b> tail`,
        },
        columns: { row2: { left: ["prompt"] } },
        promptDisplay: "row2",
      },
      100,
    );
    expect(frame).toContain("NEEDLE"); // the bold match is kept and visible
    expect(frame).toContain("…"); // head clipped with a leading ellipsis
    expect(frame).not.toContain("EARLYMARKER"); // far pre-context dropped
  });
});

describe("SessionItem prompt mode (inline)", () => {
  it("renders the prompt inline on row 1 by default and stays one line", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "wire up the inline prompt" }),
    });
    const lines = frame.split("\n");
    expect(lines[0]).toContain("wire up the inline prompt");
    expect(lines[1].trim()).toBe("");
  });

  it("keeps the prompt on its own row in the sidebar (no room to inline)", async () => {
    const frame = await renderItem(
      {
        // 18 characters: fits on row 2 at 30 columns now that `window`
        // is opt-in, not a sidebar default (it took 3 columns plus a gap).
        session: mockEnrichedSession({ lastPrompt: "narrow rail prompt" }),
        sidebar: true,
        promptDisplay: "inline",
      },
      30,
    );
    const lines = frame.split("\n");
    // The 30-col rail can't fit an inline prompt, so inline falls back to row 2.
    expect(lines[0]).not.toContain("narrow rail prompt");
    expect(lines[1]).toContain("narrow rail prompt");
  });

  it("places the pr alongside the inline prompt on row 1", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt: "short one",
        branchPRs: [{ id: "25", href: "https://github.com/x/y/pull/25" }],
      }),
    });
    const lines = frame.split("\n");
    expect(lines[0]).toContain("short one");
    expect(lines[0]).toContain("#25");
    expect(lines[1].trim()).toBe("");
  });
});

describe("SessionItem prompt mode (off + inline truncation)", () => {
  it("hides the prompt and collapses to one line when mode is off", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "fix the daemon race" }),
      promptDisplay: "off",
    });
    const lines = frame.split("\n");
    expect(frame).not.toContain("fix the daemon race");
    expect(lines[1].trim()).toBe("");
  });

  it("hides the whole detail row, pr included, when mode is off", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt: "ship the feature",
        backgroundChildren: [
          { kind: "pr", id: "42", href: "https://github.com/x/y/pull/42" },
        ],
      }),
      promptDisplay: "off",
    });
    const lines = frame.split("\n");
    expect(frame).not.toContain("#42");
    expect(frame).not.toContain("ship the feature");
    expect(lines[1].trim()).toBe("");
  });

  it("renders branch-derived PRs for pane sessions", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        branchPRs: [{ id: "25", href: "https://github.com/x/y/pull/25" }],
      }),
    });
    expect(frame).toContain("#25");
  });

  it("truncates a long inline prompt instead of pushing the pr off", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        lastPrompt:
          "an extremely long prompt that would overflow the entire row width and then some, ".repeat(
            3,
          ),
        branchPRs: [{ id: "25", href: "https://github.com/x/y/pull/25" }],
      }),
    });
    const lines = frame.split("\n");
    // Inline default: the prompt fills the middle and truncates rather than
    // shoving the pr, which heads the right-side columns, off the row.
    expect(lines[0]).toContain("an extremely long");
    expect(lines[0]).toContain("…");
    expect(lines[0]).toContain("#25");
    expect(lines[0].indexOf("#25")).toBeGreaterThan(
      lines[0].indexOf("an extremely long"),
    );
    expect(lines[1].trim()).toBe("");
  });

  it("prefers background children over branch-derived PRs", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({
        backgroundChildren: [
          { kind: "pr", id: "42", href: "https://github.com/x/y/pull/42" },
        ],
        branchPRs: [{ id: "25", href: "https://github.com/x/y/pull/25" }],
      }),
    });
    expect(frame).toContain("#42");
    expect(frame).not.toContain("#25");
  });

  it("hides a prompt placed on row 1 by a user override", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "row one prompt" }),
      columns: { row1: { left: ["index", "status", "project", "prompt"] } },
      promptDisplay: "off",
    });
    expect(frame).not.toContain("row one prompt");
  });
});

describe("SessionItem active indicator", () => {
  it("renders active indicator on row 1 when session is active", async () => {
    const frame = await renderItem({ isActiveSession: true });
    expect(frame).toContain("▎");
  });

  it("does not render active indicator when session is inactive", async () => {
    const frame = await renderItem({ isActiveSession: false });
    expect(frame).not.toContain("▎");
  });

  it("extends active indicator to row 2 when subtitle is present", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: "active prompt" }),
      isActiveSession: true,
      columns: { row2: { left: ["prompt"] } },
      promptDisplay: "row2",
    });
    const lines = frame.split("\n");
    expect(lines[0]).toContain("▎");
    expect(lines[1]).toContain("▎");
  });

  it("does not extend active indicator when row 2 is collapsed", async () => {
    const frame = await renderItem({
      session: mockEnrichedSession({ lastPrompt: null }),
      isActiveSession: true,
    });
    const lines = frame.split("\n");
    expect(lines[0]).toContain("▎");
    expect(lines[1]).not.toContain("▎");
  });
});

describe("abbreviateTarget", () => {
  /** A half of a surrogate pair with no partner: what a code-unit slice
   *  through an astral character leaves behind, rendered as `�`. */
  const hasLoneSurrogate = (s: string) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      s,
    );

  it("leaves the ASCII shapes exactly as they were", () => {
    expect(abbreviateTarget("dev:1.0")).toBe("dev:1.0");
    expect(abbreviateTarget("FlashJump:3.4")).toBe("FlashJu…:3.4");
    expect(abbreviateTarget("some-really-long-session:12.34")).toBe(
      "some-…:12.34",
    );
    expect(abbreviateTarget("nocolon-but-very-long-name")).toBe("nocolon-but…");
  });

  it("never cuts the window and pane, which would name another place", () => {
    expect(abbreviateTarget("ccmux:1.10", 9)).toBe("ccm…:1.10");
    expect(abbreviateTarget("ccmux:1.10", 6)).toBe("…:1.10");
    expect(abbreviateTarget("ccmux:1.10", 5)).toBe(":1.10");
    expect(abbreviateTarget("ccmux:1.10", 4)).toBe("…");
    expect(abbreviateTarget("ccmux:1.10", 0)).toBe("");
    expect(abbreviateTarget("1.10", 4)).toBe("1.10");
    expect(abbreviateTarget("1.10", 3)).toBe("…");
  });

  it("cuts an emoji session name on a cluster, never mid-pair", () => {
    // The code-unit slice landed between the two surrogates of the fourth
    // 📚 and drew a replacement glyph in the pane cell.
    const out = abbreviateTarget("📚📚📚📚📚📚:1.0");
    expect(out).toBe("📚📚📚…:1.0");
    expect(hasLoneSurrogate(out)).toBe(false);
    expect(displayWidth(out)).toBeLessThanOrEqual(12);
  });

  it("shortens a CJK session name to the box it renders in", () => {
    // 6 characters of session name draw 12 columns, so the untouched target
    // drew 16 into a 12-column cell.
    const out = abbreviateTarget("プロジェクト:1.0");
    expect(out).toBe("プロジ…:1.0");
    expect(displayWidth(out)).toBeLessThanOrEqual(12);
  });

  it("keeps a ZWJ sequence whole", () => {
    // Three families draw 6 columns, so the whole target already fits; the
    // code-unit gate called it 37 and sliced through the first family's ZWJ
    // chain, splitting one glyph into several.
    const family = "👨‍👩‍👧‍👦";
    const out = abbreviateTarget(`${family}${family}${family}:10.2`);
    expect(out).toBe(`${family}${family}${family}:10.2`);
    expect(hasLoneSurrogate(out)).toBe(false);
    expect(displayWidth(out)).toBeLessThanOrEqual(12);
  });
});

describe("alignText", () => {
  it("passes through for left side", () => {
    expect(alignText("hi", 10, "left")).toBe("hi");
  });

  it("pads left with spaces for right side", () => {
    expect(alignText("hi", 5, "right")).toBe("   hi");
  });

  it("passes through when text is exactly width", () => {
    expect(alignText("hello", 5, "right")).toBe("hello");
  });

  it("ends a cut with an ellipsis on either side", () => {
    expect(alignText("toolong", 3, "right")).toBe("to…");
    expect(alignText("toolong", 3, "left")).toBe("to…");
  });

  it("handles empty string", () => {
    expect(alignText("", 3, "right")).toBe("   ");
    expect(alignText("", 3, "left")).toBe("");
  });

  it("pads a wide glyph by the columns it draws", () => {
    // `📚:1.0` is 7 code units but 6 columns, so a code-unit padStart would
    // add 5 spaces and leave the cell a column left of its ASCII neighbours.
    expect(alignText("📚:1.0", 12, "right")).toBe("      📚:1.0");
    expect(displayWidth(alignText("📚:1.0", 12, "right"))).toBe(
      displayWidth(alignText("dev:1.0", 12, "right")),
    );
  });
});

describe("SessionItem right-aligned fields", () => {
  it("right-aligns pane and time on row 1 right side at wide width", async () => {
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          tmuxTarget: "dev:1.0",
          lastActivityAt: "2024-01-15T11:59:00Z",
        }),
      },
      160,
    );
    expect(frame).toContain("     dev:1.0");
  });

  // Both dirnames below are 13 characters; the CJK one draws 26 columns and
  // has to give some back at this width, while the ASCII one fits whole.
  // Under the code-unit budget both measured 13 and neither truncated, so the
  // CJK row drew past its cell. One render per test so each gets torn down.
  const dirnameRow = (dirname: string) =>
    renderItem(
      {
        session: mockEnrichedSession({
          cwd: `/Users/e/Code/${dirname}`,
          paneCwd: `/Users/e/Code/${dirname}`,
          gitBranch: "main",
          tmuxTarget: "dev:1.0",
          lastActivityAt: "2024-01-15T11:59:00Z",
        }),
      },
      56,
    );

  it("leaves a 13-character ASCII dirname whole at 56 columns", async () => {
    expect(await dirnameRow("abcdefghijklm")).toContain("abcdefghijklm:main");
  });

  it("truncates a 13-character CJK dirname at the same width", async () => {
    expect(await dirnameRow("プロジェクトディレクトリ名前")).toContain(
      "プロジェクトディレクトリ…:main",
    );
  });

  it("right-aligns a wide-glyph pane cell to the same column as an ASCII one", async () => {
    // Six columns of target in a 12-column cell: six spaces of pad. A
    // code-unit pad counts the emoji's surrogate pair twice and stops at
    // five, drawing the cell one column left of every ASCII row.
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          tmuxTarget: "📚:1.0",
          lastActivityAt: "2024-01-15T11:59:00Z",
        }),
      },
      160,
    );
    expect(frame).toContain("      📚:1.0");
  });

  it("budgets an inline prompt against the columns the project cell draws", async () => {
    // `projectCellWidth` feeds the prompt's budget. Measured in code units it
    // reports 13 for a cell drawing 26 columns, so the prompt is handed a
    // budget it cannot have, skips its own `…`, and gets flex-clipped
    // mid-word instead ("please refactor the entire" with nothing to say it
    // was cut).
    const cwd = "/Users/e/Code/プロジェクトディレクトリ名前";
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          cwd,
          paneCwd: cwd,
          gitBranch: "main",
          tmuxTarget: "dev:1.0",
          lastPrompt:
            "please refactor the entire authentication module and add tests",
          lastActivityAt: "2024-01-15T11:59:00Z",
        }),
      },
      120,
    );
    expect(frame).toContain("please refactor the entire…");
  });

  it("reserves the columns a short wide-glyph prompt needs on row 1", async () => {
    // The prompt floor reserves min(prompt width, 16) before the project cell
    // spends the rest. Counting this 8-character prompt as 8 instead of the
    // 16 columns it draws hands the path 8 columns that were the prompt's,
    // and the prompt comes back clipped to `予算パイプ`.
    const cwd = "/Users/e/Code/some-long-project-directory-name";
    const frame = await renderItem(
      {
        session: mockEnrichedSession({
          cwd,
          paneCwd: cwd,
          gitBranch: "feature/long-branch-name",
          tmuxTarget: "dev:1.0",
          lastPrompt: "予算パイプライン",
          lastActivityAt: "2024-01-15T11:59:00Z",
        }),
      },
      100,
    );
    expect(frame).toContain("予算パイプライン");
  });
});

// Regression test for issue #142: the project-name span passed `undefined`
// as its fg fallback (`dimColor(ctx, undefined)`), and OpenTUI's <text>
// defaults an undefined fg to opaque white, so the project name rendered
// white on every theme instead of following theme.text. captureCharFrame()
// is text-only (see SessionItem.pr-color.test.tsx), so color must be
// asserted via captureSpans() instead. Width is narrowed to keep the project
// cell in "dirname" mode (bare "myapp"), below the "full" mode breakpoint
// that would also draw a separate prefix span.
describe("SessionItem project name color", () => {
  function projectSpanFg(
    frame: CapturedFrame,
  ): [number, number, number, number] {
    for (const line of frame.lines) {
      for (const span of line.spans) {
        if (span.text.includes("myapp")) return span.fg.toInts();
      }
    }
    throw new Error('project span ("myapp") not found in frame');
  }

  const hex = (h: string) => RGBA.fromHex(h).toInts();

  it("renders theme.text, not opaque white, for a plain row", async () => {
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionItem
            session={mockEnrichedSession()}
            selected={false}
            index={0}
            previewWidth={30}
          />
        </TickContext.Provider>
      ),
      { width: 70, height: 3 },
    );
    await setup.renderOnce();
    expect(projectSpanFg(setup.captureSpans())).toEqual(hex(theme.text));
  });

  it("keeps a dimmed row muted (theme.border)", async () => {
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <SessionItem
            session={mockEnrichedSession()}
            selected={false}
            index={0}
            previewWidth={30}
            dimmed
          />
        </TickContext.Provider>
      ),
      { width: 70, height: 3 },
    );
    await setup.renderOnce();
    expect(projectSpanFg(setup.captureSpans())).toEqual(hex(theme.border));
  });
});
