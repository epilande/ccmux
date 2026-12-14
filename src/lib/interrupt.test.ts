import { describe, expect, it } from "bun:test";
import {
  interruptKeySequence,
  paneFooter,
  parseInterruptSpec,
} from "./interrupt";

/** Claude's footer while working, with vim mode on and in INSERT. */
const CLAUDE_INSERT_FOOTER = [
  "The essay so far...",
  "",
  "──────────────",
  "❯ ",
  "──────────────",
  "  main* │ Sonnet │ $0.10",
  "  -- INSERT -- ⏵⏵ auto mode on (shift+tab to cycle)",
  "",
  "",
].join("\n");

const CLAUDE_SPEC = {
  keys: ["Escape"],
  prelude: { whenPaneShows: "-- INSERT --", keys: ["Escape"] },
};

describe("interruptKeySequence", () => {
  it("sends the keys alone without a prelude", () => {
    expect(interruptKeySequence({ keys: ["Escape", "Escape"] }, "")).toEqual([
      "Escape",
      "Escape",
    ]);
  });

  it("sends the prelude first when the footer shows its marker", () => {
    expect(interruptKeySequence(CLAUDE_SPEC, CLAUDE_INSERT_FOOTER)).toEqual([
      "Escape",
      "Escape",
    ]);
  });

  it("matches the marker case-insensitively", () => {
    expect(
      interruptKeySequence(CLAUDE_SPEC, "  -- insert -- auto mode"),
    ).toHaveLength(2);
  });

  it("skips the prelude when the footer does not show it", () => {
    const normalMode = CLAUDE_INSERT_FOOTER.replace(
      "-- INSERT -- ",
      "",
    ).concat(" · esc to interrupt");
    expect(interruptKeySequence(CLAUDE_SPEC, normalMode)).toEqual(["Escape"]);
  });

  it("skips the prelude when the capture failed", () => {
    expect(interruptKeySequence(CLAUDE_SPEC, "")).toEqual(["Escape"]);
  });

  it("looks only at the footer, not at conversation text that quotes the marker", () => {
    const quoted = [
      "Vim shows -- INSERT -- in its status line.",
      ...Array.from({ length: 8 }, (_, i) => `line ${i}`),
      "  ⏵⏵ auto mode on · esc to interrupt",
    ].join("\n");
    expect(interruptKeySequence(CLAUDE_SPEC, quoted)).toEqual(["Escape"]);
  });

  // The review case: the last answer quotes the marker on the line right
  // above Claude's composer, inside any fixed bottom-of-pane window, while
  // vim is in NORMAL. Only the footer under the composer counts.
  it("ignores the marker quoted just above a NORMAL-mode composer", () => {
    const normalWithQuote = [
      "● Vim marks the mode in its status line:",
      "  -- INSERT --",
      "─".repeat(80),
      "❯ ",
      "─".repeat(80),
      "  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt",
    ].join("\n");
    expect(interruptKeySequence(CLAUDE_SPEC, normalWithQuote)).toEqual([
      "Escape",
    ]);
  });

  it("finds the marker under the composer's bottom rule", () => {
    const insert = [
      "● Vim marks the mode in its status line:",
      "─".repeat(80),
      "❯ ",
      "─".repeat(80),
      "  -- INSERT -- ⏵⏵ auto mode on (shift+tab to cycle)",
    ].join("\n");
    expect(interruptKeySequence(CLAUDE_SPEC, insert)).toEqual([
      "Escape",
      "Escape",
    ]);
  });

  it("reads only the last line when the capture has no rule", () => {
    expect(
      interruptKeySequence(CLAUDE_SPEC, "  -- INSERT --\nsome later output"),
    ).toEqual(["Escape"]);
  });

  it("returns a copy, so a caller cannot edit the agent's spec", () => {
    const spec = { keys: ["Escape"] };
    interruptKeySequence(spec, "").push("Enter");
    expect(spec.keys).toEqual(["Escape"]);
  });
});

describe("paneFooter", () => {
  const EDGE = "  ╹" + "▀".repeat(60);

  it("finds OpenCode's composer edge with its sidebar's text on the same row", () => {
    // Past 120 columns OpenCode's sidebar can wrap a long cwd:branch onto
    // the edge's own row.
    const screen = [
      "     ────────────────",
      "     Press esc interrupt to stop a long run.",
      "  ┃  Build · DeepSeek OpenCode          wrap:feature/a-long-branch-",
      `${EDGE}    for-the-sidebar-check`,
      "   /tmp/a-long-cwd   8.9K (4%) ctrl+p commands",
      "   wrap                                • OpenCode 1.19.6",
    ].join("\n");
    expect(paneFooter(screen)).toBe(
      "   /tmp/a-long-cwd   8.9k (4%) ctrl+p commands\n   wrap                                • opencode 1.19.6",
    );
  });

  it("still finds the edge alone on its row", () => {
    expect(paneFooter(`  ┃  prompt\n${EDGE}\n  ⬝⬝⬝ esc interrupt`)).toBe(
      "  ⬝⬝⬝ esc interrupt",
    );
  });

  it("does not take a dash rule with text after it for the composer border", () => {
    // An answer's own `────` beside OpenCode's sidebar is a body line: with
    // no composer edge in the capture, the footer is the last line, not the
    // quote under that rule.
    expect(
      paneFooter(
        "     ────────────────         Context\n     Press esc interrupt to stop.\n  ctrl+p commands",
      ),
    ).toBe("  ctrl+p commands");
    // Nor a `▀` run that does not start with OpenCode's `╹`.
    expect(
      paneFooter(
        `  ${"▀".repeat(20)}   sidebar\n     Press esc interrupt to stop.\n  ctrl+p commands`,
      ),
    ).toBe("  ctrl+p commands");
  });
});

describe("parseInterruptSpec", () => {
  it("accepts tmux key names", () => {
    expect(
      parseInterruptSpec({ keys: ["Escape", "C-c", "M-Enter", "q"] }, "f"),
    ).toEqual({ keys: ["Escape", "C-c", "M-Enter", "q"] });
  });

  it("accepts a prelude", () => {
    expect(
      parseInterruptSpec(
        { keys: ["Escape"], prelude: { whenPaneShows: "-- INSERT --", keys: ["Escape"] } },
        "f",
      ),
    ).toEqual(CLAUDE_SPEC);
  });

  it.each([
    [null],
    ["Escape"],
    [{}],
    [{ keys: [] }],
    [{ keys: ["Escape key"] }],
    [{ keys: ["hello"] }],
    [{ keys: ["Esc"] }],
    [{ keys: ["-t"] }],
    [{ keys: [1] }],
  ])("refuses %p", (config) => {
    expect(() => parseInterruptSpec(config, "agents.x.interrupt")).toThrow(
      /agents\.x\.interrupt/,
    );
  });

  it("refuses a prelude without a marker or keys", () => {
    expect(() =>
      parseInterruptSpec(
        { keys: ["Escape"], prelude: { whenPaneShows: " ", keys: ["Escape"] } },
        "f",
      ),
    ).toThrow(/prelude\.whenPaneShows/);
    expect(() =>
      parseInterruptSpec(
        { keys: ["Escape"], prelude: { whenPaneShows: "x", keys: [] } },
        "f",
      ),
    ).toThrow(/prelude\.keys/);
  });
});
