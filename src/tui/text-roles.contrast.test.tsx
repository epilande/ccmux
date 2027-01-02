import { afterEach, describe, expect, it } from "bun:test";
import { testRender } from "@opentui/solid";
import { RGBA, TextAttributes, type CapturedSpan } from "@opentui/core";
import { ContextMenu } from "./components/ContextMenu";
import { CommandPalette } from "./components/CommandPalette";
import { DropdownOverlay, DropdownTrigger } from "./components/DropdownField";
import { Header } from "./components/Header";
import { SessionList } from "./components/SessionList";
import { mockEnrichedSession } from "./components/test-helpers";
import { TickContext } from "./store";
import { applyTheme, resetTheme, theme } from "./theme";
import { BUILTIN_THEME_NAMES } from "./themes";
import { buildFlatItems } from "./utils/grouping";
import { MIN_TEXT_CONTRAST, contrastRatio } from "./text-roles";

let setup: Awaited<ReturnType<typeof testRender>> | undefined;
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  resetTheme();
});

const hex = (color: RGBA) =>
  `#${color
    .toInts()
    .slice(0, 3)
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;

/** What a cell is read at: its color on its background, where an unpainted
 *  one is the terminal's own, which a theme assumes is its `base`. */
function reads(span: CapturedSpan) {
  const fg = hex(span.fg);
  const bg = span.bg.toInts()[3] === 0 ? theme.base : hex(span.bg);
  return { fg, ratio: contrastRatio(fg, bg) };
}

async function render(node: () => unknown, width = 140, height = 16) {
  setup = await testRender(node as () => never, { width, height });
  await setup.renderOnce();
}

/** The span holding `needle` on the line holding `line`. */
function spanOn(line: string, needle: string): CapturedSpan {
  const found = setup!
    .captureSpans()
    .lines.find((l) =>
      l.spans
        .map((s) => s.text)
        .join("")
        .includes(line),
    )
    ?.spans.find((s) => s.text.includes(needle));
  expect(found, `${needle} on ${line}`).toBeDefined();
  return found!;
}

/** AA, or body text where the palette's own brightest token is under it. */
function expectReadable(span: CapturedSpan, at: string) {
  const { fg, ratio } = reads(span);
  if (fg !== theme.text)
    expect(ratio, at).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
}

/** AA outright: on a menu's highlight bar even body text has to reach it. */
function expectAA(span: CapturedSpan, at: string) {
  expect(reads(span).ratio, at).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
}

/** At least its inactive counterpart's contrast. The highlight takes some
 *  from every token, so where even `text` falls short, `text` it must be. */
function expectNotDimmer(
  active: CapturedSpan,
  inactive: CapturedSpan,
  at: string,
) {
  const { fg, ratio } = reads(active);
  if (fg !== theme.text)
    expect(ratio, at).toBeGreaterThanOrEqual(reads(inactive).ratio);
}

describe.each(BUILTIN_THEME_NAMES)("contrast in %s", (name) => {
  it("reads quiet row cells, brightest on the selected row", async () => {
    applyTheme(name);
    const row = (id: string, pane: number) => ({
      session: mockEnrichedSession({
        id,
        project: "notes",
        cwd: "/work/notes",
        paneCwd: "/work/notes",
        status: "idle",
        version: "1.2.3",
        summary: `task ${id}`,
        tmuxTarget: `dev:1.${pane}`,
        lastActivityAt: null,
        lastUserInputAt: null,
      }),
      highlights: null,
    });
    await render(() => (
      <TickContext.Provider value={{ tick: () => 0 }}>
        <SessionList
          items={buildFlatItems(
            [row("one", 1), row("two", 2), row("three", 3)],
            "project",
            new Set(),
            false,
          )}
          selectedIndex={1}
          marks={new Set(["three"])}
          previewWidth={40}
        />
      </TickContext.Provider>
    ));
    const cells = { number: "", status: "idle", version: "v1.2.3" };
    for (const [cell, text] of Object.entries(cells)) {
      const on = spanOn("task one", text || "1");
      const off = spanOn("task two", text || "2");
      expectReadable(off, cell);
      expectReadable(on, cell);
      expectNotDimmer(on, off, cell);
    }
    expectNotDimmer(
      spanOn("dev:1.1", "dev:"),
      spanOn("dev:1.2", "dev:"),
      "pane",
    );

    const mark = spanOn("task three", "✓");
    const number = spanOn("task two", "2");
    expect(reads(mark).ratio).toBeGreaterThanOrEqual(reads(number).ratio);
    expect(mark.attributes & TextAttributes.BOLD).toBeTruthy();
  });

  it("keeps the highlighted menu item's key hint readable", async () => {
    applyTheme(name);
    const item = (id: string, hint: string) => ({
      id,
      label: id,
      hint,
      color: theme.text,
      action: () => {},
    });
    await render(() => (
      <ContextMenu
        x={0}
        y={0}
        items={[item("Attach", "enter"), item("Copy", "ctrl-y")]}
        highlight="Attach"
        onClose={() => {}}
      />
    ));
    const on = spanOn("Attach", "enter");
    const off = spanOn("Copy", "ctrl-y");
    expectReadable(off, "hint");
    expectAA(on, "highlighted hint");
    expectNotDimmer(on, off, "hint");
  });

  it("keeps the highlighted palette row's section and key readable", async () => {
    applyTheme(name);
    const match = (id: string, keys: string) => ({
      command: { id, label: id, section: `in-${id}`, keys },
      labelMarkup: id,
    });
    await render(() => (
      <CommandPalette
        query=""
        matches={
          [
            match("first", "f1"),
            match("second", "f2"),
          ] as unknown as Parameters<typeof CommandPalette>[0]["matches"]
        }
        highlight="first"
        onQuery={() => {}}
        onSubmit={() => {}}
        onRun={() => {}}
      />
    ));
    for (const [on, off] of [
      ["in-first", "in-second"],
      ["f1", "f2"],
    ] as const) {
      expectAA(spanOn("in-first", on), on);
      expectNotDimmer(spanOn("in-first", on), spanOn("in-second", off), on);
    }
    expectReadable(spanOn("in-second", "in-second"), "section");
  });

  it("keeps the focused dropdown's arrow readable", async () => {
    applyTheme(name);
    await render(() => (
      <box flexDirection="column" width={20}>
        <DropdownTrigger value="on" focused maxWidth={9} onOpen={() => {}} />
        <DropdownTrigger
          value="off"
          focused={false}
          maxWidth={9}
          onOpen={() => {}}
        />
      </box>
    ));
    const on = spanOn("on ", "▾");
    const off = spanOn("off", "▾");
    expectReadable(off, "arrow");
    expectAA(on, "arrow");
    expectAA(spanOn("on ", "on"), "value");
    expectNotDimmer(on, off, "arrow");
  });

  it("keeps a dropdown's highlighted option readable", async () => {
    applyTheme(name);
    await render(() => (
      <DropdownOverlay
        options={[{ label: "first" }, { label: "second" }]}
        highlight={0}
        selected={1}
        left={0}
        top={0}
        maxWidth={30}
        maxRows={5}
        onSelect={() => {}}
      />
    ));
    for (const cell of ["1", "first"]) expectAA(spanOn("first", cell), cell);
  });

  it("keeps the session count readable", async () => {
    applyTheme(name);
    await render(
      () => <Header sessionCount={12} connectionState="connected" />,
      30,
      1,
    );
    expectReadable(spanOn("Sessions", "(12"), "count");
  });

  // `agentColorFor` gives a custom agent `overlay`.
  it("keeps a custom agent's name readable in a dropdown", async () => {
    applyTheme(name);
    const trigger = (value: string, focused: boolean) => (
      <DropdownTrigger
        value={value}
        color={theme.overlay}
        focused={focused}
        maxWidth={9}
        onOpen={() => {}}
      />
    );
    await render(() => (
      <box flexDirection="column" width={20}>
        {trigger("mine", true)}
        {trigger("yours", false)}
      </box>
    ));
    const on = spanOn("mine", "mine");
    const off = spanOn("yours", "yours");
    expectReadable(off, "agent name");
    expectNotDimmer(on, off, "agent name");
  });
});
