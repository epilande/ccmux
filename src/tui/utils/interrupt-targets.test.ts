import { describe, expect, it } from "bun:test";
import {
  fitInterruptSummary,
  interruptSkipFromRefusal,
  interruptSkipReason,
  interruptSummary,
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
    expect(interruptSkipFromRefusal("not-at-agent")).toBe("failed");
    expect(interruptSkipFromRefusal(undefined)).toBe("failed");
  });
});

describe("interruptSummary", () => {
  it("counts the interrupted sessions", () => {
    expect(interruptSummary(1, {}).full).toBe("Interrupted 1 session");
    expect(interruptSummary(3, {}).full).toBe("Interrupted 3 sessions");
  });

  it("names the reason without a count for the only target", () => {
    expect(interruptSummary(0, { "not working": 1 }).full).toBe(
      "Nothing to interrupt (not working)",
    );
  });

  it("counts each reason, common ones first", () => {
    expect(
      interruptSummary(0, { "no pane": 1, "not working": 2 }).full,
    ).toBe("Nothing to interrupt (2 not working, 1 no pane)");
    expect(interruptSummary(2, { "not working": 1 }).full).toBe(
      "Interrupted 2 · 1 not working",
    );
  });

  it("keeps the common cases inside the toast card's 36 columns", () => {
    for (const text of [
      interruptSummary(0, { "not working": 1 }).full,
      interruptSummary(0, { "just sent": 1 }).full,
      interruptSummary(0, { "not working": 9 }).full,
      interruptSummary(9, { "not working": 9 }).full,
      interruptSummary(9, { failed: 9 }).full,
    ]) {
      expect(text.length).toBeLessThanOrEqual(36);
    }
  });

  it("fits a summary that would wrap to its short form", () => {
    const summary = interruptSummary(1, {
      "not working": 1,
      invoke: 1,
      "no pane": 1,
    });
    expect(summary.full).toBe("Interrupted 1 · 1 not working, 1 invoke, 1 no pane");
    expect(fitInterruptSummary(summary)(36)).toBe("Interrupted 1 · skipped 3");
    expect(fitInterruptSummary(summary)(80)).toBe(summary.full);
    expect(
      fitInterruptSummary(interruptSummary(0, { "not working": 2, "no pane": 1 }))(
        36,
      ),
    ).toBe("Nothing to interrupt (3 skipped)");
  });
});
