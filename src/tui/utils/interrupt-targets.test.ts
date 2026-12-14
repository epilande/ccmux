import { describe, expect, it } from "bun:test";
import {
  interruptSkipFromRefusal,
  interruptSkipReason,
  interruptToast,
} from "./interrupt-targets";

const row = (overrides: Record<string, unknown> = {}) => ({
  originInvocationId: null,
  tmuxPane: "%1",
  trackingMode: "native" as const,
  status: "working" as const,
  ...overrides,
});

describe("interruptSkipReason", () => {
  it("keeps a working row with a pane", () => {
    expect(interruptSkipReason(row())).toBeNull();
  });

  it.each(["idle", "waiting"])("skips a %s row", (status) => {
    expect(interruptSkipReason(row({ status }))).toBe("not working");
  });

  it("skips an invoke-driven row even while it works", () => {
    expect(interruptSkipReason(row({ originInvocationId: "inv_1" }))).toBe(
      "invoke",
    );
  });

  it("skips a paneless or background row", () => {
    expect(interruptSkipReason(row({ tmuxPane: null }))).toBe("no pane");
    expect(interruptSkipReason(row({ trackingMode: "background" }))).toBe(
      "no pane",
    );
  });
});

describe("interruptSkipFromRefusal", () => {
  it("maps the daemon's reasons onto the toast's", () => {
    expect(interruptSkipFromRefusal("not-working")).toBe("not working");
    expect(interruptSkipFromRefusal("cooldown")).toBe("just sent");
    expect(interruptSkipFromRefusal("invoke")).toBe("invoke");
    expect(interruptSkipFromRefusal("no-pane")).toBe("no pane");
    expect(interruptSkipFromRefusal("pane-in-mode")).toBe("scrolled");
    expect(interruptSkipFromRefusal("not-at-agent")).toBe("failed");
    expect(interruptSkipFromRefusal(undefined)).toBe("failed");
  });
});

describe("interruptToast", () => {
  it.each([
    [1, [], "Interrupted 1 session"],
    [3, [], "Interrupted 3 sessions"],
    [0, ["not working"], "Nothing to interrupt (not working)"],
    [0, ["just sent", "just sent"], "Nothing to interrupt (2 just sent)"],
    [2, ["not working"], "Interrupted 2 · 1 not working"],
    [1, ["not working", "invoke", "no pane"], "Interrupted 1 · 3 skipped"],
    [0, ["not working", "no pane"], "Nothing to interrupt (2 skipped)"],
  ] as const)("%p sent, %p skipped: %p", (sent, skips, text) => {
    expect(interruptToast(sent, skips)).toBe(text);
    // Inside the toast card's 36 columns, so it never wraps.
    expect(text.length).toBeLessThanOrEqual(36);
  });
});
