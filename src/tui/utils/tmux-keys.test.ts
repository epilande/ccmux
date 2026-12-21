import { describe, expect, it } from "bun:test";
import { parseKeypress } from "@opentui/core";
import { tmuxKeyArgs } from "./tmux-keys";

// Each case starts from the bytes a terminal sends and runs them through
// OpenTUI's own parser, so the table pins the event shape the TUI really
// receives (`A` arrives as `a` + shift, Alt+`;` with an empty name) rather
// than a hand-built one.
function argsFor(bytes: string): string[] | null {
  const event = parseKeypress(bytes);
  if (!event)
    throw new Error(`parseKeypress rejected ${JSON.stringify(bytes)}`);
  return tmuxKeyArgs(event);
}

describe("tmuxKeyArgs", () => {
  describe("printable characters go through -l with case intact", () => {
    it.each([
      ["a", ["-l", "--", "a"]],
      ["A", ["-l", "--", "A"]],
      ["Z", ["-l", "--", "Z"]],
      ["!", ["-l", "--", "!"]],
      ["~", ["-l", "--", "~"]],
      ["-", ["-l", "--", "-"]],
      ["1", ["-l", "--", "1"]],
      ["é", ["-l", "--", "é"]],
      ["É", ["-l", "--", "É"]],
    ])("%p", (bytes, expected) => {
      expect(argsFor(bytes)).toEqual(expected);
    });
  });

  // tmux reads an argument ending in `;` as a command separator, so a bare
  // `;` would send nothing.
  describe("a trailing ; is escaped so tmux keeps it", () => {
    it.each([
      [";", ["-l", "--", "\\;"]],
      ["\x1b;", ["M-\\;"]],
    ])("%p", (bytes, expected) => {
      expect(argsFor(bytes)).toEqual(expected);
    });
  });

  describe("Shift+Tab is BTab", () => {
    it.each([
      ["\x1b[Z", ["BTab"]],
      ["\x1b[1;5Z", ["C-BTab"]],
    ])("%p", (bytes, expected) => {
      expect(argsFor(bytes)).toEqual(expected);
    });

    it("accepts a backtab name", () => {
      expect(tmuxKeyArgs({ name: "backtab" })).toEqual(["BTab"]);
    });

    it("leaves plain Tab as Tab", () => {
      expect(argsFor("\t")).toEqual(["Tab"]);
    });
  });

  describe("Alt combinations become M-", () => {
    it.each([
      ["\x1ba", ["M-a"]],
      ["\x1bA", ["M-A"]],
      ["\x1b1", ["M-1"]],
      // OpenTUI names these "": the character is recovered from the sequence.
      ["\x1b.", ["M-."]],
      ["\x1b/", ["M-/"]],
      ["\x1b!", ["M-!"]],
      ["\x1bé", ["M-é"]],
      ["\x1b ", ["M-Space"]],
      ["\x1b\r", ["M-Enter"]],
      ["\x1b\x7f", ["M-BSpace"]],
      ["\x1b[1;3C", ["M-Right"]],
      ["\x1b\x1b[A", ["M-Up"]],
    ])("%p", (bytes, expected) => {
      expect(argsFor(bytes)).toEqual(expected);
    });
  });

  describe("Ctrl combinations become C-", () => {
    it.each([
      ["\x01", ["C-a"]],
      ["\x03", ["C-c"]],
      ["\x00", ["C-Space"]],
      ["\x1c", ["C-\\"]],
      ["\x1d", ["C-]"]],
      ["\x1f", ["C-_"]],
      ["\n", ["C-j"]],
      ["\x1b\x01", ["C-M-a"]],
      ["\x1b[1;5C", ["C-Right"]],
      ["\x1b[1;6D", ["C-S-Left"]],
    ])("%p", (bytes, expected) => {
      expect(argsFor(bytes)).toEqual(expected);
    });
  });

  describe("named keys map to tmux names, shift included", () => {
    it.each([
      ["\r", ["Enter"]],
      ["\x7f", ["BSpace"]],
      [" ", ["Space"]],
      ["\x1b", ["Escape"]],
      ["\x1b[A", ["Up"]],
      ["\x1b[1;2A", ["S-Up"]],
      ["\x1b[1;2H", ["S-Home"]],
      ["\x1b[3~", ["DC"]],
      ["\x1b[3;2~", ["S-DC"]],
      ["\x1b[2~", ["IC"]],
      ["\x1b[5~", ["PPage"]],
      ["\x1b[6~", ["NPage"]],
      ["\x1bOP", ["F1"]],
      ["\x1b[1;2P", ["S-F1"]],
      ["\x1b[15~", ["F5"]],
    ])("%p", (bytes, expected) => {
      expect(argsFor(bytes)).toEqual(expected);
    });
  });

  it("returns null for a key with no tmux spelling", () => {
    expect(tmuxKeyArgs({ name: "" })).toBeNull();
    expect(tmuxKeyArgs({ name: "", sequence: "\x1b[99;9u" })).toBeNull();
    expect(tmuxKeyArgs({ name: "f20" })).toBeNull();
  });
});
