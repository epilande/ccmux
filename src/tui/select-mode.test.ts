import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from "bun:test";
import { createRoot } from "solid-js";
import type { FlatItem } from "./utils/grouping";
import { mockEnrichedSession } from "./components/test-helpers";

// capturePane is mocked (process-wide, per Bun's mock.module) so the store
// can be built without shelling out to a real `tmux capture-pane`. Must be
// mocked BEFORE "./store" is (dynamically) imported below.
const realTmux = await import("./utils/tmux");
mock.module("./utils/tmux", () => ({
  ...realTmux,
  capturePane: mock(async (_pane: string, _lines: number) => ""),
}));

const { createTUIStore: _createTUIStore } = await import("./store");

const storeDisposers: Array<() => void> = [];
let restoreFetch: () => void;

beforeEach(() => {
  // The store broadcasts selections over HTTP; never let fixtures reach
  // the live daemon's sidebar state.
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json({}), { preconnect: () => {} }),
  );
  restoreFetch = () => fetchSpy.mockRestore();
});

afterEach(() => {
  for (const dispose of storeDisposers.splice(0)) dispose();
  restoreFetch();
});

/** Own each store's timers and suppress state.json writes. */
const noop = () => {};
function createTUIStore(options: Parameters<typeof _createTUIStore>[0] = {}) {
  return createRoot((dispose) => {
    storeDisposers.push(dispose);
    return _createTUIStore({ onPersistState: noop, ...options });
  });
}

/** Session ids of the visible rows, in list order. */
function visibleSessionIds(store: ReturnType<typeof createTUIStore>): string[] {
  return store
    .flatItems()
    .flatMap((item: FlatItem) =>
      item.type === "session" ? [item.filteredSession.session.id] : [],
    );
}

function threeSessions() {
  return [
    mockEnrichedSession({
      id: "s1",
      project: "alpha",
      cwd: "/code/alpha",
      lastUserInputAt: "2024-01-01T12:00:00Z",
    }),
    mockEnrichedSession({
      id: "s2",
      project: "beta",
      cwd: "/code/beta",
      lastUserInputAt: "2024-01-01T13:00:00Z",
    }),
    mockEnrichedSession({
      id: "s3",
      project: "gamma",
      cwd: "/code/gamma",
      lastUserInputAt: "2024-01-01T14:00:00Z",
    }),
  ];
}

describe("select mode (issue #246)", () => {
  it("starts with no selection", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions(threeSessions());
    expect(store.state.selectMode).toBe(false);
    expect(store.selectModeSessionIds()).toEqual([]);
  });

  it("enters on the cursor row and grows/shrinks with j/k", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions(threeSessions());
    const order = visibleSessionIds(store);
    expect(order).toHaveLength(3);

    store.actions.enterSelectMode();
    expect(store.state.selectMode).toBe(true);
    expect(store.selectModeSessionIds()).toEqual([order[0]]);

    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual([order[0], order[1]]);
    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual(order);
    store.actions.moveSelection(-1);
    expect(store.selectModeSessionIds()).toEqual([order[0], order[1]]);
    store.actions.moveSelection(-1);
    expect(store.selectModeSessionIds()).toEqual([order[0]]);
  });

  it("extends upward when the cursor moves above the anchor", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions(threeSessions());
    const order = visibleSessionIds(store);

    store.actions.moveSelection(1);
    store.actions.enterSelectMode();
    expect(store.selectModeSessionIds()).toEqual([order[1]]);
    store.actions.moveSelection(-1);
    expect(store.selectModeSessionIds()).toEqual([order[0], order[1]]);
    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual([order[1]]);
  });

  it("skips group headers inside the range", () => {
    const store = createTUIStore({ groupBy: "project" });
    store.actions.setSessions(threeSessions());
    const items = store.flatItems();
    // Three projects group into header/session pairs.
    expect(items.filter((i) => i.type === "header")).toHaveLength(3);
    expect(visibleSessionIds(store)).toHaveLength(3);

    // The cursor starts on a header, where V is a no-op: step onto the
    // first session row before entering.
    store.actions.moveSelection(1);
    store.actions.enterSelectMode();
    // Walk the cursor to the last session row.
    const lastSessionIndex = items.findLastIndex((i) => i.type === "session");
    for (let n = store.selectedIndex(); n < lastSessionIndex; n++)
      store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual(visibleSessionIds(store));
  });

  it("exits and clears on exit, and toggles", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions(threeSessions());
    store.actions.toggleSelectMode();
    expect(store.state.selectMode).toBe(true);
    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toHaveLength(2);

    store.actions.exitSelectMode();
    expect(store.state.selectMode).toBe(false);
    expect(store.state.selectAnchorId).toBeNull();
    expect(store.selectModeSessionIds()).toEqual([]);

    store.actions.toggleSelectMode();
    expect(store.state.selectMode).toBe(true);
    store.actions.toggleSelectMode();
    expect(store.state.selectMode).toBe(false);
    expect(store.selectModeSessionIds()).toEqual([]);
  });

  it("does not enter on an empty board", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.toggleSelectMode();
    expect(store.state.selectMode).toBe(false);
    expect(store.selectModeSessionIds()).toEqual([]);
  });

  it("does not enter on a group header", () => {
    const store = createTUIStore({ groupBy: "project" });
    store.actions.setSessions(threeSessions());
    // The cursor starts on the first group's header row.
    expect(store.flatItems()[store.selectedIndex()]!.type).toBe("header");
    store.actions.enterSelectMode();
    expect(store.state.selectMode).toBe(false);
    expect(store.selectModeSessionIds()).toEqual([]);
    // One step down is a session row, where V works.
    store.actions.moveSelection(1);
    store.actions.enterSelectMode();
    expect(store.state.selectMode).toBe(true);
    expect(store.selectModeSessionIds()).toHaveLength(1);
  });

  it("keeps the range on the anchor row when a row above it leaves", () => {
    const store = createTUIStore({ groupBy: "none" });
    const sessions = threeSessions();
    store.actions.setSessions(sessions);
    const order = visibleSessionIds(store);

    store.actions.moveSelection(1);
    store.actions.enterSelectMode();
    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual([order[1], order[2]]);

    // The row above the anchor leaves. A raw-index anchor would now point
    // at the row that took its place; the id anchor stays on s2.
    store.actions.setSessions(sessions.filter((s) => s.id !== order[0]));
    expect(store.selectModeSessionIds()).toEqual([order[1], order[2]]);
  });

  it("re-anchors on the cursor row when the anchor row itself leaves", () => {
    const store = createTUIStore({ groupBy: "none" });
    const sessions = threeSessions();
    store.actions.setSessions(sessions);
    const order = visibleSessionIds(store);

    store.actions.moveSelection(1);
    store.actions.enterSelectMode();
    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual([order[1], order[2]]);

    store.actions.setSessions(sessions.filter((s) => s.id !== order[1]));
    expect(store.selectModeSessionIds()).toEqual([order[2]]);
  });

  it("keeps extending the range after the anchor row leaves", () => {
    const store = createTUIStore({ groupBy: "none" });
    const sessions = threeSessions();
    store.actions.setSessions(sessions);
    const order = visibleSessionIds(store);

    store.actions.moveSelection(1);
    store.actions.enterSelectMode();
    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual([order[1], order[2]]);

    // The anchor row itself leaves. The range re-anchors on the cursor
    // row (s3) and must still extend: one step up grows it to s1+s3. A
    // re-anchor that only falls back locally in the range memo would pin
    // the range at the cursor row on every read after this.
    store.actions.setSessions(sessions.filter((s) => s.id !== order[1]));
    expect(store.selectModeSessionIds()).toEqual([order[2]]);
    store.actions.moveSelection(-1);
    expect(store.selectModeSessionIds()).toEqual([order[0], order[2]]);
    // And it keeps extending the other way too, from the same anchor.
    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual([order[2]]);
  });

  it("excludes rows hidden by the search filter", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      mockEnrichedSession({
        id: "w1",
        project: "web-a",
        cwd: "/code/web-a",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      }),
      mockEnrichedSession({
        id: "o1",
        project: "other",
        cwd: "/code/other",
        lastUserInputAt: "2024-01-01T13:00:00Z",
      }),
      mockEnrichedSession({
        id: "w2",
        project: "web-b",
        cwd: "/code/web-b",
        lastUserInputAt: "2024-01-01T14:00:00Z",
      }),
    ]);
    store.actions.enterSelectMode();
    store.actions.moveSelection(1);
    store.actions.moveSelection(1);
    // Most recent first: w2 (14:00), o1 (13:00), w1 (12:00).
    expect(store.selectModeSessionIds()).toEqual(["w2", "o1", "w1"]);

    // The middle row drops out of the visible list. The search also
    // resets the cursor to the first row (pre-existing `setSearchQuery`
    // behavior), so the range collapses to the anchor row — and the
    // hidden row is never in it.
    store.actions.setSearchQuery("web");
    expect(visibleSessionIds(store)).toEqual(["w2", "w1"]);
    expect(store.selectModeSessionIds()).toEqual(["w2"]);
  });

  it("excludes rows hidden by hide-idle", () => {
    const store = createTUIStore({ groupBy: "none", hideIdle: true });
    store.actions.setSessions([
      mockEnrichedSession({
        id: "a1",
        project: "alpha",
        cwd: "/code/alpha",
        status: "working",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      }),
      mockEnrichedSession({
        id: "b1",
        project: "beta",
        cwd: "/code/beta",
        status: "idle",
        lastUserInputAt: "2024-01-01T13:00:00Z",
      }),
      mockEnrichedSession({
        id: "c1",
        project: "gamma",
        cwd: "/code/gamma",
        status: "working",
        lastUserInputAt: "2024-01-01T14:00:00Z",
      }),
    ]);
    // Most recent first: c1 (14:00) before a1 (12:00); the idle row is out.
    expect(visibleSessionIds(store)).toEqual(["c1", "a1"]);

    store.actions.enterSelectMode();
    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual(["c1", "a1"]);
  });

  it("excludes rows in a collapsed group", () => {
    const store = createTUIStore({
      groupBy: "project",
      collapsedGroups: ["beta"],
    });
    store.actions.setSessions(threeSessions());
    expect(visibleSessionIds(store)).toEqual(["s1", "s3"]);

    // The cursor starts on the alpha header; step onto the alpha row first.
    store.actions.moveSelection(1);
    store.actions.enterSelectMode();
    // Walk the cursor to the gamma row, across the collapsed beta header.
    const items = store.flatItems();
    const lastSessionIndex = items.findLastIndex((i) => i.type === "session");
    for (let n = store.selectedIndex(); n < lastSessionIndex; n++)
      store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual(["s1", "s3"]);
  });

  it("drops a row that leaves the board and clamps the range", () => {
    const store = createTUIStore({ groupBy: "none" });
    const sessions = threeSessions();
    store.actions.setSessions(sessions);
    const order = visibleSessionIds(store);

    store.actions.enterSelectMode();
    store.actions.moveSelection(1);
    expect(store.selectModeSessionIds()).toEqual([order[0], order[1]]);

    // The covered row leaves; the range keeps only the row still there.
    const gone = order[1]!;
    store.actions.setSessions(sessions.filter((s) => s.id !== gone));
    expect(store.selectModeSessionIds()).toEqual([order[0]]);
  });
});
