import { afterEach, describe, expect, it } from "bun:test";
import { testRender } from "@opentui/solid";
import { createSpy } from "@opentui/core/testing";
import { UpgradeNotice } from "./UpgradeNotice";

type Setup = Awaited<ReturnType<typeof testRender>>;
let setup: Setup;
afterEach(() => setup?.renderer.destroy());

async function render(width: number, height: number, onDismiss = () => {}) {
  setup = await testRender(() => <UpgradeNotice onDismiss={onDismiss} />, {
    width,
    height,
  });
  await setup.renderOnce();
  return setup.captureCharFrame().split("\n");
}

/** The dialog's own rows, which must form one closed box. */
function boxRows(lines: string[]): string[] {
  const top = lines.findIndex((l) => l.includes("┌"));
  const bottom = lines.findIndex((l) => l.includes("└"));
  expect(top).toBeGreaterThanOrEqual(0);
  expect(bottom).toBeGreaterThan(top);
  const left = lines[top]!.indexOf("┌");
  const right = lines[top]!.indexOf("┐");
  expect(right).toBeGreaterThan(left);
  for (const line of lines.slice(top + 1, bottom)) {
    expect(line[left]).toBe("│");
    expect(line[right]).toBe("│");
  }
  return lines.slice(top + 1, bottom).map((l) => l.slice(left + 1, right));
}

describe("UpgradeNotice", () => {
  for (const width of [80, 120]) {
    it(`shows every key and setting whole at ${width} columns`, async () => {
      const text = boxRows(await render(width, 24)).map((l) => l.trim());
      expect(text).toEqual([
        "ccmux 1.5: some keys changed",
        "",
        "space   marks a session or group (it collapsed groups)",
        "enter   on a group header collapses or expands it",
        "h / l   switch view tabs (they collapsed and expanded)",
        "",
        "Prefer the simpler 1.4 layout? Optional (reopen after):",
        "ccmux config set showTabs false",
        "ccmux config set columnHeader never",
        "",
        "enter or esc to dismiss, then ? for every key",
      ]);
    });
  }

  // A tmux popup can be far smaller than the terminal.
  for (const [width, height] of [
    [80, 11],
    [44, 16],
  ] as const) {
    it(`keeps the settings and the way out at ${width}x${height}`, async () => {
      const text = boxRows(await render(width, height)).join("\n");
      expect(text).toContain("ccmux config set showTabs false");
      expect(text).toContain("ccmux config set columnHeader never");
      expect(text).toContain("enter or esc to dismiss");
    });
  }

  it("stays inside a terminal too small for all of it", async () => {
    const text = boxRows(await render(30, 8)).join("\n");
    expect(text).toContain("enter or esc to");
  });

  it("dismisses on a click", async () => {
    const onDismiss = createSpy();
    await render(80, 24, onDismiss);
    await setup.mockMouse.click(40, 12);
    expect(onDismiss.callCount()).toBe(1);
  });
});
