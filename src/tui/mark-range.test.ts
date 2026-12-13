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

/** The marks as a sorted list, so set order never matters. */
function marks(store: ReturnType<typeof createTUIStore>): string[] {
  return [...store.state.markedSessions].sort();
}

describe("V range of marks (issue #246)", () => {
  it("marks the cursor row and grows/shrinks the marks with j/k", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions(threeSessions());
    const order = visibleSessionIds(store);
    expect(order).toHaveLength(3);

    store.actions.startMarkRange();
    expect(store.state.markRange?.anchorId).toBe(order[0]);
    expect(marks(store)).toEqual([order[0]!].sort());

    store.actions.moveSelection(1);
    expect(marks(store)).toEqual([order[0]!, order[1]!].sort());
    store.actions.moveSelection(1);
    expect(marks(store)).toEqual([...order].sort());
    store.actions.moveSelection(-1);
    expect(marks(store)).toEqual([order[0]!, order[1]!].sort());
    store.actions.moveSelection(-1);
    expect(marks(store)).toEqual([order[0]!]);
  });

  it("extends upward when the cursor moves above the anchor", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions(threeSessions());
    const order = visibleSessionIds(store);

    store.actions.moveSelection(1);
    store.actions.startMarkRange();
    expect(marks(store)).toEqual([order[1]!]);
    store.actions.moveSelection(-1);
    expect(marks(store)).toEqual([order[0]!, order[1]!].sort());
    store.actions.moveSelection(1);
    expect(marks(store)).toEqual([order[1]!]);
  });

  it("follows gg and G", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions(threeSessions());
    const order = visibleSessionIds(store);

    store.actions.moveSelection(1);
    store.actions.startMarkRange();
    store.actions.setSelectedIndex(store.flatItems().length - 1);
    expect(marks(store)).toEqual([order[1]!, order[2]!].sort());
    store.actions.setSelectedIndex(0);
    expect(marks(store)).toEqual([order[0]!, order[1]!].sort());
  });

  it("adds to the marks it opened on instead of replacing them", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions(threeSessions());
    const order = visibleSessionIds(store);

    // A Space mark on the last row, then a range over the first two.
    store.actions.markSessions([order[2]!]);
    store.actions.startMarkRange();
    expect(marks(store)).toEqual([order[0]!, order[2]!].sort());
    store.actions.moveSelection(1);
    expect(marks(store)).toEqual([...order].sort());
    // Shrinking the range off a row unmarks it, but never a mark the range
    // opened on, even one the range passed over.
    store.actions.moveSelection(1);
    store.actions.moveSelection(-1);
    store.actions.moveSelection(-1);
    expect(marks(store)).toEqual([order[0]!, order[2]!].sort());
  });

  it("skips group headers inside the range", () => {
    const store = createTUIStore({ groupBy: "project" });
    store.actions.setSessions(threeSessions());
    const items = store.flatItems();
    // Three projects group into header/session pairs.
    expect(items.filter((i) => i.type === "header")).toHaveLength(3);

    // The cursor starts on a header, where V is a no-op: step onto the
    // first session row before opening the range.
    store.actions.moveSelection(1);
    store.actions.startMarkRange();
    const lastSessionIndex = items.findLastIndex((i) => i.type === "session");
    for (let n = store.selectedIndex(); n < lastSessionIndex; n++)
      store.actions.moveSelection(1);
    expect(marks(store)).toEqual([...visibleSessionIds(store)].sort());
  });

  it("ending the range keeps its marks, and later moves leave them alone", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions(threeSessions());
    const order = visibleSessionIds(store);

    store.actions.startMarkRange();
    store.actions.moveSelection(1);
    store.actions.endMarkRange();
    expect(store.state.markRange).toBeNull();
    expect(marks(store)).toEqual([order[0]!, order[1]!].sort());

    store.actions.moveSelection(1);
    store.actions.moveSelection(-1);
    store.actions.moveSelection(-1);
    expect(marks(store)).toEqual([order[0]!, order[1]!].sort());
  });

  it("does not open on an empty board", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.startMarkRange();
    expect(store.state.markRange).toBeNull();
    expect(marks(store)).toEqual([]);
  });

  it("does not open on a group header", () => {
    const store = createTUIStore({ groupBy: "project" });
    store.actions.setSessions(threeSessions());
    expect(store.flatItems()[store.selectedIndex()]!.type).toBe("header");
    store.actions.startMarkRange();
    expect(store.state.markRange).toBeNull();
    expect(marks(store)).toEqual([]);
    // One step down is a session row, where V works.
    store.actions.moveSelection(1);
    store.actions.startMarkRange();
    expect(store.state.markRange).not.toBeNull();
    expect(marks(store)).toHaveLength(1);
  });

  it("keeps the range on the anchor row when a row above it leaves", () => {
    const store = createTUIStore({ groupBy: "none" });
    const sessions = threeSessions();
    store.actions.setSessions(sessions);
    const order = visibleSessionIds(store);

    store.actions.moveSelection(1);
    store.actions.startMarkRange();
    store.actions.moveSelection(1);
    expect(marks(store)).toEqual([order[1]!, order[2]!].sort());

    // The row above the anchor leaves. A raw-index anchor would now point
    // at the row that took its place; the id anchor stays on it, so the
    // next move still ranges from it.
    store.actions.setSessions(sessions.filter((s) => s.id !== order[0]));
    store.actions.moveSelection(-1);
    store.actions.moveSelection(1);
    expect(marks(store)).toEqual([order[1]!, order[2]!].sort());
  });

  it("ends the range, keeping its marks, once the anchor row is gone", () => {
    const store = createTUIStore({ groupBy: "none" });
    const sessions = threeSessions();
    store.actions.setSessions(sessions);
    const order = visibleSessionIds(store);

    store.actions.moveSelection(1);
    store.actions.startMarkRange();
    store.actions.moveSelection(1);
    expect(marks(store)).toEqual([order[1]!, order[2]!].sort());

    // The anchor row leaves. There is nothing to range from, so the next
    // move ends the range instead of guessing a new anchor, and marks no
    // row it lands on.
    store.actions.setSessions(sessions.filter((s) => s.id !== order[1]));
    expect(marks(store)).toEqual([order[2]!]);
    store.actions.moveSelection(-1);
    expect(store.state.markRange).toBeNull();
    expect(marks(store)).toEqual([order[2]!]);
  });

  it("never brings back a mark whose row left the board", () => {
    const store = createTUIStore({ groupBy: "none" });
    const sessions = threeSessions();
    store.actions.setSessions(sessions);
    const order = visibleSessionIds(store);

    // The range opens on a board where the last row is marked; that row
    // then leaves, and the next move must not re-add its stale id.
    store.actions.markSessions([order[2]!]);
    store.actions.startMarkRange();
    store.actions.setSessions(sessions.filter((s) => s.id !== order[2]));
    store.actions.moveSelection(1);
    expect(marks(store)).toEqual([order[0]!, order[1]!].sort());
  });

  it("does not follow a cursor move the user did not make", () => {
    const store = createTUIStore({ groupBy: "none" });
    const sessions = threeSessions();
    store.actions.setSessions(sessions);
    const order = visibleSessionIds(store);

    // A range from the last row up to the middle one. Killing the cursor
    // row moves the cursor to the first row through selectItemAt, which
    // must not stretch the marks over the row it lands on.
    store.actions.setSelectedIndex(2);
    store.actions.startMarkRange();
    store.actions.moveSelection(-1);
    expect(marks(store)).toEqual([order[1]!, order[2]!].sort());
    store.actions.removeSession(order[1]!);
    expect(store.selectedSession()?.id).toBe(order[0]);
    expect(marks(store)).toEqual([order[2]!]);
  });

  it("never ranges over rows hide-idle hides", () => {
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

    store.actions.startMarkRange();
    store.actions.moveSelection(1);
    expect(marks(store)).toEqual(["a1", "c1"]);
  });

  it("never ranges over rows in a collapsed group", () => {
    const store = createTUIStore({
      groupBy: "project",
      collapsedGroups: ["beta"],
    });
    store.actions.setSessions(threeSessions());
    expect(visibleSessionIds(store)).toEqual(["s1", "s3"]);

    store.actions.moveSelection(1);
    store.actions.startMarkRange();
    const items = store.flatItems();
    const lastSessionIndex = items.findLastIndex((i) => i.type === "session");
    for (let n = store.selectedIndex(); n < lastSessionIndex; n++)
      store.actions.moveSelection(1);
    expect(marks(store)).toEqual(["s1", "s3"]);
  });
});

describe("markedTargets", () => {
  it("lists the marked rows in list order, leaving out filtered ones", () => {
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
    store.actions.markSessions(["w1", "o1", "w2"]);
    // Most recent first.
    expect(store.markedTargets().map((s) => s.id)).toEqual(["w2", "o1", "w1"]);

    // A search hides o1: its mark stays, but `x`/`r` and the cue skip it.
    store.actions.setSearchQuery("web");
    expect(store.markedTargets().map((s) => s.id)).toEqual(["w2", "w1"]);
    expect(store.state.markedSessions.has("o1")).toBe(true);
  });
});
