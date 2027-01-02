import { describe, expect, it } from "bun:test";
import {
  resolveColumns,
  resolveSidebarColumns,
  resolveResponsive,
  resolveEntry,
  resolveRowSide,
  hasFieldData,
  withoutPrompt,
  withoutFlexText,
  entryRightWidth,
  stripPrompt,
  applyPromptDisplay,
  sessionPRs,
  prLabel,
  prColorState,
  rowHasContent,
  rowHasFlexText,
  isFlexTextField,
  columnHeaderCells,
  hasHeaderLabels,
  prColumnWidth,
  sizePrColumn,
  windowColumnWidth,
  sizeWindowColumn,
  PR_COLUMN_MAX,
  labelsToolCell,
  showColumnHeader,
  SIDEBAR_DEFAULT_COLUMNS,
  trailingLabelsWidth,
  fitProjectCell,
  getAttentionLabel,
  subagentCountLabel,
  handoffBadge,
  HANDOFF_BADGE,
  ATTENTION_LABEL_MAX,
  normalizePrompt,
  type ProjectCellDisplay,
} from "./session-columns";
import type { AttentionType, SubagentState } from "../../types";
import {
  DOT_SPINNER_FRAMES,
  NERDFONT_SPINNER_FRAMES,
  getAttentionIcon,
  getBackgroundIcon,
  getInvokeTerminalIcon,
  getStatusIcon,
  statusIconWidth,
} from "../../lib/icons";
import { DEFAULT_BREAKPOINTS, type Responsive } from "../../lib/preferences";
import { mockEnrichedSession } from "./test-helpers";
import { displayWidth } from "../utils/format";
import { formatHandoffHeader } from "../../daemon/handoff";

/** A half of a surrogate pair with no partner: what a code-unit slice through
 *  an astral character leaves behind, rendered as `�`. */
const hasLoneSurrogate = (s: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    s,
  );

/**
 * Columns a fitted project cell draws. The budget `fitProjectCell` spends is a
 * column count, so every assertion about "how much of the cell rendered"
 * measures the same way; `.length` would read a wide glyph as two.
 */
const cellWidth = (out: ProjectCellDisplay): number =>
  displayWidth(out.prefix) +
  displayWidth(out.dirname) +
  displayWidth(out.branchLabel);

describe("resolveResponsive", () => {
  const bp = DEFAULT_BREAKPOINTS;

  it("returns simple value directly", () => {
    expect(resolveResponsive<string>("full", 50, bp, "icon")).toBe("full");
    expect(resolveResponsive<boolean>(false, 120, bp, true)).toBe(false);
  });

  it("returns arrays as leaf values (not responsive descriptors)", () => {
    const arr: Responsive<string[]> = ["a", "b"];
    expect(resolveResponsive<string[]>(arr, 100, bp, [])).toEqual(["a", "b"]);
  });

  it("treats objects with non-responsive keys as leaf values", () => {
    const obj = { field: "status", mode: "icon" } as unknown as Responsive<{
      field: string;
      mode: string;
    }>;
    const result = resolveResponsive(obj, 100, bp, {
      field: "x",
      mode: "y",
    });
    expect(result).toEqual({ field: "status", mode: "icon" });
  });

  it("uses implicit default below smallest breakpoint", () => {
    expect(resolveResponsive<string>({ sm: "full" }, 30, bp, "icon")).toBe(
      "icon",
    );
  });

  it("resolves xs breakpoint", () => {
    const value: Responsive<string> = { xs: "short", md: "full" };
    expect(resolveResponsive<string>(value, 30, bp, "icon")).toBe("icon");
    expect(resolveResponsive<string>(value, 40, bp, "icon")).toBe("short");
    expect(resolveResponsive<string>(value, 80, bp, "icon")).toBe("full");
  });

  it("uses default key when present", () => {
    const value: Responsive<string> = { default: "short", lg: "full" };
    expect(resolveResponsive<string>(value, 40, bp, "x")).toBe("short");
  });

  it("cascades mobile-first through all breakpoints", () => {
    const value: Responsive<string> = {
      xs: "short",
      sm: "short",
      lg: "full",
    };
    expect(resolveResponsive<string>(value, 30, bp, "x")).toBe("x");
    expect(resolveResponsive<string>(value, 40, bp, "x")).toBe("short");
    expect(resolveResponsive<string>(value, 80, bp, "x")).toBe("short");
    expect(resolveResponsive<string>(value, 100, bp, "x")).toBe("full");
  });

  it("default key is overridden by matching breakpoint", () => {
    const value: Responsive<string> = { default: "short", md: "full" };
    expect(resolveResponsive<string>(value, 50, bp, "x")).toBe("short");
    expect(resolveResponsive<string>(value, 80, bp, "x")).toBe("full");
  });

  it("handles empty responsive object using implicit default", () => {
    expect(resolveResponsive<boolean>({}, 100, bp, true)).toBe(true);
  });
});

describe("resolveEntry", () => {
  const bp = DEFAULT_BREAKPOINTS;

  it("parses shorthand string with no mode", () => {
    expect(resolveEntry("project", 100, bp)).toEqual({
      field: "project",
      mode: "dirname",
    });
  });

  it("parses shorthand with explicit mode", () => {
    expect(resolveEntry("status:full", 100, bp)).toEqual({
      field: "status",
      mode: "full",
    });
  });

  it("returns null for unknown field", () => {
    expect(resolveEntry("unknown", 100, bp)).toBeNull();
    expect(resolveEntry("nope:full", 100, bp)).toBeNull();
  });

  it("uses object form with literal mode", () => {
    expect(resolveEntry({ field: "agent", mode: "short" }, 100, bp)).toEqual({
      field: "agent",
      mode: "short",
    });
  });

  it("uses object form with responsive mode", () => {
    const entry = {
      field: "status" as const,
      mode: { default: "icon", md: "full" },
    };
    expect(resolveEntry(entry, 50, bp)).toEqual({
      field: "status",
      mode: "icon",
    });
    expect(resolveEntry(entry, 100, bp)).toEqual({
      field: "status",
      mode: "full",
    });
  });

  it("falls back to per-field default mode when no mode specified", () => {
    expect(resolveEntry("status", 100, bp)?.mode).toBe("icon");
    expect(resolveEntry("project", 100, bp)?.mode).toBe("dirname");
    expect(resolveEntry("agent", 100, bp)?.mode).toBe("full");
    expect(resolveEntry("pane", 100, bp)?.mode).toBeUndefined();
  });
});

describe("resolveRowSide", () => {
  const bp = DEFAULT_BREAKPOINTS;

  it("returns empty array when undefined", () => {
    expect(resolveRowSide(undefined, 100, bp)).toEqual([]);
  });

  it("returns resolved entries for a literal array", () => {
    const entries = resolveRowSide(["index", "status:full"], 100, bp);
    expect(entries).toEqual([
      { field: "index", mode: undefined },
      { field: "status", mode: "full" },
    ]);
  });

  it("filters out invalid entries", () => {
    const entries = resolveRowSide(["index", "bogus", "pane"], 100, bp);
    expect(entries).toEqual([
      { field: "index", mode: undefined },
      { field: "pane", mode: undefined },
    ]);
  });

  it("resolves responsive arrays", () => {
    const side = {
      default: ["pane"],
      md: ["agent:full", "pane", "time"],
    };
    expect(resolveRowSide(side, 50, bp)).toEqual([
      { field: "pane", mode: undefined },
    ]);
    expect(resolveRowSide(side, 100, bp)).toEqual([
      { field: "agent", mode: "full" },
      { field: "pane", mode: undefined },
      { field: "time", mode: undefined },
    ]);
  });
});

describe("resolveColumns defaults", () => {
  it("at wide width includes agent/version/pane/time on right", () => {
    const cols = resolveColumns(120);
    const fields = cols.row1.right.map((e) => e.field);
    expect(fields).toContain("agent");
    expect(fields).toContain("version");
    expect(fields).toContain("pane");
    expect(fields).toContain("time");
  });

  it("at narrow width drops most right-side columns", () => {
    const cols = resolveColumns(40);
    const fields = cols.row1.right.map((e) => e.field);
    expect(fields).toContain("pane");
    expect(fields).not.toContain("version");
  });

  it("status mode cascades from icon to short to full", () => {
    expect(
      resolveColumns(40).row1.left.find((e) => e.field === "status")?.mode,
    ).toBe("icon");
    expect(
      resolveColumns(60).row1.left.find((e) => e.field === "status")?.mode,
    ).toBe("short");
    expect(
      resolveColumns(100).row1.left.find((e) => e.field === "status")?.mode,
    ).toBe("full");
  });

  it("holds optional cells back until they cost the branch nothing", () => {
    const at = (width: number) => {
      const { left, right } = resolveColumns(width).row1;
      const mode = (field: string) =>
        [...left, ...right].find((e) => e.field === field)?.mode;
      return {
        status: mode("status"),
        agent: mode("agent"),
        project: mode("project"),
        version: right.some((e) => e.field === "version"),
      };
    };
    const compact = {
      status: "short",
      agent: "short",
      project: "dirname",
      version: false,
    };
    const named = { ...compact, status: "full", agent: "full" };
    expect(at(80)).toEqual(compact);
    expect(at(99)).toEqual(compact);
    expect(at(100)).toEqual(named);
    expect(at(119)).toEqual(named);
    expect(at(120)).toEqual({ ...named, project: "full", version: true });
  });

  it("user override replaces row 1 right at all widths", () => {
    const cols = resolveColumns(120, {
      row1: { right: ["pane"] },
    });
    expect(cols.row1.right.map((e) => e.field)).toEqual(["pane"]);
  });

  it("user override keeps row 2 default when only row 1 is overridden", () => {
    const cols = resolveColumns(120, {
      row1: { right: [] },
    });
    // Default row2 carries the summary subtitle with `pr` (branch PRs /
    // background children) pinned right; see DEFAULT_COLUMNS.
    expect(cols.row2.left.map((e) => e.field)).toEqual(["summary"]);
    expect(cols.row2.right.map((e) => e.field)).toEqual(["pr"]);
  });

  it("includes the summary subtitle on row 2 at every width", () => {
    for (const width of [40, 60, 80, 120, 200]) {
      const fields = resolveColumns(width).row2.left.map((e) => e.field);
      expect(fields).toContain("summary");
    }
  });

  it("custom breakpoints shift thresholds", () => {
    // Move lg down to 60 so a width=60 viewport gets lg-tier defaults
    const cols = resolveColumns(60, undefined, { lg: 60 });
    expect(cols.row1.left.find((e) => e.field === "status")?.mode).toBe("full");
  });
});

describe("resolveSidebarColumns", () => {
  it("uses sidebar defaults when no user override", () => {
    const cols = resolveSidebarColumns(40);
    expect(cols.row1.left.map((e) => e.field)).toEqual([
      "index",
      "status",
      "project",
    ]);
    expect(cols.row1.right.map((e) => e.field)).toEqual(["pr", "agent"]);
    expect(cols.row1.right[0]?.mode).toBe("short");
    expect(cols.row1.right[1]?.mode).toBe("short");
    expect(cols.row2.left.map((e) => e.field)).toEqual(["summary"]);
    expect(cols.row2.right.map((e) => e.field)).toEqual(["time"]);
  });

  it("user can override row2 to add a right side", () => {
    const cols = resolveSidebarColumns(40, {
      row2: { left: ["pane"], right: ["time"] },
    });
    expect(cols.row2.left.map((e) => e.field)).toEqual(["pane"]);
    expect(cols.row2.right.map((e) => e.field)).toEqual(["time"]);
  });
});

describe("hasFieldData", () => {
  it("returns true for fields that always render (status, index)", () => {
    const session = mockEnrichedSession();
    expect(hasFieldData(session, "status")).toBe(true);
    expect(hasFieldData(session, "index")).toBe(true);
  });

  it("returns false for prompt when missing", () => {
    expect(hasFieldData(mockEnrichedSession(), "prompt")).toBe(false);
    expect(
      hasFieldData(mockEnrichedSession({ lastPrompt: "hi" }), "prompt"),
    ).toBe(true);
  });

  it("returns false for prompt that normalizes to empty", () => {
    // The subtitle renders the normalized prompt; a value that reduces to
    // "" must not earn row 2 a line it would render blank.
    expect(
      hasFieldData(mockEnrichedSession({ lastPrompt: "   " }), "prompt"),
    ).toBe(false);
    expect(
      hasFieldData(
        mockEnrichedSession({
          lastPrompt: "<local-command-stdout></local-command-stdout>",
        }),
        "prompt",
      ),
    ).toBe(false);
    // Markup with real inner text still counts.
    expect(
      hasFieldData(
        mockEnrichedSession({
          lastPrompt: "<command-name>/clear</command-name>",
        }),
        "prompt",
      ),
    ).toBe(true);
  });

  it("returns false for branch when missing", () => {
    expect(hasFieldData(mockEnrichedSession(), "branch")).toBe(false);
    expect(
      hasFieldData(mockEnrichedSession({ gitBranch: "main" }), "branch"),
    ).toBe(true);
  });

  it("returns false for pane when no tmuxTarget", () => {
    expect(hasFieldData(mockEnrichedSession(), "pane")).toBe(false);
    expect(
      hasFieldData(mockEnrichedSession({ tmuxTarget: "sess:1" }), "pane"),
    ).toBe(true);
  });

  it("returns true for window only when the target has a numeric window", () => {
    expect(hasFieldData(mockEnrichedSession(), "window")).toBe(false);
    expect(
      hasFieldData(mockEnrichedSession({ tmuxTarget: "sess:1" }), "window"),
    ).toBe(false);
    expect(
      hasFieldData(mockEnrichedSession({ tmuxTarget: "sess:1.0" }), "window"),
    ).toBe(true);
  });

  it("returns true for pr only when backgroundChildren has entries", () => {
    expect(hasFieldData(mockEnrichedSession(), "pr")).toBe(false);
    expect(
      hasFieldData(
        mockEnrichedSession({
          backgroundChildren: [
            { id: "10", href: "https://example/pull/10", kind: "pr" },
          ],
        }),
        "pr",
      ),
    ).toBe(true);
  });

  it("returns true for agent when agentType is set", () => {
    expect(hasFieldData(mockEnrichedSession(), "agent")).toBe(true);
    expect(
      hasFieldData(mockEnrichedSession({ agentType: "codex" }), "agent"),
    ).toBe(true);
  });

  it("returns false for version when missing", () => {
    expect(hasFieldData(mockEnrichedSession(), "version")).toBe(false);
    expect(
      hasFieldData(mockEnrichedSession({ version: "1.2.3" }), "version"),
    ).toBe(true);
  });

  it("returns false for time when no activity timestamps", () => {
    expect(hasFieldData(mockEnrichedSession(), "time")).toBe(false);
    expect(
      hasFieldData(
        mockEnrichedSession({ lastActivityAt: "2024-01-15T12:00:00Z" }),
        "time",
      ),
    ).toBe(true);
    expect(
      hasFieldData(
        mockEnrichedSession({ lastUserInputAt: "2024-01-15T12:00:00Z" }),
        "time",
      ),
    ).toBe(true);
  });

  it("returns true for cwd when either cwd or paneCwd is set", () => {
    expect(hasFieldData(mockEnrichedSession(), "cwd")).toBe(true);
    expect(hasFieldData(mockEnrichedSession({ paneCwd: "/a/b" }), "cwd")).toBe(
      true,
    );
  });
});

describe("normalizePrompt", () => {
  it("strips ANSI escapes from local-command-stdout", () => {
    expect(
      normalizePrompt(
        "<local-command-stdout>\x1b[32mOK\x1b[0m</local-command-stdout>",
      ),
    ).toBe("OK");
  });

  it("strips private-mode CSI, OSC hyperlinks and a BEL from stdout", () => {
    // What a real pane hands `<local-command-stdout>`: a cursor hide/show
    // pair, an OSC 8 hyperlink around the text, and a stray BEL. None of it
    // is plain CSI, so none of it may reach the cell as `[?25l` or `]8;;…`.
    expect(
      normalizePrompt(
        "<local-command-stdout>" +
          "\x1b[?25l\x1b]8;;https://example.com\x07green\x1b]8;;\x07\x07 file" +
          "\x1b[0m\x1b[?25h" +
          "</local-command-stdout>",
      ),
    ).toBe("green file");
  });

  it("strips ANSI from a `!` shell turn's bash-stdout", () => {
    // The exact shape a live Claude 2.1.263 logged for
    // `! printf '\033]8;;…\aLINKED\033]8;;\a \033[32mgreen\033[0m file'`.
    expect(
      normalizePrompt(
        "<bash-stdout>\x1b]8;;https://example.com\x07LINKED\x1b]8;;\x07 " +
          "\x1b[?25l\x1b[32mgreen\x1b[0m\x1b[?25h file</bash-stdout>" +
          "<bash-stderr></bash-stderr>",
      ),
    ).toBe("LINKED green file");
  });

  it("falls back to bash-stderr when the command printed nothing", () => {
    expect(
      normalizePrompt(
        "<bash-stdout></bash-stdout><bash-stderr>no such file</bash-stderr>",
      ),
    ).toBe("no such file");
  });

  it("drops a `!` shell turn that produced no output at all", () => {
    expect(
      normalizePrompt("<bash-stdout></bash-stdout><bash-stderr></bash-stderr>"),
    ).toBe("");
  });

  it("restores the `!` on a bash-input turn", () => {
    expect(normalizePrompt("<bash-input>ls -la</bash-input>")).toBe("! ls -la");
  });

  it("prefers bash-stdout over bash-input in one text", () => {
    expect(
      normalizePrompt(
        "<bash-input>ls</bash-input><bash-stdout>README.md</bash-stdout>",
      ),
    ).toBe("README.md");
  });

  it("reduces a task notification to its summary", () => {
    expect(
      normalizePrompt(
        "<task-notification><task-id>abc123</task-id>" +
          "<status>completed</status>" +
          "<summary>Agent finished the audit</summary>" +
          "<result>full report text here</result></task-notification>",
      ),
    ).toBe("Agent finished the audit");
  });

  it("keeps the summary when the result quotes an inner tag", () => {
    // `<task-notification>` is the outermost wrapper and its `<result>` is
    // an agent's own prose, so it can quote any tag the later branches
    // match. Tested last, the bash branch would answer with the quote.
    expect(
      normalizePrompt(
        "<task-notification><task-id>abc123</task-id>" +
          "<status>completed</status>" +
          "<summary>Agent finished the audit</summary>" +
          "<result>the cell painted <bash-stdout>x</bash-stdout> raw" +
          "</result></task-notification>",
      ),
    ).toBe("Agent finished the audit");
  });

  it("drops a task notification with no summary", () => {
    expect(
      normalizePrompt(
        "<task-notification><task-id>abc123</task-id>" +
          "<status>completed</status></task-notification>",
      ),
    ).toBe("");
  });

  it("surfaces the payload of a relayed handoff, not the header", () => {
    const header = formatHandoffHeader(
      { sessionId: "sess-1", agentType: "codex", cwd: "/code/ccmux" },
      new Date("2026-08-03T14:05:00"),
    );
    expect(normalizePrompt(`${header}\n\ntake it from here`)).toBe(
      "take it from here",
    );
  });

  it("drops a handoff header with no payload after it", () => {
    const header = formatHandoffHeader(
      { sessionId: "sess-1", agentType: "codex", cwd: "/code/ccmux" },
      new Date("2026-08-03T14:05:00"),
    );
    expect(normalizePrompt(header)).toBe("");
  });
});

describe("entryRightWidth", () => {
  it("returns 1 for index and status icon", () => {
    expect(entryRightWidth({ field: "index" })).toBe(1);
    expect(entryRightWidth({ field: "status", mode: "icon" })).toBe(1);
  });

  it("returns 3 for the window column (`:N` plus headroom)", () => {
    expect(entryRightWidth({ field: "window" })).toBe(3);
  });

  it("returns 6 for status short, 9 for status full", () => {
    expect(entryRightWidth({ field: "status", mode: "short" })).toBe(6);
    expect(entryRightWidth({ field: "status", mode: "full" })).toBe(9);
  });

  it("makes room for a two-column emoji in every status mode", () => {
    const status = (mode: string) =>
      entryRightWidth({ field: "status", mode }, "emoji");
    expect(status("icon")).toBe(2);
    expect(status("short")).toBe(7);
    expect(status("full")).toBe(10);
  });

  it("keeps the status widths of the one-column icon styles", () => {
    for (const style of ["dot", "nerdfont", "none"] as const) {
      const status = (mode: string) =>
        entryRightWidth({ field: "status", mode }, style);
      expect(status("icon")).toBe(1);
      expect(status("short")).toBe(6);
      expect(status("full")).toBe(9);
    }
  });

  // The cell is sized from `statusIconWidth`, not from the glyph it ends up
  // holding, so a wider glyph added to any of these sets has to fail here.
  it("sizes the status cell for every glyph a badge can draw", () => {
    for (const style of ["dot", "nerdfont", "emoji"] as const) {
      const glyphs = [
        ...(style === "dot" ? DOT_SPINNER_FRAMES : []),
        ...(style === "nerdfont" ? NERDFONT_SPINNER_FRAMES : []),
        ...["working", "idle"].map((status) =>
          getStatusIcon(status, null, style),
        ),
        ...[null, "permission", "plan_approval", "question"].map((type) =>
          getStatusIcon("waiting", type as AttentionType, style),
        ),
        ...(["unread", "read"] as const).map((state) =>
          getAttentionIcon(state, style),
        ),
        ...["working", "waiting", "idle"].map((status) =>
          getBackgroundIcon(status, style),
        ),
        ...(["succeeded", "failed", "cancelled"] as const).map((status) =>
          getInvokeTerminalIcon(status, style),
        ),
      ];
      for (const glyph of glyphs) {
        expect(displayWidth(glyph), `${style} ${glyph}`).toBeLessThanOrEqual(
          statusIconWidth(style),
        );
      }
    }
  });

  it("returns 2 for agent short, 8 for agent full or missing mode", () => {
    expect(entryRightWidth({ field: "agent", mode: "short" })).toBe(2);
    expect(entryRightWidth({ field: "agent", mode: "full" })).toBe(8);
    expect(entryRightWidth({ field: "agent" })).toBe(8);
  });

  it("returns fixed widths for version, pane, time", () => {
    expect(entryRightWidth({ field: "version" })).toBe(10);
    expect(entryRightWidth({ field: "pane" })).toBe(12);
    expect(entryRightWidth({ field: "time" })).toBe(4);
  });

  it("returns 0 for intrinsic-width text fields", () => {
    expect(entryRightWidth({ field: "prompt" })).toBe(0);
    expect(entryRightWidth({ field: "cwd" })).toBe(0);
    expect(entryRightWidth({ field: "branch" })).toBe(0);
    expect(entryRightWidth({ field: "project", mode: "full" })).toBe(0);
  });
});

describe("resolveColumns row2 right side (subtitle split)", () => {
  it("resolves row2 right entries when user provides them", () => {
    const cols = resolveColumns(120, {
      row2: { left: ["prompt"], right: ["time"] },
    });
    expect(cols.row2.left.map((e) => e.field)).toEqual(["prompt"]);
    expect(cols.row2.right.map((e) => e.field)).toEqual(["time"]);
  });

  it("row2 defaults to summary on the left, pr on the right", () => {
    const cols = resolveColumns(120);
    expect(cols.row2.left.map((e) => e.field)).toEqual(["summary"]);
    expect(cols.row2.right.map((e) => e.field)).toEqual(["pr"]);
  });

  it("row2 right can hold multiple entries", () => {
    const cols = resolveColumns(120, {
      row2: { left: ["cwd"], right: ["branch", "time"] },
    });
    expect(cols.row2.right.map((e) => e.field)).toEqual(["branch", "time"]);
  });

  it("row2 right resolves responsive entries", () => {
    const cols40 = resolveColumns(40, {
      row2: {
        left: ["prompt"],
        right: { default: [], md: ["time"] },
      },
    });
    const cols100 = resolveColumns(100, {
      row2: {
        left: ["prompt"],
        right: { default: [], md: ["time"] },
      },
    });
    expect(cols40.row2.right).toEqual([]);
    expect(cols100.row2.right.map((e) => e.field)).toEqual(["time"]);
  });
});

describe("sessionPRs", () => {
  const pr25 = { id: "25", href: "https://github.com/x/y/pull/25" };
  const child42 = {
    kind: "pr",
    id: "42",
    href: "https://github.com/x/y/pull/42",
  };

  it("returns branch-derived PRs when no background children exist", () => {
    const session = mockEnrichedSession({ branchPRs: [pr25] });
    expect(sessionPRs(session)).toEqual([pr25]);
    expect(hasFieldData(session, "pr")).toBe(true);
  });

  it("prefers background children of kind pr", () => {
    const session = mockEnrichedSession({
      backgroundChildren: [child42],
      branchPRs: [pr25],
    });
    expect(sessionPRs(session)).toEqual([child42]);
  });

  it("falls back to branchPRs when children have no pr entries", () => {
    const session = mockEnrichedSession({
      backgroundChildren: [{ kind: "issue", id: "9", href: "x" }],
      branchPRs: [pr25],
    });
    expect(sessionPRs(session)).toEqual([pr25]);
  });

  it("reports no field data when both sources are empty", () => {
    const session = mockEnrichedSession({ branchPRs: null });
    expect(sessionPRs(session)).toEqual([]);
    expect(hasFieldData(session, "pr")).toBe(false);
  });

  it("labels PRs with a single PR prefix", () => {
    expect(prLabel(mockEnrichedSession({ branchPRs: [pr25] }))).toBe("PR #25");
    expect(
      prLabel(
        mockEnrichedSession({
          branchPRs: [pr25, { id: "26", href: "https://x/pull/26" }],
        }),
      ),
    ).toBe("PR #25 #26");
    expect(prLabel(mockEnrichedSession({ branchPRs: [] }))).toBe("");
  });

  it("drops the PR prefix in short mode", () => {
    expect(prLabel(mockEnrichedSession({ branchPRs: [pr25] }), "short")).toBe(
      "#25",
    );
    expect(
      prLabel(
        mockEnrichedSession({
          branchPRs: [pr25, { id: "26", href: "https://x/pull/26" }],
        }),
        "short",
      ),
    ).toBe("#25 #26");
    expect(prLabel(mockEnrichedSession({ branchPRs: [] }), "short")).toBe("");
  });
});

describe("stripPrompt", () => {
  it("drops row 2 wholesale, pr cell included", () => {
    const cols = stripPrompt(resolveColumns(120));
    expect(cols.row2.left).toEqual([]);
    expect(cols.row2.right).toEqual([]);
  });

  it("removes a prompt placed on row 1 by a user override", () => {
    const cols = stripPrompt(
      resolveColumns(120, {
        row1: { left: ["index", "status", "project", "prompt"] },
        row2: { left: ["prompt"], right: ["prompt"] },
      }),
    );
    expect(cols.row1.left.map((e) => e.field)).toEqual([
      "index",
      "status",
      "project",
    ]);
    expect(cols.row2.left).toEqual([]);
    expect(cols.row2.right).toEqual([]);
  });

  it("keeps row 1 but drops row 2 for layouts without a prompt field", () => {
    const resolved = resolveSidebarColumns(40, {
      row2: { left: ["pane"], right: ["time"] },
    });
    const stripped = stripPrompt(resolved);
    expect(stripped.row1).toEqual(resolved.row1);
    expect(stripped.row2).toEqual({ left: [], right: [] });
  });

  it("keeps the sidebar's row-1 pr cell when stripping the prompt", () => {
    const stripped = stripPrompt(resolveSidebarColumns(40));
    expect(stripped.row1.right.map((e) => e.field)).toEqual(["pr", "agent"]);
    expect(stripped.row2).toEqual({ left: [], right: [] });
  });
});

describe("applyPromptDisplay", () => {
  it("inline flattens row 2 onto row 1 in the picker", () => {
    const cols = applyPromptDisplay(resolveColumns(120), "inline", false);
    expect(cols.row1.left.map((e) => e.field)).toContain("summary");
    // pr heads row 1's right side, where a list-sized width anchors it as a
    // column the header can label (see `sizePrColumn`).
    expect(cols.row1.left.map((e) => e.field)).not.toContain("pr");
    expect(cols.row1.right[0]?.field).toBe("pr");
    expect(cols.row2.left).toEqual([]);
    expect(cols.row2.right).toEqual([]);
  });

  it("inline puts the summary last on row 1 left and pr ahead of agent", () => {
    const cols = applyPromptDisplay(resolveColumns(120), "inline", false);
    expect(cols.row1.left.map((e) => e.field)).toEqual([
      "index",
      "status",
      "project",
      "summary",
    ]);
    expect(cols.row1.right.map((e) => e.field)).toEqual([
      "pr",
      "agent",
      "version",
      "pane",
      "time",
    ]);
  });

  it("keeps a custom row-2 trailing cell other than pr after project", () => {
    const resolved = resolveColumns(120, {
      row2: { left: ["summary"], right: ["cwd", "pr"] },
    });
    const cols = applyPromptDisplay(resolved, "inline", false);
    expect(cols.row1.left.map((e) => e.field)).toEqual([
      "index",
      "status",
      "project",
      "cwd",
      "summary",
    ]);
    expect(cols.row1.right[0]?.field).toBe("pr");
  });

  it("inline forces pr to short (no `PR ` prefix) even at wide widths", () => {
    // At 120 (>= lg) the row2 pr default resolves to `full`; inline collapse
    // must still drop the prefix, which the header's `pr` label replaces.
    const cols = applyPromptDisplay(resolveColumns(120), "inline", false);
    const pr = cols.row1.right.find((e) => e.field === "pr");
    expect(pr?.mode).toBe("short");
  });

  it("row2 keeps the responsive pr prefix: short below lg, full at lg+", () => {
    expect(
      resolveColumns(80).row2.right.find((e) => e.field === "pr")?.mode,
    ).toBe("short");
    expect(
      resolveColumns(120).row2.right.find((e) => e.field === "pr")?.mode,
    ).toBe("full");
  });

  it("inline falls back to the two-row layout in the sidebar", () => {
    const resolved = resolveSidebarColumns(40);
    const cols = applyPromptDisplay(resolved, "inline", true);
    // No room to inline on a 30-col rail: the subtitle stays on row 2.
    expect(cols.row2.left.map((e) => e.field)).toContain("summary");
    expect(cols).toEqual(resolved);
  });

  it("row2 leaves the resolved layout untouched", () => {
    const resolved = resolveColumns(120);
    expect(applyPromptDisplay(resolved, "row2", false)).toEqual(resolved);
  });

  it("off strips the prompt and drops row 2", () => {
    const cols = applyPromptDisplay(resolveColumns(120), "off", false);
    expect(cols.row1.left.map((e) => e.field)).not.toContain("prompt");
    expect(cols.row2).toEqual({ left: [], right: [] });
  });

  it("inline leaves row 1 exactly one flexible text cell (custom config)", () => {
    // User puts `prompt` on row 1 and leaves the default `row2.left:
    // [summary]` in place. The two are different names for the same filler
    // and share one width budget, so the flatten drops row 2's rather than
    // landing two unreadable cells side by side.
    const resolved = resolveColumns(120, {
      row1: { left: ["index", "status", "project", "prompt"] },
    });
    const cols = applyPromptDisplay(resolved, "inline", false);
    const flex = [...cols.row1.left, ...cols.row1.right].filter((e) =>
      isFlexTextField(e.field),
    );
    expect(flex.map((e) => e.field)).toEqual(["prompt"]);
    expect(cols.row2).toEqual({ left: [], right: [] });
  });

  it("inline drops a duplicate of the same flexible field too", () => {
    const resolved = resolveColumns(120, {
      row1: { left: ["index", "status", "project", "summary"] },
      row2: { left: ["summary"] },
    });
    const cols = applyPromptDisplay(resolved, "inline", false);
    expect(cols.row1.left.filter((e) => e.field === "summary")).toHaveLength(1);
  });

  it("inline keeps one flex cell when row 2 carries two of its own", () => {
    // The other way a second flexible cell reaches the collapsed row: row 1
    // has none, and row 2 names both. The slot is claimed once, so the first
    // entry survives and the second goes.
    const resolved = resolveColumns(120, {
      row2: { left: ["summary", "prompt"] },
    });
    expect(resolved.row2.left.map((e) => e.field)).toEqual([
      "summary",
      "prompt",
    ]);
    const cols = applyPromptDisplay(resolved, "inline", false);
    const flex = [...cols.row1.left, ...cols.row1.right].filter((e) =>
      isFlexTextField(e.field),
    );
    expect(flex.map((e) => e.field)).toEqual(["summary"]);
    expect(cols.row2).toEqual({ left: [], right: [] });
  });

  it("inline appends the prompt and heads the right with pr when row 1 has no project cell", () => {
    // Custom row 1 without `project`: flattenToRow1's projectIdx === -1 branch
    // appends the prompt to the end of the left side, rather than inserting
    // it after a project anchor; pr goes right either way.
    const resolved = resolveColumns(120, {
      row1: { left: ["index", "status"] },
    });
    const cols = applyPromptDisplay(resolved, "inline", false);
    expect(cols.row1.left.map((e) => e.field)).toEqual([
      "index",
      "status",
      "summary",
    ]);
    // pr is still forced to short even without a project anchor.
    expect(cols.row1.right.find((e) => e.field === "pr")?.mode).toBe("short");
    expect(cols.row2).toEqual({ left: [], right: [] });
  });
});

describe("rowHasContent", () => {
  const sidebarRow2 = resolveSidebarColumns(40).row2;

  it("does not count time toward row 2 content", () => {
    const session = mockEnrichedSession({
      lastPrompt: null,
      lastActivityAt: "2024-01-15T12:00:00Z",
    });
    expect(rowHasContent(session, sidebarRow2)).toBe(false);
  });

  it("counts a prompt, with time then riding along", () => {
    const session = mockEnrichedSession({
      lastPrompt: "fix the bug",
      lastActivityAt: "2024-01-15T12:00:00Z",
    });
    expect(rowHasContent(session, sidebarRow2)).toBe(true);
  });

  it("counts non-time fields on either side", () => {
    const prRow = resolveColumns(120).row2;
    const session = mockEnrichedSession({
      lastPrompt: null,
      branchPRs: [{ id: "66", href: "https://github.com/x/y/pull/66" }],
    });
    expect(rowHasContent(session, prRow)).toBe(true);
  });
});

describe("rowHasFlexText", () => {
  it("counts summary as flexible filler, like prompt", () => {
    expect(rowHasFlexText({ left: [{ field: "summary" }], right: [] })).toBe(
      true,
    );
    expect(rowHasFlexText({ left: [], right: [{ field: "summary" }] })).toBe(
      true,
    );
    expect(rowHasFlexText({ left: [{ field: "status" }], right: [] })).toBe(
      false,
    );
  });

  it("is true when the prompt sits on the left side", () => {
    expect(rowHasFlexText(resolveColumns(120).row2)).toBe(true);
  });

  it("is true when the prompt sits on the right side", () => {
    expect(rowHasFlexText({ left: [], right: [{ field: "prompt" }] })).toBe(
      true,
    );
  });

  it("is false when no prompt entry is present", () => {
    expect(rowHasFlexText(resolveColumns(120).row1)).toBe(false);
    expect(rowHasFlexText({ left: [], right: [] })).toBe(false);
  });

  it("sees the prompt after inline flatten moves it onto row 1", () => {
    const inline = applyPromptDisplay(resolveColumns(120), "inline", false);
    expect(rowHasFlexText(inline.row1)).toBe(true);
    expect(rowHasFlexText(inline.row2)).toBe(false);
  });
});

describe("SIDEBAR_DEFAULT_COLUMNS", () => {
  it("has status/project on row1 left and pr/agent shorts on right", () => {
    // `window` is opt-in, not a default: on the 30-col rail it takes 3
    // columns plus a gap (4 with a 3-digit index), so prompts and branch
    // names that otherwise fit get clipped. It stays a normal field,
    // restorable via sidebar.columns, on the right side of the row.
    expect(SIDEBAR_DEFAULT_COLUMNS.row1?.left).toEqual([
      "index",
      "status",
      "project",
    ]);
    expect(SIDEBAR_DEFAULT_COLUMNS.row1?.right).toEqual([
      "pr:short",
      "agent:short",
    ]);
  });

  it("has summary on row2 left and time on row2 right", () => {
    expect(SIDEBAR_DEFAULT_COLUMNS.row2?.left).toEqual(["summary"]);
    expect(SIDEBAR_DEFAULT_COLUMNS.row2?.right).toEqual(["time"]);
  });
});

describe("prColorState", () => {
  const branchPR = (extra: Partial<import("../../types").BranchPR>) => ({
    id: "70",
    href: "https://github.com/x/y/pull/70",
    ...extra,
  });

  it("returns null when there is no PR", () => {
    expect(prColorState(mockEnrichedSession({ branchPRs: null }))).toBeNull();
  });

  it("returns null for background-agent PRs (no state) so they stay neutral", () => {
    const session = mockEnrichedSession({
      backgroundChildren: [
        { kind: "pr", id: "42", href: "https://github.com/x/y/pull/42" },
      ],
    });
    expect(prColorState(session)).toBeNull();
  });

  it("is red when CI is failing", () => {
    const session = mockEnrichedSession({
      branchPRs: [branchPR({ reviewDecision: null, ciStatus: "failing" })],
    });
    expect(prColorState(session)).toBe("red");
  });

  it("is red when changes were requested", () => {
    const session = mockEnrichedSession({
      branchPRs: [
        branchPR({ reviewDecision: "CHANGES_REQUESTED", ciStatus: "passing" }),
      ],
    });
    expect(prColorState(session)).toBe("red");
  });

  it("is green only on an explicit approval (strict)", () => {
    const session = mockEnrichedSession({
      branchPRs: [
        branchPR({ reviewDecision: "APPROVED", ciStatus: "passing" }),
      ],
    });
    expect(prColorState(session)).toBe("green");
  });

  it("lets failing CI override an approval (red wins over green)", () => {
    const session = mockEnrichedSession({
      branchPRs: [
        branchPR({ reviewDecision: "APPROVED", ciStatus: "failing" }),
      ],
    });
    expect(prColorState(session)).toBe("red");
  });

  it("is yellow for passing-but-unapproved (strict green never fires here)", () => {
    const session = mockEnrichedSession({
      branchPRs: [branchPR({ reviewDecision: null, ciStatus: "passing" })],
    });
    expect(prColorState(session)).toBe("yellow");
  });

  it("is yellow for pending CI and for no-CI repos", () => {
    expect(
      prColorState(
        mockEnrichedSession({
          branchPRs: [branchPR({ reviewDecision: null, ciStatus: "pending" })],
        }),
      ),
    ).toBe("yellow");
    expect(
      prColorState(
        mockEnrichedSession({
          branchPRs: [
            branchPR({ reviewDecision: "REVIEW_REQUIRED", ciStatus: "none" }),
          ],
        }),
      ),
    ).toBe("yellow");
  });

  it("folds multiple PRs to the worst color (red > yellow > green)", () => {
    const approved = branchPR({
      reviewDecision: "APPROVED",
      ciStatus: "passing",
    });
    const open = branchPR({
      id: "71",
      reviewDecision: null,
      ciStatus: "pending",
    });
    const failing = branchPR({
      id: "72",
      reviewDecision: null,
      ciStatus: "failing",
    });

    expect(
      prColorState(mockEnrichedSession({ branchPRs: [approved, failing] })),
    ).toBe("red");
    expect(
      prColorState(mockEnrichedSession({ branchPRs: [approved, open] })),
    ).toBe("yellow");
    expect(
      prColorState(mockEnrichedSession({ branchPRs: [approved, approved] })),
    ).toBe("green");
  });
});

const mockSubagent = (
  overrides: Partial<SubagentState> = {},
): SubagentState => ({
  agentId: "sub",
  status: "working",
  attentionType: null,
  pendingTool: null,
  lastActivityAt: null,
  startedAt: null,
  ...overrides,
});

describe("getAttentionLabel", () => {
  it("returns the pending tool name when present", () => {
    expect(
      getAttentionLabel(
        mockEnrichedSession({ pendingTool: "Bash(git status)" }),
      ),
    ).toBe("Bash(git status)");
  });

  it("returns Plan in plan mode", () => {
    expect(getAttentionLabel(mockEnrichedSession({ inPlanMode: true }))).toBe(
      "Plan",
    );
  });

  it("returns Permission / Question by attention type when waiting", () => {
    expect(
      getAttentionLabel(
        mockEnrichedSession({ status: "waiting", attentionType: "permission" }),
      ),
    ).toBe("Permission");
    expect(
      getAttentionLabel(
        mockEnrichedSession({ status: "waiting", attentionType: "question" }),
      ),
    ).toBe("Question");
  });

  it("returns null for an idle session with no signal", () => {
    expect(getAttentionLabel(mockEnrichedSession())).toBeNull();
  });
});

describe("subagentCountLabel", () => {
  it("counts live subagents when no tool/plan marker is up", () => {
    expect(
      subagentCountLabel(
        mockEnrichedSession({ subagents: [mockSubagent(), mockSubagent()] }),
      ),
    ).toBe("2 Agent");
  });

  it("is hidden while a pending tool or plan takes the slot", () => {
    expect(
      subagentCountLabel(
        mockEnrichedSession({
          pendingTool: "Edit",
          subagents: [mockSubagent()],
        }),
      ),
    ).toBeNull();
    expect(
      subagentCountLabel(
        mockEnrichedSession({ inPlanMode: true, subagents: [mockSubagent()] }),
      ),
    ).toBeNull();
  });

  it("is null with no subagents", () => {
    expect(subagentCountLabel(mockEnrichedSession())).toBeNull();
  });
});

describe("trailingLabelsWidth", () => {
  it("is 0 for an idle, label-less session", () => {
    expect(trailingLabelsWidth(mockEnrichedSession(), false)).toBe(0);
  });

  it("is the attention label width (capped) in the picker", () => {
    expect(
      trailingLabelsWidth(
        mockEnrichedSession({ status: "waiting", attentionType: "permission" }),
        false,
      ),
    ).toBe("Permission".length);
  });

  it("caps a long attention label at ATTENTION_LABEL_MAX", () => {
    const long = "Bash(git status --porcelain --untracked)";
    expect(
      trailingLabelsWidth(mockEnrichedSession({ pendingTool: long }), false),
    ).toBe(ATTENTION_LABEL_MAX);
  });

  it("reserves what a wide-glyph label draws, not its code units", () => {
    // The label renders through the column-true `truncateText`, so the
    // reserve has to agree: `Bash(検索)` is 8 code units but draws 10 columns,
    // and reserving 8 leaves the label overhanging whatever sits next to it.
    const s = mockEnrichedSession({ pendingTool: "Bash(検索)" });
    expect("Bash(検索)".length).toBe(8);
    expect(trailingLabelsWidth(s, false)).toBe(10);
    expect(trailingLabelsWidth(s, false)).toBeLessThanOrEqual(
      ATTENTION_LABEL_MAX,
    );
  });

  it("sums attention + subagent + the inter-label gap", () => {
    // pendingTool suppresses the subagent count, so use a waiting session with
    // subagents but no pending tool.
    const s = mockEnrichedSession({
      status: "waiting",
      attentionType: "question",
      subagents: [mockSubagent(), mockSubagent()],
    });
    // "Question"(8) + gap(1) + "2 Agent"(7) = 16
    expect(trailingLabelsWidth(s, false)).toBe(8 + 1 + 7);
  });

  it("collapses to a single '!' in the sidebar and hides the subagent count", () => {
    const s = mockEnrichedSession({
      status: "waiting",
      attentionType: "question",
      subagents: [mockSubagent()],
    });
    expect(trailingLabelsWidth(s, true)).toBe(1);
    expect(trailingLabelsWidth(mockEnrichedSession(), true)).toBe(0);
  });

  it("reserves the handoff badge, alone and beside the other labels", () => {
    const queued = { fromSessionId: "s9", queuedAt: "2024-01-15T12:00:00Z" };
    const alone = mockEnrichedSession({ pendingHandoff: queued });
    expect(trailingLabelsWidth(alone, false)).toBe(1);
    // The badge is the sidebar's one label that does not collapse away.
    expect(trailingLabelsWidth(alone, true)).toBe(1);

    const withLabels = mockEnrichedSession({
      status: "waiting",
      attentionType: "question",
      subagents: [mockSubagent(), mockSubagent()],
      pendingHandoff: queued,
    });
    // "Question"(8) + gap + "2 Agent"(7) + gap + badge(1)
    expect(trailingLabelsWidth(withLabels, false)).toBe(8 + 1 + 7 + 1 + 1);
    // Sidebar: "!"(1) + gap + badge(1), with no subagent count.
    expect(trailingLabelsWidth(withLabels, true)).toBe(3);
  });
});

describe("handoffBadge", () => {
  it("is the badge exactly when the row carries a pending handoff", () => {
    expect(handoffBadge(mockEnrichedSession())).toBeNull();
    expect(
      handoffBadge(
        mockEnrichedSession({
          pendingHandoff: {
            fromSessionId: "s9",
            queuedAt: "2024-01-15T12:00:00Z",
          },
        }),
      ),
    ).toBe(HANDOFF_BADGE);
  });

  it("draws in one column, which is what the reserve assumes", () => {
    expect(displayWidth(HANDOFF_BADGE)).toBe(1);
  });
});

describe("fitProjectCell", () => {
  const base = {
    prefix: "epilande/",
    dirname: "ccmux",
    branch: "main" as string | null,
    isWorktree: false,
  };

  it("renders everything unchanged when it fits", () => {
    const out = fitProjectCell(base, 40, 24);
    expect(out).toEqual({
      prefix: "epilande/",
      dirname: "ccmux",
      branchLabel: ":main",
    });
  });

  it("appends the worktree marker and caps the branch with an ellipsis", () => {
    const out = fitProjectCell(
      { ...base, branch: "feature/really-long-branch", isWorktree: true },
      60,
      8,
    );
    // 8-char cap: 7 chars + "…", then "+"
    expect(out.branchLabel).toBe(":feature…+");
  });

  it("shrinks the prefix with an ellipsis before touching the dirname", () => {
    // budget forces the prefix to give up chars; dirname + branch stay whole
    const out = fitProjectCell(base, 12, 24);
    expect(out.dirname).toBe("ccmux");
    expect(out.branchLabel).toBe(":main");
    expect(out.prefix.endsWith("…")).toBe(true);
    expect(cellWidth(out)).toBe(12);
  });

  it("drops the prefix entirely when under 2 usable chars remain", () => {
    // dirname(5) + branch(5) = 10 already fills the budget, no prefix room
    const out = fitProjectCell(base, 10, 24);
    expect(out.prefix).toBe("");
    expect(out.dirname).toBe("ccmux");
    expect(out.branchLabel).toBe(":main");
  });

  it("truncates the dirname with an ellipsis, keeping a floor", () => {
    const out = fitProjectCell(
      {
        prefix: "",
        dirname: "claude-toolkit",
        branch: null,
        isWorktree: false,
      },
      8,
      24,
    );
    expect(out.dirname.endsWith("…")).toBe(true);
    expect(out.dirname).not.toBe("claude-toolkit");
    // floor keeps it identifiable, never a negative slice
    expect(displayWidth(out.dirname)).toBeGreaterThanOrEqual(5);
  });

  it("never produces negative slices on a zero/negative budget", () => {
    const out = fitProjectCell(
      {
        prefix: "a/b/c/",
        dirname: "very-long-dirname",
        branch: "main",
        isWorktree: false,
      },
      0,
      24,
    );
    // Prefix collapses, dirname holds at its floor with an ellipsis (not a
    // raw mid-word clip), and no slice went negative.
    expect(out.prefix).toBe("");
    expect(out.dirname.endsWith("…")).toBe(true);
    expect(displayWidth(out.dirname)).toBeGreaterThanOrEqual(5);
  });

  it("keeps a short dirname whole even when the budget is exhausted", () => {
    const out = fitProjectCell(base, 0, 24);
    // "ccmux" already sits at the floor, so it is shown in full (no fake `…`).
    expect(out.dirname).toBe("ccmux");
    expect(out.prefix).toBe("");
  });

  it("spends width on the repo before the worktree name when the prefix is repo identity", () => {
    // `ccmux/` is which repo the worktree belongs to; the worktree's own name
    // is the part that can afford to lose characters. The default order
    // (asserted above) would have dropped the repo first.
    const out = fitProjectCell(
      {
        prefix: "ccmux/",
        dirname: "worktree-detection",
        branch: "main",
        isWorktree: true,
        repoPrefix: true,
      },
      20,
      24,
    );
    expect(out.prefix).toBe("ccmux/");
    expect(out.dirname.endsWith("…")).toBe(true);
    expect(out.branchLabel).toBe(":main+");
    expect(cellWidth(out)).toBeLessThanOrEqual(20);
  });

  it("takes the worktree name below the normal dirname floor to keep the repo", () => {
    // A plain path cell floors the dirname at 5 and would rather drop the
    // prefix; with repo identity in the prefix that trade is backwards.
    // No branch here: with one, the branch takes the cut instead (see
    // "never cuts both the path and the branch").
    const out = fitProjectCell(
      {
        prefix: "ccmux/",
        dirname: "parking",
        branch: null,
        isWorktree: true,
        repoPrefix: true,
      },
      10,
      8,
    );
    expect(out.prefix).toBe("ccmux/");
    expect(displayWidth(out.dirname)).toBeLessThan(5);
    expect(out.dirname.endsWith("…")).toBe(true);
    expect(cellWidth(out)).toBeLessThanOrEqual(10);
  });

  it("drops a repo prefix that no longer names the repo, giving the space back", () => {
    // Squeezed to `s…`, the prefix names nothing; the worktree name is the
    // only identity left, so it gets the chars and its normal floor back.
    const out = fitProjectCell(
      {
        prefix: "some-long-repo/",
        dirname: "worktree-detection",
        branch: null,
        isWorktree: true,
        repoPrefix: true,
      },
      6,
      24,
    );
    expect(out.prefix).toBe("");
    expect(out.dirname).toBe(
      fitProjectCell(
        {
          prefix: "",
          dirname: "worktree-detection",
          branch: null,
          isWorktree: true,
        },
        6,
        24,
      ).dirname,
    );
  });

  it("never renders a truncated repo, which would name no repo and eat the `/`", () => {
    // The 80-column repro from the review: sizing a truncated prefix against
    // a floored worktree name and then re-floating that name made the two
    // steps disagree, so the cell rendered `claude-t…work…` - 14 chars in a
    // 13-char budget, no separator, overflowing the neighbouring column.
    const out = fitProjectCell(
      {
        prefix: "claude-toolkit/",
        dirname: "worktree-detection",
        branch: null,
        isWorktree: true,
        repoPrefix: true,
      },
      13,
      24,
    );
    expect(out).toEqual({
      prefix: "",
      dirname: "worktree-det…",
      branchLabel: "",
    });
  });

  it("keeps the `/` separator whenever both segments render", () => {
    // A rendered repo is always the whole prefix, so the separator it ends
    // with can never be the character truncation ate.
    for (let budget = 4; budget <= 60; budget++) {
      const out = fitProjectCell(
        {
          prefix: "claude-toolkit/",
          dirname: "worktree-detection",
          branch: "fix/worktree-detection",
          isWorktree: true,
          repoPrefix: true,
        },
        budget,
        24,
      );
      if (out.prefix) {
        expect(out.prefix).toBe("claude-toolkit/");
      }
    }
  });

  it("stays within budget at every width, for repo names long and short", () => {
    const shapes = [
      { prefix: "claude-toolkit/", dirname: "worktree-detection" },
      { prefix: "some-really-long-repo-name/", dirname: "wt" },
      { prefix: "ccmux/", dirname: "parking" },
    ];
    for (const shape of shapes) {
      for (const branch of [null, "main", "fix/worktree-detection"]) {
        // Below the dirname floor no rendering can fit by construction (a
        // pre-existing, documented trade: the last identifiable segment
        // survives a budget that can't hold it), so the sweep starts there.
        for (let budget = 5; budget <= 60; budget++) {
          const out = fitProjectCell(
            { ...shape, branch, isWorktree: true, repoPrefix: true },
            budget,
            24,
          );
          const width = cellWidth(out);
          expect(width).toBeLessThanOrEqual(budget);
        }
      }
    }
  });

  it("never renders less as the cell grows", () => {
    // The regressed shapes rendered *fewer* characters at a wider budget,
    // which is how the mismatch surfaced as flicker across breakpoints.
    const shapes = [
      { prefix: "claude-toolkit/", dirname: "worktree-detection" },
      { prefix: "some-really-long-repo-name/", dirname: "wt" },
    ];
    for (const shape of shapes) {
      for (const branch of [null, "fix/worktree-detection"]) {
        let previous = 0;
        for (let budget = 5; budget <= 60; budget++) {
          const out = fitProjectCell(
            { ...shape, branch, isWorktree: true, repoPrefix: true },
            budget,
            24,
          );
          const width = cellWidth(out);
          expect(width).toBeGreaterThanOrEqual(previous);
          previous = width;
        }
      }
    }
  });

  it("never buys the repo by making the branch disappear", () => {
    // The repo starts fitting as the cell grows. If it could pay for itself
    // with the whole branch label, the branch would blink out exactly as the
    // terminal WIDENS into that band - which is what the reviewer saw at 80
    // columns (repo back, branch gone) versus 70 (branch back, repo gone).
    for (let budget = 5; budget <= 60; budget++) {
      const out = fitProjectCell(
        {
          prefix: "claude-toolkit/",
          dirname: "worktree-detection",
          branch: "fix/worktree-detection",
          isWorktree: true,
          repoPrefix: true,
        },
        budget,
        24,
      );
      if (out.prefix) expect(out.branchLabel).not.toBe("");
    }
  });

  it("never drops a branch it showed at a narrower cell", () => {
    // Where the repo's reserve first cuts the branch, the path is cut too,
    // and the one-mark rule used to settle that by dropping the branch: it
    // showed at 14 (`workt…:fix-me+`), vanished at 15-18, and came back at 19.
    const shapes = [
      { prefix: "project/", dirname: "worktree-super-long", branch: "fix-me" },
      {
        prefix: "claude-toolkit/",
        dirname: "worktree-super-long",
        branch: "fix-me",
      },
      { prefix: "ccmux/", dirname: "parking", branch: "fix/a" },
      // Longer than the cap, so only ever shown cut, beside a whole name.
      {
        prefix: "project/",
        dirname: "worktree-super-long",
        branch: "feat/sidebar-parking-renderer",
      },
    ];
    for (const shape of shapes) {
      let shown = false;
      for (let budget = 8; budget <= 50; budget++) {
        const out = fitProjectCell(
          { ...shape, isWorktree: true, repoPrefix: true },
          budget,
          8,
        );
        if (shown)
          expect([shape.prefix, budget, out.branchLabel]).not.toEqual([
            shape.prefix,
            budget,
            "",
          ]);
        shown ||= out.branchLabel !== "";
        expect(cellWidth(out)).toBeLessThanOrEqual(budget);
      }
      expect(shown).toBe(true);
    }
    expect(
      fitProjectCell(
        { ...shapes[0]!, isWorktree: true, repoPrefix: true },
        15,
        8,
      ),
    ).toEqual({ prefix: "", dirname: "worktr…", branchLabel: ":fix-me+" });
  });

  it("makes the branch yield before the worktree row loses its identity", () => {
    // A long branch used to spell itself out to `maxBranchLen` while the repo
    // dropped and the worktree name fell to a stub, which is backwards for a
    // row whose job is saying which tree it is.
    const out = fitProjectCell(
      {
        prefix: "ccmux/",
        dirname: "parking",
        branch: "feat/sidebar-parking",
        isWorktree: true,
        repoPrefix: true,
      },
      25,
      24,
    );
    expect(out.prefix).toBe("ccmux/");
    // One mark: the identity stays whole and only the branch is cut.
    expect(out.dirname).toBe("parking");
    expect(out.branchLabel).toBe(":feat/side…+");
    expect(cellWidth(out)).toBeLessThanOrEqual(25);
  });

  it("leaves a branch-less cell without a stray colon", () => {
    const out = fitProjectCell(
      { prefix: "", dirname: "app", branch: null, isWorktree: false },
      20,
      24,
    );
    expect(out.branchLabel).toBe("");
  });

  it("keeps the branch whole while the path context and dirname yield", () => {
    // The design order on a plain path cell: prefix, then dirname, then
    // the branch as a last resort. One mark, on the dirname.
    const out = fitProjectCell(
      {
        prefix: "epilande/",
        dirname: "claude-toolkit",
        branch: "feature-x",
        isWorktree: false,
      },
      20,
      24,
    );
    expect(out.prefix).toBe("");
    expect(out.dirname).toBe("claude-to…");
    expect(out.branchLabel).toBe(":feature-x");
    expect(cellWidth(out)).toBeLessThanOrEqual(20);
  });

  it("never cuts both the path and the branch", () => {
    // At 12 the dirname cannot stay whole beside any branch label, so the
    // branch drops rather than leaving `claude…:featu…`.
    const out = fitProjectCell(
      {
        prefix: "epilande/",
        dirname: "claude-toolkit",
        branch: "feature-x",
        isWorktree: false,
      },
      12,
      24,
    );
    expect(out).toEqual({
      prefix: "",
      dirname: "claude-tool…",
      branchLabel: "",
    });
    for (let budget = 4; budget <= 70; budget++)
      for (const repoPrefix of [false, true]) {
        const cell = fitProjectCell(
          {
            prefix: repoPrefix ? "claude-toolkit/" : "epilande/",
            dirname: "worktree-detection",
            branch: "fix/worktree-detection",
            isWorktree: true,
            repoPrefix,
          },
          budget,
          24,
        );
        const text = cell.prefix + cell.dirname + cell.branchLabel;
        expect([budget, (text.match(/…|~/g) ?? []).length]).toEqual([
          budget,
          Math.min(1, (text.match(/…|~/g) ?? []).length),
        ]);
      }
  });
});

describe("fitProjectCell with wide glyphs", () => {
  const CJK = "プロジェクト"; // 6 chars, 12 columns
  const FAMILY = "👨‍👩‍👧‍👦"; // 11 code units, 2 columns

  it("truncates a CJK dirname by the columns it draws", () => {
    // 12 columns of dirname in an 8-column cell. A code-unit budget saw 6 and
    // let all six characters through, drawing 12 columns into 8.
    const out = fitProjectCell(
      { prefix: "", dirname: CJK, branch: null, isWorktree: false },
      8,
      24,
    );
    expect(out.dirname).toBe("プロジ…");
    expect(cellWidth(out)).toBeLessThanOrEqual(8);
  });

  it("keeps the issue's CJK worktree case inside its cell", () => {
    // The regression the issue reports: budget 8 rendered `プロ…` plus `:ma~+`
    // at 10 columns, because the code-unit gate freed room for a branch label
    // the cell could not actually pay for.
    const out = fitProjectCell(
      { prefix: "", dirname: CJK, branch: "main", isWorktree: true },
      8,
      24,
    );
    expect(cellWidth(out)).toBeLessThanOrEqual(8);
  });

  it("truncates an emoji dirname by columns, keeping the emoji whole", () => {
    const dirname = "docs-📚"; // 7 columns, 8 code units
    const fits = fitProjectCell(
      { prefix: "", dirname, branch: null, isWorktree: false },
      7,
      24,
    );
    expect(fits.dirname).toBe(dirname);

    const tight = fitProjectCell(
      { prefix: "", dirname, branch: null, isWorktree: false },
      6,
      24,
    );
    // The emoji needs two columns and only one is left, so it is dropped
    // whole rather than sliced into a lone surrogate.
    expect(tight.dirname).toBe("docs-…");
    expect(cellWidth(tight)).toBeLessThanOrEqual(6);
  });

  it("truncates an emoji prefix by columns", () => {
    const out = fitProjectCell(
      { prefix: "📚docs/", dirname: "ccmux", branch: null, isWorktree: false },
      10,
      24,
    );
    expect(out.prefix).toBe("📚do…");
    expect(out.dirname).toBe("ccmux");
    expect(cellWidth(out)).toBe(10);
  });

  it("caps an emoji branch at maxBranchLen columns", () => {
    // Six rockets are 12 columns; the 8-column cap keeps three plus the `…`.
    const out = fitProjectCell(
      { prefix: "", dirname: "app", branch: "🚀🚀🚀🚀🚀🚀", isWorktree: false },
      40,
      8,
    );
    expect(out.branchLabel).toBe(":🚀🚀🚀…");
    expect(displayWidth(out.branchLabel)).toBeLessThanOrEqual(8 + 1);
  });

  it("drops a branch label whose body cannot hold one wide grapheme", () => {
    // One usable column, and every grapheme of this branch needs two: the
    // body comes back empty, and `:~` (or `:~+`) would name no branch while
    // still charging the row two columns it would rather spend on identity.
    const out = fitProjectCell(
      {
        prefix: "epilande/",
        dirname: "ccm",
        branch: "日本語ブランチ",
        isWorktree: true,
        repoPrefix: true,
      },
      16,
      8,
    );
    expect(out.branchLabel).toBe("");
    expect(out.prefix).toBe("epilande/");
    expect(cellWidth(out)).toBeLessThanOrEqual(16);
  });

  it("never emits a content-free branch label at any budget", () => {
    for (const branch of ["日本語ブランチ", "🚀🚀🚀-go", `${FAMILY}x`]) {
      for (const isWorktree of [false, true]) {
        for (let budget = 0; budget <= 40; budget++) {
          const out = fitProjectCell(
            {
              prefix: "epilande/",
              dirname: "ccm",
              branch,
              isWorktree,
              repoPrefix: true,
            },
            budget,
            8,
          );
          expect(out.branchLabel).not.toMatch(/^:~\+?$/);
        }
      }
    }
  });

  it("shortens an emoji branch on clusters, never mid-pair", () => {
    const out = fitProjectCell(
      {
        prefix: "",
        dirname: "app",
        branch: "🚀🚀🚀🚀-launch",
        isWorktree: true,
      },
      12,
      24,
    );
    expect(out.branchLabel).toBe(":🚀🚀🚀…+");
    expect(cellWidth(out)).toBeLessThanOrEqual(12);
  });

  it("never splits a ZWJ sequence in the dirname", () => {
    const out = fitProjectCell(
      {
        prefix: "",
        dirname: `${FAMILY}-team`,
        branch: null,
        isWorktree: false,
      },
      5,
      24,
    );
    // Either the whole family renders or none of it does; a code-unit slice
    // would have left a bare 👨 (or half of one) behind.
    expect(out.dirname).toBe(`${FAMILY}-t…`);
    expect(cellWidth(out)).toBeLessThanOrEqual(5);
  });

  it("reserves a wide repo prefix at its drawn width", () => {
    const out = fitProjectCell(
      {
        prefix: "📚repo/",
        dirname: CJK,
        branch: "main",
        isWorktree: true,
        repoPrefix: true,
      },
      20,
      24,
    );
    expect(out.prefix).toBe("📚repo/");
    expect(out.branchLabel).toBe(":main+");
    expect(cellWidth(out)).toBeLessThanOrEqual(20);
  });

  it("stays inside its budget across a wide-glyph sweep", () => {
    // Every prefix x dirname x branch x budget combination of mixed ASCII,
    // emoji, ZWJ and CJK content: the rendered cell fits, and no output holds
    // a lone surrogate (the `�` a code-unit slice through an astral character
    // leaves). The sweep starts at the dirname floor, below which nothing can
    // fit by construction (the same documented trade the ASCII sweep skips).
    const prefixes = ["", "epilande/", "📚docs/", `${FAMILY}team/`, "プロ/"];
    const dirnames = ["ccmux", "docs-📚", FAMILY, CJK, "emoji-🎉-dir"];
    const branches = [null, "main", "feat/🚀-launch", "機能/ブランチ"];
    let checked = 0;
    for (const prefix of prefixes) {
      for (const dirname of dirnames) {
        for (const branch of branches) {
          for (const repoPrefix of [false, true]) {
            for (let budget = 5; budget <= 30; budget++) {
              const out = fitProjectCell(
                { prefix, dirname, branch, isWorktree: true, repoPrefix },
                budget,
                12,
              );
              expect(cellWidth(out)).toBeLessThanOrEqual(budget);
              expect(
                hasLoneSurrogate(out.prefix + out.dirname + out.branchLabel),
              ).toBe(false);
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });
});

describe("hasFieldData(summary)", () => {
  const withSummary = mockEnrichedSession({
    agentType: "claude",
    paneTitle: "✳ Add dark mode toggle",
    summary: "Add dark mode toggle",
    lastPrompt: "commit and push",
  });
  const fallback = mockEnrichedSession({
    agentType: "codex",
    paneTitle: "probe-codex-x7",
    summary: null,
    lastPrompt: "commit and push",
  });
  const neither = mockEnrichedSession({
    agentType: "codex",
    paneTitle: "probe-codex-x7",
    summary: null,
    lastPrompt: null,
  });

  it("has data when the agent wrote a summary", () => {
    expect(hasFieldData(withSummary, "summary")).toBe(true);
  });

  it("has data when it falls back to a prompt", () => {
    expect(hasFieldData(fallback, "summary")).toBe(true);
  });

  it("has no data when there is neither a summary nor a prompt", () => {
    expect(hasFieldData(neither, "summary")).toBe(false);
  });

  it("falls back to the prompt when the daemon ships no field at all", () => {
    // A picker on this build can briefly talk to a daemon that predates
    // `summary` (the machine-wide daemon runs whatever was linked until it
    // auto-restarts). `undefined` there means the row has no summary, not
    // that it has one worth a cell.
    const legacy = mockEnrichedSession({
      agentType: "claude",
      paneTitle: "✳ Add dark mode toggle",
      lastPrompt: "commit and push",
    });
    delete (legacy as { summary?: string | null }).summary;
    expect(legacy.summary).toBeUndefined();
    expect(hasFieldData(legacy, "summary")).toBe(true);

    const legacyNoPrompt = mockEnrichedSession({
      agentType: "claude",
      lastPrompt: null,
    });
    delete (legacyNoPrompt as { summary?: string | null }).summary;
    expect(hasFieldData(legacyNoPrompt, "summary")).toBe(false);
  });

  it("reads the shipped field, never the raw title", () => {
    // The daemon owns the per-agent rule (`summaryFromPaneTitle`); a client
    // that re-derived it could disagree with the broadcast that carried it.
    const shipped = mockEnrichedSession({
      agentType: "codex",
      paneTitle: "✳ Looks like a claude title",
      summary: null,
      lastPrompt: null,
    });
    expect(hasFieldData(shipped, "summary")).toBe(false);
  });
});

/**
 * The wrapped prompt block's yield rule is a LAYOUT decision, made per row by
 * SessionList: a row whose cell could only repeat the block loses the cell
 * (`withoutFlexText`), a row with a real summary keeps it (`withoutPrompt`).
 * Row 2 then collapses or not on the layout it was handed, with no separate
 * flag for the two to disagree about.
 */
describe("withoutFlexText", () => {
  const cols = () =>
    resolveColumns(120, {
      row1: { left: ["index", "status", "project"], right: ["pane"] },
      row2: { left: ["summary"], right: ["pr"] },
    });

  it("drops both flexible text cells, keeping the rest of each row", () => {
    const stripped = withoutFlexText(
      resolveColumns(120, {
        row1: { left: ["index", "prompt", "project"] },
        row2: { left: ["summary"], right: ["pr"] },
      }),
    );
    expect(stripped.row1.left.map((e) => e.field)).toEqual([
      "index",
      "project",
    ]);
    expect(stripped.row2.left).toEqual([]);
    expect(stripped.row2.right.map((e) => e.field)).toEqual(["pr"]);
  });

  it("collapses row 2 for a session whose cell would repeat the block", () => {
    const fallback = mockEnrichedSession({
      agentType: "codex",
      summary: null,
      lastPrompt: "commit and push",
    });
    expect(rowHasContent(fallback, cols().row2)).toBe(true);
    expect(rowHasContent(fallback, withoutFlexText(cols()).row2)).toBe(false);
  });

  it("keeps row 2 for a session whose agent wrote a summary", () => {
    const withSummary = mockEnrichedSession({
      agentType: "claude",
      summary: "Add dark mode toggle",
      lastPrompt: "commit and push",
    });
    expect(rowHasContent(withSummary, withoutPrompt(cols()).row2)).toBe(true);
  });
});

describe("stripPrompt with the summary cell", () => {
  it("drops a row-1 summary too, since it falls back to the prompt", () => {
    // `promptDisplay: "off"` means no prompt anywhere; a summary cell left
    // behind would keep showing the very text the toggle turned off.
    const stripped = stripPrompt(
      resolveColumns(120, {
        row1: { left: ["index", "status", "project", "summary"] },
      }),
    );
    expect(stripped.row1.left.map((e) => e.field)).toEqual([
      "index",
      "status",
      "project",
    ]);
    expect(stripped.row2).toEqual({ left: [], right: [] });
  });
});

describe("columnHeaderCells", () => {
  const inline = (width: number, user?: Parameters<typeof resolveColumns>[1]) =>
    applyPromptDisplay(resolveColumns(width, user), "inline", false).row1;

  it("labels the default picker layout's anchored cells at a wide width", () => {
    const cells = columnHeaderCells(inline(160));
    expect(cells.left.map((c) => [c.field, c.text, c.width])).toEqual([
      ["index", "", 1],
      ["status", "status", 9],
      ["project", "project", 0],
    ]);
    expect(cells.right.map((c) => [c.field, c.text, c.width])).toEqual([
      ["agent", "agent", 8],
      ["version", "version", 10],
      ["pane", "pane", 12],
      ["time", "age", 4],
    ]);
  });

  it("stops the left side at the first intrinsic-width cell", () => {
    // Inline mode puts the summary after `project`; it has no fixed start,
    // so it gets no label.
    const fields = columnHeaderCells(inline(160)).left.map((c) => c.field);
    expect(fields).not.toContain("summary");
  });

  it("labels the pr column once the list has sized it", () => {
    // Unsized, the inline `pr` is intrinsic-width and ends the right walk.
    expect(columnHeaderCells(inline(160)).right.map((c) => c.field)).toEqual([
      "agent",
      "version",
      "pane",
      "time",
    ]);
    const sized = sizePrColumn(
      applyPromptDisplay(resolveColumns(160), "inline", false),
      4,
    );
    expect(
      columnHeaderCells(sized.row1).right.map((c) => [
        c.field,
        c.text,
        c.width,
      ]),
    ).toEqual([
      ["pr", "pr", 4],
      ["agent", "agent", 8],
      ["version", "version", 10],
      ["pane", "pane", 12],
      ["time", "age", 4],
    ]);
  });

  it("lets a label too wide for its cell borrow the next cell's unused width", () => {
    // At `sm` the agent cell is the 2-column short code. "agent" takes five
    // header columns starting on the agent column, and the pane cell (12
    // wide, its label 4) gives the same three up, so every label after it
    // stays where it was.
    const sm = columnHeaderCells(inline(60));
    const agent = sm.right.find((c) => c.field === "agent");
    expect(agent).toEqual({ field: "agent", text: "agent", width: 2, span: 5 });
    const pane = sm.right.find((c) => c.field === "pane");
    expect(pane).toEqual({ field: "pane", text: "pane", width: 12, span: 9 });
  });

  it("blanks a label that would not fit and has no neighbor to borrow from", () => {
    // Last on the right: nothing after it to lend columns.
    const last = columnHeaderCells(
      inline(60, { row1: { right: [{ field: "agent", mode: "short" }] } }),
    );
    expect(last.right).toEqual([{ field: "agent", text: "", width: 2 }]);
    // A neighbor whose own label fills it cannot lend either.
    const tight = columnHeaderCells(
      inline(60, {
        row1: { right: [{ field: "agent", mode: "short" }, "time"] },
      }),
    );
    expect(tight.right[0]).toEqual({ field: "agent", text: "", width: 2 });
  });

  it("fits left-side labels to their own cells", () => {
    // The short status cell is exactly 6 wide, which "status" fills.
    const sm = columnHeaderCells(inline(60));
    const status = sm.left.find((c) => c.field === "status");
    expect(status).toEqual({ field: "status", text: "status", width: 6 });
    // Icon-only status at `xs` is one column: blank, since the cell after
    // it is the flexible project, whose label has a fixed start to keep.
    const xs = columnHeaderCells(inline(40));
    expect(xs.left.find((c) => c.field === "status")?.text).toBe("");
  });

  it("sizes the status label to the cell the icon style draws", () => {
    // An emoji glyph is two columns, so the status cell is one wider than
    // under the default dot style, and the label has to follow it.
    const status = (style?: "dot" | "emoji") =>
      columnHeaderCells(inline(160), style).left.find(
        (c) => c.field === "status",
      );
    expect(status()?.width).toBe(9);
    expect(status("dot")?.width).toBe(9);
    expect(status("emoji")?.width).toBe(10);
  });

  it("labels only the fixed-width suffix of a custom right side", () => {
    const row = inline(160, { row1: { right: ["pr", "time"] } });
    const cells = columnHeaderCells(row);
    expect(cells.right.map((c) => c.field)).toEqual(["time"]);
  });

  it("labels nothing on the right when its last cell is intrinsic-width", () => {
    const row = inline(160, {
      row1: { right: ["agent", "prompt"] },
      row2: { left: [] },
    });
    expect(columnHeaderCells(row).right).toEqual([]);
  });

  it("follows a reordered right side", () => {
    const row = inline(160, { row1: { right: ["time", "agent"] } });
    expect(columnHeaderCells(row).right.map((c) => c.text)).toEqual([
      "age",
      "agent",
    ]);
  });

  it("labels a flexible first cell at its fixed start", () => {
    const row = inline(160, { row1: { left: ["summary"] } });
    expect(columnHeaderCells(row).left).toEqual([
      { field: "summary", text: "summary", width: 0 },
    ]);
  });

  it("reports whether any label survived", () => {
    expect(hasHeaderLabels(columnHeaderCells(inline(160)))).toBe(true);
    const bare = inline(160, {
      row1: { left: ["index"], right: ["prompt"] },
      row2: { left: [], right: [] },
    });
    expect(hasHeaderLabels(columnHeaderCells(bare))).toBe(false);
  });
});

describe("showColumnHeader", () => {
  it("auto draws it in every grouping, as always does", () => {
    expect(showColumnHeader("auto")).toBe(true);
    expect(showColumnHeader(undefined)).toBe(true);
    expect(showColumnHeader("always")).toBe(true);
  });

  it("never turns it off", () => {
    expect(showColumnHeader("never")).toBe(false);
  });
});

describe("labelsToolCell", () => {
  const row1 = sizePrColumn(
    applyPromptDisplay(resolveColumns(160), "inline", false),
    4,
  ).row1;
  const waiting = mockEnrichedSession({
    status: "waiting",
    attentionType: "permission",
    pendingTool: "Bash",
  });
  const idle = mockEnrichedSession({ status: "idle" });

  it("labels the tool cell while some row draws one", () => {
    expect(labelsToolCell(row1, columnHeaderCells(row1), [idle, waiting])).toBe(
      true,
    );
    expect(labelsToolCell(row1, columnHeaderCells(row1), [idle])).toBe(false);
  });

  it("leaves it unlabeled when a drifting right-side cell unanchors it", () => {
    // The unsized `pr` is intrinsic-width, so the tool cell's end drifts.
    const drifting = applyPromptDisplay(
      resolveColumns(160),
      "inline",
      false,
    ).row1;
    expect(
      labelsToolCell(drifting, columnHeaderCells(drifting), [waiting]),
    ).toBe(false);
  });
});

describe("sizePrColumn", () => {
  const inline = () => applyPromptDisplay(resolveColumns(160), "inline", false);
  const withPRs = (...ids: string[]) =>
    mockEnrichedSession({
      branchPRs: ids.map((id) => ({
        id,
        href: `https://github.com/o/r/pull/${id}`,
      })),
    });

  it("sizes the column to the widest badge in the list", () => {
    const sessions = [withPRs("7"), withPRs("206"), withPRs()];
    expect(prColumnWidth(sessions, "short")).toBe(4);
    const sized = sizePrColumn(inline(), 4);
    expect(sized.row1.right[0]).toEqual({
      field: "pr",
      mode: "short",
      width: 4,
    });
    expect(entryRightWidth(sized.row1.right[0]!)).toBe(4);
  });

  it("counts the stale marker and caps a long run of PRs", () => {
    expect(
      prColumnWidth(
        [
          mockEnrichedSession({
            branchPRs: [{ id: "7", href: "h", stale: true }],
          }),
        ],
        "short",
      ),
    ).toBe(4);
    expect(
      prColumnWidth([withPRs("1001", "1002", "1003", "1004")], "short"),
    ).toBe(PR_COLUMN_MAX);
  });

  it("drops the cell when no row has a PR, rather than reserving a blank column", () => {
    expect(prColumnWidth([withPRs(), withPRs()], "short")).toBe(0);
    const sized = sizePrColumn(inline(), 0);
    expect(sized.row1.right.map((e) => e.field)).toEqual([
      "agent",
      "version",
      "pane",
      "time",
    ]);
  });

  it("leaves a layout with no right-side pr alone", () => {
    const resolved = resolveColumns(160);
    expect(sizePrColumn(resolved, 4)).toBe(resolved);
  });
});

describe("windowColumnWidth", () => {
  const withTarget = (tmuxTarget: string | null) =>
    mockEnrichedSession({ tmuxTarget });

  it("stays at 3 columns while every index is below 100", () => {
    expect(windowColumnWidth([])).toBe(3);
    expect(
      windowColumnWidth([withTarget("dev:0.0"), withTarget("dev:99.0")]),
    ).toBe(3);
    expect(windowColumnWidth([withTarget(null)])).toBe(3);
  });

  it("widens to 4 columns for a 3-digit index", () => {
    expect(
      windowColumnWidth([withTarget("dev:2.0"), withTarget("dev:100.0")]),
    ).toBe(4);
  });

  it("widens past 4 columns for an index over 999", () => {
    // `:1234` is 5 columns. Capping at 4 put it in a four-column cell,
    // so the complete index could not fit.
    expect(windowColumnWidth([withTarget("dev:1234.0")])).toBe(5);
    expect(
      windowColumnWidth([withTarget("dev:2.0"), withTarget("dev:12345.0")]),
    ).toBe(6);
  });
});

describe("sizeWindowColumn", () => {
  // Explicit columns: `window` is opt-in, not a sidebar default, so these
  // tests pin the sizing function, not the defaults.
  const withWindow: import("../../lib/preferences").ColumnsConfig = {
    row1: { left: ["index", "window", "status", "project"] },
  };

  it("pins the window entry width wherever the field is placed", () => {
    const cols = resolveSidebarColumns(40, withWindow);
    const sized = sizeWindowColumn(cols, 3);
    expect(sized.row1.left[1]).toEqual({
      field: "window",
      width: 3,
    });
    expect(entryRightWidth(sized.row1.left[1]!)).toBe(3);
    expect(sized.row1.left[0]).toEqual({ field: "index" });
  });

  it("leaves a layout with no window entry alone", () => {
    const cols = resolveColumns(160);
    expect(sizeWindowColumn(cols, 3)).toBe(cols);
  });

  it("keeps a width already set on the window entry", () => {
    const cols = resolveSidebarColumns(40, withWindow);
    const configured = {
      ...cols,
      row1: {
        ...cols.row1,
        left: cols.row1.left.map((e) =>
          e.field === "window" ? { ...e, width: 4 } : e,
        ),
      },
    };
    const sized = sizeWindowColumn(configured, 3);
    expect(sized.row1.left[1]).toEqual({
      field: "window",
      width: 4,
    });
  });
});
