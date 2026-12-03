import { afterEach, expect, it } from "bun:test";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { SessionList } from "./SessionList";
import { buildFlatItems } from "../utils/grouping";
import { TickContext } from "../store";
import { mockEnrichedSession } from "./test-helpers";

let setup: Awaited<ReturnType<typeof testRender>>;
afterEach(() => setup?.renderer.destroy());

it("renders the sidebar session-specific index and updates after renumber without remount", async () => {
  const [tick] = createSignal(0);
  const [state, setState] = createStore({
    session: mockEnrichedSession({
      summary: "Persistent task label",
      tmuxWindowIndex: 8,
      tmuxLocations: [
        { sessionName: "work", windowIndex: 8, target: "work:8.0" },
        { sessionName: "linked", windowIndex: 3, target: "linked:3.0" },
      ],
    }),
  });
  setup = await testRender(
    () => (
      <TickContext.Provider value={{ tick }}>
        <SessionList
          items={buildFlatItems(
            [{ session: state.session, highlights: null }],
            "project",
            new Set(),
            false,
          )}
          selectedIndex={0}
          previewWidth={30}
          sidebar
          sidebarTmuxSession="linked"
        />
      </TickContext.Provider>
    ),
    { width: 70, height: 4 },
  );
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("3.");
  expect(setup.captureCharFrame()).toContain("Persistent task label");
  setState("session", "tmuxLocations", 1, "windowIndex", 2);
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("2.");
  expect(setup.captureCharFrame()).not.toContain("3.");
  expect(setup.captureCharFrame()).toContain("Persistent task label");
});
