import { describe, it, expect, afterEach, mock } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createSignal, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import { testRender } from "@opentui/solid";
import {
  RGBA,
  type CapturedFrame,
  type ScrollBoxRenderable,
} from "@opentui/core";
import { theme } from "../theme";
import {
  expectContentSizedThumb,
  findScrollBoxes,
  mockEnrichedSession,
  scrollbarThumb,
} from "./test-helpers";
import type { EnrichedSession } from "../../types";

// Mock capturePane before importing Preview. Spread the real module so
// other test files reading unmocked exports still see real impls. mock.module
// is process-wide and persistent across files in Bun.
const realTmux = await import("../utils/tmux");

const DEFAULT_PANE_CONTENT =
  "mocked pane content line 1\nmocked pane content line 2";
// Mutable so individual tests can drive the late-capture race and the
// capture-failure path; afterEach restores the default the other tests rely on.
let captureImpl: (pane: string, lines: number) => Promise<string> = async () =>
  DEFAULT_PANE_CONTENT;

mock.module("../utils/tmux", () => ({
  ...realTmux,
  capturePane: (pane: string, lines: number) => captureImpl(pane, lines),
  getActivePaneId: async () => null,
  switchToPane: async () => {},
  sendKeys: async () => {},
  notifyActivePane: () => {},
}));

const { Preview, metadataSegments, trimTrailingBlankLines } =
  await import("./Preview");
const { LostPreview } = await import("./PreviewFrame");
const { setDaemonSocketPath } = await import("../utils/server-guard");
// After the mock too: store imports utils/tmux, and since Bun 1.5 mocking it
// re-evaluates a store an earlier test file loaded, so a static import would
// provide a different TickContext than the one Preview's useTick reads.
const { TickContext } = await import("../store");

type Setup = Awaited<ReturnType<typeof testRender>>;
let setup: Setup;

afterEach(() => {
  setup?.renderer.destroy();
  captureImpl = async () => DEFAULT_PANE_CONTENT;
  // Module-global cache: restore the fail-open verdict for other tests.
  setDaemonSocketPath(null);
});

async function renderPreview(session: EnrichedSession | null, width = 40) {
  const [tick] = createSignal(0);
  setup = await testRender(
    () => (
      <TickContext.Provider value={{ tick }}>
        <Preview session={session} width={width} />
      </TickContext.Provider>
    ),
    { width: 100, height: 15 },
  );
  await setup.renderOnce();
  return setup.captureCharFrame();
}

describe("Preview", () => {
  it("shows fallback when no session", async () => {
    const frame = await renderPreview(null);
    expect(frame).toContain("Select a session to preview");
  });

  it("shows session project name", async () => {
    const frame = await renderPreview(
      mockEnrichedSession({ project: "myapp", tmuxPane: "%1" }),
    );
    expect(frame).toContain("myapp");
  });

  it("shows shortened cwd", async () => {
    const home = process.env.HOME || "";
    const frame = await renderPreview(
      mockEnrichedSession({ cwd: `${home}/Code/myapp`, tmuxPane: "%1" }),
    );
    expect(frame).toContain("~/Code/myapp");
  });

  it("shows the session summary on its own header line", async () => {
    const home = process.env.HOME || "";
    const frame = await renderPreview(
      mockEnrichedSession({
        project: "myapp",
        cwd: `${home}/Code/myapp`,
        summary: "Detect themes across projects",
        tmuxTarget: "dev:1",
        tmuxPane: "%1",
      }),
    );
    const lines = frame.split("\n");
    const summaryLine = lines.findIndex((l) =>
      l.includes("Detect themes across projects"),
    );
    expect(summaryLine).toBeGreaterThan(-1);
    const projectLine = lines.findIndex((l) => l.includes("myapp"));
    expect(projectLine).toBeGreaterThan(-1);
    expect(projectLine).toBeLessThan(summaryLine);
    expect(lines[summaryLine + 1]).toContain("~/Code/myapp");
    const metadataLine = lines.findIndex((l) => l.includes("dev:1"));
    expect(metadataLine).toBe(summaryLine + 2);
    expect(lines[metadataLine + 1]).toContain("───");
  });

  it("keeps the four-row header when the agent publishes no summary", async () => {
    const home = process.env.HOME || "";
    const frame = await renderPreview(
      mockEnrichedSession({
        project: "myapp",
        cwd: `${home}/Code/myapp`,
        tmuxTarget: "dev:1",
        tmuxPane: "%1",
      }),
    );
    const lines = frame.split("\n");
    const projectLine = lines.findIndex((l) => l.includes("myapp"));
    expect(projectLine).toBeGreaterThan(-1);
    expect(lines[projectLine + 1]).toContain("~/Code/myapp");
    const metadataLine = lines.findIndex((l) => l.includes("dev:1"));
    expect(metadataLine).toBe(projectLine + 2);
    expect(lines[metadataLine + 1]).toContain("───");
  });

  it("renders a late-arriving summary in the header", async () => {
    const home = process.env.HOME || "";
    const [tick] = createSignal(0);
    const [session, setSession] = createSignal<EnrichedSession>(
      mockEnrichedSession({
        project: "myapp",
        cwd: `${home}/Code/myapp`,
        tmuxTarget: "dev:1",
        tmuxPane: "%1",
      }),
    );
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <Preview session={session()} width={40} />
        </TickContext.Provider>
      ),
      { width: 100, height: 15 },
    );
    await setup.renderOnce();
    setSession(
      mockEnrichedSession({
        project: "myapp",
        cwd: `${home}/Code/myapp`,
        summary: "Arrived-after-mount summary",
        tmuxTarget: "dev:1",
        tmuxPane: "%1",
      }),
    );
    await setup.renderOnce();
    const lines = setup.captureCharFrame().split("\n");
    const summaryLine = lines.findIndex((l) =>
      l.includes("Arrived-after-mount summary"),
    );
    expect(summaryLine).toBeGreaterThan(-1);
    expect(lines[summaryLine + 1]).toContain("~/Code/myapp");
    const metadataLine = lines.findIndex((l) => l.includes("dev:1"));
    expect(metadataLine).toBe(summaryLine + 2);
    expect(lines[metadataLine + 1]).toContain("───");
  });

  it("truncates a summary wider than the header instead of wrapping", async () => {
    const home = process.env.HOME || "";
    const long =
      "Investigate why the flaky auth integration tests fail on windows runners";
    const frame = await renderPreview(
      mockEnrichedSession({
        project: "myapp",
        cwd: `${home}/Code/myapp`,
        summary: long,
        tmuxTarget: "dev:1",
        tmuxPane: "%1",
      }),
      30,
    );
    const lines = frame.split("\n");
    const summaryLine = lines.findIndex((l) =>
      l.includes("Investigate why the flaky"),
    );
    expect(summaryLine).toBeGreaterThan(-1);
    // Clipped, not wrapped: the tail renders nowhere, and the rows below
    // the summary keep their slots.
    expect(lines.some((l) => l.includes("windows runners"))).toBe(false);
    expect(lines[summaryLine]).toContain("…");
    expect(lines[summaryLine + 1]).toContain("~/Code/myapp");
    const metadataLine = lines.findIndex((l) => l.includes("dev:1"));
    expect(lines[metadataLine + 1]).toContain("───");
  });

  it("shows metadata with branch and version", async () => {
    const frame = await renderPreview(
      mockEnrichedSession({
        project: "myapp",
        gitBranch: "main",
        version: "1.2.3",
        tmuxTarget: "dev:1",
        tmuxPane: "%1",
      }),
    );
    expect(frame).toContain("myapp:main");
    expect(frame).toContain("1.2.3");
    expect(frame).toContain("dev:1");
  });

  it("shows no tmux pane message", async () => {
    const frame = await renderPreview(mockEnrichedSession({ tmuxPane: null }));
    expect(frame).toContain("No tmux pane associated");
  });

  it("shows status text", async () => {
    const frame = await renderPreview(
      mockEnrichedSession({ status: "idle", tmuxPane: "%1" }),
    );
    expect(frame).toContain("idle");
  });

  it("shows worktree indicator in metadata", async () => {
    const frame = await renderPreview(
      mockEnrichedSession({
        project: "myapp",
        gitBranch: "feat",
        isWorktree: true,
        tmuxPane: "%1",
      }),
    );
    expect(frame).toContain("(worktree)");
  });

  it("lists live subagents with parsed names and shows agents status", async () => {
    const frame = await renderPreview(
      mockEnrichedSession({
        status: "idle",
        tmuxPane: "%1",
        subagents: [
          {
            agentId: "areviewer-quality-4e04b65eee350afe",
            status: "working",
            attentionType: null,
            pendingTool: null,
            lastActivityAt: "2024-01-15T12:00:00Z",
            startedAt: null,
          },
          {
            agentId: "a3a022751130cff19",
            status: "waiting",
            attentionType: "permission",
            pendingTool: "Bash",
            lastActivityAt: null,
            startedAt: null,
          },
        ],
      }),
    );
    expect(frame).toContain("Agents (2)");
    expect(frame).toContain("reviewer-quality");
    expect(frame).toContain("3a0227");
    // Lifted status label in the header, not raw idle/working
    expect(frame).toContain("agents");
  });

  it("shows runtime since spawn, anchored to startedAt (not last activity)", async () => {
    // The agent wrote to its transcript 2s ago but spawned 2m14s ago; the
    // divergent timestamps prove the row anchors to the spawn.
    const now = Date.now();
    const frame = await renderPreview(
      mockEnrichedSession({
        status: "idle",
        tmuxPane: "%1",
        subagents: [
          {
            agentId: "areviewer-quality-4e04b65eee350afe",
            status: "working",
            attentionType: null,
            pendingTool: null,
            lastActivityAt: new Date(now - 2_000).toISOString(),
            startedAt: new Date(now - 134_000).toISOString(),
          },
        ],
      }),
    );
    expect(frame).toMatch(/2m1[45]s/);
  });

  it("renders no duration when startedAt is unknown", async () => {
    // Without a spawn time we render nothing rather than silently swapping
    // in the last-activity metric.
    const now = Date.now();
    const frame = await renderPreview(
      mockEnrichedSession({
        status: "idle",
        tmuxPane: "%1",
        subagents: [
          {
            agentId: "areviewer-quality-4e04b65eee350afe",
            status: "working",
            attentionType: null,
            pendingTool: null,
            lastActivityAt: new Date(now - 2_000).toISOString(),
            startedAt: null,
          },
        ],
      }),
    );
    const row = frame
      .split("\n")
      .find((line) => line.includes("reviewer-quality"));
    expect(row).toBeDefined();
    expect(row!).not.toMatch(/\d+[smh]\s*$/);
  });

  it("caps the agents list and shows an overflow line", async () => {
    const subagents = Array.from({ length: 6 }, (_, i) => ({
      agentId: `aworker-${i}-4e04b65eee350afe`,
      status: "working" as const,
      attentionType: null,
      pendingTool: null,
      lastActivityAt: null,
      startedAt: null,
    }));
    const frame = await renderPreview(
      mockEnrichedSession({ status: "idle", tmuxPane: "%1", subagents }),
    );
    expect(frame).toContain("Agents (6)");
    expect(frame).toContain("worker-3");
    expect(frame).not.toContain("worker-4");
    expect(frame).toContain("+2 more");
  });

  it("shows no agents section without subagents", async () => {
    const frame = await renderPreview(
      mockEnrichedSession({ tmuxPane: "%1", subagents: [] }),
    );
    expect(frame).not.toContain("Agents (");
  });
});

describe("Preview header rows (issue #200)", () => {
  const AUDIT = {
    project: "api",
    summary: "Improve narrow terminal layout",
    cwd: "/tmp/ccmux-tui-audit/api",
    gitBranch: "feature/worktree-cleanup-5",
    version: "2.1.263",
    tmuxTarget: "audit:0.0",
    tmuxPane: "%1",
    status: "waiting" as const,
  };

  async function renderAudit(termWidth: number, previewPct = 40) {
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <Preview session={mockEnrichedSession(AUDIT)} width={previewPct} />
        </TickContext.Provider>
      ),
      { width: termWidth, height: 30 },
    );
    await setup.renderOnce();
    return setup.captureCharFrame();
  }

  function expectDistinctHeaderRows(frame: string): void {
    const lines = frame.split("\n");
    const projectLine = lines.findIndex(
      (l) => /api\b/.test(l) && l.includes("waiting"),
    );
    const summaryLine = lines.findIndex((l) => l.includes("Improve narrow"));
    const dirLine = lines.findIndex((l) => l.includes("/tmp/ccmux-tui-audit"));
    // At 80×40% the header is ~29 columns, so the "-5" suffix is the
    // first thing truncateText clips. The branch name still identifies
    // the row.
    const metaLine = lines.findIndex((l) =>
      l.includes("feature/worktree-cleanup"),
    );
    const sepLine = lines.findIndex((l) => l.includes("───"));
    expect(projectLine).toBeGreaterThan(-1);
    expect(summaryLine).toBeGreaterThan(-1);
    expect(dirLine).toBeGreaterThan(-1);
    expect(metaLine).toBeGreaterThan(-1);
    expect(sepLine).toBeGreaterThan(-1);
    expect(projectLine).toBeLessThan(summaryLine);
    expect(summaryLine).toBeLessThan(dirLine);
    expect(dirLine).toBeLessThan(metaLine);
    expect(metaLine).toBeLessThan(sepLine);
    // Adjacent, not overlapping: each field owns the next row.
    expect(summaryLine).toBe(projectLine + 1);
    expect(dirLine).toBe(summaryLine + 1);
    expect(metaLine).toBe(dirLine + 1);
    expect(sepLine).toBe(metaLine + 1);
    // The reported mashup: directory painted over the title suffix.
    expect(lines[dirLine]!).not.toContain("layout");
    expect(lines[dirLine]!).not.toContain("apilayout");
    expect(lines[summaryLine]!).not.toContain("/tmp/");
    expect(lines[metaLine]!).not.toContain("───");
    expect(lines[sepLine]!).not.toContain("feature/worktree");
  }

  it("keeps title, directory, and metadata on distinct rows at 80/100/120 with 40% preview", async () => {
    for (const width of [80, 100, 120]) {
      const frame = await renderAudit(width);
      expectDistinctHeaderRows(frame);
      setup.renderer.destroy();
    }
  });

  it("does not wrap metadata over the title at the 100x30 40% reproduction", async () => {
    const frame = await renderAudit(100);
    expect(frame).not.toContain("apilayout");
    expectDistinctHeaderRows(frame);
    const lines = frame.split("\n");
    const dirLine = lines.find((l) => l.includes("/tmp/ccmux-tui-audit"));
    expect(dirLine).toContain("/tmp/ccmux-tui-audit/api");
    // Long metadata is clipped to the header width, not wrapped onto
    // the separator (the wrap that used to steal the title's row).
    const metaLine = lines.find((l) => l.includes("feature/worktree-cleanup"));
    expect(metaLine).toBeDefined();
    expect(metaLine!).toContain("…");
    expect(metaLine!).not.toContain("1.263");
  });

  it("truncates a long project name instead of shrinking the status badge", async () => {
    // Both cells of the first header row were unbounded, so a 40-column
    // project name shrank the badge and clipped "waiting" off the end.
    const longProject = "ccmux-worktree-with-a-really-long-name-x";
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>
          <Preview
            session={mockEnrichedSession({
              ...AUDIT,
              project: longProject,
            })}
            width={40}
          />
        </TickContext.Provider>
      ),
      { width: 80, height: 30 },
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    const headerRow = frame
      .split("\n")
      .find((l) => l.includes("…") && l.includes("name-x"));
    expect(headerRow).toBeDefined();
    // Icon and word both intact at the end of the row.
    expect(headerRow!).toMatch(/\S waiting\s*$/);
    // The name is what gives instead.
    expect(headerRow!).toContain("…");
    expect(headerRow!).not.toContain(longProject);
  });
});

describe("session naming in the preview", () => {
  const tree = (project: string) =>
    mockEnrichedSession({
      project,
      cwd: `/code/${project}/.worktrees/fix-auth`,
      gitBranch: "fix-auth",
      isWorktree: true,
      mainRepoRoot: `/code/${project}`,
      worktreeRoot: `/code/${project}/.worktrees/fix-auth`,
      status: "working",
      tmuxPane: "%1",
    });
  const lines = async (node: () => JSX.Element, width: number) => {
    const [tick] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick }}>{node()}</TickContext.Provider>
      ),
      { width, height: 12 },
    );
    await setup.renderOnce();
    return setup
      .captureCharFrame()
      .split("\n")
      .map((line) => line.replace(/^│/, "").trim());
  };

  // 30 is the sidebar's width; a 40% preview has 45, 29, 13 and 9 columns.
  it.each([
    [120, 40, "orbit-web/fix-auth", "lunar-api/fix-auth"],
    [80, 40, "orbit-web/fix-auth", "lunar-api/fix-auth"],
    [40, 70, "orbit-w…ix-auth", "lunar-a…ix-auth"],
    [40, 40, "o…h", "l…h"],
    [30, 70, "orbi…uth", "luna…uth"],
  ])(
    "tells two repos' fix-auth apart in the header at %i columns, %i%%",
    async (width, percent, orbit, lunar) => {
      for (const [repo, name] of [
        ["orbit-web", orbit],
        ["lunar-api", lunar],
      ] as const) {
        const frame = await lines(
          () => <Preview session={tree(repo)} width={percent} />,
          width,
        );
        expect(frame[0]).toStartWith(`${name} `);
        expect(frame[0]).toEndWith(" working");
        // The next rows keep their places: nothing wrapped.
        expect(frame[1]).toContain("/cod");
        expect(frame[2]).toStartWith(`${repo}:`.slice(0, 8));
        expect(frame[3]).toMatch(/^─+$/);
        setup.renderer.destroy();
      }
    },
  );

  it.each([
    [120, 40, ["orbit-web/fix-auth is gone", "keys are held, nothing is sent"]],
    [80, 40, ["orbit-web/fix-auth is gone", "keys are held, nothing is se…"]],
    [40, 40, ["orbit-…x-auth", "is gone", "keys are hel…"]],
    [30, 40, ["orbi…auth", "is gone", "keys are…"]],
  ])(
    "names a Lost pin and says it is gone at %i columns, %i%%",
    async (width, percent, expected) => {
      const frame = await lines(
        () => <LostPreview label="orbit-web/fix-auth" width={percent} />,
        width,
      );
      expect(frame.slice(0, expected.length)).toEqual(expected);
      expect(frame[expected.length]).toStartWith("^n/^p");
      expect(frame[expected.length + 1]).toBe("");
    },
  );
});

describe("trimTrailingBlankLines", () => {
  it("drops the blank rows below short pane output", () => {
    expect(trimTrailingBlankLines("one\ntwo\n\n\n\n")).toBe("one\ntwo");
  });

  it("drops blank rows that only carry styling", () => {
    expect(trimTrailingBlankLines("one\n\x1b[0m\n  \n\x1b[39;49m\n")).toBe(
      "one",
    );
  });

  it("drops blank rows styled with colon-form SGR parameters", () => {
    // tmux -e writes subparameters with colons: curly underline, and an
    // underline color whose empty color-space id leaves `::` behind.
    const capture =
      "one\n" + "\x1b[4:3m\n".repeat(25) + "\x1b[58:2::255:0:0m  \n";
    expect(trimTrailingBlankLines(capture)).toBe("one");
  });

  it("keeps colon-styled text at the end", () => {
    expect(trimTrailingBlankLines("one\n\x1b[4:3mtwo\x1b[0m\n\n")).toBe(
      "one\n\x1b[4:3mtwo\x1b[0m",
    );
  });

  it("keeps blank rows between lines and styled text at the end", () => {
    expect(trimTrailingBlankLines("one\n\n\x1b[31mtwo\x1b[0m\n")).toBe(
      "one\n\n\x1b[31mtwo\x1b[0m",
    );
  });
});

describe("Preview pane capture", () => {
  async function renderReactive(initial: EnrichedSession) {
    const [session, setSession] = createSignal<EnrichedSession>(initial);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <Preview session={session()} width={40} />
        </TickContext.Provider>
      ),
      { width: 100, height: 15 },
    );
    await setup.renderOnce();
    return setSession;
  }

  async function pollFrame(steps = 30): Promise<string> {
    let frame = "";
    for (let i = 0; i < steps; i++) {
      await new Promise((r) => setTimeout(r, 10));
      await setup.renderOnce();
      frame = setup.captureCharFrame();
    }
    return frame;
  }

  it("drops a stale capture when the selection moves to another pane", async () => {
    // Pane A's capture is slow; B's is fast. A's late resolve must NOT paint
    // its content under row B (the identity guard) nor corrupt the backoff.
    captureImpl = async (pane) => {
      if (pane === "%A") {
        await new Promise((r) => setTimeout(r, 80));
        return "AAA_STALE_CONTENT";
      }
      return "BBB_FRESH_CONTENT";
    };
    const setSession = await renderReactive(
      mockEnrichedSession({ tmuxPane: "%A", project: "aaa" }),
    );
    // Switch to B while A's capture is still in flight (before its 80ms delay).
    setSession(mockEnrichedSession({ tmuxPane: "%B", project: "bbb" }));
    // Poll well past A's delay so its late resolve has fired and been dropped.
    const frame = await pollFrame();
    expect(frame).toContain("BBB_FRESH_CONTENT");
    expect(frame).not.toContain("AAA_STALE_CONTENT");
  });

  it("re-captures on a refreshKey bump even when unfocused", async () => {
    // A refreshKey bump (e.g. after review notes are delivered to the agent's
    // composer) must not wait for the next poll, a second away here.
    let content = "BEFORE_FILL";
    captureImpl = async () => content;
    const [refreshKey, setRefreshKey] = createSignal(0);
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <Preview
            session={mockEnrichedSession({ tmuxPane: "%1" })}
            width={40}
            focused={false}
            refreshKey={refreshKey()}
          />
        </TickContext.Provider>
      ),
      { width: 100, height: 15 },
    );
    await setup.renderOnce();
    // 15 steps (150ms) clears the ~80ms selection-capture debounce added for
    // issue #55 before the initial mount capture lands.
    expect(await pollFrame(15)).toContain("BEFORE_FILL");

    content = "AFTER_FILL";
    // Un-bumped, the next poll is not due yet.
    expect(await pollFrame(5)).toContain("BEFORE_FILL");

    setRefreshKey(1);
    const frame = await pollFrame(5);
    expect(frame).toContain("AFTER_FILL");
    expect(frame).not.toContain("BEFORE_FILL");
  });

  it("renders the failure state when a capture throws (dead pane)", async () => {
    captureImpl = async () => {
      throw new Error("pane gone");
    };
    await renderReactive(mockEnrichedSession({ tmuxPane: "%1" }));
    const frame = await pollFrame();
    expect(frame).toContain("Failed to capture pane");
  });

  it("dedupes repeated failed captures so the focused poll backs off", async () => {
    // Issue #114: every consecutive failure used to report "changed", pinning
    // the poll loop at MIN_DELAY (a dead pane re-captured every 500ms). With
    // the failure state deduped, only the TRANSITION into failure counts as a
    // change, so the delay doubles up to MAX_DELAY like a silent live pane.
    // Tiny injected delays make the backoff observable in a fast test: at a
    // constant 20ms cadence ~25 polls fit in 500ms, while the backed-off
    // schedule (20, 40, 80, 100, 100, ...) fits ~7.
    let calls = 0;
    captureImpl = async () => {
      calls++;
      throw new Error("pane gone");
    };
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <Preview
            session={mockEnrichedSession({ tmuxPane: "%1" })}
            width={40}
            focused={true}
            pollDelays={{ min: 20, max: 100 }}
          />
        </TickContext.Provider>
      ),
      { width: 100, height: 15 },
    );
    await setup.renderOnce();
    const frame = await pollFrame(50); // ~500ms of focused polling
    expect(frame).toContain("Failed to capture pane");
    // Backed-off schedule stays in single digits; the broken constant-cadence
    // loop lands near 25. The bound leaves slack for timer jitter.
    expect(calls).toBeLessThanOrEqual(12);

    // Recovery must still repaint: the failed state may not dedupe against a
    // later successful capture, even after the loop has backed off.
    captureImpl = async () => "RECOVERED_CONTENT";
    const recovered = await pollFrame(30);
    expect(recovered).toContain("RECOVERED_CONTENT");
    expect(recovered).not.toContain("Failed to capture pane");
  });

  it("refuses to capture a cross-server pane and says so", async () => {
    // Issue #113: a daemon-supplied %N is unique only within the daemon's tmux
    // server. On a genuine second-server collision, capturing here would
    // silently render some OTHER pane's content; the guard must refuse before
    // spawning tmux at all.
    const originalTmux = process.env.TMUX;
    process.env.TMUX = "/tmp/tmux-test/mine,1,0";
    setDaemonSocketPath("/tmp/tmux-test/other");
    let calls = 0;
    captureImpl = async () => {
      calls++;
      return "WRONG_PANE_CONTENT";
    };
    try {
      await renderReactive(mockEnrichedSession({ tmuxPane: "%1" }));
      const frame = await pollFrame(10);
      expect(frame).toContain("Pane is on a different tmux server");
      expect(frame).not.toContain("WRONG_PANE_CONTENT");
      expect(calls).toBe(0);
    } finally {
      if (originalTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = originalTmux;
    }
  });

  it("debounces rapid selection changes (holding j/k) to one capture instead of one per row (issue #55)", async () => {
    // Preview itself owns no keyboard handling (j/k lives in the parent list
    // component), so "holding j/k through N rows" is reproduced here at
    // Preview's actual input boundary: the `session` prop landing on a new
    // pane once per row, faster than the row-dwell time a real key-repeat
    // produces. Without the debounce this fires one `tmux capture-pane` per
    // row; with it, only the row the selection settles on should capture.
    let calls = 0;
    captureImpl = async (pane) => {
      calls++;
      return `CONTENT_FOR_${pane}`;
    };
    const setSession = await renderReactive(
      mockEnrichedSession({ tmuxPane: "%1", project: "row1" }),
    );
    // Simulate rapid j/k: land on 5 different panes a few ms apart, well
    // under the ~80ms debounce window, before ever polling a render.
    for (const paneId of ["%2", "%3", "%4", "%5", "%6"]) {
      await new Promise((r) => setTimeout(r, 10));
      setSession(mockEnrichedSession({ tmuxPane: paneId, project: paneId }));
    }

    const frame = await pollFrame(15);
    expect(frame).toContain("CONTENT_FOR_%6");
    // Every selection change (mount included) reschedules the same debounce
    // timer via `onCleanup`, so only the row the selection settles on ever
    // fires a capture: exactly 1, not the 6 a genuine capture storm (mount +
    // 5 rapid moves) would produce.
    expect(calls).toBe(1);
  });
});

function mockBackgroundSession(
  overrides: Partial<EnrichedSession> = {},
): EnrichedSession {
  return mockEnrichedSession({
    trackingMode: "background",
    tmuxPane: null,
    logPath: null,
    ...overrides,
  });
}

// Regression test for the pane-content <text> in the preview. Captured pane
// output that carries no explicit colour (SGR 39, "default foreground") maps
// to an undefined chunk fg, and OpenTUI's <text> defaults an undefined fg to
// opaque white. Without fg={theme.text} on that element the whole body of a
// captured Claude/Codex pane renders white, which is invisible on a light
// theme. Same bug class as #141/#142. captureCharFrame() is text-only, so
// the colour is asserted via captureSpans().
describe("Preview unfocused poll", () => {
  const SLOW = { min: 5_000, max: 5_000 };

  // A store edited in place, as the app does it. A new session object per
  // update would re-run the selection capture and hide what is under test.
  async function mountStore(unfocusedPollDelays: { min: number; max: number }) {
    const [state, setState] = createStore({
      session: mockEnrichedSession({ tmuxPane: "%1", status: "working" }),
      visible: true,
    });
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <Preview
            session={state.session}
            width={40}
            visible={state.visible}
            unfocusedPollDelays={unfocusedPollDelays}
          />
        </TickContext.Provider>
      ),
      { width: 100, height: 15 },
    );
    await wait(150); // past the selection debounce
    return {
      update: (next: Partial<EnrichedSession>) => setState("session", next),
      setVisible: (visible: boolean) => setState("visible", visible),
    };
  }

  async function wait(ms: number): Promise<string> {
    await new Promise((r) => setTimeout(r, ms));
    await setup.renderOnce();
    return setup.captureCharFrame();
  }

  /** Counts captures; `screen` is what the next one returns. */
  function fakePane(screen: string) {
    const pane = { screen, calls: 0 };
    captureImpl = async () => {
      pane.calls++;
      return pane.screen;
    };
    return pane;
  }

  it("follows a pane that changes with no status change or keypress", async () => {
    const pane = fakePane("FIRST_SCREEN");
    await mountStore({ min: 20, max: 40 });
    expect(await wait(0)).toContain("FIRST_SCREEN");
    // A second question while the row still says waiting looks like this.
    pane.screen = "SECOND_SCREEN";
    expect(await wait(150)).toContain("SECOND_SCREEN");
    pane.screen = "THIRD_SCREEN";
    expect(await wait(150)).toContain("THIRD_SCREEN");
  });

  it("backs off while the pane is quiet and speeds up when it changes", async () => {
    const pane = fakePane("QUIET");
    await mountStore({ min: 20, max: 200 });
    await wait(400); // 20, 40, 80, 160, 200: at the slow bound by now
    pane.calls = 0;
    await wait(500);
    expect(pane.calls).toBeGreaterThanOrEqual(1);
    expect(pane.calls).toBeLessThanOrEqual(4); // ~25 at the fast bound

    let n = 0;
    captureImpl = async () => `BUSY_${n++}`;
    await wait(500);
    expect(n).toBeGreaterThan(8); // ~2 at the slow bound
  });

  it("captures at once when the status changes", async () => {
    const pane = fakePane("WORKING_SCREEN");
    const { update } = await mountStore(SLOW);
    pane.screen = "QUESTION_SCREEN";
    update({ status: "waiting" });
    expect(await wait(20)).toContain("QUESTION_SCREEN");
  });

  it("polls fast again after a status change, for a question drawn late", async () => {
    const pane = fakePane("WORKING_SCREEN");
    const { update } = await mountStore({ min: 100, max: 5_000 });
    await wait(900); // 100, 200, 400, then a poll 800ms out and one at 1.6s
    pane.calls = 0;
    update({ status: "waiting" });
    expect(await wait(20)).toContain("WORKING_SCREEN");
    pane.screen = "QUESTION_SCREEN";
    expect(await wait(150)).toContain("QUESTION_SCREEN");
    expect(pane.calls).toBe(2);
  });

  it("keeps one chain of polls when a status change overtakes a capture", async () => {
    let calls = 0;
    captureImpl = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return "SCREEN";
    };
    const { update } = await mountStore({ min: 50, max: 50 });
    // Each lands with a capture still in flight.
    for (const status of ["waiting", "working", "waiting", "working"] as const) {
      update({ status });
      await wait(5);
    }
    await wait(100);
    calls = 0;
    await wait(400);
    expect(calls).toBeLessThanOrEqual(6); // one chain is ~5, a second doubles it
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("drops an older capture that finishes after a newer one", async () => {
    const pending: ((text: string) => void)[] = [];
    captureImpl = () => new Promise((resolve) => pending.push(resolve));
    const { update } = await mountStore(SLOW);
    update({ status: "waiting" });
    expect(pending).toHaveLength(2);

    pending[1]!("QUESTION_SCREEN");
    expect(await wait(5)).toContain("QUESTION_SCREEN");
    pending[0]!("WORKING_SCREEN");
    const frame = await wait(5);
    expect(frame).toContain("QUESTION_SCREEN");
    expect(frame).not.toContain("WORKING_SCREEN");
  });

  it("neither captures nor restarts the poll on other session updates", async () => {
    const pane = fakePane("SCREEN");
    const { update } = await mountStore({ min: 300, max: 300 });
    expect(pane.calls).toBe(1);
    // Closer together than the poll, so a restart per update would starve it.
    for (let i = 0; i < 5; i++) {
      update({ summary: `Summary ${i}`, status: "working" });
      await wait(50);
    }
    expect(pane.calls).toBe(2);
  });

  it("leaves a move to a row with another status to the selection capture", async () => {
    const panes: string[] = [];
    captureImpl = async (pane) => {
      panes.push(pane);
      return "SCREEN";
    };
    const { update } = await mountStore(SLOW);
    update({ status: "waiting" });
    update({ tmuxPane: "%2", status: "idle" });
    await wait(150);
    expect(panes).toEqual(["%1", "%1", "%2"]);
  });

  it("stops while hidden and captures at once when back on screen", async () => {
    const pane = fakePane("BEFORE");
    const { update, setVisible } = await mountStore({ min: 20, max: 20 });
    setVisible(false);
    await wait(30);
    pane.calls = 0;
    pane.screen = "AFTER";
    update({ status: "waiting" });
    await wait(150);
    expect(pane.calls).toBe(0);

    setVisible(true);
    expect(await wait(20)).toContain("AFTER");
  });

  it("stops when the preview is closed", async () => {
    const pane = fakePane("SCREEN");
    await mountStore({ min: 20, max: 20 });
    setup.renderer.destroy();
    await new Promise((r) => setTimeout(r, 30));
    pane.calls = 0;
    await new Promise((r) => setTimeout(r, 100));
    expect(pane.calls).toBe(0);
  });
});

describe("Preview pane content color", () => {
  function paneSpanFg(
    frame: CapturedFrame,
    needle: string,
  ): [number, number, number, number] {
    for (const line of frame.lines) {
      for (const span of line.spans) {
        if (span.text.includes(needle)) return span.fg.toInts();
      }
    }
    throw new Error(`pane span ("${needle}") not found in frame`);
  }

  const hex = (h: string) => RGBA.fromHex(h).toInts();

  it("renders unstyled pane text in theme.text, not opaque white", async () => {
    // \x1b[39m is an explicit reset to the terminal default foreground, which
    // is what agents emit for ordinary body text.
    captureImpl = async () => "\x1b[39mPLAIN_PANE_TEXT";
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <Preview
            session={mockEnrichedSession({ tmuxPane: "%1" })}
            width={40}
          />
        </TickContext.Provider>
      ),
      { width: 100, height: 15 },
    );
    await setup.renderOnce();
    let frame = "";
    for (let i = 0; i < 30 && !frame.includes("PLAIN_PANE_TEXT"); i++) {
      await new Promise((r) => setTimeout(r, 10));
      await setup.renderOnce();
      frame = setup.captureCharFrame();
    }
    expect(frame).toContain("PLAIN_PANE_TEXT");
    expect(paneSpanFg(setup.captureSpans(), "PLAIN_PANE_TEXT")).toEqual(
      hex(theme.text),
    );
  });
});

describe("BackgroundPeek", () => {
  // Ctrl+U/D in App.tsx scroll whatever scrollbox the preview last published
  // through `onScrollboxRef`. The peek used to publish nothing, so the keys
  // hit the previous row's (now unmounted) scrollbox, or nothing at all,
  // while the wheel, which the scrollbox handles itself, still worked.
  it("publishes its scrollbox so Ctrl+U/D can scroll it", async () => {
    const longResult = Array.from(
      { length: 30 },
      (_, i) => `RESULT LINE ${String(i + 1).padStart(2, "0")}`,
    ).join("\n");
    const [session, setSession] = createSignal<EnrichedSession>(
      mockEnrichedSession({ tmuxPane: "%1" }),
    );
    let ref: ScrollBoxRenderable | undefined;
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <Preview
            session={session()}
            width={40}
            onScrollboxRef={(r) => (ref = r)}
          />
        </TickContext.Provider>
      ),
      { width: 100, height: 15 },
    );
    // Let the pane capture land so the terminal preview publishes first:
    // that is the stale ref the keys used to keep scrolling.
    for (let i = 0; i < 30 && !ref; i++) {
      await new Promise((r) => setTimeout(r, 10));
      await setup.renderOnce();
    }
    const paneBox = ref;
    expect(paneBox).toBeDefined();

    setSession(
      mockBackgroundSession({
        status: "idle",
        backgroundDetail: "DETAIL_TOP",
        backgroundResult: longResult,
      }),
    );
    await setup.renderOnce();

    const boxes = findScrollBoxes(setup.renderer);
    expect(boxes).toHaveLength(1);
    expect(ref).not.toBe(paneBox);
    expect(ref).toBe(boxes[0]);

    // The same half-page step App.tsx takes. Content must overflow, or
    // scrollTop would stay 0 whatever box the ref pointed at.
    const box = ref!;
    expect(box.scrollHeight).toBeGreaterThan(box.viewport.height);
    expect(setup.captureCharFrame()).toContain("DETAIL_TOP");
    const halfPage = Math.floor(box.viewport.height / 2);
    box.scrollTo(box.scrollTop + halfPage);
    await setup.renderOnce();
    expect(box.scrollTop).toBe(halfPage);
    expect(setup.captureCharFrame()).not.toContain("DETAIL_TOP");
  });

  it("shows the ask (intent) above the detail", async () => {
    const frame = await renderPreview(
      mockBackgroundSession({
        lastPrompt: "Research the flaky test",
        backgroundDetail: "Scanning CI logs",
        status: "working",
      }),
    );
    expect(frame).toContain("Task");
    expect(frame).toContain("Research the flaky test");
    expect(frame).toContain("Scanning CI logs");
  });

  it("shows inFlight progress while working", async () => {
    const frame = await renderPreview(
      mockBackgroundSession({
        status: "working",
        backgroundDetail: "Working",
        backgroundInFlight: { tasks: 2, queued: 1, kinds: ["Task"] },
      }),
    );
    expect(frame).toContain("2 running");
    expect(frame).toContain("1 queued");
  });

  it("hides inFlight progress when not working", async () => {
    const frame = await renderPreview(
      mockBackgroundSession({
        status: "idle",
        backgroundDetail: "Done",
        backgroundInFlight: { tasks: 2 },
      }),
    );
    expect(frame).not.toContain("2 running");
  });

  it("shows the result and the launch footer when done", async () => {
    const frame = await renderPreview(
      mockBackgroundSession({
        status: "idle",
        backgroundDetail: "Finished",
        backgroundResult: "The answer is 42.",
      }),
    );
    expect(frame).toContain("The answer is 42.");
    expect(frame).toContain("enter: attach agent");
    expect(frame).not.toContain("to respond");
  });

  it("offers the respond affordance when waiting", async () => {
    const frame = await renderPreview(
      mockBackgroundSession({
        status: "waiting",
        attentionType: "permission",
        backgroundDetail: "Needs approval",
      }),
    );
    expect(frame).toContain("enter: attach agent to respond");
  });

  // The transcript read is real file I/O (mocking ../utils/transcript here
  // would leak process-wide into transcript.test.ts), so write a tiny JSONL
  // and poll the frame until the async effect lands.
  function writeTranscript(lines: object[]): string {
    const dir = mkdtempSync(join(tmpdir(), "ccmux-peek-"));
    const path = join(dir, "session.jsonl");
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return path;
  }

  const userEntry = {
    type: "user",
    uuid: "u1",
    parentUuid: null,
    timestamp: "2024-01-15T12:00:00Z",
    message: { role: "user", content: "research the thing" },
  };
  const assistantEntry = (text: string) => ({
    type: "assistant",
    uuid: "u2",
    parentUuid: null,
    timestamp: "2024-01-15T12:00:00Z",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

  async function waitForFrame(text: string): Promise<string> {
    let frame = "";
    for (let i = 0; i < 30; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await setup.renderOnce();
      frame = setup.captureCharFrame();
      if (frame.includes(text)) break;
    }
    return frame;
  }

  it("renders the Last reply read from the transcript when done", async () => {
    const path = writeTranscript([
      userEntry,
      assistantEntry("Here is what I found."),
    ]);
    await renderPreview(
      mockBackgroundSession({
        status: "idle",
        backgroundDetail: "Finished",
        backgroundResult: "summary line",
        logPath: path,
      }),
    );
    const frame = await waitForFrame("Last reply");
    expect(frame).toContain("Last reply");
    expect(frame).toContain("Here is what I found.");
  });

  it("suppresses the Last reply when it equals the result", async () => {
    const path = writeTranscript([
      userEntry,
      assistantEntry("The answer is 42."),
    ]);
    await renderPreview(
      mockBackgroundSession({
        status: "idle",
        backgroundDetail: "Finished",
        backgroundResult: "The answer is 42.",
        logPath: path,
      }),
    );
    // Give the async read time to resolve, then confirm no duplicate section.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("The answer is 42.");
    expect(frame).not.toContain("Last reply");
  });
});

describe("Preview scrollbar thumb", () => {
  const lines = (n: number) =>
    Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");

  async function mount(session: () => EnrichedSession, refreshKey = () => 0) {
    setup = await testRender(
      () => (
        <TickContext.Provider value={{ tick: () => 0 }}>
          <Preview
            session={session()}
            width={40}
            focused={false}
            refreshKey={refreshKey()}
          />
        </TickContext.Provider>
      ),
      { width: 40, height: 20 },
    );
  }

  /**
   * Polls past the ~80ms capture debounce until the scrollbox holds `marker`,
   * then renders twice more: one pass lays out and fires the resize
   * listeners, one draws.
   */
  async function frame(marker: string) {
    let found = false;
    for (let i = 0; i < 30 && !found; i++) {
      await new Promise((r) => setTimeout(r, 10));
      await setup.renderOnce();
      found = setup.captureCharFrame().includes(marker);
    }
    expect(found).toBe(true);
    await setup.renderOnce();
    await setup.renderOnce();
    const [box] = findScrollBoxes(setup.renderer);
    return { frame: setup.captureCharFrame(), box: box! };
  }

  describe("live pane", () => {
    const pane = () => mockEnrichedSession({ tmuxPane: "%1" });

    it("sizes the thumb to the capture on first render", async () => {
      captureImpl = async () => lines(20);
      await mount(pane);
      const f = await frame("line 19");
      expectContentSizedThumb(f.frame, f.box);
    });

    it("follows a capture that grows past the viewport", async () => {
      let content = lines(3);
      captureImpl = async () => content;
      const [refreshKey, setRefreshKey] = createSignal(0);
      await mount(pane, refreshKey);
      let f = await frame("line 2");
      expect(scrollbarThumb(f.frame, f.box).expected).toBe(0);
      content = lines(60);
      setRefreshKey(1);
      f = await frame("line 59");
      expectContentSizedThumb(f.frame, f.box);
    });

    it("re-sizes across a resize round trip", async () => {
      captureImpl = async () => lines(20);
      await mount(pane);
      setup.resize(40, 40);
      let f = await frame("line 19");
      expect(scrollbarThumb(f.frame, f.box).expected).toBe(0);
      setup.resize(40, 20);
      f = await frame("line 19");
      const small = expectContentSizedThumb(f.frame, f.box);
      setup.resize(40, 40);
      f = await frame("line 19");
      expect(scrollbarThumb(f.frame, f.box)).toEqual({ drawn: 0, expected: 0 });
      setup.resize(40, 20);
      f = await frame("line 19");
      expect(expectContentSizedThumb(f.frame, f.box)).toBe(small);
    });
  });

  describe("background peek", () => {
    const peek = (n: number) =>
      mockBackgroundSession({ status: "working", backgroundDetail: lines(n) });

    it("sizes the thumb to the summary on first render", async () => {
      await mount(() => peek(20));
      const f = await frame("line 0");
      expectContentSizedThumb(f.frame, f.box);
    });

    it("follows a summary that grows past the viewport", async () => {
      const [session, setSession] = createSignal(peek(2));
      await mount(session);
      let f = await frame("line 1");
      expect(scrollbarThumb(f.frame, f.box).expected).toBe(0);
      setSession(peek(60));
      f = await frame("line 0");
      expectContentSizedThumb(f.frame, f.box);
    });

    it("re-sizes across a resize round trip", async () => {
      await mount(() => peek(20));
      setup.resize(40, 40);
      let f = await frame("line 0");
      expect(scrollbarThumb(f.frame, f.box).expected).toBe(0);
      setup.resize(40, 20);
      f = await frame("line 0");
      const small = expectContentSizedThumb(f.frame, f.box);
      setup.resize(40, 40);
      f = await frame("line 0");
      expect(scrollbarThumb(f.frame, f.box)).toEqual({ drawn: 0, expected: 0 });
      setup.resize(40, 20);
      f = await frame("line 0");
      expect(expectContentSizedThumb(f.frame, f.box)).toBe(small);
    });
  });
});

describe("Preview header badges", () => {
  const pr = {
    id: "206",
    href: "https://github.com/o/r/pull/206",
    ciStatus: "passing" as const,
    reviewDecision: null,
  };
  const session = (overrides: Partial<EnrichedSession> = {}) =>
    mockEnrichedSession({
      project: "ccmux",
      gitBranch: "feat/previews",
      version: "2.1.0",
      tmuxTarget: "dev:1",
      subagents: ["a", "b"].map((agentId) => ({
        agentId,
        status: "working" as const,
        attentionType: null,
        pendingTool: null,
        startedAt: null,
      })) as EnrichedSession["subagents"],
      ...overrides,
    });
  const text = (segments: { text: string }[]) =>
    segments.map((s) => s.text).join("");

  it("puts the PR and the agent count right after the branch", () => {
    expect(text(metadataSegments(session(), [pr], 200))).toBe(
      "ccmux:feat/previews · PR #206 ✓ · 2 agents · v2.1.0 · dev:1",
    );
  });

  it("cuts the tail, never the PR, on a narrow preview", () => {
    const line = text(
      metadataSegments(
        session({ gitBranch: "feat/a-very-long-branch-name-indeed" }),
        [pr],
        40,
      ),
    );
    expect(line.length).toBeLessThanOrEqual(40);
    expect(line).toContain("PR #206 ✓");
    expect(line).toContain("2 agents");
  });

  it("renders the badge from repo facts, and hides it when headerPR is off", async () => {
    const facts = [
      {
        repoRoot: "/code/ccmux",
        repoName: "ccmux",
        branchPRs: {
          "feat/previews": { value: [pr], updatedAt: 0, stale: false },
        },
      },
    ];
    const s = session({
      tmuxPane: "%1",
      mainRepoRoot: "/code/ccmux",
      worktreeRoot: "/code/ccmux",
    });
    const [tick] = createSignal(0);
    const draw = async (headerPR: boolean) => {
      setup = await testRender(
        () => (
          <TickContext.Provider value={{ tick }}>
            <Preview session={s} width={80} facts={facts} headerPR={headerPR} />
          </TickContext.Provider>
        ),
        { width: 100, height: 15 },
      );
      await setup.renderOnce();
      return setup.captureCharFrame();
    };
    expect(await draw(true)).toContain("PR #206 ✓");
    setup.renderer.destroy();
    expect(await draw(false)).not.toContain("PR #206");
  });
});
