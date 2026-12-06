import {
  describe,
  it,
  expect,
  mock,
  beforeEach,
  afterEach,
  spyOn,
} from "bun:test";
import { createRoot } from "solid-js";
import {
  groupKeyOf,
  NEEDS_YOU_GROUP_KEY,
  SESSIONS_GROUP_KEY,
  type FlatItem,
  type GroupLayouts,
} from "./utils/grouping";
import { mockEnrichedSession } from "./components/test-helpers";
import { MAX_TURNS } from "../daemon/transcript-read";
import { mergedToast, resetToast } from "./utils/group-copy";

// capturePane is mocked (process-wide, per Bun's mock.module) so the
// searchPaneLines tests can assert what the store passes it, without
// shelling out to a real `tmux capture-pane`. Spread the real module so
// other exports (unused here) stay intact. Must be mocked BEFORE "./store"
// is (dynamically) imported below, so the store's own import of capturePane
// resolves to this mock.
const realTmux = await import("./utils/tmux");
const capturePaneSpy = mock(async (_pane: string, _lines: number) => "");
mock.module("./utils/tmux", () => ({
  ...realTmux,
  capturePane: capturePaneSpy,
}));

const {
  createTUIStore: _createTUIStore,
  NEW_SESSION_FIELDS,
  namesAWorktree,
  newSessionFields,
  sourcesReopenOptions,
  sourcesReturnMarker,
} = await import("./store");

function headerLabels(items: FlatItem[]): string[] {
  return items
    .filter(
      (i): i is Extract<FlatItem, { type: "header" }> => i.type === "header",
    )
    .map((h) => h.label);
}

const storeDisposers: Array<() => void> = [];
let restoreFetch: () => void;

beforeEach(() => {
  // The store also broadcasts selections over HTTP, independently of file
  // persistence. Never let fixtures become the live daemon's sidebar state.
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

const createMockSession = mockEnrichedSession;

/** Wait for the 300ms store debounce to flush (+ 50ms buffer) */
const waitForDebounce = () => new Promise((r) => setTimeout(r, 350));

describe("store", () => {
  describe("sortedSessions", () => {
    it("should sort waiting to top, working and idle in same tier", () => {
      const store = createTUIStore({ groupBy: "none" });

      store.actions.setSessions([
        createMockSession({
          id: "idle",
          status: "idle",
          lastUserInputAt: "2024-01-01T12:00:00Z",
        }),
        createMockSession({
          id: "working",
          status: "working",
          lastUserInputAt: "2024-01-01T13:00:00Z",
        }),
        createMockSession({
          id: "waiting",
          status: "waiting",
          attentionType: "permission",
          lastUserInputAt: "2024-01-01T11:00:00Z",
        }),
      ]);

      const sorted = store.sortedSessions();
      // waiting floats to top; working/idle share a tier, ordered by time
      expect(sorted.map((s) => s.id)).toEqual(["waiting", "working", "idle"]);
    });

    it("should sort by lastUserInputAt within same status", () => {
      const store = createTUIStore({ groupBy: "none" });

      store.actions.setSessions([
        createMockSession({
          id: "older",
          status: "working",
          lastUserInputAt: "2024-01-01T12:00:00Z",
          lastActivityAt: "2024-01-01T12:05:00Z",
        }),
        createMockSession({
          id: "newer",
          status: "working",
          lastUserInputAt: "2024-01-01T12:30:00Z",
          lastActivityAt: "2024-01-01T12:30:00Z",
        }),
      ]);

      const sorted = store.sortedSessions();
      expect(sorted.map((s) => s.id)).toEqual(["newer", "older"]);
    });

    it("should fall back to statusChangedAt when lastUserInputAt is null", () => {
      const store = createTUIStore({ groupBy: "none" });

      store.actions.setSessions([
        createMockSession({
          id: "with-input",
          status: "idle",
          lastUserInputAt: "2024-01-01T12:00:00Z",
          lastActivityAt: "2024-01-01T12:00:00Z",
        }),
        createMockSession({
          id: "no-input",
          status: "idle",
          lastUserInputAt: null,
          statusChangedAt: "2024-01-01T12:30:00Z",
          // Fresher than everything else, but activity must NOT be a sort
          // key: it churns while working (see the j/k regression below).
          lastActivityAt: "2024-01-01T13:00:00Z",
        }),
      ]);

      const sorted = store.sortedSessions();
      expect(sorted.map((s) => s.id)).toEqual(["no-input", "with-input"]);
    });

    it("keeps j/k navigation advancing while working sessions emit activity", () => {
      const store = createTUIStore({ groupBy: "none" });

      // Marker/terminal-tracked agents: no lastUserInputAt, so they sort by
      // the statusChangedAt fallback. All working, all churning activity.
      const base = Date.parse("2024-01-15T12:00:00Z");
      store.actions.setSessions(
        Array.from({ length: 8 }, (_, i) =>
          createMockSession({
            id: `s${i}`,
            status: "working",
            lastUserInputAt: null,
            statusChangedAt: new Date(base + i * 1000).toISOString(),
            lastActivityAt: new Date(base + i * 1000).toISOString(),
          }),
        ),
      );

      // Press j repeatedly; between presses, agents emit activity (the SSE
      // session_updated deltas a busy daemon streams). With lastActivityAt as
      // a sort key this reordered the list under the cursor and navigation
      // looped instead of reaching the bottom.
      let clock = base + 100_000;
      for (let press = 0; press < 20; press++) {
        store.actions.moveSelection(1);
        for (const id of [`s${press % 8}`, `s${(press + 3) % 8}`]) {
          const cur = store.state.sessions.find((s) => s.id === id)!;
          clock += 1000;
          store.actions.updateSession({
            ...cur,
            lastActivityAt: new Date(clock).toISOString(),
          });
        }
      }

      expect(store.selectedIndex()).toBe(store.flatItems().length - 1);
      expect(store.selectedSession()?.id).toBe("s0");
    });

    it("should remain stable when lastActivityAt changes but lastUserInputAt does not", () => {
      const store = createTUIStore({ groupBy: "none" });

      const session1 = createMockSession({
        id: "first",
        status: "working",
        lastUserInputAt: "2024-01-01T12:30:00Z",
        lastActivityAt: "2024-01-01T12:30:00Z",
      });
      const session2 = createMockSession({
        id: "second",
        status: "working",
        lastUserInputAt: "2024-01-01T12:00:00Z",
        lastActivityAt: "2024-01-01T12:00:00Z",
      });

      store.actions.setSessions([session1, session2]);

      let sorted = store.sortedSessions();
      expect(sorted.map((s) => s.id)).toEqual(["first", "second"]);

      store.actions.updateSession({
        ...session2,
        lastActivityAt: "2024-01-01T13:00:00Z",
      });

      sorted = store.sortedSessions();
      expect(sorted.map((s) => s.id)).toEqual(["first", "second"]);
    });

    it("should reorder when lastUserInputAt changes", () => {
      const store = createTUIStore({ groupBy: "none" });

      const session1 = createMockSession({
        id: "first",
        status: "working",
        lastUserInputAt: "2024-01-01T12:30:00Z",
      });
      const session2 = createMockSession({
        id: "second",
        status: "working",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      });

      store.actions.setSessions([session1, session2]);
      expect(store.sortedSessions().map((s) => s.id)).toEqual([
        "first",
        "second",
      ]);

      store.actions.updateSession({
        ...session2,
        lastUserInputAt: "2024-01-01T13:00:00Z",
        lastActivityAt: "2024-01-01T13:00:00Z",
      });

      expect(store.sortedSessions().map((s) => s.id)).toEqual([
        "second",
        "first",
      ]);
    });

    it("should handle sessions with no timestamps", () => {
      const store = createTUIStore({ groupBy: "none" });

      store.actions.setSessions([
        createMockSession({
          id: "no-timestamps",
          status: "idle",
          lastUserInputAt: null,
          lastActivityAt: null,
        }),
        createMockSession({
          id: "has-timestamps",
          status: "idle",
          lastUserInputAt: "2024-01-01T12:00:00Z",
          lastActivityAt: "2024-01-01T12:00:00Z",
        }),
      ]);

      const sorted = store.sortedSessions();
      expect(sorted.map((s) => s.id)).toEqual([
        "has-timestamps",
        "no-timestamps",
      ]);
    });
  });

  describe("confirmDialog", () => {
    it("should show kill confirmation for a session", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showConfirmDialog("s1", "kill");

      expect(store.state.confirmMode).toBe(true);
      expect(store.state.confirmSessionId).toBe("s1");
      expect(store.state.confirmAction).toBe("kill");
    });

    it("should show kill-all confirmation", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showConfirmDialog(null, "kill-all");

      expect(store.state.confirmMode).toBe(true);
      expect(store.state.confirmSessionId).toBeNull();
      expect(store.state.confirmAction).toBe("kill-all");
    });

    it("should show kill-group confirmation", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showConfirmDialog(null, "kill-group");

      expect(store.state.confirmMode).toBe(true);
      expect(store.state.confirmSessionId).toBeNull();
      expect(store.state.confirmAction).toBe("kill-group");
    });

    it("should show restart confirmation for a session", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showConfirmDialog("s1", "restart");

      expect(store.state.confirmMode).toBe(true);
      expect(store.state.confirmSessionId).toBe("s1");
      expect(store.state.confirmAction).toBe("restart");
    });

    it("should default action to kill", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showConfirmDialog("s1");

      expect(store.state.confirmAction).toBe("kill");
    });

    it("should reset all confirm state on hide", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showConfirmDialog("s1", "restart");
      store.actions.hideConfirmDialog();

      expect(store.state.confirmMode).toBe(false);
      expect(store.state.confirmSessionId).toBeNull();
      expect(store.state.confirmAction).toBeNull();
    });
  });

  describe("contextMenu", () => {
    it("should default to null", () => {
      const store = createTUIStore({ groupBy: "none" });
      expect(store.state.contextMenu).toBeNull();
    });

    it("should store sessionId and coordinates via showContextMenu", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 12, 34);

      expect(store.state.contextMenu).toEqual({
        sessionId: "s1",
        x: 12,
        y: 34,
        highlight: null,
      });
    });

    it("should clear contextMenu via hideContextMenu", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 5, 6);
      store.actions.hideContextMenu();

      expect(store.state.contextMenu).toBeNull();
    });

    it("should overwrite an existing menu when reopened on another session", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 1, 2);
      store.actions.showContextMenu("s2", 9, 8);

      expect(store.state.contextMenu).toEqual({
        sessionId: "s2",
        x: 9,
        y: 8,
        highlight: null,
      });
    });

    it("should close groupContextMenu when opening sessionContextMenu", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showGroupContextMenu("gk", 3, 4);
      store.actions.showContextMenu("s1", 1, 2);

      expect(store.state.contextMenu).toEqual({
        sessionId: "s1",
        x: 1,
        y: 2,
        highlight: null,
      });
      expect(store.state.groupContextMenu).toBeNull();
    });
  });

  /**
   * The keyboard highlight (`m`). Stored as an item ID rather than a row
   * number because the menu's list mutates while it is open: "Move changes"
   * arrives when the dirty check answers, and Fork disappears on an SSE
   * update that drops `nativeSessionId`.
   */
  describe("menu highlight", () => {
    /** The row menu's items, in order, as `App.tsx` builds them for a clean
     *  forkable row — before the dirty answer lands. */
    const CLEAN = [
      "attach",
      "new-session",
      "fork",
      "review",
      "restart",
      "kill",
    ];
    /** The same menu once the answer says the checkout is dirty: one item
     *  INSERTED above the last two. */
    const DIRTY = [
      "attach",
      "new-session",
      "fork",
      "review",
      "move-changes",
      "restart",
      "kill",
    ];

    it("starts on nothing and steps from the top", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 1, 2);
      expect(store.state.contextMenu?.highlight).toBeNull();

      store.actions.moveMenuHighlight(1, CLEAN);
      expect(store.state.contextMenu?.highlight).toBe("attach");
    });

    it("steps from the bottom when the first move is upward", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 1, 2);

      store.actions.moveMenuHighlight(-1, CLEAN);
      expect(store.state.contextMenu?.highlight).toBe("kill");
    });

    it("clamps at both ends rather than wrapping", () => {
      // The bottom item is the destructive one, so `k` at the top wrapping
      // onto Kill is not a nicety, it is a hazard.
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 1, 2, "attach");

      store.actions.moveMenuHighlight(-1, CLEAN);
      expect(store.state.contextMenu?.highlight).toBe("attach");

      store.actions.setMenuHighlight("kill");
      store.actions.moveMenuHighlight(1, CLEAN);
      expect(store.state.contextMenu?.highlight).toBe("kill");
    });

    it("stays on its item when one is inserted above it", () => {
      // The case identity exists for: the user lights Restart, the dirty
      // answer lands, and "Move changes" appears ABOVE it. By row number the
      // highlight would now be on "Move changes" and the next Enter would run
      // it — an action nobody chose, on the checkout they were about to
      // restart.
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 1, 2, "restart");

      expect(store.state.contextMenu?.highlight).toBe("restart");
      // The list grows under the open menu; the highlight is untouched.
      store.actions.moveMenuHighlight(1, DIRTY);
      expect(store.state.contextMenu?.highlight).toBe("kill");
    });

    it("starts over when its item leaves the list", () => {
      // Fork disappears on an SSE update that drops `nativeSessionId`. There
      // is no position left to move from, so the next press starts at the end
      // it came from rather than resolving against the row Fork used to hold.
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 1, 2, "fork");

      const withoutFork = CLEAN.filter((id) => id !== "fork");
      store.actions.moveMenuHighlight(1, withoutFork);
      expect(store.state.contextMenu?.highlight).toBe("attach");
    });

    it("moves the group menu's highlight when that is the open one", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showGroupContextMenu("ccmux", 1, 2, "collapse");

      store.actions.moveMenuHighlight(1, ["collapse", "new-session"]);
      expect(store.state.groupContextMenu?.highlight).toBe("new-session");
      expect(store.state.contextMenu).toBeNull();
    });

    it("ignores movement and lighting while no menu is open", () => {
      const store = createTUIStore({ groupBy: "none" });

      store.actions.moveMenuHighlight(1, CLEAN);
      store.actions.setMenuHighlight("kill");
      expect(store.state.contextMenu).toBeNull();
      expect(store.state.groupContextMenu).toBeNull();
    });

    it("ignores movement through an empty list", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 1, 2, "attach");

      store.actions.moveMenuHighlight(1, []);
      expect(store.state.contextMenu?.highlight).toBe("attach");
    });
  });

  describe("groupContextMenu", () => {
    it("should default to null", () => {
      const store = createTUIStore({ groupBy: "none" });
      expect(store.state.groupContextMenu).toBeNull();
    });

    it("should store groupKey and coordinates via showGroupContextMenu", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showGroupContextMenu("ccmux", 12, 34);

      expect(store.state.groupContextMenu).toEqual({
        groupKey: "ccmux",
        x: 12,
        y: 34,
        highlight: null,
      });
    });

    it("should clear groupContextMenu via hideGroupContextMenu", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showGroupContextMenu("ccmux", 5, 6);
      store.actions.hideGroupContextMenu();

      expect(store.state.groupContextMenu).toBeNull();
    });

    it("should close sessionContextMenu when opening groupContextMenu", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.showContextMenu("s1", 1, 2);
      store.actions.showGroupContextMenu("gk", 3, 4);

      expect(store.state.groupContextMenu).toEqual({
        groupKey: "gk",
        x: 3,
        y: 4,
        highlight: null,
      });
      expect(store.state.contextMenu).toBeNull();
    });
  });

  describe("activePaneId", () => {
    it("should default to null", () => {
      const store = createTUIStore({ groupBy: "none" });
      expect(store.state.activePaneId).toBeNull();
    });

    it("should store pane id via setActivePaneId", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setActivePaneId("%5");
      expect(store.state.activePaneId).toBe("%5");
    });

    it("should allow clearing back to null", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setActivePaneId("%5");
      store.actions.setActivePaneId(null);
      expect(store.state.activePaneId).toBeNull();
    });
  });

  describe("help overlay", () => {
    it("should default to hidden", () => {
      const store = createTUIStore({ groupBy: "none" });
      expect(store.state.showHelp).toBe(false);
    });

    it("should toggle help on/off", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.toggleHelp();
      expect(store.state.showHelp).toBe(true);
      store.actions.toggleHelp();
      expect(store.state.showHelp).toBe(false);
    });

    it("should hide help explicitly", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.toggleHelp();
      expect(store.state.showHelp).toBe(true);
      store.actions.hideHelp();
      expect(store.state.showHelp).toBe(false);
    });
  });

  describe("resizePreview", () => {
    it("should default to 40%", () => {
      const store = createTUIStore({ groupBy: "none" });
      expect(store.state.previewWidth).toBe(40);
    });

    it("should accept initial previewWidth option", () => {
      const store = createTUIStore({ previewWidth: 50 });
      expect(store.state.previewWidth).toBe(50);
    });

    it("should grow by delta", () => {
      const store = createTUIStore({ previewWidth: 35 });
      store.actions.resizePreview(5);
      expect(store.state.previewWidth).toBe(40);
    });

    it("should shrink by delta", () => {
      const store = createTUIStore({ previewWidth: 35 });
      store.actions.resizePreview(-5);
      expect(store.state.previewWidth).toBe(30);
    });

    it("should clamp at minimum 20%", () => {
      const store = createTUIStore({ previewWidth: 25 });
      store.actions.resizePreview(-10);
      expect(store.state.previewWidth).toBe(20);
    });

    it("should clamp at maximum 70%", () => {
      const store = createTUIStore({ previewWidth: 65 });
      store.actions.resizePreview(10);
      expect(store.state.previewWidth).toBe(70);
    });

    it("should not change when already at min", () => {
      const store = createTUIStore({ previewWidth: 20 });
      store.actions.resizePreview(-5);
      expect(store.state.previewWidth).toBe(20);
    });

    it("should not change when already at max", () => {
      const store = createTUIStore({ previewWidth: 70 });
      store.actions.resizePreview(5);
      expect(store.state.previewWidth).toBe(70);
    });
  });

  describe("togglePreview", () => {
    it("should default to hidden", () => {
      const store = createTUIStore();
      expect(store.state.showPreview).toBe(false);
    });

    it("should accept initialPreview option", () => {
      const store = createTUIStore({ initialPreview: true });
      expect(store.state.showPreview).toBe(true);
    });

    it("opens by default on a terminal at least 140 columns wide", () => {
      expect(createTUIStore({ initialWidth: 139 }).state.showPreview).toBe(
        false,
      );
      expect(createTUIStore({ initialWidth: 140 }).state.showPreview).toBe(
        true,
      );
    });

    it("lets an explicit choice beat the width default either way", () => {
      expect(
        createTUIStore({ initialWidth: 200, initialPreview: false }).state
          .showPreview,
      ).toBe(false);
      expect(
        createTUIStore({ initialWidth: 80, initialPreview: true }).state
          .showPreview,
      ).toBe(true);
    });

    it("never opens in the sidebar, however wide", () => {
      expect(
        createTUIStore({ sidebar: true, initialWidth: 300 }).state.showPreview,
      ).toBe(false);
    });

    it("should toggle showPreview state", () => {
      const store = createTUIStore();
      store.actions.togglePreview();
      expect(store.state.showPreview).toBe(true);
      store.actions.togglePreview();
      expect(store.state.showPreview).toBe(false);
    });

    it("should exit preview focus when toggling off", () => {
      const store = createTUIStore({ initialPreview: true });
      store.actions.enterPreviewFocus();
      expect(store.state.previewFocused).toBe(true);
      store.actions.togglePreview();
      expect(store.state.showPreview).toBe(false);
      expect(store.state.previewFocused).toBe(false);
    });

    it("should persist showPreview state", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });

      store.actions.togglePreview();
      expect(store.state.showPreview).toBe(true);

      // Wait for debounced persistence (300ms)
      await waitForDebounce();
      expect(persisted).toContainEqual({ showPreview: true });

      store.actions.togglePreview();
      expect(store.state.showPreview).toBe(false);

      await waitForDebounce();
      expect(persisted).toContainEqual({ showPreview: false });
    });
  });

  describe("hideIdle", () => {
    it("should default to false", () => {
      const store = createTUIStore();
      expect(store.state.hideIdle).toBe(false);
    });

    it("should accept hideIdle option", () => {
      const store = createTUIStore({ hideIdle: true });
      expect(store.state.hideIdle).toBe(true);
    });

    it("should toggle hideIdle state", () => {
      const store = createTUIStore();
      store.actions.toggleHideIdle();
      expect(store.state.hideIdle).toBe(true);
      store.actions.toggleHideIdle();
      expect(store.state.hideIdle).toBe(false);
    });

    it("should filter out idle sessions when enabled", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1", status: "idle" }),
        createMockSession({ id: "s2", status: "working" }),
        createMockSession({ id: "s3", status: "waiting" }),
      ]);

      expect(store.filteredSessions().length).toBe(3);

      store.actions.toggleHideIdle();
      const filtered = store.filteredSessions();
      expect(filtered.length).toBe(2);
      expect(filtered.map((f) => f.session.id)).toEqual(["s3", "s2"]);
    });

    it("should show all sessions when disabled", () => {
      const store = createTUIStore({ groupBy: "none", hideIdle: true });
      store.actions.setSessions([
        createMockSession({ id: "s1", status: "idle" }),
        createMockSession({ id: "s2", status: "working" }),
      ]);

      expect(store.filteredSessions().length).toBe(1);

      store.actions.toggleHideIdle();
      expect(store.filteredSessions().length).toBe(2);
    });

    it("should keep unread sessions visible when hiding idle", () => {
      const store = createTUIStore({ groupBy: "none", hideIdle: true });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          status: "idle",
          attentionState: "unread",
        }),
        createMockSession({ id: "s2", status: "idle" }),
        createMockSession({ id: "s3", status: "working" }),
      ]);

      const filtered = store.filteredSessions();
      expect(filtered.length).toBe(2);
      expect(filtered.map((f) => f.session.id)).toEqual(["s1", "s3"]);
    });

    it("should compose with search", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1", status: "idle", project: "my-app" }),
        createMockSession({ id: "s2", status: "working", project: "my-app" }),
        createMockSession({
          id: "s3",
          status: "working",
          project: "other-thing",
        }),
      ]);

      store.actions.toggleHideIdle();
      store.actions.setSearchQuery("my-app");
      const filtered = store.filteredSessions();
      expect(filtered.length).toBe(1);
      expect(filtered[0].session.id).toBe("s2");
    });

    it("should reset selection when toggling", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1", status: "idle" }),
        createMockSession({ id: "s2", status: "working" }),
      ]);
      // s1 (idle) and s2 (working) both have priority 1, input order preserved
      store.actions.setSelectedIndex(0);
      expect(store.state.selectedSessionId).toBe("s1");

      store.actions.toggleHideIdle();
      expect(store.state.selectedSessionId).toBeNull();
    });

    it("never targets a selected row the filter hides", () => {
      const store = createTUIStore({ groupBy: "none", hideIdle: true });
      store.actions.setSessions([
        createMockSession({ id: "caller", status: "idle" }),
        createMockSession({ id: "drawn", status: "working" }),
      ]);
      // The picker seeds the caller's pane session this way, drawn or not.
      store.actions.applySidebarSelection("caller", null);
      expect(store.state.selectedSessionId).toBe("caller");

      const item = store.flatItems()[store.selectedIndex()];
      expect(item?.type).toBe("session");
      if (item?.type === "session") {
        expect(item.filteredSession.session.id).toBe("drawn");
      }
      expect(store.selectedSession()?.id).toBe("drawn");
    });

    it("should persist hideIdle state", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });

      store.actions.toggleHideIdle();
      expect(store.state.hideIdle).toBe(true);

      // Wait for debounced persistence (300ms)
      await waitForDebounce();
      expect(persisted).toContainEqual({ hideIdle: true });

      store.actions.toggleHideIdle();
      expect(store.state.hideIdle).toBe(false);

      await waitForDebounce();
      expect(persisted).toContainEqual({ hideIdle: false });
    });
  });

  describe("promptDisplay", () => {
    it("should default to inline", () => {
      const store = createTUIStore();
      expect(store.state.promptDisplay).toBe("inline");
    });

    it("should accept promptDisplay option", () => {
      const store = createTUIStore({ promptDisplay: "row2" });
      expect(store.state.promptDisplay).toBe("row2");
    });

    it("should cycle inline -> row2 -> off -> inline", () => {
      const store = createTUIStore();
      store.actions.cyclePrompt();
      expect(store.state.promptDisplay).toBe("row2");
      store.actions.cyclePrompt();
      expect(store.state.promptDisplay).toBe("off");
      store.actions.cyclePrompt();
      expect(store.state.promptDisplay).toBe("inline");
    });

    it("should cycle only the two visible states in the sidebar (row2 <-> off)", () => {
      // The narrow rail can't inline, so inline renders the same as row2;
      // cycling skips it and treats a stored inline as row2 so every press
      // changes the rendering.
      const store = createTUIStore({ sidebar: true });
      expect(store.state.promptDisplay).toBe("inline");
      store.actions.cyclePrompt();
      expect(store.state.promptDisplay).toBe("off");
      store.actions.cyclePrompt();
      expect(store.state.promptDisplay).toBe("row2");
      store.actions.cyclePrompt();
      expect(store.state.promptDisplay).toBe("off");
    });

    it("should persist promptDisplay state", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });

      store.actions.cyclePrompt();
      expect(store.state.promptDisplay).toBe("row2");

      // Wait for debounced persistence (300ms)
      await waitForDebounce();
      expect(persisted).toContainEqual({ promptDisplay: "row2" });
    });

    it("should apply promptDisplay from reloaded UI state", () => {
      const store = createTUIStore();
      store.actions.reloadUIState({ promptDisplay: "off" });
      expect(store.state.promptDisplay).toBe("off");
    });

    it("does not re-run the legacy showPrompt migration on reload (launch owns it)", () => {
      // A store launched with a config-resolved mode (e.g. row2) must not be
      // flipped to off by a reload carrying a stale legacy showPrompt:false.
      // Migration is a one-time launch concern; reload only syncs an explicit
      // promptDisplay written by the `p` key, so the config default can't be
      // clobbered by a leftover legacy flag.
      const store = createTUIStore({ promptDisplay: "row2" });
      store.actions.reloadUIState({ showPrompt: false });
      expect(store.state.promptDisplay).toBe("row2");
    });

    it("should leave promptDisplay unchanged when reload carries neither promptDisplay nor showPrompt:false", () => {
      const store = createTUIStore({ promptDisplay: "row2" });
      // Legacy showPrompt:true (prompt was on) does not migrate, and an
      // unrelated reload must not clobber the current mode back to a default.
      store.actions.reloadUIState({ showPrompt: true, hideIdle: true });
      expect(store.state.promptDisplay).toBe("row2");
    });
  });

  describe("cycleGroupBy", () => {
    it("should default to project", () => {
      const store = createTUIStore();
      expect(store.state.groupBy).toBe("project");
    });

    it("should accept groupBy option", () => {
      const store = createTUIStore({ groupBy: "cwd" });
      expect(store.state.groupBy).toBe("cwd");
    });

    it("should cycle through all groupBy values", () => {
      const store = createTUIStore();
      expect(store.state.groupBy).toBe("project");

      store.actions.cycleGroupBy();
      expect(store.state.groupBy).toBe("cwd");

      store.actions.cycleGroupBy();
      expect(store.state.groupBy).toBe("session");

      store.actions.cycleGroupBy();
      expect(store.state.groupBy).toBe("window");

      store.actions.cycleGroupBy();
      expect(store.state.groupBy).toBe("none");

      store.actions.cycleGroupBy();
      expect(store.state.groupBy).toBe("project");
    });

    it("sets a grouping directly, and leaves the current one alone", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });
      store.actions.setGroupBy("window");
      expect(store.state.groupBy).toBe("window");
      await new Promise((r) => setTimeout(r, 350));
      expect(persisted).toContainEqual(
        expect.objectContaining({ groupBy: "window" }),
      );
      // Choosing what is already on screen is not a reset: nothing is
      // cleared, so nothing is written.
      persisted.length = 0;
      store.actions.setGroupBy("window");
      await new Promise((r) => setTimeout(r, 350));
      expect(persisted).toEqual([]);
    });

    it("should reset selection when cycling", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1" }),
        createMockSession({ id: "s2" }),
      ]);
      store.actions.setSelectedIndex(1);
      expect(store.state.selectedSessionId).toBe("s2");

      store.actions.cycleGroupBy();
      expect(store.state.selectedSessionId).toBeNull();
    });

    it("should persist groupBy and clear collapsed/pinned groups", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });

      store.actions.cycleGroupBy();
      expect(store.state.groupBy).toBe("cwd");

      await waitForDebounce();
      expect(persisted).toContainEqual({
        groupBy: "cwd",
        collapsedGroups: [],
        pinnedGroups: [],
      });
    });
  });

  describe("selection", () => {
    it("should default to first session when no ID set", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "a" }),
        createMockSession({ id: "b", project: "b" }),
      ]);

      expect(store.selectedIndex()).toBe(0);
      expect(store.selectedSession()?.id).toBe("a");
    });

    it("should track selection by ID through status changes", () => {
      const store = createTUIStore({ groupBy: "none" });
      const s1 = createMockSession({
        id: "s1",
        status: "idle",
        lastUserInputAt: "2024-01-01T12:30:00Z",
      });
      const s2 = createMockSession({
        id: "s2",
        status: "idle",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      });
      store.actions.setSessions([s1, s2]);

      // Select second item
      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("s2");

      // s1 transitions to working — same tier, no reorder
      store.actions.updateSession({ ...s1, status: "working" });
      expect(store.selectedSession()?.id).toBe("s2");
      expect(store.selectedIndex()).toBe(1);
    });

    it("should keep selection when working↔idle transitions don't reorder", () => {
      const store = createTUIStore({ groupBy: "none" });
      const s1 = createMockSession({
        id: "s1",
        status: "working",
        lastUserInputAt: "2024-01-01T13:00:00Z",
      });
      const s2 = createMockSession({
        id: "s2",
        status: "idle",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      });
      store.actions.setSessions([s1, s2]);

      // Select s1
      expect(store.selectedSession()?.id).toBe("s1");

      // s1 goes idle — still same tier, order unchanged
      store.actions.updateSession({ ...s1, status: "idle" });
      expect(store.selectedSession()?.id).toBe("s1");
      expect(store.selectedIndex()).toBe(0);
    });

    it("should follow selection when waiting causes reorder", () => {
      const store = createTUIStore({ groupBy: "none" });
      const s1 = createMockSession({
        id: "s1",
        status: "idle",
        lastUserInputAt: "2024-01-01T13:00:00Z",
      });
      const s2 = createMockSession({
        id: "s2",
        status: "idle",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      });
      store.actions.setSessions([s1, s2]);

      // Select s2 at index 1
      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("s2");
      expect(store.selectedIndex()).toBe(1);

      // s2 transitions to waiting — floats to top
      store.actions.updateSession({
        ...s2,
        status: "waiting",
        attentionType: "permission",
      });
      expect(store.selectedSession()?.id).toBe("s2");
      expect(store.selectedIndex()).toBe(1);
    });

    for (const groupBy of ["project", "cwd", "session", "window"] as const) {
      for (const delivery of ["update", "snapshot"] as const) {
        for (const status of ["working", "idle"] as const) {
          it(`keeps a selected wait visible when returning to collapsed ${groupBy} via ${delivery} as ${status}`, () => {
            const waiting = createMockSession({
              id: "selected-wait",
              status: "waiting",
              project: "alpha",
              cwd: "/code/alpha",
              tmuxTarget: "dev:1.0",
            });
            const groupKey = groupKeyOf(waiting, groupBy, {});
            const store = createTUIStore({
              groupBy,
              collapsedGroups: [groupKey, "untouched"],
            });
            store.actions.setSessions([waiting]);
            store.actions.setSelectedIndex(1);
            const returned = { ...waiting, status };
            if (delivery === "update") store.actions.updateSession(returned);
            else store.actions.setSessions([returned]);

            expect(store.collapsedGroups().has(groupKey)).toBe(false);
            expect(store.collapsedGroups().has("untouched")).toBe(true);
            expect(store.selectedFlatItem()).toMatchObject({
              type: "session",
              groupKey,
              filteredSession: { session: { id: waiting.id, status } },
            });
            expect(store.selectedSession()?.id).toBe(waiting.id);
          });
        }
      }
    }

    it("leaves an unselected wait's destination collapsed", () => {
      const waiting = createMockSession({
        id: "wait",
        status: "waiting",
        project: "alpha",
      });
      const store = createTUIStore({
        groupBy: "project",
        collapsedGroups: ["alpha"],
      });
      store.actions.setSessions([waiting]);
      store.actions.setSelectedIndex(0);
      store.actions.updateSession({ ...waiting, status: "working" });
      expect(store.collapsedGroups().has("alpha")).toBe(true);
      expect(store.selectedSession()).toBeNull();
    });

    it("clears the hidden action target when hide-idle filters a returning wait", () => {
      const waiting = createMockSession({
        id: "wait",
        status: "waiting",
        attentionState: null,
      });
      const store = createTUIStore({ groupBy: "project", hideIdle: true });
      store.actions.setSessions([waiting]);
      store.actions.setSelectedIndex(1);
      store.actions.updateSession({ ...waiting, status: "idle" });
      expect(store.state.selectedSessionId).toBeNull();
      expect(store.selectedSession()).toBeNull();
      expect(store.selectedFlatItem()).toBeNull();
    });

    it("moveSelection should navigate correctly", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
        createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
        createMockSession({ id: "c", lastUserInputAt: "2024-01-01T11:00:00Z" }),
      ]);

      expect(store.selectedIndex()).toBe(0);
      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("b");
      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("c");
      // Clamp at end
      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("c");
      // Go back
      store.actions.moveSelection(-1);
      expect(store.selectedSession()?.id).toBe("b");
    });

    it("moveSelection should clamp at beginning", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a" }),
        createMockSession({ id: "b" }),
      ]);

      store.actions.moveSelection(-1);
      expect(store.selectedIndex()).toBe(0);
    });

    it("setSelectedIndex should set selection by ID", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
        createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
      ]);

      store.actions.setSelectedIndex(1);
      expect(store.selectedSession()?.id).toBe("b");
    });

    it("should reset to first when selected session is removed", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
        createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
      ]);

      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("b");

      store.actions.removeSession("b");
      expect(store.selectedSession()?.id).toBe("a");
      expect(store.selectedIndex()).toBe(0);
    });

    it("removeSession should select the previous row, not jump to the top", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", lastUserInputAt: "2024-01-01T14:00:00Z" }),
        createMockSession({ id: "b", lastUserInputAt: "2024-01-01T13:00:00Z" }),
        createMockSession({ id: "c", lastUserInputAt: "2024-01-01T12:00:00Z" }),
        createMockSession({ id: "d", lastUserInputAt: "2024-01-01T11:00:00Z" }),
      ]);

      store.actions.setSelectedIndex(3);
      expect(store.selectedSession()?.id).toBe("d");
      expect(store.selectedIndex()).toBe(3);

      store.actions.removeSession("d");
      expect(store.selectedSession()?.id).toBe("c");
      expect(store.selectedIndex()).toBe(2);

      store.actions.removeSession("c");
      expect(store.selectedSession()?.id).toBe("b");
      expect(store.selectedIndex()).toBe(1);

      store.actions.removeSession("b");
      expect(store.selectedSession()?.id).toBe("a");
      expect(store.selectedIndex()).toBe(0);

      store.actions.removeSession("a");
      expect(store.selectedSession()).toBeNull();
      expect(store.selectedIndex()).toBe(-1);

      store.actions.setSessions([
        createMockSession({ id: "a", lastUserInputAt: "2024-01-01T14:00:00Z" }),
        createMockSession({ id: "b", lastUserInputAt: "2024-01-01T13:00:00Z" }),
        createMockSession({ id: "c", lastUserInputAt: "2024-01-01T12:00:00Z" }),
      ]);
      store.actions.setSelectedIndex(0);
      expect(store.selectedSession()?.id).toBe("a");

      store.actions.removeSession("a");
      expect(store.selectedSession()?.id).toBe("b");
      expect(store.selectedIndex()).toBe(0);
    });

    it("removeSession last-of-middle-group should not land on the next group's header", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({
          id: "a",
          project: "alpha",
          lastUserInputAt: "2024-01-01T14:00:00Z",
        }),
        createMockSession({
          id: "b",
          project: "beta",
          lastUserInputAt: "2024-01-01T13:00:00Z",
        }),
        createMockSession({
          id: "c",
          project: "charlie",
          lastUserInputAt: "2024-01-01T12:00:00Z",
        }),
      ]);

      // [header(alpha), a, header(beta), b, header(charlie), c]
      expect(store.flatItems()).toHaveLength(6);
      store.actions.setSelectedIndex(3);
      expect(store.selectedSession()?.id).toBe("b");

      store.actions.removeSession("b");

      // beta's header is gone. Do not jump forward onto charlie's header —
      // next x would be kill-group on the wrong project.
      expect(store.selectedHeaderKey()).toBeNull();
      expect(store.selectedGroupHeader()).toBeNull();
      expect(store.selectedSession()?.id).toBe("a");
      expect(store.selectedIndex()).toBe(1);
    });

    it("removeSession first-of-many should land on the living group header", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({
          id: "a1",
          project: "alpha",
          lastUserInputAt: "2024-01-01T14:00:00Z",
        }),
        createMockSession({
          id: "a2",
          project: "alpha",
          lastUserInputAt: "2024-01-01T13:00:00Z",
        }),
        createMockSession({
          id: "a3",
          project: "alpha",
          lastUserInputAt: "2024-01-01T12:00:00Z",
        }),
      ]);

      // [header(alpha), a1, a2, a3]
      expect(store.flatItems()).toHaveLength(4);
      store.actions.setSelectedIndex(1);
      expect(store.selectedSession()?.id).toBe("a1");

      store.actions.removeSession("a1");

      // Literal previous living row is the header. Next x is kill-group.
      expect(store.selectedSession()).toBeNull();
      expect(store.selectedHeaderKey()).toBe("alpha");
      expect(store.selectedGroupHeader()?.groupKey).toBe("alpha");
      expect(store.selectedIndex()).toBe(0);
      expect(store.selectedGroupSessions().map((s) => s.id)).toEqual([
        "a2",
        "a3",
      ]);
    });

    it("removeSession sole-of-first-group should land on the next living session, not its header", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({
          id: "a",
          project: "alpha",
          lastUserInputAt: "2024-01-01T14:00:00Z",
        }),
        createMockSession({
          id: "b1",
          project: "beta",
          lastUserInputAt: "2024-01-01T13:00:00Z",
        }),
        createMockSession({
          id: "b2",
          project: "beta",
          lastUserInputAt: "2024-01-01T12:00:00Z",
        }),
      ]);

      // [header(alpha), a, header(beta), b1, b2]
      expect(store.flatItems()).toHaveLength(5);
      store.actions.setSelectedIndex(1);
      expect(store.selectedSession()?.id).toBe("a");

      store.actions.removeSession("a");

      // No predecessor survives (alpha's header went with its only
      // session). The index-0 fallback would be beta's header, where the
      // next x is kill-group on a project the user never moved to.
      expect(store.selectedHeaderKey()).toBeNull();
      expect(store.selectedGroupHeader()).toBeNull();
      expect(store.selectedSession()?.id).toBe("b1");
      expect(store.selectedIndex()).toBe(1);
      expect(store.state.selectedSessionId).toBe("b1");
    });

    it("should reset to first when setSessions drops selected", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a" }),
        createMockSession({ id: "b" }),
      ]);

      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("b");

      // Replace sessions without "b"
      store.actions.setSessions([createMockSession({ id: "a" })]);
      expect(store.selectedSession()?.id).toBe("a");
      expect(store.selectedIndex()).toBe(0);
    });

    it("should reset selection when search query changes", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("b");

      store.actions.setSearchQuery("alpha");
      expect(store.selectedIndex()).toBe(0);
    });

    it("should reset selection on exitSearchMode", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      store.actions.moveSelection(1);
      store.actions.enterSearchMode();
      store.actions.setSearchQuery("beta");
      store.actions.exitSearchMode();

      expect(store.state.selectedSessionId).toBeNull();
      expect(store.selectedIndex()).toBe(0);
    });

    it("should return -1 index for empty list", () => {
      const store = createTUIStore({ groupBy: "none" });
      expect(store.selectedIndex()).toBe(-1);
      expect(store.selectedSession()).toBeNull();
    });

    it("should return correct session by ID even when sorted list reorders", () => {
      const store = createTUIStore({ groupBy: "none" });
      const s1 = createMockSession({
        id: "s1",
        status: "waiting",
        attentionType: "permission",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      });
      const s2 = createMockSession({
        id: "s2",
        status: "idle",
        lastUserInputAt: "2024-01-01T13:00:00Z",
      });
      store.actions.setSessions([s1, s2]);

      // The waiting row follows the band header.
      store.actions.setSelectedIndex(1);
      expect(store.selectedSession()?.id).toBe("s1");

      // s1 transitions waiting → working (sort priority changes from 0 to 1)
      // s2 (idle, priority 1) stays at priority 1, but s1 now also priority 1
      // s2 has newer lastUserInputAt so it sorts first
      store.actions.updateSession({
        ...s1,
        status: "working",
        attentionType: null,
      });

      // selectedSession still returns s1 via direct ID lookup
      expect(store.selectedSession()?.id).toBe("s1");
      // But selectedIndex reflects s1's new position in the sorted list
      expect(store.selectedIndex()).toBe(1);
    });

    it("should stay pinned to session during preview focus when status reorders list", () => {
      const store = createTUIStore({ groupBy: "none" });
      const s1 = createMockSession({
        id: "s1",
        status: "waiting",
        attentionType: "permission",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      });
      const s2 = createMockSession({
        id: "s2",
        status: "idle",
        lastUserInputAt: "2024-01-01T13:00:00Z",
      });
      store.actions.setSessions([s1, s2]);

      // Select the waiting row after the band header, then focus preview.
      store.actions.setSelectedIndex(1);
      store.actions.enterPreviewFocus();
      expect(store.state.previewFocused).toBe(true);
      expect(store.selectedSession()?.id).toBe("s1");

      // User approves a tool — session transitions waiting → working
      store.actions.updateSession({
        ...s1,
        status: "working",
        attentionType: null,
      });

      // Preview stays pinned to s1 despite reorder
      expect(store.state.previewFocused).toBe(true);
      expect(store.selectedSession()?.id).toBe("s1");
      expect(store.selectedSession()?.status).toBe("working");
    });

    it("should reflect updated session data via direct ID lookup", () => {
      const store = createTUIStore({ groupBy: "none" });
      const s1 = createMockSession({
        id: "s1",
        status: "idle",
        project: "old-name",
      });
      store.actions.setSessions([s1]);
      store.actions.setSelectedIndex(0);

      expect(store.selectedSession()?.project).toBe("old-name");

      store.actions.updateSession({
        ...s1,
        project: "new-name",
        status: "working",
      });

      expect(store.selectedSession()?.project).toBe("new-name");
      expect(store.selectedSession()?.status).toBe("working");
    });

    it("should preserve sibling sessions when updating one session", () => {
      const store = createTUIStore({ groupBy: "none" });
      const s1 = createMockSession({ id: "s1", project: "proj-a" });
      const s2 = createMockSession({ id: "s2", project: "proj-b" });
      const s3 = createMockSession({ id: "s3", project: "proj-c" });
      store.actions.setSessions([s1, s2, s3]);

      store.actions.updateSession({ ...s2, status: "working" });

      // Sibling sessions should be untouched
      expect(store.state.sessions[0].project).toBe("proj-a");
      expect(store.state.sessions[0].status).toBe("idle");
      expect(store.state.sessions[1].status).toBe("working");
      expect(store.state.sessions[2].project).toBe("proj-c");
      expect(store.state.sessions[2].status).toBe("idle");
    });

    it("should no-op when updating a non-existent session", () => {
      const store = createTUIStore({ groupBy: "none" });
      const s1 = createMockSession({ id: "s1" });
      store.actions.setSessions([s1]);

      const ghost = createMockSession({ id: "ghost", project: "phantom" });
      store.actions.updateSession(ghost);

      expect(store.state.sessions).toHaveLength(1);
      expect(store.state.sessions[0].id).toBe("s1");
    });

    // A second `session_created` for one id used to append a copy that
    // updateSession (first match only) never reached: a frozen ghost row.
    it("replaces the row when the same session is created twice", () => {
      const store = createTUIStore({ groupBy: "none" });
      const first = createMockSession({
        id: "s1",
        status: "idle",
        tmuxPane: null,
        pendingHandoff: {
          fromSessionId: "peer",
          queuedAt: "2024-01-15T12:00:00Z",
        },
      });
      store.actions.addSession(first);

      const { pendingHandoff: _, ...newer } = first;
      store.actions.addSession({ ...newer, status: "working", tmuxPane: "%1" });

      expect(store.state.sessions).toHaveLength(1);
      expect(store.state.sessions[0].status).toBe("working");
      expect(store.state.sessions[0].tmuxPane).toBe("%1");
      // Replaced like updateSession does, not merged: an omitted key is gone.
      expect(store.state.sessions[0].pendingHandoff).toBeUndefined();
    });

    it("should fall back to first filtered session when selectedSessionId is null", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
        createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
      ]);

      expect(store.state.selectedSessionId).toBeNull();
      expect(store.selectedSession()?.id).toBe("a");
    });
  });

  describe("preview focus binding", () => {
    it("keeps focus on its row when a hidden stored selection reappears", () => {
      const store = createTUIStore({ groupBy: "none", hideIdle: true });
      store.actions.setSessions([
        createMockSession({ id: "caller", status: "idle", tmuxPane: "%1" }),
        createMockSession({ id: "drawn", status: "working", tmuxPane: "%0" }),
      ]);
      store.actions.applySidebarSelection("caller", null);
      store.actions.enterPreviewFocus();
      expect(store.previewFocusTarget()).toMatchObject({
        sessionId: "drawn",
        pane: "%0",
      });

      store.actions.updateSession(
        createMockSession({ id: "caller", status: "working", tmuxPane: "%1" }),
      );
      expect(store.state.previewFocused).toBe(true);
      expect(store.previewFocusPaused()).toBe(false);
      expect(store.selectedSession()?.id).toBe("drawn");
    });

    it("pauses while the focused row is hidden and resumes when it returns", () => {
      const store = createTUIStore({ groupBy: "none", hideIdle: true });
      store.actions.setSessions([
        createMockSession({ id: "a", status: "working", tmuxPane: "%0" }),
        createMockSession({ id: "b", status: "working", tmuxPane: "%1" }),
      ]);
      store.actions.setSelectedSessionId("a");
      store.actions.enterPreviewFocus();

      // A finished turn: idle (hidden) first, then unread (drawn again).
      store.actions.updateSession(
        createMockSession({ id: "a", status: "idle", tmuxPane: "%0" }),
      );
      expect(store.selectedSession()?.id).toBe("b");
      expect(store.state.previewFocused).toBe(true);
      expect(store.previewFocusPaused()).toBe(true);

      store.actions.updateSession(
        createMockSession({
          id: "a",
          status: "idle",
          attentionState: "unread",
          tmuxPane: "%0",
        }),
      );
      expect(store.selectedSession()?.id).toBe("a");
      expect(store.previewFocusPaused()).toBe(false);
    });

    it("pauses when the focused session moves to another pane", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", status: "working", tmuxPane: "%0" }),
      ]);
      store.actions.enterPreviewFocus();
      store.actions.updateSession(
        createMockSession({ id: "a", status: "working", tmuxPane: "%9" }),
      );
      expect(store.state.previewFocused).toBe(true);
      expect(store.previewFocusPaused()).toBe(true);
    });

    it("follows an intentional retarget", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", status: "working", tmuxPane: "%0" }),
        createMockSession({ id: "b", status: "working", tmuxPane: "%1" }),
      ]);
      store.actions.setSelectedSessionId("a");
      store.actions.enterPreviewFocus();
      store.actions.retargetPreviewFocus(1);
      expect(store.state.previewFocused).toBe(true);
      expect(store.previewFocusPaused()).toBe(false);
      expect(store.previewFocusTarget()).toMatchObject({
        sessionId: "b",
        pane: "%1",
      });
    });

    it("resumes a paused focus on the row Ctrl+N/P lands on", () => {
      const store = createTUIStore({ groupBy: "none", hideIdle: true });
      store.actions.setSessions([
        createMockSession({ id: "a", status: "working", tmuxPane: "%0" }),
        createMockSession({ id: "b", status: "working", tmuxPane: "%1" }),
        createMockSession({ id: "c", status: "working", tmuxPane: "%2" }),
      ]);
      store.actions.setSelectedSessionId("a");
      store.actions.enterPreviewFocus();
      store.actions.updateSession(
        createMockSession({ id: "a", status: "idle", tmuxPane: "%0" }),
      );
      expect(store.previewFocusPaused()).toBe(true);
      store.actions.retargetPreviewFocus(1);
      expect(store.previewFocusPaused()).toBe(false);
      expect(store.previewFocusTarget()).toMatchObject({
        sessionId: "c",
        pane: "%2",
      });
      expect(store.state.selectedSessionId).toBe("c");
    });

    it("stays paused once the focused session is removed, even if its id returns", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "a",
          status: "working",
          tmuxPane: "%0",
          pid: 100,
        }),
        createMockSession({
          id: "b",
          status: "working",
          tmuxPane: "%1",
          pid: 200,
        }),
      ]);
      store.actions.setSelectedSessionId("a");
      store.actions.enterPreviewFocus();
      store.actions.removeSession("a");
      // A pane-tracked id is the pane plus the agent type, so a new agent
      // started in the same pane comes back as the same row id.
      store.actions.addSession(
        createMockSession({
          id: "a",
          status: "working",
          tmuxPane: "%0",
          pid: 300,
        }),
      );
      store.actions.setSelectedSessionId("a");
      expect(store.selectedSession()?.id).toBe("a");
      expect(store.state.previewFocused).toBe(true);
      expect(store.previewFocusPaused()).toBe(true);
    });

    it("pauses when a different process takes the focused row in place", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "a",
          status: "working",
          tmuxPane: "%0",
          pid: 100,
        }),
      ]);
      store.actions.enterPreviewFocus();
      store.actions.updateSession(
        createMockSession({
          id: "a",
          status: "working",
          tmuxPane: "%0",
          pid: 300,
        }),
      );
      expect(store.previewFocusPaused()).toBe(true);
    });

    it("resumes across a reconnect only for the same process", () => {
      const same = createTUIStore({ groupBy: "none" });
      const other = createTUIStore({ groupBy: "none" });
      for (const store of [same, other]) {
        store.actions.setSessions([
          createMockSession({
            id: "a",
            status: "working",
            tmuxPane: "%0",
            pid: 100,
          }),
          createMockSession({
            id: "b",
            status: "working",
            tmuxPane: "%1",
            pid: 200,
          }),
        ]);
        store.actions.setSelectedSessionId("a");
        store.actions.enterPreviewFocus();
        store.actions.setSessions([
          createMockSession({
            id: "b",
            status: "working",
            tmuxPane: "%1",
            pid: 200,
          }),
        ]);
        expect(store.previewFocusPaused()).toBe(true);
      }
      same.actions.setSessions([
        createMockSession({
          id: "a",
          status: "working",
          tmuxPane: "%0",
          pid: 100,
        }),
        createMockSession({
          id: "b",
          status: "working",
          tmuxPane: "%1",
          pid: 200,
        }),
      ]);
      same.actions.setSelectedSessionId("a");
      expect(same.previewFocusPaused()).toBe(false);
      other.actions.setSessions([
        createMockSession({
          id: "a",
          status: "working",
          tmuxPane: "%0",
          pid: 300,
        }),
        createMockSession({
          id: "b",
          status: "working",
          tmuxPane: "%1",
          pid: 200,
        }),
      ]);
      other.actions.setSelectedSessionId("a");
      expect(other.previewFocusPaused()).toBe(true);
    });

    it("brings a focused waiting row back out of its collapsed group", () => {
      const store = createTUIStore({ groupBy: "project", hideIdle: true });
      store.actions.setSessions([
        createMockSession({
          id: "w",
          project: "alpha",
          status: "waiting",
          tmuxPane: "%0",
        }),
        createMockSession({
          id: "a2",
          project: "alpha",
          status: "working",
          tmuxPane: "%2",
        }),
        createMockSession({
          id: "b",
          project: "beta",
          status: "working",
          tmuxPane: "%1",
        }),
      ]);
      store.actions.toggleGroupCollapse("alpha");
      store.actions.setSelectedSessionId("w");
      expect(store.selectedSession()?.id).toBe("w");
      store.actions.enterPreviewFocus();

      // A finished turn: idle (hidden) first, then unread.
      store.actions.updateSession(
        createMockSession({
          id: "w",
          project: "alpha",
          status: "idle",
          tmuxPane: "%0",
        }),
      );
      expect(store.previewFocusPaused()).toBe(true);
      store.actions.updateSession(
        createMockSession({
          id: "w",
          project: "alpha",
          status: "idle",
          attentionState: "unread",
          tmuxPane: "%0",
        }),
      );
      expect(store.selectedSession()?.id).toBe("w");
      expect(store.previewFocusPaused()).toBe(false);
    });

    it("leaves a panel preview's focus alone", () => {
      const store = createTUIStore({ groupBy: "none", hideIdle: true });
      store.actions.setSessions([
        createMockSession({ id: "a", status: "working", tmuxPane: "%0" }),
        createMockSession({ id: "b", status: "working", tmuxPane: "%1" }),
      ]);
      store.actions.enterPanelPreviewFocus();
      store.actions.updateSession(
        createMockSession({ id: "a", status: "idle", tmuxPane: "%0" }),
      );
      expect(store.state.previewFocused).toBe(true);
      expect(store.previewFocusPaused()).toBe(false);
    });
  });

  describe("preview focus on session removal", () => {
    it("removeSession pauses preview focus when the focused session is removed", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
        createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
      ]);

      // Select and focus preview on "b"
      store.actions.moveSelection(1);
      store.actions.enterPreviewFocus();
      expect(store.state.previewFocused).toBe(true);
      expect(store.selectedSession()?.id).toBe("b");

      // Remove the focused session: focus stays, paused, until Tab/Esc.
      store.actions.removeSession("b");
      expect(store.state.previewFocused).toBe(true);
      expect(store.previewFocusPaused()).toBe(true);
      expect(store.selectedSession()?.id).toBe("a");
    });

    it("removeSession should not exit preview focus when a different session is removed", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
        createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
      ]);

      // Focus preview on "a"
      store.actions.enterPreviewFocus();
      expect(store.state.previewFocused).toBe(true);

      // Remove a different session
      store.actions.removeSession("b");
      expect(store.state.previewFocused).toBe(true);
      expect(store.selectedSession()?.id).toBe("a");
    });

    it("setSessions pauses preview focus when the focused session is dropped", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a" }),
        createMockSession({ id: "b" }),
      ]);

      // Select and focus preview on "b"
      store.actions.moveSelection(1);
      store.actions.enterPreviewFocus();
      expect(store.state.previewFocused).toBe(true);

      // Replace sessions without "b": focus stays, paused, until Tab/Esc.
      store.actions.setSessions([createMockSession({ id: "a" })]);
      expect(store.state.previewFocused).toBe(true);
      expect(store.previewFocusPaused()).toBe(true);
      expect(store.state.selectedSessionId).toBeNull();
    });

    it("setSessions should not exit preview focus when focused session is retained", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a" }),
        createMockSession({ id: "b" }),
      ]);

      // Focus preview on "a"
      store.actions.enterPreviewFocus();
      expect(store.state.previewFocused).toBe(true);

      // Replace sessions, keeping "a"
      store.actions.setSessions([
        createMockSession({ id: "a" }),
        createMockSession({ id: "c" }),
      ]);
      expect(store.state.previewFocused).toBe(true);
      expect(store.selectedSession()?.id).toBe("a");
    });
  });

  describe("filteredSessions (fuzzy search)", () => {
    it("should match on project name", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1", project: "my-app" }),
        createMockSession({ id: "s2", project: "other-thing" }),
      ]);

      store.actions.setSearchQuery("my-app");
      const filtered = store.filteredSessions();

      expect(filtered.length).toBe(1);
      expect(filtered[0].session.id).toBe("s1");
    });

    it("should match on gitBranch", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "proj",
          gitBranch: "feat/login",
        }),
        createMockSession({
          id: "s2",
          project: "proj",
          gitBranch: "main",
        }),
      ]);

      store.actions.setSearchQuery("login");
      const filtered = store.filteredSessions();

      expect(filtered.length).toBe(1);
      expect(filtered[0].session.id).toBe("s1");
    });

    it("should not match on tmuxTarget", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "proj",
          tmuxTarget: "main:0.1",
          gitBranch: null,
        }),
      ]);

      store.actions.setSearchQuery("main:0.1");
      const filtered = store.filteredSessions();

      expect(filtered.length).toBe(0);
    });

    it("should return all sessions when search is empty", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1" }),
        createMockSession({ id: "s2" }),
      ]);

      store.actions.setSearchQuery("");
      const filtered = store.filteredSessions();

      expect(filtered.length).toBe(2);
    });

    it("should include paneMatch: false when no pane search results", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1", project: "my-app" }),
      ]);

      store.actions.setSearchQuery("my-app");
      const filtered = store.filteredSessions();

      expect(filtered.length).toBe(1);
      expect(filtered[0].paneMatch).toBe(false);
    });

    it("should include paneMatch: false for all results when query is empty", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1" }),
        createMockSession({ id: "s2" }),
      ]);

      const filtered = store.filteredSessions();

      expect(filtered.length).toBe(2);
      expect(filtered[0].paneMatch).toBe(false);
      expect(filtered[1].paneMatch).toBe(false);
    });

    it("should not crash when searchPaneContent is disabled", () => {
      const store = createTUIStore({ searchPaneContent: false });
      store.actions.setSessions([
        createMockSession({ id: "s1", project: "my-app", tmuxPane: "%1" }),
      ]);

      store.actions.setSearchQuery("my-app");
      const filtered = store.filteredSessions();

      expect(filtered.length).toBe(1);
      expect(filtered[0].paneMatch).toBe(false);
    });

    it("unions transcript matches from /search and sets transcriptMatch/transcriptSnippet", async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        ({
          ok: true,
          json: async () => ({
            results: [
              {
                sessionId: "s1",
                matches: [{ role: "user", snippet: "matched transcript text" }],
              },
            ],
          }),
        }) as unknown as Response) as unknown as typeof fetch;
      try {
        const store = createTUIStore({ groupBy: "none" });
        store.actions.setSessions([
          // Neither session matches the query on metadata; only s1 matches via
          // the mocked transcript search.
          createMockSession({ id: "s1", project: "zzz", gitBranch: null }),
          createMockSession({ id: "s2", project: "yyy", gitBranch: null }),
        ]);
        store.actions.setSearchQuery("transcript");
        await waitForDebounce();

        const filtered = store.filteredSessions();
        const s1 = filtered.find((f) => f.session.id === "s1");
        expect(s1).toBeDefined();
        expect(s1!.transcriptMatch).toBe(true);
        expect(s1!.transcriptSnippet).toBe("matched transcript text");
        expect(filtered.some((f) => f.session.id === "s2")).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it("discards a superseded /search response that resolves out of order (generation guard)", async () => {
      const origFetch = globalThis.fetch;
      // Each query's fetch is held open until we resolve it by hand, so we can
      // land query A's response AFTER query B's and prove the gen guard drops
      // the stale one.
      const resolvers: Record<string, () => void> = {};
      const resultsFor: Record<string, unknown> = {
        alpha: [{ sessionId: "sa", matches: [{ role: "user", snippet: "A" }] }],
        beta: [{ sessionId: "sb", matches: [{ role: "user", snippet: "B" }] }],
      };
      globalThis.fetch = ((url: string) => {
        const q = new URL(url).searchParams.get("q") ?? "";
        return new Promise((resolve) => {
          resolvers[q] = () =>
            resolve({
              ok: true,
              json: async () => ({ results: resultsFor[q] }),
            } as unknown as Response);
        });
      }) as unknown as typeof fetch;

      const settle = () => new Promise((r) => setTimeout(r, 20));

      try {
        const store = createTUIStore({ groupBy: "none" });
        store.actions.setSessions([
          createMockSession({ id: "sa", project: "zzz", gitBranch: null }),
          createMockSession({ id: "sb", project: "yyy", gitBranch: null }),
        ]);

        // Query A fires and its fetch is now in flight (held open).
        store.actions.setSearchQuery("alpha");
        await waitForDebounce();
        // Query B supersedes A; B's fetch fires and we resolve it first.
        store.actions.setSearchQuery("beta");
        await waitForDebounce();
        resolvers.beta();
        await settle();
        // A resolves LATE. The gen guard must drop it (query is now "beta").
        resolvers.alpha();
        await settle();

        const filtered = store.filteredSessions();
        // Cache reflects B, not the stale A response.
        expect(filtered.some((f) => f.session.id === "sb")).toBe(true);
        expect(filtered.some((f) => f.session.id === "sa")).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it("does not fetch /search when searchTranscript is disabled", async () => {
      const origFetch = globalThis.fetch;
      let fetchCalled = false;
      globalThis.fetch = (async () => {
        fetchCalled = true;
        return {
          ok: true,
          json: async () => ({
            results: [
              {
                sessionId: "s1",
                matches: [{ role: "user", snippet: "matched transcript text" }],
              },
            ],
          }),
        } as unknown as Response;
      }) as unknown as typeof fetch;
      try {
        const store = createTUIStore({
          groupBy: "none",
          searchTranscript: false,
        });
        store.actions.setSessions([
          // Metadata doesn't match "transcript"; only the (disabled) /search
          // path could match it.
          createMockSession({ id: "s1", project: "zzz", gitBranch: null }),
        ]);
        store.actions.setSearchQuery("transcript");
        await waitForDebounce();

        expect(fetchCalled).toBe(false);
        // The transcript cache never got populated, so s1 has no match path.
        const filtered = store.filteredSessions();
        expect(filtered.some((f) => f.session.id === "s1")).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it("passes the configured searchPaneLines through to capturePane", async () => {
      capturePaneSpy.mockClear();
      const store = createTUIStore({ groupBy: "none", searchPaneLines: 250 });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "zzz",
          gitBranch: null,
          tmuxPane: "%1",
        }),
      ]);
      store.actions.setSearchQuery("zzz");
      await waitForDebounce();

      expect(capturePaneSpy).toHaveBeenCalledWith("%1", 250);
    });

    it("defaults searchPaneLines to 100 when omitted", async () => {
      capturePaneSpy.mockClear();
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "zzz",
          gitBranch: null,
          tmuxPane: "%1",
        }),
      ]);
      store.actions.setSearchQuery("zzz");
      await waitForDebounce();

      expect(capturePaneSpy).toHaveBeenCalledWith("%1", 100);
    });

    it("reuses cached pane content for a second query within the TTL (issue #55 item 5)", async () => {
      capturePaneSpy.mockClear();
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "zzz",
          gitBranch: null,
          tmuxPane: "%1",
        }),
      ]);

      store.actions.setSearchQuery("zzz");
      await waitForDebounce();
      expect(capturePaneSpy).toHaveBeenCalledTimes(1);

      // A second query change (natural typing pause) well inside the default
      // 2.5s TTL must not re-capture the same pane.
      capturePaneSpy.mockClear();
      store.actions.setSearchQuery("zzzq");
      await waitForDebounce();
      expect(capturePaneSpy).not.toHaveBeenCalled();
    });

    it("re-captures once the pane-content cache TTL has elapsed", async () => {
      capturePaneSpy.mockClear();
      // Tiny TTL so the expiry is observable without a multi-second test.
      const store = createTUIStore({
        groupBy: "none",
        searchPaneCacheTtlMs: 10,
      });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "zzz",
          gitBranch: null,
          tmuxPane: "%1",
        }),
      ]);

      store.actions.setSearchQuery("zzz");
      await waitForDebounce();
      expect(capturePaneSpy).toHaveBeenCalledTimes(1);

      // Let the 10ms TTL lapse, then wait out the 250ms debounce again.
      await new Promise((r) => setTimeout(r, 50));
      capturePaneSpy.mockClear();
      store.actions.setSearchQuery("zzzq");
      await waitForDebounce();
      expect(capturePaneSpy).toHaveBeenCalledTimes(1);
    });

    it("matches an older prompt by substring with a single-span highlight when lastPrompt did not match", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "proj",
          cwd: "/tmp/s1",
          gitBranch: null,
          // The query is absent from the newest prompt ("deploy"), so only
          // the older prompt matches (by substring, not fuzzy).
          lastPrompt: "deploy",
          prompts: ["please refactor the parser", "deploy"],
        }),
      ]);

      store.actions.setSearchQuery("refactor the parser");
      const filtered = store.filteredSessions();

      expect(filtered.length).toBe(1);
      expect(filtered[0].session.id).toBe("s1");
      // Substring match: exactly one contiguous <b> span around the query,
      // not scattered fuzzy characters.
      expect(filtered[0].highlights?.prompts).toBe(
        "please <b>refactor the parser</b>",
      );
      // The newest prompt itself did not match the query.
      expect(filtered[0].highlights?.lastPrompt).toBeNull();
    });

    it("normalizes a multi-line prompt to a single line before matching/highlighting", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "proj",
          cwd: "/tmp/s1",
          gitBranch: null,
          lastPrompt: "unrelated newest",
          prompts: ["line one\nfind MERGEABLE here\nline three"],
        }),
      ]);

      store.actions.setSearchQuery("mergeable");
      const filtered = store.filteredSessions();

      expect(filtered.length).toBe(1);
      const highlighted = filtered[0].highlights?.prompts;
      // Single line (embedded newlines collapsed) with the <b> span intact,
      // so it can't wrap/overlap in the height-1 row.
      expect(highlighted).toBe(
        "line one find <b>MERGEABLE</b> here line three",
      );
      expect(highlighted).not.toContain("\n");
    });

    it("highlights a lastPrompt substring hit as a single normalized span", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "proj",
          cwd: "/tmp/s1",
          gitBranch: null,
          // Multi-line lastPrompt (task notification): normalized to one line.
          lastPrompt: "review this\nMERGEABLE check\ndone",
          prompts: ["review this\nMERGEABLE check\ndone"],
        }),
      ]);

      store.actions.setSearchQuery("mergeable");
      const hl = store.filteredSessions()[0].highlights?.lastPrompt;
      // One clean bold span on normalized text, not fuzzysort scatter markup.
      expect(hl).toBe("review this <b>MERGEABLE</b> check done");
      expect(hl).not.toContain("\n");
    });

    it("renders no lastPrompt highlight for a scatter-only fuzzy match (membership only)", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "proj",
          cwd: "/tmp/s1",
          gitBranch: null,
          // Contains m,e,r,g,e,a,b,l,e as a scattered subsequence (fuzzysort
          // matches it, so the row is a member) but NOT the substring
          // "mergeable", so nothing should render highlighted.
          lastPrompt: "make every rug generate a big lovely edge",
          prompts: ["make every rug generate a big lovely edge"],
        }),
      ]);

      store.actions.setSearchQuery("mergeable");
      const filtered = store.filteredSessions();
      // Fuzzy match still makes it a member...
      expect(filtered.map((f) => f.session.id)).toEqual(["s1"]);
      // ...but the scatter-only hit renders no highlight (plain lastPrompt).
      expect(filtered[0].highlights?.lastPrompt).toBeNull();
      expect(filtered[0].highlights?.prompts).toBeNull();
    });

    it("does not scatter-match a prompt (substring, not fuzzy, over the prompt index)", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({
          id: "hit",
          project: "proj",
          cwd: "/tmp/hit",
          gitBranch: null,
          lastPrompt: "is this mergeable now",
          prompts: ["is this mergeable now"],
        }),
        createMockSession({
          id: "scatter",
          project: "proj",
          cwd: "/tmp/scatter",
          gitBranch: null,
          // lastPrompt (a fuzzy key) has no relation to the query; the only
          // link is the prompt "merge available table", which contains
          // m,e,r,g,e,a,b,l,e as a scattered subsequence but NOT the contiguous
          // substring "mergeable". Fuzzy over a joined haystack would have
          // matched it; substring must not.
          lastPrompt: "zzz",
          prompts: ["merge available table"],
        }),
      ]);

      store.actions.setSearchQuery("mergeable");
      const filtered = store.filteredSessions();

      expect(filtered.map((f) => f.session.id)).toEqual(["hit"]);
    });

    describe("relevance ranking (issue #50)", () => {
      it("ranks an idle identity match above a waiting transcript-only match", async () => {
        const origFetch = globalThis.fetch;
        globalThis.fetch = (async () =>
          ({
            ok: true,
            json: async () => ({
              results: [
                {
                  sessionId: "noisy",
                  matches: [{ role: "user", snippet: "ccmux mentioned once" }],
                },
              ],
            }),
          }) as unknown as Response) as unknown as typeof fetch;
        try {
          const store = createTUIStore({ groupBy: "none" });
          store.actions.setSessions([
            // Waiting sorts first in the base order, but its only match is a
            // deep transcript hit; the idle session's project IS the query.
            createMockSession({
              id: "noisy",
              status: "waiting",
              attentionType: "permission",
              project: "other-thing",
              cwd: "/tmp/noisy",
              gitBranch: null,
            }),
            createMockSession({
              id: "target",
              status: "idle",
              project: "ccmux",
              cwd: "/tmp/target",
              gitBranch: null,
            }),
          ]);
          store.actions.setSearchQuery("ccmux");
          await waitForDebounce();

          const filtered = store.filteredSessions();
          expect(filtered.map((f) => f.session.id)).toEqual([
            "target",
            "noisy",
          ]);
          expect(filtered[0].primarySource).toBe("identity");
          expect(filtered[1].primarySource).toBe("transcript");
          expect(filtered[0].score!).toBeGreaterThan(filtered[1].score!);
        } finally {
          globalThis.fetch = origFetch;
        }
      });

      it("scores a newer matching prompt above an older one", () => {
        const store = createTUIStore({ groupBy: "none" });
        store.actions.setSessions([
          // "stale" matched the query several prompts ago and sorts first in
          // the base order (newer statusChangedAt); "fresh" matched in its
          // newest prompt and must outrank it.
          createMockSession({
            id: "stale",
            project: "px",
            cwd: "/tmp/x1",
            gitBranch: null,
            statusChangedAt: "2024-01-01T13:00:00Z",
            lastPrompt: "something else",
            prompts: ["fix the flaky test", "something else"],
          }),
          createMockSession({
            id: "fresh",
            project: "py",
            cwd: "/tmp/x2",
            gitBranch: null,
            statusChangedAt: "2024-01-01T12:00:00Z",
            lastPrompt: "fix the flaky test again",
            prompts: ["something else", "fix the flaky test again"],
          }),
        ]);

        store.actions.setSearchQuery("flaky test");
        const filtered = store.filteredSessions();
        expect(filtered.map((f) => f.session.id)).toEqual(["fresh", "stale"]);
        expect(filtered[0].primarySource).toBe("prompt");
      });

      it("adds a cross-source bonus that breaks ties but cannot jump a tier", () => {
        const store = createTUIStore({ groupBy: "none" });
        store.actions.setSessions([
          // Identical identity match; "single" sorts first in the base order
          // (newer statusChangedAt) but "corroborated" also matches on its
          // prompt, so its bonus wins the tie.
          createMockSession({
            id: "single",
            project: "ccmux",
            cwd: "/tmp/a",
            gitBranch: null,
            statusChangedAt: "2024-01-01T13:00:00Z",
          }),
          createMockSession({
            id: "corroborated",
            project: "ccmux",
            cwd: "/tmp/b",
            gitBranch: null,
            statusChangedAt: "2024-01-01T12:00:00Z",
            lastPrompt: "wire ccmux into tmux",
            prompts: ["wire ccmux into tmux"],
          }),
        ]);

        store.actions.setSearchQuery("ccmux");
        const filtered = store.filteredSessions();
        expect(filtered.map((f) => f.session.id)).toEqual([
          "corroborated",
          "single",
        ]);
        // Both are identity-tier; the bonus is 50 per extra source, far less
        // than the 1000-point tier gap.
        expect(filtered[0].primarySource).toBe("identity");
        expect(filtered[0].matchSources).toEqual(["identity", "prompt"]);
        expect(filtered[0].score! - filtered[1].score!).toBe(50);
      });

      it("keeps the waiting-first base order as the tiebreak for equal scores", () => {
        const store = createTUIStore({ groupBy: "none" });
        store.actions.setSessions([
          createMockSession({
            id: "idle-match",
            status: "idle",
            project: "ccmux",
            cwd: "/tmp/a",
            gitBranch: null,
          }),
          createMockSession({
            id: "waiting-match",
            status: "waiting",
            attentionType: "permission",
            project: "ccmux",
            cwd: "/tmp/b",
            gitBranch: null,
          }),
        ]);

        store.actions.setSearchQuery("ccmux");
        const filtered = store.filteredSessions();
        // Same project text, same query: identical scores. The stable sort
        // leaves the upstream waiting-first order in place.
        expect(filtered[0].score).toBe(filtered[1].score);
        expect(filtered.map((f) => f.session.id)).toEqual([
          "waiting-match",
          "idle-match",
        ]);
      });

      it("attaches no score on the empty-query path and keeps the base order", () => {
        const store = createTUIStore({ groupBy: "none" });
        store.actions.setSessions([
          createMockSession({
            id: "waiting",
            status: "waiting",
            attentionType: "permission",
          }),
          createMockSession({ id: "idle", status: "idle" }),
        ]);

        const filtered = store.filteredSessions();
        expect(filtered.map((f) => f.session.id)).toEqual(["waiting", "idle"]);
        expect(filtered[0].score).toBeUndefined();
        expect(filtered[0].matchSources).toBeUndefined();
        expect(filtered[0].primarySource).toBeUndefined();
      });

      it("makes the tmux session name searchable via the group key under session grouping", () => {
        const store = createTUIStore({ groupBy: "session" });
        store.actions.setSessions([
          createMockSession({
            id: "s1",
            project: "proj",
            cwd: "/tmp/s1",
            gitBranch: null,
            tmuxPane: "%1",
            tmuxTarget: "sidequest:0.1",
          }),
          createMockSession({
            id: "s2",
            project: "proj",
            cwd: "/tmp/s2",
            gitBranch: null,
            tmuxPane: "%2",
            tmuxTarget: "other:0.1",
          }),
        ]);

        store.actions.setSearchQuery("sidequest");
        const filtered = store.filteredSessions();
        expect(filtered.map((f) => f.session.id)).toEqual(["s1"]);
        expect(filtered[0].primarySource).toBe("identity");
      });

      it("keeps the selection pinned by id when a late transcript result re-ranks the list", async () => {
        const origFetch = globalThis.fetch;
        globalThis.fetch = (async () =>
          ({
            ok: true,
            json: async () => ({
              results: [
                {
                  sessionId: "s2",
                  matches: [{ role: "user", snippet: "shared-dir noted" }],
                },
              ],
            }),
          }) as unknown as Response) as unknown as typeof fetch;
        try {
          const store = createTUIStore({ groupBy: "none" });
          store.actions.setSessions([
            // Both match only on the identical cwd (equal scores); s1 leads
            // on the base-order tiebreak until s2's transcript hit lands and
            // its +50 bonus flips the order.
            createMockSession({
              id: "s1",
              project: "px",
              cwd: "/tmp/shared-dir",
              gitBranch: null,
              statusChangedAt: "2024-01-01T13:00:00Z",
            }),
            createMockSession({
              id: "s2",
              project: "py",
              cwd: "/tmp/shared-dir",
              gitBranch: null,
              statusChangedAt: "2024-01-01T12:00:00Z",
            }),
          ]);
          store.actions.setSearchQuery("shared-dir");
          expect(store.filteredSessions().map((f) => f.session.id)).toEqual([
            "s1",
            "s2",
          ]);
          // Select s1 (index 0), then let the async transcript result land.
          store.actions.setSelectedIndex(0);
          expect(store.state.selectedSessionId).toBe("s1");
          await waitForDebounce();

          const filtered = store.filteredSessions();
          expect(filtered.map((f) => f.session.id)).toEqual(["s2", "s1"]);
          // The re-rank moved the rows, not the selection: still s1, now at
          // index 1.
          expect(store.state.selectedSessionId).toBe("s1");
          expect(store.selectedSession()?.id).toBe("s1");
          expect(store.selectedIndex()).toBe(1);
        } finally {
          globalThis.fetch = origFetch;
        }
      });
    });
  });

  describe("grouping", () => {
    it("should produce flat items with headers when groupBy is project", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "alpha" }),
        createMockSession({ id: "c", project: "beta" }),
      ]);

      const items = store.flatItems();
      // header(alpha) + 2 sessions + header(beta) + 1 session
      expect(items).toHaveLength(5);
      expect(items[0].type).toBe("header");
      expect(items[1].type).toBe("session");
      expect(items[2].type).toBe("session");
      expect(items[3].type).toBe("header");
      expect(items[4].type).toBe("session");
    });

    it("should produce flat items without headers when groupBy is none", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a" }),
        createMockSession({ id: "b" }),
      ]);

      const items = store.flatItems();
      expect(items).toHaveLength(2);
      expect(items.every((i) => i.type === "session")).toBe(true);
    });

    it("should navigate through headers and sessions with moveSelection", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // items: [header(alpha), session(a), header(beta), session(b)]
      // Initial state: nothing explicitly selected, falls back to index 0
      expect(store.selectedIndex()).toBe(0);

      // Move to session(a)
      store.actions.moveSelection(1);
      expect(store.selectedIndex()).toBe(1);
      expect(store.selectedSession()?.id).toBe("a");

      // Move to header(beta)
      store.actions.moveSelection(1);
      expect(store.selectedIndex()).toBe(2);
      expect(store.selectedHeaderKey()).toBe("beta");

      // Move to session(b)
      store.actions.moveSelection(1);
      expect(store.selectedIndex()).toBe(3);
      expect(store.selectedSession()?.id).toBe("b");
    });

    it("should collapse and expand groups", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "alpha" }),
        createMockSession({ id: "c", project: "beta" }),
      ]);

      expect(store.flatItems()).toHaveLength(5);

      store.actions.toggleGroupCollapse("alpha");
      // header(alpha, collapsed) + header(beta) + session(c)
      expect(store.flatItems()).toHaveLength(3);

      store.actions.toggleGroupCollapse("alpha");
      expect(store.flatItems()).toHaveLength(5);
    });

    it("marks only visible rows, not children of a collapsed group", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "alpha" }),
        createMockSession({ id: "c", project: "beta" }),
      ]);
      store.actions.toggleGroupCollapse("alpha");
      store.actions.markAllSessions();
      expect([...store.state.markedSessions].sort()).toEqual(["c"]);
    });

    it("should move selection to header when collapsing group with selected child", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "alpha" }),
      ]);

      // Select session "a"
      store.actions.moveSelection(1); // move to first session
      expect(store.selectedSession()?.id).toBe("a");

      // Collapse the group
      store.actions.toggleGroupCollapse("alpha");
      expect(store.selectedHeaderKey()).toBe("alpha");
      expect(store.state.selectedSessionId).toBeNull();
    });

    it("should collapse all and expand all", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // 2 headers + 2 sessions = 4
      expect(store.flatItems()).toHaveLength(4);

      store.actions.collapseAll();
      // 2 headers only
      expect(store.flatItems()).toHaveLength(2);

      store.actions.expandAll();
      expect(store.flatItems()).toHaveLength(4);
    });

    it.each(["waiting", "working", "idle"] as const)(
      "collapseAll preserves only a waiting selection: %s",
      (status) => {
        const store = createTUIStore({ groupBy: "project" });
        store.actions.setSessions([
          createMockSession({ id: "selected", project: "alpha", status }),
          createMockSession({
            id: "sibling",
            project: "alpha",
            status: "idle",
          }),
          createMockSession({ id: "other", project: "beta", status: "idle" }),
        ]);
        store.actions.setSelectedSessionId("selected");

        store.actions.collapseAll();

        expect([...store.collapsedGroups()].sort()).toEqual(["alpha", "beta"]);
        const selectedItem = store.flatItems()[store.selectedIndex()];
        if (status === "waiting") {
          expect(store.selectedSession()?.id).toBe("selected");
          expect(store.selectedHeaderKey()).toBeNull();
          expect(selectedItem?.type).toBe("session");
          if (selectedItem?.type === "session") {
            expect(selectedItem.filteredSession.session.id).toBe("selected");
          }
        } else {
          expect(store.state.selectedSessionId).toBeNull();
          expect(selectedItem?.type).toBe("header");
        }
      },
    );

    it("should collapse parent group from session", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "alpha" }),
      ]);

      // Select session "a"
      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("a");

      store.actions.collapseParent();
      expect(store.selectedHeaderKey()).toBe("alpha");
      expect(store.collapsedGroups().has("alpha")).toBe(true);
    });

    it("should restore collapsed groups from options", () => {
      const store = createTUIStore({
        groupBy: "project",
        collapsedGroups: ["alpha"],
      });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // alpha collapsed: header(alpha) + header(beta) + session(b) = 3
      expect(store.flatItems()).toHaveLength(3);
      expect(store.collapsedGroups().has("alpha")).toBe(true);
    });

    it("should persist collapsed groups on toggle", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "project",
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      store.actions.toggleGroupCollapse("alpha");
      await waitForDebounce();
      expect(persisted).toContainEqual({ collapsedGroups: ["alpha"] });

      // Uncollapse should persist empty
      store.actions.toggleGroupCollapse("alpha");
      await waitForDebounce();
      expect(persisted).toContainEqual({ collapsedGroups: [] });
    });

    it("should persist collapsed groups on collapseAll and expandAll", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "project",
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      store.actions.collapseAll();
      await waitForDebounce();
      const collapsed = persisted.find((p) => "collapsedGroups" in p);
      expect(collapsed?.collapsedGroups).toEqual(
        expect.arrayContaining(["alpha", "beta"]),
      );

      store.actions.expandAll();
      await waitForDebounce();
      expect(persisted).toContainEqual({ collapsedGroups: [] });
    });

    for (const groupBy of ["project", "cwd", "session", "window"] as const) {
      const alpha = createMockSession({
        id: "a",
        project: "alpha",
        cwd: "/alpha",
        tmuxTarget: "alpha:0.0",
        status: "waiting",
      });
      const beta = createMockSession({
        id: "b",
        project: "beta",
        cwd: "/beta",
        tmuxTarget: "beta:0.0",
        status: "waiting",
      });
      const alphaKey = groupKeyOf(alpha, groupBy, {});
      const betaKey = groupKeyOf(beta, groupBy, {});

      it(`preserves an all-waiting ${groupBy} group across persistence and reload`, async () => {
        let saved: string[] | undefined;
        const store = createTUIStore({
          groupBy,
          collapsedGroups: [alphaKey, betaKey, "stale"],
          onPersistState: (updates) => {
            saved = updates.collapsedGroups;
          },
        });
        store.actions.setSessions([{ ...alpha }, { ...beta }]);
        store.actions.setSelectedSessionId("b");
        store.actions.updateSession({ ...beta, status: "working" });
        await waitForDebounce();

        expect(saved).toEqual([alphaKey]);
        store.actions.reloadUIState({ collapsedGroups: saved });
        store.actions.updateSession({ ...alpha, status: "working" });
        expect(store.collapsedGroups().has(alphaKey)).toBe(true);
        expect(
          store
            .flatItems()
            .some(
              (item) =>
                item.type === "session" &&
                item.filteredSession.session.id === "a",
            ),
        ).toBe(false);
      });

      it(`collapseAll includes an all-waiting ${groupBy} group`, () => {
        const store = createTUIStore({ groupBy });
        store.actions.setSessions([{ ...alpha }, { ...beta, status: "idle" }]);
        expect(
          store.state.sessions.find((session) => session.id === "a")?.status,
        ).toBe("waiting");
        store.actions.setSelectedSessionId("b");
        store.actions.collapseAll();
        expect([...store.collapsedGroups()].sort()).toEqual(
          [alphaKey, betaKey].sort(),
        );
        store.actions.updateSession({ ...alpha, status: "working" });
        expect(
          store
            .flatItems()
            .some(
              (item) =>
                item.type === "session" &&
                item.filteredSession.session.id === "a",
            ),
        ).toBe(false);
      });
    }

    it("should persist collapsed groups on collapseParent", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "project",
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      store.actions.moveSelection(1); // select session "a"
      store.actions.collapseParent();
      await waitForDebounce();
      const collapsed = persisted.find((p) => "collapsedGroups" in p);
      expect(collapsed?.collapsedGroups).toEqual(["alpha"]);
    });

    it("should persist collapsed groups on expandGroup", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "project",
        collapsedGroups: ["alpha", "beta"],
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      store.actions.expandGroup("alpha");
      await waitForDebounce();
      expect(persisted).toContainEqual({ collapsedGroups: ["beta"] });
    });

    it("should prune stale collapsed groups on persist", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "project",
        collapsedGroups: ["stale-group"],
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
      ]);

      // Toggle alpha to trigger persistence; "stale-group" should be pruned
      store.actions.toggleGroupCollapse("alpha");
      await waitForDebounce();
      expect(persisted).toContainEqual({ collapsedGroups: ["alpha"] });
    });

    it("keeps band preview members but refuses a band bulk-kill", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha", status: "waiting" }),
        createMockSession({ id: "b", project: "beta", status: "waiting" }),
      ]);
      store.actions.moveSelection(-999);
      expect(store.selectedGroupHeader()?.groupKey).toBe(NEEDS_YOU_GROUP_KEY);
      expect(store.selectedGroupSessions()).toHaveLength(2);
      store.actions.showGroupKillDialog(NEEDS_YOU_GROUP_KEY);
      expect(store.state.confirmMode).toBe(false);
      // Explicit selections in other views are independent of this header.
      store.actions.showConfirmDialog(null, "kill-group", ["a"]);
      expect(store.state.confirmMode).toBe(true);
      expect(store.state.confirmSessionIds).toEqual(["a"]);
    });

    it("makes the flat list's band-ending header inert to group actions", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "none",
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });
      store.actions.setSessions([
        createMockSession({ id: "a", status: "waiting" }),
        createMockSession({ id: "b", status: "working" }),
        createMockSession({ id: "c", status: "idle" }),
      ]);
      // band header, a, sessions header, b, c
      store.actions.setSelectedIndex(2);
      expect(store.selectedGroupHeader()?.groupKey).toBe(SESSIONS_GROUP_KEY);
      expect(store.selectedGroupSessions().map((s) => s.id)).toEqual([
        "b",
        "c",
      ]);
      store.actions.showGroupKillDialog(SESSIONS_GROUP_KEY);
      expect(store.state.confirmMode).toBe(false);
      store.actions.toggleGroupCollapse(SESSIONS_GROUP_KEY);
      expect(store.collapsedGroups().size).toBe(0);
      expect(store.flatItems()).toHaveLength(5);
      await waitForDebounce();
      expect(persisted.some((u) => "collapsedGroups" in u)).toBe(false);
    });

    it("collapse-all skips the band when leaving a non-waiting row", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha", status: "waiting" }),
        createMockSession({ id: "b", project: "beta", status: "working" }),
      ]);
      store.actions.setSelectedSessionId("b");
      store.actions.collapseAll();
      expect(store.selectedGroupHeader()?.groupKey).toBe("beta");
      expect(store.selectedGroupSessions().map((s) => s.id)).toEqual(["b"]);
    });

    it.each(["project", "cwd", "session", "window"] as const)(
      "moves a hidden waiting home group and persists its %s order",
      async (groupBy) => {
        const persisted: unknown[] = [];
        const store = createTUIStore({
          groupBy,
          onPersistState: (s) => {
            persisted.push(s);
          },
        });
        const sessions = ["alpha", "beta", "charlie"].map((project) =>
          createMockSession({
            id: project,
            project,
            cwd: `/code/${project}`,
            tmuxTarget: `${project}:0.0`,
            status: "waiting",
          }),
        );
        store.actions.setSessions(sessions.map((s) => ({ ...s })));
        store.actions.setSelectedSessionId("beta");
        const keys = sessions.map((s) => groupKeyOf(s, groupBy, {}));
        store.actions.moveGroupDown(keys[1]!, "beta");
        expect(store.pinnedGroups()).toEqual([keys[0], keys[2], keys[1]]);
        expect(store.selectedSession()?.id).toBe("beta");
        expect(headerLabels(store.flatItems())).toEqual(["needs attention"]);
        await waitForDebounce();
        expect(persisted).toContainEqual({
          pinnedGroups: [keys[0], keys[2], keys[1]],
        });
        store.actions.setSessions(
          sessions.map((s) => ({ ...s, status: "working" })),
        );
        expect(
          store
            .flatItems()
            .filter((i) => i.type === "header")
            .map((i) => i.groupKey),
        ).toEqual([keys[0], keys[2], keys[1]]);
        expect(store.selectedSession()?.id).toBe("beta");
      },
    );

    it("should move group up by swapping with group above", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      // Natural order: alpha, beta, charlie (all idle, alphabetical)
      const headersBefore = store
        .flatItems()
        .filter((i) => i.type === "header");
      expect(
        headersBefore[0].type === "header" && headersBefore[0].groupKey,
      ).toBe("alpha");

      // Move beta up: swaps with alpha -> beta, alpha, charlie
      store.actions.moveGroupUp("beta");

      const headersAfter = store.flatItems().filter((i) => i.type === "header");
      expect(
        headersAfter[0].type === "header" && headersAfter[0].groupKey,
      ).toBe("beta");
      expect(
        headersAfter[1].type === "header" && headersAfter[1].groupKey,
      ).toBe("alpha");
      expect(
        headersAfter[2].type === "header" && headersAfter[2].groupKey,
      ).toBe("charlie");
    });

    it("should move group down by swapping with group below", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      // Move alpha down: swaps with beta -> beta, alpha, charlie
      store.actions.moveGroupDown("alpha");

      const headersAfter = store.flatItems().filter((i) => i.type === "header");
      expect(
        headersAfter[0].type === "header" && headersAfter[0].groupKey,
      ).toBe("beta");
      expect(
        headersAfter[1].type === "header" && headersAfter[1].groupKey,
      ).toBe("alpha");
      expect(
        headersAfter[2].type === "header" && headersAfter[2].groupKey,
      ).toBe("charlie");
    });

    it("should unpin groups when moved back to natural position", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // Move beta up (out of natural order)
      store.actions.moveGroupUp("beta");
      expect(store.pinnedGroups().length).toBeGreaterThan(0);

      // Move beta back down (restores natural order)
      store.actions.moveGroupDown("beta");
      expect(store.pinnedGroups()).toEqual([]);
    });

    it("should no-op when moving first group up", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
      ]);

      store.actions.moveGroupUp("alpha");
      expect(store.pinnedGroups()).toEqual([]);
    });

    it("should no-op when moving last group down", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
      ]);

      store.actions.moveGroupDown("alpha");
      expect(store.pinnedGroups()).toEqual([]);
    });

    it("should sort groups alphabetically regardless of status", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha", status: "idle" }),
        createMockSession({
          id: "b",
          project: "beta",
          status: "waiting",
          attentionType: "permission",
        }),
      ]);

      const headers = store.flatItems().filter((i) => i.type === "header");
      // The band precedes alphabetical groups; beta has no rows left.
      expect(headers.map((header) => header.label)).toEqual([
        "needs attention",
        "alpha",
      ]);
    });

    it("should move a group multiple positions with repeated moves", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
        createMockSession({ id: "d", project: "delta" }),
      ]);

      // Natural: alpha, beta, charlie, delta
      // Move delta to the top with 3 successive moves up
      store.actions.moveGroupUp("delta");
      store.actions.moveGroupUp("delta");
      store.actions.moveGroupUp("delta");

      const headers = store.flatItems().filter((i) => i.type === "header");
      expect(headers[0].type === "header" && headers[0].groupKey).toBe("delta");
      expect(headers[1].type === "header" && headers[1].groupKey).toBe("alpha");
      expect(headers[2].type === "header" && headers[2].groupKey).toBe("beta");
      expect(headers[3].type === "header" && headers[3].groupKey).toBe(
        "charlie",
      );

      // Extra move up should no-op (already at top)
      store.actions.moveGroupUp("delta");
      const headersAfter = store.flatItems().filter((i) => i.type === "header");
      expect(
        headersAfter[0].type === "header" && headersAfter[0].groupKey,
      ).toBe("delta");
    });

    it("should move groups when some are collapsed", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "alpha" }),
        createMockSession({ id: "c", project: "beta" }),
        createMockSession({ id: "d", project: "charlie" }),
      ]);

      // Collapse alpha (hides its 2 sessions)
      store.actions.toggleGroupCollapse("alpha");
      const itemsBefore = store.flatItems();
      // header(alpha, collapsed) + header(beta) + session(c) + header(charlie) + session(d)
      expect(itemsBefore).toHaveLength(5);

      // Move charlie up past beta
      store.actions.moveGroupUp("charlie");

      const headers = store.flatItems().filter((i) => i.type === "header");
      expect(headers[0].type === "header" && headers[0].groupKey).toBe("alpha");
      expect(headers[1].type === "header" && headers[1].groupKey).toBe(
        "charlie",
      );
      expect(headers[2].type === "header" && headers[2].groupKey).toBe("beta");

      // Alpha should still be collapsed
      expect(store.collapsedGroups().has("alpha")).toBe(true);
    });

    it("should allow moving groups during search but operate on filtered groups", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha", cwd: "/path/alpha" }),
        createMockSession({ id: "b", project: "beta", cwd: "/path/beta" }),
        createMockSession({
          id: "c",
          project: "charlie",
          cwd: "/path/charlie",
        }),
      ]);

      // Search filters to matching sessions only
      store.actions.setSearchQuery("alpha");
      const filtered = store.filteredSessions();
      expect(filtered.length).toBe(1);

      // Only one group visible during search, move is a no-op
      store.actions.moveGroupUp("alpha");
      expect(store.pinnedGroups()).toEqual([]);

      // Exit search, verify original groups are intact
      store.actions.exitSearchMode();
      const headers = store.flatItems().filter((i) => i.type === "header");
      expect(headers).toHaveLength(3);
      expect(headers[0].type === "header" && headers[0].groupKey).toBe("alpha");
    });

    it("should follow selection when moving group multiple times", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      // Move charlie up twice - selection should follow
      store.actions.moveGroupUp("charlie");
      expect(store.selectedHeaderKey()).toBe("charlie");

      store.actions.moveGroupUp("charlie");
      expect(store.selectedHeaderKey()).toBe("charlie");

      // charlie is now at position 0
      expect(store.selectedIndex()).toBe(0);
    });

    it("should prune stale pinned keys when sessions are removed", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      // Pin beta to top
      store.actions.moveGroupUp("beta");
      expect(store.pinnedGroups().includes("beta")).toBe(true);

      // Remove all beta sessions
      store.actions.removeSession("b");

      // Move alpha down to trigger computePinnedFromOrder (which prunes stale keys)
      store.actions.moveGroupDown("alpha");

      // beta should be pruned from pinned since it has no sessions
      expect(store.pinnedGroups().includes("beta")).toBe(false);
    });

    it("should compute minimal pinned set (only pin what differs from natural order)", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
        createMockSession({ id: "d", project: "delta" }),
      ]);

      // Natural order: alpha, beta, charlie, delta
      // Move beta above alpha: beta, alpha, charlie, delta
      // Only beta and alpha need pinning (charlie and delta match natural tail)
      store.actions.moveGroupUp("beta");
      expect(store.pinnedGroups()).toEqual(["beta", "alpha"]);
    });

    it("should clear all pins when order matches natural order", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // Move beta up: beta, alpha (pinned: ["beta", "alpha"])
      store.actions.moveGroupUp("beta");
      expect(store.pinnedGroups().length).toBeGreaterThan(0);

      // Move beta back down: alpha, beta (matches natural, pins cleared)
      store.actions.moveGroupDown("beta");
      expect(store.pinnedGroups()).toEqual([]);
    });

    it("should handle moving with groupBy none as no-op", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      store.actions.moveGroupUp("alpha");
      store.actions.moveGroupDown("beta");
      expect(store.pinnedGroups()).toEqual([]);
      // No headers in flat items
      expect(store.flatItems().every((i) => i.type === "session")).toBe(true);
    });

    it("should preserve pinned order across session additions", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // Pin beta first
      store.actions.moveGroupUp("beta");
      const headersBefore = store
        .flatItems()
        .filter((i) => i.type === "header");
      expect(
        headersBefore[0].type === "header" && headersBefore[0].groupKey,
      ).toBe("beta");

      // Add a new session in a new group
      store.actions.addSession(
        createMockSession({ id: "c", project: "charlie" }),
      );

      // beta should still be first (pinned), then alpha, then charlie (alphabetical unpinned)
      const headersAfter = store.flatItems().filter((i) => i.type === "header");
      expect(
        headersAfter[0].type === "header" && headersAfter[0].groupKey,
      ).toBe("beta");
      expect(
        headersAfter[1].type === "header" && headersAfter[1].groupKey,
      ).toBe("alpha");
      expect(
        headersAfter[2].type === "header" && headersAfter[2].groupKey,
      ).toBe("charlie");
    });

    it("should move group when triggered from a session row", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      // Move beta's group up via session id
      store.actions.moveGroupUp("beta", "b");

      const headers = store.flatItems().filter((i) => i.type === "header");
      expect(headers[0].type === "header" && headers[0].groupKey).toBe("beta");
      expect(headers[1].type === "header" && headers[1].groupKey).toBe("alpha");
    });

    it("should preserve session selection when moving from a session row", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // Select session b (index 1 = header(alpha), 2 = session(a), 3 = header(beta), 4 = session(b))
      store.actions.setSelectedIndex(3); // header(beta)
      store.actions.moveSelection(1); // session(b)
      store.actions.moveGroupUp("beta", "b");

      // Selection should stay on the session, not jump to header
      expect(store.state.selectedSessionId).toBe("b");
      expect(store.selectedHeaderKey()).toBeNull();
    });

    it("should move group down when triggered from a session row", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      // Move alpha's group down via session id
      store.actions.moveGroupDown("alpha", "a");

      const headers = store.flatItems().filter((i) => i.type === "header");
      expect(headers[0].type === "header" && headers[0].groupKey).toBe("beta");
      expect(headers[1].type === "header" && headers[1].groupKey).toBe("alpha");

      // Selection stays on the session
      expect(store.state.selectedSessionId).toBe("a");
      expect(store.selectedHeaderKey()).toBeNull();
    });

    it("should no-op at boundary when triggered from a session row", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // Try moving last group down from session row
      store.actions.setSelectedIndex(3); // header(beta)
      store.actions.moveSelection(1); // session(b)
      store.actions.moveGroupDown("beta", "b");

      // Order unchanged
      const headers = store.flatItems().filter((i) => i.type === "header");
      expect(headers[0].type === "header" && headers[0].groupKey).toBe("alpha");
      expect(headers[1].type === "header" && headers[1].groupKey).toBe("beta");

      // Selection still on session b
      expect(store.state.selectedSessionId).toBe("b");
    });

    it("should select header when moving from a header row", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // Move without sessionId (from header)
      store.actions.moveGroupUp("beta");

      expect(store.state.selectedSessionId).toBeNull();
      expect(store.selectedHeaderKey()).toBe("beta");
    });
  });

  describe("moveGroupToEdge", () => {
    it("should move group to top", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      // Natural order: alpha, beta, charlie
      store.actions.moveGroupToEdge("charlie", "top");

      expect(headerLabels(store.flatItems())).toEqual([
        "charlie",
        "alpha",
        "beta",
      ]);
    });

    it("should move group to bottom", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      // Natural order: alpha, beta, charlie
      store.actions.moveGroupToEdge("alpha", "bottom");

      expect(headerLabels(store.flatItems())).toEqual([
        "beta",
        "charlie",
        "alpha",
      ]);
    });

    it("should no-op when group is already at top", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      store.actions.moveGroupToEdge("alpha", "top");
      expect(store.pinnedGroups()).toEqual([]);
    });

    it("should no-op when group is already at bottom", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      store.actions.moveGroupToEdge("beta", "bottom");
      expect(store.pinnedGroups()).toEqual([]);
    });

    it("should no-op when groupBy is none", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
      ]);

      store.actions.moveGroupToEdge("alpha", "top");
      expect(store.pinnedGroups()).toEqual([]);
    });

    it("should follow selection to moved group header", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      store.actions.moveGroupToEdge("charlie", "top");

      expect(store.selectedHeaderKey()).toBe("charlie");
      expect(store.state.selectedSessionId).toBeNull();
    });

    it("should follow selection to session when sessionId is provided", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "c", project: "charlie" }),
      ]);

      store.actions.moveGroupToEdge("charlie", "top", "c");

      expect(store.state.selectedSessionId).toBe("c");
      expect(store.selectedHeaderKey()).toBeNull();
    });
  });

  describe("group selection memos", () => {
    it("should return group header on initial load when first item is a header", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // No explicit selection yet, first item is header(alpha)
      expect(store.selectedIndex()).toBe(0);
      expect(store.selectedGroupHeader()?.groupKey).toBe("alpha");
      expect(store.selectedSession()).toBeNull();
      expect(store.selectedGroupSessions().map((s) => s.id)).toEqual(["a"]);
    });

    it("lands on the first waiting session rather than the band's header", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta", status: "waiting" }),
      ]);

      expect(store.flatItems()[0]).toMatchObject({
        type: "header",
        groupKey: NEEDS_YOU_GROUP_KEY,
      });
      expect(store.selectedIndex()).toBe(1);
      expect(store.selectedSession()?.id).toBe("b");
    });

    it("follows the waiting session out of the band when its wait ends", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta", status: "waiting" }),
      ]);
      expect(store.selectedSession()?.id).toBe("b");

      store.actions.updateSession(
        createMockSession({ id: "b", project: "beta", status: "idle" }),
      );

      expect(
        store
          .flatItems()
          .some(
            (i) => i.type === "header" && i.groupKey === NEEDS_YOU_GROUP_KEY,
          ),
      ).toBe(false);
      expect(store.selectedSession()?.id).toBe("b");
      expect(store.selectedFlatItem()).toMatchObject({ type: "session" });
    });

    it("follows it through a full snapshot too", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta", status: "waiting" }),
      ]);

      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta", status: "idle" }),
      ]);

      expect(store.selectedSession()?.id).toBe("b");
    });

    it("stays on the session it opened on when another starts waiting", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({
          id: "b",
          project: "beta",
          status: "waiting",
          statusChangedAt: "2024-01-15T12:00:00Z",
        }),
      ]);

      store.actions.addSession(
        createMockSession({
          id: "c",
          project: "gamma",
          status: "waiting",
          // Waiting longer, so the band sorts it ahead of "b".
          statusChangedAt: "2024-01-15T11:00:00Z",
        }),
      );

      expect(store.selectedSession()?.id).toBe("b");
    });

    it("leaves the top-row fallback unpinned outside the band", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
      ]);
      store.actions.updateSession(
        createMockSession({ id: "a", project: "alpha", status: "working" }),
      );

      expect(store.state.selectedSessionId).toBeNull();
      expect(store.selectedIndex()).toBe(0);
    });

    it("stays on a band with nobody in it, since the next row is a header", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha", mainRepoRoot: "/a" }),
        createMockSession({
          id: "b",
          project: "beta",
          mainRepoRoot: "/b",
          status: "waiting",
        }),
      ]);
      store.actions.setScope("/a");

      expect(store.flatItems()[0]).toMatchObject({
        groupKey: NEEDS_YOU_GROUP_KEY,
      });
      expect(store.flatItems()[1]?.type).toBe("header");
      expect(store.selectedIndex()).toBe(0);
    });

    it("should return session on initial load when groupBy is none", () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      expect(store.selectedIndex()).toBe(0);
      expect(store.selectedGroupHeader()).toBeNull();
      expect(store.selectedSession()?.id).toBe("a");
      expect(store.selectedGroupSessions()).toEqual([]);
    });

    it("should return group header when header is explicitly selected", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // Select header(beta) explicitly
      store.actions.setSelectedIndex(2); // header(beta)
      expect(store.selectedGroupHeader()?.groupKey).toBe("beta");
      expect(store.selectedSession()).toBeNull();
      expect(store.selectedGroupSessions().map((s) => s.id)).toEqual(["b"]);
    });

    it("should return session when session is explicitly selected", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
      ]);

      // Select session(a)
      store.actions.setSelectedIndex(1); // session(a)
      expect(store.selectedGroupHeader()).toBeNull();
      expect(store.selectedSession()?.id).toBe("a");
      expect(store.selectedGroupSessions()).toEqual([]);
    });

    it("should return all group sessions for a multi-session group", () => {
      const store = createTUIStore({ groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "a1", project: "alpha" }),
        createMockSession({ id: "a2", project: "alpha" }),
        createMockSession({ id: "b1", project: "beta" }),
      ]);

      // Select header(alpha)
      store.actions.setSelectedIndex(0);
      expect(store.selectedGroupHeader()?.groupKey).toBe("alpha");
      expect(store.selectedGroupSessions().map((s) => s.id)).toEqual([
        "a1",
        "a2",
      ]);
    });
  });

  describe("sidebar mode", () => {
    it("forces showPreview false regardless of initialPreview", () => {
      const store = createTUIStore({ sidebar: true, initialPreview: true });
      expect(store.state.showPreview).toBe(false);
    });

    it("togglePreview is a no-op in sidebar mode", () => {
      const store = createTUIStore({ sidebar: true });
      expect(store.state.showPreview).toBe(false);
      store.actions.togglePreview();
      expect(store.state.showPreview).toBe(false);
    });

    it("reloadUIState updates groupBy", () => {
      const store = createTUIStore({ sidebar: true });
      expect(store.state.groupBy).toBe("project");
      store.actions.reloadUIState({ groupBy: "cwd" });
      expect(store.state.groupBy).toBe("cwd");
    });

    it("reloadUIState updates hideIdle", () => {
      const store = createTUIStore({ sidebar: true });
      expect(store.state.hideIdle).toBe(false);
      store.actions.reloadUIState({ hideIdle: true });
      expect(store.state.hideIdle).toBe(true);
    });

    it("reloadUIState updates collapsedGroups", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "s1", project: "alpha" }),
        createMockSession({ id: "s2", project: "beta" }),
      ]);
      expect(store.collapsedGroups().size).toBe(0);
      store.actions.reloadUIState({ collapsedGroups: ["alpha"] });
      expect(store.collapsedGroups().has("alpha")).toBe(true);
    });

    it("reloadUIState updates pinnedGroups", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "project" });
      store.actions.reloadUIState({ pinnedGroups: ["beta", "alpha"] });
      expect(store.pinnedGroups()).toEqual(["beta", "alpha"]);
    });

    it("reloadUIState ignores undefined fields", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "project" });
      store.actions.reloadUIState({});
      expect(store.state.groupBy).toBe("project");
      expect(store.state.hideIdle).toBe(false);
    });

    it("reloadUIState does not sync selectedSessionId", () => {
      const store = createTUIStore({ sidebar: true });
      store.actions.setSelectedSessionId("s1");

      // selectedSessionId is SSE-synced, not file-synced
      store.actions.reloadUIState({});

      expect(store.state.selectedSessionId).toBe("s1");
    });
  });

  describe("setSelectedSessionId", () => {
    it("should set value directly", () => {
      const store = createTUIStore();
      store.actions.setSelectedSessionId("s1");
      expect(store.state.selectedSessionId).toBe("s1");
      store.actions.setSelectedSessionId(null);
      expect(store.state.selectedSessionId).toBeNull();
    });

    it("selection via moveSelection should not persist selectedSessionId to file", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "none",
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });
      store.actions.setSessions([
        createMockSession({ id: "a" }),
        createMockSession({ id: "b" }),
      ]);

      store.actions.moveSelection(1);
      await waitForDebounce();

      const hasSelectedSessionId = persisted.some(
        (p) => "selectedSessionId" in p,
      );
      expect(hasSelectedSessionId).toBe(false);
    });
  });

  describe("applySidebarSelection", () => {
    it("sets session selection from another sidebar", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1" }),
        createMockSession({ id: "s2" }),
      ]);

      store.actions.applySidebarSelection("s2", null);

      expect(store.state.selectedSessionId).toBe("s2");
      expect(store.selectedHeaderKey()).toBeNull();
      expect(store.selectedIndex()).toBe(1);
    });

    it("sets header selection from another sidebar", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "s1", project: "alpha" }),
        createMockSession({ id: "s2", project: "beta" }),
      ]);

      store.actions.applySidebarSelection(null, "beta");

      expect(store.state.selectedSessionId).toBeNull();
      expect(store.selectedHeaderKey()).toBe("beta");
    });

    it("clears both when receiving null/null", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "none" });
      store.actions.setSessions([createMockSession({ id: "s1" })]);
      store.actions.setSelectedSessionId("s1");

      store.actions.applySidebarSelection(null, null);

      expect(store.state.selectedSessionId).toBeNull();
      expect(store.selectedHeaderKey()).toBeNull();
    });

    it("atomically switches from header to session", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "project" });
      store.actions.setSessions([
        createMockSession({ id: "s1", project: "alpha" }),
        createMockSession({ id: "s2", project: "beta" }),
      ]);

      // Start on a header
      store.actions.applySidebarSelection(null, "alpha");
      expect(store.selectedHeaderKey()).toBe("alpha");

      // Switch to a session: both fields update atomically
      store.actions.applySidebarSelection("s2", null);
      expect(store.state.selectedSessionId).toBe("s2");
      expect(store.selectedHeaderKey()).toBeNull();
      // selectedIndex should never have been 0 (fallback) during transition
      expect(store.selectedIndex()).toBe(3); // header alpha, s1, header beta, s2
    });
  });

  describe("isSidebarVersionNewer", () => {
    it("treats undefined version as newer (legacy event)", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "none" });
      expect(store.isSidebarVersionNewer(undefined)).toBe(true);
    });

    it("rejects version 0 before any local navigation", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "none" });
      // Version starts at 0; an incoming 0 is not strictly greater
      expect(store.isSidebarVersionNewer(0)).toBe(false);
    });

    it("rejects stale versions after local navigation", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1" }),
        createMockSession({ id: "s2" }),
        createMockSession({ id: "s3" }),
      ]);

      // Initial state: selectedSessionId is null, fallback shows s1.
      // moveSelection(1) selects s2 (version 1), then s3 (version 2).
      store.actions.moveSelection(1);
      store.actions.moveSelection(1);

      // Versions 1 and 2 are stale echo-backs of our own navigation
      expect(store.isSidebarVersionNewer(1)).toBe(false);
      expect(store.isSidebarVersionNewer(2)).toBe(false);
    });

    it("accepts version from another sidebar instance", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1" }),
        createMockSession({ id: "s2" }),
      ]);

      // Local navigation: version goes to 1
      store.actions.moveSelection(1);

      // Another sidebar navigated further (version 5 > local 1)
      expect(store.isSidebarVersionNewer(5)).toBe(true);
    });

    it("increments version in non-sidebar mode (picker also broadcasts)", () => {
      const store = createTUIStore({ sidebar: false, groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1" }),
        createMockSession({ id: "s2" }),
      ]);

      store.actions.moveSelection(1);

      // Picker broadcasts too, so version increments
      expect(store.isSidebarVersionNewer(0)).toBe(false);
      expect(store.isSidebarVersionNewer(1)).toBe(false);
      expect(store.isSidebarVersionNewer(2)).toBe(true);
    });

    it("accepts updates from another sidebar instance even when its local counter is lower", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1" }),
        createMockSession({ id: "s2" }),
        createMockSession({ id: "s3" }),
      ]);

      // Navigate locally 3 times so local version reaches 3
      store.actions.moveSelection(1);
      store.actions.moveSelection(1);
      store.actions.moveSelection(-1);

      // Another window's sidebar (different senderId) clicks for the first time (version 1)
      expect(store.isSidebarVersionNewer(1, "other-sidebar-uuid")).toBe(true);
    });

    it("preserves FlatItem object identity for unchanged session rows when another row reorders", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "project" });
      store.actions.setSessions([
        createMockSession({
          id: "s1",
          project: "alpha",
          status: "idle",
          statusChangedAt: "2026-11-19T09:00:00.000Z",
        }),
        createMockSession({
          id: "s2",
          project: "beta",
          status: "idle",
          statusChangedAt: "2026-11-19T09:01:00.000Z",
        }),
        createMockSession({
          id: "s3",
          project: "beta",
          status: "idle",
          statusChangedAt: "2026-11-19T09:02:00.000Z",
        }),
      ]);

      const before = store.flatItems();
      const s1ItemBefore = before.find(
        (i) => i.type === "session" && i.filteredSession.session.id === "s1",
      );
      expect(s1ItemBefore).toBeDefined();

      // s2 transitions to newer statusChangedAt, reordering beta's rows
      store.actions.updateSession(
        createMockSession({
          id: "s2",
          project: "beta",
          status: "working",
          statusChangedAt: "2026-11-19T09:05:00.000Z",
        }),
      );

      const after = store.flatItems();
      const s1ItemAfter = after.find(
        (i) => i.type === "session" && i.filteredSession.session.id === "s1",
      );
      expect(s1ItemAfter).toBe(s1ItemBefore);
    });

    it("selectFlatItem selects by item identity even if list indices shifted", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "s1", status: "idle" }),
        createMockSession({ id: "s2", status: "idle" }),
      ]);

      const staleItem = store.flatItems()[1]!; // s2 was at index 1
      // Now s0 is added at the front (waiting) so s2 shifts to index 2
      store.actions.setSessions([
        createMockSession({ id: "s0", status: "waiting" }),
        createMockSession({ id: "s1", status: "idle" }),
        createMockSession({ id: "s2", status: "idle" }),
      ]);

      store.actions.selectFlatItem(staleItem, 1);
      expect(store.state.selectedSessionId).toBe("s2");
    });

    it("tracks scrollSync on applySidebarSelection and flushes scrollTop immediately via flushSidebarStateNow", async () => {
      const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> =
        [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        fetchCalls.push({
          url: String(input),
          body: init?.body ? JSON.parse(String(init.body)) : {},
        });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch;

      try {
        const store = createTUIStore({ sidebar: true, groupBy: "none" });
        store.actions.setSessions([
          createMockSession({ id: "s1" }),
          createMockSession({ id: "s2" }),
        ]);

        expect(store.scrollSync()).toBeNull();
        store.actions.applySidebarSelection("s2", null, 14);
        expect(store.scrollSync()).toEqual({ top: 14, generation: 1 });

        store.actions.setSelectedIndex(0);
        await store.flushSidebarStateNow(9);
        expect(fetchCalls).toHaveLength(1);
        expect(fetchCalls[0]!.url).toContain("/sidebar-state");
        expect(fetchCalls[0]!.body).toMatchObject({
          selectedSessionId: "s1",
          selectedHeaderKey: null,
          scrollTop: 9,
        });
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it("rejects stale or duplicate versions from the same peer senderId", () => {
      const store = createTUIStore({ sidebar: true, groupBy: "none" });
      expect(store.isSidebarVersionNewer(4, "peer-a")).toBe(true);
      expect(store.isSidebarVersionNewer(4, "peer-a")).toBe(false);
      expect(store.isSidebarVersionNewer(3, "peer-a")).toBe(false);
      expect(store.isSidebarVersionNewer(5, "peer-a")).toBe(true);
      // Independent peer starts at version 1 and is still accepted
      expect(store.isSidebarVersionNewer(1, "peer-b")).toBe(true);
      expect(store.isSidebarVersionNewer(1, "peer-b")).toBe(false);
    });

    it("omits scrollTop in picker mode, when search narrows the list, or after group collapse", async () => {
      const fetchCalls: Array<Record<string, unknown>> = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (
        _input: string | URL | Request,
        init?: RequestInit,
      ) => {
        fetchCalls.push(init?.body ? JSON.parse(String(init.body)) : {});
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }) as typeof fetch;

      try {
        // Non-sidebar picker never broadcasts or applies scrollTop
        const picker = createTUIStore({ sidebar: false, groupBy: "none" });
        picker.actions.setSessions([createMockSession({ id: "s1" })]);
        picker.actions.applySidebarSelection("s1", null, 12);
        expect(picker.scrollSync()).toBeNull();
        await picker.flushSidebarStateNow(12);
        expect(fetchCalls.at(-1)!.scrollTop).toBeUndefined();

        // Sidebar with active search query omits scrollTop and ignores incoming scrollTop
        const sidebar = createTUIStore({ sidebar: true, groupBy: "project" });
        sidebar.actions.setSessions([
          createMockSession({ id: "s1", project: "alpha" }),
          createMockSession({ id: "s2", project: "beta" }),
        ]);
        sidebar.actions.setLocalScrollTop(10);
        sidebar.actions.setSearchQuery("alpha");
        sidebar.actions.applySidebarSelection("s1", null, 22);
        expect(sidebar.scrollSync()).toBeNull();
        await sidebar.flushSidebarStateNow();
        expect(fetchCalls.at(-1)!.scrollTop).toBeUndefined();

        // Clearing search and collapsing a group clears stale localScrollTop
        sidebar.actions.setSearchQuery("");
        sidebar.actions.setLocalScrollTop(15);
        sidebar.actions.toggleGroupCollapse("alpha");
        await sidebar.flushSidebarStateNow();
        expect(fetchCalls.at(-1)!.scrollTop).toBeUndefined();

        // So do a rename (here a merge into beta) and the reset that splits
        // it back out: both move rows under the recorded offset.
        sidebar.actions.setLocalScrollTop(18);
        sidebar.actions.renameGroup("alpha", "beta");
        await sidebar.flushSidebarStateNow();
        expect(fetchCalls.at(-1)!.scrollTop).toBeUndefined();
        sidebar.actions.setLocalScrollTop(21);
        sidebar.actions.resetGroupName("beta");
        await sidebar.flushSidebarStateNow();
        expect(fetchCalls.at(-1)!.scrollTop).toBeUndefined();
        // A rename that changes nothing leaves the offset alone.
        sidebar.actions.setLocalScrollTop(24);
        sidebar.actions.renameGroup("alpha", "alpha");
        await sidebar.flushSidebarStateNow();
        expect(fetchCalls.at(-1)!.scrollTop).toBe(24);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  describe("new session dialog", () => {
    it("opens with the given context and the default placement/prompt", () => {
      const store = createTUIStore();

      store.actions.openNewSessionDialog({ cwd: "/repo", agent: "codex" });

      expect(store.state.newSession).toEqual({
        cwd: "/repo",
        agent: "codex",
        placement: "window",
        // Spawning into the directory the dialog was opened over stays the
        // default; a worktree is something you ask for.
        destination: "here",
        prompt: "",
        // Not a move: an ordinary new session starts fresh, and the
        // untracked choice is inert until one is.
        moveChanges: false,
        untracked: "move",
        // No name until one is typed: null is the DERIVED state, and the
        // difference is what keeps an untouched dialog off create-or-open.
        worktreeName: null,
        // Not continuing anything: fork mode is opened over a session, and
        // this dialog was opened over a directory.
        fork: null,
        // And not aimed at a worktree that already exists, which is the
        // Worktrees panel's own way in.
        existingWorktree: null,
        pr: null,
        issue: null,
        returnToSources: null,
        returnToWorktrees: null,
        field: "agent",
        dropdown: null,
      });
    });

    it("closes any open context menu when it opens", () => {
      const store = createTUIStore();
      store.actions.showContextMenu("s1", 3, 4);

      store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

      expect(store.state.contextMenu).toBeNull();
      expect(store.state.groupContextMenu).toBeNull();
    });

    it("closes back to null", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

      store.actions.closeNewSessionDialog();

      expect(store.state.newSession).toBeNull();
    });

    it("cycles field focus in both directions and wraps", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

      store.actions.moveNewSessionField(1);
      expect(store.state.newSession?.field).toBe("placement");
      store.actions.moveNewSessionField(1);
      expect(store.state.newSession?.field).toBe("prompt");
      store.actions.moveNewSessionField(1);
      expect(store.state.newSession?.field).toBe("destination");
      // Wraps forward past the last field...
      store.actions.moveNewSessionField(1);
      expect(store.state.newSession?.field).toBe("agent");
      // ...and backward past the first.
      store.actions.moveNewSessionField(-1);
      expect(store.state.newSession?.field).toBe("destination");
    });

    it("updates agent, placement, destination, prompt, and field", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

      store.actions.setNewSessionAgent("pi");
      store.actions.setNewSessionPlacement("split-h");
      store.actions.setNewSessionDestination("worktree");
      store.actions.setNewSessionPrompt("fix the tests");
      store.actions.setNewSessionField("prompt");

      expect(store.state.newSession).toEqual({
        cwd: "/repo",
        agent: "pi",
        placement: "split-h",
        destination: "worktree",
        prompt: "fix the tests",
        moveChanges: false,
        untracked: "move",
        worktreeName: null,
        fork: null,
        existingWorktree: null,
        pr: null,
        issue: null,
        returnToSources: null,
        returnToWorktrees: null,
        field: "prompt",
        dropdown: null,
      });
    });

    it("keeps at most one dropdown open", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

      store.actions.openNewSessionDropdown("agent", 2);
      expect(store.state.newSession?.dropdown).toEqual({
        field: "agent",
        index: 2,
      });
      // Opening another replaces it: the record is single by construction.
      store.actions.openNewSessionDropdown("placement", 1);
      expect(store.state.newSession?.dropdown).toEqual({
        field: "placement",
        index: 1,
      });
      store.actions.setNewSessionDropdownIndex(2);
      expect(store.state.newSession?.dropdown?.index).toBe(2);
      store.actions.closeNewSessionDropdown();
      expect(store.state.newSession?.dropdown).toBeNull();
    });

    it("refuses a dropdown for a field the draft does not have", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({
        cwd: "/repo",
        agent: "claude",
        moveChanges: true,
      });

      // The destination is locked in a move: no field, so no dropdown.
      store.actions.openNewSessionDropdown("destination", 0);
      expect(store.state.newSession?.dropdown).toBeNull();
      // The untracked choice is this mode's own field.
      store.actions.openNewSessionDropdown("untracked", 1);
      expect(store.state.newSession?.dropdown).toEqual({
        field: "untracked",
        index: 1,
      });
    });

    it("closes the dropdown when focus moves to another field", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

      store.actions.openNewSessionDropdown("agent", 0);
      store.actions.setNewSessionField("prompt");
      expect(store.state.newSession?.dropdown).toBeNull();
    });

    it("opens in move-changes mode with the destination already locked", () => {
      const store = createTUIStore();

      store.actions.openNewSessionDialog({
        cwd: "/repo",
        agent: "claude",
        moveChanges: true,
      });

      expect(store.state.newSession).toEqual({
        cwd: "/repo",
        agent: "claude",
        placement: "window",
        // The changes have nowhere to go but a new worktree, so the mode
        // arrives with the destination already made rather than as a choice
        // the user has to make a second time.
        destination: "worktree",
        prompt: "",
        moveChanges: true,
        untracked: "move",
        worktreeName: null,
        fork: null,
        existingWorktree: null,
        pr: null,
        issue: null,
        returnToSources: null,
        returnToWorktrees: null,
        field: "agent",
        dropdown: null,
      });
    });

    it("skips the locked destination when tabbing in move-changes mode", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({
        cwd: "/repo",
        agent: "claude",
        moveChanges: true,
      });

      store.actions.moveNewSessionField(1);
      expect(store.state.newSession?.field).toBe("placement");
      store.actions.moveNewSessionField(1);
      expect(store.state.newSession?.field).toBe("prompt");
      // Straight past `destination`, which cannot be changed here, to the
      // name of the worktree the move is going into...
      store.actions.moveNewSessionField(1);
      expect(store.state.newSession?.field).toBe("worktreeName");
      // ...and then the untracked choice, which only exists here.
      store.actions.moveNewSessionField(1);
      expect(store.state.newSession?.field).toBe("untracked");
      store.actions.moveNewSessionField(1);
      expect(store.state.newSession?.field).toBe("agent");
      store.actions.moveNewSessionField(-1);
      expect(store.state.newSession?.field).toBe("untracked");
    });

    it("never reaches the untracked field outside move-changes mode", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

      const seen = new Set<string>();
      for (let i = 0; i < NEW_SESSION_FIELDS.length + 2; i++) {
        seen.add(store.state.newSession!.field);
        store.actions.moveNewSessionField(1);
      }

      expect(seen.has("untracked")).toBe(false);
      expect(seen.has("destination")).toBe(true);
    });

    it("refuses to move the destination off the worktree in move-changes mode", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({
        cwd: "/repo",
        agent: "claude",
        moveChanges: true,
      });

      // The destination is what makes the request a move; flipping it back
      // would post a spawn that silently dropped the changes.
      store.actions.setNewSessionDestination("here");

      expect(store.state.newSession?.destination).toBe("worktree");
    });

    it("updates the untracked mode", () => {
      const store = createTUIStore();
      store.actions.openNewSessionDialog({
        cwd: "/repo",
        agent: "claude",
        moveChanges: true,
      });

      store.actions.setNewSessionUntracked("leave");

      expect(store.state.newSession?.untracked).toBe("leave");
    });

    /**
     * Fork mode (issue #70). The dialog opens over a session rather than a
     * directory: the agent and the conversation come from the source, so the
     * only things left to choose are where the pane goes, whether the fork
     * continues here or in a worktree, and what that worktree is called.
     */
    describe("fork mode", () => {
      const FORK = {
        sessionId: "s1",
        label: "Claude · feat/parking",
        branch: "feat/parking",
        canWorktree: true,
        pane: "%5",
      };
      /** A source outside any repository: nowhere to put a worktree. */
      const FORK_NO_REPO = { ...FORK, canWorktree: false };

      it("opens over the source session, continuing in its own checkout", () => {
        const store = createTUIStore();

        store.actions.openNewSessionDialog({
          cwd: "/repo",
          agent: "claude",
          fork: FORK,
        });

        expect(store.state.newSession).toEqual({
          cwd: "/repo",
          agent: "claude",
          // Beside the conversation it continues, which is what the one-shot
          // `F` key did before this dialog existed.
          placement: "split-h",
          // Untouched, this is the old instant fork exactly: same directory,
          // no worktree asked for. The worktree is the OTHER choice.
          destination: "here",
          prompt: "",
          moveChanges: false,
          untracked: "move",
          worktreeName: null,
          fork: FORK,
          existingWorktree: null,
          pr: null,
          issue: null,
          // Not `agent`: the fork continues the source's agent, so that row
          // does not exist and focus cannot start on it.
          returnToSources: null,
          returnToWorktrees: null,
          field: "placement",
          dropdown: null,
        });
      });

      it("offers placement and the destination, and no name until one is needed", () => {
        const store = createTUIStore();
        store.actions.openNewSessionDialog({
          cwd: "/repo",
          agent: "claude",
          fork: FORK,
        });

        const walk = () => {
          const seen: string[] = [];
          for (let i = 0; i < NEW_SESSION_FIELDS.length + 1; i++) {
            seen.push(store.state.newSession!.field);
            store.actions.moveNewSessionField(1);
          }
          return new Set(seen);
        };

        // Agent, prompt and untracked all belong to a spawn that starts
        // something new; a fork starts nothing. A fork staying in the source's
        // checkout has no worktree to name either.
        expect(walk()).toEqual(new Set(["placement", "destination"]));

        store.actions.setNewSessionDestination("worktree");
        expect(walk()).toEqual(
          new Set(["placement", "destination", "worktreeName"]),
        );
      });

      it("locks the destination for a source outside a repository", () => {
        const store = createTUIStore();
        store.actions.openNewSessionDialog({
          cwd: "/tmp/scratch",
          agent: "claude",
          fork: FORK_NO_REPO,
        });

        // Offered, it would be a choice that can only ever be refused: there
        // is no repository for a linked checkout to hang off.
        store.actions.setNewSessionDestination("worktree");
        expect(store.state.newSession?.destination).toBe("here");

        const seen: string[] = [];
        for (let i = 0; i < NEW_SESSION_FIELDS.length + 1; i++) {
          seen.push(store.state.newSession!.field);
          store.actions.moveNewSessionField(1);
        }
        // And Tab skips it, the way it skips a move's lock: a row whose keys
        // do nothing reads as broken.
        expect(new Set(seen)).toEqual(new Set(["placement"]));
      });

      it("names the worktree like every other worktree destination", () => {
        const store = createTUIStore();
        store.actions.openNewSessionDialog({
          cwd: "/repo",
          agent: "claude",
          fork: FORK,
        });
        store.actions.setNewSessionDestination("worktree");
        store.actions.setNewSessionField("worktreeName");
        store.actions.setNewSessionWorktreeName("Parking Fork!");

        store.actions.moveNewSessionField(1);

        // The same settle-to-slug rule, not a second implementation of it.
        expect(store.state.newSession?.worktreeName).toBe("parking-fork");
      });

      it("leaves an ordinary dialog with no fork on it", () => {
        const store = createTUIStore();

        store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

        expect(store.state.newSession?.fork).toBeNull();
      });
    });

    /**
     * Existing-worktree mode (issue #102). The Worktrees panel opens the
     * dialog over a checkout that is already on disk, so the request is an
     * ordinary spawn into that directory and every field about MAKING a
     * worktree is gone.
     */
    describe("existing worktree mode", () => {
      const PATH = "/repo/.claude/worktrees/panel";
      const SOURCE_FORK = {
        sessionId: "s1",
        label: "Claude · feat/parking",
        branch: "feat/parking",
        canWorktree: true,
        pane: "%5",
      };

      it("opens over the worktree, with nothing left to create", () => {
        const store = createTUIStore();

        store.actions.openNewSessionDialog({
          cwd: "/repo",
          agent: "claude",
          existingWorktree: PATH,
        });

        expect(store.state.newSession).toEqual({
          // The worktree is the working directory, taken from the mode: the
          // `cwd` the caller passed named the repo it came from.
          cwd: PATH,
          agent: "claude",
          placement: "window",
          // An ordinary spawn's destination, and the row that would show it
          // is gone: this session is going into the checkout it was opened
          // over, which is what `here` already means.
          destination: "here",
          prompt: "",
          moveChanges: false,
          untracked: "move",
          worktreeName: null,
          fork: null,
          existingWorktree: PATH,
          pr: null,
          issue: null,
          returnToSources: null,
          returnToWorktrees: null,
          field: "agent",
          dropdown: null,
        });
      });

      it("offers the agent, placement and prompt, and nothing else", () => {
        const store = createTUIStore();
        store.actions.openNewSessionDialog({
          cwd: PATH,
          agent: "claude",
          existingWorktree: PATH,
        });

        const seen: string[] = [];
        for (let i = 0; i < NEW_SESSION_FIELDS.length + 1; i++) {
          seen.push(store.state.newSession!.field);
          store.actions.moveNewSessionField(1);
        }

        // Where, Name and Untracked all describe a worktree being made; this
        // mode makes none. A row whose keys do nothing must not be a Tab stop
        // either.
        expect(new Set(seen)).toEqual(
          new Set(["agent", "placement", "prompt"]),
        );
      });

      it("refuses a destination it has no row for", () => {
        const store = createTUIStore();
        store.actions.openNewSessionDialog({
          cwd: PATH,
          agent: "claude",
          existingWorktree: PATH,
        });

        // A write that landed would put the Name row back on a dialog with no
        // worktree to give a name to, and send a `worktree` block asking for a
        // second checkout beside the one that was chosen.
        store.actions.setNewSessionDestination("worktree");
        expect(store.state.newSession?.destination).toBe("here");

        store.actions.openNewSessionDropdown("destination", 1);
        expect(store.state.newSession?.dropdown).toBeNull();
      });

      it("drops the other two modes rather than combining with them", () => {
        const store = createTUIStore();

        // Both other modes exist to CREATE a worktree, so neither can be true
        // of a session started in one that is already there. Normalized at the
        // door, so nothing downstream has to answer what the combination
        // would mean.
        store.actions.openNewSessionDialog({
          cwd: "/repo",
          agent: "claude",
          existingWorktree: PATH,
          moveChanges: true,
          fork: SOURCE_FORK,
        });

        expect(store.state.newSession?.moveChanges).toBe(false);
        expect(store.state.newSession?.fork).toBeNull();
        expect(store.state.newSession?.existingWorktree).toBe(PATH);
      });

      it("leaves an ordinary dialog aimed at no worktree", () => {
        const store = createTUIStore();

        store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

        expect(store.state.newSession?.existingWorktree).toBeNull();
      });
    });

    it("ignores draft edits while the dialog is closed", () => {
      const store = createTUIStore();

      store.actions.setNewSessionAgent("pi");
      store.actions.setNewSessionPlacement("split-v");
      store.actions.setNewSessionPrompt("hi");
      store.actions.setNewSessionWorktreeName("nope");
      store.actions.moveNewSessionField(1);

      expect(store.state.newSession).toBeNull();
    });

    /**
     * The worktree name (issue #83). Two states, and the difference is what
     * the daemon does on a collision: a DERIVED name gets numbered past an
     * existing worktree, an EXPLICIT one opens it. Null is derived.
     */
    describe("namesAWorktree", () => {
      // One rule with three consumers (field presence here, the dialog's Name
      // row, and App's height floor). They must agree: a floor computed for
      // fewer rows than the dialog renders overlaps a row rather than
      // clipping it.
      it("is true for a worktree destination", () => {
        expect(
          namesAWorktree({
            moveChanges: false,
            destination: "worktree",
            fork: null,
            existingWorktree: null,
            pr: null,
            issue: null,
          }),
        ).toBe(true);
      });

      it("is true for a move, whose destination lock could come loose", () => {
        expect(
          namesAWorktree({
            moveChanges: true,
            destination: "here",
            fork: null,
            existingWorktree: null,
            pr: null,
            issue: null,
          }),
        ).toBe(true);
      });

      it("is false for a session started in a worktree that already exists", () => {
        // Nothing is created there, so nothing is named — and it outranks a
        // destination left over from before the mode was opened, which would
        // otherwise put a Name row on a dialog that has no worktree to give
        // it to.
        expect(
          namesAWorktree({
            moveChanges: false,
            destination: "worktree",
            fork: null,
            existingWorktree: "/repo/.claude/worktrees/panel",
            pr: null,
            issue: null,
          }),
        ).toBe(false);
      });

      it("is false for a fork continuing in the source's own checkout", () => {
        // A fork is not a worktree mode: it CHOOSES one, like an ordinary
        // spawn, so the destination is the whole answer here.
        expect(
          namesAWorktree({
            moveChanges: false,
            destination: "here",
            fork: {
              sessionId: "s1",
              label: "Claude",
              branch: null,
              canWorktree: true,
              pane: "%5",
            },
            existingWorktree: null,
            pr: null,
            issue: null,
          }),
        ).toBe(false);
      });

      it("is false for a plain session in the checkout it opened over", () => {
        expect(
          namesAWorktree({
            moveChanges: false,
            destination: "here",
            fork: null,
            existingWorktree: null,
            pr: null,
            issue: null,
          }),
        ).toBe(false);
      });
    });

    describe("worktree name", () => {
      /** A dialog with a worktree destination and a prompt to derive from. */
      function worktreeDialog() {
        const store = createTUIStore();
        store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });
        store.actions.setNewSessionDestination("worktree");
        store.actions.setNewSessionPrompt("fix the flaky test");
        return store;
      }

      it("reaches the name only once a worktree is the destination", () => {
        const store = createTUIStore();
        store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

        const walk = () => {
          store.actions.setNewSessionField("agent");
          const seen: string[] = [];
          for (let i = 0; i < NEW_SESSION_FIELDS.length; i++) {
            seen.push(store.state.newSession!.field);
            store.actions.moveNewSessionField(1);
          }
          return seen;
        };

        // Nothing is being named, so the row would refuse every key.
        expect(walk()).not.toContain("worktreeName");
        store.actions.setNewSessionDestination("worktree");
        // Directly after the destination: a name means nothing until there is
        // a worktree to give it to.
        expect(walk()).toEqual([
          "agent",
          "placement",
          "prompt",
          "destination",
          "worktreeName",
          "agent",
        ]);
      });

      it("never focuses a field this draft does not have", () => {
        // The option keys are scoped to the focused field, so focus parked on
        // a row that is not rendered means `1`-`9` acting on something the
        // user cannot see. Reachable by a click handler for a row that has
        // since gone, and by any caller naming a field the mode does not have.
        const store = createTUIStore();
        store.actions.openNewSessionDialog({ cwd: "/repo", agent: "claude" });

        // `untracked` belongs to move-changes mode; this dialog has no such
        // row and no such choice.
        store.actions.setNewSessionField("untracked");

        expect(store.state.newSession?.field).toBe("agent");
      });

      it("stays derived while the prompt is typed", () => {
        const store = worktreeDialog();

        store.actions.setNewSessionPrompt("fix something else");

        // Still the prompt's to name: nothing was typed into the field, so
        // the request must not start carrying a name of its own.
        expect(store.state.newSession?.worktreeName).toBeNull();
      });

      it("freezes the name once it is typed into", () => {
        const store = worktreeDialog();

        store.actions.setNewSessionWorktreeName("flaky-fix");
        store.actions.setNewSessionPrompt("a completely different prompt");

        expect(store.state.newSession?.worktreeName).toBe("flaky-fix");
      });

      it("returns to derived when the field is cleared", () => {
        const store = worktreeDialog();
        store.actions.setNewSessionWorktreeName("flaky-fix");

        // An empty text input is the only way to spell "no name of my own".
        store.actions.setNewSessionWorktreeName("");

        expect(store.state.newSession?.worktreeName).toBeNull();
      });

      it("settles the typed name to its slug when focus leaves", () => {
        const store = worktreeDialog();
        store.actions.setNewSessionField("worktreeName");
        store.actions.setNewSessionWorktreeName("Flaky Test Fix!");

        store.actions.moveNewSessionField(1);

        // The daemon slugifies whatever it is given; showing the same thing
        // is what makes the row a preview rather than a guess.
        expect(store.state.newSession?.worktreeName).toBe("flaky-test-fix");
      });

      it("leaves the name alone while the field still has focus", () => {
        const store = worktreeDialog();
        store.actions.setNewSessionField("worktreeName");
        store.actions.setNewSessionWorktreeName("Flaky Test ");

        // A click on the row it is already on is not a blur, and slugifying
        // mid-word would eat the trailing space the next word needs.
        store.actions.setNewSessionField("worktreeName");

        expect(store.state.newSession?.worktreeName).toBe("Flaky Test ");
      });

      it("keeps a name it cannot slugify, rather than erasing it", () => {
        const store = worktreeDialog();
        store.actions.setNewSessionField("worktreeName");
        store.actions.setNewSessionWorktreeName("修复!!!");

        store.actions.moveNewSessionField(1);

        // Nothing survives the slug rule, but the field is not empty and the
        // user did not clear it. Erasing it back to the derived placeholder
        // (the old behaviour) reads as "accepted, and renamed to that", and
        // Enter would then quietly spawn under a name nobody typed. The text
        // stays put; submitting refuses it out loud. See App.tsx.
        expect(store.state.newSession?.worktreeName).toBe("修复!!!");
      });

      it("moves focus off the name when the destination leaves the worktree", () => {
        const store = worktreeDialog();
        store.actions.setNewSessionField("worktreeName");

        store.actions.setNewSessionDestination("here");

        // The row is gone; focus left on it would make the next Tab start
        // from a field the list has never heard of.
        expect(store.state.newSession?.field).toBe("destination");
      });

      it("keeps a typed name across a round trip through this checkout", () => {
        const store = worktreeDialog();
        store.actions.setNewSessionWorktreeName("flaky-fix");

        store.actions.setNewSessionDestination("here");
        store.actions.setNewSessionDestination("worktree");

        expect(store.state.newSession?.worktreeName).toBe("flaky-fix");
      });

      it("gives a move-changes dialog the same field", () => {
        const store = createTUIStore();
        store.actions.openNewSessionDialog({
          cwd: "/repo",
          agent: "claude",
          moveChanges: true,
        });

        store.actions.setNewSessionWorktreeName("rescue");

        expect(store.state.newSession?.worktreeName).toBe("rescue");
      });
    });

    it("restores the last spawned agent from persisted state", () => {
      const store = createTUIStore({ lastSpawnAgent: "codex" });
      expect(store.state.lastSpawnAgent).toBe("codex");
    });

    it("persists the last spawned agent, and only when it changes", async () => {
      const persisted: Record<string, unknown>[] = [];
      const store = _createTUIStore({
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });

      await store.actions.setLastSpawnAgent("codex");
      expect(store.state.lastSpawnAgent).toBe("codex");
      // Written straight through, NOT through the 300ms debounce: the
      // one-shot picker exits the moment its spawn lands, so a queued write
      // would never reach disk.
      expect(persisted).toEqual([{ lastSpawnAgent: "codex" }]);

      // Re-spawning the same agent is not a state change worth a disk write.
      await store.actions.setLastSpawnAgent("codex");
      await waitForDebounce();
      expect(persisted).toEqual([{ lastSpawnAgent: "codex" }]);
    });

    it("carries a pending debounced write to disk with it", async () => {
      // `f` then `n` Enter inside 300ms: the queued hideIdle would die with
      // the process, since the picker exits as soon as the spawn lands.
      const persisted: Record<string, unknown>[] = [];
      const store = _createTUIStore({
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });

      store.actions.toggleHideIdle();
      await store.actions.setLastSpawnAgent("codex");

      expect(persisted).toEqual([{ hideIdle: true, lastSpawnAgent: "codex" }]);

      // The queue is now empty, so the cancelled timer can't fire a second,
      // stale write afterwards.
      await waitForDebounce();
      expect(persisted).toHaveLength(1);
    });

    it("carries a pending debounced write even when the agent is unchanged", async () => {
      // Same-agent is the DEFAULT branch, not an edge: `lastSpawnAgent` is
      // seeded from disk at boot and the dialog opens on it, so re-spawning
      // it is the commonest spawn there is. Returning early there skipped
      // the only flush the queued `f` would ever get before the picker's
      // `process.exit(0)` took the 300ms timer with it.
      const persisted: Record<string, unknown>[] = [];
      const store = _createTUIStore({
        lastSpawnAgent: "codex",
        onPersistState: (updates) => {
          persisted.push(updates);
        },
      });

      store.actions.toggleHideIdle();
      await store.actions.setLastSpawnAgent("codex");

      expect(persisted).toEqual([{ hideIdle: true }]);

      // And the queue is drained, so the cancelled timer can't fire a stale
      // second write.
      await waitForDebounce();
      expect(persisted).toHaveLength(1);
    });

    it("picks up a last spawned agent written by another instance", () => {
      const store = createTUIStore({ lastSpawnAgent: "claude" });

      store.actions.reloadUIState({ lastSpawnAgent: "opencode" });

      expect(store.state.lastSpawnAgent).toBe("opencode");
    });
  });
});
describe("handoff pick mode", () => {
  it("aims at the next row down and holds the source by id", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
      createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
      createMockSession({ id: "c", lastUserInputAt: "2024-01-01T11:00:00Z" }),
    ]);
    expect(store.selectedSession()?.id).toBe("a");

    expect(store.actions.beginHandoffPick("a")).toBe(true);
    expect(store.state.handoffPick).toEqual({ fromSessionId: "a" });
    // The menu opened on "a", so starting there would aim Enter at the one
    // session that cannot be the target.
    expect(store.selectedSession()?.id).toBe("b");

    store.actions.endHandoffPick();
    expect(store.state.handoffPick).toBeNull();
  });

  it("wraps past the source rather than stopping at the end of the list", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
      createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
    ]);
    store.actions.moveSelection(1);
    expect(store.selectedSession()?.id).toBe("b");

    expect(store.actions.beginHandoffPick("b")).toBe(true);
    expect(store.selectedSession()?.id).toBe("a");
  });

  it("skips group headers, which are not sessions to hand off to", () => {
    const store = createTUIStore({ groupBy: "project" });
    store.actions.setSessions([
      createMockSession({
        id: "a",
        project: "alpha",
        lastUserInputAt: "2024-01-01T13:00:00Z",
      }),
      createMockSession({
        id: "b",
        project: "beta",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      }),
    ]);
    expect(store.actions.beginHandoffPick("a")).toBe(true);
    expect(store.selectedSession()?.id).toBe("b");
  });

  it("refuses to open with nothing but the source in view", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([createMockSession({ id: "a" })]);

    expect(store.actions.beginHandoffPick("a")).toBe(false);
    // Nothing entered: a mode whose only candidate is the source is a dead end.
    expect(store.state.handoffPick).toBeNull();
  });

  describe("moving the aim", () => {
    const threeRows = () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
        createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
        createMockSession({ id: "c", lastUserInputAt: "2024-01-01T11:00:00Z" }),
      ]);
      return store;
    };

    it("hops over the source on the way up", () => {
      const store = threeRows();
      store.actions.moveSelection(1);
      expect(store.actions.beginHandoffPick("b")).toBe(true);
      expect(store.selectedSession()?.id).toBe("c");

      // "b" is the row the aim can never settle on, so `k` from "c" carries
      // past it in the same keystroke rather than stopping there.
      store.actions.moveSelection(-1);
      expect(store.selectedSession()?.id).toBe("a");
    });

    it("hops over the source on the way down", () => {
      const store = threeRows();
      store.actions.moveSelection(1);
      store.actions.beginHandoffPick("b");
      store.actions.moveSelection(-1);
      expect(store.selectedSession()?.id).toBe("a");

      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("c");
    });

    it("holds position when the hop runs off the top of the list", () => {
      const store = threeRows();
      expect(store.actions.beginHandoffPick("a")).toBe(true);
      expect(store.selectedSession()?.id).toBe("b");

      // Nothing above the source, and a move that wrapped would throw the aim
      // to the far end of a list the user is reading downward.
      store.actions.moveSelection(-1);
      expect(store.selectedSession()?.id).toBe("b");
    });

    it("holds position when the hop runs off the bottom of the list", () => {
      const store = threeRows();
      store.actions.moveSelection(2);
      expect(store.actions.beginHandoffPick("c")).toBe(true);
      // Forward with a wrap, so the aim starts back at the top.
      expect(store.selectedSession()?.id).toBe("a");

      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("b");
      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("b");
    });

    it("leaves ordinary movement alone once the pick is over", () => {
      const store = threeRows();
      store.actions.beginHandoffPick("a");
      store.actions.endHandoffPick();

      store.actions.moveSelection(-1);
      expect(store.selectedSession()?.id).toBe("a");
      store.actions.moveSelection(1);
      expect(store.selectedSession()?.id).toBe("b");
    });
  });
});

describe("handoff dialog state", () => {
  const open = () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      createMockSession({ id: "a", lastUserInputAt: "2024-01-01T13:00:00Z" }),
      createMockSession({ id: "b", lastUserInputAt: "2024-01-01T12:00:00Z" }),
    ]);
    store.actions.beginHandoffPick("a");
    store.actions.openHandoffDialog("a", "b");
    return store;
  };

  it("ends the pick mode as it opens, on the last response and no note", () => {
    const store = open();

    // One gesture, so one Escape leaves it: a board still in pick mode under
    // an open dialog would need two.
    expect(store.state.handoffPick).toBeNull();
    expect(store.state.handoffDialog).toEqual({
      fromSessionId: "a",
      toSessionId: "b",
      turns: 1,
      pendingDigit: false,
      note: "",
      field: "turns",
    });
  });

  it("clamps the turn count to the range the endpoint accepts", () => {
    const store = open();

    store.actions.setHandoffDialogTurns(0);
    expect(store.state.handoffDialog?.turns).toBe(1);
    store.actions.setHandoffDialogTurns(999);
    expect(store.state.handoffDialog?.turns).toBe(MAX_TURNS);
    store.actions.setHandoffDialogTurns(2, true);
    expect(store.state.handoffDialog).toMatchObject({
      turns: 2,
      pendingDigit: true,
    });
  });

  it("drops a half-typed count when focus leaves the turns row", () => {
    const store = open();
    store.actions.setHandoffDialogTurns(1, true);

    store.actions.toggleHandoffDialogField();
    // `1`, Tab, `2` must not become 12: the digit was aimed at a row the
    // keyboard has left.
    expect(store.state.handoffDialog).toMatchObject({
      field: "note",
      pendingDigit: false,
    });

    store.actions.toggleHandoffDialogField();
    expect(store.state.handoffDialog?.field).toBe("turns");
  });

  it("holds the note, and closes cleanly", () => {
    const store = open();

    store.actions.setHandoffDialogNote("take it from here");
    expect(store.state.handoffDialog?.note).toBe("take it from here");

    store.actions.closeHandoffDialog();
    expect(store.state.handoffDialog).toBeNull();
    // A closed dialog's setters are no-ops rather than reopening it.
    store.actions.setHandoffDialogNote("late");
    store.actions.setHandoffDialogTurns(3);
    store.actions.toggleHandoffDialogField();
    expect(store.state.handoffDialog).toBeNull();
  });
});

describe("worktrees panel state", () => {
  it("threads the initial cursor through showWorktrees", () => {
    const store = createTUIStore();

    store.actions.showWorktrees("/repo", {
      initialCursor: "/repo/wt/alpha",
    });
    expect(store.state.worktrees).toEqual({
      repo: "/repo",
      initialCursor: "/repo/wt/alpha",
      isReturn: false,
    });

    // A return-open says so, which is what lets the panel reuse its scan.
    store.actions.showWorktrees("/repo", {
      initialCursor: "/repo/wt/alpha",
      isReturn: true,
    });
    expect(store.state.worktrees).toEqual({
      repo: "/repo",
      initialCursor: "/repo/wt/alpha",
      isReturn: true,
    });
    expect(store.state.scope).toBe("/repo");

    // A return whose action left a widened panel reopens widened: the scope
    // it carried out is the scope it opens on.
    store.actions.showWorktrees(null, {
      initialCursor: "/repo/wt/alpha",
      isReturn: true,
    });
    expect(store.state.worktrees).toEqual({
      repo: null,
      initialCursor: "/repo/wt/alpha",
      isReturn: true,
    });
    expect(store.state.scope).toBeNull();

    // The plain open (the W key) carries none.
    store.actions.showWorktrees(null);
    expect(store.state.worktrees).toEqual({
      repo: null,
      initialCursor: null,
      isReturn: false,
    });

    store.actions.hideWorktrees();
    expect(store.state.worktrees).toBeNull();
  });
});

describe("new session dialog origin marker", () => {
  it("threads the panel origin marker onto the draft", () => {
    const store = createTUIStore();

    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      existingWorktree: "/repo/.claude/worktrees/panel",
      returnToWorktrees: {
        scope: null,
        cursor: "/repo/.claude/worktrees/panel",
      },
    });

    // The marker rides the draft untouched, live scope included; its
    // absence (every non-panel origin) is pinned to null by the full-draft
    // assertions above.
    expect(store.state.newSession?.returnToWorktrees).toEqual({
      scope: null,
      cursor: "/repo/.claude/worktrees/panel",
    });
  });

  /**
   * The picker's marker carries the picker's OWN origin, so a two-deep nav
   * stack survives the round trip.
   *
   * `W` → `n` → Enter → Esc → Esc is the sequence: the panel opens the
   * picker, the picker opens this dialog, and cancelling has to rebuild BOTH
   * steps. A marker holding only repo/cursor/filter restores the middle of
   * the stack and silently drops its bottom, so the second Esc closes to the
   * session list instead of returning to the panel — taking the panel's
   * widened scope with it.
   */
  it("carries the picker's own origin through the dialog round trip", () => {
    const store = createTUIStore();
    const origin = {
      panelScope: null,
      panelCursor: "/repo/.claude/worktrees/panel",
    };

    // The BUILD half, through the helper `sourcesReturn` calls. This is the
    // line that regressed: a marker built without `origin` type-checks and
    // reads correctly everywhere until the second Esc.
    const built = sourcesReturnMarker(
      { repo: "/repo", origin },
      { cursor: "issue:/repo#144", filter: "notif" },
    );
    expect(built.origin).toEqual(origin);
    // The PICKER's scope, never the row's.
    expect(built.repo).toBe("/repo");

    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      issue: { number: 144, title: "Notifications", repoRoot: "/repo" },
      returnToSources: built,
    });

    expect(store.state.newSession?.returnToSources).toEqual({
      repo: "/repo",
      cursor: "issue:/repo#144",
      filter: "notif",
      origin,
    });

    // And the reopen puts it back where Esc reads it from, through the SAME
    // helper `cancelNewSession` calls — replaying its argument list by hand
    // here would pass even if App dropped the field.
    const marker = store.state.newSession!.returnToSources!;
    store.actions.closeNewSessionDialog();
    store.actions.showSourcePicker(marker.repo, sourcesReopenOptions(marker));

    expect(store.state.sourcePicker?.origin).toEqual(origin);
    expect(store.state.sourcePicker?.initialFilter).toBe("notif");
  });
});

describe("new-session dialog in PR mode (issue #151)", () => {
  const PR = {
    number: 151,
    title: "Worktrees panel: open-PR list",
    repoRoot: "/repo",
  };

  it("keeps the agent, placement and prompt, and nothing else", () => {
    const store = createTUIStore();
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      pr: PR,
    });

    const draft = store.state.newSession!;
    expect(draft.pr).toEqual(PR);
    // Forced, and it has to SAY the true thing for whatever reads it, even
    // though no row shows it.
    expect(draft.destination).toBe("worktree");
    expect(newSessionFields(draft)).toEqual(["agent", "placement", "prompt"]);
  });

  // `POST /spawn` refuses `pr` alongside `worktree.name`; a Name row here
  // would post one and earn a 400 on a dialog whose fields all looked
  // answerable.
  it("names no worktree, whatever the destination says", () => {
    const store = createTUIStore();
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      pr: PR,
    });
    expect(namesAWorktree(store.state.newSession!)).toBe(false);
  });

  // Normalized at the one place that opens the dialog, so no consumer has to
  // answer for a draft claiming two modes at once.
  it("is exclusive with the other three modes", () => {
    const store = createTUIStore();
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      pr: PR,
      moveChanges: true,
      fork: {
        sessionId: "s1",
        label: "claude",
        branch: "feat/x",
        canWorktree: true,
        pane: "%1",
      },
    });
    const draft = store.state.newSession!;
    expect(draft.pr).toEqual(PR);
    expect(draft.moveChanges).toBe(false);
    expect(draft.fork).toBeNull();

    // An existing worktree is where the session STARTS, so it wins over a PR
    // that exists to create one.
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      pr: PR,
      existingWorktree: "/repo/wt/a",
    });
    expect(store.state.newSession!.pr).toBeNull();
    expect(store.state.newSession!.existingWorktree).toBe("/repo/wt/a");
  });
});

describe("new-session dialog in issue mode (issue #151)", () => {
  const ISSUE = {
    number: 144,
    title: "Notifications are swallowed inside nested tmux",
    repoRoot: "/repo",
  };
  const PR = {
    number: 151,
    title: "Worktrees panel: open-PR list",
    repoRoot: "/repo",
  };

  it("keeps the agent, placement and prompt, and nothing else", () => {
    const store = createTUIStore();
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      issue: ISSUE,
    });

    const draft = store.state.newSession!;
    expect(draft.issue).toEqual(ISSUE);
    // Forced, and it has to SAY the true thing for whatever reads it, even
    // though no row shows it: an issue's worktree comes off the repo's
    // default branch, so "here" is not an option the request has.
    expect(draft.destination).toBe("worktree");
    expect(newSessionFields(draft)).toEqual(["agent", "placement", "prompt"]);
  });

  it("refuses a destination it has no row for", () => {
    const store = createTUIStore();
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      issue: ISSUE,
    });

    // Forced to the worktree the daemon will cut. A write that landed would
    // flip the draft to `here` on a dialog whose request cannot spawn into
    // `cwd`: `POST /spawn` refuses `issue` without a worktree.
    store.actions.setNewSessionDestination("here");
    expect(store.state.newSession?.destination).toBe("worktree");
  });

  // `POST /spawn` refuses `issue` alongside `worktree.name`; a Name row here
  // would post one and earn a 400 on a dialog whose fields all looked
  // answerable.
  it("names no worktree, whatever the destination says", () => {
    const store = createTUIStore();
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      issue: ISSUE,
    });
    expect(namesAWorktree(store.state.newSession!)).toBe(false);
  });

  it("is exclusive with every other mode", () => {
    const store = createTUIStore();
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      issue: ISSUE,
      moveChanges: true,
      fork: {
        sessionId: "s1",
        label: "claude",
        branch: "feat/x",
        canWorktree: true,
        pane: "%1",
      },
    });
    const draft = store.state.newSession!;
    expect(draft.issue).toEqual(ISSUE);
    expect(draft.moveChanges).toBe(false);
    expect(draft.fork).toBeNull();

    // An existing worktree is where the session STARTS, so it wins over an
    // issue that exists to create one.
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      issue: ISSUE,
      existingWorktree: "/repo/wt/a",
    });
    expect(store.state.newSession!.issue).toBeNull();
    expect(store.state.newSession!.existingWorktree).toBe("/repo/wt/a");
  });

  /**
   * No caller sends both, and the precedence is pinned so that a draft
   * cannot end up claiming two sources for one derived worktree name. The PR
   * wins because it is the more specific request: it has a HEAD to check
   * out, where an issue only names a branch to cut from.
   */
  it("yields to a PR rather than claiming the same worktree twice", () => {
    const store = createTUIStore();
    store.actions.openNewSessionDialog({
      cwd: "/repo",
      agent: "claude",
      pr: PR,
      issue: ISSUE,
    });

    const draft = store.state.newSession!;
    expect(draft.pr).toEqual(PR);
    expect(draft.issue).toBeNull();
  });
});

/**
 * `summary` is what a stock layout puts on the row, so what the user can read
 * there has to be searchable. Issue #183.
 */
describe("search over the agent's summary", () => {
  // `summary` is the normalized field the daemon ships, already through the
  // per-agent rule; the raw title rides along and nothing here reads it.
  const claude = (id: string, summary: string, lastPrompt: string | null) =>
    createMockSession({
      id,
      agentType: "claude",
      project: "proj",
      gitBranch: null,
      paneTitle: `✳ ${summary}`,
      summary,
      lastPrompt,
      prompts: lastPrompt ? [lastPrompt] : [],
    });

  it("matches a session on its summary text alone", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      claude("s1", "Wire up the summary column", "commit and push"),
      claude("s2", "Fix the scroll math", "commit and push"),
    ]);

    store.actions.setSearchQuery("scroll math");
    const filtered = store.filteredSessions();

    expect(filtered.map((f) => f.session.id)).toEqual(["s2"]);
  });

  it("carries a summary highlight so the cell can show the match", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      claude("s1", "Wire up the summary column", "commit and push"),
    ]);

    store.actions.setSearchQuery("summary");
    const filtered = store.filteredSessions();

    expect(filtered[0].highlights?.summary).toBe(
      "Wire up the <b>summary</b> column",
    );
  });

  it("finds nothing in the pane title of an agent with no rule", () => {
    // pi writes its cwd basename there; the `project` column already
    // carries that, and matching it would make the query mean two things.
    // The daemon ships `summary: null` for it, and the raw title is not a
    // search field.
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      createMockSession({
        id: "s1",
        agentType: "pi",
        project: "proj",
        gitBranch: null,
        paneTitle: "π - probe-pi-z3",
        summary: null,
        lastPrompt: null,
        prompts: [],
      }),
    ]);

    store.actions.setSearchQuery("probe-pi");
    expect(store.filteredSessions()).toHaveLength(0);
  });

  it("scores a summary hit in the prompt tier, not as a sixth source", () => {
    // Summary and prompt share one cell, so they share one contribution. A
    // separate source would raise the maximum cross-source bonus past the
    // smallest tier gap and let corroboration outrank a stronger tier.
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      claude("s1", "Wire up the summary column", "commit and push"),
    ]);

    store.actions.setSearchQuery("summary");
    const [row] = store.filteredSessions();

    expect(row.matchSources).toEqual(["prompt"]);
    expect(row.primarySource).toBe("prompt");
  });
});

describe("scope selection and mark lifetime", () => {
  it("reveals a session only onto a row the list draws", () => {
    const store = createTUIStore({
      groupBy: "project",
      collapsedGroups: ["beta"],
    });
    store.actions.setSessions([
      createMockSession({ id: "a", project: "alpha", mainRepoRoot: "/a" }),
      createMockSession({ id: "b", project: "beta", mainRepoRoot: "/a" }),
      createMockSession({ id: "c", project: "gamma", mainRepoRoot: "/c" }),
    ]);
    store.actions.setScope("/a");
    store.actions.setSelectedSessionId("a");
    const highlighted = () => {
      const item = store.selectedFlatItem();
      return item?.type === "session" ? item.filteredSession.session.id : null;
    };

    // Out of scope: no row to put a cursor on, so nothing moves.
    expect(store.actions.revealSession("c")).toBe(false);
    expect(store.state.selectedSessionId).toBe("a");
    expect(highlighted()).toBe("a");
    expect(store.selectedSession()?.id).toBe("a");

    // Behind a collapsed header: the group opens, then the cursor lands.
    expect(store.actions.revealSession("b")).toBe(true);
    expect(store.collapsedGroups().has("beta")).toBe(false);
    expect(highlighted()).toBe("b");
    expect(store.selectedSession()?.id).toBe("b");
    expect(store.selectedHeaderKey()).toBeNull();
  });
  it("reconciles hidden selection when s changes repository", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      createMockSession({ id: "a", mainRepoRoot: "/a" }),
      createMockSession({ id: "b", mainRepoRoot: "/b" }),
    ]);
    store.actions.setSelectedSessionId("a");
    store.actions.setScope("/b");
    expect(store.selectedSession()?.id).toBe("b");
    expect(store.selectedFlatItem()?.type).toBe("session");
    expect(store.state.selectedSessionId).toBeNull();
    store.actions.setSelectedSessionId("b");
    store.actions.setScope(null);
    expect(store.selectedSession()?.id).toBe("b");
  });
  for (const via of ["worktrees", "start"] as const) {
    const open = (store: ReturnType<typeof createTUIStore>, repo: string) =>
      via === "worktrees"
        ? store.actions.showWorktrees(repo)
        : store.actions.showSourcePicker(repo);
    const close = (store: ReturnType<typeof createTUIStore>) =>
      via === "worktrees"
        ? store.actions.hideWorktrees()
        : store.actions.hideSourcePicker();

    it(`narrows only the ${via} view a jump opens, and restores on leaving`, () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", mainRepoRoot: "/a" }),
        createMockSession({ id: "b", mainRepoRoot: "/b" }),
      ]);
      store.actions.setSelectedSessionId("a");
      open(store, "/b");
      // The jumped view is narrowed; the session list it returns to is not.
      expect(store.state.scope).toBe("/b");
      expect(store.baseScope()).toBeNull();
      expect(store.filteredSessions().map((s) => s.session.id)).toEqual([
        "a",
        "b",
      ]);
      expect(store.state.selectedSessionId).toBe("a");
      close(store);
      expect(store.state.scope).toBeNull();
      expect(store.selectedSession()?.id).toBe("a");
    });

    it(`restores a narrowed base after a ${via} jump to another repo`, () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", mainRepoRoot: "/a" }),
        createMockSession({ id: "b", mainRepoRoot: "/b" }),
      ]);
      store.actions.setScope("/a");
      open(store, "/b");
      expect(store.state.scope).toBe("/b");
      expect(store.baseScope()).toBe("/a");
      expect(store.filteredSessions().map((s) => s.session.id)).toEqual(["a"]);
      close(store);
      expect(store.state.scope).toBe("/a");
    });

    it(`keeps an explicit s made inside a ${via} jump`, () => {
      const store = createTUIStore({ groupBy: "none" });
      store.actions.setSessions([
        createMockSession({ id: "a", mainRepoRoot: "/a" }),
        createMockSession({ id: "b", mainRepoRoot: "/b" }),
      ]);
      open(store, "/b");
      store.actions.setScope(null);
      expect(store.baseScope()).toBeNull();
      store.actions.setScope("/b");
      expect(store.baseScope()).toBe("/b");
      close(store);
      expect(store.state.scope).toBe("/b");
      expect(store.filteredSessions().map((s) => s.session.id)).toEqual(["b"]);
    });
  }

  it("ends a jump when another view opens on the base scope", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.showWorktrees("/b");
    // `h`/`l` open the next view on the base scope.
    store.actions.showSourcePicker(store.baseScope());
    expect(store.state.scope).toBeNull();
    store.actions.hideSourcePicker();
    expect(store.state.scope).toBeNull();
  });

  it("re-establishes a jump on a return to the jumped view", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.showWorktrees("/b");
    // A dialog opened from the panel hides it (Sessions, base scope) ...
    store.actions.hideWorktrees();
    expect(store.state.scope).toBeNull();
    // ... and its cancel reopens it on the scope it carried out.
    store.actions.showWorktrees("/b", { isReturn: true });
    expect(store.state.scope).toBe("/b");
    store.actions.hideWorktrees();
    expect(store.state.scope).toBeNull();
  });

  it("tells the needs-attention band about waiting sessions the scope hides", () => {
    const store = createTUIStore({ groupBy: "none" });
    store.actions.setSessions([
      createMockSession({ id: "a", mainRepoRoot: "/a", status: "idle" }),
      createMockSession({ id: "w1", mainRepoRoot: "/b", status: "waiting" }),
      createMockSession({ id: "w2", mainRepoRoot: "/b", status: "waiting" }),
    ]);
    store.actions.setScope("/a");
    const band = store.flatItems()[0];
    expect(band).toMatchObject({
      type: "header",
      label: "needs attention",
      count: 0,
      hiddenWaiting: 2,
    });
    // A `W` jump to /b leaves the Sessions scope, and so the notice, alone.
    store.actions.showWorktrees("/b");
    expect(store.flatItems()[0]).toMatchObject({ hiddenWaiting: 2 });
    store.actions.hideWorktrees();
    store.actions.setScope(null);
    expect(store.flatItems()[0]).toMatchObject({ count: 2 });
    expect(store.flatItems()[0]).not.toHaveProperty("hiddenWaiting");
  });
  it("drops a hidden header and does not revive it when widening", () => {
    const store = createTUIStore({ groupBy: "project" });
    store.actions.setSessions([
      createMockSession({ id: "a", project: "a", mainRepoRoot: "/a" }),
      createMockSession({ id: "b", project: "b", mainRepoRoot: "/b" }),
    ]);
    store.actions.setSelectedIndex(0);
    expect(store.selectedHeaderKey()).not.toBeNull();
    store.actions.setScope("/b");
    expect(store.selectedHeaderKey()).toBeNull();
    expect(store.selectedGroupSessions().map((s) => s.id)).toEqual(["b"]);
    store.actions.setScope(null);
    expect(store.selectedHeaderKey()).toBeNull();
  });
  it("removal clears only that row's mark before its ID can be reused", () => {
    const store = createTUIStore({ groupBy: "none" });
    const a = createMockSession({ id: "a" });
    store.actions.setSessions([a, createMockSession({ id: "b" })]);
    store.actions.markSessions(["a", "b"]);
    store.actions.removeSession("a");
    store.actions.addSession(a);
    expect([...store.state.markedSessions]).toEqual(["b"]);
  });
});

it("clears marks for sessions removed by an authoritative reconnect snapshot", () => {
  const store = createTUIStore();
  store.actions.setSessions([
    createMockSession({ id: "a" }),
    createMockSession({ id: "b" }),
  ]);
  store.actions.markSessions(["a", "b"]);
  store.actions.setSessions([createMockSession({ id: "b" })]);
  expect([...store.state.markedSessions]).toEqual(["b"]);
});
describe("attention band off", () => {
  const sessions = () => [
    createMockSession({ id: "a", project: "alpha", status: "idle" }),
    createMockSession({ id: "w", project: "alpha", status: "waiting" }),
    createMockSession({ id: "b", project: "beta", status: "idle" }),
  ];

  it("keeps a waiting row in its group and out of the band", () => {
    const store = createTUIStore({ groupBy: "project", attentionBand: false });
    store.actions.setSessions(sessions());
    const keys = store
      .flatItems()
      .map((i) =>
        i.type === "header" ? i.groupKey : i.filteredSession.session.id,
      );
    // Status order within the group, as without the band: waiting first.
    expect(keys).toEqual(["alpha", "w", "a", "beta", "b"]);
    expect(keys).not.toContain(NEEDS_YOU_GROUP_KEY);
  });

  it("toggleGroupCollapse moves a waiting selection to its header", () => {
    const store = createTUIStore({ groupBy: "project", attentionBand: false });
    store.actions.setSessions(sessions());
    store.actions.setSelectedSessionId("w");
    store.actions.toggleGroupCollapse("alpha");
    expect(store.state.selectedSessionId).toBeNull();
    expect(store.selectedHeaderKey()).toBe("alpha");
  });

  it("collapseAll moves a waiting selection to a header", () => {
    const store = createTUIStore({ groupBy: "project", attentionBand: false });
    store.actions.setSessions(sessions());
    store.actions.setSelectedSessionId("w");
    store.actions.collapseAll();
    expect(store.state.selectedSessionId).toBeNull();
    expect(store.flatItems()[store.selectedIndex()]?.type).toBe("header");
  });

  it("collapseParent collapses a waiting row's group", () => {
    const store = createTUIStore({ groupBy: "project", attentionBand: false });
    store.actions.setSessions(sessions());
    store.actions.setSelectedSessionId("w");
    store.actions.collapseParent();
    expect(store.collapsedGroups().has("alpha")).toBe(true);
    expect(store.selectedHeaderKey()).toBe("alpha");
  });

  it("kills a group's waiting members with the group", () => {
    const store = createTUIStore({ groupBy: "project", attentionBand: false });
    store.actions.setSessions(sessions());
    store.actions.showGroupKillDialog("alpha");
    expect([...store.state.confirmSessionIds].sort()).toEqual(["a", "w"]);
  });

  it("leaves a collapsed group collapsed when its selected wait ends", async () => {
    // Launch selection picks the active pane's session even inside a
    // collapsed group. The row never left that group, so nothing expands.
    const persisted: Record<string, unknown>[] = [];
    const store = createTUIStore({
      groupBy: "project",
      attentionBand: false,
      collapsedGroups: ["alpha"],
      onPersistState: (updates) => {
        persisted.push(updates);
      },
    });
    const initial = sessions();
    store.actions.setSessions(initial);
    store.actions.setSelectedSessionId("w");
    store.actions.updateSession({ ...initial[1]!, status: "idle" });
    await waitForDebounce();
    expect(store.collapsedGroups().has("alpha")).toBe(true);
    expect(store.state.selectedSessionId).toBe("w");
    expect(persisted.some((u) => "collapsedGroups" in u)).toBe(false);
  });
});

describe("group rename and merge (#42)", () => {
  type Header = Extract<FlatItem, { type: "header" }>;
  const headersOf = (items: FlatItem[]) =>
    items.filter((i): i is Header => i.type === "header");

  /** A store over alpha, beta and gamma project groups, recording writes. */
  function setup(options: Parameters<typeof createTUIStore>[0] = {}) {
    const writes: Record<string, unknown>[] = [];
    const store = createTUIStore({
      groupBy: "project",
      onPersistState: (updates) => {
        writes.push(updates as Record<string, unknown>);
      },
      ...options,
    });
    store.actions.setSessions([
      createMockSession({ id: "a", project: "alpha" }),
      createMockSession({ id: "b", project: "beta" }),
      createMockSession({ id: "g", project: "gamma" }),
    ]);
    return { store, writes };
  }

  /** Put the cursor on a header (by key) or a session row (by id). */
  function select(store: ReturnType<typeof createTUIStore>, target: string) {
    const index = store
      .flatItems()
      .findIndex((i) =>
        i.type === "header"
          ? i.groupKey === target
          : i.filteredSession.session.id === target,
      );
    expect(index).toBeGreaterThanOrEqual(0);
    store.actions.setSelectedIndex(index);
  }

  it("renames a group, and the alias is what the header shows", () => {
    const { store } = setup();
    store.actions.renameGroup("beta", "Backend");
    const backend = headersOf(store.flatItems()).find(
      (h) => h.groupKey === "Backend",
    )!;
    expect(backend.label).toBe("Backend");
    expect(backend.rawKeys).toEqual(["beta"]);
    expect(store.groupAliases()).toEqual({ project: { beta: "Backend" } });
  });

  it("writes the whole groupAliases object, in one immediate write with the layout", () => {
    const { store, writes } = setup({
      groupAliases: { session: { dev: "Development" } },
      pinnedGroups: ["beta"],
    });
    store.actions.renameGroup("beta", "Backend");
    // Not debounced: a second instance reads the rename at once, and the
    // aliases, pins and collapse land together so it never sees half.
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual({
      groupAliases: {
        session: { dev: "Development" },
        project: { beta: "Backend" },
      },
      // A plain rename records no layout to restore: the layout moved with it.
      groupLayouts: {},
      pinnedGroups: ["Backend"],
      collapsedGroups: [],
    });
  });

  it("merges into an existing name, and the target's layout wins", () => {
    const { store, writes } = setup({
      pinnedGroups: ["beta", "gamma"],
      collapsedGroups: ["beta"],
    });
    store.actions.renameGroup("beta", "alpha");
    const headers = headersOf(store.flatItems());
    expect(headers.map((h) => h.groupKey)).toEqual(["gamma", "alpha"]);
    const alpha = headers.find((h) => h.groupKey === "alpha")!;
    expect(alpha.rawKeys).toEqual(["alpha", "beta"]);
    expect(alpha.members.map((m) => m.session.id)).toEqual(["a", "b"]);
    // alpha was neither pinned nor collapsed, so the merged group is neither.
    expect(store.pinnedGroups()).toEqual(["gamma"]);
    expect(store.collapsedGroups().has("alpha")).toBe(false);
    expect(writes.at(-1)).toMatchObject({
      pinnedGroups: ["gamma"],
      collapsedGroups: [],
    });
  });

  it("never duplicates a pin when both sides of a merge were pinned", () => {
    const { store } = setup({ pinnedGroups: ["beta", "alpha"] });
    store.actions.renameGroup("beta", "alpha");
    expect(store.pinnedGroups()).toEqual(["alpha"]);
  });

  it("keeps the target's collapse on a merge", () => {
    const { store } = setup({ collapsedGroups: ["alpha"] });
    store.actions.renameGroup("beta", "alpha");
    expect(store.collapsedGroups().has("alpha")).toBe(true);
    expect(store.collapsedGroups().has("beta")).toBe(false);
  });

  it("carries pin position and collapse to a brand-new name", () => {
    const { store } = setup({
      pinnedGroups: ["gamma", "beta"],
      collapsedGroups: ["beta"],
    });
    store.actions.renameGroup("beta", "Zed");
    expect(store.pinnedGroups()).toEqual(["gamma", "Zed"]);
    expect(store.collapsedGroups().has("Zed")).toBe(true);
    expect(store.collapsedGroups().has("beta")).toBe(false);
  });

  it("moves the header selection with the rename", () => {
    const { store } = setup();
    select(store, "beta");
    store.actions.renameGroup("beta", "Backend");
    expect(store.selectedHeaderKey()).toBe("Backend");
    expect(store.selectedGroupHeader()?.groupKey).toBe("Backend");
  });

  it("follows a header selected only by the first-row fallback", () => {
    const { store } = setup();
    // No explicit selection: the cursor is on the first header, alpha.
    expect(store.selectedGroupHeader()?.groupKey).toBe("alpha");
    store.actions.renameGroup("alpha", "Zed");
    // Zed now sorts last; the cursor goes with it rather than staying on
    // whatever took row 0.
    expect(store.selectedGroupHeader()?.groupKey).toBe("Zed");
  });

  describe("cwd grouping, whose labels are home-shortened", () => {
    const home = process.env.HOME ?? "/home/user";
    const alpha = `${home}/Code/alpha`;
    const beta = `${home}/Code/beta`;

    function cwdSetup(sessions: { id: string; paneCwd: string }[]) {
      const writes: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "cwd",
        collapsedGroups: [sessions[1]!.paneCwd],
        onPersistState: (updates) => {
          writes.push(updates as Record<string, unknown>);
        },
      });
      store.actions.setSessions(
        sessions.map((s) => createMockSession({ ...s, project: "p" })),
      );
      return { store, writes };
    }

    it("merges into a group named by its displayed label", () => {
      const { store } = cwdSetup([
        { id: "a", paneCwd: alpha },
        { id: "b", paneCwd: beta },
      ]);
      const target = headersOf(store.flatItems()).find(
        (h) => h.groupKey === beta,
      )!;
      expect(target.label).not.toBe(beta);
      store.actions.renameGroup(alpha, target.label);
      const headers = headersOf(store.flatItems());
      expect(headers).toHaveLength(1);
      expect(headers[0]!.groupKey).toBe(beta);
      expect(headers[0]!.rawKeys).toEqual([alpha, beta]);
      // The target's layout wins, as in any merge.
      expect(store.collapsedGroups().has(beta)).toBe(true);
      expect(store.groupAliases()).toEqual({ cwd: { [alpha]: beta } });
      // The toast names the group the way its header does, and the undo,
      // fitted to whatever columns the toast has.
      expect(store.toastFit()?.(36)).toBe(mergedToast(target.label, 36));
      expect(store.toastFit()?.(28)).toBe(mergedToast(target.label, 28));
      expect(store.state.toastMessage).toBe(mergedToast(target.label, 36));
    });

    it("keeps the toast to one line for a long name", () => {
      const { store } = cwdSetup([
        { id: "a", paneCwd: alpha },
        { id: "b", paneCwd: beta },
      ]);
      store.actions.renameGroup(alpha, "x".repeat(60));
      // The toast's box is 40 columns, 36 inside its border and padding.
      expect(store.state.toastMessage!.length).toBeLessThanOrEqual(36);
      expect(store.toastFit()?.(30)?.length).toBeLessThanOrEqual(30);
    });

    it("merges from the prompt into a group named by its full path past the name cap", () => {
      const deep = (leaf: string) =>
        `/srv/${"nested-directory/".repeat(5)}${leaf}`;
      const { store } = cwdSetup([
        { id: "a", paneCwd: deep("alpha") },
        { id: "b", paneCwd: deep("beta") },
      ]);
      expect(deep("beta").length).toBeGreaterThan(64);
      store.actions.openRenamePrompt(deep("alpha"));
      store.actions.setPaletteQuery(deep("beta"));
      store.actions.commitRenamePrompt();
      const headers = headersOf(store.flatItems());
      expect(headers).toHaveLength(1);
      expect(headers[0]!.rawKeys).toEqual([deep("alpha"), deep("beta")]);
      // The merge survives a reload of what was written.
      store.actions.reloadUIState({ groupAliases: {} });
      store.actions.reloadUIState({
        groupAliases: { cwd: { [deep("alpha")]: deep("beta") } },
      });
      expect(headersOf(store.flatItems())).toHaveLength(1);
    });
  });

  it("rewrites every member's entry when a merged group is renamed", () => {
    const { store } = setup({
      groupAliases: { project: { alpha: "X", beta: "X" } },
    });
    store.actions.renameGroup("X", "Y");
    expect(store.groupAliases()).toEqual({
      project: { alpha: "Y", beta: "Y" },
    });
  });

  it("deletes an alias renamed back to its raw key", () => {
    const { store } = setup({ groupAliases: { project: { beta: "B" } } });
    store.actions.renameGroup("B", "beta");
    expect(store.groupAliases()).toEqual({});
    expect(
      headersOf(store.flatItems()).find((h) => h.groupKey === "beta")?.rawKeys,
    ).toEqual(["beta"]);
  });

  it("renames a merged group to one member's raw key without aliasing that key to itself", () => {
    const { store } = setup({
      groupAliases: { project: { alpha: "X", beta: "X" } },
    });
    store.actions.renameGroup("X", "alpha");
    expect(store.groupAliases()).toEqual({ project: { beta: "alpha" } });
  });

  it("sanitizes the name before it becomes a key", () => {
    const { store } = setup();
    store.actions.renameGroup("beta", "  Back\x1b[31mend\0  ");
    expect(store.groupAliases()).toEqual({ project: { beta: "Back[31mend" } });
  });

  it("does nothing for an empty name, a synthetic header, or no grouping", () => {
    const { store, writes } = setup();
    store.actions.renameGroup("beta", "   ");
    store.actions.renameGroup(NEEDS_YOU_GROUP_KEY, "x");
    store.actions.renameGroup(SESSIONS_GROUP_KEY, "x");
    expect(store.groupAliases()).toEqual({});
    store.actions.setGroupBy("none");
    writes.length = 0;
    store.actions.renameGroup("", "x");
    expect(store.groupAliases()).toEqual({});
    expect(writes).toEqual([]);
  });

  it("resets a merge with no recorded layouts by copying the group's layout to each", () => {
    // Aliases saved before layouts were recorded: every key carried the
    // group's layout here, so each takes it back.
    const { store, writes } = setup({
      groupAliases: { project: { alpha: "X", beta: "X" } },
      pinnedGroups: ["gamma", "X"],
      collapsedGroups: ["X"],
    });
    select(store, "X");
    store.actions.resetGroupName("X");
    expect(store.groupAliases()).toEqual({});
    expect(headersOf(store.flatItems()).map((h) => h.groupKey)).toEqual([
      "gamma",
      "alpha",
      "beta",
    ]);
    expect(store.pinnedGroups()).toEqual(["gamma", "alpha", "beta"]);
    expect(store.collapsedGroups()).toEqual(new Set(["alpha", "beta"]));
    expect(store.selectedHeaderKey()).toBe("alpha");
    expect(store.state.toastMessage).toBe("Reset: alpha, beta");
    expect(store.toastFit()?.(36)).toBe(resetToast(["alpha", "beta"], 36));
    expect(writes.at(-1)).toEqual({
      groupAliases: {},
      groupLayouts: {},
      pinnedGroups: ["gamma", "alpha", "beta"],
      collapsedGroups: ["alpha", "beta"],
    });
  });

  describe("reset restores each source's own layout", () => {
    /** ccmux, dotfiles and x, with dotfiles pinned to the top and ccmux
     *  pinned to the bottom (which pins everything above it) and collapsed:
     *  the layout TUI Test merged dotfiles out of. */
    function pinnedSetup(options: Parameters<typeof createTUIStore>[0] = {}) {
      const writes: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "project",
        pinnedGroups: ["dotfiles", "x", "ccmux"],
        collapsedGroups: ["ccmux"],
        onPersistState: (updates) => {
          writes.push(updates as Record<string, unknown>);
        },
        ...options,
      });
      store.actions.setSessions([
        createMockSession({ id: "c", project: "ccmux" }),
        createMockSession({ id: "d", project: "dotfiles" }),
        createMockSession({ id: "x", project: "x" }),
      ]);
      return { store, writes };
    }
    const order = (store: ReturnType<typeof createTUIStore>) =>
      headersOf(store.flatItems()).map((h) => h.groupKey);

    it("gives a merged-away group back its pin and collapse, and the target keeps its own", () => {
      const { store, writes } = pinnedSetup();
      store.actions.renameGroup("dotfiles", "ccmux");
      expect(order(store)).toEqual(["x", "ccmux"]);
      // The merge recorded dotfiles' own layout, whole, beside the aliases.
      expect(writes.at(-1)).toMatchObject({
        groupAliases: { project: { dotfiles: "ccmux" } },
        groupLayouts: {
          project: {
            pins: ["dotfiles", "x", "ccmux"],
            merged: { dotfiles: { collapsed: false } },
          },
        },
      });

      store.actions.resetGroupName("ccmux");
      expect(order(store)).toEqual(["dotfiles", "x", "ccmux"]);
      expect(store.pinnedGroups()).toEqual(["dotfiles", "x", "ccmux"]);
      expect(store.collapsedGroups().has("dotfiles")).toBe(false);
      expect(store.collapsedGroups().has("ccmux")).toBe(true);
      // The snapshot is spent: cleared with the alias, in the same write.
      expect(store.groupLayouts()).toEqual({});
      expect(writes.at(-1)).toMatchObject({
        groupAliases: {},
        groupLayouts: {},
        pinnedGroups: ["dotfiles", "x", "ccmux"],
        collapsedGroups: ["ccmux"],
      });
    });

    it("restores a collapsed source as collapsed", () => {
      const { store } = pinnedSetup({
        pinnedGroups: [],
        collapsedGroups: ["dotfiles"],
      });
      store.actions.renameGroup("dotfiles", "ccmux");
      expect(store.collapsedGroups().has("ccmux")).toBe(false);
      store.actions.resetGroupName("ccmux");
      expect(store.collapsedGroups().has("dotfiles")).toBe(true);
      expect(store.collapsedGroups().has("ccmux")).toBe(false);
    });

    it("survives a restart: the snapshot comes back from state.json", () => {
      const { store } = pinnedSetup({
        pinnedGroups: ["x", "ccmux"],
        groupAliases: { project: { dotfiles: "ccmux" } },
        groupLayouts: {
          project: {
            pins: ["dotfiles", "x", "ccmux"],
            merged: { dotfiles: { collapsed: true } },
          },
        },
      });
      store.actions.resetGroupName("ccmux");
      expect(store.pinnedGroups()).toEqual(["dotfiles", "x", "ccmux"]);
      expect(store.collapsedGroups().has("dotfiles")).toBe(true);
    });

    it("restores a merge another instance made", () => {
      const { store } = pinnedSetup({ pinnedGroups: [] });
      store.actions.reloadUIState({
        groupAliases: { project: { dotfiles: "ccmux" } },
        groupLayouts: {
          project: {
            pins: ["dotfiles", "x", "ccmux"],
            merged: { dotfiles: { collapsed: false } },
          },
        },
        pinnedGroups: ["x", "ccmux"],
      });
      store.actions.resetGroupName("ccmux");
      expect(store.pinnedGroups()).toEqual(["dotfiles", "x", "ccmux"]);
    });

    it("keeps the target's own changes made while merged", () => {
      const { store } = pinnedSetup();
      store.actions.renameGroup("dotfiles", "ccmux");
      store.actions.toggleGroupCollapse("ccmux"); // expand the merged group
      store.actions.moveGroupToEdge("ccmux", "top");
      store.actions.resetGroupName("ccmux");
      // ccmux keeps what was done to it while merged; dotfiles gets its own.
      expect(store.collapsedGroups().has("ccmux")).toBe(false);
      expect(order(store)[0]).toBe("dotfiles");
      expect(order(store)).toContain("ccmux");
      expect(store.collapsedGroups().has("dotfiles")).toBe(false);
    });

    it("lets a pin or collapse the source has now win over its snapshot", () => {
      // Another instance (or a stale write) gave dotfiles its own entries
      // while it was merged: newer than the snapshot, so they stand.
      const { store } = pinnedSetup({
        pinnedGroups: ["x", "ccmux", "dotfiles"],
        collapsedGroups: ["dotfiles"],
        groupAliases: { project: { dotfiles: "ccmux" } },
        groupLayouts: {
          project: {
            pins: ["dotfiles", "x", "ccmux"],
            merged: { dotfiles: { collapsed: false } },
          },
        },
      });
      store.actions.resetGroupName("ccmux");
      expect(store.pinnedGroups()).toEqual(["x", "ccmux", "dotfiles"]);
      expect(store.collapsedGroups().has("dotfiles")).toBe(true);
    });

    it("gives a renamed group's own key the group's layout, and a merged source its own", () => {
      const { store } = pinnedSetup({
        pinnedGroups: ["dotfiles", "x", "ccmux"],
        collapsedGroups: ["ccmux"],
      });
      // ccmux is renamed (its layout moves to Main), then dotfiles merges in.
      store.actions.renameGroup("ccmux", "Main");
      store.actions.renameGroup("dotfiles", "Main");
      store.actions.resetGroupName("Main");
      expect(store.pinnedGroups()).toEqual(["dotfiles", "x", "ccmux"]);
      expect(store.collapsedGroups().has("ccmux")).toBe(true);
      expect(store.collapsedGroups().has("dotfiles")).toBe(false);
    });

    it("records the pins by raw key, not by the names they had", () => {
      const store = createTUIStore({
        groupBy: "project",
        pinnedGroups: ["beta", "alpha", "gamma"],
      });
      store.actions.setSessions(
        ["alpha", "beta", "gamma", "zeta"].map((p) =>
          createMockSession({ id: p, project: p }),
        ),
      );
      store.actions.renameGroup("beta", "Beta");
      store.actions.renameGroup("alpha", "Alpha");
      store.actions.renameGroup("Alpha", "gamma");
      store.actions.renameGroup("Beta", "gamma");
      // Recorded again on the second merge, alpha (merged away already)
      // kept where it stood.
      expect(store.groupLayouts().project).toEqual({
        pins: ["beta", "alpha", "gamma"],
        merged: { alpha: { collapsed: false }, beta: { collapsed: false } },
      });
    });

    it("keeps the snapshot of a group whose key is __proto__", () => {
      const store = createTUIStore({
        groupBy: "project",
        pinnedGroups: ["__proto__", "alpha"],
        collapsedGroups: ["__proto__"],
      });
      store.actions.setSessions([
        createMockSession({ id: "p", project: "__proto__" }),
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "z", project: "zeta" }),
      ]);
      store.actions.renameGroup("__proto__", "alpha");
      const { merged } = store.groupLayouts().project!;
      expect(Object.hasOwn(merged, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
      store.actions.resetGroupName("alpha");
      expect(store.pinnedGroups()).toEqual(["__proto__", "alpha"]);
      expect(store.collapsedGroups().has("__proto__")).toBe(true);
    });

    it("drops a snapshot once its key is no longer merged away", () => {
      const { store } = pinnedSetup();
      store.actions.renameGroup("dotfiles", "ccmux");
      // Renaming the merged group to dotfiles' own key un-aliases dotfiles.
      store.actions.renameGroup("ccmux", "dotfiles");
      expect(store.groupAliases()).toEqual({
        project: { ccmux: "dotfiles" },
      });
      expect(store.groupLayouts()).toEqual({});
    });

    it("keeps other modes' snapshots when writing one mode's", () => {
      const { store, writes } = pinnedSetup({
        groupAliases: { session: { a: "b" } },
        groupLayouts: {
          session: { pins: [], merged: { a: { collapsed: true } } },
        },
      });
      store.actions.renameGroup("dotfiles", "ccmux");
      expect(writes.at(-1)?.groupLayouts).toEqual({
        session: { pins: [], merged: { a: { collapsed: true } } },
        project: {
          pins: ["dotfiles", "x", "ccmux"],
          merged: { dotfiles: { collapsed: false } },
        },
      });
    });
  });

  describe("reset puts merged pins back in order", () => {
    /** One live project group per key in `projects`, pinned `pins`. */
    function board(
      pins: string[],
      projects: readonly string[],
      options: Parameters<typeof createTUIStore>[0] = {},
    ) {
      const store = createTUIStore({
        groupBy: "project",
        pinnedGroups: pins,
        ...options,
      });
      store.actions.setSessions(
        projects.map((p) => createMockSession({ id: p, project: p })),
      );
      return store;
    }
    const permutations = <T>(xs: readonly T[]): T[][] =>
      xs.length
        ? xs.flatMap((x, i) =>
            permutations(xs.filter((_, j) => j !== i)).map((rest) => [
              x,
              ...rest,
            ]),
          )
        : [[]];

    it.each([
      ["alpha first", ["alpha", "beta"]],
      ["beta first", ["beta", "alpha"]],
    ])(
      "restores two merges into one group whichever merged first (%s)",
      (_, sources) => {
        // TUI Test's live case: beta's record was taken after alpha had
        // merged, so alpha was not among its neighbours.
        const store = board(
          ["beta", "alpha", "gamma"],
          ["alpha", "beta", "gamma", "zeta"],
        );
        for (const source of sources!)
          store.actions.renameGroup(source, "gamma");
        expect(store.pinnedGroups()).toEqual(["gamma"]);
        store.actions.resetGroupName("gamma");
        expect(store.pinnedGroups()).toEqual(["beta", "alpha", "gamma"]);
      },
    );

    it.each([
      ["Alpha first", ["Alpha", "Beta"]],
      ["Beta first", ["Beta", "Alpha"]],
    ])("restores two groups renamed before they merged (%s)", (_, sources) => {
      const store = board(
        ["beta", "alpha", "gamma"],
        ["alpha", "beta", "gamma", "zeta"],
      );
      store.actions.renameGroup("beta", "Beta");
      store.actions.renameGroup("alpha", "Alpha");
      expect(store.pinnedGroups()).toEqual(["Beta", "Alpha", "gamma"]);
      for (const source of sources!) store.actions.renameGroup(source, "gamma");
      store.actions.resetGroupName("gamma");
      expect(store.pinnedGroups()).toEqual(["beta", "alpha", "gamma"]);
    });

    it("restores a chain of merges into the first pin", () => {
      // b's record has c after it; c's record does not have b. Placing
      // each on its own put c ahead of b.
      const store = board(["a", "b", "c"], ["a", "b", "c", "z"]);
      store.actions.renameGroup("b", "a");
      store.actions.renameGroup("c", "a");
      store.actions.resetGroupName("a");
      expect(store.pinnedGroups()).toEqual(["a", "b", "c"]);
    });

    it("restores every two-merge sequence over three pinned groups", () => {
      // Each pin order, each group renamed or not, every source and target
      // for the first merge, then the third group merged either way.
      const failures: unknown[] = [];
      for (const pins of permutations(["a", "b", "c"]))
        for (let mask = 0; mask < 8; mask++) {
          const named = (raw: string) =>
            mask & (1 << "abc".indexOf(raw)) ? raw.toUpperCase() : raw;
          for (const source of pins)
            for (const target of pins.filter((k) => k !== source)) {
              const third = pins.find((k) => k !== source && k !== target)!;
              for (const [from, to] of [
                [target, third],
                [third, target],
              ]) {
                const store = board(pins, ["a", "b", "c", "z"]);
                for (const raw of pins)
                  if (named(raw) !== raw)
                    store.actions.renameGroup(raw, named(raw));
                store.actions.renameGroup(named(source), named(target));
                // The first target may have been renamed by the merge: the
                // second step names groups as their headers do now.
                const label = (raw: string) =>
                  store.groupAliases().project?.[raw] ?? raw;
                store.actions.renameGroup(label(from!), label(to!));
                store.actions.resetGroupName(label(to!));
                const got = store.pinnedGroups();
                if (JSON.stringify(got) !== JSON.stringify(pins))
                  failures.push({
                    pins,
                    renamed: pins.filter((k) => named(k) !== k),
                    merges: [
                      [source, target],
                      [from, to],
                    ],
                    got,
                  });
              }
            }
        }
      expect(failures).toEqual([]);
    });

    it.each([
      ["t1", "t2"],
      ["t2", "t1"],
    ])(
      "restores pins merged into different groups (reset %s, then %s)",
      (first, second) => {
        const store = board(
          ["b", "a", "t1", "t2"],
          ["a", "b", "t1", "t2", "z"],
        );
        store.actions.renameGroup("a", "t1");
        store.actions.renameGroup("b", "t2");
        expect(store.pinnedGroups()).toEqual(["t1", "t2"]);
        store.actions.resetGroupName(first!);
        store.actions.resetGroupName(second!);
        expect(store.pinnedGroups()).toEqual(["b", "a", "t1", "t2"]);
      },
    );

    it("restores pins merged into different groups in every pin order, renamed or not, reset either way", () => {
      const failures: unknown[] = [];
      for (const pins of permutations(["a", "b", "t1", "t2"]))
        for (const renamed of [false, true])
          for (const resets of [
            ["t1", "t2"],
            ["t2", "t1"],
          ]) {
            const store = board(pins, ["a", "b", "t1", "t2", "z"]);
            const named = (raw: string) => (renamed ? raw.toUpperCase() : raw);
            if (renamed)
              for (const raw of pins)
                store.actions.renameGroup(raw, named(raw));
            store.actions.renameGroup(named("a"), named("t1"));
            store.actions.renameGroup(named("b"), named("t2"));
            for (const target of resets)
              store.actions.resetGroupName(named(target));
            const got = store.pinnedGroups();
            if (JSON.stringify(got) !== JSON.stringify(pins))
              failures.push({ pins, renamed, resets, got });
          }
      expect(failures).toEqual([]);
    });

    it("knows a merged pin by the alias table, not by which sessions are live", () => {
      const store = board(["a", "x", "b", "t"], ["a", "x", "b", "t", "z"]);
      store.actions.renameGroup("a", "b");
      store.actions.renameGroup("x", "t");
      expect(store.pinnedGroups()).toEqual(["b", "t"]);
      // b's own session goes away; a, merged into b, keeps the group live.
      store.actions.setSessions(
        ["a", "x", "t", "z"].map((p) =>
          createMockSession({ id: p, project: p }),
        ),
      );
      store.actions.resetGroupName("t");
      expect(store.pinnedGroups()).toEqual(["x", "b", "t"]);
      // b comes back, and the other merge still resets into place.
      store.actions.setSessions(
        ["a", "x", "b", "t", "z"].map((p) =>
          createMockSession({ id: p, project: p }),
        ),
      );
      store.actions.resetGroupName("b");
      expect(store.pinnedGroups()).toEqual(["a", "x", "b", "t"]);
    });

    it("ignores a layout saved with name-based neighbours", () => {
      // An f5932f4 record: `N` was the name of the group behind raw n, and
      // raw N is now shown as Other. Its neighbours mean nothing now, so s
      // resets like a merge saved before layouts were recorded: beside t.
      const store = board(["N", "Other", "t"], ["s", "n", "N", "t", "z"], {
        groupAliases: { project: { N: "Other", n: "N", s: "t" } },
        groupLayouts: {
          project: {
            s: { pin: 0, collapsed: false, order: ["s", "N", "Other", "t"] },
          },
        } as unknown as GroupLayouts,
      });
      store.actions.resetGroupName("t");
      expect(store.pinnedGroups()).toEqual(["N", "Other", "t", "s"]);
    });

    it("puts back a pin made between two merges where it was", () => {
      const store = board(["a", "b"], ["a", "b", "n", "z"]);
      store.actions.renameGroup("b", "a");
      store.actions.moveGroupToEdge("n", "top");
      expect(store.pinnedGroups()).toEqual(["n", "a"]);
      store.actions.renameGroup("n", "a");
      store.actions.resetGroupName("a");
      expect(store.pinnedGroups()).toEqual(["n", "a", "b"]);
    });

    it("keeps a pin moved while a merge was outstanding where it was moved", () => {
      const store = board(["a", "b", "c"], ["a", "b", "c", "z"]);
      store.actions.renameGroup("b", "a");
      store.actions.moveGroupToEdge("c", "top");
      expect(store.pinnedGroups()).toEqual(["c", "a"]);
      store.actions.resetGroupName("a");
      // c stays on top; b comes back after a, the pin it followed.
      expect(store.pinnedGroups()).toEqual(["c", "a", "b"]);
    });

    it("never takes a name for a raw key", () => {
      // Beta's pin is beta's: delta named Beta afterwards is another group.
      const store = board(
        ["beta", "alpha", "gamma", "delta"],
        ["alpha", "beta", "gamma", "delta", "z"],
      );
      store.actions.renameGroup("beta", "Beta");
      store.actions.renameGroup("alpha", "gamma");
      store.actions.renameGroup("Beta", "gamma");
      store.actions.renameGroup("delta", "Beta");
      expect(store.pinnedGroups()).toEqual(["gamma", "Beta"]);
      store.actions.resetGroupName("gamma");
      expect(store.pinnedGroups()).toEqual(["beta", "alpha", "gamma", "Beta"]);
    });

    it("pins every key a merged group held, its own beside one renamed to it", () => {
      // alpha took the name gamma while gamma had no session; gamma's
      // session came back into the same group.
      const store = board(["x", "delta"], ["alpha", "delta", "x", "z"]);
      store.actions.renameGroup("alpha", "gamma");
      store.actions.setSessions(
        ["alpha", "gamma", "delta", "x", "z"].map((p) =>
          createMockSession({ id: p, project: p }),
        ),
      );
      store.actions.moveGroupToEdge("gamma", "top");
      expect(store.pinnedGroups()).toEqual(["gamma", "x", "delta"]);
      store.actions.renameGroup("gamma", "delta");
      store.actions.resetGroupName("delta");
      expect(store.pinnedGroups()).toEqual(["alpha", "gamma", "x", "delta"]);
    });

    it("leaves a group unpinned that was unpinned when it merged", () => {
      const store = board(["a", "b", "c"], ["a", "b", "c", "z"]);
      store.actions.renameGroup("b", "a");
      // Another instance unpins c, then c merges into a.
      store.actions.reloadUIState({ pinnedGroups: ["a"] });
      store.actions.renameGroup("c", "a");
      store.actions.resetGroupName("a");
      expect(store.pinnedGroups()).toEqual(["a", "b"]);
    });

    it("restores the original pins and collapse after any run of merges, renames and resets", () => {
      // Seeded (mulberry32), so a failure reproduces.
      let seed = 0x5eed;
      const random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(xs: readonly T[]): T =>
        xs[Math.floor(random() * xs.length)]!;
      const shuffle = <T>(xs: readonly T[]): T[] =>
        xs
          .map((x) => [random(), x] as const)
          .sort((p, q) => p[0] - q[0])
          .map(([, x]) => x);
      const raws = ["a", "b", "c", "d", "e", "f"];
      const failures: unknown[] = [];
      for (let run = 0; run < 300; run++) {
        const pins = shuffle(raws).slice(0, 1 + Math.floor(random() * 6));
        const folded = shuffle(raws).slice(0, Math.floor(random() * 4));
        const store = board(pins, raws, { collapsedGroups: folded });
        const steps: string[] = [];
        const named = () => [
          ...new Set(Object.values(store.groupAliases().project ?? {})),
        ];
        for (let step = 0; step < 8; step++) {
          const groups = headersOf(store.flatItems()).map((h) => h.groupKey);
          const roll = random();
          if (roll < 0.6 && groups.length > 1) {
            const source = pick(groups);
            const target = pick(groups.filter((g) => g !== source));
            steps.push(`${source}>${target}`);
            store.actions.renameGroup(source, target);
          } else if (roll < 0.8) {
            // A name, never a raw key: renaming a merged group to one of
            // its members' keys un-merges that member by rename. Names are
            // reused, so a group can take a name another one had.
            const group = pick(groups);
            const name = pick(["N0", "N1", "N2"]);
            steps.push(`${group}=${name}`);
            store.actions.renameGroup(group, name);
          } else if (named().length) {
            const group = pick(named());
            steps.push(`reset ${group}`);
            store.actions.resetGroupName(group);
          }
        }
        while (named().length) {
          const group = pick(named());
          steps.push(`reset ${group}`);
          store.actions.resetGroupName(group);
        }
        const got = {
          pins: store.pinnedGroups(),
          folded: [...store.collapsedGroups()].sort(),
        };
        const want = { pins, folded: [...folded].sort() };
        if (JSON.stringify(got) !== JSON.stringify(want))
          failures.push({ run, want, steps, got });
      }
      expect({ failed: failures.length, first: failures.slice(0, 3) }).toEqual({
        failed: 0,
        first: [],
      });
    });
  });

  it("resets only the current mode's aliases", () => {
    const { store } = setup({
      groupAliases: {
        project: { beta: "B" },
        session: { beta: "B" },
      },
    });
    store.actions.resetGroupName("B");
    expect(store.groupAliases()).toEqual({ session: { beta: "B" } });
  });

  it("knows which groups have a name to reset", () => {
    const { store } = setup({ groupAliases: { project: { beta: "alpha" } } });
    expect(store.groupHasAlias("alpha")).toBe(true);
    expect(store.groupHasAlias("gamma")).toBe(false);
  });

  it("keeps aliases through group-by changes", () => {
    const { store, writes } = setup({
      groupAliases: { project: { beta: "Backend" } },
    });
    store.actions.cycleGroupBy();
    store.actions.setGroupBy("project");
    expect(store.groupAliases()).toEqual({ project: { beta: "Backend" } });
    expect(writes.some((w) => "groupAliases" in w)).toBe(false);
    expect(
      headersOf(store.flatItems()).some((h) => h.groupKey === "Backend"),
    ).toBe(true);
  });

  it("never prunes an alias whose group has no sessions left", () => {
    const { store } = setup();
    store.actions.renameGroup("beta", "Backend");
    store.actions.setSessions([
      createMockSession({ id: "a", project: "alpha" }),
    ]);
    store.actions.renameGroup("alpha", "Front");
    expect(store.groupAliases()).toEqual({
      project: { beta: "Backend", alpha: "Front" },
    });
    // The first new session in beta lands back in its renamed group.
    store.actions.setSessions([
      createMockSession({ id: "a", project: "alpha" }),
      createMockSession({ id: "b2", project: "beta" }),
    ]);
    expect(
      headersOf(store.flatItems()).find((h) => h.groupKey === "Backend")
        ?.members[0]?.session.id,
    ).toBe("b2");
  });

  it("keeps a merged group's collapse when another group's collapse is persisted", async () => {
    const { store, writes } = setup({
      groupAliases: { project: { alpha: "X", beta: "X" } },
    });
    store.actions.toggleGroupCollapse("X");
    store.actions.toggleGroupCollapse("gamma");
    await waitForDebounce();
    expect(writes.at(-1)?.collapsedGroups).toEqual(["X", "gamma"]);
  });

  it("collapses the merged group a session row belongs to", () => {
    const { store } = setup({
      groupAliases: { project: { alpha: "X", beta: "X" } },
    });
    select(store, "b");
    store.actions.collapseParent();
    expect(store.collapsedGroups().has("X")).toBe(true);
    expect(store.selectedHeaderKey()).toBe("X");
  });

  it("matches a search on the displayed name and on the raw key", () => {
    const { store } = setup({
      groupBy: "session",
      groupAliases: { session: { work: "Office" } },
    });
    store.actions.setSessions([
      createMockSession({ id: "w", project: "p1", tmuxTarget: "work:0.0" }),
      createMockSession({ id: "h", project: "p2", tmuxTarget: "home:0.0" }),
    ]);
    store.actions.setSearchQuery("Office");
    expect(store.filteredSessions().map((f) => f.session.id)).toEqual(["w"]);
    store.actions.setSearchQuery("work");
    expect(store.filteredSessions().map((f) => f.session.id)).toEqual(["w"]);
  });

  describe("reloadUIState", () => {
    it("picks up another instance's aliases", () => {
      const { store } = setup();
      store.actions.reloadUIState({
        groupAliases: { project: { beta: "Backend" } },
      });
      expect(store.groupAliases()).toEqual({ project: { beta: "Backend" } });
      expect(
        headersOf(store.flatItems()).some((h) => h.groupKey === "Backend"),
      ).toBe(true);
    });

    it("drops malformed aliases from disk", () => {
      const { store } = setup();
      store.actions.reloadUIState({
        groupAliases: { project: { beta: 7 } } as never,
      });
      expect(store.groupAliases()).toEqual({});
    });

    it("moves a selected header whose group another instance renamed away", () => {
      const { store } = setup();
      select(store, "beta");
      store.actions.reloadUIState({
        groupAliases: { project: { beta: "Backend" } },
      });
      expect(store.selectedHeaderKey()).toBe("Backend");
    });

    it("does not revert a b, f or p press still waiting to be written", () => {
      const { store } = setup();
      store.actions.cycleGroupBy(); // project -> cwd
      store.actions.toggleHideIdle(); // false -> true
      const prompt = store.state.promptDisplay;
      store.actions.cyclePrompt();
      const cycled = store.state.promptDisplay;
      expect(cycled).not.toBe(prompt);
      // An older file lands (the daemon's write, say) before the debounce.
      store.actions.reloadUIState({
        groupBy: "project",
        hideIdle: false,
        promptDisplay: prompt,
      });
      expect(store.state.groupBy).toBe("cwd");
      expect(store.state.hideIdle).toBe(true);
      expect(store.state.promptDisplay).toBe(cycled);
    });

    it("does not revert a local change still waiting to be written", () => {
      const { store } = setup();
      store.actions.toggleGroupCollapse("alpha");
      // An echo of an older file arrives before the debounced write lands.
      store.actions.reloadUIState({ collapsedGroups: [] });
      expect(store.collapsedGroups().has("alpha")).toBe(true);
    });
  });

  describe("rename prompt", () => {
    it("opens prefilled with the group's label, in the palette slot", () => {
      const { store } = setup({
        groupAliases: { project: { beta: "Backend" } },
      });
      store.actions.openRenamePrompt("Backend");
      expect(store.state.palette).toEqual({
        query: "Backend",
        highlight: null,
        rename: {
          groupKey: "Backend",
          label: "Backend",
          groupBy: "project",
          members: ["Backend", "beta"],
        },
      });
    });

    it("cancels when another instance reset the group under it", () => {
      const { store, writes } = setup({
        groupAliases: { project: { beta: "Backend" } },
      });
      store.actions.openRenamePrompt("Backend");
      // Another picker resets Backend: there is no Backend group any more.
      store.actions.reloadUIState({ groupAliases: {} });
      store.actions.setPaletteQuery("Zed");
      store.actions.commitRenamePrompt();
      // No phantom alias for a raw key nothing derives, and no "Renamed".
      expect(store.groupAliases()).toEqual({});
      expect(writes.some((w) => "groupAliases" in w)).toBe(false);
      expect(store.state.toastMessage).toBe("Group changed; rename cancelled");
    });

    it("cancels when another instance renamed the group under it", () => {
      const { store } = setup();
      store.actions.openRenamePrompt("beta");
      store.actions.reloadUIState({
        groupAliases: { project: { beta: "Backend" } },
      });
      store.actions.setPaletteQuery("Zed");
      store.actions.commitRenamePrompt();
      expect(store.groupAliases()).toEqual({ project: { beta: "Backend" } });
      expect(store.state.toastMessage).toBe("Group changed; rename cancelled");
    });

    it("cancels when another instance merged a group into it", () => {
      const { store } = setup();
      store.actions.openRenamePrompt("beta");
      store.actions.reloadUIState({
        groupAliases: { project: { gamma: "beta" } },
      });
      store.actions.setPaletteQuery("Zed");
      store.actions.commitRenamePrompt();
      expect(store.groupAliases()).toEqual({ project: { gamma: "beta" } });
    });

    it("still renames when only the group's sessions changed meanwhile", () => {
      const { store } = setup({
        groupAliases: { project: { beta: "Backend" } },
      });
      store.actions.openRenamePrompt("Backend");
      // A new session lands in the group; its names did not change.
      store.actions.setSessions([
        createMockSession({ id: "a", project: "alpha" }),
        createMockSession({ id: "b", project: "beta" }),
        createMockSession({ id: "b2", project: "beta" }),
      ]);
      store.actions.setPaletteQuery("Zed");
      store.actions.commitRenamePrompt();
      expect(store.groupAliases()).toEqual({ project: { beta: "Zed" } });
    });

    it("cancels when another instance changed the grouping under it", () => {
      const { store, writes } = setup();
      store.actions.openRenamePrompt("beta");
      // The watcher applies another picker's `b` while the prompt is up.
      store.actions.reloadUIState({ groupBy: "session" });
      store.actions.setPaletteQuery("Backend");
      store.actions.commitRenamePrompt();
      expect(store.state.palette).toBeNull();
      expect(store.groupAliases()).toEqual({});
      expect(writes.some((w) => "groupAliases" in w)).toBe(false);
      expect(store.state.toastMessage).toContain("Grouping changed");
    });

    it("opens in the sidebar, where the command palette does not", () => {
      const { store } = setup({ sidebar: true });
      store.actions.openPalette();
      expect(store.state.palette).toBeNull();
      store.actions.openRenamePrompt("beta");
      expect(store.state.palette?.rename?.groupKey).toBe("beta");
    });

    it("previews the group a typed name merges into", () => {
      const { store } = setup();
      store.actions.openRenamePrompt("beta");
      expect(store.renameMergeTarget()).toBeNull();
      store.actions.setPaletteQuery("alpha");
      expect(store.renameMergeTarget()).toBe("alpha");
      store.actions.setPaletteQuery("Backend");
      expect(store.renameMergeTarget()).toBeNull();
      // Its own name is no merge.
      store.actions.setPaletteQuery("beta");
      expect(store.renameMergeTarget()).toBeNull();
    });

    it("previews a merge by a full path past the cap, by its label", () => {
      const deep = (leaf: string) =>
        `/srv/${"nested-directory/".repeat(5)}${leaf}`;
      const store = createTUIStore({ groupBy: "cwd" });
      store.actions.setSessions([
        createMockSession({ id: "a", paneCwd: deep("alpha") }),
        createMockSession({ id: "b", paneCwd: deep("beta") }),
      ]);
      store.actions.openRenamePrompt(deep("alpha"));
      store.actions.setPaletteQuery(deep("beta"));
      expect(store.renameMergeTarget()).toBe(deep("beta"));
    });

    it("commits the typed name and closes", () => {
      const { store } = setup();
      store.actions.openRenamePrompt("beta");
      store.actions.setPaletteQuery("Backend");
      store.actions.commitRenamePrompt();
      expect(store.state.palette).toBeNull();
      expect(store.groupAliases()).toEqual({ project: { beta: "Backend" } });
    });

    it("changes nothing when an over-long label is committed untouched", () => {
      // A deep cwd key is wider than a name may be; committing it unedited
      // must not alias the key to a truncated copy of itself.
      const deep = `/srv/${"nested-directory/".repeat(5)}project`;
      const writes: Record<string, unknown>[] = [];
      const store = createTUIStore({
        groupBy: "cwd",
        onPersistState: (updates) => {
          writes.push(updates as Record<string, unknown>);
        },
      });
      store.actions.setSessions([
        createMockSession({ id: "d", paneCwd: deep }),
      ]);
      store.actions.openRenamePrompt(deep);
      expect(store.state.palette?.query).toBe(deep);
      store.actions.commitRenamePrompt();
      expect(store.state.palette).toBeNull();
      expect(store.groupAliases()).toEqual({});
      expect(writes).toEqual([]);
    });

    it("treats an empty name as a cancel", () => {
      const { store, writes } = setup();
      store.actions.openRenamePrompt("beta");
      store.actions.setPaletteQuery("  ");
      store.actions.commitRenamePrompt();
      expect(store.state.palette).toBeNull();
      expect(store.groupAliases()).toEqual({});
      expect(writes).toEqual([]);
    });

    it("refuses a synthetic header and no grouping with a toast", () => {
      const { store } = setup();
      store.actions.openRenamePrompt(NEEDS_YOU_GROUP_KEY);
      expect(store.state.palette).toBeNull();
      expect(store.state.toastMessage).toBeTruthy();
      store.actions.setGroupBy("none");
      store.actions.openRenamePrompt("");
      expect(store.state.palette).toBeNull();
    });
  });

  // A selected row the new names push out of the list (here, out of an
  // alias-only search) must stop being the action target: the preview, a
  // search Enter and preview focus would otherwise keep acting on a session
  // nobody can see. Its header takes the cursor only when it is drawn.
  describe("a selected row the new names hide", () => {
    function hidden() {
      const { store, writes } = setup({
        groupAliases: { project: { beta: "Office" } },
      });
      store.actions.setSearchQuery("Office");
      store.actions.setSelectedSessionId("b");
      store.actions.enterPreviewFocus();
      expect(store.selectedSession()?.id).toBe("b");
      return { store, writes };
    }
    function expectCleared(store: ReturnType<typeof createTUIStore>) {
      expect(
        store
          .flatItems()
          .some(
            (i) => i.type === "session" && i.filteredSession.session.id === "b",
          ),
      ).toBe(false);
      expect(store.state.selectedSessionId).toBeNull();
      expect(store.selectedSession()).toBeNull();
      expect(store.selectedHeaderKey()).toBeNull();
      // Focus stays on, paused, so typed keys reach neither pane nor list.
      expect(store.state.previewFocused).toBe(true);
      expect(store.previewFocusPaused()).toBe(true);
    }

    it("clears it when another instance renames the alias away", () => {
      const { store } = hidden();
      store.actions.reloadUIState({
        groupAliases: { project: { beta: "Backend" } },
      });
      expectCleared(store);
    });

    it("clears it when another instance resets the alias", () => {
      const { store } = hidden();
      store.actions.reloadUIState({ groupAliases: {} });
      expectCleared(store);
    });

    it("clears it on a local rename", () => {
      const { store } = hidden();
      store.actions.renameGroup("Office", "Backend");
      expectCleared(store);
    });

    it("clears it on a local reset", () => {
      const { store } = hidden();
      store.actions.resetGroupName("Office");
      expectCleared(store);
    });
  });
});
