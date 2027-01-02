import {
  describe,
  it,
  expect,
  afterAll,
  afterEach,
  mock,
  beforeEach,
  spyOn,
} from "bun:test";
import { testRender } from "@opentui/solid";
import { createMockMouse, MouseButtons } from "@opentui/core/testing";
import { RGBA, TextAttributes } from "@opentui/core";
import { theme } from "./theme";
import type { SSECallbacks } from "./utils/sse";
import * as clipboard from "./utils/clipboard";
import {
  deliverEscape,
  findScrollBoxes,
  mockEnrichedSession,
  squish,
} from "./components/test-helpers";
import { HANDOFF_BADGE } from "./components/session-columns";
import { MAX_TURNS, renderTurns } from "../daemon/transcript-read";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { SwitchToPaneResult } from "./utils/client-switch";
import type { OpenAgentsResult } from "./utils/tmux";

// Both the sidebar watcher and getUIState use this test-only state path.
const appTestDir = mkdtempSync(join(tmpdir(), "ccmux-app-test-"));
const originalConfig = { ...(await import("../lib/config")) };
mock.module("../lib/config", () => ({
  ...originalConfig,
  STATE_FILE: join(appTestDir, "state.json"),
}));

afterAll(() => {
  mock.module("../lib/config", () => originalConfig);
  rmSync(appTestDir, { recursive: true, force: true });
});

// Capture SSE callbacks so tests can fire events
let sseCallbacks: SSECallbacks | null = null;

// Spread the real module so non-SSEClient exports (e.g. dispatchSSEEvent,
// tested directly in sse.test.ts) survive this process-wide mock; only the
// streaming client is replaced with a callback-capturing fake.
const realSse = await import("./utils/sse");

mock.module("./utils/sse", () => ({
  ...realSse,
  SSEClient: class {
    constructor(callbacks: SSECallbacks) {
      sseCallbacks = callbacks;
    }
    connect() {}
    disconnect() {}
  },
}));

const switchToPaneSpy = mock(
  async (_target: string): Promise<SwitchToPaneResult> => true,
);
const switchToSessionSpy = mock(
  async (_id: string): Promise<SwitchToPaneResult> => true,
);
const sendKeysSpy = mock(
  async (
    _target: string,
    _event: { name: string; ctrl?: boolean },
  ): Promise<boolean> => true,
);
const flashPaneSpy = mock(() => {});
const flashPaneDetachedSpy = mock(() => {});
// Assertable because a refused switch must not mark the pane active
// daemon-wide: the real one is a fetch to the daemon.
const notifyActivePaneSpy = mock(async () => {});
const isPaneInCurrentWindowSpy = mock(async () => true);
const openAgentAttachWindowSpy = mock(
  async (): Promise<OpenAgentsResult> => ({
    ok: true,
    clientSwitched: true,
  }),
);
const openAgentsWindowSpy = mock(
  async (): Promise<OpenAgentsResult> => ({
    ok: true,
    clientSwitched: true,
  }),
);
// The real one spawns `tmux list-panes` against whatever ambient TMUX the
// runner has, which inside tmux means the developer's own server.
const resolveLaunchPaneSpy = mock(async (): Promise<string | null> => "%7");

// Spread the real module so other test files reading exports we don't override
// (e.g. parseLaunchPane) still see the real implementation. mock.module
// is process-wide and persistent across files in Bun.
const realTmux = await import("./utils/tmux");
let captureCount = 0;

mock.module("./utils/tmux", () => ({
  ...realTmux,
  switchToPane: switchToPaneSpy,
  switchToSession: switchToSessionSpy,
  sendKeys: sendKeysSpy,
  capturePane: async () => {
    captureCount++;
    return "";
  },
  flashPane: flashPaneSpy,
  flashPaneDetached: flashPaneDetachedSpy,
  isPaneInCurrentWindow: isPaneInCurrentWindowSpy,
  notifyActivePane: notifyActivePaneSpy,
  openAgentAttachWindow: openAgentAttachWindowSpy,
  openAgentsWindow: openAgentsWindowSpy,
  resolveLaunchPane: resolveLaunchPaneSpy,
}));

// mock.module is process-wide and keyed by resolved path, which
// src/tui/utils/review.test.ts's own "./review" specifier shares. That file
// dodges this mock via a "?real"-suffixed dynamic import (a distinct module
// cache entry) so its real-implementation tests aren't corrupted.
const realReview = await import("./utils/review");
let hunkAvailable = true;
const runHunkReviewSpy = mock(
  async (
    ..._args: unknown[]
  ): Promise<
    | { ok: true; notes: typeof reviewNotes }
    | { ok: false; error: string; empty?: true }
  > => ({ ok: true, notes: [] }),
);
const HUNK_INSTALL_HINT_TEST = realReview.HUNK_INSTALL_HINT;
// The Worktrees panel's `d` resolves a merge-base before it reviews, which is
// two real `git` spawns against a path no test has on disk. Pinned so the
// review starts on a predictable tick and the target it threads through is
// assertable.
const resolveMergeBaseSpy = mock(
  async (_worktreePath: string): Promise<string | null> => "base-sha",
);

const reviewNotes = [
  {
    noteId: "n1",
    filePath: "src/foo.ts",
    hunkIndex: 0,
    newRange: [12, 12] as [number, number],
    body: "Handle the missing token.",
    snippet: "const token = getToken();",
  },
];

mock.module("./utils/review", () => ({
  ...realReview,
  isHunkAvailable: () => hunkAvailable,
  resolveMergeBase: resolveMergeBaseSpy,
  runHunkReview: runHunkReviewSpy,
}));

// Sidebar renders construct the real visibility gate, which otherwise spawns
// `tmux display-message` against whatever ambient TMUX_PANE the runner has and
// makes results depend on the developer's own tmux state. Spread the real
// module so the pure exports (parseWindowState, UNKNOWN_WINDOW_STATE) other
// files read stay real; only the spawning fetch is pinned.
//
// The pin does two jobs. `windowActive`/`sessionAttached` make visibility
// deterministic. `windowWidth` is read only by the sidebar width persister,
// which App builds with its real `applyWidth`: a live
// `ccmux sidebar --apply-width` spawn that would rewrite the developer's own
// ccmux.json and resize their real sidebars. A window this narrow can never
// clear that persister's half-window ceiling for any width the degenerate gate
// lets through, so a future resize-based test cannot reach the spawn.
const realWindowState = await import("./utils/tmux-window-state");
let mockWindowActive = true;
let mockPickerViewed = true;

mock.module("./utils/tmux-window-state", () => ({
  ...realWindowState,
  fetchWindowState: async () => ({
    windowWidth: 1,
    windowActive: mockWindowActive,
    sessionAttached: true,
  }),
  fetchOwnWindowViewed: async () => ({
    windowWidth: null,
    windowActive: mockPickerViewed,
    sessionAttached: null,
  }),
}));

// App builds its own store. Capture its persistence writes for assertions
// (a spawn's last-agent memory, `f`, `p`, `b`) without writing them to disk.
// getUIState reads state.json from the temporary directory above.
const realUiState = await import("../lib/state");

/** Everything the TUI tried to persist, newest last. Also the ordering
 *  channel for the exit-vs-write test, which pushes its own marker here. */
const uiStateWrites: unknown[] = [];

/** When set, `setUIState` parks on it instead of resolving immediately, so a
 *  test can hold open the window the real one has: the pane already exists,
 *  the state write is mid-flight (read, write, rename), and the dialog is
 *  still on screen. */
let uiStateGate: Promise<void> | null = null;

mock.module("../lib/state", () => ({
  ...realUiState,
  setUIState: async (updates: unknown) => {
    uiStateWrites.push(updates);
    if (uiStateGate) await uiStateGate;
  },
}));

mock.module("../lib/startup-timing", () => ({
  markStartup: () => {},
  reportStartup: () => {},
  getStartupMarks: () => [],
  resetStartupMarks: () => {},
}));

const { App, STALE_DAEMON_HINT, watchStateFile } = await import("./App");
// From the same post-mock import App gets, never a hoisted static import:
// since Bun 1.5, mocking a module re-evaluates what an earlier test file
// loaded on top of it, so a static import can hold a different `liveEffects`
// than the one App renders with, and spying on it would miss.
const { liveEffects } = await import("./components/WorktreesPanel");
const { setDaemonSocketPath } = await import("./utils/server-guard");

// Stub process.exit so a one-shot picker's exit is observable, not fatal.
function withExitSpy() {
  const exitSpy = mock(() => {});
  const originalExit = process.exit;
  process.exit = exitSpy as never;
  return { exitSpy, restore: () => (process.exit = originalExit) };
}

type Setup = Awaited<ReturnType<typeof testRender>>;
let setup: Setup;
let restoreFetch: () => void;

beforeEach(() => {
  // Startup hydration and selection broadcasts must not read or change the
  // developer's daemon. Tests needing daemon data override this empty reply.
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json({}), { preconnect: () => {} }),
  );
  restoreFetch = () => fetchSpy.mockRestore();
  sseCallbacks = null;
  switchToPaneSpy.mockClear();
  switchToPaneSpy.mockImplementation(async (_target: string) => true);
  switchToSessionSpy.mockClear();
  switchToSessionSpy.mockImplementation(async (_id: string) => true);
  sendKeysSpy.mockClear();
  sendKeysSpy.mockImplementation(async () => true);
  flashPaneSpy.mockReset();
  flashPaneDetachedSpy.mockClear();
  notifyActivePaneSpy.mockClear();
  isPaneInCurrentWindowSpy.mockClear();
  isPaneInCurrentWindowSpy.mockImplementation(async () => true);
  openAgentAttachWindowSpy.mockClear();
  openAgentAttachWindowSpy.mockImplementation(async () => ({
    ok: true,
    clientSwitched: true,
  }));
  openAgentsWindowSpy.mockClear();
  openAgentsWindowSpy.mockImplementation(async () => ({
    ok: true,
    clientSwitched: true,
  }));
  resolveLaunchPaneSpy.mockClear();
  resolveLaunchPaneSpy.mockImplementation(async () => "%7");
  uiStateWrites.length = 0;
  uiStateGate = null;
  mockWindowActive = true;
  mockPickerViewed = true;
  hunkAvailable = true;
  runHunkReviewSpy.mockClear();
  runHunkReviewSpy.mockImplementation(async () => ({ ok: true, notes: [] }));
  resolveMergeBaseSpy.mockClear();
  resolveMergeBaseSpy.mockImplementation(async () => "base-sha");
});

afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined as unknown as Setup;
  restoreFetch();
  // refreshServerInfo writes the module-global server-guard cache; restore
  // fail-open so a guard test's refusal can't leak into other test files.
  setDaemonSocketPath(null);
});

async function renderApp(
  width = 120,
  height = 20,
  props: Record<string, unknown> = {},
) {
  setup?.renderer.destroy();
  // The column-header line is on by default in every grouping and would
  // push every row down one line under the pointer coordinates these tests
  // aim at; they opt out the way a user can. Its own tests pass the mode.
  const withDefaults = { columnHeader: "never" as const, ...props };
  setup = await testRender(() => <App {...withDefaults} />, { width, height });
  await setup.renderOnce();
  return setup.captureCharFrame();
}

/**
 * Mocks the sidebar-hydration fetch used by App.tsx's onMount:
 * `fetch(`${getDaemonUrl()}/sidebar-state`).then(r => r.json()).then(data =>
 * {...}).catch(() => {})` (App.tsx:1404-1420). Returns a `getPromise()` the
 * test awaits in place of a fixed sleep, plus `restore()` to put back the
 * original `fetch`.
 *
 * The capture is gated on GET "/sidebar-state" rather than
 * being a bare last-write-wins assignment: onMount also fires
 * `refreshServerInfo()`'s `/server-info` fetch first (App.tsx:1399-1405), so
 * an ungated capture would only happen to grab the right promise because of
 * today's statement order. Any other URL gets a harmless empty-json
 * response instead of falling through to whatever `fetch` was previously
 * installed, so callers of this helper don't inherit ambient fetch state
 * from another test.
 */
function mockSidebarStateFetch(
  payload: Record<string, unknown>,
  options: { ok?: boolean; gate?: Promise<void> } = {},
) {
  const { ok = true, gate } = options;
  const originalFetch = globalThis.fetch;
  let hydrationFetchPromise:
    | Promise<{ ok: boolean; json: () => Promise<unknown> }>
    | undefined;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" || input instanceof URL
        ? input.toString()
        : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (url.includes("/sidebar-state") && method === "GET") {
      const promise = (async () => {
        if (gate) await gate;
        return { ok, json: async () => payload };
      })();
      hydrationFetchPromise = promise;
      return promise;
    }
    return (async () => ({ ok: true, json: async () => ({}) }))();
  }) as unknown as typeof fetch;
  return {
    getPromise: () => hydrationFetchPromise,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

describe("watchStateFile", () => {
  let directory: string;
  let file: string;
  let stopWatching: (() => Promise<void>) | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "ccmux-state-watch-"));
    file = join(directory, "state.json");
  });

  afterEach(async () => {
    await stopWatching?.();
    stopWatching = undefined;
    rmSync(directory, { recursive: true, force: true });
  });

  it.each(["existing", "missing"])(
    "reloads after repeated atomic saves and recreation (%s state file)",
    async (initialFile) => {
      // Match setUIState's temp + rename writes, using only a test-owned file.
      const save = (promptDisplay: "row2" | "off") => {
        writeFileSync(`${file}.tmp`, JSON.stringify({ promptDisplay }));
        renameSync(`${file}.tmp`, file);
      };
      let loaded: string | null | undefined;
      async function expectLoaded(promptDisplay: "row2" | "off" | null) {
        const expected =
          promptDisplay === null ? null : JSON.stringify({ promptDisplay });
        const deadline = Date.now() + 3000;
        // File events and the reload debounce are asynchronous.
        while (loaded !== expected && Date.now() < deadline)
          await Bun.sleep(25);
        expect(loaded).toBe(expected);
      }

      // 1. Prepare saved settings, or leave the state file missing.
      if (initialFile === "existing") save("row2");

      // 2. Read the file whenever the watcher requests a reload.
      stopWatching = watchStateFile(file, () => {
        loaded = existsSync(file) ? readFileSync(file, "utf8") : null;
      });

      // 3. Wait for the startup reload before testing later file changes.
      await expectLoaded(initialFile === "existing" ? "row2" : null);

      // 4. Create or replace the file; every subsequent save must be observed.
      // The original fs.watch stopped following the file after a rename.
      for (const mode of ["off", "row2", "off"] as const) {
        save(mode);
        await expectLoaded(mode);
      }

      // 5. Deleting the file keeps the last loaded settings.
      rmSync(file);
      // Allow Chokidar's unlink delay and the reload debounce to settle.
      await Bun.sleep(500);
      expect(loaded).toBe(JSON.stringify({ promptDisplay: "off" }));

      // 6. The same watcher must keep following the recreated file.
      save("row2");
      await expectLoaded("row2");
    },
  );
});

describe("App", () => {
  it("renders header and footer on mount", async () => {
    const frame = await renderApp();
    expect(frame).toContain("Sessions");
    expect(frame).toContain("j/k");
    expect(frame).toContain("? help");
  });

  it("hides empty state before SSE init", async () => {
    const frame = await renderApp();
    expect(frame).not.toContain("No sessions found");
  });

  it("renders empty state after SSE init with no sessions", async () => {
    await renderApp();
    sseCallbacks!.onInit([], null);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("No sessions found");
  });

  it("shows sessions after SSE init", async () => {
    await renderApp();
    sseCallbacks!.onInit(
      [mockEnrichedSession({ id: "s1", project: "myapp", cwd: "/code/myapp" })],
      null,
    );
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("myapp");
    expect(frame).not.toContain("No sessions found");
  });

  describe("tmux reachability re-check", () => {
    // Capture the 5s re-check instead of waiting for it: every other interval
    // runs for real, the re-check is fired by hand, and `active` tracks which
    // of its registrations the effect has not cleared.
    const RECHECK_MS = 5000;
    let active: Map<number, () => void>;
    let restoreTimers: () => void;
    let serverInfo: Record<string, unknown>;
    let probes: number;
    const flush = async () => {
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
    };
    const fireRecheck = async () => {
      expect(active.size).toBe(1);
      [...active.values()][0]!();
      await flush();
    };

    beforeEach(() => {
      active = new Map();
      probes = 0;
      serverInfo = { socketPath: "/tmp/tmux-501/default", socketError: null };
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      let nextId = 1_000_000;
      const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((
        fn: () => void,
        ms?: number,
        ...rest: unknown[]
      ) => {
        if (ms !== RECHECK_MS) return realSetInterval(fn, ms, ...rest);
        const id = nextId++;
        active.set(id, fn);
        return id;
      }) as unknown as typeof setInterval);
      const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(((
        id?: unknown,
      ) => {
        if (typeof id === "number" && active.delete(id)) return;
        realClearInterval(id as Parameters<typeof clearInterval>[0]);
      }) as unknown as typeof clearInterval);
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL) => {
        if (String(url).includes("/server-info")) {
          probes++;
          return { ok: true, json: async () => serverInfo } as Response;
        }
        return { ok: true, json: async () => ({}) } as Response;
      }) as unknown as typeof fetch;
      restoreTimers = () => {
        setSpy.mockRestore();
        clearSpy.mockRestore();
        globalThis.fetch = original;
      };
    });

    afterEach(() => restoreTimers());

    it("surfaces a server lost mid-session and clears the diagnostic once it is fixed", async () => {
      await renderApp();
      sseCallbacks!.onInit([], null);
      await flush();
      expect(setup.captureCharFrame()).toContain("No sessions found");

      // The socket goes away with the board open: no SSE event says so.
      serverInfo = {
        socketPath: null,
        socketError: {
          attemptedSocket: "/tmp/tmux-501/default",
          message:
            "error connecting to /tmp/tmux-501/default (No such file or directory)",
          orphanedServerPid: 42,
        },
      };
      const before = probes;
      await fireRecheck();
      expect(probes).toBe(before + 1);
      let frame = setup.captureCharFrame();
      expect(frame).toContain("tmux server unreachable at");
      expect(frame).toContain("kill -USR1 42");

      // The user runs the fix; a server back with no agents sends no event.
      serverInfo = { socketPath: "/tmp/tmux-501/default", socketError: null };
      await fireRecheck();
      frame = setup.captureCharFrame();
      expect(frame).toContain("No sessions found");
      expect(frame).not.toContain("unreachable");
    });

    it("drops a slow /server-info answer that a newer one has overtaken", async () => {
      await renderApp();
      sseCallbacks!.onInit([], null);
      await flush();
      expect(setup.captureCharFrame()).toContain("No sessions found");

      // The first re-check's answer (the server orphaned) is held back; the
      // second one (the server fixed) lands first. The late one must not put
      // the old diagnostic, or the old socket, back over the newer answer.
      const stale = {
        socketPath: null,
        socketError: {
          attemptedSocket: "/tmp/tmux-501/default",
          message:
            "error connecting to /tmp/tmux-501/default (No such file or directory)",
          orphanedServerPid: 42,
        },
      };
      const fresh = {
        socketPath: "/tmp/tmux-501/default",
        socketError: null,
      };
      let releaseStale!: () => void;
      const staleGate = new Promise<void>((r) => (releaseStale = r));
      const answers: Array<() => Promise<unknown>> = [
        async () => {
          await staleGate;
          return stale;
        },
        async () => fresh,
      ];
      globalThis.fetch = (async (url: string | URL) => {
        if (String(url).includes("/server-info")) {
          const body = await (answers.shift() ?? (async () => fresh))();
          return { ok: true, json: async () => body } as Response;
        }
        return { ok: true, json: async () => ({}) } as Response;
      }) as unknown as typeof fetch;

      await fireRecheck();
      await fireRecheck();
      expect(answers.length).toBe(0);
      expect(setup.captureCharFrame()).toContain("No sessions found");

      releaseStale();
      await flush();
      await flush();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("No sessions found");
      expect(frame).not.toContain("unreachable");
      expect(frame).not.toContain("kill -USR1 42");
    });

    it("does not re-check a populated, reachable board", async () => {
      await renderApp();
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
          }),
        ],
        null,
      );
      await flush();
      expect(setup.captureCharFrame()).toContain("myapp");
      expect(active.size).toBe(0);
    });
  });

  it("enters search mode on / key", async () => {
    await renderApp();
    setup.mockInput.pressKey("/");
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Search sessions...");
    expect(frame).toContain("type to search");
  });

  it("keeps a strip click from switching views under an open search", async () => {
    // The search input owns the text keys and stays mounted while search is
    // on, so a view switched in under it would take every typed letter as a
    // panel key at the same time as the input took it as text.
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({})) as unknown as typeof fetch;
    try {
      await renderApp(120, 24, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [mockEnrichedSession({ id: "s1", project: "alpha", tmuxPane: "%1" })],
        null,
      );
      await setup.renderOnce();
      setup.mockInput.pressKey("/");
      await setup.renderOnce();
      await setup.mockInput.typeText("al");
      await setup.renderOnce();
      const strip = setup.captureCharFrame().split("\n")[0]!;
      await setup.mockMouse.click(strip.indexOf("PRs & issues") + 1, 0);
      await new Promise((done) => setTimeout(done, 0));
      await setup.renderOnce();
      await setup.mockInput.typeText("pn");
      await new Promise((done) => setTimeout(done, 0));
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).not.toContain("Filter pull requests");
      expect(frame).not.toContain("New session");
      expect(frame).toContain("alpn");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("keeps the group menu's Worktrees from opening the panel under an open search", async () => {
    // The strip refuses a switch under the search, and the group menu's
    // Worktrees is the same entry into the same view. Taken directly, it
    // put the panel up disabled (search owns the keys) over a search whose
    // Esc never ran (the panel's early return comes first), and the strip
    // refused the way back: nothing recovered.
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({})) as unknown as typeof fetch;
    const settle = async () => {
      await new Promise((done) => setTimeout(done, 0));
      await setup.renderOnce();
    };
    const lineOf = (text: string) =>
      setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes(text));
    const colOf = (line: number, text: string) =>
      setup.captureCharFrame().split("\n")[line]!.indexOf(text) + 1;
    try {
      await renderApp(120, 24, { groupBy: "project", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            mainRepoRoot: "/code/alpha",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await settle();
      setup.mockInput.pressKey("/");
      await settle();
      await setup.mockInput.typeText("al");
      await settle();
      const header = lineOf("alpha (1)");
      expect(header).toBeGreaterThan(-1);
      await setup.mockMouse.click(5, header, MouseButtons.RIGHT);
      await settle();
      const item = lineOf("│ Worktrees");
      expect(item).toBeGreaterThan(-1);
      await setup.mockMouse.click(colOf(item, "Worktrees"), item);
      await settle();
      let frame = setup.captureCharFrame();
      // Refused, and said why: still Sessions, unscoped, still searching.
      expect(frame).not.toContain("scope: ");
      expect(frame).toContain("/ al");
      expect(frame).toContain("alpha (1)");
      expect(frame).not.toContain("│ Worktrees");
      expect(frame).toContain("Esc ends the search first");
      // And the search is still the search's: typing lands in it, and Esc
      // ends it.
      await setup.mockInput.typeText("p");
      await settle();
      expect(setup.captureCharFrame()).toContain("alp");
      deliverEscape(setup.renderer);
      await settle();
      frame = setup.captureCharFrame();
      expect(frame).not.toContain("Search sessions");
      expect(frame).not.toContain("alp ");
      // With the search over, the same menu item opens the panel, narrowed
      // to the group's repo.
      await setup.mockMouse.click(5, lineOf("alpha (1)"), MouseButtons.RIGHT);
      await settle();
      const again = lineOf("│ Worktrees");
      await setup.mockMouse.click(colOf(again, "Worktrees"), again);
      await settle();
      expect(setup.captureCharFrame()).toContain("scope: alpha");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("toggles help overlay on ? key", async () => {
    await renderApp(120, 24);
    setup.mockInput.pressKey("?");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Keyboard Shortcuts");

    setup.mockInput.pressKey("?");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Keyboard Shortcuts");
  });

  it("navigates sessions with j/k", async () => {
    await renderApp();
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({ id: "s1", project: "alpha", cwd: "/code/alpha" }),
        mockEnrichedSession({ id: "s2", project: "beta", cwd: "/code/beta" }),
      ],
      null,
    );
    await setup.renderOnce();

    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    setup.mockInput.pressKey("j");
    await setup.renderOnce();

    const frame = setup.captureCharFrame();
    expect(frame).toContain("alpha");
    expect(frame).toContain("beta");
  });

  it("defaults selection to the session in the active tmux pane", async () => {
    await renderApp(120, 20, { groupBy: "none" });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%10",
        }),
        mockEnrichedSession({
          id: "s2",
          project: "beta",
          cwd: "/code/beta",
          tmuxPane: "%20",
        }),
      ],
      "%20",
    );
    await setup.renderOnce();

    // Press x without navigating: should target the active-pane session (beta),
    // not the first-listed session (alpha). With groupBy:"none" there are no
    // group headers, so "alpha" / "beta" appear only on session rows / dialog.
    setup.mockInput.pressKey("x");
    await setup.renderOnce();

    const frame = setup.captureCharFrame();
    expect(frame).toContain("Kill Session?");
    expect(frame).toContain("beta");
    // The kill dialog subtitle is the selected session's project. If selection
    // had fallen back to index 0, the dialog would say "alpha" instead.
    expect(frame).not.toMatch(/Kill Session\?[\s\S]*alpha[\s\S]*Y confirm/);
  });

  it("does not kill a caller session hide-idle keeps offscreen", async () => {
    await renderApp(120, 20, { groupBy: "none", hideIdle: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          status: "working",
          tmuxPane: "%10",
        }),
        mockEnrichedSession({
          id: "s2",
          project: "beta",
          cwd: "/code/beta",
          status: "idle",
          tmuxPane: "%20",
        }),
      ],
      "%20",
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("beta");

    // The caller (beta, idle) is hidden, so the cursor is drawn on alpha and
    // x must name alpha, the only row on screen.
    setup.mockInput.pressKey("x");
    await setup.renderOnce();

    const frame = setup.captureCharFrame();
    expect(frame).toContain("Kill Session?");
    expect(frame).toMatch(/Kill Session\?[\s\S]*alpha[\s\S]*Y confirm/);
    expect(frame).not.toContain("beta");
  });

  // The V range (issue #246) is a way of setting the Space marks, not a
  // selection of its own: V marks the cursor row, j/k stretch the marks
  // from it, the strip and the range's footer line count them, and x/r act
  // on the marks behind one confirmation that carries the count.
  describe("V range of marks", () => {
    const rangeLine = "j/k extend";
    const checks = () =>
      setup
        .captureCharFrame()
        .split("\n")
        .filter((line) => line.includes("✓")).length;

    /** Three sessions on one board: alpha, beta, gamma, in that order. */
    async function renderThree(groupBy: "none" | "project" = "none") {
      await renderApp(120, 20, { groupBy });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
          mockEnrichedSession({
            id: "s3",
            project: "gamma",
            cwd: "/code/gamma",
            tmuxPane: "%30",
          }),
        ],
        null,
      );
      await setup.renderOnce();
    }

    it("marks a range with V and j, and x confirms the marks as one kill", async () => {
      await renderThree();

      setup.mockInput.pressKey("V");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(
        `1 marked · V/esc done · ${rangeLine}`,
      );
      expect(checks()).toBe(1);

      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(
        `2 marked · V/esc done · ${rangeLine}`,
      );
      expect(checks()).toBe(2);

      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Kill Sessions?");
      expect(frame).toContain("2 sessions");

      // Cancelling keeps the marks; x ended the range, so the footer is
      // back to its hints and the strip still counts the marks.
      setup.mockInput.pressKey("n");
      await setup.renderOnce();
      const after = setup.captureCharFrame();
      expect(after).not.toContain(rangeLine);
      expect(after).toContain("2 marked");
      expect(checks()).toBe(2);
    });

    it("Esc ends the range without quitting, and keeps the marks", async () => {
      const { exitSpy, restore } = withExitSpy();
      try {
        await renderThree();
        setup.mockInput.pressKey("V");
        await setup.renderOnce();
        setup.mockInput.pressKey("j");
        await setup.renderOnce();
        deliverEscape(setup.renderer);
        await setup.renderOnce();
        expect(setup.captureCharFrame()).not.toContain(rangeLine);
        expect(setup.captureCharFrame()).toContain("2 marked");
        expect(exitSpy).not.toHaveBeenCalled();

        // The range is over: moving on marks nothing more.
        setup.mockInput.pressKey("j");
        await setup.renderOnce();
        expect(setup.captureCharFrame()).toContain("2 marked");
        expect(checks()).toBe(2);
      } finally {
        restore();
      }
    });

    it("V again ends the range and keeps the marks", async () => {
      await renderThree();

      setup.mockInput.pressKey("V");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressKey("V");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain(rangeLine);
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("2 marked");
      expect(checks()).toBe(2);
    });

    it("any key that is not a cursor move ends the range, then does its own thing", async () => {
      await renderThree();

      setup.mockInput.pressKey("V");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      // Space ends the range first, then unmarks the cursor row as usual;
      // the next j must not re-mark it.
      setup.mockInput.pressKey(" ");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain(rangeLine);
      expect(setup.captureCharFrame()).toContain("1 marked");
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("1 marked");
      expect(checks()).toBe(1);
    });

    it("A clears the marks the range made", async () => {
      await renderThree();

      setup.mockInput.pressKey("V");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressKey("A");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("marked");
      expect(checks()).toBe(0);
    });

    it("r confirms the marks as one restart, with their own count", async () => {
      await renderThree();

      setup.mockInput.pressKey("V");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressKey("r");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Restart Sessions?");
      // The marks' count, not the whole list's: 2 of 3 rows.
      expect(frame).toContain("2 sessions");
      expect(frame).not.toContain("3 sessions");
    });

    it("r acts on Space marks too, not only on a V range", async () => {
      await renderThree();

      setup.mockInput.pressKey(" ");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressKey(" ");
      await setup.renderOnce();
      setup.mockInput.pressKey("r");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Restart Sessions?");
      expect(frame).toContain("2 sessions");
    });

    it("r leaves invoke and paneless rows out of a bulk restart, and says so", async () => {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
            originInvocationId: "inv_beta",
          }),
          mockEnrichedSession({
            id: "s3",
            project: "gamma",
            cwd: "/code/gamma",
            tmuxPane: null,
            trackingMode: "background",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      setup.mockInput.pressKey("a");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("3 marked");
      setup.mockInput.pressKey("r");
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain(squish("Restart Sessions?"));
      expect(frame).toContain(squish("1 session · %10"));
      expect(frame).not.toContain(squish("3 sessions"));
      expect(frame).toContain(squish("Skipped 2 (invoke or no pane)"));
    });

    it("r with only unrestartable marks toasts instead of opening a dialog", async () => {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
            originInvocationId: "inv_alpha",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      setup.mockInput.pressKey("a");
      await setup.renderOnce();
      setup.mockInput.pressKey("r");
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      expect(frame).not.toContain(squish("Restart Session"));
      expect(frame).toContain(
        squish("Nothing to restart (1 invoke or no pane)"),
      );
    });

    it("r with no marks still restarts the cursor row alone", async () => {
      await renderThree();

      setup.mockInput.pressKey("r");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Restart Session?");
    });

    it("ignores an unshifted v: the range is Shift+V only", async () => {
      await renderThree();

      setup.mockInput.pressKey("v");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("marked");
      expect(checks()).toBe(0);
    });

    it("V on a group header does nothing", async () => {
      await renderThree("project");

      // The cursor starts on the first group's header row.
      setup.mockInput.pressKey("V");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("marked");
    });
  });

  // Pinned preview focus (docs/architecture.md#previews), one row per way
  // the list can change under it. F1: unfocused, row actions name the drawn
  // row. F2: Bound, the preview and every key follow the pin, whatever the
  // cursor, filters or sort do. F3: Suspended and Lost swallow every key, so
  // the list never sees them; Lost is latched, Suspended resumes only on the
  // same pane and pid. F4: Ctrl+N/P lands only on rows with a pane, and a
  // header gets a scroll focus that forwards nothing.
  describe("pinned preview focus (F1-F4)", () => {
    type Row = ReturnType<typeof mockEnrichedSession>;
    const at = (
      id: string,
      project: string,
      tmuxPane: string,
      status: "idle" | "working" | "waiting",
      extra: Partial<Row> = {},
    ): Row =>
      mockEnrichedSession({
        id,
        project,
        cwd: `/code/${project}`,
        tmuxPane,
        status,
        pid: Number(tmuxPane.slice(1)) * 10,
        ...extra,
      });
    // Builders, not shared rows: the store reconciles updates into the very
    // objects it was given, so a shared row would carry one case's status
    // into the next.
    const web = () => at("s1", "web", "%10", "working");
    const api = () => at("s2", "api", "%20", "working");
    /** `project`'s worktree `fix-auth`, a name every repo here uses. */
    const tree = (project: string, pane: string) =>
      at(`${project}-tree`, project, pane, "working", {
        cwd: `/code/${project}/.claude/worktrees/fix-auth`,
        gitBranch: "fix-auth",
        isWorktree: true,
        mainRepoRoot: `/code/${project}`,
        worktreeRoot: `/code/${project}/.claude/worktrees/fix-auth`,
      });
    const delivered = (pane: string) => [pane, pane, pane, pane];
    const cases: {
      name: string;
      groupBy?: "none" | "project";
      collapsedGroups?: string[];
      init: Row[];
      active: string | null;
      tab?: boolean;
      before?: () => void;
      event: () => void;
      keys?: string[];
      sent: string[];
      footer: string;
      /** Text only the preview draws for the session it shows. */
      preview?: string;
      frame?: string[];
      /** Text the frame must not show. */
      absent?: string[];
    }[] = [
      {
        name: "F1 unfocused: x names the drawn row, not the hidden caller",
        init: [web(), at("s2", "api", "%20", "idle")],
        active: "%20",
        tab: false,
        event: () => {},
        keys: ["x"],
        sent: [],
        footer: "y confirm",
        frame: ["Kill Session?", "web"],
      },
      {
        name: "F2 hide-idle hides the pinned row",
        init: [web(), api()],
        active: "%10",
        event: () =>
          sseCallbacks!.onSessionUpdated({ ...web(), status: "idle" }),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F2 the hidden caller reappears above the pin",
        init: [web(), at("s2", "api", "%20", "idle")],
        active: "%20",
        event: () => sseCallbacks!.onSessionUpdated(api()),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F2 a waiting row leaves the band into a collapsed group",
        groupBy: "project",
        collapsedGroups: ["web"],
        init: [
          at("s1", "web", "%10", "waiting"),
          at("s3", "web", "%30", "working"),
          api(),
        ],
        active: "%10",
        event: () =>
          sseCallbacks!.onSessionUpdated({ ...web(), status: "idle" }),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F2 another row starts waiting and sorts above the pin",
        init: [web(), api()],
        active: "%10",
        event: () =>
          sseCallbacks!.onSessionUpdated({ ...api(), status: "waiting" }),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F2 the agent's own session id changes (non-goal: same pane)",
        init: [{ ...web(), nativeSessionId: "conv-a" }, api()],
        active: "%10",
        event: () =>
          sseCallbacks!.onSessionUpdated({
            ...web(),
            nativeSessionId: "conv-b",
          }),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F2 OpenCode 1 sibling activity moves its aggregate id",
        init: [
          { ...web(), agentType: "opencode", nativeSessionId: "foreground-a" },
          api(),
        ],
        active: "%10",
        event: () =>
          sseCallbacks!.onSessionUpdated({
            ...web(),
            agentType: "opencode",
            nativeSessionId: "sibling-b",
          }),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F2 a worktree is named with its repo",
        init: [
          {
            ...web(),
            cwd: "/code/web/.claude/worktrees/fix-login-redirect/src",
            isWorktree: true,
            mainRepoRoot: "/code/web",
            worktreeRoot: "/code/web/.claude/worktrees/fix-login-redirect",
          },
          api(),
        ],
        active: "%10",
        event: () =>
          sseCallbacks!.onSessionUpdated({ ...api(), status: "waiting" }),
        sent: delivered("%10"),
        footer: "typing into web/fix-login-redirect · tab/esc exit",
        preview: "│ web/fix-login-redirect ",
      },
      {
        name: "F3 a Lost worktree pin keeps its repo and worktree",
        init: [tree("web", "%10"), tree("api", "%20")],
        active: "%10",
        event: () => sseCallbacks!.onSessionRemoved("web-tree"),
        sent: [],
        footer: "agent gone",
        preview: "web/fix-auth is gone",
      },
      {
        name: "F3 a pin that moved into a worktree is Lost under that name",
        init: [web(), api()],
        active: "%10",
        before: () =>
          sseCallbacks!.onSessionUpdated({
            ...tree("web", "%10"),
            id: "s1",
          }),
        event: () => sseCallbacks!.onSessionRemoved("s1"),
        sent: [],
        footer: "agent gone",
        preview: "web/fix-auth is gone",
      },
      {
        name: "F4 Ctrl+N between same-named worktrees changes the repo named",
        init: [tree("web", "%10"), tree("api", "%20")],
        active: "%10",
        event: () => setup.mockInput.pressKey("n", { ctrl: true }),
        sent: delivered("%20"),
        footer: "typing into api/fix-auth · tab/esc exit",
        preview: "│ api/fix-auth ",
      },
      {
        name: "F3 the pinned session is removed: Lost",
        init: [web(), api()],
        active: "%10",
        event: () => sseCallbacks!.onSessionRemoved("s1"),
        sent: [],
        footer: "agent gone · ^n/^p next · tab/esc exit",
      },
      {
        name: "F3 removed, then re-created with the same pid: still Lost",
        init: [web(), api()],
        active: "%10",
        event: () => {
          sseCallbacks!.onSessionRemoved("s1");
          sseCallbacks!.onSessionCreated(web());
        },
        sent: [],
        footer: "agent gone · ^n/^p next · tab/esc exit",
      },
      {
        name: "F3 another process takes the pane in place: Lost",
        init: [web(), api()],
        active: "%10",
        event: () => sseCallbacks!.onSessionUpdated({ ...web(), pid: 999 }),
        sent: [],
        footer: "agent gone · ^n/^p next · tab/esc exit",
      },
      {
        name: "F3 a reconnect leaves the pin out: Suspended",
        init: [web(), api()],
        active: "%10",
        event: () => sseCallbacks!.onInit([api()], "%10"),
        sent: [],
        footer: "reconnecting · keys held · tab/esc exit",
      },
      {
        name: "F3 suspended, then back with the same pane and pid: Bound",
        init: [web(), api()],
        active: "%10",
        before: () => sseCallbacks!.onInit([api()], "%10"),
        event: () => sseCallbacks!.onInit([web(), api()], "%10"),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F3 suspended, then back with another pid: Lost",
        init: [web(), api()],
        active: "%10",
        before: () => sseCallbacks!.onInit([api()], "%10"),
        event: () =>
          sseCallbacks!.onInit([{ ...web(), pid: 999 }, api()], "%10"),
        sent: [],
        footer: "agent gone · ^n/^p next · tab/esc exit",
      },
      {
        name: "F3 suspended, then back with no pid yet: still Suspended",
        init: [web(), api()],
        active: "%10",
        before: () => sseCallbacks!.onInit([api()], "%10"),
        event: () =>
          sseCallbacks!.onInit([{ ...web(), pid: null }, api()], "%10"),
        sent: [],
        footer: "reconnecting · keys held · tab/esc exit",
      },
      {
        name: "F3 Lost, then Ctrl+N binds the row under the cursor",
        init: [web(), api()],
        active: "%10",
        before: () => sseCallbacks!.onSessionRemoved("s1"),
        event: () => setup.mockInput.pressKey("n", { ctrl: true }),
        sent: delivered("%20"),
        footer: "typing into api · tab/esc exit",
        preview: "/code/api",
      },
      {
        name: "F3 Suspended, then Ctrl+N binds the row under the cursor",
        init: [web(), api()],
        active: "%10",
        before: () => sseCallbacks!.onInit([api()], "%10"),
        event: () => setup.mockInput.pressKey("n", { ctrl: true }),
        sent: delivered("%20"),
        footer: "typing into api · tab/esc exit",
        preview: "/code/api",
      },
      {
        name: "F3 suspended, then created again with the same pid: Bound",
        init: [web(), api()],
        active: "%10",
        before: () => sseCallbacks!.onInit([api()], "%10"),
        event: () => sseCallbacks!.onSessionCreated(web()),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
        preview: "/code/web",
      },
      {
        name: "F3 the only row changes pid, then Ctrl+N rebinds it",
        init: [web()],
        active: "%10",
        before: () => sseCallbacks!.onSessionUpdated({ ...web(), pid: 999 }),
        event: () => setup.mockInput.pressKey("n", { ctrl: true }),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F3 the only row changes pid, then Ctrl+P rebinds it",
        init: [web()],
        active: "%10",
        before: () => sseCallbacks!.onSessionUpdated({ ...web(), pid: 999 }),
        event: () => setup.mockInput.pressKey("p", { ctrl: true }),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F3 Lost never previews a replacement that reuses the id",
        init: [web(), api()],
        active: "%10",
        before: () => sseCallbacks!.onSessionRemoved("s1"),
        event: () =>
          sseCallbacks!.onSessionCreated(at("s1", "other", "%30", "working")),
        sent: [],
        footer: "agent gone · ^n/^p next · tab/esc exit",
        preview: "web is gone",
        absent: ["/code/other"],
      },
      {
        name: "F4 Ctrl+N skips a group header to the next pane",
        groupBy: "project",
        init: [web(), api()],
        active: "%20",
        event: () => setup.mockInput.pressKey("n", { ctrl: true }),
        sent: delivered("%10"),
        footer: "typing into web · tab/esc exit",
      },
      {
        name: "F4 Tab on a group header is a scroll focus",
        groupBy: "project",
        init: [web(), api()],
        active: null,
        event: () => {},
        sent: [],
        footer: "j/k scroll",
      },
    ];

    // The footer is how a held key explains itself, so the narrowest picker
    // must still say it in full (the status leads, the line fits 40 cells).
    it.each([
      ["Lost", () => sseCallbacks!.onSessionRemoved("s1"), "agent gone"],
      [
        "Suspended",
        () => sseCallbacks!.onInit([api()], "%10"),
        "reconnecting · keys held",
      ],
    ] as const)(
      "the %s footer fits a 42-column picker",
      async (_kind, lose, status) => {
        await renderApp(42, 20, {
          groupBy: "none",
          hideIdle: true,
          initialPreview: true,
        });
        sseCallbacks!.onInit([web(), api()], "%10");
        await setup.renderOnce();
        setup.mockInput.pressTab();
        await setup.renderOnce();
        lose();
        await setup.renderOnce();
        const footer = setup
          .captureCharFrame()
          .split("\n")
          .find((line) => line.includes(status));
        expect(footer).toContain("tab/esc exit");
      },
    );

    it.each(cases)("$name", async (c) => {
      const kills: string[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL) => {
        if (String(url).endsWith("/kill")) kills.push(String(url));
        return { ok: true, json: async () => ({}) } as Response;
      }) as unknown as typeof fetch;
      try {
        await renderApp(120, 20, {
          groupBy: c.groupBy ?? "none",
          collapsedGroups: c.collapsedGroups,
          hideIdle: true,
          initialPreview: true,
        });
        sseCallbacks!.onInit(c.init, c.active);
        await setup.renderOnce();
        if (c.tab !== false) {
          setup.mockInput.pressTab();
          await setup.renderOnce();
        }
        c.before?.();
        await setup.renderOnce();
        c.event();
        await setup.renderOnce();
        sendKeysSpy.mockClear();
        runHunkReviewSpy.mockClear();
        for (const key of c.keys ?? ["i", "x", "y", "d"]) {
          setup.mockInput.pressKey(key);
          await setup.renderOnce();
        }
        await new Promise((done) => setTimeout(done, 0));
        await setup.renderOnce();
        const frame = setup.captureCharFrame();
        expect(sendKeysSpy.mock.calls.map((call) => call[0])).toEqual(c.sent);
        expect(frame).toContain(c.footer);
        if (c.preview) expect(frame).toContain(c.preview);
        for (const text of c.frame ?? []) expect(frame).toContain(text);
        for (const text of c.absent ?? []) expect(frame).not.toContain(text);
        if (c.tab !== false) expect(frame).not.toContain("Kill Session");
        expect(kills).toEqual([]);
        expect(runHunkReviewSpy).not.toHaveBeenCalled();
      } finally {
        globalThis.fetch = original;
      }
    });

    // Shift+Tab is a key agents use (Claude's mode cycle): a Bound pin sends
    // it on, and only a plain Tab leaves.
    it("forwards Shift+Tab to the Bound pane and leaves on plain Tab", async () => {
      await renderApp(120, 20, {
        groupBy: "none",
        hideIdle: true,
        initialPreview: true,
      });
      sseCallbacks!.onInit([web(), api()], "%10");
      await setup.renderOnce();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      sendKeysSpy.mockClear();
      setup.mockInput.pressTab({ shift: true });
      await setup.renderOnce();
      expect(sendKeysSpy.mock.calls).toEqual([
        ["%10", expect.objectContaining({ name: "tab", shift: true })],
      ]);
      expect(setup.captureCharFrame()).toContain(
        "typing into web · tab/esc exit",
      );
      setup.mockInput.pressTab();
      await setup.renderOnce();
      expect(sendKeysSpy).toHaveBeenCalledTimes(1);
      expect(setup.captureCharFrame()).not.toContain("tab/esc exit");
    });

    // Sends that overlap finish in any order, so each waits for the last.
    // What is still waiting stays with the pane it was typed into, unless
    // that pane's agent is gone.
    describe("keys typed faster than tmux takes them", () => {
      const flush = () => new Promise<void>((done) => setImmediate(done));
      const sent = () =>
        sendKeysSpy.mock.calls.map(([pane, key]) => `${pane} ${key.name}`);

      /** Focus web (%10) and type `keys` while the first send is held;
       *  returns the release for it. */
      async function typeWhileHeld(...keys: string[]) {
        await renderApp(120, 20, {
          groupBy: "none",
          hideIdle: true,
          initialPreview: true,
        });
        sseCallbacks!.onInit([web(), api()], "%10");
        await setup.renderOnce();
        setup.mockInput.pressTab();
        await setup.renderOnce();
        sendKeysSpy.mockClear();
        const first = Promise.withResolvers<boolean>();
        sendKeysSpy.mockImplementationOnce(() => first.promise);
        for (const key of keys) setup.mockInput.pressKey(key);
        await flush();
        expect(sent()).toEqual([`%10 ${keys[0]}`]);
        return first;
      }

      it("sends them one at a time in typed order, past a failed send", async () => {
        const first = await typeWhileHeld("a", "b");
        setup.mockInput.pressBackspace();
        setup.mockInput.pressArrow("left");
        setup.mockInput.pressEnter();
        await flush();
        expect(sent()).toEqual(["%10 a"]);
        first.reject(new Error("tmux failed"));
        await flush();
        expect(sent()).toEqual([
          "%10 a",
          "%10 b",
          "%10 backspace",
          "%10 left",
          "%10 return",
        ]);
      });

      it("keeps them on their own pane after leaving the preview", async () => {
        const first = await typeWhileHeld("a", "b");
        setup.mockInput.pressTab();
        await setup.renderOnce();
        expect(setup.captureCharFrame()).not.toContain("tab/esc exit");
        first.resolve(true);
        await flush();
        expect(sent()).toEqual(["%10 a", "%10 b"]);
      });

      it("keeps them on their own pane after Ctrl+N", async () => {
        const first = await typeWhileHeld("a", "b");
        setup.mockInput.pressKey("n", { ctrl: true });
        await setup.renderOnce();
        setup.mockInput.pressKey("c");
        first.resolve(true);
        await flush();
        expect(sent()).toEqual(["%10 a", "%10 b", "%20 c"]);
      });

      it("drops them when the agent goes away, and types into the next one", async () => {
        const first = await typeWhileHeld("a", "b");
        sseCallbacks!.onSessionRemoved("s1");
        await setup.renderOnce();
        first.resolve(false);
        await flush();
        expect(sent()).toEqual(["%10 a"]);
        setup.mockInput.pressKey("n", { ctrl: true });
        await setup.renderOnce();
        setup.mockInput.pressKey("c");
        await flush();
        expect(sent()).toEqual(["%10 a", "%20 c"]);
      });
    });

    it("leaves on Shift+Tab when the pin is not Bound", async () => {
      await renderApp(120, 20, {
        groupBy: "none",
        hideIdle: true,
        initialPreview: true,
      });
      sseCallbacks!.onInit([web(), api()], "%10");
      await setup.renderOnce();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      sseCallbacks!.onSessionRemoved("s1");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("agent gone");
      sendKeysSpy.mockClear();
      setup.mockInput.pressTab({ shift: true });
      await setup.renderOnce();
      expect(sendKeysSpy).not.toHaveBeenCalled();
      expect(setup.captureCharFrame()).not.toContain("tab/esc exit");
    });
  });

  it("sidebar hydration with null state does not clobber active-pane default", async () => {
    const { getPromise, restore } = mockSidebarStateFetch({
      selectedSessionId: null,
      selectedHeaderKey: null,
    });
    try {
      await renderApp(120, 20, { sidebar: true, groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
        ],
        "%20",
      );
      await setup.renderOnce();

      // Guard against the hydration fetch silently not firing: if it stopped
      // being called, `await undefined` below would resolve instantly and
      // this test would pass vacuously (its asserted "beta" is also exactly
      // what "no hydration happened" produces).
      const hydrationFetchPromise = getPromise();
      expect(hydrationFetchPromise).toBeDefined();
      // Await the hydration fetch chain instead of a fixed sleep. App's
      // .then callbacks are attached to this same promise before this await,
      // so once it settles, App's `r.json()` call has already been made.
      // From there the chain still has to: resolve `r.json()`'s own promise,
      // then run the `.then((data) => {...})` callback that calls
      // applySidebarSelection. Measured on this repo's Bun/JSC, that's a
      // 3-microtask-turn worst case from a cold start; we flush exactly that
      // many rather than relying on the renderApp/renderOnce awaits above to
      // have already drained part of the chain.
      await hydrationFetchPromise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await setup.renderOnce();

      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Kill Session?");
      expect(frame).toContain("beta");
    } finally {
      restore();
    }
  });

  it("sidebar hydration with non-null state overrides active-pane default", async () => {
    // Daemon reports another instance has selected s1 (alpha). That should win
    // over our active-pane default of s2 (beta).
    const { getPromise, restore } = mockSidebarStateFetch({
      selectedSessionId: "s1",
      selectedHeaderKey: null,
    });
    try {
      await renderApp(120, 20, { sidebar: true, groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
        ],
        "%20",
      );
      await setup.renderOnce();

      // See the sibling "null state" test above for the full rationale on
      // both the definedness guard and the 3-flush count.
      const hydrationFetchPromise = getPromise();
      expect(hydrationFetchPromise).toBeDefined();
      await hydrationFetchPromise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await setup.renderOnce();

      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toMatch(/Kill Session\?[\s\S]*alpha[\s\S]*Y confirm/);
      expect(frame).not.toMatch(/Kill Session\?[\s\S]*beta[\s\S]*Y confirm/);
    } finally {
      restore();
    }
  });

  it("sidebar hydration resolving BEFORE onInit is preserved across initial init and reconnect without flashing", async () => {
    const { getPromise, restore } = mockSidebarStateFetch({
      selectedSessionId: "s1",
      selectedHeaderKey: null,
    });
    try {
      await renderApp(120, 20, { sidebar: true, groupBy: "none" });
      const hydrationFetchPromise = getPromise();
      expect(hydrationFetchPromise).toBeDefined();
      await hydrationFetchPromise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      flashPaneSpy.mockClear();
      const sessions = [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%10",
        }),
        mockEnrichedSession({
          id: "s2",
          project: "beta",
          cwd: "/code/beta",
          tmuxPane: "%20",
        }),
      ];
      // Initial onInit arrives AFTER hydration resolved: activePane is s2 (%20),
      // but hydrated selection s1 (alpha) must stay selected and not flash on mount.
      sseCallbacks!.onInit(sessions, "%20");
      await setup.renderOnce();
      expect(flashPaneSpy).not.toHaveBeenCalled();

      // SSE reconnect delivers another onInit: selection s1 must still be preserved.
      sseCallbacks!.onInit(sessions, "%20");
      await setup.renderOnce();

      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toMatch(/Kill Session\?[\s\S]*alpha[\s\S]*Y confirm/);
      expect(frame).not.toMatch(/Kill Session\?[\s\S]*beta[\s\S]*Y confirm/);
    } finally {
      restore();
    }
  });

  it("sidebar hydration does not overwrite newer SSE sidebar_state", async () => {
    let releaseHydration!: () => void;
    const gate = new Promise<void>((r) => {
      releaseHydration = r;
    });
    const { getPromise, restore } = mockSidebarStateFetch(
      { selectedSessionId: "s1", selectedHeaderKey: null, scrollTop: 0 },
      { gate },
    );
    try {
      await renderApp(120, 20, { sidebar: true, groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
        ],
        "%10",
      );
      await setup.renderOnce();

      // Newer SSE sidebar_state arrives before the startup GET resolves.
      sseCallbacks!.onSidebarState!("s2", null, 3, "peer-sidebar", 5);
      await setup.renderOnce();

      // Now let the stale startup GET /sidebar-state resolve with s1.
      releaseHydration();
      const hydrationFetchPromise = getPromise();
      expect(hydrationFetchPromise).toBeDefined();
      await hydrationFetchPromise;
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await setup.renderOnce();

      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toMatch(/Kill Session\?[\s\S]*beta[\s\S]*Y confirm/);
      expect(frame).not.toMatch(/Kill Session\?[\s\S]*alpha[\s\S]*Y confirm/);
    } finally {
      restore();
    }
  });

  it("sidebar hydration skips non-OK response and preserves active-pane default", async () => {
    const nonOk = mockSidebarStateFetch(
      { selectedSessionId: "s1", selectedHeaderKey: null },
      { ok: false },
    );
    try {
      await renderApp(120, 20, { sidebar: true, groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
        ],
        "%20",
      );
      await nonOk.getPromise();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await setup.renderOnce();

      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toMatch(/Kill Session\?[\s\S]*beta[\s\S]*Y confirm/);
      expect(frame).not.toMatch(/Kill Session\?[\s\S]*alpha[\s\S]*Y confirm/);
    } finally {
      nonOk.restore();
    }
  });

  it("sidebar hydration does not overwrite local user navigation while GET is in flight", async () => {
    let releaseHydration!: () => void;
    const gate = new Promise<void>((r) => {
      releaseHydration = r;
    });
    const { getPromise, restore } = mockSidebarStateFetch(
      { selectedSessionId: "s1", selectedHeaderKey: null, scrollTop: 0 },
      { gate },
    );
    try {
      await renderApp(120, 20, { sidebar: true, groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
        ],
        "%10",
      );
      await setup.renderOnce();

      // User navigates locally from alpha (s1) to beta (s2) before GET resolves.
      setup.mockInput.pressKey("j");
      await setup.renderOnce();

      releaseHydration();
      await getPromise();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await setup.renderOnce();

      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toMatch(/Kill Session\?[\s\S]*beta[\s\S]*Y confirm/);
      expect(frame).not.toMatch(/Kill Session\?[\s\S]*alpha[\s\S]*Y confirm/);
    } finally {
      restore();
    }
  });

  it("sidebar hydration does not overwrite off-screen onActivePane update while GET is in flight", async () => {
    mockWindowActive = false;
    let releaseHydration!: () => void;
    const gate = new Promise<void>((r) => {
      releaseHydration = r;
    });
    const { getPromise, restore } = mockSidebarStateFetch(
      { selectedSessionId: "s1", selectedHeaderKey: null, scrollTop: 0 },
      { gate },
    );
    try {
      await renderApp(120, 20, { sidebar: true, groupBy: "none" });
      // Drain initial fetchWindowState() so visibility.visible() settles to false.
      await new Promise((r) => setTimeout(r, 0));
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
        ],
        "%10",
      );
      await setup.renderOnce();

      // Off-screen sidebar receives a newer active_pane switch to s2.
      sseCallbacks!.onActivePane!("s2", "%20");
      await setup.renderOnce();

      releaseHydration();
      await getPromise();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await setup.renderOnce();

      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toMatch(/Kill Session\?[\s\S]*beta[\s\S]*Y confirm/);
      expect(frame).not.toMatch(/Kill Session\?[\s\S]*alpha[\s\S]*Y confirm/);
    } finally {
      restore();
    }
  });

  it("falls back to first item when active pane has no matching session", async () => {
    await renderApp(120, 20, { groupBy: "none" });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%10",
        }),
        mockEnrichedSession({
          id: "s2",
          project: "beta",
          cwd: "/code/beta",
          tmuxPane: "%20",
        }),
      ],
      "%99",
    );
    await setup.renderOnce();

    setup.mockInput.pressKey("x");
    await setup.renderOnce();

    const frame = setup.captureCharFrame();
    expect(frame).toContain("Kill Session?");
    expect(frame).toContain("alpha");
  });

  it("shows confirm dialog on x key with session selected", async () => {
    await renderApp();
    sseCallbacks!.onInit(
      [mockEnrichedSession({ id: "s1", project: "myapp", cwd: "/code/myapp" })],
      null,
    );
    await setup.renderOnce();

    setup.mockInput.pressKey("j");
    await setup.renderOnce();

    setup.mockInput.pressKey("x");
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Kill Session?");
    expect(frame).toContain("Y");
    expect(frame).toContain("N");
  });

  it("dismisses confirm dialog on n key", async () => {
    await renderApp();
    sseCallbacks!.onInit(
      [mockEnrichedSession({ id: "s1", project: "myapp", cwd: "/code/myapp" })],
      null,
    );
    await setup.renderOnce();
    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    setup.mockInput.pressKey("x");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Kill Session?");

    setup.mockInput.pressKey("n");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Kill Session?");
  });

  it("toggles preview panel on P key", async () => {
    await renderApp();
    let frame = setup.captureCharFrame();
    expect(frame).not.toContain("│");

    setup.mockInput.pressKey("P");
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    expect(frame).toContain("Select a session to preview");

    setup.mockInput.pressKey("P");
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    expect(frame).not.toContain("Select a session to preview");
  });

  it("runs the palette's Toggle preview through the P key's own path", async () => {
    await renderApp();
    expect(setup.captureCharFrame()).not.toContain(
      "Select a session to preview",
    );

    setup.mockInput.pressKey(":");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Type a command");

    for (const ch of "toggle pre") setup.mockInput.pressKey(ch);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Toggle preview");
    setup.mockInput.pressEnter();
    // The palette closes first; the key it stands for is replayed on the
    // next microtask, through the same keyboard handler a real `P` reaches.
    await Promise.resolve();
    await setup.renderOnce();

    const frame = setup.captureCharFrame();
    expect(frame).toContain("Select a session to preview");
    expect(frame).not.toContain("Toggle preview");
    // The same debounced write a `P` makes.
    await Bun.sleep(350);
    expect(uiStateWrites).toContainEqual({ showPreview: true });
  });

  describe("the : palette", () => {
    const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));
    const type = async (text: string) => {
      for (const ch of text) setup.mockInput.pressKey(ch);
      await setup.renderOnce();
    };
    const run = async (query: string) => {
      setup.mockInput.pressKey(":");
      await setup.renderOnce();
      await type(query);
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
    };
    const oneSession = (overrides: Record<string, unknown> = {}) => {
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
            ...overrides,
          }),
        ],
        null,
      );
    };

    it("opens on : and closes on Esc without running anything", async () => {
      await renderApp();
      setup.mockInput.pressKey(":");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Type a command");
      expect(setup.captureCharFrame()).toContain("enter run");

      deliverEscape(setup.renderer);
      await settle(30);
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).not.toContain("Type a command");
      // Esc closed the palette; it did not also quit or go back.
      expect(frame).toContain("Sessions (0)");
    });

    it("runs a palette-only command: Group by directory", async () => {
      await renderApp(120, 20, { groupBy: "project" });
      await run("group by dir");
      await settle(350);
      expect(uiStateWrites).toContainEqual(
        expect.objectContaining({ groupBy: "cwd" }),
      );
    });

    it("is not offered in the sidebar", async () => {
      await renderApp(30, 20, { sidebar: true });
      setup.mockInput.pressKey(":");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("Type a command");
    });

    it("copies the agent's own session id", async () => {
      const copied: string[] = [];
      const copySpy = spyOn(clipboard, "copyToClipboard").mockImplementation(
        async (text: string) => {
          copied.push(text);
          return { ok: true, via: "command" };
        },
      );
      try {
        await renderApp(120, 20, { groupBy: "none" });
        oneSession({ nativeSessionId: "native-123" });
        await setup.renderOnce();
        await run("copy session id");
        expect(copied).toEqual(["native-123"]);
      } finally {
        copySpy.mockRestore();
      }
    });

    // The test renderer never finished a real terminal setup, so its own
    // suspend() rejects, which OpenTUI 0.8's awaited suspend now reports. A
    // real terminal suspends; stand in for one.
    const stubSuspend = () => {
      const suspend = spyOn(setup.renderer, "suspend").mockImplementation(
        async () => {},
      );
      const resume = spyOn(setup.renderer, "resume").mockImplementation(
        async () => {},
      );
      return { suspend, resume };
    };

    it("says so when the pager exits nonzero", async () => {
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL) =>
        String(url).includes("/transcript")
          ? Response.json({
              source: "transcript",
              turns: [{ role: "assistant", text: "fixed it" }],
            })
          : Response.json({})) as unknown as typeof fetch;
      try {
        await renderApp(120, 20, {
          groupBy: "none",
          pager: { env: { PAGER: "nope" }, spawn: async () => 127 },
        });
        stubSuspend();
        oneSession();
        await setup.renderOnce();
        await run("open transcript");
        await settle(20);
        await setup.renderOnce();
        expect(setup.captureCharFrame()).toContain("nope exited 127");
      } finally {
        globalThis.fetch = original;
      }
    });

    it("pipes the session's rendered turns to the pager", async () => {
      const original = globalThis.fetch;
      const asked: string[] = [];
      globalThis.fetch = (async (url: string | URL) => {
        const href = String(url);
        if (href.includes("/transcript")) {
          asked.push(href);
          return Response.json({
            source: "transcript",
            turns: [
              { role: "user", text: "fix the bug" },
              { role: "assistant", text: "fixed it" },
            ],
          });
        }
        return Response.json({});
      }) as unknown as typeof fetch;
      const piped: { argv: string[]; text: string }[] = [];
      try {
        await renderApp(120, 20, {
          groupBy: "none",
          pager: {
            env: {},
            spawn: async (argv: string[], text: string) => {
              piped.push({ argv, text });
              return 0;
            },
          },
        });
        const terminal = stubSuspend();
        oneSession();
        await setup.renderOnce();
        await run("open transcript");
        await settle(20);
        expect(asked[0]).toContain("/sessions/s1/transcript");
        expect(piped).toHaveLength(1);
        expect(piped[0]!.argv).toEqual(["less", "+G"]);
        expect(piped[0]!.text).toContain("fix the bug");
        expect(piped[0]!.text).toContain("fixed it");
        expect(terminal.suspend).toHaveBeenCalledTimes(1);
        expect(terminal.resume).toHaveBeenCalledTimes(1);
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("updates session count in header after SSE init", async () => {
    await renderApp();
    expect(setup.captureCharFrame()).toContain("Sessions (0)");

    sseCallbacks!.onInit(
      [
        mockEnrichedSession({ id: "s1", project: "a", cwd: "/a" }),
        mockEnrichedSession({ id: "s2", project: "b", cwd: "/b" }),
      ],
      null,
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Sessions (2)");
  });

  it("carries connection, health, invokes and hide-idle on the view strip", async () => {
    await renderApp(120, 20);
    const strip = () => setup.captureCharFrame().split("\n")[0]!;
    sseCallbacks!.onConnectionStateChange!("connected");
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({ id: "s1", project: "a", cwd: "/a" }),
        mockEnrichedSession({
          id: "s2",
          project: "b",
          cwd: "/b",
          status: "working",
        }),
      ],
      null,
    );
    await setup.renderOnce();
    expect(strip()).toContain("Sessions (2) ");
    for (const quiet of ["●", "▲", "invoking", "active"])
      expect(strip()).not.toContain(quiet);

    setup.mockInput.pressKey("f");
    await setup.renderOnce();
    expect(strip()).toContain("Sessions (1/2) ");
    expect(strip()).toContain("active");

    sseCallbacks!.onDaemonHealth!({
      degraded: true,
      reason: "ps spawn failed",
      since: "2024-01-15T12:00:00Z",
    });
    sseCallbacks!.onInvocationStarted!({
      type: "invocation_started",
      timestamp: "2024-01-15T12:00:00Z",
      invocationId: "inv_x",
      agent: "codex",
      cwd: "/a",
      startedAt: "2024-01-15T12:00:00Z",
    });
    sseCallbacks!.onConnectionStateChange!("reconnecting");
    await setup.renderOnce();
    expect(strip()).toContain(
      "● reconnecting · ▲ degraded · 1 invoking · active",
    );
  });

  it("flashes pane on Enter selection in persistent picker mode", async () => {
    await renderApp(80, 20, { persistent: true, groupBy: "none" });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          tmuxPane: "%5",
        }),
      ],
      null,
    );
    await setup.renderOnce();
    flashPaneSpy.mockClear();
    flashPaneDetachedSpy.mockClear();

    setup.mockInput.pressEnter();
    await setup.renderOnce();

    expect(flashPaneSpy).toHaveBeenCalledWith("%5");
    expect(flashPaneDetachedSpy).not.toHaveBeenCalled();
  });

  /** First content row in `groupBy: "project"` (group header) and "none"
   * (single session row) — the App header occupies y=0. */
  const FIRST_CONTENT_ROW_Y = 1;

  async function setupPersistentPickerWithSession(opts: {
    groupBy: "none" | "project";
    tmuxPane: string | null;
  }) {
    await renderApp(120, 20, { persistent: true, groupBy: opts.groupBy });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          tmuxPane: opts.tmuxPane,
        }),
      ],
      null,
    );
    await setup.renderOnce();
    flashPaneSpy.mockClear();
    flashPaneDetachedSpy.mockClear();
  }

  it("draws the column header by default in every grouping, and not with never", async () => {
    const seed = async (props: Record<string, unknown>) => {
      await renderApp(120, 20, props);
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%5",
          }),
        ],
        null,
      );
      // One frame to lay the list out, one more for the header to read the
      // scrollbox inset it pads by (see the SessionList header test).
      await setup.renderOnce();
      await setup.renderOnce();
      return setup.captureCharFrame().split("\n");
    };

    const flat = await seed({ groupBy: "none", columnHeader: undefined });
    expect(flat[FIRST_CONTENT_ROW_Y]).toContain("pane");
    expect(flat[FIRST_CONTENT_ROW_Y]).toContain("age");
    expect(flat[FIRST_CONTENT_ROW_Y + 1]).toContain("myapp");
    setup.renderer.destroy();

    const grouped = await seed({ groupBy: "project", columnHeader: undefined });
    expect(grouped[FIRST_CONTENT_ROW_Y]).toContain("version");
    // The group line sits between the labels and the rows they name.
    expect(grouped[FIRST_CONTENT_ROW_Y + 1]).toContain("myapp (1)");
    setup.renderer.destroy();

    const off = await seed({ groupBy: "project", columnHeader: "never" });
    expect(off.join("\n")).not.toContain("version");
    expect(off[FIRST_CONTENT_ROW_Y]).toContain("myapp");
  });

  it("keeps the default column header, tool label included, above the needs-attention band", async () => {
    const seed = async (props: Record<string, unknown>) => {
      await renderApp(120, 20, { groupBy: "none", ...props });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            status: "waiting",
            attentionType: "permission",
            pendingTool: "Bash",
          }),
          mockEnrichedSession({ id: "s2", project: "other" }),
        ],
        null,
      );
      await setup.renderOnce();
      await setup.renderOnce();
      return setup.captureCharFrame().split("\n");
    };

    const auto = await seed({ columnHeader: undefined });
    const header = auto[FIRST_CONTENT_ROW_Y]!;
    expect(header).toContain("pane");
    expect(auto[FIRST_CONTENT_ROW_Y + 1]).toContain("needs attention");
    // `tool` ends where the waiting row's tool name does.
    const row = auto.find((line) => line.includes("Bash"))!;
    expect(header.indexOf("tool") + "tool".length).toBe(
      row.indexOf("Bash") + "Bash".length,
    );
  });

  it("flashes pane on click of session row in persistent picker mode", async () => {
    await setupPersistentPickerWithSession({
      groupBy: "none",
      tmuxPane: "%5",
    });

    await setup.mockMouse.click(5, FIRST_CONTENT_ROW_Y);
    await setup.renderOnce();

    expect(flashPaneSpy).toHaveBeenCalledWith("%5");
  });

  it("does not flash pane when clicking a session with no tmuxPane", async () => {
    await setupPersistentPickerWithSession({
      groupBy: "none",
      tmuxPane: null,
    });

    await setup.mockMouse.click(5, FIRST_CONTENT_ROW_Y);
    await setup.renderOnce();

    expect(flashPaneSpy).not.toHaveBeenCalled();
    expect(flashPaneDetachedSpy).not.toHaveBeenCalled();
  });

  it("toggles group collapse when a group header is clicked", async () => {
    await setupPersistentPickerWithSession({
      groupBy: "project",
      tmuxPane: "%5",
    });
    expect(setup.captureCharFrame()).toContain("▾ myapp");

    await setup.mockMouse.click(5, FIRST_CONTENT_ROW_Y);
    await setup.renderOnce();

    const after = setup.captureCharFrame();
    expect(after).toContain("▸ myapp");
    expect(after).not.toContain("▾ myapp");
  });

  it("ignores row clicks while help overlay is open", async () => {
    await setupPersistentPickerWithSession({
      groupBy: "none",
      tmuxPane: "%5",
    });

    setup.mockInput.pressKey("?");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Keyboard Shortcuts");

    await setup.mockMouse.click(5, FIRST_CONTENT_ROW_Y);
    await setup.renderOnce();

    expect(flashPaneSpy).not.toHaveBeenCalled();
    expect(flashPaneDetachedSpy).not.toHaveBeenCalled();
  });

  it("ignores row clicks while confirm dialog is open", async () => {
    await setupPersistentPickerWithSession({
      groupBy: "none",
      tmuxPane: "%5",
    });

    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    setup.mockInput.pressKey("x");
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Kill Session?");
    flashPaneSpy.mockClear();

    await setup.mockMouse.click(5, FIRST_CONTENT_ROW_Y);
    await setup.renderOnce();

    expect(flashPaneSpy).not.toHaveBeenCalled();
    expect(flashPaneDetachedSpy).not.toHaveBeenCalled();
  });
});

describe("App sidebar mode", () => {
  it("renders no footer in sidebar mode", async () => {
    const frame = await renderApp(30, 20, { sidebar: true });
    expect(frame).toContain("Sessions");
    expect(frame).not.toContain("j/k");
    expect(frame).not.toContain("? help");
  });

  it("renders no preview in sidebar mode", async () => {
    const frame = await renderApp(30, 20, { sidebar: true });
    expect(frame).not.toContain("Select a session to preview");
  });

  it("P key does not toggle preview in sidebar mode", async () => {
    await renderApp(30, 20, { sidebar: true });
    setup.mockInput.pressKey("P");
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("Select a session to preview");
  });

  it("Enter on session does not exit process", async () => {
    const exitSpy = mock(() => {});
    const originalExit = process.exit;
    process.exit = exitSpy as never;

    try {
      await renderApp(30, 20, { sidebar: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%5",
          }),
        ],
        null,
      );
      await setup.renderOnce();

      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await setup.renderOnce();

      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      process.exit = originalExit;
    }
  });

  describe("pending click activation", () => {
    /** Renders alpha, beta and any extra rows, then clicks alpha, leaving its
     *  state POST in flight. Later POSTs answer immediately. `scrollTop` is
     *  applied as a peer's sync, which posts nothing of its own. `spawn`
     *  answers a spawn submitted before the click, from a dialog then closed. */
    async function clickAlphaWithPendingPost(
      opts: {
        extraRows?: number;
        scrollTop?: number;
        spawn?: Promise<Response>;
      } = {},
    ) {
      let releasePost!: () => void;
      let failPost!: (error: Error) => void;
      let postCount = 0;
      spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith("/agents")) {
              const claude = { name: "claude", displayName: "Claude" };
              return Response.json({
                agents: [{ ...claude, shortCode: "CC", supportsPrompt: true }],
              });
            }
            if (url.endsWith("/spawn") && opts.spawn) return opts.spawn;
            const isPost =
              url.includes("/sidebar-state") && init?.method === "POST";
            if (!isPost || ++postCount > 1) return Response.json({});
            return new Promise<Response>((resolve, reject) => {
              releasePost = () => resolve(Response.json({}));
              failPost = reject;
              const signal = init?.signal;
              signal?.addEventListener("abort", () => reject(signal.reason));
            });
          },
          { preconnect: () => {} },
        ),
      );

      await renderApp(60, 20, { sidebar: true, groupBy: "project" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
          ...Array.from({ length: opts.extraRows ?? 0 }, (_, i) =>
            mockEnrichedSession({
              id: `extra-${i}`,
              project: "beta",
              cwd: "/code/beta",
              tmuxPane: `%${100 + i}`,
            }),
          ),
        ],
        null,
      );
      await settle();
      const alphaRow = rowOf("alpha") + 1 - (opts.scrollTop ?? 0);
      if (opts.scrollTop !== undefined) {
        sseCallbacks!.onSidebarState!("s1", null, 1, "peer", opts.scrollTop);
        await settle();
        expect(scrollTop()).toBe(opts.scrollTop);
      }

      if (opts.spawn) {
        setup.mockInput.pressKey("n");
        await settle();
        expect(setup.captureCharFrame()).toContain("New session");
        setup.mockInput.pressEnter();
        await settle();
        deliverEscape(setup.renderer);
        await settle();
        expect(setup.captureCharFrame()).not.toContain("New session");
      }

      await setup.mockMouse.click(5, alphaRow);
      await settle();
      // Both halves of "pending": the POST left, and nothing has switched yet.
      expect(postCount).toBe(1);
      expect(switchToPaneSpy).not.toHaveBeenCalled();

      return { releasePost, failPost, postCount: () => postCount };
    }

    function scrollTop(): number {
      return findScrollBoxes(setup.renderer)[0]!.scrollTop;
    }

    /** Screen row of a project's group header. */
    function rowOf(project: string): number {
      const row = setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => new RegExp(`[▾▸] ${project}`).test(line));
      expect(row).toBeGreaterThan(0);
      return row;
    }

    async function settle() {
      await new Promise((r) => setTimeout(r, 0));
      for (let i = 0; i < 3; i++) await setup.renderOnce();
    }

    it("activates once the POST settles", async () => {
      const { releasePost } = await clickAlphaWithPendingPost();
      releasePost();
      await settle();
      expect(switchToPaneSpy.mock.calls).toEqual([["%10"]]);
    });

    it("activates when the POST fails and nothing superseded it", async () => {
      const { failPost } = await clickAlphaWithPendingPost();
      failPost(new Error("daemon unreachable"));
      await settle();
      expect(switchToPaneSpy.mock.calls).toEqual([["%10"]]);
    });

    it("drops a click superseded by a group header click", async () => {
      const { releasePost } = await clickAlphaWithPendingPost();
      await setup.mockMouse.click(5, rowOf("beta"));
      await settle();
      releasePost();
      await settle();
      expect(setup.captureCharFrame()).toContain("▸ beta");
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    });

    it("activates only the latest of two clicked sessions", async () => {
      const { releasePost } = await clickAlphaWithPendingPost();
      await setup.mockMouse.click(5, rowOf("beta") + 1);
      await settle();
      releasePost();
      await settle();
      expect(switchToPaneSpy.mock.calls).toEqual([["%20"]]);
    });

    it("drops a click superseded by keyboard navigation", async () => {
      const { releasePost } = await clickAlphaWithPendingPost();
      setup.mockInput.pressKey("j");
      await settle();
      releasePost();
      await settle();
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    });

    it("drops a click superseded by an overlay, even one closed again", async () => {
      const { releasePost } = await clickAlphaWithPendingPost();
      setup.mockInput.pressKey("?");
      await settle();
      expect(setup.captureCharFrame()).toContain("Keyboard Shortcuts");
      setup.mockInput.pressKey("?");
      await settle();
      expect(setup.captureCharFrame()).not.toContain("Keyboard Shortcuts");
      releasePost();
      await settle();
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    });

    it("drops a click superseded by a row menu", async () => {
      const { releasePost } = await clickAlphaWithPendingPost();
      await setup.mockMouse.click(5, rowOf("alpha") + 1, MouseButtons.RIGHT);
      await settle();
      releasePost();
      await settle();
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    });

    it("drops a click superseded by a wheel scroll, whose sync aborts its POST", async () => {
      await clickAlphaWithPendingPost({ extraRows: 30 });
      await createMockMouse(setup.renderer).scroll(5, 10, "down");
      await settle();
      expect(scrollTop()).toBe(1);
      // Past the 100ms debounce, after which the scroll's own POST aborts the
      // click's.
      await new Promise((r) => setTimeout(r, 150));
      await settle();
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    });

    it.each([
      { end: "top", direction: "up", scrollTop: 0 },
      { end: "bottom", direction: "down", scrollTop: 1 },
    ] as const)(
      "drops a click superseded by a wheel clamped at the $end",
      async ({ direction, scrollTop: top }) => {
        // Just past the viewport, so alpha's row is on screen at both ends.
        const { releasePost, postCount } = await clickAlphaWithPendingPost({
          extraRows: 16,
          scrollTop: top,
        });
        const [box] = findScrollBoxes(setup.renderer);
        expect(box!.scrollHeight - box!.viewport.height).toBe(1);

        await createMockMouse(setup.renderer).scroll(5, 10, direction);
        await settle();
        expect(scrollTop()).toBe(top);
        // Past the broadcast debounce: an offset that never moved is not
        // published, so the click's POST is still the only one, unaborted.
        await new Promise((r) => setTimeout(r, 150));
        expect(postCount()).toBe(1);

        releasePost();
        await settle();
        expect(switchToPaneSpy).not.toHaveBeenCalled();
      },
    );

    it("activates when only layout moved the scroll offset", async () => {
      const { releasePost } = await clickAlphaWithPendingPost({
        extraRows: 30,
        scrollTop: 1,
      });
      for (let i = 0; i < 30; i++) sseCallbacks!.onSessionRemoved(`extra-${i}`);
      await settle();
      expect(scrollTop()).toBe(0);
      // Nor may the clamp's own sync abort the POST behind the click's back.
      await new Promise((r) => setTimeout(r, 150));
      expect(switchToPaneSpy).not.toHaveBeenCalled();
      releasePost();
      await settle();
      expect(switchToPaneSpy.mock.calls).toEqual([["%10"]]);
    });

    /** A pending click, then a notice raised with no input: the answer to a
     *  spawn that was still in flight. */
    async function clickAlphaThenNotice() {
      let answerSpawn!: (response: Response) => void;
      const { releasePost } = await clickAlphaWithPendingPost({
        spawn: new Promise((resolve) => (answerSpawn = resolve)),
      });
      answerSpawn(
        Response.json(
          { error: "could not restore", stashSha: "abc123" },
          { status: 500 },
        ),
      );
      await settle();
      const row = setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("any key to dismiss"));
      expect(row).toBeGreaterThan(0);
      return { releasePost, noticeRow: row };
    }

    it("drops a click whose POST settles under a notice", async () => {
      const { releasePost } = await clickAlphaThenNotice();
      releasePost();
      await settle();
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    });

    it("drops a click superseded by a notice dismissed with the pointer", async () => {
      const { releasePost, noticeRow } = await clickAlphaThenNotice();
      await setup.mockMouse.click(30, noticeRow);
      await settle();
      expect(setup.captureCharFrame()).not.toContain("any key to dismiss");
      releasePost();
      await settle();
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    });

    it("drops a pending click on dispose", async () => {
      await clickAlphaWithPendingPost();
      setup.renderer.destroy();
      await new Promise((r) => setTimeout(r, 0));
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    });
  });

  it("Escape does not exit in sidebar mode", async () => {
    const exitSpy = mock(() => {});
    const originalExit = process.exit;
    process.exit = exitSpy as never;

    try {
      await renderApp(30, 20, { sidebar: true });
      deliverEscape(setup.renderer);
      await setup.renderOnce();

      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      process.exit = originalExit;
    }
  });

  it("ignores s on the sidebar's list, and titles a narrowed overlay with its repo", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({ repos: [], errors: [] })) as unknown as typeof fetch;
    const press = async (key: string) => {
      setup.mockInput.pressKey(key);
      await new Promise((done) => setTimeout(done, 0));
      await setup.renderOnce();
      return setup.captureCharFrame();
    };
    try {
      await renderApp(40, 20, { sidebar: true, groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "a",
            project: "one",
            status: "working",
            tmuxPane: "%1",
            mainRepoRoot: "/code/alpha",
          }),
          mockEnrichedSession({
            id: "b",
            project: "two",
            status: "working",
            tmuxPane: "%2",
            mainRepoRoot: "/code/beta",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      await press("j");
      const list = await press("s");
      expect(list).toContain("Sessions (2)");
      expect(list).toMatch(/^ 1 /m);
      expect(list).toMatch(/^ 2 /m);

      // `j` selected the second session, so `W` narrows to its repo, and `l`
      // carries that to the other overlay.
      expect(await press("W")).toContain("Worktrees · beta");
      expect(await press("l")).toContain("PRs & issues · beta");
      const wide = await press("s");
      expect(wide).toContain("PRs & issues");
      expect(wide).not.toContain("· beta");
      // Back on Sessions, and in again: nothing is remembered.
      await press("h");
      await press("W");
      await press("h");
      expect(await press("s")).toContain("Sessions (2)");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("flashes pane on Enter selection in sidebar mode", async () => {
    await renderApp(30, 20, { sidebar: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          tmuxPane: "%5",
        }),
      ],
      null,
    );
    await setup.renderOnce();
    flashPaneSpy.mockClear();

    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    setup.mockInput.pressEnter();
    await setup.renderOnce();

    expect(flashPaneSpy).toHaveBeenCalledWith("%5");
    expect(flashPaneDetachedSpy).not.toHaveBeenCalled();
  });

  /** Lets the launcher's promise chain (launch().then(...)) settle. */
  const flushLaunch = () => new Promise((resolve) => setTimeout(resolve, 0));

  const backgroundSession = () =>
    mockEnrichedSession({
      id: "bg1",
      project: "myapp",
      cwd: "/tmp/proj",
      trackingMode: "background",
      tmuxPane: null,
    });

  it("Enter on a background row launches the per-agent attach and exits the picker", async () => {
    const exitSpy = mock(() => {});
    const originalExit = process.exit;
    process.exit = exitSpy as never;

    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit([backgroundSession()], null);
      await setup.renderOnce();

      setup.mockInput.pressEnter();
      await flushLaunch();

      expect(openAgentAttachWindowSpy).toHaveBeenCalledWith("bg1", "/tmp/proj");
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      process.exit = originalExit;
    }
  });

  it("Enter on a background row in sidebar mode launches without exiting", async () => {
    const exitSpy = mock(() => {});
    const originalExit = process.exit;
    process.exit = exitSpy as never;

    try {
      await renderApp(30, 20, { sidebar: true });
      sseCallbacks!.onInit([backgroundSession()], null);
      await setup.renderOnce();

      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await flushLaunch();

      expect(openAgentAttachWindowSpy).toHaveBeenCalledWith("bg1", "/tmp/proj");
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      process.exit = originalExit;
    }
  });

  it("failed background launch surfaces a toast and stays open", async () => {
    const exitSpy = mock(() => {});
    const originalExit = process.exit;
    process.exit = exitSpy as never;
    openAgentAttachWindowSpy.mockImplementation(async () => ({
      ok: false,
      error: "boom",
    }));

    try {
      // The Toast renders in every mode now; sidebar is used here just to
      // exercise the sidebar launcher path.
      await renderApp(60, 20, { sidebar: true });
      sseCallbacks!.onInit([backgroundSession()], null);
      await setup.renderOnce();

      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await flushLaunch();
      await setup.renderOnce();

      expect(setup.captureCharFrame()).toContain("Attach failed: boom");
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      process.exit = originalExit;
    }
  });

  it("background launch with no client to switch stays open and says so", async () => {
    // The window is up but nobody was moved to it: exiting here would close
    // the picker over a jump that never happened.
    const exitSpy = mock(() => {});
    const originalExit = process.exit;
    process.exit = exitSpy as never;
    openAgentAttachWindowSpy.mockImplementation(async () => ({
      ok: true,
      clientSwitched: false,
      reason: "no-client-tty",
    }));

    try {
      await renderApp(80, 20, { sidebar: true });
      sseCallbacks!.onInit([backgroundSession()], null);
      await setup.renderOnce();

      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await flushLaunch();
      await setup.renderOnce();

      expect(squish(setup.captureCharFrame())).toContain(
        squish("window opened, but no tmux client to switch"),
      );
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      process.exit = originalExit;
    }
  });

  it("background launch whose switch was refused blames the switch, not the binding", async () => {
    // Same "window is up, nobody moved" shape as above, different cause: a
    // captured tty that tmux refused. Pointing at the README binding here
    // would blame a binding that is fine.
    const exitSpy = mock(() => {});
    const originalExit = process.exit;
    process.exit = exitSpy as never;
    openAgentAttachWindowSpy.mockImplementation(async () => ({
      ok: true,
      clientSwitched: false,
      reason: "switch-failed",
    }));

    try {
      await renderApp(80, 20, { sidebar: true });
      sseCallbacks!.onInit([backgroundSession()], null);
      await setup.renderOnce();

      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await flushLaunch();
      await setup.renderOnce();

      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain(squish("could not be switched"));
      expect(frame).not.toContain(squish("no tmux client to switch"));
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      process.exit = originalExit;
    }
  });

  it("ignores a second background activation while a launch is in flight", async () => {
    let resolveLaunch: (r: OpenAgentsResult) => void = () => {};
    openAgentAttachWindowSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLaunch = resolve;
        }),
    );
    const exitSpy = mock(() => {});
    const originalExit = process.exit;
    process.exit = exitSpy as never;

    try {
      await renderApp(30, 20, { sidebar: true });
      sseCallbacks!.onInit([backgroundSession()], null);
      await setup.renderOnce();

      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      setup.mockInput.pressEnter();
      await setup.renderOnce();

      expect(openAgentAttachWindowSpy).toHaveBeenCalledTimes(1);
      resolveLaunch({ ok: true, clientSwitched: true });
      await flushLaunch();
    } finally {
      process.exit = originalExit;
    }
  });

  it("help overlay hides preview keys in sidebar mode", async () => {
    await renderApp(80, 60, { sidebar: true });
    setup.mockInput.pressKey("?");
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Keyboard Shortcuts");
    expect(frame).not.toContain("Preview");
    expect(frame).toContain("Navigation");
    expect(frame).toContain("Groups");
  });

  it("onActivePane SSE event updates active indicator but leaves cursor alone", async () => {
    await renderApp(120, 20, { sidebar: true, groupBy: "none" });
    // Init with %10 so the cursor lands on s1 (alpha) via the active-pane default.
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%10",
        }),
        mockEnrichedSession({
          id: "s2",
          project: "beta",
          cwd: "/code/beta",
          tmuxPane: "%20",
        }),
      ],
      "%10",
    );
    await setup.renderOnce();

    // Simulate the user switching tmux focus to beta's pane while the picker
    // is open. This should move the bold/▎ indicator but must NOT yank the
    // user's cursor away from alpha mid-navigation.
    sseCallbacks!.onActivePane!("s2", "%20");
    await setup.renderOnce();

    // Both sessions still render.
    let frame = setup.captureCharFrame();
    expect(frame).toContain("alpha");
    expect(frame).toContain("beta");

    // Cursor probe: pressing x should target the *originally selected* session
    // (alpha), not the newly-active one (beta).
    setup.mockInput.pressKey("x");
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    expect(frame).toContain("Kill Session?");
    expect(frame).toContain("alpha");
  });

  it("flashes pane when navigating to a visible session", async () => {
    await renderApp(30, 20, { sidebar: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%10",
        }),
      ],
      null,
    );
    await setup.renderOnce();
    flashPaneSpy.mockClear();

    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    // Allow the debounce (80ms) + async isPaneInCurrentWindow to resolve
    await new Promise((r) => setTimeout(r, 100));

    expect(isPaneInCurrentWindowSpy).toHaveBeenCalledWith("%10");
    expect(flashPaneSpy).toHaveBeenCalledWith("%10");
  });

  it("does not flash pane when it is not in current window", async () => {
    isPaneInCurrentWindowSpy.mockImplementation(async () => false);

    await renderApp(30, 20, { sidebar: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%10",
        }),
      ],
      null,
    );
    await setup.renderOnce();
    flashPaneSpy.mockClear();

    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    await new Promise((r) => setTimeout(r, 100));

    expect(isPaneInCurrentWindowSpy).toHaveBeenCalledWith("%10");
    expect(flashPaneSpy).not.toHaveBeenCalled();
  });

  it("debounces flash during rapid navigation", async () => {
    const hydration = mockSidebarStateFetch({});
    try {
      await renderApp(30, 20, { sidebar: true });
      await hydration.getPromise();
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%20",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      flashPaneSpy.mockClear();
      isPaneInCurrentWindowSpy.mockClear();

      const flashed = new Promise<void>((resolve) => {
        flashPaneSpy.mockImplementationOnce(() => resolve());
      });

      // Deliver one burst without yielding to hydration or debounce timers
      // between keys; rendering speed must not decide whether input is rapid.
      setup.mockInput.pressKey("j");
      setup.mockInput.pressKey("j");

      await flashed;

      // Should only flash the final destination pane, not intermediate ones
      expect(flashPaneSpy).toHaveBeenCalledTimes(1);
      expect(flashPaneSpy).toHaveBeenCalledWith("%20");
    } finally {
      hydration.restore();
    }
  });

  it("ignores stale sidebar state echo-back via version", async () => {
    await renderApp(30, 20, { sidebar: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%10",
        }),
        mockEnrichedSession({
          id: "s2",
          project: "beta",
          cwd: "/code/beta",
          tmuxPane: "%20",
        }),
        mockEnrichedSession({
          id: "s3",
          project: "gamma",
          cwd: "/code/gamma",
          tmuxPane: "%30",
        }),
      ],
      null,
    );
    await setup.renderOnce();

    // Navigate down twice (s1 -> s2 -> s3), which increments version to 2
    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    setup.mockInput.pressKey("j");
    await setup.renderOnce();

    // Now at s3. Stale echo-back arrives for s1 (version 1)
    sseCallbacks!.onSidebarState!("s1", null, 1);
    await setup.renderOnce();

    // Selection should remain on s3, not jump back to s1
    const frame = setup.captureCharFrame();
    // s3 (gamma) should be the highlighted row, not s1 (alpha)
    const lines = frame.split("\n").filter((l: string) => l.trim());
    const gammaLine = lines.find((l: string) => l.includes("gamma"));
    const alphaLine = lines.find((l: string) => l.includes("alpha"));
    // gamma should have bold/selection indicators that alpha doesn't
    expect(gammaLine).toBeDefined();
    expect(alphaLine).toBeDefined();
  });

  it("accepts sidebar state from another instance with higher version", async () => {
    await renderApp(30, 20, { sidebar: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%10",
        }),
        mockEnrichedSession({
          id: "s2",
          project: "beta",
          cwd: "/code/beta",
          tmuxPane: "%20",
        }),
      ],
      null,
    );
    await setup.renderOnce();

    // Navigate to s1 (version goes to 1)
    setup.mockInput.pressKey("j");
    await setup.renderOnce();

    // Another sidebar instance selects s2 with a higher version
    sseCallbacks!.onSidebarState!("s2", null, 100);
    await setup.renderOnce();

    // Should have synced to s2
    const frame = setup.captureCharFrame();
    const lines = frame.split("\n").filter((l: string) => l.trim());
    const betaLine = lines.find((l: string) => l.includes("beta"));
    expect(betaLine).toBeDefined();
  });
});

describe("App waiting-row group movement", () => {
  for (const hasSibling of [false, true]) {
    it.each([
      ["J", ["alpha", "charlie", "beta"]],
      ["K", ["beta", "alpha"]],
      ["<", ["beta", "alpha"]],
      [">", ["alpha", "charlie", "beta"]],
    ] as const)(
      `%s moves the original group (visible sibling: ${hasSibling})`,
      async (key, pins) => {
        await renderApp(120, 24, { groupBy: "project" });
        sseCallbacks!.onInit(
          [
            mockEnrichedSession({ id: "a", project: "alpha" }),
            mockEnrichedSession({
              id: "b",
              project: "beta",
              status: "waiting",
            }),
            mockEnrichedSession({ id: "c", project: "charlie" }),
            ...(hasSibling
              ? [mockEnrichedSession({ id: "b2", project: "beta" })]
              : []),
          ],
          null,
        );
        await setup.renderOnce();
        for (const press of ["g", "g", "j", key]) {
          setup.mockInput.pressKey(press);
          await setup.renderOnce();
        }
        await Bun.sleep(350);
        expect(uiStateWrites).toContainEqual({ pinnedGroups: [...pins] });
        // Cursor stays on the waiting session: x still names a single session.
        setup.mockInput.pressKey("x");
        await setup.renderOnce();
        expect(setup.captureCharFrame()).toContain("Kill Session?");
        expect(setup.captureCharFrame()).not.toContain("Kill Sessions?");
      },
    );
  }
});

describe("App kill/restart dispatch routing", () => {
  // Capture the daemon URL each action fetches. The pure killActionPath /
  // restartActionPath helpers are unit-tested; this covers the App wiring that
  // resolves the selected session and dispatches (the confirm -> action path).
  function captureFetch() {
    const calls: { url: string; method?: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method });
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    return { calls, restore: () => (globalThis.fetch = original) };
  }

  async function killSelected() {
    await setup.renderOnce();
    setup.mockInput.pressKey("j"); // select the only row
    await setup.renderOnce();
    setup.mockInput.pressKey("x"); // kill confirm dialog
    await setup.renderOnce();
    setup.mockInput.pressKey("y"); // confirm -> confirmDialogAction
    await setup.renderOnce();
  }

  it("kills a normal session via /sessions/:id/kill", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await killSelected();
      expect(calls.some((c) => c.url.includes("/sessions/s1/kill"))).toBe(true);
      expect(calls.some((c) => c.url.includes("/invoke/"))).toBe(false);
    } finally {
      restore();
    }
  });

  it("surfaces a non-OK kill response as a toast instead of dropping it silently", async () => {
    const urls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      urls.push(String(url));
      return {
        ok: false,
        status: 400,
        statusText: "Bad Request",
        json: async () => ({
          error:
            "background session is read-only; this agent has no stop command",
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "sup-k",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: null,
            trackingMode: "background",
          }),
        ],
        null,
      );
      await killSelected();
      // Let the response handler's .then() callback run before re-rendering.
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain(squish("Kill failed:"));
      expect(frame).toContain(squish("no stop command"));
      // A background row kills through the session endpoint, never /invoke.
      expect(urls.some((u) => u.includes("/sessions/sup-k/kill"))).toBe(true);
      expect(urls.some((u) => u.includes("/invoke/"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("confirms a background-row stop with a toast, since the row outlives the request", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "sup-k",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: null,
            trackingMode: "background",
          }),
        ],
        null,
      );
      await killSelected();
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain(squish("Stopping agent"));
      expect(calls.some((c) => c.url.includes("/sessions/sup-k/kill"))).toBe(
        true,
      );
    } finally {
      restore();
    }
  });

  it("stays silent on a successful normal kill, whose pane death is its own feedback", async () => {
    const { restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await killSelected();
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      expect(frame).not.toContain(squish("Stopping agent"));
    } finally {
      restore();
    }
  });

  it("y after x on a V range kills only the marked rows, not the rest", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
          mockEnrichedSession({
            id: "s3",
            project: "gamma",
            cwd: "/code/gamma",
            tmuxPane: "%30",
          }),
        ],
        null,
      );
      await setup.renderOnce();

      setup.mockInput.pressKey("V");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Kill Sessions?");
      setup.mockInput.pressKey("y");
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
      const kills = calls
        .filter((c) => c.url.endsWith("/kill"))
        .map((c) => c.url);
      expect(kills.some((u) => u.includes("/sessions/s1/kill"))).toBe(true);
      expect(kills.some((u) => u.includes("/sessions/s2/kill"))).toBe(true);
      expect(kills.some((u) => u.includes("/sessions/s3/kill"))).toBe(false);
    } finally {
      restore();
    }
  });

  it("y after r on a V range restarts only the marked rows, then spends their marks", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
          mockEnrichedSession({
            id: "s3",
            project: "gamma",
            cwd: "/code/gamma",
            tmuxPane: "%30",
          }),
        ],
        null,
      );
      await setup.renderOnce();

      setup.mockInput.pressKey("V");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressKey("r");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Restart Sessions?");
      setup.mockInput.pressKey("y");
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
      const restarts = calls
        .filter((c) => c.url.endsWith("/restart"))
        .map((c) => c.url);
      expect(restarts.some((u) => u.includes("/sessions/s1/restart"))).toBe(
        true,
      );
      expect(restarts.some((u) => u.includes("/sessions/s2/restart"))).toBe(
        true,
      );
      expect(restarts.some((u) => u.includes("/sessions/s3/restart"))).toBe(
        false,
      );
      // The restarted rows stay on the board; their marks must not, or the
      // next r would restart them again.
      expect(setup.captureCharFrame()).not.toContain("marked");
    } finally {
      restore();
    }
  });

  it("cancels a subprocess invoke row via /invoke/:id/cancel (never /sessions/:id/kill)", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit([], null);
      sseCallbacks!.onInvocationStarted!({
        type: "invocation_started",
        timestamp: "2024-01-15T12:00:00Z",
        invocationId: "inv_x",
        agent: "codex",
        cwd: "/code/myapp",
        startedAt: "2024-01-15T12:00:00Z",
      });
      await killSelected();
      expect(calls.some((c) => c.url.includes("/invoke/inv_x/cancel"))).toBe(
        true,
      );
      expect(calls.some((c) => c.url.includes("/sessions/inv_x/kill"))).toBe(
        false,
      );
    } finally {
      restore();
    }
  });

  it("cancels a Claude invoke row by its invocation id, not its session id", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      // A Claude invoke renders as its real detached session: the row id is the
      // native session id, distinct from the invocation id it must cancel by.
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "claude_sess",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
            originInvocationId: "inv_claude9",
          }),
        ],
        null,
      );
      await killSelected();
      expect(
        calls.some((c) => c.url.includes("/invoke/inv_claude9/cancel")),
      ).toBe(true);
      expect(
        calls.some((c) => c.url.includes("/sessions/claude_sess/kill")),
      ).toBe(false);
    } finally {
      restore();
    }
  });

  it("refuses band bulk-kill after collapse-all but still kills an individual waiting row", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 24, { groupBy: "project" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "a",
            project: "alpha",
            status: "waiting",
            tmuxPane: "%1",
          }),
          mockEnrichedSession({
            id: "b",
            project: "beta",
            status: "waiting",
            tmuxPane: "%2",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      for (const key of ["g", "g", "z", "m", "x"]) {
        setup.mockInput.pressKey(key);
        await setup.renderOnce();
      }
      expect(setup.captureCharFrame()).not.toContain("Kill Sessions?");
      expect(calls.some((c) => c.url.endsWith("/kill"))).toBe(false);
      setup.mockInput.pressKey("m");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("Kill group");
      expect(setup.captureCharFrame()).not.toContain("New session");
      expect(setup.captureCharFrame()).not.toContain("┌");
      for (const key of ["j", "x"]) {
        setup.mockInput.pressKey(key);
        await setup.renderOnce();
      }
      expect(setup.captureCharFrame()).toContain("Kill Session?");
      setup.mockInput.pressKey("y");
      await setup.renderOnce();
      expect(
        calls
          .filter((c) => c.url.endsWith("/kill"))
          .map((c) => c.url.split("/sessions/")[1]),
      ).toEqual(["a/kill"]);
    } finally {
      restore();
    }
  });

  it("kills the menu's group on its x, whatever is marked elsewhere", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 24, { groupBy: "project" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({ id: "a", project: "alpha", tmuxPane: "%1" }),
          mockEnrichedSession({ id: "b", project: "beta", tmuxPane: "%2" }),
        ],
        null,
      );
      await setup.renderOnce();
      // alpha header, a, beta header, b: mark b, then open alpha's menu.
      for (const key of ["g", "g", "j", "j", "j", " ", "g", "g", "m"]) {
        setup.mockInput.pressKey(key);
        await setup.renderOnce();
      }
      expect(setup.captureCharFrame()).toMatch(/Kill group\s+x/);
      // The advertised key does what clicking the item does: this group.
      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("alpha");
      setup.mockInput.pressKey("y");
      await setup.renderOnce();
      expect(
        calls
          .filter((c) => c.url.endsWith("/kill"))
          .map((c) => c.url.split("/sessions/")[1]),
      ).toEqual(["a/kill"]);
    } finally {
      restore();
    }
  });

  it("keeps the flat list's sessions header inert: x, the menu, and Enter reach no group action", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 24, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({ id: "a", status: "waiting", tmuxPane: "%1" }),
          mockEnrichedSession({ id: "b", status: "working", tmuxPane: "%2" }),
          mockEnrichedSession({ id: "c", status: "idle", tmuxPane: "%3" }),
        ],
        null,
      );
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("sessions (2)");
      // band header, a, sessions header
      for (const key of ["g", "g", "j", "j", "x"]) {
        setup.mockInput.pressKey(key);
        await setup.renderOnce();
      }
      let frame = setup.captureCharFrame();
      expect(frame).not.toContain("Kill Sessions?");
      expect(frame).not.toContain("Kill Session?");
      expect(frame).not.toContain("Kill All");
      setup.mockInput.pressKey("m");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("Kill group");
      expect(setup.captureCharFrame()).not.toContain("New session");
      expect(setup.captureCharFrame()).not.toContain("┌");
      // Enter is the header's collapse verb (space marks its rows here).
      setup.mockInput.pressEnter();
      await setup.renderOnce();
      frame = setup.captureCharFrame();
      expect(frame).toContain("sessions (2)");
      // Still expanded and still numbered from the band on.
      expect(frame).toMatch(/ 2 \S working/);
      await Bun.sleep(350);
      expect(
        uiStateWrites.some(
          (u) => typeof u === "object" && u !== null && "collapsedGroups" in u,
        ),
      ).toBe(false);
      expect(calls.some((c) => c.url.endsWith("/kill"))).toBe(false);
    } finally {
      restore();
    }
  });

  it("opens W and N from a synthetic header on every repo instead of scoping to its first member's repo", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({ repos: [], errors: [] })) as unknown as typeof fetch;
    try {
      await renderApp(120, 24, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "a",
            status: "waiting",
            tmuxPane: "%1",
            mainRepoRoot: "/code/alpha",
          }),
          mockEnrichedSession({
            id: "b",
            status: "working",
            tmuxPane: "%2",
            mainRepoRoot: "/code/beta",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      const press = async (...keys: string[]) => {
        for (const key of keys) setup.mockInput.pressKey(key);
        await new Promise((done) => setTimeout(done, 0));
        await setup.renderOnce();
        return setup.captureCharFrame();
      };
      // The band header, then the `sessions` header below its one row.
      for (const [move, key] of [
        [["g", "g"], "W"],
        [["j", "j"], "N"],
      ] as const) {
        await press(...move);
        const wide = await press(key);
        expect(wide).not.toContain("scope: ");
        expect(wide).toContain("No repo selected, showing all");
        await press("q");
      }
      // A real row still scopes to its own repo.
      expect(await press("j", "W")).toContain("scope: beta");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("collapse-all then x targets a real group instead of waiting sessions across repos", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 24, { groupBy: "project" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({ id: "a", project: "alpha", status: "waiting" }),
          mockEnrichedSession({ id: "b", project: "beta", status: "working" }),
          mockEnrichedSession({
            id: "c",
            project: "charlie",
            status: "waiting",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      for (const key of ["G", "z", "m", "x"]) {
        setup.mockInput.pressKey(key);
        await setup.renderOnce();
      }
      expect(setup.captureCharFrame()).toContain("Kill Sessions?");
      setup.mockInput.pressKey("y");
      await setup.renderOnce();
      expect(
        calls
          .filter((c) => c.url.endsWith("/kill"))
          .map((c) => c.url.split("/sessions/")[1]),
      ).toEqual(["b/kill"]);
    } finally {
      restore();
    }
  });

  it("names a marked kill by the marks, not the selected group header", async () => {
    const { restore } = captureFetch();
    try {
      await renderApp(120, 24, { groupBy: "project" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({ id: "a", project: "alpha", status: "working" }),
          mockEnrichedSession({ id: "b", project: "beta", status: "working" }),
        ],
        null,
      );
      await setup.renderOnce();
      for (const key of ["j", " ", "j", "j", " ", "g", "g", "x"]) {
        setup.mockInput.pressKey(key);
        await setup.renderOnce();
      }
      const frame = setup.captureCharFrame();
      expect(frame).toContain("2 sessions · ");
    } finally {
      restore();
    }
  });

  it("kill-group iterates: kills every session in the selected group", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "project" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%2",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      // Move selection up onto the group header (index 0); 'x' on a header
      // opens the kill-group dialog over the group's sessions.
      for (let i = 0; i < 3; i++) {
        setup.mockInput.pressKey("k");
        await setup.renderOnce();
      }
      setup.mockInput.pressKey("x");
      await setup.renderOnce();
      setup.mockInput.pressKey("y");
      await setup.renderOnce();
      expect(calls.some((c) => c.url.includes("/sessions/s1/kill"))).toBe(true);
      expect(calls.some((c) => c.url.includes("/sessions/s2/kill"))).toBe(true);
    } finally {
      restore();
    }
  });

  it("X cancels displayed invokes without sweeping undisplayed workers", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      // A subprocess invoke (fabricates a row + counts in flight) and a Claude
      // invoke (counts in flight with NO row until its session_created lands).
      // X targets displayed rows. The Claude worker has no displayed session
      // yet, so it must not be swept into the confirmation's target set.
      sseCallbacks!.onInvocationStarted!({
        type: "invocation_started",
        timestamp: "2024-01-15T12:00:00Z",
        invocationId: "inv_codex",
        agent: "codex",
        cwd: "/code/myapp",
        startedAt: "2024-01-15T12:00:00Z",
      });
      sseCallbacks!.onInvocationStarted!({
        type: "invocation_started",
        timestamp: "2024-01-15T12:00:00Z",
        invocationId: "inv_claude",
        agent: "claude",
        cwd: "/code/myapp",
        startedAt: "2024-01-15T12:00:00Z",
      });
      await setup.renderOnce();
      setup.mockInput.pressKey("X"); // kill-all confirm dialog
      await setup.renderOnce();
      setup.mockInput.pressKey("y"); // confirm -> confirmDialogAction
      await setup.renderOnce();
      expect(calls.some((c) => c.url.includes("/sessions/kill-all"))).toBe(
        false,
      );
      expect(calls.some((c) => c.url.includes("/sessions/s1/kill"))).toBe(true);
      expect(
        calls.some((c) => c.url.includes("/invoke/inv_codex/cancel")),
      ).toBe(true);
      expect(calls.some((c) => c.url.includes("/invoke/inv_claude/"))).toBe(
        false,
      );
    } finally {
      restore();
    }
  });

  it("X kills only the sessions in its confirmation", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      setup.mockInput.pressKey("X"); // kill-all confirm dialog
      await setup.renderOnce();
      setup.mockInput.pressKey("y"); // confirm -> confirmDialogAction
      await setup.renderOnce();
      expect(calls.some((c) => c.url.includes("/sessions/kill-all"))).toBe(
        false,
      );
      expect(calls.some((c) => c.url.includes("/sessions/s1/kill"))).toBe(true);
      expect(calls.some((c) => c.url.includes("/invoke/"))).toBe(false);
    } finally {
      restore();
    }
  });

  it("X counts every repo on Sessions and freezes its targets, excluding later arrivals", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      const sessions = [
        mockEnrichedSession({
          id: "s1",
          mainRepoRoot: "/code/a",
          cwd: "/code/a",
          tmuxPane: "%1",
        }),
        mockEnrichedSession({
          id: "s2",
          mainRepoRoot: "/code/b",
          cwd: "/code/b",
          tmuxPane: "%2",
        }),
      ];
      sseCallbacks!.onInit(sessions, null);
      await setup.renderOnce();
      setup.mockInput.pressKey("X");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Kill 2 sessions?");
      sseCallbacks!.onInit(
        [
          ...sessions,
          mockEnrichedSession({
            id: "s3",
            mainRepoRoot: "/code/a",
            cwd: "/code/a",
            tmuxPane: "%3",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Kill 2 sessions?");
      setup.mockInput.pressKey("y");
      await setup.renderOnce();
      expect(
        calls
          .filter((c) => c.url.endsWith("/kill"))
          .map((c) => new URL(c.url).pathname)
          .sort(),
      ).toEqual(["/sessions/s1/kill", "/sessions/s2/kill"]);
      expect(calls.some((c) => c.url.includes("kill-all"))).toBe(false);
    } finally {
      restore();
    }
  });

  it("X excludes collapsed session groups, matching Worktrees and PRs & issues", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "project" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "a",
            mainRepoRoot: "/code/a",
            cwd: "/code/a",
            tmuxPane: "%1",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "b",
            mainRepoRoot: "/code/b",
            cwd: "/code/b",
            tmuxPane: "%2",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      setup.mockInput.pressKey("g");
      setup.mockInput.pressKey("g");
      setup.mockInput.pressEnter();
      await setup.renderOnce();
      setup.mockInput.pressKey("X");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("1 session");
      setup.mockInput.pressKey("y");
      await setup.renderOnce();
      expect(
        calls
          .filter((c) => c.url.endsWith("/kill"))
          .map((c) => new URL(c.url).pathname),
      ).toEqual(["/sessions/s2/kill"]);
    } finally {
      restore();
    }
  });

  async function restartSelected() {
    await setup.renderOnce();
    setup.mockInput.pressKey("j"); // select the only row
    await setup.renderOnce();
    setup.mockInput.pressKey("r"); // restart confirm dialog
    await setup.renderOnce();
    setup.mockInput.pressKey("y"); // confirm -> confirmDialogAction
    await setup.renderOnce();
  }

  it("restarts a normal session via /sessions/:id/restart", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await restartSelected();
      expect(calls.some((c) => c.url.includes("/sessions/s1/restart"))).toBe(
        true,
      );
      expect(calls.some((c) => c.url.includes("/invoke/"))).toBe(false);
    } finally {
      restore();
    }
  });

  it("restarts an invoke row by cancelling it (a one-shot has no restart)", async () => {
    const { calls, restore } = captureFetch();
    try {
      await renderApp(120, 20, { groupBy: "none" });
      sseCallbacks!.onInit([], null);
      sseCallbacks!.onInvocationStarted!({
        type: "invocation_started",
        timestamp: "2024-01-15T12:00:00Z",
        invocationId: "inv_x",
        agent: "codex",
        cwd: "/code/myapp",
        startedAt: "2024-01-15T12:00:00Z",
      });
      await restartSelected();
      expect(calls.some((c) => c.url.includes("/invoke/inv_x/cancel"))).toBe(
        true,
      );
      expect(calls.some((c) => c.url.includes("/restart"))).toBe(false);
    } finally {
      restore();
    }
  });
});

describe("App pane-switch feedback and server scoping", () => {
  // Override global fetch so daemonSocketPath is deterministic (a real fetch
  // could hit a live daemon). A getter lets a test flip the socket on reconnect.
  function withServerInfo(socketPath: string | null | (() => string | null)) {
    const get =
      typeof socketPath === "function" ? socketPath : () => socketPath;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes("/server-info")) {
        return {
          ok: true,
          json: async () => ({ socketPath: get() }),
        } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    return () => (globalThis.fetch = original);
  }

  function withTmux(socket: string) {
    const original = process.env.TMUX;
    process.env.TMUX = socket;
    return () =>
      original === undefined
        ? delete process.env.TMUX
        : (process.env.TMUX = original);
  }

  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  const oneSession = () =>
    mockEnrichedSession({
      id: "s1",
      project: "myapp",
      cwd: "/code/myapp",
      tmuxPane: "%5",
    });

  async function renderWithSession(props: Record<string, unknown> = {}) {
    await renderApp(120, 20, { groupBy: "none", ...props });
    sseCallbacks!.onInit([oneSession()], null);
    await setup.renderOnce();
  }

  async function selectFirstRowAndEnter() {
    setup.mockInput.pressKey("j");
    await setup.renderOnce();
    setup.mockInput.pressEnter();
    await settle(); // let switchToPane resolve
    await setup.renderOnce();
  }

  it("one-shot picker: a failed pane switch shows a toast and does not exit", async () => {
    switchToPaneSpy.mockImplementation(async () => "switch-failed");
    const restoreFetch = withServerInfo(null); // fail-open: same-server guard passes
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession();
      await selectFirstRowAndEnter();
      expect(squish(setup.captureCharFrame())).toContain(
        squish("Failed to switch: pane or client unavailable"),
      );
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      restoreFetch();
    }
  });

  it("one-shot picker: no tmux client at all is refused without blaming a binding", async () => {
    // The sidebar and a plain pane reach this too, and neither was launched by
    // a binding there is anything to fix.
    switchToPaneSpy.mockImplementation(async () => "no-client");
    const restoreFetch = withServerInfo(null);
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession();
      await selectFirstRowAndEnter();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain(squish("Cannot switch: no tmux client found"));
      expect(frame).not.toContain(squish("binding"));
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      restoreFetch();
    }
  });

  it("one-shot picker: a malformed capture names the capture, not the absence of one", async () => {
    switchToPaneSpy.mockImplementation(async () => "malformed-capture");
    const restoreFetch = withServerInfo(null);
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession();
      await selectFirstRowAndEnter();
      expect(squish(setup.captureCharFrame())).toContain(
        squish(
          "Cannot switch: the captured client tty is malformed, check the tmux binding in the README",
        ),
      );
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      restoreFetch();
    }
  });

  it("one-shot picker: a successful pane switch flashes, notifies and exits", async () => {
    // switchToPaneSpy defaults to true (beforeEach). The visual and daemon-side
    // feedback belongs to the success path only.
    const restoreFetch = withServerInfo(null);
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession();
      await selectFirstRowAndEnter();
      expect(switchToPaneSpy).toHaveBeenCalledWith("%5");
      expect(notifyActivePaneSpy).toHaveBeenCalledWith("%5");
      expect(flashPaneDetachedSpy).toHaveBeenCalledWith("%5");
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      restoreExit();
      restoreFetch();
    }
  });

  it("one-shot picker: a shared-session popup refusal points at the binding and leaves no trace", async () => {
    // The only place a user hears that a session with two terminals on it
    // needs a binding that names the client, so it has to name the fix. And
    // nothing may have happened before the refusal: flashing the pane and
    // marking it active daemon-wide, then saying nobody moved, is the worst of
    // both.
    switchToPaneSpy.mockImplementation(async () => "shared-session-popup");
    const restoreFetch = withServerInfo(null);
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession();
      await selectFirstRowAndEnter();
      expect(switchToPaneSpy).toHaveBeenCalledWith("%5");
      expect(squish(setup.captureCharFrame())).toContain(
        squish(
          "Cannot switch: several terminals are attached to this tmux session, so ccmux cannot tell which one opened the popup. Pass --client-tty in the tmux binding (see README)",
        ),
      );
      expect(notifyActivePaneSpy).not.toHaveBeenCalled();
      expect(flashPaneSpy).not.toHaveBeenCalled();
      expect(flashPaneDetachedSpy).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      restoreFetch();
    }
  });

  it("one-shot picker: an unknown popup client refuses without a trace", async () => {
    // The launcher exists and could not be named. Silently switching whatever
    // tmux calls current is exactly the wrong-terminal move the popup path
    // exists to avoid, so the toast sends the user to the binding instead.
    switchToPaneSpy.mockImplementation(async () => "popup-client-unknown");
    const restoreFetch = withServerInfo(null);
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession();
      await selectFirstRowAndEnter();
      expect(switchToPaneSpy).toHaveBeenCalledWith("%5");
      expect(squish(setup.captureCharFrame())).toContain(
        squish(
          "Cannot switch: could not work out which terminal opened this popup. Pass --client-tty in the tmux binding (see README)",
        ),
      );
      expect(notifyActivePaneSpy).not.toHaveBeenCalled();
      expect(flashPaneDetachedSpy).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      restoreFetch();
    }
  });

  it("refuses to target a pane on a different tmux server", async () => {
    const restoreTmux = withTmux("/tmp/consumer-sock,1,0");
    const restoreFetch = withServerInfo("/tmp/daemon-sock"); // differs -> refuse
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession();
      await settle(10); // let /server-info populate daemonSocketPath
      await setup.renderOnce();
      switchToPaneSpy.mockClear();
      flashPaneDetachedSpy.mockClear();

      await selectFirstRowAndEnter();

      expect(squish(setup.captureCharFrame())).toContain(
        squish("different tmux server"),
      );
      // The guard returns before touching tmux: no switch, no flash, no exit.
      expect(switchToPaneSpy).not.toHaveBeenCalled();
      expect(flashPaneDetachedSpy).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      restoreFetch();
      restoreTmux();
    }
  });

  it("refuses to send keys to a preview pane on a different tmux server", async () => {
    // The send-keys path (preview-focus mode) is guarded by the same
    // `ensureSameServer()` as the pane switch. Exercise that second call site.
    const restoreTmux = withTmux("/tmp/consumer-sock,1,0");
    const restoreFetch = withServerInfo("/tmp/daemon-sock"); // differs -> refuse
    const { restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession({ initialPreview: true });
      await settle(10); // let /server-info populate daemonSocketPath
      await setup.renderOnce();

      // Select the row, then Tab into preview-focus mode.
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      sendKeysSpy.mockClear();

      // A plain key in preview-focus routes to sendKeys, gated by the guard.
      setup.mockInput.pressKey("a");
      await setup.renderOnce();

      expect(squish(setup.captureCharFrame())).toContain(
        squish("different tmux server"),
      );
      expect(sendKeysSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      restoreFetch();
      restoreTmux();
    }
  });

  it("persistent picker: a failed pane switch shows a toast (was sidebar-only)", async () => {
    // The Toast render gate used to be sidebar-only, so a switch failure in the
    // persistent picker showed nothing. Now it must surface here too.
    switchToPaneSpy.mockImplementation(async () => "switch-failed");
    const restoreFetch = withServerInfo(null);
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession({ persistent: true });
      await selectFirstRowAndEnter();
      expect(squish(setup.captureCharFrame())).toContain(
        squish("Failed to switch: pane or client unavailable"),
      );
      expect(exitSpy).not.toHaveBeenCalled(); // persistent never exits
    } finally {
      restoreExit();
      restoreFetch();
    }
  });

  it("refetches the daemon socket on SSE reconnect (daemon restart onto a new socket)", async () => {
    // A picker outlives a daemon via SSE auto-reconnect. If the daemon restarts
    // onto a different socket, the reconnect must refresh daemonSocketPath so the
    // guard doesn't compare a stale one. Here the socket flips same -> different.
    const restoreTmux = withTmux("/tmp/consumer-sock,1,0");
    let socket: string | null = "/tmp/consumer-sock"; // initially same
    const restoreFetch = withServerInfo(() => socket);
    const { restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession();
      await settle(10); // initial fetch -> matches
      await setup.renderOnce();

      // Daemon restarts onto a different socket; SSE reconnects.
      socket = "/tmp/other-sock";
      sseCallbacks!.onConnectionStateChange!("connected");
      await settle(10); // refetch -> now mismatches
      await setup.renderOnce();
      switchToPaneSpy.mockClear();

      await selectFirstRowAndEnter();

      expect(squish(setup.captureCharFrame())).toContain(
        squish("different tmux server"),
      );
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      restoreFetch();
      restoreTmux();
    }
  });

  // Search mode hands every printable key to the input, so navigation is
  // limited to the keys it can't consume. ^n/^p always worked; the arrows
  // used to fall through to the input and leave the selection stuck on the
  // first match. Enter is the observable side of "which row is selected".
  describe("arrow navigation while searching", () => {
    async function renderTwoSessions() {
      await renderApp(120, 20, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "beta",
            cwd: "/code/beta",
            tmuxPane: "%20",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      setup.mockInput.pressKey("/");
      await setup.renderOnce();
    }

    it("selects the next match on down arrow", async () => {
      const restoreFetch = withServerInfo(null); // fail-open: guard passes
      try {
        await renderTwoSessions();
        setup.mockInput.pressArrow("down");
        await setup.renderOnce();
        setup.mockInput.pressEnter();
        await settle();
        expect(switchToPaneSpy).toHaveBeenCalledWith("%20");
      } finally {
        restoreFetch();
      }
    });

    it("selects the previous match on up arrow", async () => {
      const restoreFetch = withServerInfo(null);
      try {
        await renderTwoSessions();
        // Move down with ^n so the up arrow is the only key under test.
        setup.mockInput.pressKey("n", { ctrl: true });
        await setup.renderOnce();
        setup.mockInput.pressArrow("up");
        await setup.renderOnce();
        setup.mockInput.pressEnter();
        await settle();
        expect(switchToPaneSpy).toHaveBeenCalledWith("%10");
      } finally {
        restoreFetch();
      }
    });
  });
});

describe("App invoke row rendering", () => {
  // Regression guard for the status cell's reactivity: a synthetic invoke row
  // must visibly flip from the running spinner to its terminal outcome when
  // the store mutates `originInvocationStatus` via a fine-grained setState.
  // This drives the FULL production path (App -> store -> SessionList <For> ->
  // SessionItem), the only path that exercises that fine-grained update;
  // mounting SessionItem with a swapped `session` prop would replace the whole
  // object and mask a non-reactive read. See SessionItem's status cell.
  it("flips a subprocess invoke row from working to its terminal outcome", async () => {
    await renderApp(120, 20, { groupBy: "none" });
    sseCallbacks!.onInit([], null);
    await setup.renderOnce();

    sseCallbacks!.onInvocationStarted!({
      type: "invocation_started",
      timestamp: "2024-01-15T12:00:00Z",
      invocationId: "inv_x",
      agent: "codex",
      cwd: "/code/myapp",
      startedAt: "2024-01-15T12:00:00Z",
    });
    await setup.renderOnce();
    const runningFrame = setup.captureCharFrame();
    expect(runningFrame).toContain("working");
    expect(runningFrame).not.toContain("✓");

    sseCallbacks!.onInvocationFinished!({
      type: "invocation_finished",
      timestamp: "2024-01-15T12:00:05Z",
      invocationId: "inv_x",
      agent: "codex",
      status: "succeeded",
      durationMs: 1000,
    });
    await setup.renderOnce();
    const doneFrame = setup.captureCharFrame();
    expect(doneFrame).toContain("✓");
    expect(doneFrame).toContain("done");
    expect(doneFrame).not.toContain("working");
  });
});

describe("App review (d)", () => {
  // groupBy:"none" puts the lone session at flat-index 0 (no group header),
  // so the default selection already lands on it without navigation.
  async function renderWithSession(
    props: Record<string, unknown> = {},
    sessionOverrides: Record<string, unknown> = {},
  ) {
    await renderApp(120, 20, { groupBy: "none", ...props });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          ...sessionOverrides,
        }),
      ],
      null,
    );
    await setup.renderOnce();
  }

  it("calls runHunkReview with paneCwd when d is pressed on a session", async () => {
    await renderWithSession({}, { paneCwd: "/code/myapp/pane-cwd" });
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    expect(runHunkReviewSpy).toHaveBeenCalledTimes(1);
    expect(runHunkReviewSpy.mock.calls[0]?.[1]).toBe("/code/myapp/pane-cwd");
  });

  it("falls back to cwd when paneCwd is null", async () => {
    await renderWithSession();
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    expect(runHunkReviewSpy).toHaveBeenCalledTimes(1);
    expect(runHunkReviewSpy.mock.calls[0]?.[1]).toBe("/code/myapp");
  });

  // The two keys are a FIXED pair, not a default and an override: `d` is
  // always what is uncommitted and `D` always what the checkout changed
  // since it forked, on every row. A worktree row is here to prove it is
  // not consulted, not because it is treated differently.
  const WORKTREE_SESSION = {
    isWorktree: true,
    worktreeRoot: "/code/myapp/wt/feature",
    paneCwd: "/code/myapp/wt/feature/src",
  };

  /** Lets the merge-base promise chain settle before the review starts. */
  const settleReview = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await setup.renderOnce();
  };

  it("d reviews the working tree, with no target, on a main checkout", async () => {
    await renderWithSession();
    setup.mockInput.pressKey("d");
    await settleReview();
    expect(resolveMergeBaseSpy).not.toHaveBeenCalled();
    expect(runHunkReviewSpy.mock.calls[0]?.[2]).toEqual({ target: undefined });
  });

  // The row a context-sensitive `d` would have branch-reviewed. It gets the
  // working tree like every other row, which is what makes the key mean one
  // thing the user can press without reading the row first.
  it("d reviews the working tree on a worktree session too", async () => {
    await renderWithSession({}, WORKTREE_SESSION);
    setup.mockInput.pressKey("d");
    await settleReview();
    expect(resolveMergeBaseSpy).not.toHaveBeenCalled();
    expect(runHunkReviewSpy.mock.calls[0]?.[2]).toEqual({ target: undefined });
  });

  // Terminals disagree about how they deliver the capital: as name "D", or
  // as name "d" with `shift` set. Testing only one spelling left the branch
  // review unreachable on half of them, which is what the Worktrees panel's
  // own Shift+D binding was bitten by.
  const capitalD: [string, () => void][] = [
    ['as "D"', () => setup.mockInput.pressKey("D")],
    ['as shift+"d"', () => setup.mockInput.pressKey("d", { shift: true })],
  ];

  for (const [spelling, press] of capitalD) {
    it(`D reviews a worktree session's branch (${spelling})`, async () => {
      await renderWithSession({}, WORKTREE_SESSION);
      press();
      await settleReview();
      // The CHECKOUT root, not the pane's cwd: a pane that cd'd into a
      // subdirectory is still on the branch.
      expect(resolveMergeBaseSpy.mock.calls[0]?.[0]).toBe(
        "/code/myapp/wt/feature",
      );
      expect(runHunkReviewSpy.mock.calls[0]?.[1]).toBe(
        "/code/myapp/wt/feature/src",
      );
      expect(runHunkReviewSpy.mock.calls[0]?.[2]).toEqual({
        target: "base-sha",
      });
    });

    it(`D reviews a main checkout's branch (${spelling})`, async () => {
      // The production shape: the daemon fills `worktreeRoot` for a main
      // checkout too (`--show-toplevel`), so this pins the same
      // checkout-root-not-pane-cwd rule the worktree case does, instead of
      // exercising the `?? cwd` fallback.
      await renderWithSession(
        {},
        { worktreeRoot: "/code/myapp", paneCwd: "/code/myapp/src" },
      );
      press();
      await settleReview();
      expect(resolveMergeBaseSpy.mock.calls[0]?.[0]).toBe("/code/myapp");
      expect(runHunkReviewSpy.mock.calls[0]?.[1]).toBe("/code/myapp/src");
      expect(runHunkReviewSpy.mock.calls[0]?.[2]).toEqual({
        target: "base-sha",
      });
    });
  }

  // What makes `D` safe to press on a checkout carrying no commits of its
  // own beyond its base: no fork point resolves, and the review falls back
  // to the working tree rather than opening an empty one. (A main checkout
  // with unpushed commits DOES have a fork point against `origin/main`, and
  // `D` there is meant to show them.)
  it("D falls back to the working tree when there is no fork point", async () => {
    resolveMergeBaseSpy.mockImplementation(async () => null);
    await renderWithSession();
    setup.mockInput.pressKey("D");
    await settleReview();
    expect(resolveMergeBaseSpy).toHaveBeenCalled();
    expect(runHunkReviewSpy.mock.calls[0]?.[2]).toEqual({ target: undefined });
  });

  it("drops a second d-press while a review is in flight", async () => {
    // Hold runHunkReview pending so reviewInFlight stays true across the
    // second press. A rapid double-d must not race two suspend/spawn/resume
    // cycles against the same renderer.
    let resolveReview!: (
      r: { ok: true; notes: typeof reviewNotes } | { ok: false; error: string },
    ) => void;
    runHunkReviewSpy.mockImplementation(
      () =>
        new Promise<
          { ok: true; notes: typeof reviewNotes } | { ok: false; error: string }
        >((resolve) => {
          resolveReview = resolve;
        }),
    );
    await renderWithSession();
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    expect(runHunkReviewSpy).toHaveBeenCalledTimes(1);
    // Release the in-flight review so the guard clears (and no dangling promise).
    resolveReview({ ok: true, notes: [] });
  });

  it("does not call runHunkReview when a group header is selected", async () => {
    // Default groupBy puts a header at flat-index 0.
    await renderApp(120, 20, { groupBy: "project" });
    sseCallbacks!.onInit(
      [mockEnrichedSession({ id: "s1", project: "myapp", cwd: "/code/myapp" })],
      null,
    );
    await setup.renderOnce();
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    expect(runHunkReviewSpy).not.toHaveBeenCalled();
  });

  it("shows the install hint and does not call runHunkReview when hunk is missing", async () => {
    hunkAvailable = false;
    await renderWithSession();
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    expect(runHunkReviewSpy).not.toHaveBeenCalled();
    expect(squish(setup.captureCharFrame())).toContain(
      squish(HUNK_INSTALL_HINT_TEST),
    );
  });

  it("does not call runHunkReview in sidebar mode", async () => {
    await renderWithSession({ sidebar: true });
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    expect(runHunkReviewSpy).not.toHaveBeenCalled();
  });

  it("does not call runHunkReview on ctrl+d", async () => {
    await renderWithSession();
    setup.mockInput.pressKey("d", { ctrl: true });
    await setup.renderOnce();
    expect(runHunkReviewSpy).not.toHaveBeenCalled();
  });

  it("does not call runHunkReview when d is typed into an active search query", async () => {
    await renderWithSession();
    setup.mockInput.pressKey("/");
    await setup.renderOnce();
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    expect(runHunkReviewSpy).not.toHaveBeenCalled();
  });

  it("shows a Review failed toast when runHunkReview resolves ok:false", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: false,
      error: "boom",
    }));
    await renderWithSession();
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    // reviewSession's .then() runs on a microtask after runHunkReview resolves.
    await new Promise((r) => setTimeout(r, 0));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Review failed: boom");
  });

  // The dead end the fixed pair creates, on the row it lands on most: an
  // agent that committed everything has nothing uncommitted, so `d` refuses.
  // The refusal has to say where the diff went, or this is exactly the
  // papercut the branch review was built to remove.
  it("points at D when d finds nothing uncommitted", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: false,
      error: "no changes to review",
      empty: true,
    }));
    await renderWithSession({}, WORKTREE_SESSION);
    setup.mockInput.pressKey("d");
    await settleReview();
    await new Promise((r) => setTimeout(r, 0));
    await setup.renderOnce();
    expect(squish(setup.captureCharFrame())).toContain(
      squish("no changes to review (D reviews the branch)"),
    );
  });

  // Already in branch mode: there is no other key to point at, and the hint
  // would be advice to press the key just pressed.
  it("does not point at D when D itself finds nothing", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: false,
      error: "no changes to review",
      empty: true,
    }));
    await renderWithSession({}, WORKTREE_SESSION);
    setup.mockInput.pressKey("D");
    await settleReview();
    await new Promise((r) => setTimeout(r, 0));
    await setup.renderOnce();
    const frame = squish(setup.captureCharFrame());
    expect(frame).toContain(squish("no changes to review"));
    expect(frame).not.toContain(squish("D reviews the branch"));
  });

  // A real failure is not the empty case, so it never carries the hint.
  it("does not point at D on a refusal that is not the empty one", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: false,
      error: "not a git repository",
    }));
    await renderWithSession({}, WORKTREE_SESSION);
    setup.mockInput.pressKey("d");
    await settleReview();
    await new Promise((r) => setTimeout(r, 0));
    await setup.renderOnce();
    const frame = squish(setup.captureCharFrame());
    expect(frame).toContain(squish("Review failed: not a git repository"));
    expect(frame).not.toContain(squish("D reviews the branch"));
  });

  it("recovers when runHunkReview rejects unexpectedly", async () => {
    runHunkReviewSpy.mockImplementation(() =>
      Promise.reject(new Error("resume blew up")),
    );
    await renderWithSession();
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    await new Promise((r) => setTimeout(r, 0));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Review failed");
    // reviewInFlight was reset by the catch handler, so `d` still works.
    runHunkReviewSpy.mockClear();
    runHunkReviewSpy.mockImplementation(async () => ({ ok: true, notes: [] }));
    setup.mockInput.pressKey("d");
    await setup.renderOnce();
    expect(runHunkReviewSpy).toHaveBeenCalledTimes(1);
  });

  it("defaults to a confirmation dialog with the note count and agent label", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: true,
      notes: reviewNotes,
    }));
    await renderWithSession({}, { agentType: "claude", tmuxPane: "%1" });
    setup.mockInput.pressKey("d");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Send review comments");
    expect(frame).toContain("Send 1 comment to claude?");
  });

  it("posts the formatted prompt when review delivery is confirmed", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    try {
      runHunkReviewSpy.mockImplementation(async () => ({
        ok: true,
        notes: reviewNotes,
      }));
      await renderWithSession({}, { agentType: "claude", tmuxPane: "%1" });
      setup.mockInput.pressKey("d");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await setup.renderOnce();
      setup.mockInput.pressKey("y");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await setup.renderOnce();

      const send = calls.find((call) => call.url.endsWith("/sessions/s1/send"));
      expect(send?.init?.method).toBe("POST");
      const body = JSON.parse(String(send?.init?.body)) as {
        text: string;
        enter: boolean;
      };
      expect(body.enter).toBe(true);
      expect(body.text).toContain("src/foo.ts:12");
      expect(body.text).toContain("Handle the missing token.");
      expect(setup.captureCharFrame()).toContain("Sent 1 comment to claude");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("shows a failure toast when review delivery returns a non-ok status", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async () => {
      return new Response(null, { status: 500 });
    }) as unknown as typeof fetch;
    try {
      runHunkReviewSpy.mockImplementation(async () => ({
        ok: true,
        notes: reviewNotes,
      }));
      await renderWithSession({}, { agentType: "claude", tmuxPane: "%1" });
      setup.mockInput.pressKey("d");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await setup.renderOnce();
      setup.mockInput.pressKey("y");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await setup.renderOnce();
      expect(squish(setup.captureCharFrame())).toContain(
        squish("Failed to send review comments to claude"),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("drops pending notes when confirmation is cancelled", async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    const fetchSpy = mock(async (url: string | URL) => {
      urls.push(String(url));
      return new Response(null, { status: 200 });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      runHunkReviewSpy.mockImplementation(async () => ({
        ok: true,
        notes: reviewNotes,
      }));
      await renderWithSession({}, { tmuxPane: "%1" });
      setup.mockInput.pressKey("d");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("Send review comments");
      expect(urls.some((url) => url.endsWith("/sessions/s1/send"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("shows a paneless toast without offering delivery", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: true,
      notes: reviewNotes,
    }));
    await renderWithSession({}, { trackingMode: "background", tmuxPane: null });
    setup.mockInput.pressKey("d");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(squish(frame)).toContain(
      squish("1 review note captured (no pane to send to)"),
    );
    expect(frame).not.toContain("Send review comments");
  });

  it("does nothing after a successful review with zero notes", async () => {
    await renderWithSession({}, { tmuxPane: "%1" });
    setup.mockInput.pressKey("d");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Send review comments");
  });

  it("auto mode sends immediately with enter true and no dialog", async () => {
    const originalFetch = globalThis.fetch;
    let sentBody: unknown = null;
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as { enter: boolean };
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    try {
      runHunkReviewSpy.mockImplementation(async () => ({
        ok: true,
        notes: reviewNotes,
      }));
      await renderWithSession({ reviewHandback: "auto" }, { tmuxPane: "%1" });
      setup.mockInput.pressKey("d");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await setup.renderOnce();
      expect(sentBody).toMatchObject({ enter: true });
      expect(setup.captureCharFrame()).not.toContain("Send review comments");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fill mode pastes without enter and shows the composer toast", async () => {
    const originalFetch = globalThis.fetch;
    let sentBody: unknown = null;
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as { enter: boolean };
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    try {
      runHunkReviewSpy.mockImplementation(async () => ({
        ok: true,
        notes: reviewNotes,
      }));
      await renderWithSession(
        { reviewHandback: "fill" },
        { agentType: "codex", tmuxPane: "%1" },
      );
      setup.mockInput.pressKey("d");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await setup.renderOnce();
      expect(sentBody).toMatchObject({ enter: false });
      expect(squish(setup.captureCharFrame())).toContain(
        squish("Prompt filled in codex's composer, press Enter to jump"),
      );
      expect(setup.captureCharFrame()).not.toContain("Send review comments");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("falls back to the confirm dialog for an unrecognized reviewHandback value", async () => {
    // An unvalidated config typo (e.g. "Fill") must degrade to the confirm
    // dialog, never silently auto-submit the review to the agent.
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = mock(async (url: string | URL) => {
      urls.push(String(url));
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    try {
      runHunkReviewSpy.mockImplementation(async () => ({
        ok: true,
        notes: reviewNotes,
      }));
      await renderWithSession({ reviewHandback: "Fill" }, { tmuxPane: "%1" });
      setup.mockInput.pressKey("d");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Send review comments");
      expect(urls.some((url) => url.endsWith("/sessions/s1/send"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("shows Review diff in the context menu when reviewable", async () => {
    await renderWithSession();
    await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Review diff");
  });

  it("hides Review diff in the context menu when hunk is unavailable", async () => {
    hunkAvailable = false;
    await renderWithSession();
    await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Review diff");
  });
});

describe("App fork (F / context menu)", () => {
  /** Capture spawn POSTs; `/server-info` is answered so the same-server
   *  guard behind the post-fork jump resolves deterministically. */
  function captureSpawn(
    response: { ok: boolean; status?: number; body?: unknown } = { ok: true },
  ) {
    const bodies: Record<string, unknown>[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/server-info")) {
        return {
          ok: true,
          json: async () => ({ socketPath: null }),
        } as Response;
      }
      if (href.includes("/spawn")) {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return {
          ok: response.ok,
          status: response.status ?? (response.ok ? 200 : 400),
          statusText: "Bad Request",
          json: async () => response.body ?? { success: true, paneId: "%99" },
        } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    return { bodies, restore: () => (globalThis.fetch = original) };
  }

  /** Stub process.exit: the one-shot picker exits after jumping to the fork. */
  function withExitSpy() {
    const exitSpy = mock(() => {});
    const originalExit = process.exit;
    process.exit = exitSpy as never;
    return { exitSpy, restore: () => (process.exit = originalExit) };
  }

  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  async function renderWithSession(
    props: Record<string, unknown> = {},
    sessionOverrides: Record<string, unknown> = {},
  ) {
    await renderApp(120, 20, {
      groupBy: "none",
      forkableAgents: ["claude"],
      persistent: true,
      ...props,
    });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          agentType: "claude",
          nativeSessionId: "native-1",
          tmuxPane: "%5",
          ...sessionOverrides,
        }),
      ],
      null,
    );
    await setup.renderOnce();
  }

  /** `F`, then Enter on the dialog it opens: the whole default path. */
  async function forkFromKey() {
    setup.mockInput.pressKey("F");
    await settle();
    await setup.renderOnce();
    setup.mockInput.pressEnter();
    await settle();
    await setup.renderOnce();
  }

  it("asks before forking, rather than forking on the keystroke", async () => {
    // `F` used to post a fork immediately. It opens the dialog now, because a
    // fork has a destination to choose — and nothing is sent by opening one.
    const { bodies, restore } = captureSpawn();
    try {
      await renderWithSession();
      setup.mockInput.pressKey("F");
      await settle();
      await setup.renderOnce();

      expect(setup.captureCharFrame()).toContain("Fork session");
      expect(bodies).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("does not fetch spawnable agents for a fork-only dialog", async () => {
    let agentRequests = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.endsWith("/agents")) {
        agentRequests += 1;
        return Response.json({ agents: [] });
      }
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: null });
      }
      return Response.json({});
    }) as unknown as typeof fetch;

    try {
      await renderWithSession();
      setup.mockInput.pressKey("F");
      await settle();
      await setup.renderOnce();

      expect(setup.captureCharFrame()).toContain("Fork session");
      expect(agentRequests).toBe(0);

      // Ordinary new-session dialogs still refresh on every open so a
      // long-lived picker can discover agents installed since startup.
      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();
      expect(agentRequests).toBe(1);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("forks the selected session beside its own pane on Enter", async () => {
    // An untouched dialog is the one-shot `F` this replaced, byte for byte:
    // the source's own checkout, a split off the source's own pane.
    const { bodies, restore } = captureSpawn();
    try {
      await renderWithSession();
      await forkFromKey();
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({
        fork: "s1",
        split: "h",
        target: "%5",
        // The picker owns the jump; a daemon-side switch would race it.
        detach: true,
      });
      // No agent or cwd: the daemon reads both off the session being forked.
      expect(bodies[0]?.agent).toBeUndefined();
      expect(bodies[0]?.cwd).toBeUndefined();
      // And no worktree asked for: the object is what asks for one at all, so
      // a fork staying put must not send even an empty one.
      expect(bodies[0]?.worktree).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('also fires for the name-"F" spelling some terminals send', async () => {
    // Terminals disagree: most send a capital as name `"f"` with `shift` set
    // (what `pressKey("F")` above produces — it emits the same byte 0x46, so
    // driving this case through `pressKey("f", {shift:true})` would just
    // re-run the previous test), while modifyOtherKeys sends a CSI sequence
    // that parses to name `"F"`. Both arms of the binding are live, and this
    // one drives the raw bytes so the `key === "F"` arm is genuinely covered
    // rather than covered by comment.
    const { bodies, restore } = captureSpawn();
    try {
      await renderWithSession();
      // CSI 27 ; 2 ; 70 ~  =  modifyOtherKeys form of shift+F.
      setup.renderer.stdin.emit("data", Buffer.from("\x1b[27;2;70~"));
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.fork).toBe("s1");
    } finally {
      restore();
    }
  });

  it("leaves bare f as the hide-idle filter", async () => {
    // Asserting only "no fork was sent" would pass just as happily if `f`
    // became a no-op, which is the regression this test exists to catch. The
    // row is idle, so the filter's effect is visible: it disappears, and
    // comes back on a second press.
    const { bodies, restore } = captureSpawn();
    try {
      await renderWithSession();
      expect(setup.captureCharFrame()).toContain("myapp");

      setup.mockInput.pressKey("f");
      await settle();
      await setup.renderOnce();
      expect(bodies).toHaveLength(0);
      expect(setup.captureCharFrame()).not.toContain("myapp");

      setup.mockInput.pressKey("f");
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("myapp");
      expect(bodies).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("jumps to the forked pane and exits a one-shot picker", async () => {
    const { restore } = captureSpawn();
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await renderWithSession({ persistent: false });
      await forkFromKey();
      expect(switchToPaneSpy).toHaveBeenCalledWith("%99");
      expect(exitSpy).toHaveBeenCalled();
    } finally {
      restoreExit();
      restore();
    }
  });

  it("drops a second submit while a fork is in flight", async () => {
    // One conversation, one fork: a double Enter must not open two panes. The
    // dialog is still up while the request is out (it closes only on a landed
    // fork), so the second one really does reach the submit path.
    const bodies: Record<string, unknown>[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/spawn")) {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Promise(() => {}) as Promise<Response>; // never settles
      }
      return { ok: true, json: async () => ({ socketPath: null }) } as Response;
    }) as unknown as typeof fetch;
    try {
      await renderWithSession();
      setup.mockInput.pressKey("F");
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(bodies).toHaveLength(1);
      expect(squish(setup.captureCharFrame())).toContain(
        squish("Fork already in progress"),
      );
    } finally {
      globalThis.fetch = original;
    }
  });

  it("does not close a replacement dialog when an older fork completes", async () => {
    let finishFork!: (response: Response) => void;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: null });
      }
      if (href.endsWith("/agents")) {
        return Response.json({
          agents: [
            {
              name: "claude",
              displayName: "Claude",
              shortCode: "CC",
              supportsPrompt: true,
            },
          ],
        });
      }
      if (href.endsWith("/spawn")) {
        return new Promise<Response>((resolve) => {
          finishFork = resolve;
        });
      }
      return Response.json({});
    }) as unknown as typeof fetch;

    try {
      await renderWithSession();
      setup.mockInput.pressKey("F");
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();

      // Dismiss the submitted fork and start drafting an unrelated session
      // while its daemon request is still pending.
      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.mockInput.typeText("keep this prompt");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("keep this prompt");

      finishFork(Response.json({ success: true, paneId: "%99" }));
      await settle();
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame).toContain("New session");
      expect(frame).toContain("keep this prompt");
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
    }
  });

  it("surfaces a refused fork as a toast", async () => {
    const { restore } = captureSpawn({
      ok: false,
      status: 400,
      body: { error: "Agent 'codex' does not support forking a session." },
    });
    try {
      await renderWithSession();
      await forkFromKey();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain(squish("Fork failed:"));
      expect(frame).toContain(squish("does not support forking"));
    } finally {
      restore();
    }
  });

  it("does nothing for an agent that declares no fork command", async () => {
    const { bodies, restore } = captureSpawn();
    try {
      await renderWithSession({ forkableAgents: [] });
      setup.mockInput.pressKey("F");
      await settle();
      await setup.renderOnce();
      expect(bodies).toHaveLength(0);
      // Not even the dialog: an unforkable row has nothing to choose about.
      expect(setup.captureCharFrame()).not.toContain("Fork session");
    } finally {
      restore();
    }
  });

  it("does nothing for a row with no native session id", async () => {
    // Pane-tracked without hooks: ccmux cannot name the conversation.
    const { bodies, restore } = captureSpawn();
    try {
      await renderWithSession({}, { nativeSessionId: undefined });
      setup.mockInput.pressKey("F");
      await settle();
      await setup.renderOnce();
      expect(bodies).toHaveLength(0);
      expect(setup.captureCharFrame()).not.toContain("Fork session");
    } finally {
      restore();
    }
  });

  it("refuses a paneless background row, which the menu already hides", async () => {
    // These rows DO satisfy the other two conditions: they are created with
    // agentType "claude" and a nativeSessionId, so without an explicit gate
    // `F` would fork one into an unrelated new window (no pane to sit beside)
    // while sessionMenuItems refuses to offer it. Key and menu have to agree.
    const { bodies, restore } = captureSpawn();
    try {
      await renderWithSession(
        {},
        {
          trackingMode: "background",
          tmuxPane: null,
          nativeSessionId: "bg-native-id",
        },
      );
      setup.mockInput.pressKey("F");
      await settle();
      await setup.renderOnce();
      expect(bodies).toHaveLength(0);
      expect(squish(setup.captureCharFrame())).toContain(
        squish("no pane to fork beside"),
      );
    } finally {
      restore();
    }
  });

  it("says why instead of doing nothing on an unforkable row", async () => {
    // A menu item can hide itself; a keybinding cannot, and the help overlay
    // advertises `F` on every row.
    const { restore } = captureSpawn();
    try {
      await renderWithSession({}, { nativeSessionId: undefined });
      setup.mockInput.pressKey("F");
      await settle();
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain(squish("ccmux setup"));
    } finally {
      restore();
    }
  });

  it("names the agent when it has no verified fork command", async () => {
    const { restore } = captureSpawn();
    try {
      await renderWithSession({ forkableAgents: [] });
      setup.mockInput.pressKey("F");
      await settle();
      await setup.renderOnce();
      expect(squish(setup.captureCharFrame())).toContain(
        squish("no verified fork command"),
      );
    } finally {
      restore();
    }
  });

  it("shows Fork in the context menu only for a forkable row", async () => {
    const { restore } = captureSpawn();
    try {
      await renderWithSession();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Fork");
    } finally {
      restore();
    }
  });

  it("hides Fork for a row ccmux cannot fork", async () => {
    // Hidden, not disabled: an item that never works on this row would read
    // as broken rather than as inapplicable.
    const { restore } = captureSpawn();
    try {
      await renderWithSession({}, { nativeSessionId: undefined });
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      // Anchored on an item that is always present, so this cannot pass by
      // the menu simply never having opened.
      expect(frame).toContain("Attach");
      expect(frame).not.toContain("Fork");
    } finally {
      restore();
    }
  });

  it("opens the same dialog from the context menu item", async () => {
    // One item, one flow: the menu used to carry a second "Fork into worktree"
    // beside this one, and the destination row inside the dialog is where that
    // choice lives now.
    const { bodies, restore } = captureSpawn();
    try {
      await renderWithSession();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      // Located by its label rather than a fixed row. Fork's position in the
      // menu is deliberately not stable (it moved once already, and it is
      // conditional), and a hardcoded row silently starts clicking whatever
      // slid into it — which is how this test would "pass" by firing Kill.
      const menuRow = setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("Fork"));
      expect(menuRow).toBeGreaterThan(0);
      await setup.mockMouse.click(7, menuRow, MouseButtons.LEFT);
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Fork session");
      expect(bodies).toHaveLength(0);

      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(bodies).toHaveLength(1);
      expect(bodies[0]?.fork).toBe("s1");
    } finally {
      restore();
    }
  });
});

describe("App new session dialog", () => {
  type SpawnBody = {
    agent?: string;
    cwd?: string;
    split?: unknown;
    callerPane?: string;
    prompt?: string;
    detach?: boolean;
    worktree?: { name?: string; base?: string };
  };

  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  const AGENTS = [
    {
      name: "claude",
      displayName: "Claude",
      shortCode: "CC",
      supportsPrompt: true,
    },
    {
      name: "codex",
      displayName: "Codex",
      shortCode: "CX",
      supportsPrompt: true,
    },
    { name: "pi", displayName: "Pi", shortCode: "PI", supportsPrompt: false },
  ];

  /**
   * Route the daemon calls the dialog makes and record the spawn bodies.
   * `/server-info` answers with a null socket so the same-server guard stays
   * fail-open (a refusal there would mask every spawn assertion).
   */
  function withDaemon(
    options: {
      agents?: unknown;
      agentsStatus?: number;
      spawnStatus?: number;
      spawnBody?: unknown;
    } = {},
  ) {
    const spawns: SpawnBody[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: null });
      }
      if (href.endsWith("/agents")) {
        return Response.json(
          options.agents === undefined
            ? { agents: AGENTS }
            : (options.agents as object),
          { status: options.agentsStatus ?? 200 },
        );
      }
      if (href.endsWith("/spawn")) {
        spawns.push(JSON.parse(String(init?.body ?? "{}")) as SpawnBody);
        return Response.json(
          options.spawnBody ?? { success: true, paneId: "%99" },
          { status: options.spawnStatus ?? 200 },
        );
      }
      return Response.json({});
    }) as unknown as typeof fetch;
    return { spawns, restore: () => (globalThis.fetch = original) };
  }

  function withOurTmux(socket: string) {
    const original = process.env.TMUX;
    process.env.TMUX = socket;
    return () => {
      if (original === undefined) delete process.env.TMUX;
      else process.env.TMUX = original;
    };
  }

  const session = (overrides: Record<string, unknown> = {}) =>
    mockEnrichedSession({
      id: "s1",
      project: "myapp",
      cwd: "/code/myapp",
      tmuxPane: "%5",
      ...overrides,
    });

  /** Open the dialog and let `/agents` land. */
  async function openDialog(
    props: Record<string, unknown> = {},
    sessions = [session()],
  ) {
    await renderApp(120, 24, { groupBy: "none", ...props });
    sseCallbacks!.onInit(sessions, null);
    await setup.renderOnce();
    setup.mockInput.pressKey("n");
    await settle();
    await setup.renderOnce();
  }

  it("opens on n with the selected row's agent and directory", async () => {
    const { restore } = withDaemon();
    try {
      await openDialog({}, [session({ agentType: "codex" })]);
      const frame = setup.captureCharFrame();
      expect(frame).toContain("New session");
      expect(frame).toContain("/code/myapp");
      expect(frame).toMatch(/Codex\s+▾/);
    } finally {
      restore();
    }
  });

  it("prefers the pane's cwd, which follows the agent as it cds", async () => {
    const { restore } = withDaemon();
    try {
      await openDialog({}, [
        session({ cwd: "/code/myapp", paneCwd: "/code/myapp/packages/core" }),
      ]);
      expect(setup.captureCharFrame()).toContain("/code/myapp/packages/core");
    } finally {
      restore();
    }
  });

  it("falls back to the picker's own directory with no selection", async () => {
    const { restore } = withDaemon();
    const originalPwd = process.env.CCMUX_CALLER_PWD;
    process.env.CCMUX_CALLER_PWD = "/where/the/picker/ran";
    try {
      await openDialog({}, []);
      expect(setup.captureCharFrame()).toContain("/where/the/picker/ran");
    } finally {
      if (originalPwd === undefined) delete process.env.CCMUX_CALLER_PWD;
      else process.env.CCMUX_CALLER_PWD = originalPwd;
      restore();
    }
  });

  it("defaults to the last spawned agent when the context offers none", async () => {
    const { restore } = withDaemon();
    try {
      await openDialog({ lastSpawnAgent: "codex" }, []);
      expect(setup.captureCharFrame()).toMatch(/Codex\s+▾/);
    } finally {
      restore();
    }
  });

  it("snaps to a real agent when the row's agent isn't spawnable here", async () => {
    const { restore } = withDaemon();
    try {
      // `gemini` was detected by pane scanning but is not on PATH.
      await openDialog({}, [session({ agentType: "gemini" })]);
      expect(setup.captureCharFrame()).toMatch(/Claude\s+▾/);
    } finally {
      restore();
    }
  });

  it("closes on escape without spawning", async () => {
    const { spawns, restore } = withDaemon();
    try {
      await openDialog();
      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("New session");
      expect(spawns).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("swallows keys that would otherwise act on the list", async () => {
    const { restore } = withDaemon();
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      // `q` quits the picker outside the dialog; inside it must not.
      setup.mockInput.pressKey("q");
      await setup.renderOnce();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(setup.captureCharFrame()).toContain("New session");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("picks an agent by number key", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      // Direct-pick without opening the dropdown: the collapsed row updates.
      expect(setup.captureCharFrame()).toMatch(/Codex\s+▾/);
      setup.mockInput.pressEnter();
      await settle();
      expect(spawns[0]?.agent).toBe("codex");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("moves the agent selection with j/k and clamps at the ends", async () => {
    const { restore } = withDaemon();
    try {
      await openDialog();
      setup.mockInput.pressKey("k");
      await setup.renderOnce();
      // Already at the top: k is a no-op rather than a wrap to the bottom.
      expect(setup.captureCharFrame()).toMatch(/Claude\s+▾/);
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toMatch(/Codex\s+▾/);
    } finally {
      restore();
    }
  });

  it("opens the agent dropdown on space, navigates, and confirms", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressKey(" ");
      await setup.renderOnce();
      // The list is on screen now, numbered as before.
      expect(setup.captureCharFrame()).toContain("2 Codex");
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      // Enter confirms the highlight and closes the overlay, without
      // spawning: the dropdown owns the key while it is open.
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(spawns).toHaveLength(0);
      expect(setup.captureCharFrame()).toMatch(/Codex\s+▾/);
      // The next Enter is the dialog's again.
      setup.mockInput.pressEnter();
      await settle();
      expect(spawns[0]?.agent).toBe("codex");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("closes the agent dropdown on escape without touching the draft", async () => {
    const { restore } = withDaemon();
    try {
      await openDialog();
      setup.mockInput.pressKey(" ");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      // The dialog survives (escape was the overlay's), the held agent is
      // unchanged, and the list is gone.
      const frame = setup.captureCharFrame();
      expect(frame).toContain("New session");
      expect(frame).toMatch(/Claude\s+▾/);
      expect(frame).not.toContain("2 Codex");
    } finally {
      restore();
    }
  });

  it("spawns from the confirm button's click", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      const lines = setup.captureCharFrame().split("\n");
      const row = lines.findIndex(
        (line) => line.includes("Spawn") && line.includes("Cancel"),
      );
      expect(row).toBeGreaterThan(0);
      // Located by label, not position: the button row moves with the plan.
      await setup.mockMouse.click(lines[row]!.indexOf("Spawn") + 1, row);
      await settle();
      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.agent).toBe("claude");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("closes the dialog from the Cancel button without spawning", async () => {
    const { spawns, restore } = withDaemon();
    try {
      await openDialog();
      const lines = setup.captureCharFrame().split("\n");
      const row = lines.findIndex(
        (line) => line.includes("Spawn") && line.includes("Cancel"),
      );
      expect(row).toBeGreaterThan(0);
      await setup.mockMouse.click(lines[row]!.indexOf("Cancel") + 1, row);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("New session");
      expect(spawns).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("confirms the highlighted agent with space while the dropdown is open", async () => {
    // The key that opened it commits it: without this, the hand that pressed
    // space to open presses it again and nothing happens.
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressKey(" ");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressKey(" ");
      await setup.renderOnce();
      // Committed and closed, without spawning.
      expect(spawns).toHaveLength(0);
      const frame = setup.captureCharFrame();
      expect(frame).toMatch(/Codex\s+▾/);
      expect(frame).not.toContain("2 Codex");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("drives a placement dropdown with the same keys as the agent's", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      setup.mockInput.pressKey("l");
      await setup.renderOnce();
      // The list is up, numbered, with the held value marked.
      expect(setup.captureCharFrame()).toContain("▎ 1 New window");
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      // Confirmed into the pill without spawning...
      expect(spawns).toHaveLength(0);
      expect(setup.captureCharFrame()).toMatch(/Split right\s+▾/);
      // ...and a reopened list cancels with h without moving the value.
      setup.mockInput.pressKey("l");
      await setup.renderOnce();
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      setup.mockInput.pressKey("h");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toMatch(/Split right\s+▾/);
      expect(frame).not.toContain("New window");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("opens the agent dropdown on l and closes it on h, dropping the highlight", async () => {
    const { restore } = withDaemon();
    try {
      await openDialog();
      setup.mockInput.pressKey("l");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("2 Codex");
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      // h mirrors the l that opened it: closed without committing, so the
      // held agent is still the one the dialog opened with.
      setup.mockInput.pressKey("h");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("New session");
      expect(frame).toMatch(/Claude\s+▾/);
      expect(frame).not.toContain("2 Codex");
    } finally {
      restore();
    }
  });

  it("keeps l as a plain character in the prompt field", async () => {
    // The open keys belong to the AGENT field; a text field owns every
    // printable key, so typing an l there must never raise the overlay.
    const { restore } = withDaemon();
    try {
      await openDialog();
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      setup.mockInput.pressKey("l");
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).not.toContain("2 Codex");
      // The l reached the input as text: the typed value replaced the
      // placeholder rather than raising the overlay.
      expect(frame).not.toContain("Optional first message");
    } finally {
      restore();
    }
  });

  it("tab moves to placement, where the number keys pick a split", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toMatch(/Split right\s+▾/);
      setup.mockInput.pressEnter();
      await settle();
      expect(spawns[0]?.split).toBe("h");
    } finally {
      restoreExit();
      restore();
    }
  });

  /**
   * The destination field is the picker half of issue #69. It sends the
   * daemon an empty `worktree` object rather than a name: the daemon derives
   * the name from the same prompt the row previewed, so the two cannot drift.
   *
   * The empty object is load-bearing, not incidental. A name in it means
   * create-OR-OPEN, so an untouched dialog that posted its own preview would
   * drop the agent into whatever worktree already answers to that slug,
   * instead of the numbered sibling a derived name gets (issue #83).
   */
  it("asks for a worktree by prompt alone, naming nothing", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      // agent -> placement -> prompt.
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("fix bug");
      await setup.renderOnce();
      // prompt -> destination.
      setup.mockInput.pressTab();
      await setup.renderOnce();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      // The name it would get, on its own row and left untouched.
      expect(setup.captureCharFrame()).toContain("fix-bug");
      setup.mockInput.pressEnter();
      await settle();

      expect(spawns[0]?.worktree).toEqual({});
      expect(spawns[0]?.worktree).not.toHaveProperty("name");
      expect(spawns[0]?.prompt).toBe("fix bug");
    } finally {
      restoreExit();
      restore();
    }
  });

  /**
   * Typing in the name field is the opposite request: THAT worktree, opened
   * if it is already there. Only a typed name may travel as one.
   */
  it("sends a typed name, slugified the way the daemon would", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("fix bug");
      await setup.renderOnce();
      // prompt -> destination, choose the worktree, then tab onto the name
      // row the choice just revealed.
      setup.mockInput.pressTab();
      await setup.renderOnce();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("Rescue The Flaky Test");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();

      expect(spawns[0]?.worktree).toEqual({ name: "rescue-the-flaky-test" });
      // The prompt still goes to the agent; it just no longer names anything.
      expect(spawns[0]?.prompt).toBe("fix bug");
    } finally {
      restoreExit();
      restore();
    }
  });

  /**
   * A name is enough on its own. Before issue #83 this dialog could only name
   * a worktree through the prompt, and a promptless one was unspawnable.
   */
  it("spawns a named worktree with no prompt at all", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      // agent -> destination, walking backwards to the last visible field.
      setup.mockInput.pressTab({ shift: true });
      await setup.renderOnce();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("rescue");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();

      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.worktree).toEqual({ name: "rescue" });
      expect(spawns[0]?.prompt).toBeUndefined();
    } finally {
      restoreExit();
      restore();
    }
  });

  /**
   * The keys the name field has to own. `2` would otherwise pick a
   * destination and `j` would move an option, so a name could not contain
   * either — exactly the guarantee the prompt field already carries.
   */
  it("lets the name contain the option keys", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressTab({ shift: true });
      await setup.renderOnce();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("fix2j");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();

      expect(spawns[0]?.worktree).toEqual({ name: "fix2j" });
      // Nothing leaked into the fields those keys belong to.
      expect(spawns[0]?.split).toBe(false);
    } finally {
      restoreExit();
      restore();
    }
  });

  /**
   * With neither a name nor a prompt to derive one from there is nothing to
   * create. It refuses locally rather than posting: the daemon's own refusal
   * advises passing a name explicitly, which was CLI advice back when this
   * dialog had no field to act on it with.
   */
  it("refuses a worktree with no derivable name instead of posting", async () => {
    const { spawns, restore } = withDaemon();
    // Spied even though this path must not spawn: a regression here would
    // otherwise exit the runner on success and read as a silent pass.
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      // agent -> destination, walking backwards to the last field.
      setup.mockInput.pressTab({ shift: true });
      await setup.renderOnce();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      expect(spawns).toHaveLength(0);
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Name the worktree, or type a prompt");
      // Fixable in place, so the dialog stays up with the draft intact.
      expect(frame).toContain("New session");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("refuses a worktree when a non-Latin prompt derives no name", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      // Every character is stripped by the slug rules, so this is as nameless
      // as an empty prompt while looking nothing like one.
      await setup.mockInput.typeText("修复侧边栏");
      setup.mockInput.pressTab();
      await setup.renderOnce();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      expect(spawns).toHaveLength(0);
      expect(setup.captureCharFrame()).toContain(
        "Name the worktree, or type a prompt",
      );
    } finally {
      restoreExit();
      restore();
    }
  });

  /**
   * A derived name can come back numbered: the daemon appends `-2` rather
   * than joining a worktree that already answers to the slug. The toast says
   * where the agent actually landed, so it has to read the RESPONSE, not the
   * name the row previewed.
   */
  it("names the worktree the daemon reports, not the one it previewed", async () => {
    const { restore } = withDaemon({
      spawnBody: {
        success: true,
        paneId: "%99",
        worktree: { name: "fix-bug-2", path: "/code/myapp/.wt/fix-bug-2" },
      },
    });
    try {
      // The sidebar spawns without leaving, so it is the surface that has a
      // toast to show at all.
      await openDialog({ sidebar: true, persistent: true });
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("fix bug");
      await setup.renderOnce();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame).toContain("fix-bug-2");
    } finally {
      restore();
    }
  });

  it("sends no worktree field when the destination is this checkout", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressEnter();
      await settle();

      expect(spawns[0]?.worktree).toBeUndefined();
    } finally {
      restoreExit();
      restore();
    }
  });

  it("shift-tab walks the fields backwards", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      // agent -> destination -> prompt -> placement, then pick the stacked
      // split. `destination` is last in the field order, so walking backwards
      // from `agent` reaches it first.
      setup.mockInput.pressTab({ shift: true });
      await setup.renderOnce();
      setup.mockInput.pressTab({ shift: true });
      await setup.renderOnce();
      setup.mockInput.pressTab({ shift: true });
      await setup.renderOnce();
      setup.mockInput.pressKey("3");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toMatch(/Split down\s+▾/);
      setup.mockInput.pressEnter();
      await settle();
      expect(spawns[0]?.split).toBe("v");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("sends a typed prompt, and lets it contain the option keys", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("j3k");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      expect(spawns[0]?.prompt).toBe("j3k");
      // The keys reached the input, not the agent/placement fields.
      expect(spawns[0]?.agent).toBe("claude");
      expect(spawns[0]?.split).toBe(false);
    } finally {
      restoreExit();
      restore();
    }
  });

  it("spawns with the derived cwd and the launch pane, then exits the picker", async () => {
    const { spawns, restore } = withDaemon();
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressEnter();
      await settle();
      expect(spawns).toHaveLength(1);
      expect(spawns[0]).toMatchObject({
        agent: "claude",
        cwd: "/code/myapp",
        split: false,
        // callerPane, not target: an explicit target renumbers windows.
        callerPane: "%7",
        detach: false,
      });
      expect(exitSpy).toHaveBeenCalled();
    } finally {
      restoreExit();
      restore();
    }
  });

  it("sidebar spawns detached and stays open", async () => {
    const { spawns, restore } = withDaemon();
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await openDialog({ sidebar: true });
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(spawns[0]?.detach).toBe(true);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(setup.captureCharFrame()).toContain("Spawned Claude");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("does not spawn twice when Enter is pressed twice", async () => {
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressEnter();
      setup.mockInput.pressEnter();
      await settle();
      expect(spawns).toHaveLength(1);
    } finally {
      restoreExit();
      restore();
    }
  });

  it("does not spawn twice when Enter lands while the agent is being remembered", async () => {
    // The spawn is no longer in flight here but the pane already exists, and
    // remembering the agent is a real file read, write and rename. The dialog
    // stays on screen for all of it, so an Enter delivered in that window
    // used to pass both guards and open a second pane. Durable on the sidebar
    // and the persistent picker, where nothing exits to end the race.
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    let release: () => void = () => {};
    uiStateGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await openDialog({ sidebar: true });
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      // Parked mid-write: one pane exists, the dialog is still up.
      expect(spawns).toHaveLength(1);
      expect(uiStateWrites).toContainEqual({ lastSpawnAgent: "claude" });
      expect(setup.captureCharFrame()).toContain("New session");

      setup.mockInput.pressEnter();
      await settle();
      expect(spawns).toHaveLength(1);

      release();
      await settle();
      await setup.renderOnce();
      expect(spawns).toHaveLength(1);
      expect(setup.captureCharFrame()).not.toContain("New session");
    } finally {
      release();
      restoreExit();
      restore();
    }
  });

  it("refuses a prompt for an agent that cannot take one", async () => {
    const { spawns, restore } = withDaemon();
    try {
      await openDialog();
      setup.mockInput.pressKey("3"); // pi: supportsPrompt false
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("hi");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(spawns).toHaveLength(0);
      expect(setup.captureCharFrame()).toContain("can't start with a prompt");
    } finally {
      restore();
    }
  });

  it("keeps the dialog open and toasts when the daemon rejects the spawn", async () => {
    const { restore } = withDaemon({
      spawnStatus: 400,
      spawnBody: { error: "Directory does not exist: /code/myapp" },
    });
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      // The toast wraps, so compare with the box drawing and spacing gone.
      const frame = setup.captureCharFrame();
      expect(squish(frame)).toContain("Spawnfailed:Directorydoesnotexist");
      expect(frame).toContain("New session");
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      restore();
    }
  });

  it("explains a 404 as a stale daemon rather than showing HTTP 404", async () => {
    // A daemon predating GET /agents simply doesn't route it. The daemon is
    // machine-wide and long-lived, so this is the likeliest failure right
    // after an upgrade, and a bare status code just reads as broken.
    const { restore } = withDaemon({ agentsStatus: 404, agents: {} });
    try {
      await openDialog();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain(squish(STALE_DAEMON_HINT));
      expect(frame).not.toContain("HTTP404");
    } finally {
      restore();
    }
  });

  it("reports the daemon's error when the agent list cannot be resolved", async () => {
    const { restore } = withDaemon({
      agentsStatus: 500,
      agents: { error: "Failed to resolve agents: bad regex" },
    });
    try {
      await openDialog();
      expect(setup.captureCharFrame()).toContain("bad regex");
    } finally {
      restore();
    }
  });

  it("refuses to spawn onto a different tmux server", async () => {
    // withDaemon answers socketPath:null, which leaves the guard fail-open,
    // so the refusal needs a socket that provably isn't ours.
    const spawns: unknown[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: "/tmp/some-other-server/default" });
      }
      if (href.endsWith("/agents")) return Response.json({ agents: AGENTS });
      if (href.endsWith("/spawn")) {
        spawns.push(init?.body);
        return Response.json({ success: true, paneId: "%99" });
      }
      return Response.json({});
    }) as unknown as typeof fetch;
    const restoreTmux = withOurTmux("/tmp/our-server/default");
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      expect(spawns).toHaveLength(0);
      expect(exitSpy).not.toHaveBeenCalled();
      // The toast wraps at this width, so compare with spacing removed.
      expect(squish(setup.captureCharFrame())).toContain(
        squish("Target pane is on a different tmux server"),
      );
    } finally {
      restoreExit();
      restoreTmux();
      globalThis.fetch = originalFetch;
    }
  });

  it("surfaces a rejected agents fetch and retries on the next open", async () => {
    // The daemon dying mid-session rejects rather than answering, and the
    // dialog must not stay permanently empty once it comes back.
    let failNext = true;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: null });
      }
      if (href.endsWith("/agents")) {
        if (failNext) throw new Error("connection refused");
        return Response.json({ agents: AGENTS });
      }
      return Response.json({});
    }) as unknown as typeof fetch;
    try {
      await openDialog();
      expect(setup.captureCharFrame()).toContain("connection refused");

      // Close, bring the daemon back, reopen: the list is fetched again.
      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      failNext = false;
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toMatch(/Claude\s+▾/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("surfaces a rejected spawn and keeps the dialog open", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: null });
      }
      if (href.endsWith("/agents")) return Response.json({ agents: AGENTS });
      if (href.endsWith("/spawn")) throw new Error("socket hang up");
      return Response.json({});
    }) as unknown as typeof fetch;
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(squish(frame)).toContain("Spawnfailed:sockethangup");
      expect(frame).toContain("New session");
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restoreExit();
      globalThis.fetch = originalFetch;
    }
  });

  it("records the spawned agent before the picker exits", async () => {
    // The one-shot picker calls process.exit the instant the spawn lands,
    // so the write has to be awaited first; a queued one never reaches
    // disk. Ordering IS the assertion, so both events share one channel.
    const { restore } = withDaemon();
    const originalExit = process.exit;
    process.exit = (() => {
      uiStateWrites.push("exit");
    }) as never;
    try {
      await openDialog();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      expect(uiStateWrites).toEqual([{ lastSpawnAgent: "codex" }, "exit"]);
    } finally {
      process.exit = originalExit;
      restore();
    }
  });

  it("still spawns when remembering the agent fails", async () => {
    // The pane already exists by then. Reporting a state-write failure as
    // "Spawn failed" makes the user press Enter again and get a SECOND
    // pane, which is strictly worse than forgetting the agent.
    const { spawns, restore } = withDaemon();
    const { exitSpy, restore: restoreExit } = withExitSpy();
    const originalSet = uiStateWrites.push;
    uiStateWrites.push = () => {
      throw new Error("EACCES: permission denied, open 'state.json'");
    };
    try {
      await openDialog();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      expect(spawns).toHaveLength(1);
      expect(exitSpy).toHaveBeenCalled();
      expect(setup.captureCharFrame()).not.toContain("Spawn failed");
    } finally {
      uiStateWrites.push = originalSet;
      restoreExit();
      restore();
    }
  });

  it("resolves the launch pane per spawn, not once at mount", async () => {
    // A cached pane goes stale: a sidebar records its neighbour at startup,
    // the neighbour is closed later, and every spawn then 400s forever.
    const { spawns, restore } = withDaemon();
    const { restore: restoreExit } = withExitSpy();
    resolveLaunchPaneSpy.mockClear();
    try {
      await openDialog();
      expect(resolveLaunchPaneSpy).not.toHaveBeenCalled();

      resolveLaunchPaneSpy.mockImplementation(async () => "%42");
      setup.mockInput.pressEnter();
      await settle();
      expect(resolveLaunchPaneSpy).toHaveBeenCalled();
      expect(spawns[0]?.callerPane).toBe("%42");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("refuses to open over a session with no working directory", async () => {
    const { restore } = withDaemon();
    try {
      await renderApp(120, 24, { groupBy: "none" });
      sseCallbacks!.onInit([session({ cwd: "", paneCwd: null })], null);
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame).not.toContain("New session");
      expect(squish(frame)).toContain(squish("no working directory"));
    } finally {
      restore();
    }
  });

  it("leaves Shift+N unclaimed", async () => {
    const { restore } = withDaemon();
    try {
      await renderApp(120, 24, { groupBy: "none" });
      sseCallbacks!.onInit([session()], null);
      await setup.renderOnce();
      setup.mockInput.pressKey("n", { shift: true });
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("New session");
    } finally {
      restore();
    }
  });

  it("refetches the agent list on every open", async () => {
    // A long-lived sidebar must notice an agent installed since it started.
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: null });
      }
      if (href.endsWith("/agents")) {
        calls += 1;
        return Response.json({
          agents: calls === 1 ? [AGENTS[0]] : AGENTS,
        });
      }
      return Response.json({});
    }) as unknown as typeof fetch;
    try {
      await openDialog();
      expect(calls).toBe(1);
      expect(setup.captureCharFrame()).not.toContain("Codex");

      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();

      expect(calls).toBe(2);
      // The newcomer is visible where the list now lives: in the dropdown.
      setup.mockInput.pressKey(" ");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Codex");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("offers New session on a session row's context menu", async () => {
    const { restore } = withDaemon();
    try {
      await renderApp(120, 24, { groupBy: "none" });
      sseCallbacks!.onInit([session()], null);
      await setup.renderOnce();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("New session");
    } finally {
      restore();
    }
  });

  it("ignores a row click while the dialog is open", async () => {
    // The dialog is centered and ~10 rows tall, so rows stay visible above
    // and below it. Before the modal guard covered this dialog, a click on
    // one ran activateItem -> selectPane -> process.exit(0): the one-shot
    // picker quit and threw away a half-filled dialog, prompt and all.
    const { restore } = withDaemon();
    const { exitSpy, restore: restoreExit } = withExitSpy();
    try {
      await openDialog();
      await setup.mockMouse.click(5, 1);
      await setup.renderOnce();

      expect(exitSpy).not.toHaveBeenCalled();
      expect(switchToPaneSpy).not.toHaveBeenCalled();
      // The draft survives the click.
      expect(setup.captureCharFrame()).toContain("New session");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("ignores a row right-click while the dialog is open", async () => {
    // A context menu opened underneath would be unreachable: the dialog's
    // key branch runs before the context-menu branch, so nothing could
    // dismiss the menu from the keyboard.
    const { restore } = withDaemon();
    try {
      await openDialog();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame).toContain("New session");
      // Menu-only labels, since the dialog's own title is now the same words
      // the menu item carries: "New session" no longer tells them apart.
      expect(frame).not.toContain("Attach");
      expect(frame).not.toContain("Restart");
    } finally {
      restore();
    }
  });

  /** Right-click the group header on row 1 and click its "New session"
   *  item, located by label so a menu reshuffle can't fire a different
   *  action. Returns the frame with the dialog open. */
  async function openGroupMenuNewSession(): Promise<string> {
    await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
    await setup.renderOnce();
    const menuRow = setup
      .captureCharFrame()
      .split("\n")
      .findIndex((line) => line.includes("New session"));
    expect(menuRow).toBeGreaterThan(0);
    await setup.mockMouse.click(7, menuRow, MouseButtons.LEFT);
    await settle();
    await setup.renderOnce();
    return setup.captureCharFrame();
  }

  it("gives the same directory for a group whether opened by key or by mouse", async () => {
    // Grouped by tmux session, a header's members can span unrelated repos,
    // so the first member's cwd is an arbitrary pick and the picker's own
    // directory is the defensible answer. The key path already gated on that;
    // the menu path took the first member unconditionally, so the same header
    // answered differently depending on how it was opened.
    const { restore } = withDaemon();
    const originalPwd = process.env.CCMUX_CALLER_PWD;
    process.env.CCMUX_CALLER_PWD = "/where/the/picker/ran";
    const grouped = [
      session({ id: "s1", cwd: "/code/other-repo", tmuxTarget: "dev:1.0" }),
      session({ id: "s2", cwd: "/code/myapp", tmuxTarget: "dev:2.0" }),
    ];
    try {
      await renderApp(120, 24, { groupBy: "session" });
      sseCallbacks!.onInit(grouped, null);
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();
      const byKey = setup.captureCharFrame();
      expect(byKey).toContain("/where/the/picker/ran");

      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();

      const byMouse = await openGroupMenuNewSession();
      expect(byMouse).toContain("New session");
      expect(byMouse).toContain("/where/the/picker/ran");
      expect(byMouse).not.toContain("/code/other-repo");
    } finally {
      if (originalPwd === undefined) delete process.env.CCMUX_CALLER_PWD;
      else process.env.CCMUX_CALLER_PWD = originalPwd;
      restore();
    }
  });

  it("uses the repo root for a project group, not a member's worktree", async () => {
    // A project group is repo-level: it holds the main checkout AND every
    // worktree of it, and members are sorted by status then activity. Taking
    // members[0] made the directory a sibling worktree that changes between
    // two opens; the repo root is the one directory the whole group agrees on.
    const { restore } = withDaemon();
    const worktree = session({
      id: "s1",
      cwd: "/code/myapp/.claude/worktrees/feature",
      project: "myapp",
      isWorktree: true,
      mainRepoRoot: "/code/myapp",
    });
    const checkout = session({
      id: "s2",
      cwd: "/code/myapp",
      project: "myapp",
      mainRepoRoot: "/code/myapp",
    });
    try {
      await renderApp(120, 24, { groupBy: "project" });
      sseCallbacks!.onInit([worktree, checkout], null);
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();
      const byKey = setup.captureCharFrame();
      expect(byKey).toContain("/code/myapp");
      expect(byKey).not.toContain("worktrees/feature");

      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();

      const byMouse = await openGroupMenuNewSession();
      expect(byMouse).toContain("/code/myapp");
      expect(byMouse).not.toContain("worktrees/feature");
    } finally {
      restore();
    }
  });

  it("keeps a member's directory when the group's members disagree on the repo", async () => {
    // The project group key is a repo NAME, not a path, so ~/work/api and
    // ~/oss/api land in ONE group. Taking whichever member happened to carry a
    // mainRepoRoot answered with one of two unrelated repositories depending on
    // the status sort, so a disagreement falls back to the member's own cwd.
    const { restore } = withDaemon();
    const first = session({
      id: "s1",
      cwd: "/code/work/api/src",
      project: "api",
      mainRepoRoot: "/code/work/api",
    });
    const second = session({
      id: "s2",
      cwd: "/code/oss/api/src",
      project: "api",
      mainRepoRoot: "/code/oss/api",
    });
    try {
      await renderApp(120, 24, { groupBy: "project" });
      sseCallbacks!.onInit([first, second], null);
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();

      // The member's own cwd, not either repo root. Spelled out with the
      // field label so a row behind the dialog cannot satisfy it.
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Directory   /code/work/api/src");
      expect(frame).not.toContain("Directory   /code/oss/api");
    } finally {
      restore();
    }
  });

  it("never answers with the home directory for a project group", async () => {
    // A literal ~/.git dotfiles repo resolves every member's mainRepoRoot to
    // $HOME while the group stands for one subdirectory of it, so agreeing on
    // $HOME is agreement on the wrong directory: a new session would start at
    // the top of the user's home.
    const { restore } = withDaemon();
    const home = realpathSync(homedir());
    const inHome = session({
      id: "s1",
      cwd: join(home, "dotfiles-notes"),
      project: "dotfiles-notes",
      mainRepoRoot: home,
    });
    try {
      await renderApp(120, 24, { groupBy: "project" });
      sseCallbacks!.onInit([inHome], null);
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();

      // Labelled, so the session row behind the dialog cannot satisfy it.
      expect(setup.captureCharFrame()).toContain(
        "Directory   ~/dotfiles-notes",
      );
    } finally {
      restore();
    }
  });

  it("offers New session on a group header's context menu", async () => {
    const { restore } = withDaemon();
    try {
      await renderApp(120, 24, { groupBy: "project" });
      sseCallbacks!.onInit([session()], null);
      await setup.renderOnce();
      // Row 1 is the group header under the default grouping.
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("New session");
    } finally {
      restore();
    }
  });
});

describe("App move-changes menu gate", () => {
  /**
   * The gate is lazy: the dirty answer arrives AFTER the menu is on screen.
   * These pin the two properties that makes that safe — the item is absent
   * until the answer lands, and nothing above it moves when it does.
   */
  function captureDirty(
    answer: { dirty: boolean } | "never" | "error" = { dirty: true },
  ) {
    const asked: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/dirty")) {
        asked.push(href);
        if (answer === "never")
          return new Promise(() => {}) as Promise<Response>;
        if (answer === "error") return { ok: false, status: 500 } as Response;
        return { ok: true, json: async () => answer } as Response;
      }
      if (href.includes("/server-info")) {
        return {
          ok: true,
          json: async () => ({ socketPath: null }),
        } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    return { asked, restore: () => (globalThis.fetch = original) };
  }

  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  async function openMenuOnRow() {
    await renderApp(120, 24, { groupBy: "none", persistent: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          tmuxPane: "%1",
        }),
      ],
      null,
    );
    await setup.renderOnce();
    await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
    await setup.renderOnce();
  }

  /** Rows of the open menu, by the labels visible in the frame. */
  function menuRows(): { label: string; row: number }[] {
    const labels = [
      "Attach",
      "New session",
      "Review diff",
      "Copy",
      "Move changes",
      "Restart",
      "Kill",
    ];
    return setup
      .captureCharFrame()
      .split("\n")
      .flatMap((line, row) => {
        const label = labels.find((l) => line.includes(l));
        return label ? [{ label, row }] : [];
      });
  }

  /** The menu box's own top border row. */
  const menuTop = () =>
    setup
      .captureCharFrame()
      .split("\n")
      .findIndex((line) => line.includes("┌"));

  /** Hold the dirty answer open so the "before" frame is genuinely without
   *  the item; a mock that resolves immediately settles during the render
   *  await and the test proves nothing. */
  function heldDirty() {
    let release!: (r: Response) => void;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes("/dirty")) {
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;
    return {
      land: () =>
        release({ ok: true, json: async () => ({ dirty: true }) } as Response),
      restore: () => (globalThis.fetch = original),
    };
  }

  it("asks the daemon only when the menu opens", async () => {
    const { asked, restore } = captureDirty();
    try {
      await openMenuOnRow();
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("/sessions/s1/dirty");
    } finally {
      restore();
    }
  });

  it("never asks about a paneless background row", async () => {
    // Its menu has no "Move changes" item to gate (see `sessionMenuItems`),
    // so the question is a `git status -uall` on the daemon whose answer is
    // discarded either way.
    const { asked, restore } = captureDirty();
    try {
      await renderApp(120, 24, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "bg1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: null,
            trackingMode: "background",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      // Anchored on the menu having actually opened, so this can't pass by
      // the right-click landing nowhere.
      expect(setup.captureCharFrame()).toContain("Attach agent");
      expect(asked).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("shows the item once the answer says dirty", async () => {
    const { restore } = captureDirty({ dirty: true });
    try {
      await openMenuOnRow();
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Move changes");
    } finally {
      restore();
    }
  });

  it("keeps the item hidden for a clean checkout", async () => {
    const { restore } = captureDirty({ dirty: false });
    try {
      await openMenuOnRow();
      await settle();
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      // Anchored, so this can't pass by the menu never opening.
      expect(frame).toContain("Attach");
      expect(frame).not.toContain("Move changes");
    } finally {
      restore();
    }
  });

  it("shows no placeholder while the answer is outstanding", async () => {
    // Deliberately no "checking…" row: the menu never displays something
    // that isn't actionable.
    const { restore } = captureDirty("never");
    try {
      await openMenuOnRow();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Attach");
      expect(frame).not.toContain("Move changes");
    } finally {
      restore();
    }
  });

  it("keeps the item hidden when the daemon errors", async () => {
    const { restore } = captureDirty("error");
    try {
      await openMenuOnRow();
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("Move changes");
    } finally {
      restore();
    }
  });

  it("does not move the rows above it when the item lands", async () => {
    // The item used to be appended LAST so that nothing could move at all.
    // It sits above Restart and Kill now (destructive actions belong at the
    // bottom), so those two do shift down by exactly the row it takes, and
    // this pins what is still guaranteed: the menu box does not move, and
    // neither does anything above the insertion point.
    //
    // No item has been hovered in this test, so the menu is still allowed to
    // react. Once a pointer enters a row, ContextMenu freezes the item list;
    // the keyboard path stays reactive because its highlight is an item id
    // (see the next two tests).
    const dirty = heldDirty();
    try {
      await openMenuOnRow();
      const top = menuTop();
      const before = menuRows();
      expect(before.length).toBeGreaterThan(2);
      expect(before.some((r) => r.label === "Move changes")).toBe(false);

      dirty.land();
      await settle();
      await setup.renderOnce();
      const after = menuRows();
      expect(after.some((r) => r.label === "Move changes")).toBe(true);
      expect(menuTop()).toBe(top);

      const inserted = after.find((r) => r.label === "Move changes")!.row;
      for (const row of before) {
        const now = after.find((r) => r.label === row.label);
        const expected = row.row < inserted ? row.row : row.row + 1;
        expect(`${row.label}@${now?.row}`).toBe(`${row.label}@${expected}`);
      }
    } finally {
      dirty.restore();
    }
  });

  it("keeps the action under the pointer fixed when the item lands", async () => {
    const dirty = heldDirty();
    try {
      await openMenuOnRow();
      const restart = menuRows().find((row) => row.label === "Restart")!;

      // Begin aiming at Restart before the dirty answer inserts its row above
      // it. From this point on, the pointer's screen coordinates are a user
      // choice and the rendered item list must not move underneath them.
      await setup.mockMouse.moveTo(7, restart.row);
      await setup.renderOnce();

      dirty.land();
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("Move changes");
      expect(menuRows().find((row) => row.label === "Restart")?.row).toBe(
        restart.row,
      );

      await setup.mockMouse.click(7, restart.row, MouseButtons.LEFT);
      await settle();
      await setup.renderOnce();
      expect(squish(setup.captureCharFrame())).toContain("RestartSession?");
    } finally {
      dirty.restore();
    }
  });

  it("drops a hovered row's snapshot when right-click opens another menu", async () => {
    const { restore } = captureDirty("never");
    try {
      await renderApp(120, 30, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        Array.from({ length: 12 }, (_, index) =>
          mockEnrichedSession({
            id: `s${index}`,
            project: `p${index}`,
            cwd: `/code/p${index}`,
            tmuxPane: index === 11 ? null : `%${index}`,
            trackingMode: index === 11 ? "background" : "pane",
          }),
        ),
        null,
      );
      await setup.renderOnce();

      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      const restart = menuRows().find((row) => row.label === "Restart")!;
      await setup.mockMouse.moveTo(7, restart.row);
      await setup.renderOnce();

      // The twelfth row is below the first menu, so this reaches the list and
      // replaces the still-mounted ContextMenu without dismissing it first.
      await setup.mockMouse.click(5, 12, MouseButtons.RIGHT);
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame).toContain("Attach agent");
      expect(frame).toContain("Open agent view");
      expect(frame).not.toContain("Restart");
    } finally {
      restore();
    }
  });

  it("returns a pointer-frozen menu to its live items for keyboard input", async () => {
    const dirty = heldDirty();
    try {
      await openMenuOnRow();
      const restart = menuRows().find((row) => row.label === "Restart")!;

      // Freeze the pointer's list, then leave it before the async item lands.
      await setup.mockMouse.moveTo(7, restart.row);
      await setup.renderOnce();
      await setup.mockMouse.moveTo(0, 0);
      await setup.renderOnce();
      dirty.land();
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("Move changes");

      // The first keyboard move takes ownership and must reveal the live list
      // that App is navigating. Four more steps land on Move changes.
      setup.mockInput.pressKey("j");
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Move changes");
      for (const _ of [0, 1, 2, 3]) {
        setup.mockInput.pressKey("j");
        await setup.renderOnce();
      }
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(squish(setup.captureCharFrame())).toContain(
        "Movechangestoworktree",
      );
    } finally {
      dirty.restore();
    }
  });

  it("keeps the highlight on its own item when the item lands", async () => {
    // The hazard the id-keyed highlight exists for. Restart sits directly
    // below where "Move changes" is inserted, so by row number the highlight
    // would end up on the new item and Enter would run a move the user never
    // chose — on a checkout they were about to restart.
    const dirty = heldDirty();
    try {
      await renderApp(120, 24, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      // Through the keyboard, which is the path that remembers a highlight.
      setup.mockInput.pressKey("m");
      await settle();
      await setup.renderOnce();
      // Attach -> New session -> Review diff -> Copy -> Restart. (No Fork:
      // the row is not forkable here.)
      for (const _ of [0, 1, 2, 3]) {
        setup.mockInput.pressKey("j");
        await setup.renderOnce();
      }

      dirty.land();
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Move changes");

      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      // Restart's confirmation, not the move dialog.
      expect(frame).toContain("RestartSession?");
      expect(frame).not.toContain("Movechangestoworktree");
    } finally {
      dirty.restore();
    }
  });

  it("does not move a bottom-clamped menu when the item lands", async () => {
    // The same invariant as above, at the edge where "append last" stops
    // being enough: clamped against the bottom, a menu that grows has to grow
    // upward, so every row it already drew slides out from under the pointer.
    let release!: (r: Response) => void;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes("/dirty")) {
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    try {
      await renderApp(120, 24, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        Array.from({ length: 20 }, (_, i) =>
          mockEnrichedSession({
            id: `s${i}`,
            project: `p${i}`,
            cwd: `/code/p${i}`,
            tmuxPane: `%${i}`,
          }),
        ),
        null,
      );
      await setup.renderOnce();
      // A row low enough that the menu cannot fit below it.
      await setup.mockMouse.click(5, 19, MouseButtons.RIGHT);
      await setup.renderOnce();
      const topBefore = setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("┌"));
      expect(topBefore).toBeGreaterThan(0);
      const before = menuRows();

      release({ ok: true, json: async () => ({ dirty: true }) } as Response);
      await settle();
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Move changes");
      expect(frame.split("\n").findIndex((line) => line.includes("┌"))).toBe(
        topBefore,
      );
      // The box held still, so everything above the insertion did too; the
      // two rows below it move down by the one row it takes.
      const after = menuRows();
      const inserted = after.find((r) => r.label === "Move changes")!.row;
      for (const row of before) {
        const moved = after.find((r) => r.label === row.label);
        const expected = row.row < inserted ? row.row : row.row + 1;
        expect(`${row.label}@${moved?.row}`).toBe(`${row.label}@${expected}`);
      }
    } finally {
      globalThis.fetch = original;
    }
  });

  it("ignores a dirty answer from an earlier opening of the same row", async () => {
    const releases: Array<(response: Response) => void> = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes("/dirty")) {
        return new Promise<Response>((resolve) => releases.push(resolve));
      }
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    try {
      await openMenuOnRow();
      expect(releases).toHaveLength(1);

      // `m` closes the pointer-opened menu, then opens the same row again.
      // Both requests therefore carry the same session id; only the menu's
      // opening generation can tell their answers apart.
      setup.mockInput.pressKey("m");
      await setup.renderOnce();
      setup.mockInput.pressKey("m");
      await setup.renderOnce();
      expect(releases).toHaveLength(2);

      releases[1]!({
        ok: true,
        json: async () => ({ dirty: true }),
      } as Response);
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Move changes");

      // The first opening's older, contradictory answer must not overwrite
      // the result belonging to the menu that is actually on screen.
      releases[0]!({
        ok: true,
        json: async () => ({ dirty: false }),
      } as Response);
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Move changes");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("never gates one row's menu with another row's answer", async () => {
    // A slow answer for a dismissed menu must not resurrect the item
    // somewhere else.
    //
    // Belt and braces, honestly: mutating the guard it is aimed at does not
    // make this fail, because the second menu's own (clean) answer already
    // hides the item by the time the first one lands. Kept anyway — it pins
    // the OBSERVABLE contract, and a future ordering change is exactly the
    // sort of thing that would make it start earning its keep.
    let resolveFirst!: (r: Response) => void;
    const original = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/dirty")) {
        asked.push(href);
        if (asked.length === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return { ok: true, json: async () => ({ dirty: false }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    try {
      await renderApp(120, 24, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "a",
            cwd: "/a",
            tmuxPane: "%1",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "b",
            cwd: "/b",
            tmuxPane: "%2",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      // Open on the first row, then dismiss and open on the second.
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      deliverEscape(setup.renderer);
      await setup.renderOnce();
      await setup.mockMouse.click(5, 2, MouseButtons.RIGHT);
      await setup.renderOnce();

      // The first row's answer arrives late, and says dirty.
      resolveFirst({
        ok: true,
        json: async () => ({ dirty: true }),
      } as Response);
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("Move changes");
    } finally {
      globalThis.fetch = original;
    }
  });

  /**
   * The item's whole job: hand the dialog a request that already knows it is
   * a move. Driven from the click rather than the store so the prefill, the
   * dialog and the POST are checked as one path.
   */
  describe("the dialog it opens", () => {
    type SpawnBody = {
      cwd?: string;
      prompt?: string;
      worktree?: { withChanges?: boolean; untracked?: string; name?: string };
    };

    function withMoveDaemon() {
      const spawns: SpawnBody[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const href = String(url);
        if (href.includes("/dirty")) {
          return { ok: true, json: async () => ({ dirty: true }) } as Response;
        }
        if (href.includes("/server-info")) {
          return Response.json({ socketPath: null });
        }
        if (href.endsWith("/agents")) {
          return Response.json({
            agents: [
              {
                name: "claude",
                displayName: "Claude",
                shortCode: "CC",
                supportsPrompt: true,
              },
            ],
          });
        }
        if (href.endsWith("/spawn")) {
          spawns.push(JSON.parse(String(init?.body ?? "{}")) as SpawnBody);
          return Response.json({ success: true, paneId: "%99" });
        }
        return Response.json({});
      }) as unknown as typeof fetch;
      return { spawns, restore: () => (globalThis.fetch = original) };
    }

    /** Open the row menu, wait for the dirty answer, and click "Move changes". */
    async function clickMoveChanges(): Promise<void> {
      await openMenuOnRow();
      await settle();
      await setup.renderOnce();
      const row = setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("Move changes"));
      expect(row).toBeGreaterThan(0);
      await setup.mockMouse.click(7, row, MouseButtons.LEFT);
      await settle();
      await setup.renderOnce();
    }

    it("opens prefilled for a move, over the row's own checkout", async () => {
      const { restore } = withMoveDaemon();
      try {
        await clickMoveChanges();
        const frame = setup.captureCharFrame();

        expect(frame).toContain("Move changes to worktree");
        expect(frame).toContain("/code/myapp");
        // Locked to a worktree, with the untracked choice this mode adds.
        expect(frame).toContain("Where");
        expect(frame).not.toContain("This checkout");
        expect(frame).toContain("Untracked");
        expect(frame).toMatch(/Move\s+▾/);
      } finally {
        restore();
      }
    });

    it("posts the move with the chosen untracked mode", async () => {
      const { spawns, restore } = withMoveDaemon();
      try {
        await clickMoveChanges();
        // Type a prompt, which is also what names the worktree...
        setup.mockInput.pressTab();
        setup.mockInput.pressTab();
        await setup.renderOnce();
        await setup.mockInput.typeText("fix the flicker");
        await setup.renderOnce();
        // ...tab straight past the locked destination to the name, which the
        // prompt has been naming as it was typed...
        setup.mockInput.pressTab();
        await setup.renderOnce();
        expect(setup.captureCharFrame()).toContain("fix-the-flicker");
        // ...then on to Untracked and pick "leave".
        setup.mockInput.pressTab();
        await setup.renderOnce();
        setup.mockInput.pressKey("3");
        await setup.renderOnce();
        expect(setup.captureCharFrame()).toMatch(/Leave here\s+▾/);

        setup.mockInput.pressEnter();
        await settle();

        expect(spawns).toHaveLength(1);
        expect(spawns[0]?.cwd).toBe("/code/myapp");
        expect(spawns[0]?.prompt).toBe("fix the flicker");
        // Untouched name, so the move goes into a worktree the daemon names
        // and numbers, not into whatever already answers to that slug.
        expect(spawns[0]?.worktree).toEqual({
          withChanges: true,
          untracked: "leave",
        });
      } finally {
        restore();
      }
    });

    /**
     * The destination is locked but the name is not, which is the reason the
     * move routes through the dialog rather than happening on the click.
     */
    it("posts the move under a name typed into the dialog", async () => {
      const { spawns, restore } = withMoveDaemon();
      try {
        await clickMoveChanges();
        // agent -> placement -> prompt -> name, past the locked destination.
        setup.mockInput.pressTab();
        setup.mockInput.pressTab();
        setup.mockInput.pressTab();
        await setup.renderOnce();
        await setup.mockInput.typeText("Rescue Work");
        await setup.renderOnce();
        setup.mockInput.pressEnter();
        await settle();

        expect(spawns).toHaveLength(1);
        expect(spawns[0]?.worktree).toEqual({
          name: "rescue-work",
          withChanges: true,
          untracked: "move",
        });
        // No prompt was typed, and the move no longer needs one to be named.
        expect(spawns[0]?.prompt).toBeUndefined();
      } finally {
        restore();
      }
    });

    it("sends no move on an ordinary new session", async () => {
      // The same dialog, opened by `n`: the flag is what makes it a move, and
      // nothing about the mode may leak into the request that did not ask.
      const { spawns, restore } = withMoveDaemon();
      try {
        await renderApp(120, 24, { groupBy: "none", persistent: true });
        sseCallbacks!.onInit(
          [
            mockEnrichedSession({
              id: "s1",
              project: "myapp",
              cwd: "/code/myapp",
              tmuxPane: "%1",
            }),
          ],
          null,
        );
        await setup.renderOnce();
        setup.mockInput.pressKey("n");
        await settle();
        await setup.renderOnce();
        expect(setup.captureCharFrame()).toContain("New session");
        setup.mockInput.pressEnter();
        await settle();

        expect(spawns).toHaveLength(1);
        expect(spawns[0]?.worktree).toBeUndefined();
      } finally {
        restore();
      }
    });
  });
});

/**
 * What the picker says once the move has actually run.
 *
 * The move is the one spawn that can leave the user owning state they did not
 * have before — work parked in a stash, a redundant entry to drop, a
 * staged/unstaged split to rebuild — so these pin WHICH of those get a message
 * that waits to be acknowledged and which stay a toast.
 */
describe("App move-changes reporting", () => {
  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  /** Bodies the dialog posted, in order, since the last daemon stub. */
  const spawnBodies: {
    split?: unknown;
    worktree?: Record<string, unknown>;
  }[] = [];

  /** A daemon that offers the move and answers `/spawn` with `spawn()`. */
  function withMoveDaemon(spawn: () => Response) {
    const original = globalThis.fetch;
    spawnBodies.length = 0;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/dirty")) {
        return Response.json({ repo: true, dirty: true });
      }
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: null });
      }
      if (href.endsWith("/agents")) {
        return Response.json({
          agents: [
            {
              name: "claude",
              displayName: "Claude",
              shortCode: "CC",
              supportsPrompt: true,
            },
          ],
        });
      }
      if (href.endsWith("/spawn")) {
        spawnBodies.push(
          JSON.parse(
            String(init?.body ?? "{}"),
          ) as (typeof spawnBodies)[number],
        );
        return spawn();
      }
      return Response.json({});
    }) as unknown as typeof fetch;
    return { restore: () => (globalThis.fetch = original) };
  }

  /** Open the row menu, pick "Move changes", name the worktree, submit. */
  async function submitMove(
    props: Record<string, unknown> = {},
  ): Promise<void> {
    await renderApp(120, 24, {
      groupBy: "none",
      persistent: true,
      ...props,
    });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          tmuxPane: "%1",
        }),
      ],
      null,
    );
    await setup.renderOnce();
    await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
    await settle();
    await setup.renderOnce();
    const row = setup
      .captureCharFrame()
      .split("\n")
      .findIndex((line) => line.includes("Move changes"));
    expect(row).toBeGreaterThan(0);
    await setup.mockMouse.click(7, row, MouseButtons.LEFT);
    await settle();
    await setup.renderOnce();
    // agent -> placement -> prompt -> name, past the locked destination.
    setup.mockInput.pressTab();
    setup.mockInput.pressTab();
    setup.mockInput.pressTab();
    await setup.renderOnce();
    await setup.mockInput.typeText("rescue");
    await setup.renderOnce();
    setup.mockInput.pressEnter();
    await settle();
    await setup.renderOnce();
  }

  /** A landed spawn, with whatever the move reported bolted on. */
  const landed = (move?: Record<string, unknown>) =>
    Response.json({
      success: true,
      paneId: "%99",
      worktree: { name: "rescue" },
      ...(move ? { move } : {}),
    });

  const relocated = {
    moved: 3,
    untracked: { mode: "move", files: ["new.ts"] },
    source: "/code/myapp",
  };

  it("ignores the option keys while the dialog has no room to draw", async () => {
    // Too short for the fields, so the dialog says what it needs instead of
    // drawing them. A number key here would change a choice that is not on
    // screen — worse than doing nothing, because the spawn would carry it.
    const { restore } = withMoveDaemon(() => landed(relocated));
    try {
      await renderApp(80, 6, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      setup.mockInput.pressKey("n");
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Needs 7 rows");

      // "2" is New worktree on the destination row, and "2"/"3" are splits on
      // the placement row. Neither may take effect unseen.
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();

      expect(spawnBodies).toHaveLength(1);
      expect(spawnBodies[0]?.worktree).toBeUndefined();
      expect(spawnBodies[0]?.split).toBe(false);
    } finally {
      restore();
    }
  });

  it("refuses a name with nothing a worktree name can be made of", async () => {
    // The name is a real choice, not a suggestion: with a prompt present, a
    // slug rule that quietly discards what was typed spawns the worktree
    // under a name derived from the prompt instead, which is what a user who
    // typed a name is not asking for.
    const spawns: unknown[] = [];
    const { restore } = withMoveDaemon(() => {
      spawns.push(1);
      return landed(relocated);
    });
    try {
      await renderApp(120, 24, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await settle();
      await setup.renderOnce();
      const row = setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("Move changes"));
      await setup.mockMouse.click(7, row, MouseButtons.LEFT);
      await settle();
      await setup.renderOnce();

      // A prompt to derive a name from, and a name of its own that no slug
      // can be made of.
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("fix the flicker");
      await setup.renderOnce();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("修复!!!");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      expect(spawns).toHaveLength(0);
      const frame = squish(setup.captureCharFrame());
      // The toast wraps, and the taller dialog's title row now sits between
      // its two lines in row order, so each wrapped line is asserted whole
      // rather than the phrase across the break.
      expect(frame).toContain("needslettersor");
      expect(frame).toContain("numbers;clearthefield");
      // Still on the dialog, with the typed name where it was left.
      expect(frame).toContain("Movechangestoworktree");
    } finally {
      restore();
    }
  });

  it("gates on the same directory the move will run in", async () => {
    // A pane that has `cd`ed away moves out of where it IS, and the gate has
    // to answer about that same checkout — otherwise the item is offered (or
    // withheld) on the strength of a `git status` in an unrelated directory.
    // Named explicitly rather than left to the daemon's default so the two
    // cannot drift apart: this client already knows which one it means.
    const asked: string[] = [];
    const spawns: { cwd?: string }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/dirty")) {
        asked.push(href);
        return Response.json({ repo: true, dirty: true });
      }
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: null });
      }
      if (href.endsWith("/agents")) {
        return Response.json({
          agents: [
            {
              name: "claude",
              displayName: "Claude",
              shortCode: "CC",
              supportsPrompt: true,
            },
          ],
        });
      }
      if (href.endsWith("/spawn")) {
        spawns.push(JSON.parse(String(init?.body ?? "{}")) as { cwd?: string });
        return Response.json({ success: true, paneId: "%99" });
      }
      return Response.json({});
    }) as unknown as typeof fetch;

    try {
      await renderApp(120, 24, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            // The agent has cd'ed into a subdirectory since it started.
            paneCwd: "/code/myapp/packages/core",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await settle();
      await setup.renderOnce();

      expect(asked).toHaveLength(1);
      const gated = new URL(asked[0]!).searchParams.get("cwd");
      expect(gated).toBe("/code/myapp/packages/core");

      const row = setup
        .captureCharFrame()
        .split("\n")
        .findIndex((line) => line.includes("Move changes"));
      await setup.mockMouse.click(7, row, MouseButtons.LEFT);
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("rescue");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();

      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.cwd).toBe(gated!);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("summarizes what the move did in the sidebar's toast", async () => {
    // The sidebar spawns without following the pane, so this line is the only
    // account of an operation that emptied the user's checkout.
    const { restore } = withMoveDaemon(() => landed(relocated));
    try {
      await submitMove({ sidebar: true });
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("rescue");
      expect(frame).toContain("moved3files");
      expect(frame).toContain("untrackedmoved");
    } finally {
      restore();
    }
  });

  it("does not let a leftover stash entry expire on a timer", async () => {
    // The move landed, but its own backup could not be dropped. That is a
    // chore the user now owns, and a chore is not a toast.
    const { restore } = withMoveDaemon(() =>
      landed({ ...relocated, leftoverStash: "deadbee1234" }),
    );
    try {
      await submitMove({ sidebar: true });
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("deadbee1234");
      expect(frame).toContain("gitstashdrop");
      expect(frame).toContain("anykeytodismiss");
    } finally {
      restore();
    }
  });

  it("exits the picker into the new pane when the move was clean", async () => {
    // The picker's whole job is to put you in the pane; an acknowledgement
    // step for a move with nothing to acknowledge would be in the way.
    const { exitSpy, restore: restoreExit } = withExitSpy();
    const { restore } = withMoveDaemon(() => landed(relocated));
    try {
      await submitMove({ persistent: false });
      expect(squish(setup.captureCharFrame())).not.toContain("anykeytodismiss");
      expect(exitSpy).toHaveBeenCalled();
    } finally {
      restore();
      restoreExit();
    }
  });

  it("holds the picker's exit until a leftover stash is acknowledged", async () => {
    const { exitSpy, restore: restoreExit } = withExitSpy();
    const { restore } = withMoveDaemon(() =>
      landed({ ...relocated, leftoverStash: "deadbee1234" }),
    );
    try {
      await submitMove({ persistent: false });
      expect(exitSpy).not.toHaveBeenCalled();
      expect(squish(setup.captureCharFrame())).toContain("deadbee1234");

      deliverEscape(setup.renderer);
      await settle();
      expect(exitSpy).toHaveBeenCalled();
    } finally {
      restore();
      restoreExit();
    }
  });

  it("calls out a daemon too old to have moved anything", async () => {
    // The giveaway is a perfectly ordinary 200 with no `move` in it: an older
    // daemon drops the keys it does not know, spawns into an empty worktree,
    // and leaves the work exactly where it was.
    const { exitSpy, restore: restoreExit } = withExitSpy();
    const { restore } = withMoveDaemon(() => landed());
    try {
      await submitMove({ persistent: false });
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("olderbuild");
      expect(frame).toContain("/code/myapp");
      expect(frame).toContain("ccmuxdaemonrestart");
      // Not a silent success: the picker does not vanish into the new pane
      // as if the changes had gone with it.
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restore();
      restoreExit();
    }
  });

  it("holds a refused move's stash recovery on screen until dismissed", async () => {
    // The sha is the only handle on the user's work. A four-second toast that
    // truncates it is the same as not printing it at all.
    const { restore } = withMoveDaemon(() =>
      Response.json(
        {
          error: "Could not apply the changes into the new worktree",
          reason: "apply-failed",
          stashSha: "abc1234def",
          sourceRestored: false,
        },
        { status: 400 },
      ),
    );
    try {
      await submitMove();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("Couldnotapplythechanges");
      expect(frame).toContain("gitstashapplyabc1234def");

      // Dismissed by a keypress, and the dialog it was raised over is still
      // there to correct and retry.
      deliverEscape(setup.renderer);
      await setup.renderOnce();
      const after = squish(setup.captureCharFrame());
      expect(after).not.toContain("gitstashapplyabc1234def");
      expect(after).toContain("Movechangestoworktree");
    } finally {
      restore();
    }
  });

  it("names where the work went when the spawn failed after the move", async () => {
    const { restore } = withMoveDaemon(() =>
      Response.json(
        {
          error:
            "Failed to spawn session: tmux failed (your uncommitted changes were already moved out of /code/myapp to /code/myapp/.claude/worktrees/rescue)",
          move: {
            moved: 3,
            untracked: { mode: "move", files: ["new.ts"] },
            source: "/code/myapp",
            flattenedIndex: true,
          },
        },
        { status: 500 },
      ),
    );
    try {
      await submitMove();
      const frame = squish(setup.captureCharFrame());
      // The accounting, the worktree it landed in, and the staged/unstaged
      // caveat the CLI prints for the same body.
      expect(frame).toContain("Moved3fileschanged");
      expect(frame).toContain("1fileuntrackedmoved");
      expect(frame).toContain(".claude/worktrees/rescue");
      expect(frame).toContain("staged/unstagedsplit");
    } finally {
      restore();
    }
  });

  it("leaves a plain validation refusal a toast, in the daemon's own words", async () => {
    // Nothing happened, so there is nothing to acknowledge: the message is
    // advice for the field the user is still looking at.
    const { restore } = withMoveDaemon(() =>
      Response.json(
        {
          error:
            "Worktree 'rescue' already exists at /code/myapp/.claude/worktrees/rescue; moving changes needs a fresh worktree (pick another name, or leave the name empty to derive one from the prompt).",
          reason: "create-failed",
        },
        { status: 400 },
      ),
    );
    try {
      await submitMove();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("alreadyexists");
      // A toast, not the acknowledgement dialog.
      expect(frame).not.toContain("anykeytodismiss");
    } finally {
      restore();
    }
  });
});

/**
 * A fork's DESTINATION (issue #70): the one Fork item opens the new-session
 * dialog, and the dialog is where the fork is told to continue in the source's
 * own checkout or in a worktree of its own — named, before the conversation is
 * continued in it.
 */
describe("App fork into worktree", () => {
  type ForkBody = {
    fork?: string;
    agent?: string;
    cwd?: string;
    prompt?: string;
    split?: unknown;
    target?: string;
    detach?: boolean;
    worktree?: { name?: string; withChanges?: boolean };
  };

  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  /** Answers everything the menu and the dialog ask on the way to a spawn. */
  function withForkDaemon(
    spawnResponse: () => Response = () =>
      Response.json({ success: true, paneId: "%99" }),
  ) {
    const spawns: ForkBody[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      // Clean, so "Move changes" stays out of the menu and cannot be the
      // item a label search lands on.
      if (href.includes("/dirty")) return Response.json({ dirty: false });
      if (href.includes("/server-info")) {
        return Response.json({ socketPath: null });
      }
      if (href.endsWith("/agents")) {
        return Response.json({
          agents: [
            {
              name: "claude",
              displayName: "Claude",
              shortCode: "CC",
              supportsPrompt: true,
            },
          ],
        });
      }
      if (href.endsWith("/spawn")) {
        spawns.push(JSON.parse(String(init?.body ?? "{}")) as ForkBody);
        return spawnResponse();
      }
      return Response.json({});
    }) as unknown as typeof fetch;
    return { spawns, restore: () => (globalThis.fetch = original) };
  }

  async function openMenu(
    sessionOverrides: Record<string, unknown> = {},
    props: Record<string, unknown> = {},
  ) {
    await renderApp(120, 24, {
      groupBy: "none",
      persistent: true,
      forkableAgents: ["claude"],
      ...props,
    });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          agentType: "claude",
          nativeSessionId: "native-1",
          tmuxPane: "%1",
          mainRepoRoot: "/code/myapp",
          gitBranch: "feat/parking",
          ...sessionOverrides,
        }),
      ],
      null,
    );
    await setup.renderOnce();
    await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
    await settle();
    await setup.renderOnce();
  }

  /** Open the menu and click Fork, by label rather than by row: the menu's
   *  order is deliberately not stable. */
  async function openForkDialog(
    sessionOverrides: Record<string, unknown> = {},
    props: Record<string, unknown> = {},
  ) {
    await openMenu(sessionOverrides, props);
    const row = setup
      .captureCharFrame()
      .split("\n")
      .findIndex((line) => /Fork\s+F/.test(line));
    expect(row).toBeGreaterThan(0);
    await setup.mockMouse.click(7, row, MouseButtons.LEFT);
    await settle();
    await setup.renderOnce();
  }

  /**
   * Open the dialog and move the destination to the worktree: Tab from
   * Placement to Where, then the option key for the second choice. Driven
   * through the real keys rather than a store poke, because the number keys
   * are scoped to the FOCUSED field and that scoping is half the behaviour.
   */
  async function openWorktreeFork(
    sessionOverrides: Record<string, unknown> = {},
    props: Record<string, unknown> = {},
  ) {
    await openForkDialog(sessionOverrides, props);
    setup.mockInput.pressTab();
    await setup.renderOnce();
    setup.mockInput.pressKey("2");
    await setup.renderOnce();
  }

  it("carries one Fork item, not a second one for the worktree", async () => {
    const { restore } = withForkDaemon();
    try {
      await openMenu();
      const lines = setup.captureCharFrame().split("\n");
      expect(lines.findIndex((line) => /Fork\s+F/.test(line))).toBeGreaterThan(
        0,
      );
      // The destination is a row inside the dialog now; two menu items for
      // one action was the thing this replaced.
      expect(lines.filter((line) => line.includes("Fork"))).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("still offers Fork for a row that is not in a git repo", async () => {
    // The worktree needs a repository to hang off; the FORK does not. The
    // item used to be gated on the repo because the only dialog it opened was
    // the worktree one — now the dialog opens with its destination locked.
    const { restore } = withForkDaemon();
    try {
      await openMenu({ mainRepoRoot: null });
      expect(setup.captureCharFrame()).toContain("Fork");
    } finally {
      restore();
    }
  });

  it("locks the destination when the source is not in a git repo", async () => {
    const { spawns, restore } = withForkDaemon();
    try {
      await openForkDialog({ mainRepoRoot: null });
      const whereRow = setup
        .captureCharFrame()
        .split("\n")
        .find((line) => line.includes("Where"));
      expect(whereRow).toContain("This checkout");
      // No list behind it: a row that looks selectable and refuses every key
      // reads as broken.
      expect(whereRow).not.toContain("▾");

      // And the key that would have moved it does nothing.
      setup.mockInput.pressTab();
      await setup.renderOnce();
      setup.mockInput.pressKey("2");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.worktree).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("hides it for a row ccmux cannot fork at all", async () => {
    const { restore } = withForkDaemon();
    try {
      await openMenu({ nativeSessionId: undefined });
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Attach");
      expect(frame).not.toContain("Fork");
    } finally {
      restore();
    }
  });

  it("opens the dialog over the source, in its own checkout", async () => {
    const { spawns, restore } = withForkDaemon();
    try {
      await openForkDialog();
      const frame = setup.captureCharFrame();

      expect(frame).toContain("Fork session");
      // The source session and the checkout it sits in.
      expect(frame).toContain("Source");
      expect(frame).toContain("feat/parking");
      expect(frame).toContain("/code/myapp");
      // Nothing about a worktree until one is asked for: no name is derived
      // for a fork that is staying where it is.
      expect(frame).toContain("This checkout");
      expect(frame).not.toContain("feat-parking-fork");
      // Nothing is sent by opening a dialog.
      expect(spawns).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("previews the derived name once the worktree is the destination", async () => {
    const { spawns, restore } = withForkDaemon();
    try {
      await openWorktreeFork();
      const frame = setup.captureCharFrame();

      expect(frame).toContain("New worktree");
      // The daemon's own <branch>-fork rule, previewed.
      expect(frame).toContain("feat-parking-fork");
      expect(spawns).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it("omits the name entirely when the field was never touched", async () => {
    const { spawns, restore } = withForkDaemon();
    try {
      await openWorktreeFork();
      setup.mockInput.pressEnter();
      await settle();

      expect(spawns).toHaveLength(1);
      expect(spawns[0]).toMatchObject({
        fork: "s1",
        // A split of the CALLER's pane, not the source's: a fork that has left
        // the source's checkout is no longer that pane's sibling.
        split: "h",
        detach: true,
      });
      expect(spawns[0]?.target).toBeUndefined();
      // The worktree is asked for, but NOT named: an untouched row is the
      // derived state, which the daemon numbers past a collision. Posting the
      // preview as an explicit name would open whatever answers to that slug.
      expect(spawns[0]?.worktree).toEqual({});
      // Everything else comes off the session being forked.
      expect(spawns[0]?.agent).toBeUndefined();
      expect(spawns[0]?.cwd).toBeUndefined();
      expect(spawns[0]?.prompt).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("sends a typed name explicitly, slugified as the row showed it", async () => {
    const { spawns, restore } = withForkDaemon();
    try {
      await openWorktreeFork();
      // Where -> Name, the row the worktree destination just added.
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("Parking Retry");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();

      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.worktree).toEqual({ name: "parking-retry" });
      // Never a move: emptying the checkout the source is still running in is
      // refused by the daemon, and this mode has no way to ask for it.
      expect(spawns[0]?.worktree?.withChanges).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("sends nothing when the dialog is cancelled", async () => {
    const { spawns, restore } = withForkDaemon();
    try {
      await openForkDialog();
      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();

      expect(spawns).toHaveLength(0);
      expect(setup.captureCharFrame()).not.toContain("Fork session");
    } finally {
      restore();
    }
  });

  it("leaves the dialog up with the daemon's words on a refusal", async () => {
    // Every refusal here is something the user can fix in the field they are
    // still looking at, so the dialog stays and the message is a toast.
    const { restore } = withForkDaemon(() =>
      Response.json(
        {
          error:
            "Worktree 'parking' already exists at /code/myapp/.claude/worktrees/parking",
        },
        { status: 400 },
      ),
    );
    try {
      await openWorktreeFork();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("alreadyexists");
      expect(frame).toContain("Forksession");
    } finally {
      restore();
    }
  });

  it("refuses a name with nothing left after slugifying", async () => {
    const { spawns, restore } = withForkDaemon();
    try {
      await openWorktreeFork();
      setup.mockInput.pressTab();
      await setup.renderOnce();
      await setup.mockInput.typeText("!!!");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      // Refused out loud rather than silently derived: the field would still
      // be showing the user's text while the worktree got another name.
      // (Per wrapped toast line; the dialog's title row interleaves in row
      // order — see the move-mode variant of this test.)
      expect(spawns).toHaveLength(0);
      const refused = squish(setup.captureCharFrame());
      expect(refused).toContain("needslettersor");
      expect(refused).toContain("numbers;clearthefield");
    } finally {
      restore();
    }
  });

  it("jumps to the new pane when the picker is the one forking", async () => {
    const { restore } = withForkDaemon();
    try {
      await openForkDialog();
      setup.mockInput.pressEnter();
      await settle();
      // The picker's whole purpose is to put you where the work is.
      expect(switchToPaneSpy).toHaveBeenCalledWith("%99");
    } finally {
      restore();
    }
  });

  it("forks from the sidebar without stealing focus", async () => {
    // The rail is a board you watch, not a place you launch from and leave —
    // the same convention an ordinary spawn from the sidebar already
    // follows. The toast is then the only account of where the fork landed.
    const { spawns, restore } = withForkDaemon(() =>
      Response.json({
        success: true,
        paneId: "%99",
        worktree: { name: "feat-parking-fork" },
      }),
    );
    try {
      await openWorktreeFork({}, { sidebar: true, persistent: true });
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      expect(spawns).toHaveLength(1);
      expect(switchToPaneSpy).not.toHaveBeenCalled();
      expect(squish(setup.captureCharFrame())).toContain("feat-parking-fork");
    } finally {
      restore();
    }
  });

  it("does not preview a detached HEAD as a branch to name after", async () => {
    // A detached checkout reports the literal string "HEAD" as its branch,
    // but the daemon names a fork of one after the sha it is sitting on
    // (`readCheckoutHead`). Previewing `head-fork` promises a name nobody
    // gets — and it is worse than cosmetic: typing the preview sends it as an
    // EXPLICIT name, and a second detached fork then opens the first one's
    // checkout instead of getting one of its own.
    const { restore } = withForkDaemon();
    try {
      await openWorktreeFork({ gitBranch: "HEAD" });
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Fork session");
      // The Source row still says HEAD, verbatim, the way the picker's own
      // branch column does. It is the derived NAME that has to stay quiet.
      expect(frame).toContain("HEAD");
      expect(frame).not.toContain("head-fork");
    } finally {
      restore();
    }
  });

  it("shows the derived-name hint when the branch is unknown", async () => {
    // The daemon reads the source checkout's HEAD for itself, so there is a
    // name coming even when the row carries no branch to preview.
    const { restore } = withForkDaemon();
    try {
      await openWorktreeFork({ gitBranch: null });
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Fork session");
      expect(frame).toContain("auto");
      expect(frame).not.toContain("Type a prompt");
    } finally {
      restore();
    }
  });
});

/**
 * The row menu from the keyboard (`m`). The menus themselves were reachable
 * only by right-click, which on a surface whose whole point is a keyboard
 * left several actions ("Move changes", "Open agent view") with no key at all.
 */
describe("App row menu (m)", () => {
  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  /** Answers the menu's own fetches: the dirty gate behind "Move changes",
   *  and `/agents` for the dialog one of these tests opens. */
  function withDaemon() {
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      // Clean, so the async item never arrives and the item list is stable.
      if (href.includes("/dirty")) return Response.json({ dirty: false });
      if (href.endsWith("/agents")) {
        return Response.json({
          agents: [
            {
              name: "claude",
              displayName: "Claude",
              shortCode: "CC",
              supportsPrompt: true,
            },
          ],
        });
      }
      return Response.json({});
    }) as unknown as typeof fetch;
    return { restore: () => (globalThis.fetch = original) };
  }

  async function renderRows(props: Record<string, unknown> = {}) {
    await renderApp(120, 24, { groupBy: "none", persistent: true, ...props });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%1",
        }),
        mockEnrichedSession({
          id: "s2",
          project: "beta",
          cwd: "/code/beta",
          tmuxPane: "%2",
        }),
      ],
      null,
    );
    await setup.renderOnce();
  }

  const press = async (key: string) => {
    setup.mockInput.pressKey(key);
    await settle();
    await setup.renderOnce();
  };

  /** The frame line a piece of text is on, or -1. */
  const lineOf = (text: string) =>
    setup
      .captureCharFrame()
      .split("\n")
      .findIndex((line) => line.includes(text));

  it("opens the selected row's menu anchored on that row", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      // Row 2, so the anchor cannot pass by landing on the list's first line
      // whatever the arithmetic did.
      await press("j");
      const row = lineOf("code/beta");
      expect(row).toBeGreaterThan(0);

      await press("m");
      expect(setup.captureCharFrame()).toContain("Attach");
      // The menu's own top border, on the row it belongs to: a menu that
      // opened at a fixed corner would leave the user to work out which row
      // it came from.
      expect(lineOf("┌")).toBe(row);
      // Indented rather than flush, so the row is still identifiable under it.
      expect(lineOf("code/alpha")).toBeGreaterThan(-1);
    } finally {
      restore();
    }
  });

  it("opens the group menu on a group header", async () => {
    const { restore } = withDaemon();
    try {
      await renderApp(120, 24, { groupBy: "project", persistent: true });
      sseCallbacks!.onInit(
        [mockEnrichedSession({ id: "s1", project: "alpha", cwd: "/a" })],
        null,
      );
      await setup.renderOnce();
      // Up from the session row onto its header.
      await press("k");
      await press("m");

      const frame = setup.captureCharFrame();
      // The group menu's own items, and none of the row menu's.
      expect(frame).toContain("Pin to top");
      expect(frame).toContain("Kill group");
      // Hints name the list's keys: `X` there kills everything, Space marks.
      expect(frame).toMatch(/Kill group\s+x/);
      expect(frame).toMatch(/Collapse\s+enter/);
      expect(frame).not.toContain("Attach");
    } finally {
      restore();
    }
  });

  it("closes the menu it opened when pressed again", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      expect(setup.captureCharFrame()).toContain("Attach");

      await press("m");
      // Not reopened on the next row, and not left up: `m` is one key for
      // both halves, so pressing it twice has to land back where it started.
      expect(setup.captureCharFrame()).not.toContain("Attach");
    } finally {
      restore();
    }
  });

  it("closes the menu on escape", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      expect(setup.captureCharFrame()).toContain("Attach");

      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain("Attach");
    } finally {
      restore();
    }
  });

  it("does nothing while a modal overlay owns the screen", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      // The help overlay, which is modal for keys.
      await press("?");
      expect(setup.captureCharFrame()).toContain("Keyboard Shortcuts");

      await press("m");
      // No menu, and the overlay is untouched: `m` is a row action, and a
      // menu opened under an overlay would be unreachable anyway.
      expect(setup.captureCharFrame()).not.toContain("Attach       enter");
      expect(setup.captureCharFrame()).toContain("Keyboard Shortcuts");
    } finally {
      restore();
    }
  });

  it("does nothing while the new-session dialog is open", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("n");
      expect(setup.captureCharFrame()).toContain("New session");

      await press("m");
      expect(setup.captureCharFrame()).not.toContain("Attach");
      // And the draft survives, rather than the key reaching past the dialog.
      expect(setup.captureCharFrame()).toContain("New session");
    } finally {
      restore();
    }
  });

  it("runs the highlighted item on enter", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      // Opened on the first item, so Enter has somewhere to land immediately.
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      // Attach: the menu's first item, and the same thing Enter on the row
      // itself would have done.
      expect(switchToPaneSpy).toHaveBeenCalledWith("%1");
      expect(setup.captureCharFrame()).not.toContain("Attach       enter");
    } finally {
      restore();
    }
  });

  it("moves the highlight with j/k and runs what it lands on", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      // Down to "New session", back up, and down again: the last one is
      // what proves k moved anything at all.
      await press("j");
      await press("k");
      await press("j");
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      // The item's own dialog, not the row's attach.
      expect(setup.captureCharFrame()).toContain("New session");
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("clamps the highlight at the top of the menu", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      // Already on the first item. Wrapping here would put the highlight on
      // the LAST one, which in this menu is a destructive action.
      await press("k");
      await press("k");
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      expect(switchToPaneSpy).toHaveBeenCalledWith("%1");
    } finally {
      restore();
    }
  });

  it("leaves a mouse-opened menu alone on enter", async () => {
    // A right-click highlights nothing (the pointer does that on hover), so
    // Enter has no target. Guessing at one would be worse than doing nothing.
    const { restore } = withDaemon();
    try {
      await renderRows();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await settle();
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain("Attach");

      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(switchToPaneSpy).not.toHaveBeenCalled();
      expect(setup.captureCharFrame()).toContain("Attach");
    } finally {
      restore();
    }
  });

  it("dismisses the menu and acts on any other key", async () => {
    // The behaviour a menu on screen has always had: a key that is not the
    // menu's means attention has moved on, so it closes and the key means
    // what it always means. Making it modal would strand a mis-press.
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      expect(setup.captureCharFrame()).toContain("Attach");

      await press("?");
      expect(setup.captureCharFrame()).not.toContain("Attach       enter");
      expect(setup.captureCharFrame()).toContain("Keyboard Shortcuts");
    } finally {
      restore();
    }
  });

  /** Row of each label in the open menu, in the order the frame draws them. */
  const orderOf = (labels: string[]) => {
    const lines = setup.captureCharFrame().split("\n");
    return labels.map((label) => ({
      label,
      row: lines.findIndex((line) => line.includes(label)),
    }));
  };

  it("puts the destructive action last on a session row", async () => {
    // The order is what the actions DO: start something, read something,
    // move work about, then the two that end a session — with Kill at the
    // bottom, the hardest row to hit by accident and the one nothing can be
    // appended below.
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      const rows = orderOf([
        "Attach",
        "New session",
        "Review diff",
        "Restart",
        "Kill",
      ]);
      for (const row of rows)
        expect(`${row.label}@${row.row}`).not.toContain("@-1");
      const ordered = [...rows].sort((a, b) => a.row - b.row);
      expect(ordered.map((r) => r.label)).toEqual(rows.map((r) => r.label));
    } finally {
      restore();
    }
  });

  it("puts the destructive action last on a background row too", async () => {
    // A different menu (launch actions instead of attach/restart), same rule.
    const { restore } = withDaemon();
    try {
      await renderApp(120, 24, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "bg1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: null,
            trackingMode: "background",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      await press("m");

      const rows = orderOf([
        "Attach agent",
        "Open agent view",
        "New session",
        "Kill",
      ]);
      for (const row of rows)
        expect(`${row.label}@${row.row}`).not.toContain("@-1");
      const ordered = [...rows].sort((a, b) => a.row - b.row);
      expect(ordered.map((r) => r.label)).toEqual(rows.map((r) => r.label));
    } finally {
      restore();
    }
  });
});
/**
 * "Copy": the row-menu item, the dialog it opens, the request that dialog
 * makes, and what the toast says about what actually landed on the clipboard.
 *
 * `copyToClipboard` is spied rather than left real: the fallback tier spawns
 * `pbcopy`, and a test suite that quietly replaces the developer's clipboard
 * is not one anybody should run twice.
 */
describe("App copy last response", () => {
  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  /**
   * The Copy item as the MENU draws it: the box border, the row's own
   * padding, then the label. Anchored that way because the label is now a
   * prefix of what the toasts say ("Copying…", "Copied 11 chars"), and a bare
   * "Copy" would match a frame where the menu had closed.
   */
  const MENU_COPY = "│ Copy ";

  let copySpy: ReturnType<typeof spyOn<typeof clipboard, "copyToClipboard">>;
  /** What `copyToClipboard` was handed, newest last. */
  let copied: string[] = [];

  beforeEach(() => {
    copied = [];
    copySpy = spyOn(clipboard, "copyToClipboard").mockImplementation(
      async (text: string) => {
        copied.push(text);
        return { ok: true, via: "command" };
      },
    );
  });

  afterEach(() => {
    copySpy.mockRestore();
  });

  /** Answers the menu's fetches; `transcript` is what the endpoint replies. */
  function withDaemon(
    transcript:
      | { status: number; body: Record<string, unknown> }
      | "unreachable" = {
      status: 200,
      body: {
        source: "transcript",
        turns: [{ role: "assistant", text: "hello there" }],
        truncated: false,
      },
    },
  ) {
    const asked: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/transcript")) {
        asked.push(href);
        if (transcript === "unreachable") throw new Error("ECONNREFUSED");
        return Response.json(transcript.body, { status: transcript.status });
      }
      // Clean, so "Move changes" never arrives and the row order is stable.
      if (href.includes("/dirty")) return Response.json({ dirty: false });
      return Response.json({});
    }) as unknown as typeof fetch;
    return { asked, restore: () => (globalThis.fetch = original) };
  }

  async function renderRow(overrides: Record<string, unknown> = {}) {
    await renderApp(120, 24, { groupBy: "none", persistent: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          tmuxPane: "%1",
          ...overrides,
        }),
      ],
      null,
    );
    await setup.renderOnce();
  }

  const press = async (key: string) => {
    setup.mockInput.pressKey(key);
    await settle();
    await setup.renderOnce();
  };

  /** Open the row's menu with `m` and activate the copy item, which opens the
   *  dialog without copying anything. */
  async function openCopyDialog() {
    await press("m");
    // Attach -> New session -> Review diff -> Copy.
    for (const _ of [0, 1, 2]) await press("j");
    expect(setup.captureCharFrame()).toContain(MENU_COPY);
    setup.mockInput.pressEnter();
    await settle();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Last response");
  }

  /** The whole fast path: menu, Copy, Enter. */
  async function activateCopy() {
    await openCopyDialog();
    setup.mockInput.pressEnter();
    await settle();
    await setup.renderOnce();
  }

  it("offers the item on a session row's menu", async () => {
    const { restore } = withDaemon();
    try {
      await renderRow();
      await press("m");
      expect(setup.captureCharFrame()).toContain(MENU_COPY);
    } finally {
      restore();
    }
  });

  it("offers the same item to a right-click", async () => {
    // The two ways into the row menu are one thing (`openRowMenu`); this is
    // the assertion that keeps them one thing.
    const { restore } = withDaemon();
    try {
      await renderRow();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(MENU_COPY);
    } finally {
      restore();
    }
  });

  it("keeps the read actions together, above the ones that end a session", async () => {
    const { restore } = withDaemon();
    try {
      await renderRow();
      await press("m");
      const lineOf = (text: string) =>
        setup
          .captureCharFrame()
          .split("\n")
          .findIndex((line) => line.includes(text));
      // By ORDER, not presence: a menu draws one row per item, so an item in
      // the wrong place moves every row below it.
      expect(lineOf("Review diff")).toBeLessThan(lineOf(MENU_COPY));
      expect(lineOf(MENU_COPY)).toBeLessThan(lineOf("Restart"));
      expect(lineOf("Restart")).toBeLessThan(lineOf("Kill"));
    } finally {
      restore();
    }
  });

  it("offers it on a paneless background row that has a transcript", async () => {
    const { restore } = withDaemon();
    try {
      await renderRow({
        tmuxPane: null,
        trackingMode: "background",
        logPath: "/logs/bg.jsonl",
      });
      await press("m");
      const frame = setup.captureCharFrame();
      // Anchored on the background menu, so this can't pass by opening the
      // ordinary one.
      expect(frame).toContain("Attach agent");
      expect(frame).toContain(MENU_COPY);
    } finally {
      restore();
    }
  });

  it("hides it on a row with neither a pane nor a transcript", async () => {
    const { restore } = withDaemon();
    try {
      await renderRow({
        tmuxPane: null,
        trackingMode: "background",
        logPath: null,
      });
      await press("m");
      const frame = setup.captureCharFrame();
      expect(frame).toContain("Attach agent");
      expect(frame).not.toContain(MENU_COPY);
    } finally {
      restore();
    }
  });

  it("advertises the key on the menu item", async () => {
    const { restore } = withDaemon();
    try {
      await renderRow();
      await press("m");
      const line = setup
        .captureCharFrame()
        .split("\n")
        .find((l) => l.includes(MENU_COPY));
      // The hint sits at the right edge of the row, so this can't be satisfied
      // by the `y` inside the label.
      expect(line).toMatch(/y\s*│/);
    } finally {
      restore();
    }
  });

  it("opens the same dialog on `y`, with no menu in between", async () => {
    const { asked, restore } = withDaemon();
    try {
      await renderRow();
      await press("y");
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("Copyfromclaude");
      expect(frame).toContain("Lastresponse");
      // The menu never opened, and the dialog is still only a question.
      expect(frame).not.toContain("Restart");
      expect(asked).toEqual([]);
      expect(copied).toEqual([]);
    } finally {
      restore();
    }
  });

  it("copies the row `y` was pressed on", async () => {
    const { asked, restore } = withDaemon();
    try {
      await renderRow();
      await press("y");
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("/sessions/s1/transcript");
      expect(copied).toEqual(["hello there"]);
    } finally {
      restore();
    }
  });

  it("says why on a `y` over a row with nothing readable", async () => {
    // The menu HIDES its item here; a key the help overlay lists
    // unconditionally has to answer instead of doing nothing.
    const { asked, restore } = withDaemon();
    try {
      await renderRow({
        tmuxPane: null,
        trackingMode: "background",
        logPath: null,
      });
      await press("y");
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("Nothingtocopy");
      expect(frame).not.toContain("Lastresponse");
      expect(asked).toEqual([]);
    } finally {
      restore();
    }
  });

  it("does nothing on a `y` over a group header", async () => {
    const { restore } = withDaemon();
    try {
      await renderApp(120, 24, { groupBy: "project", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      // Onto the header, from wherever the initial selection landed; the
      // second `k` is a no-op once there.
      await press("k");
      await press("k");
      await press("y");
      const frame = squish(setup.captureCharFrame());
      expect(frame).not.toContain("Copyfromclaude");
      expect(copied).toEqual([]);
    } finally {
      restore();
    }
  });

  it("is swallowed while a handoff is aiming at a target", async () => {
    // Pick mode owns the keyboard: a `y` that opened a modal over the list the
    // user is aiming at would be the same bug `x` is kept out of.
    const { restore } = withDaemon();
    try {
      await renderApp(120, 24, { groupBy: "none", persistent: true });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            tmuxPane: "%1",
            lastUserInputAt: "2024-01-01T13:00:00Z",
          }),
          mockEnrichedSession({
            id: "s2",
            project: "other",
            cwd: "/code/other",
            tmuxPane: "%2",
            lastUserInputAt: "2024-01-01T12:00:00Z",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      await press("m");
      // Attach -> New session -> Review diff -> Copy -> Hand off.
      for (const _ of [0, 1, 2, 3]) await press("j");
      expect(setup.captureCharFrame()).toContain("│ Hand off ");
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();

      await press("y");
      const frame = squish(setup.captureCharFrame());
      // Still aiming, and no dialog over it.
      expect(frame).toContain("esccancel");
      expect(frame).not.toContain("Copyfromclaude");
      expect(copied).toEqual([]);
    } finally {
      restore();
    }
  });

  it("asks for one turn and copies the text it gets back", async () => {
    const { asked, restore } = withDaemon();
    try {
      await renderRow();
      await activateCopy();
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("/sessions/s1/transcript");
      expect(asked[0]).toContain("turns=1");
      expect(copied).toEqual(["hello there"]);
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("Copied11chars");
      // Menu and dialog are both gone; the toast is the only report. Anchored
      // on a label only the menu draws, since "Copy" now prefixes the toast.
      expect(frame).not.toContain("Restart");
      expect(frame).not.toContain("Lastresponse");
    } finally {
      restore();
    }
  });

  it("says so when a size guard dropped part of the response", async () => {
    const { restore } = withDaemon({
      status: 200,
      body: {
        source: "transcript",
        turns: [{ role: "assistant", text: "clipped" }],
        truncated: true,
      },
    });
    try {
      await renderRow();
      await activateCopy();
      expect(squish(setup.captureCharFrame())).toContain("(truncated)");
    } finally {
      restore();
    }
  });

  it("says so when what it copied is a screen capture", async () => {
    // The daemon always sets truncated:true on a pane-capture fallback (a
    // capture is never the whole response), so this is the only shape the
    // real endpoint produces; the assertion is on source winning over the
    // flag it always carries too, not on the flag's absence.
    const { restore } = withDaemon({
      status: 200,
      body: {
        source: "pane",
        turns: [{ role: "assistant", text: "whatever was on screen" }],
        truncated: true,
      },
    });
    try {
      await renderRow();
      await activateCopy();
      expect(squish(setup.captureCharFrame())).toContain("(panecapture)");
    } finally {
      restore();
    }
  });

  it("passes the endpoint's own refusal through to the toast", async () => {
    const { restore } = withDaemon({
      status: 400,
      body: { error: "Session has no readable transcript and no tmux pane" },
    });
    try {
      await renderRow();
      await activateCopy();
      expect(squish(setup.captureCharFrame())).toContain(
        "Copyfailed:Sessionhasnoreadabletranscript",
      );
      expect(copied).toEqual([]);
    } finally {
      restore();
    }
  });

  it("reports an unreachable daemon rather than claiming a copy", async () => {
    const { restore } = withDaemon("unreachable");
    try {
      await renderRow();
      await activateCopy();
      expect(squish(setup.captureCharFrame())).toContain(
        "Copyfailed:daemonunreachable",
      );
      expect(copied).toEqual([]);
    } finally {
      restore();
    }
  });

  it("reports a clipboard that took nothing", async () => {
    copySpy.mockImplementation(async () => ({ ok: false, via: null }));
    const { restore } = withDaemon();
    try {
      await renderRow();
      await activateCopy();
      expect(squish(setup.captureCharFrame())).toContain(
        "Copyfailed:noclipboardavailable",
      );
    } finally {
      restore();
    }
  });

  it("does not claim a copy when the turn came back empty", async () => {
    const { restore } = withDaemon({
      status: 200,
      body: { source: "transcript", turns: [], truncated: false },
    });
    try {
      await renderRow();
      await activateCopy();
      expect(squish(setup.captureCharFrame())).toContain("Nothingtocopy");
      expect(copied).toEqual([]);
    } finally {
      restore();
    }
  });

  it("opens the dialog without copying anything", async () => {
    const { asked, restore } = withDaemon();
    try {
      await renderRow();
      await openCopyDialog();
      // The menu is gone and the dialog is up, but nothing has been read or
      // copied yet: the count is still a question.
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("Copyfromclaude");
      expect(frame).not.toContain("Restart");
      expect(asked).toEqual([]);
      expect(copied).toEqual([]);
    } finally {
      restore();
    }
  });

  it("counts turns up and down with j/k, and stops at both ends", async () => {
    const { restore } = withDaemon();
    try {
      await renderRow();
      await openCopyDialog();
      await press("j");
      expect(squish(setup.captureCharFrame())).toContain(
        "Last2turns(withyourprompts)",
      );
      await press("k");
      expect(squish(setup.captureCharFrame())).toContain("Lastresponse");
      // Below one there is nothing to copy, and above MAX_TURNS the endpoint
      // clamps anyway; both ends hold rather than wrapping.
      await press("k");
      expect(squish(setup.captureCharFrame())).toContain("Lastresponse");
      for (let i = 0; i < MAX_TURNS + 3; i++) await press("j");
      expect(squish(setup.captureCharFrame())).toContain(`Last${MAX_TURNS}`);
    } finally {
      restore();
    }
  });

  it("jumps to a count on a single digit", async () => {
    const { restore } = withDaemon();
    try {
      await renderRow();
      await openCopyDialog();
      await press("5");
      expect(squish(setup.captureCharFrame())).toContain("Last5turns");
    } finally {
      restore();
    }
  });

  it("lets a leading 1 or 2 grow into a two-digit count", async () => {
    const { restore } = withDaemon();
    try {
      await renderRow();
      await openCopyDialog();
      // The leading digit takes effect at once, so a `1` that is never
      // followed still means one turn.
      await press("1");
      expect(squish(setup.captureCharFrame())).toContain("Lastresponse");
      await press("2");
      expect(squish(setup.captureCharFrame())).toContain("Last12turns");
    } finally {
      restore();
    }
  });

  it("starts a fresh count when a second digit would overshoot", async () => {
    const { restore } = withDaemon();
    try {
      await renderRow();
      await openCopyDialog();
      await press("2");
      // 25 is past MAX_TURNS, so the 5 is read as a count of its own rather
      // than silently clamping to 20.
      await press("5");
      expect(squish(setup.captureCharFrame())).toContain("Last5turns");
    } finally {
      restore();
    }
  });

  it("asks for the count it is showing and formats the exchange like the CLI", async () => {
    const { asked, restore } = withDaemon({
      status: 200,
      body: {
        source: "transcript",
        turns: [
          { role: "assistant", text: "older" },
          { role: "user", text: "then I asked" },
          { role: "assistant", text: "newer" },
        ],
        truncated: false,
      },
    });
    try {
      await renderRow();
      await openCopyDialog();
      await press("3");
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("turns=3");
      // Byte for byte what `ccmux last --turns 3` prints, because it is the
      // same renderer.
      expect(copied).toEqual([
        renderTurns([
          { role: "assistant", text: "older" },
          { role: "user", text: "then I asked" },
          { role: "assistant", text: "newer" },
        ]),
      ]);
      expect(squish(setup.captureCharFrame())).toContain("Copied");
    } finally {
      restore();
    }
  });

  it("closes on escape without reading or copying", async () => {
    const { asked, restore } = withDaemon();
    try {
      await renderRow();
      await openCopyDialog();
      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      expect(frame).not.toContain("Lastresponse");
      expect(asked).toEqual([]);
      expect(copied).toEqual([]);
    } finally {
      restore();
    }
  });

  it("dismisses on any other key, and that key does not reach the board", async () => {
    const { asked, restore } = withDaemon();
    try {
      await renderRow();
      await openCopyDialog();
      await press("x");
      const frame = squish(setup.captureCharFrame());
      expect(frame).not.toContain("Lastresponse");
      // The kill confirmation is what `x` means on the list. A modal box over
      // the middle of the rows must not put it one keystroke away.
      expect(frame).not.toContain("KillSession?");
      expect(asked).toEqual([]);
      expect(copied).toEqual([]);
    } finally {
      restore();
    }
  });
});
/**
 * "Hand off": the row-menu item, the transient pick-target mode it opens on
 * the ordinary list, the one request that mode makes, and what the toast says
 * about each of the endpoint's three outcomes.
 */
describe("App hand off to", () => {
  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

  /** The two read items as the MENU draws them (border, padding, label), so
   *  neither can be matched by the pick banner or a toast that starts with
   *  the same words. */
  const MENU_COPY = "│ Copy ";
  const MENU_HANDOFF = "│ Hand off ";

  /** Answers the menu's fetches; `handoff` is what `POST /handoff` replies. */
  function withDaemon(
    handoff:
      | { status: number; body: Record<string, unknown> }
      | "unreachable" = {
      status: 200,
      body: { status: "delivered", chars: 1234, truncated: false },
    },
  ) {
    const posted: { url: string; body: unknown }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.endsWith("/handoff")) {
        posted.push({ url: href, body: JSON.parse(String(init?.body)) });
        if (handoff === "unreachable") throw new Error("ECONNREFUSED");
        return Response.json(handoff.body, { status: handoff.status });
      }
      // Clean, so "Move changes" never arrives and the row order is stable.
      if (href.includes("/dirty")) return Response.json({ dirty: false });
      return Response.json({});
    }) as unknown as typeof fetch;
    return { posted, restore: () => (globalThis.fetch = original) };
  }

  /** Two rows, so there is always something to hand off TO. */
  async function renderRows(overrides: Record<string, unknown>[] = [{}, {}]) {
    await renderApp(120, 24, { groupBy: "none", persistent: true });
    sseCallbacks!.onInit(
      overrides.map((o, i) =>
        mockEnrichedSession({
          id: `s${i + 1}`,
          project: `proj${i + 1}`,
          cwd: `/code/proj${i + 1}`,
          tmuxPane: `%${i + 1}`,
          lastUserInputAt: `2024-01-01T1${3 - i}:00:00Z`,
          ...o,
        }),
      ),
      null,
    );
    await setup.renderOnce();
  }

  const press = async (key: string) => {
    setup.mockInput.pressKey(key);
    await settle();
    await setup.renderOnce();
  };

  /** Open the top row's menu with `m` and activate the handoff item. */
  async function startPick() {
    await press("m");
    // Attach -> New session -> Review diff -> Copy -> Hand off.
    for (const _ of [0, 1, 2, 3]) await press("j");
    expect(setup.captureCharFrame()).toContain(MENU_HANDOFF);
    setup.mockInput.pressEnter();
    await settle();
    await setup.renderOnce();
  }

  /** Aim at the second row and press Enter, which opens the dialog. Nothing
   *  is sent by this: the pick settles WHO, the dialog settles what. */
  async function pickTarget() {
    await startPick();
    setup.mockInput.pressEnter();
    await settle();
    await setup.renderOnce();
  }

  /** The whole fast path: pick a target, then accept the dialog's defaults. */
  async function sendPick() {
    await pickTarget();
    setup.mockInput.pressEnter();
    await settle();
    await setup.renderOnce();
  }

  it("offers the item on a session row's menu", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      expect(setup.captureCharFrame()).toContain(MENU_HANDOFF);
    } finally {
      restore();
    }
  });

  it("offers the same item to a right-click", async () => {
    // The two ways into the row menu are one thing (`openRowMenu`); this is
    // the assertion that keeps them one thing.
    const { restore } = withDaemon();
    try {
      await renderRows();
      await setup.mockMouse.click(5, 1, MouseButtons.RIGHT);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(MENU_HANDOFF);
    } finally {
      restore();
    }
  });

  it("keeps it with the read actions, above the ones that end a session", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      const lineOf = (text: string) =>
        setup
          .captureCharFrame()
          .split("\n")
          .findIndex((line) => line.includes(text));
      // By ORDER, not presence: a menu draws one row per item, so an item in
      // the wrong place moves every row below it.
      expect(lineOf(MENU_COPY)).toBeLessThan(lineOf(MENU_HANDOFF));
      expect(lineOf(MENU_HANDOFF)).toBeLessThan(lineOf("Restart"));
      expect(lineOf("Restart")).toBeLessThan(lineOf("Kill"));
    } finally {
      restore();
    }
  });

  it("hides it when the board holds nothing to hand off to", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows([{}]);
      await press("m");
      const frame = setup.captureCharFrame();
      expect(frame).toContain(MENU_COPY);
      expect(frame).not.toContain(MENU_HANDOFF);
    } finally {
      restore();
    }
  });

  it("opens a pick mode on the list itself, aimed at another row", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows([{ tmuxTarget: "ccmux:1.1" }, {}]);
      await startPick();
      const frame = squish(setup.captureCharFrame());
      // The banner names the source by its pane alone (the dialog that
      // follows names both ends in full); the keys are the footer's, and
      // the menu is gone.
      expect(frame).toContain("Handofffromccmux:1.1·pickatarget");
      expect(frame).toContain("esccancel");
      expect(frame).not.toContain("Handoffto…");
      // Nothing has been sent: the mode is aiming, not firing.
      expect(posted).toEqual([]);
    } finally {
      restore();
    }
  });

  it("opens the pick from the menu's h accelerator", async () => {
    // `h` is menu-local (on the list it collapses a group), so it must act
    // while the menu is up rather than falling through and dismissing it.
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      await press("h");
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("pickatarget");
      expect(frame).toContain("esccancel");
      expect(posted).toEqual([]);
    } finally {
      restore();
    }
  });

  it("does not fire the h accelerator on a modified keypress", async () => {
    // Alt+H arrives as event.meta, which is also the chord that resizes the
    // preview pane; the accelerator must not shadow that existing binding.
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await press("m");
      setup.mockInput.pressKey("h", { meta: true });
      await settle();
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      expect(frame).not.toContain("pickatarget");
      expect(posted).toEqual([]);
    } finally {
      restore();
    }
  });

  it("carries the aim past the source row", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows([{}, {}, {}]);
      // The MIDDLE row is the source, so the hop has a row on either side of
      // it and can be told apart from a move that simply stopped.
      await press("j");
      await startPick();
      // The aim opened on the row below the source; `k` carries past the
      // source rather than landing on the one row it can never settle on.
      await press("k");
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(squish(setup.captureCharFrame())).toContain("Toproj1Claude");
      expect(posted).toEqual([]);
    } finally {
      restore();
    }
  });

  it("ends the aim when the source leaves the board under it", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await startPick();
      sseCallbacks!.onSessionRemoved("s1");
      await settle();
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      // The banner went with the row, so a mode still armed under it would
      // swallow keys with nothing on screen to say why.
      expect(frame).not.toContain("esccancel");
      expect(frame).toContain("sessionbeinghandedoffisgone");
      // And the keyboard is the list's again: `x` means kill, not a key the
      // pick mode eats.
      await press("x");
      expect(squish(setup.captureCharFrame())).toContain("KillSession?");
    } finally {
      restore();
    }
  });

  it("ends the aim when the last row that could receive it leaves", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await startPick();
      sseCallbacks!.onSessionRemoved("s2");
      await settle();
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      expect(frame).not.toContain("esccancel");
      expect(frame).toContain("Noothersessionlefttohandoffto");
    } finally {
      restore();
    }
  });

  it("hands off to the row the pick lands on, by session id", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await sendPick();
      expect(posted).toHaveLength(1);
      // Both ends are IDs, which is the resolver's exact tier: the pick is the
      // disambiguation, so an ambiguity refusal is structurally unreachable.
      expect(posted[0]!.body).toEqual({ from: "s1", to: "s2", turns: 1 });
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("Handed1,234charstoclaude·proj2");
      // The mode ended with the send.
      expect(frame).not.toContain("esccancel");
    } finally {
      restore();
    }
  });

  it("opens the dialog on Enter rather than sending the pick", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await pickTarget();
      const frame = squish(setup.captureCharFrame());
      // Both ends named, in the To and From rows under the fields (the
      // title is a bare mode indicator).
      expect(frame).toContain("Handoff");
      expect(frame).toContain("Toproj2Claude");
      expect(frame).toContain("Fromproj1Claude");
      expect(frame).toContain("Lastresponse");
      expect(frame).toContain("entersend");
      // The pick ended WITH the dialog opening, so one esc leaves the gesture.
      expect(frame).not.toContain("pickatarget");
      expect(posted).toEqual([]);
    } finally {
      restore();
    }
  });

  it("sends the turns and the note the dialog was showing", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await pickTarget();
      // Two digits with no timer between them: `1` `2` is 12.
      await press("1");
      await press("2");
      expect(squish(setup.captureCharFrame())).toContain("Last12turns");
      setup.mockInput.pressTab();
      await settle();
      await setup.renderOnce();
      await setup.mockInput.typeText("take it from here");
      await settle();
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(posted).toHaveLength(1);
      expect(posted[0]!.body).toEqual({
        from: "s1",
        to: "s2",
        turns: 12,
        note: "take it from here",
      });
    } finally {
      restore();
    }
  });

  it("gives the note row every printable key, digits included", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await pickTarget();
      setup.mockInput.pressTab();
      await settle();
      await setup.renderOnce();
      await setup.mockInput.typeText("j3");
      await settle();
      await setup.renderOnce();
      // The count is untouched: the digits went into the note, which is the
      // whole reason focus scopes them.
      expect(squish(setup.captureCharFrame())).toContain("Lastresponse");
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(posted[0]!.body).toMatchObject({ turns: 1, note: "j3" });
    } finally {
      restore();
    }
  });

  it("keeps a strip click and the PRs & issues keys off an open handoff dialog", async () => {
    // The repro: with the note focused, a click on the strip's PRs & issues tab
    // switched views under the dialog, whose `n` then opened a new-session
    // dialog, and Enter there submitted the handoff nobody could see.
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await pickTarget();
      setup.mockInput.pressTab();
      await settle();
      await setup.renderOnce();
      const strip = setup.captureCharFrame().split("\n")[0]!;
      const start = strip.indexOf("PRs & issues");
      expect(start).toBeGreaterThan(-1);
      await setup.mockMouse.click(start + 1, 0);
      await settle();
      await setup.renderOnce();
      await press("n");
      const frame = squish(setup.captureCharFrame());
      // Still the dialog over Sessions: no PRs & issues body under it, and no
      // new-session dialog stacked on it.
      expect(frame).toContain("entersend");
      expect(frame).toContain("Toproj2Claude");
      expect(frame).not.toContain("Newsession");
      expect(frame).not.toContain("Filterpullrequests");
      expect(posted).toEqual([]);
      // The `n` was the note's, which is where the focus was.
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(posted).toHaveLength(1);
      expect(posted[0]!.body).toMatchObject({
        from: "s1",
        to: "s2",
        note: "n",
      });
    } finally {
      restore();
    }
  });

  it("omits a blank note rather than sending an empty one", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await sendPick();
      expect(posted[0]!.body).not.toHaveProperty("note");
    } finally {
      restore();
    }
  });

  it("keeps its keys off the list underneath", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await pickTarget();
      // `x` is the kill key on the list and means nothing here; `j` is the
      // turns step, not a selection move.
      await press("x");
      await press("j");
      const frame = squish(setup.captureCharFrame());
      expect(frame).not.toContain("Killsession");
      expect(frame).toContain("Last2turns");
      expect(posted).toEqual([]);
    } finally {
      restore();
    }
  });

  it("cancels the whole handoff on one esc", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await pickTarget();
      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      const frame = squish(setup.captureCharFrame());
      // Neither the dialog nor the pick mode it came from is left behind.
      expect(frame).not.toContain("Toproj2Claude");
      expect(frame).not.toContain("esccancel");
      expect(posted).toEqual([]);
    } finally {
      restore();
    }
  });

  it("says which end is gone when a row leaves the board under it", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await pickTarget();
      sseCallbacks!.onSessionRemoved("s2");
      await setup.renderOnce();
      setup.mockInput.pressEnter();
      await settle();
      await setup.renderOnce();
      expect(posted).toEqual([]);
      expect(squish(setup.captureCharFrame())).toContain(
        "sessionbeinghandedofftoisgone",
      );
    } finally {
      restore();
    }
  });

  it("says a queued handoff is queued, and why", async () => {
    const { restore } = withDaemon({
      status: 200,
      body: {
        status: "queued",
        chars: 900,
        truncated: false,
        queuedAt: "2024-01-15T12:00:00Z",
      },
    });
    try {
      await renderRows([{}, { status: "working" }]);
      await sendPick();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("Queuedforclaude·proj2");
      expect(frame).toContain("landswhentheturnends");
    } finally {
      restore();
    }
  });

  it("passes the endpoint's own refusal through verbatim", async () => {
    const { restore } = withDaemon({
      status: 409,
      body: {
        error:
          "Session s2 has a pending prompt. A handoff is never used to answer one",
        reason: "target-waiting",
      },
    });
    try {
      await renderRows([{}, { status: "waiting" }]);
      // Skip the band header, the target row, and the `sessions` header that
      // ends the band, to keep s1 as the source.
      await press("j");
      await press("j");
      await press("j");
      await sendPick();
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("Handoffrefused:");
      expect(frame).toContain("Sessions2hasa");
      // Matched per wrapped line: the toast overlays the list, so a row drawn
      // left of its second line lands between the two halves once squished.
      expect(frame).toContain("pendingprompt.Ahandoffisnever");
      expect(frame).toContain("usedtoanswerone");
    } finally {
      restore();
    }
  });

  it("reports an unreachable daemon rather than claiming a handoff", async () => {
    const { restore } = withDaemon("unreachable");
    try {
      await renderRows();
      await sendPick();
      expect(squish(setup.captureCharFrame())).toContain(
        "Handofffailed:daemonunreachable",
      );
    } finally {
      restore();
    }
  });

  it("refuses the source as its own target and stays open", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await startPick();
      // A CLICK is the only way back onto the source row now that every move
      // hops over it, and the pointer aims by coordinate rather than by what
      // is a valid target, so the guard still has to hold.
      // (the banner takes the line the top row sits on without it)
      await setup.mockMouse.click(5, 2);
      await settle();
      await setup.renderOnce();
      expect(posted).toEqual([]);
      const frame = squish(setup.captureCharFrame());
      expect(frame).toContain("cannothandofftoitself");
      // Still aiming: a keypress that hit nothing must not cost the gesture.
      expect(frame).toContain("esccancel");
    } finally {
      restore();
    }
  });

  it("cancels on esc without sending anything", async () => {
    const { posted, restore } = withDaemon();
    try {
      await renderRows();
      await startPick();
      deliverEscape(setup.renderer);
      await settle();
      await setup.renderOnce();
      expect(posted).toEqual([]);
      expect(squish(setup.captureCharFrame())).not.toContain("esccancel");
    } finally {
      restore();
    }
  });

  it("swallows the keys that would act on the row being aimed at", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      await startPick();
      await press("x");
      const frame = squish(setup.captureCharFrame());
      // `x` is one keystroke from killing the session under the cursor, so
      // while aiming it does nothing at all.
      expect(frame).not.toContain("Killsession");
      expect(frame).toContain("esccancel");
    } finally {
      restore();
    }
  });

  it("badges the target row while the daemon says a handoff is queued", async () => {
    const { restore } = withDaemon();
    try {
      await renderRows();
      const target = mockEnrichedSession({
        id: "s2",
        project: "proj2",
        cwd: "/code/proj2",
        tmuxPane: "%2",
        status: "working",
        lastUserInputAt: "2024-01-01T12:00:00Z",
      });
      sseCallbacks!.onSessionUpdated({
        ...target,
        pendingHandoff: {
          fromSessionId: "s1",
          queuedAt: "2024-01-15T12:00:00Z",
        },
      });
      await setup.renderOnce();
      expect(setup.captureCharFrame()).toContain(HANDOFF_BADGE);

      // Delivered: the daemon re-broadcasts the row WITHOUT the field, and the
      // badge goes with it. No client-side timer is involved.
      sseCallbacks!.onSessionUpdated(target);
      await setup.renderOnce();
      expect(setup.captureCharFrame()).not.toContain(HANDOFF_BADGE);
    } finally {
      restore();
    }
  });
});

/**
 * The Worktrees panel's three App-side callbacks (issue #102).
 *
 * These live in App because they need the store, the renderer and the pane
 * switcher; the panel itself only reports which row was acted on. The panel's
 * own tests mock those callbacks, so without these the wiring between the two
 * halves is untested.
 */
describe("App worktrees panel (W)", () => {
  const WORKTREE_ROW = {
    path: "/code/myapp/wt/feature",
    repoRoot: "/code/myapp",
    repoName: "myapp",
    name: "feature",
    branch: "feat/x",
    detached: false,
    isMain: false,
    locked: false,
    dirty: { dirty: false, modified: 0, untracked: 0 },
    upstream: { upstream: "origin/feat/x", gone: false, ahead: 0, behind: 0 },
    sessions: [] as unknown[],
  };

  /**
   * Route the panel's two reads (and App's own onMount fetches) without
   * touching whatever `fetch` a neighbouring test installed.
   */
  function mockWorktreeFetch(rows: unknown[], prs: unknown[] = []) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request) => {
      const url =
        typeof input === "string" || input instanceof URL
          ? input.toString()
          : input.url;
      const body = url.includes("prune-candidates")
        ? { candidates: [], skipped: [], open: [] }
        : url.includes("/worktrees")
          ? {
              repos: [
                { repoRoot: "/code/myapp", repoName: "myapp", worktrees: rows },
              ],
            }
          : url.includes("/prs")
            ? {
                repos: [{ repoRoot: "/code/myapp", repoName: "myapp", prs }],
                errors: [],
              }
            : {};
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          headers: { "Content-Type": "application/json" },
        }),
      );
    }) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = originalFetch;
    };
  }

  /**
   * Render App with one session (plus any `extraSessions`, for the lookups
   * that have to pick the right one of several), then open the panel over
   * `rows`.
   */
  async function openPanel(
    rows: unknown[],
    sessionOverrides: Record<string, unknown> = {},
    extraSessions: Record<string, unknown>[] = [],
    prs: unknown[] = [],
  ) {
    const restore = mockWorktreeFetch(rows, prs);
    // App hard-codes `effects={liveEffects}`, which is right for production
    // and means an App-level test reaches the REAL `open` and `pbcopy`: the
    // panel's required-prop guarantee stops at its own mount site, and this
    // is the other side of it. `o` and `y` on a panel row are one keypress
    // from a browser window, so the seam is stubbed here as well. spyOn, not
    // mock.module, which leaks across files.
    const openSpy = spyOn(liveEffects, "openUrl").mockReturnValue(true);
    const copySpy = spyOn(liveEffects, "copyText").mockReturnValue({
      osc52: true,
      local: false,
    });
    await renderApp(120, 24, { groupBy: "none" });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          mainRepoRoot: "/code/myapp",
          tmuxPane: "%1",
          ...sessionOverrides,
        }),
        ...extraSessions.map((overrides) =>
          mockEnrichedSession({
            project: "myapp",
            cwd: "/code/myapp",
            mainRepoRoot: "/code/myapp",
            ...overrides,
          }),
        ),
      ],
      null,
    );
    await setup.renderOnce();
    setup.mockInput.pressKey("W", { shift: true });
    // Both reads resolve through awaited promises, so drain them.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await setup.renderOnce();
    return {
      restore: () => {
        openSpy.mockRestore();
        copySpy.mockRestore();
        restore();
      },
      openSpy,
      copySpy,
      frame: async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await setup.renderOnce();
        return setup.captureCharFrame();
      },
    };
  }

  // The App half of the checked-out-PR return cursor. Enter on a PR whose
  // head IS checked out here routes through `spawnInWorktree`, because the
  // destination is the worktree holding it — but the ROW is the PR, and
  // `initialView` reads the return cursor to pick the view. While that
  // branch sent the worktree's PATH, cancelling the dialog came back to the
  // Worktrees view, where the adjacent not-checked-out row came back right.
  for (const key of ["W", "N"]) {
    it(`same-view ${key} reloads the advertised scope after widening`, async () => {
      const original = globalThis.fetch;
      const reads: URL[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        reads.push(url);
        const roots = ["/code/myapp", "/code/other"].filter(
          (root) =>
            !url.searchParams.get("repo") ||
            root === url.searchParams.get("repo"),
        );
        if (url.pathname === "/worktrees")
          return Response.json({
            repos: roots.map((root) => ({
              repoRoot: root,
              repoName: root.split("/").pop(),
              worktrees: [
                {
                  ...WORKTREE_ROW,
                  repoRoot: root,
                  path: root + "/wt/feature",
                  name: root === "/code/other" ? "other-checkout" : "feature",
                },
              ],
            })),
          });
        if (url.pathname === "/prs")
          return Response.json({
            repos: roots.map((root) => ({
              repoRoot: root,
              repoName: root.split("/").pop(),
              prs: [
                {
                  number: 7,
                  title: root === "/code/other" ? "other-source" : "my-source",
                  url: "https://github.com/o/r/pull/7",
                  author: "owner",
                  headRefName: "feat/x",
                  headRefOid: "sha7",
                  isDraft: false,
                  reviewDecision: null,
                  ciStatus: null,
                },
              ],
            })),
            errors: [],
          });
        if (url.pathname.includes("prune-candidates"))
          return Response.json({ candidates: [], skipped: [] });
        return Response.json({ repos: [], errors: [], headerPR: true });
      }) as typeof fetch;
      try {
        await renderApp(120, 24, { groupBy: "none" });
        sseCallbacks!.onInit(
          [
            mockEnrichedSession({
              id: "s1",
              cwd: "/code/myapp",
              mainRepoRoot: "/code/myapp",
              tmuxPane: "%1",
            }),
          ],
          null,
        );
        const frame = async () => {
          await new Promise((done) => setTimeout(done, 0));
          await setup.renderOnce();
          return setup.captureCharFrame();
        };
        await frame();
        setup.mockInput.pressKey(key);
        await frame();
        setup.mockInput.pressKey("s");
        const wide = await frame();
        expect(wide).not.toContain("scope: ");
        const other = key === "W" ? "other-checkout" : "other-source";
        expect(wide).toContain(other);
        const before = reads.length;
        setup.mockInput.pressKey(key);
        const narrow = await frame();
        expect(narrow).toContain("scope: myapp");
        expect(narrow).not.toContain(other);
        expect(
          reads
            .slice(before)
            .filter((u) => u.pathname === "/worktrees")
            .map((u) => u.searchParams.get("repo")),
        ).toEqual(["/code/myapp"]);
        setup.mockInput.pressKey("R");
        expect(await frame()).not.toContain(other);
      } finally {
        globalThis.fetch = original;
      }
    });
  }

  for (const view of ["sessions", "worktrees"]) {
    it(`${view} does not carry z through help into the next restart`, async () => {
      const { restore, frame } = await openPanel([
        {
          ...WORKTREE_ROW,
          sessions: [
            {
              id: "s1",
              agentType: "claude",
              status: "idle",
              tmuxPane: "%1",
              tmuxTarget: "w:0.1",
              pid: 1,
            },
          ],
        },
      ]);
      try {
        if (view === "sessions") setup.mockInput.pressKey("h");
        await frame();
        setup.mockInput.pressKey("z");
        setup.mockInput.pressKey("?");
        await frame();
        deliverEscape(setup.renderer);
        await frame();
        setup.mockInput.pressKey("r");
        expect(squish(await frame())).toContain("RestartSession?");
      } finally {
        restore();
      }
    });
  }

  it("keeps the strip from switching views during removal confirmation", async () => {
    const { restore, frame } = await openPanel([WORKTREE_ROW]);
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (String(input).includes("prune-candidates"))
        return Response.json({
          candidates: [
            {
              ...WORKTREE_ROW,
              dirty: false,
              modified: 0,
              untracked: 0,
              ignoredFiles: [],
              ignoredDirs: [],
              reason: "pr-merged",
              detail: "PR #7 merged",
              pr: null,
              branchDeletion: "force",
              adminDir: null,
            },
          ],
          skipped: [],
        });
      return savedFetch(input, init);
    }) as typeof fetch;
    try {
      setup.mockInput.pressKey("R");
      await frame();
      setup.mockInput.pressKey("x");
      expect(await frame()).toContain("Remove worktrees?");
      await setup.mockMouse.click(3, 0);
      expect(await frame()).toContain("Remove worktrees?");
      setup.mockInput.pressKey("l");
      expect(await frame()).toContain("Remove worktrees?");
      deliverEscape(setup.renderer);
      await frame();
      await setup.mockMouse.click(3, 0);
      expect(await frame()).not.toContain("x remove");
    } finally {
      globalThis.fetch = savedFetch;
      restore();
    }
  });

  it("cycles persistent views and retains worktree marks", async () => {
    const { restore, frame } = await openPanel([WORKTREE_ROW]);
    try {
      setup.mockInput.pressKey(" ");
      expect(await frame()).toContain(" ✓");
      setup.mockInput.pressKey("s");
      expect(await frame()).not.toContain("scope: ");
      setup.mockInput.pressKey(" ");
      await frame();
      setup.mockInput.pressKey("h");
      expect(await frame()).not.toContain("x remove");
      setup.mockInput.pressKey("l");
      expect(await frame()).toContain(" ✓");
      setup.mockInput.pressKey("l");
      // PRs & issues: the footer that teaches `/` and goes back with `q`.
      const start = await frame();
      expect(start).toContain("/ search");
      expect(start).toContain("q back");
      setup.mockInput.pressKey("h");
      expect(await frame()).toContain(" ✓");
      setup.mockInput.pressKey("?");
      expect(await frame()).toContain("Keyboard Shortcuts");
      setup.mockInput.pressKey("x");
      expect(await frame()).not.toContain("Delete");
      deliverEscape(setup.renderer);
      expect(await frame()).toContain("x remove");
    } finally {
      restore();
    }
  });

  it("returns to the PR view after cancelling out of a checked-out PR", async () => {
    const held = {
      ...WORKTREE_ROW,
      path: "/code/myapp/wt/pr",
      name: "pr-7",
      branch: "feat/seven",
      tip: "sha-7",
    };
    const { restore, frame } = await openPanel(
      [held],
      // The session lives in the MAIN checkout, so the revalidating jump
      // does not fire and the dialog is what opens.
      { cwd: "/code/myapp" },
      [],
      [
        {
          number: 7,
          title: "seven",
          url: "https://github.com/o/r/pull/7",
          author: "epilande",
          isDraft: false,
          reviewDecision: null,
          ciStatus: null,
          headRefName: "feat/seven",
          headRefOid: "sha-7",
        },
      ],
    );
    try {
      setup.mockInput.pressKey("l");
      const prs = await frame();
      expect(prs).toContain("#7 seven");
      expect(prs).toContain("→ pr-7");

      setup.mockInput.pressEnter();
      expect(await frame()).toContain("New session in worktree");

      deliverEscape(setup.renderer);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const back = await frame();

      // The PR VIEW, on the PR row — not the Worktrees view on the path.
      expect(back).toContain("#7 seven");
      expect(back).toContain("→ pr-7");
      expect(back).not.toContain("main checkout");
    } finally {
      restore();
    }
  });

  it("does not let a main-checkout PR claim a session in a nested worktree", async () => {
    const childPath = "/code/myapp/custom/deep/layout/child";
    const deepestPath = `${childPath}/nested/grandchild`;
    const main = {
      ...WORKTREE_ROW,
      path: "/code/myapp",
      name: "main checkout",
      branch: "main",
      isMain: true,
      tip: "sha-7",
    };
    const child = { ...WORKTREE_ROW, path: childPath, name: "child" };
    const deepest = { ...WORKTREE_ROW, path: deepestPath, name: "grandchild" };
    const { restore, frame } = await openPanel(
      [main, child, deepest],
      { cwd: `${deepestPath}/src`, tmuxPane: "%42" },
      [],
      [
        {
          number: 7,
          title: "seven",
          url: "https://github.com/o/r/pull/7",
          author: "epilande",
          isDraft: false,
          reviewDecision: null,
          ciStatus: null,
          headRefName: "feat/seven",
          headRefOid: "sha-7",
        },
      ],
    );
    try {
      setup.mockInput.pressKey("l");
      expect(await frame()).toContain("#7 seven → main checkout");
      setup.mockInput.pressEnter();

      expect(await frame()).toContain("New session in worktree");
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("revalidates source-picker activation against refreshed repo roots", async () => {
    const childPath = "/code/myapp/custom/deep/layout/child";
    const deepestPath = `${childPath}/nested/grandchild`;
    const main = {
      ...WORKTREE_ROW,
      path: "/code/myapp",
      name: "main checkout",
      branch: "main",
      isMain: true,
      tip: "sha-7",
    };
    const child = { ...WORKTREE_ROW, path: childPath, name: "child" };
    const deepest = { ...WORKTREE_ROW, path: deepestPath, name: "grandchild" };
    const { restore, frame } = await openPanel(
      [main, child, deepest],
      { cwd: `${deepestPath}/src`, tmuxPane: "%42" },
      [],
      [
        {
          number: 7,
          title: "seven",
          url: "https://github.com/o/r/pull/7",
          author: "epilande",
          isDraft: false,
          reviewDecision: null,
          ciStatus: null,
          headRefName: "feat/seven",
          headRefOid: "sha-7",
        },
      ],
    );
    try {
      setup.mockInput.pressKey("q");
      await frame();
      setup.mockInput.pressKey("n", { shift: true });
      expect(await frame()).toContain("#7 seven");
      setup.mockInput.pressEnter();

      expect(await frame()).toContain("New session in worktree");
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
  it("does not confuse a same-prefix sibling with the selected worktree", async () => {
    const targetPath = "/code/myapp/custom/feature";
    const siblingPath = `${targetPath}-two`;
    const { restore, frame } = await openPanel(
      [
        { ...WORKTREE_ROW, path: targetPath, name: "feature" },
        { ...WORKTREE_ROW, path: siblingPath, name: "feature-two" },
      ],
      { cwd: `${siblingPath}/src`, tmuxPane: "%42" },
    );
    try {
      setup.mockInput.pressEnter();
      expect(await frame()).toContain("New session in worktree");
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("still lets a worktree hold sessions in unregistered descendants", async () => {
    const targetPath = "/code/myapp/custom/feature";
    const { restore: restoreExit } = withExitSpy();
    const { restore, frame } = await openPanel(
      [{ ...WORKTREE_ROW, path: targetPath, name: "feature" }],
      { cwd: `${targetPath}/unregistered/manual/deeper`, tmuxPane: "%42" },
    );
    try {
      setup.mockInput.pressEnter();
      const shown = await frame();
      expect(switchToPaneSpy).toHaveBeenCalledWith("%42");
      expect(shown).not.toContain("New session in worktree");
    } finally {
      restoreExit();
      restore();
    }
  });

  /**
   * The other side of `381680b`. The panel's `effects` prop is required, so a
   * PANEL test cannot reach the real `open` or `pbcopy` by forgetting; App
   * hard-codes `liveEffects`, so an APP test could. Nothing pressed `o` or
   * `y` here, which made it latent rather than live, and latent is how the
   * first one shipped.
   */
  it("cannot reach the real opener or clipboard from an App mount", async () => {
    const { restore, frame, openSpy, copySpy } = await openPanel([
      WORKTREE_ROW,
    ]);
    try {
      setup.mockInput.pressKey("y");
      await frame();
      expect(copySpy).toHaveBeenCalled();

      setup.mockInput.pressKey("o");
      await frame();
      // No PR on this row, so the opener is correctly never asked; the point
      // is that the seam is the stub either way.
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("opens over the selected row's repo", async () => {
    const { restore, frame } = await openPanel([WORKTREE_ROW]);
    try {
      const shown = await frame();
      expect(shown).toContain("Worktrees");
      expect(shown).toContain("feature");
    } finally {
      restore();
    }
  });

  // The panel reports the session as the DAEMON described it. The enriched
  // row in the store is the fresher one, so it wins when it is there.
  it("jumps through the live store session when the id is known", async () => {
    // Switching panes EXITS the one-shot picker. Without pinning
    // `process.exit` the test process dies mid-file: bun reports zero tests
    // and still exits 0, which looks like the file was never collected.
    const { restore: restoreExit } = withExitSpy();
    const { restore, frame } = await openPanel([
      {
        ...WORKTREE_ROW,
        sessions: [
          {
            id: "s1",
            agentType: "claude",
            // Deliberately stale: the store says %1, and the store must win.
            status: "idle",
            tmuxPane: "%stale",
            tmuxTarget: "w:0.9",
            pid: 1,
          },
        ],
      },
    ]);
    try {
      setup.mockInput.pressEnter();
      const shown = await frame();
      expect(switchToPaneSpy).toHaveBeenCalledTimes(1);
      expect(switchToPaneSpy.mock.calls[0]?.[0]).toBe("%1");
      // Closed BEFORE acting, so the pane switch is not happening under a
      // full-screen overlay.
      expect(shown).not.toContain("x remove");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("falls back to the reported pane for a session the store does not hold", async () => {
    const { restore: restoreExit } = withExitSpy();
    const { restore, frame } = await openPanel([
      {
        ...WORKTREE_ROW,
        sessions: [
          {
            id: "not-in-store",
            agentType: "claude",
            status: "idle",
            tmuxPane: "%42",
            tmuxTarget: "w:0.42",
            pid: 2,
          },
        ],
      },
    ]);
    try {
      setup.mockInput.pressEnter();
      await frame();
      expect(switchToPaneSpy).toHaveBeenCalledTimes(1);
      expect(switchToPaneSpy.mock.calls[0]?.[0]).toBe("%42");
    } finally {
      restoreExit();
      restore();
    }
  });

  it("opens the existing-worktree dialog on a row with no session", async () => {
    const { restore, frame } = await openPanel([WORKTREE_ROW]);
    try {
      setup.mockInput.pressEnter();
      const shown = squish(await frame());
      expect(shown).toContain(squish("New session in worktree"));
      expect(shown).toContain("feature");
      expect(switchToPaneSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  // The picker's `d` points an empty working-tree review at `D`. The panel
  // has no `D` (Shift+D is its dirty-row opt-in) and its `d` is already the
  // branch review, so the hint must not reach its refusal.
  it("does not point at D when the panel's own review finds nothing", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: false,
      error: "no changes to review",
      empty: true,
    }));
    const { restore, frame } = await openPanel([WORKTREE_ROW]);
    try {
      setup.mockInput.pressKey("d");
      await frame();
      const shown = squish(await frame());
      expect(shown).toContain(squish("Review failed: no changes to review"));
      expect(shown).not.toContain(squish("D reviews the branch"));
    } finally {
      restore();
    }
  });

  /**
   * The panel is a full-screen opaque overlay that also swallows every key,
   * so a confirm raised while it is up would render underneath it and be
   * unreachable. Closing first is what makes the captured notes answerable.
   */
  it("closes the panel before starting a review", async () => {
    let resolveReview!: (
      r: { ok: true; notes: typeof reviewNotes } | { ok: false; error: string },
    ) => void;
    runHunkReviewSpy.mockImplementation(
      () =>
        new Promise<
          { ok: true; notes: typeof reviewNotes } | { ok: false; error: string }
        >((resolve) => {
          resolveReview = resolve;
        }),
    );
    // An OCCUPIED row, because the handback is what raises the confirm this
    // test exists to prove is reachable.
    const { restore, frame } = await openPanel([
      {
        ...WORKTREE_ROW,
        sessions: [
          {
            id: "s1",
            agentType: "claude",
            status: "idle",
            tmuxPane: "%1",
            tmuxTarget: "w:0.1",
            pid: 1,
          },
        ],
      },
    ]);
    try {
      setup.mockInput.pressKey("D", { shift: true });
      // The merge-base resolves first, so the review starts a tick later.
      const duringReview = await frame();
      expect(runHunkReviewSpy).toHaveBeenCalledTimes(1);
      // Reviewed against the fork point, not the working tree.
      expect(resolveMergeBaseSpy.mock.calls[0]?.[0]).toBe(
        "/code/myapp/wt/feature",
      );
      expect(runHunkReviewSpy.mock.calls[0]?.[2]).toEqual({
        target: "base-sha",
      });
      // Gone while the review is still running, not merely afterwards.
      expect(duringReview).not.toContain("x remove");

      resolveReview({ ok: true, notes: reviewNotes });
      const afterReview = squish(await frame());
      // ...which is what lets the send-review confirm be seen at all. Under
      // the panel it rendered beneath a full-screen opaque overlay that also
      // swallowed every key, so the captured notes were unanswerable.
      expect(afterReview).toContain(squish("Send review comments"));

      // And it is live, not merely painted: the panel is not eating keys.
      setup.mockInput.pressKey("n");
      expect(squish(await frame())).not.toContain(
        squish("Send review comments"),
      );
    } finally {
      restore();
    }
  });

  /**
   * The rows are a phase-1 SNAPSHOT and Enter lands seconds later, so a
   * worktree that gained an agent in that window would otherwise get the
   * spawn dialog: a second agent in an occupied worktree, the one thing the
   * panel is designed never to offer.
   */
  it("jumps instead of spawning when the worktree gained a session since the fetch", async () => {
    const { restore: restoreExit } = withExitSpy();
    const { restore, frame } = await openPanel([WORKTREE_ROW], {
      // The store's session lives in a SUBDIRECTORY of the row's worktree,
      // which still counts as being in it.
      cwd: "/code/myapp/wt/feature/src",
      paneCwd: null,
    });
    try {
      setup.mockInput.pressEnter();
      const shown = squish(await frame());
      expect(switchToPaneSpy).toHaveBeenCalledTimes(1);
      expect(switchToPaneSpy.mock.calls[0]?.[0]).toBe("%1");
      expect(shown).not.toContain(squish("New session in worktree"));
    } finally {
      restoreExit();
      restore();
    }
  });

  // The control: genuinely unoccupied, so the dialog is still the answer.
  it("still opens the dialog when no live session is in the worktree", async () => {
    const { restore, frame } = await openPanel([WORKTREE_ROW], {
      // A sibling worktree whose name starts the same way must not count.
      cwd: "/code/myapp/wt/feature-two",
      paneCwd: null,
    });
    try {
      setup.mockInput.pressEnter();
      const shown = squish(await frame());
      expect(switchToPaneSpy).not.toHaveBeenCalled();
      expect(shown).toContain(squish("New session in worktree"));
    } finally {
      restore();
    }
  });

  // The revalidation reads the same directory the rest of App does, which is
  // the PANE's cwd when there is one.
  it("revalidates against paneCwd, not the session's original cwd", async () => {
    const { restore: restoreExit } = withExitSpy();
    const { restore, frame } = await openPanel([WORKTREE_ROW], {
      cwd: "/code/myapp",
      paneCwd: "/code/myapp/wt/feature",
    });
    try {
      setup.mockInput.pressEnter();
      await frame();
      expect(switchToPaneSpy).toHaveBeenCalledTimes(1);
    } finally {
      restoreExit();
      restore();
    }
  });

  // The main checkout is exempt: its Enter opens an ordinary dialog whose
  // destination is still a real choice, and ccmux nests linked worktrees
  // under the repo root, so a containment test there would jump to an
  // unrelated worktree's agent.
  it("does not revalidate the main checkout against nested worktrees", async () => {
    const { restore, frame } = await openPanel(
      [
        {
          ...WORKTREE_ROW,
          path: "/code/myapp",
          name: "myapp",
          isMain: true,
          branch: "main",
        },
      ],
      { cwd: "/code/myapp/.claude/worktrees/other", paneCwd: null },
    );
    try {
      setup.mockInput.pressEnter();
      const shown = squish(await frame());
      expect(switchToPaneSpy).not.toHaveBeenCalled();
      // The ordinary dialog, not the worktree-locked one.
      expect(shown).toContain(squish("New session"));
      expect(shown).not.toContain(squish("New session in worktree"));
    } finally {
      restore();
    }
  });

  it("captures notes with nothing to hand them to on a bare worktree", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: true,
      notes: reviewNotes,
    }));
    const { restore, frame } = await openPanel([WORKTREE_ROW]);
    try {
      setup.mockInput.pressKey("d");
      const raw = await frame();
      // Per LINE, not over the squished whole frame. Two constraints collide
      // here. `squish` concatenates every row, so the panel's own rows land
      // inside the toast's wrapped sentence and break any multi-word match.
      // But the discriminating word is `agent`: the tail `send to)` is shared
      // with `captured (no pane to send to)`, the PANELESS-session message, so
      // asserting the tail let a regression that bound a stray session to this
      // row stay green. Matching one line keeps both.
      const lines = raw.split("\n").map((line) => squish(line));
      expect(
        lines.some((line) => line.includes(squish("captured (no agent to"))),
      ).toBe(true);
      // The message this test is NOT about, named so the two cannot be
      // confused again.
      expect(lines.some((line) => line.includes(squish("no pane to")))).toBe(
        false,
      );
      expect(squish(raw)).not.toContain(squish("Send review comments"));
    } finally {
      restore();
    }
  });

  // The user pressed `d` FROM the panel, so every exit of the round-trip
  // lands them back on it, with the cursor still on the row they reviewed.
  it("reopens the panel with the cursor on the reviewed row", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: true,
      notes: reviewNotes,
    }));
    const occupied = {
      ...WORKTREE_ROW,
      sessions: [
        {
          id: "s1",
          agentType: "claude",
          status: "idle",
          tmuxPane: "%1",
          tmuxTarget: "w:0.1",
          pid: 1,
        },
      ],
    };
    const bravo = {
      ...WORKTREE_ROW,
      path: "/code/myapp/wt/bravo",
      name: "bravo",
      branch: "feat/b",
    };
    const { restore, frame } = await openPanel([occupied, bravo]);
    try {
      // Down to the session-less row: its review has no one to hand notes
      // to, which is the path that reopens without a confirm in between.
      setup.mockInput.pressKey("j");
      setup.mockInput.pressKey("d");
      await frame();
      const shown = await frame();
      // The toast overlays the reopened panel, so its tail interleaves with
      // row text in the char frame; the head is the part that stays whole.
      expect(squish(shown)).toContain(squish("review note captured"));
      expect(shown).toContain("Worktrees");
      setup.mockInput.pressKey("y");
      await frame();
      expect(liveEffects.copyText).toHaveBeenCalledWith(
        "/code/myapp/wt/bravo",
        setup.renderer,
      );
    } finally {
      restore();
    }
  });

  // The reopen must FOLLOW the confirm's resolution, never precede it: the
  // panel is the opaque overlay the close existed to get out of the way.
  it("reopens the panel only after the send-review confirm is answered", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: true,
      notes: reviewNotes,
    }));
    const occupied = {
      ...WORKTREE_ROW,
      sessions: [
        {
          id: "s1",
          agentType: "claude",
          status: "idle",
          tmuxPane: "%1",
          tmuxTarget: "w:0.1",
          pid: 1,
        },
      ],
    };
    const { restore, frame } = await openPanel([occupied]);
    try {
      setup.mockInput.pressKey("d");
      const confirmUp = await frame();
      expect(squish(confirmUp)).toContain(squish("Send review comments"));
      // Not back yet: reopening here would bury the dialog on screen.
      expect(confirmUp).not.toContain("x remove");
      // Cancel is a resolution too; the notes are dropped, the panel is not.
      setup.mockInput.pressKey("n");
      const after = await frame();
      expect(squish(after)).not.toContain(squish("Send review comments"));
      expect(after).toContain("Worktrees");
    } finally {
      restore();
    }
  });

  // Enter on a session-less row opens the spawn dialog; backing out of it
  // returns to the panel, cursor still on the row, instead of dumping the
  // user on the session list. Submit is deliberately not symmetrical: a
  // successful spawn hands the board to the new session.
  it("returns to the panel when the spawn dialog is cancelled", async () => {
    const bravo = {
      ...WORKTREE_ROW,
      path: "/code/myapp/wt/bravo",
      name: "bravo",
      branch: "feat/b",
    };
    const { restore, frame } = await openPanel([WORKTREE_ROW, bravo]);
    try {
      // Local list order stays stable as classification arrives; j lands on bravo.
      setup.mockInput.pressKey("j");
      setup.mockInput.pressEnter();
      const dialog = await frame();
      expect(squish(dialog)).toContain(squish("New session in worktree"));
      expect(dialog).not.toContain("Pull Requests");

      deliverEscape(setup.renderer);
      await new Promise((r) => setTimeout(r, 0));
      const shown = await frame();
      expect(shown).toContain("x remove");
      expect(squish(shown)).not.toContain(squish("New session in worktree"));
      setup.mockInput.pressKey("y");
      await frame();
      expect(liveEffects.copyText).toHaveBeenCalledWith(
        "/code/myapp/wt/bravo",
        setup.renderer,
      );
    } finally {
      restore();
    }
  });

  // The return marker carries ONE scope, the one the panel showed. `s`
  // narrows to the cursor row's repo, never to the repo the panel was opened
  // on, so a widened return needs no "opening repo" to narrow back: it needs
  // the cursor back on the row it left, which is what these pin.
  describe("n dialog round trip", () => {
    const OTHER_ROW = {
      ...WORKTREE_ROW,
      path: "/code/other/wt/other-checkout",
      repoRoot: "/code/other",
      repoName: "other",
      name: "other-checkout",
    };

    /** Two repos, and a `/worktrees` read that honors `repo=` the way the
     *  daemon does, so a narrowed panel visibly drops the other repo. */
    function mockTwoRepoFetch(reads: URL[]) {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        reads.push(url);
        const repo = url.searchParams.get("repo");
        if (url.pathname.includes("prune-candidates"))
          return Response.json({ candidates: [], skipped: [], open: [] });
        if (url.pathname === "/worktrees")
          return Response.json({
            repos: [
              {
                repoRoot: "/code/myapp",
                repoName: "myapp",
                rows: [WORKTREE_ROW],
              },
              { repoRoot: "/code/other", repoName: "other", rows: [OTHER_ROW] },
            ]
              .filter((r) => !repo || r.repoRoot === repo)
              .map(({ rows, ...r }) => ({ ...r, worktrees: rows })),
          });
        return Response.json({});
      }) as typeof fetch;
      return () => {
        globalThis.fetch = originalFetch;
      };
    }

    async function settle() {
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 0));
        await setup.renderOnce();
      }
      return setup.captureCharFrame();
    }

    const listReads = (reads: URL[], from: number) =>
      reads
        .slice(from)
        .filter((u) => u.pathname === "/worktrees")
        .map((u) => u.searchParams.get("repo"));

    async function mountWithSession() {
      await renderApp(120, 24, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            mainRepoRoot: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await setup.renderOnce();
    }

    async function cancelNew() {
      setup.mockInput.pressKey("n");
      expect(squish(await settle())).toContain(squish("New session"));
      deliverEscape(setup.renderer);
      return settle();
    }

    it("narrows back to the row's repo after a widened round trip", async () => {
      const reads: URL[] = [];
      const restore = mockTwoRepoFetch(reads);
      try {
        await mountWithSession();
        setup.mockInput.pressKey("W", { shift: true });
        expect(await settle()).toContain("scope: myapp");
        setup.mockInput.pressKey("s");
        expect(await settle()).toContain("other-checkout");

        const before = reads.length;
        const returned = await cancelNew();
        // Back widened, cursor on the row `n` left from: the panel stayed up
        // behind the dialog, so nothing is read again...
        expect(returned).not.toContain("scope: ");
        expect(returned).toContain("other-checkout");
        expect(listReads(reads, before)).toEqual([]);
        expect(
          reads.slice(before).some((u) => u.pathname.includes("prune")),
        ).toBe(false);

        // ...so `s` still has that row's repo to narrow to.
        const narrowed = reads.length;
        setup.mockInput.pressKey("s");
        const frame = await settle();
        expect(frame).toContain("scope: myapp");
        expect(frame).not.toContain("other-checkout");
        expect(listReads(reads, narrowed)).toEqual(["/code/myapp"]);
      } finally {
        restore();
      }
    });

    it("keeps an s-narrowed scope across the round trip", async () => {
      const reads: URL[] = [];
      const restore = mockTwoRepoFetch(reads);
      try {
        await mountWithSession();
        // `l` from Sessions opens the view on every repo.
        setup.mockInput.pressKey("l");
        expect(await settle()).not.toContain("scope: ");
        setup.mockInput.pressKey("s");
        expect(await settle()).not.toContain("other-checkout");

        const before = reads.length;
        const returned = await cancelNew();
        expect(returned).toContain("scope: myapp");
        expect(returned).not.toContain("other-checkout");
        // The panel never left, so its narrowed list was never re-read.
        expect(listReads(reads, before)).toEqual([]);

        const widened = reads.length;
        setup.mockInput.pressKey("s");
        expect(await settle()).toContain("other-checkout");
        expect(listReads(reads, widened)).toEqual([null]);
      } finally {
        restore();
      }
    });
  });

  describe("New session dialog over the view that opened it", () => {
    const SECOND_ROW = {
      ...WORKTREE_ROW,
      path: "/code/myapp/wt/second",
      name: "second",
      branch: "feat/y",
    };
    const spans = () => setup.captureSpans().lines;
    /** The line the panel's cursor highlight sits on (`surface` bg). */
    const cursorLine = () =>
      spans()
        .find((line) =>
          line.spans.some(
            (span) =>
              span.text.trim() !== "" &&
              span.bg.toInts().join() ===
                RGBA.fromHex(theme.surface).toInts().join(),
          ),
        )
        ?.spans.map((span) => span.text)
        .join("");
    const spanWith = (text: string) =>
      spans()
        .flatMap((line) => line.spans)
        .find((span) => span.text.includes(text));
    const isActiveTab = (label: string) => {
      const tab = setup
        .captureSpans()
        .lines[0]!.spans.find((span) => span.text.startsWith(label));
      return (
        tab?.fg.toInts().join() === RGBA.fromHex(theme.text).toInts().join() &&
        (tab!.attributes & TextAttributes.BOLD) !== 0
      );
    };

    it("keeps Worktrees behind the dialog, dimmed, and Esc leaves the same row", async () => {
      const { restore, frame } = await openPanel([WORKTREE_ROW, SECOND_ROW]);
      try {
        await frame();
        for (let i = 0; i < 4 && !cursorLine()?.includes("second"); i++) {
          setup.mockInput.pressKey("j");
          await frame();
        }
        expect(cursorLine()).toContain("second");
        const bright = spanWith("feature")!.fg.toInts();

        setup.mockInput.pressKey("n");
        const open = await frame();
        expect(squish(open)).toContain(squish("New session"));
        // Worktrees is still the view: its rows behind the dialog, its tab
        // the active one, and the footer teaching the dialog's keys.
        expect(open).toContain("feature");
        expect(isActiveTab("Worktrees")).toBe(true);
        expect(open.trimEnd().split("\n").at(-1)).toContain("enter spawn");
        // Dimmed: the same row draws fainter than it did a moment ago.
        expect(spanWith("feature")!.fg.toInts()).not.toEqual(bright);

        deliverEscape(setup.renderer);
        const back = await frame();
        expect(squish(back)).not.toContain(squish("New session"));
        expect(cursorLine()).toContain("second");
        expect(isActiveTab("Worktrees")).toBe(true);
        expect(spanWith("feature")!.fg.toInts()).toEqual(bright);
        expect(back).toContain("x remove");
      } finally {
        restore();
      }
    });

    it("keeps PRs & issues behind the dialog its n opens, and Esc returns to it", async () => {
      const original = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname === "/prs")
          return Response.json({
            repos: [
              {
                repoRoot: "/code/myapp",
                repoName: "myapp",
                prs: [
                  {
                    number: 7,
                    title: "seven",
                    url: "https://github.com/o/r/pull/7",
                    author: "epilande",
                    isDraft: false,
                    reviewDecision: null,
                    ciStatus: "none",
                    headRefName: "feat/seven",
                    headRefOid: "sha7",
                  },
                ],
              },
            ],
            errors: [],
          });
        if (url.pathname.includes("prune-candidates"))
          return Response.json({ candidates: [], skipped: [] });
        return Response.json({ repos: [], errors: [], headerPR: true });
      }) as typeof fetch;
      try {
        await renderApp(120, 24, { groupBy: "none" });
        sseCallbacks!.onInit(
          [
            mockEnrichedSession({
              id: "s1",
              project: "myapp",
              cwd: "/code/myapp",
              mainRepoRoot: "/code/myapp",
              tmuxPane: "%1",
            }),
          ],
          null,
        );
        const frame = async () => {
          for (let i = 0; i < 3; i++) {
            await new Promise((done) => setTimeout(done, 0));
            await setup.renderOnce();
          }
          return setup.captureCharFrame();
        };
        await frame();
        setup.mockInput.pressKey("N", { shift: true });
        expect(await frame()).toContain("#7 seven");
        setup.mockInput.pressKey("n");
        const open = await frame();
        expect(squish(open)).toContain(squish("New session"));
        expect(open).toContain("#7 seven");
        expect(isActiveTab("PRs & issues")).toBe(true);
        expect(open.trimEnd().split("\n").at(-1)).toContain("enter spawn");
        deliverEscape(setup.renderer);
        const back = await frame();
        expect(squish(back)).not.toContain(squish("New session"));
        expect(back).toContain("#7 seven");
        expect(isActiveTab("PRs & issues")).toBe(true);

        // Enter on the PR opens the PR-mode dialog over PRs & issues the same way.
        setup.mockInput.pressEnter();
        const pr = await frame();
        expect(squish(pr)).toContain(squish("New session on PR"));
        expect(pr).toContain("myapp (1)");
        expect(isActiveTab("PRs & issues")).toBe(true);
        deliverEscape(setup.renderer);
        expect(squish(await frame())).not.toContain(squish("New session"));
        expect(isActiveTab("PRs & issues")).toBe(true);
      } finally {
        globalThis.fetch = original;
      }
    });

    /**
     * The daemon a spawn talks to. `/spawn` answers with `spawn()`, which a
     * test holds open with a promise to play a slow daemon.
     */
    const mockSpawnDaemon = (
      spawn: () => Response | Promise<Response> = () =>
        Response.json({ success: true, paneId: "%9" }),
    ) => {
      const original = globalThis.fetch;
      const spawned: unknown[] = [];
      globalThis.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
      ) => {
        const href = input instanceof Request ? input.url : String(input);
        if (href.includes("/server-info"))
          return Response.json({ socketPath: null });
        if (href.endsWith("/agents"))
          return Response.json({
            agents: [
              {
                name: "claude",
                displayName: "Claude",
                shortCode: "CC",
                supportsPrompt: true,
              },
            ],
          });
        if (href.endsWith("/spawn")) {
          spawned.push(JSON.parse(String(init?.body ?? "{}")));
          return spawn();
        }
        if (href.includes("prune-candidates"))
          return Response.json({ candidates: [], skipped: [], open: [] });
        if (href.includes("/worktrees"))
          return Response.json({
            repos: [
              {
                repoRoot: "/code/myapp",
                repoName: "myapp",
                worktrees: [WORKTREE_ROW],
              },
            ],
          });
        return Response.json({});
      }) as unknown as typeof fetch;
      return {
        spawned,
        restore: () => {
          globalThis.fetch = original;
        },
      };
    };
    const session = (id: string, project: string, pane: number) =>
      mockEnrichedSession({
        id,
        project,
        cwd: `/code/${project}`,
        mainRepoRoot: `/code/${project}`,
        tmuxPane: `%${pane}`,
        tmuxTarget: `dev:1.${pane}`,
      });
    /** The session `/spawn` started, arriving over SSE on pane `%9`. */
    const arrive = (project: string) =>
      sseCallbacks!.onSessionCreated(
        mockEnrichedSession({
          id: "fresh",
          project,
          cwd: `/code/${project}/wt/feature`,
          mainRepoRoot: `/code/${project}`,
          tmuxPane: "%9",
          tmuxTarget: "dev:2.1",
        }),
      );
    const frame = async () => {
      for (let i = 0; i < 3; i++) {
        await new Promise((done) => setTimeout(done, 0));
        await setup.renderOnce();
      }
      return setup.captureCharFrame();
    };
    /** `j` until the cursor sits on `target`'s row. */
    const cursorTo = async (target: string) => {
      for (let i = 0; i < 6 && !cursorLine()?.includes(target); i++) {
        setup.mockInput.pressKey("j");
        await frame();
      }
      expect(cursorLine()).toContain(target);
    };
    /** Whose project the `x` confirm names, then dismissed. */
    const killTarget = async () => {
      setup.mockInput.pressKey("x");
      const dialog = await frame();
      expect(dialog).toContain("Kill Session?");
      deliverEscape(setup.renderer);
      await frame();
      return dialog;
    };

    it("lands on Sessions with the cursor on the new session once it starts", async () => {
      const { spawned, restore } = mockSpawnDaemon();
      try {
        await renderApp(120, 24, { groupBy: "none", persistent: true });
        sseCallbacks!.onInit([session("s1", "myapp", 1)], null);
        await frame();
        setup.mockInput.pressKey("W", { shift: true });
        await frame();
        setup.mockInput.pressKey("n");
        expect(squish(await frame())).toContain(squish("New session"));
        setup.mockInput.pressEnter();
        await frame();
        expect(spawned).toHaveLength(1);
        // Sessions now, though the new row has not arrived yet.
        expect(isActiveTab("Sessions")).toBe(true);
        arrive("myapp");
        await frame();
        expect(cursorLine()).toContain("dev:2.1");
      } finally {
        restore();
      }
    });

    // Preview focus types into the selected session's pane, so a row that
    // arrived and took the cursor mid-typing would send the rest of the keys
    // to a different agent. Focusing the preview is a choice of pane.
    it("keeps the keys on the focused pane when the new session arrives", async () => {
      const { spawned, restore } = mockSpawnDaemon();
      try {
        await renderApp(120, 24, {
          groupBy: "none",
          persistent: true,
          initialPreview: true,
        });
        sseCallbacks!.onInit([session("s1", "myapp", 1)], null);
        await frame();
        setup.mockInput.pressKey("n");
        await frame();
        setup.mockInput.pressEnter();
        await frame();
        expect(spawned).toHaveLength(1);
        setup.mockInput.pressTab();
        await frame();
        sendKeysSpy.mockClear();
        setup.mockInput.pressKey("a");
        await frame();
        expect(sendKeysSpy.mock.calls.map((c) => c[0])).toEqual(["%1"]);
        arrive("myapp");
        await frame();
        sendKeysSpy.mockClear();
        setup.mockInput.pressKey("b");
        await frame();
        expect(sendKeysSpy.mock.calls.map((c) => c[0])).toEqual(["%1"]);
      } finally {
        restore();
      }
    });

    // The cursor opens on the first waiting row without committing to it,
    // and any session event pins that fallback; the pin is not the user
    // moving, so it must not cancel the new row's claim on the cursor.
    it("moves the cursor to the new session from the waiting row's fallback", async () => {
      const { spawned, restore } = mockSpawnDaemon();
      try {
        await renderApp(120, 24, { groupBy: "none", persistent: true });
        const waiting = mockEnrichedSession({
          id: "w1",
          project: "myapp",
          cwd: "/code/myapp",
          mainRepoRoot: "/code/myapp",
          tmuxPane: "%2",
          tmuxTarget: "dev:1.2",
          status: "waiting",
        });
        sseCallbacks!.onInit([session("s1", "myapp", 1), waiting], null);
        await frame();
        expect(cursorLine()).toContain("dev:1.2");
        setup.mockInput.pressKey("n");
        await frame();
        setup.mockInput.pressEnter();
        await frame();
        expect(spawned).toHaveLength(1);
        arrive("myapp");
        await frame();
        expect(cursorLine()).toContain("dev:2.1");
      } finally {
        restore();
      }
    });

    // The daemon can see the new agent's process, and drop the ordinary row
    // it started in, before that agent has a session of its own.
    it("selects an agent spawned into the ordinary session under the cursor", async () => {
      const { spawned, restore } = mockSpawnDaemon();
      try {
        await renderApp(120, 24, {
          persistent: true,
          showOrdinarySessions: true,
        });
        sseCallbacks!.onInit([session("s1", "myapp", 1)], null);
        sseCallbacks!.onOrdinaryTmuxSessions!([{ id: "$3", name: "docs" }]);
        await frame();
        setup.mockInput.pressKey("G");
        await frame();
        expect(cursorLine()).toContain("docs");
        setup.mockInput.pressKey("n");
        await frame();
        setup.mockInput.pressEnter();
        await frame();
        expect(spawned).toHaveLength(1);
        sseCallbacks!.onOrdinaryTmuxSessions!([]);
        await frame();
        arrive("elsewhere");
        await frame();
        expect(cursorLine()).toContain("dev:2.1");
      } finally {
        restore();
      }
    });

    // A cursor on a row the list does not draw splits the board: the
    // highlight falls back to the first row while the preview and `x`/`r`
    // read the hidden session.
    it("leaves the selection alone when f hides the new session", async () => {
      const { spawned, restore } = mockSpawnDaemon();
      try {
        await renderApp(120, 24, {
          groupBy: "none",
          persistent: true,
          hideIdle: true,
        });
        sseCallbacks!.onInit(
          [
            session("s1", "myapp", 1),
            session("s3", "myapp", 3),
            session("s2", "other", 2),
          ].map((s) => ({ ...s, status: "working" as const })),
          null,
        );
        await frame();
        await cursorTo("dev:1.3");
        setup.mockInput.pressKey("n");
        await frame();
        setup.mockInput.pressEnter();
        await frame();
        expect(spawned).toHaveLength(1);
        arrive("elsewhere");
        const after = await frame();
        expect(after).not.toContain("dev:2.1");
        // Highlight, `x` and the selection all still name the row picked
        // before the spawn.
        expect(cursorLine()).toContain("dev:1.3");
        const dialog = await killTarget();
        expect(dialog).not.toContain("elsewhere");
        expect(dialog).toContain("myapp");
        expect(cursorLine()).toContain("dev:1.3");
      } finally {
        restore();
      }
    });

    it("expands a collapsed group to put the cursor on the new session", async () => {
      const { spawned, restore } = mockSpawnDaemon();
      try {
        await renderApp(120, 24, {
          groupBy: "project",
          persistent: true,
          collapsedGroups: ["other"],
        });
        sseCallbacks!.onInit(
          [session("s1", "myapp", 1), session("s2", "other", 2)],
          null,
        );
        const before = await frame();
        expect(before).not.toContain("dev:1.2");
        await cursorTo("dev:1.1");
        setup.mockInput.pressKey("n");
        await frame();
        setup.mockInput.pressEnter();
        await frame();
        expect(spawned).toHaveLength(1);
        arrive("other");
        const after = await frame();
        // The group opened, so its rows draw, the new one under the cursor.
        expect(after).toContain("dev:1.2");
        expect(cursorLine()).toContain("dev:2.1");
        expect(await killTarget()).toContain("other");
      } finally {
        restore();
      }
    });

    // Esc, or a replacement draft, is the user moving on; a /spawn that
    // answers afterwards must not pull them back to Sessions, nor close a
    // one-shot picker under them.
    for (const [outcome, persistent] of [
      ["lands", true],
      ["fails", true],
      ["lands", false],
    ] as const) {
      it(`a slow spawn that ${outcome} after Esc changes nothing on screen (${persistent ? "persistent" : "one-shot"})`, async () => {
        let answer!: (response: Response) => void;
        const { spawned, restore } = mockSpawnDaemon(
          () => new Promise<Response>((resolve) => (answer = resolve)),
        );
        const { exitSpy, restore: restoreExit } = withExitSpy();
        try {
          await renderApp(120, 24, { groupBy: "none", persistent });
          sseCallbacks!.onInit([session("s1", "myapp", 1)], null);
          await frame();
          setup.mockInput.pressKey("W", { shift: true });
          await frame();
          setup.mockInput.pressKey("n");
          await frame();
          setup.mockInput.pressEnter();
          await frame();
          expect(spawned).toHaveLength(1);
          deliverEscape(setup.renderer);
          const moved = await frame();
          expect(squish(moved)).not.toContain(squish("New session"));
          expect(isActiveTab("Worktrees")).toBe(true);

          answer(
            outcome === "lands"
              ? Response.json({ success: true, paneId: "%9" })
              : Response.json(
                  { success: false, error: "no such agent" },
                  { status: 500 },
                ),
          );
          const late = await frame();
          expect(isActiveTab("Worktrees")).toBe(true);
          expect(late).not.toContain("Spawn failed");
          expect(late).toBe(moved);
          expect(exitSpy).not.toHaveBeenCalled();

          // Nor does the session, when it turns up, take the cursor.
          arrive("myapp");
          await frame();
          setup.mockInput.pressKey("h");
          await frame();
          expect(isActiveTab("Sessions")).toBe(true);
          expect(cursorLine()).toContain("dev:1.1");
        } finally {
          restoreExit();
          restore();
        }
      });
    }

    it("a slow spawn leaves the dialog that replaced it open", async () => {
      let answer!: (response: Response) => void;
      const { spawned, restore } = mockSpawnDaemon(
        () => new Promise<Response>((resolve) => (answer = resolve)),
      );
      try {
        await renderApp(120, 24, { groupBy: "none", persistent: true });
        sseCallbacks!.onInit([session("s1", "myapp", 1)], null);
        await frame();
        setup.mockInput.pressKey("W", { shift: true });
        await frame();
        setup.mockInput.pressKey("n");
        await frame();
        setup.mockInput.pressEnter();
        await frame();
        expect(spawned).toHaveLength(1);
        deliverEscape(setup.renderer);
        await frame();
        setup.mockInput.pressKey("n");
        await frame();
        setup.mockInput.pressTab();
        setup.mockInput.pressTab();
        await setup.mockInput.typeText("keep this prompt");
        const drafting = await frame();
        expect(drafting).toContain("keep this prompt");

        answer(Response.json({ success: true, paneId: "%9" }));
        const late = await frame();
        expect(squish(late)).toContain(squish("New session"));
        expect(late).toContain("keep this prompt");
        expect(isActiveTab("Worktrees")).toBe(true);
      } finally {
        restore();
      }
    });
  });

  // The panel stays up behind the dialog, so a widened scope, its rows and
  // its scan are simply still there on Esc: nothing is re-read or re-scanned.
  it("keeps a s-widened scope across the dialog round trip", async () => {
    const urls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request) => {
      const url =
        typeof input === "string" || input instanceof URL
          ? input.toString()
          : input.url;
      urls.push(url);
      const body = url.includes("prune-candidates")
        ? { candidates: [], skipped: [], open: [] }
        : url.includes("/worktrees")
          ? {
              repos: [
                {
                  repoRoot: "/code/myapp",
                  repoName: "myapp",
                  worktrees: [WORKTREE_ROW],
                },
              ],
            }
          : {};
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          headers: { "Content-Type": "application/json" },
        }),
      );
    }) as unknown as typeof fetch;
    try {
      await renderApp(120, 24, { groupBy: "none" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "myapp",
            cwd: "/code/myapp",
            mainRepoRoot: "/code/myapp",
            tmuxPane: "%1",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      setup.mockInput.pressKey("W", { shift: true });
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
      // The scoped open filtered by repo; Tab widens and refetches without.
      expect(urls.some((u) => u.includes("repo="))).toBe(true);
      setup.mockInput.pressKey("s");
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();

      setup.mockInput.pressEnter();
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
      const before = urls.length;
      deliverEscape(setup.renderer);
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();

      const frame = setup.captureCharFrame();
      expect(frame).toContain("Worktrees");
      expect(frame).not.toContain("scope: ");
      const after = urls.slice(before);
      expect(after.some((u) => u.includes("/worktrees"))).toBe(false);
      expect(after.some((u) => u.includes("prune-candidates"))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // The control: a dialog the panel did NOT open cancels to wherever it was
  // opened from, marker-free.
  it("does not open the panel when cancelling a dialog opened with n", async () => {
    const { restore, frame } = await openPanel([WORKTREE_ROW]);
    try {
      setup.mockInput.pressKey("q");
      await frame();
      setup.mockInput.pressKey("n");
      expect(squish(await frame())).toContain(squish("New session"));
      deliverEscape(setup.renderer);
      await new Promise((r) => setTimeout(r, 0));
      const shown = await frame();
      expect(shown).not.toContain("Pull Requests");
    } finally {
      restore();
    }
  });

  it("reopens the panel after a confirmed hand-back as well", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: true,
      notes: reviewNotes,
    }));
    const occupied = {
      ...WORKTREE_ROW,
      sessions: [
        {
          id: "s1",
          agentType: "claude",
          status: "idle",
          tmuxPane: "%1",
          tmuxTarget: "w:0.1",
          pid: 1,
        },
      ],
    };
    const { restore, frame } = await openPanel([occupied]);
    try {
      setup.mockInput.pressKey("d");
      expect(squish(await frame())).toContain(squish("Send review comments"));
      setup.mockInput.pressKey("y");
      const after = await frame();
      expect(after).toContain("Worktrees");
    } finally {
      restore();
    }
  });

  /**
   * The DEFAULT shape for a worktree an isolated teammate holds: the daemon
   * folds a live subagent into its worktree's row as a synthetic session
   * (`${parent.id}:${agentId}`, carrying the parent's pane), and such a row
   * has that session and nothing else.
   *
   * A lookup by the composite id matches no session, which used to send the
   * review down the bare-worktree path — notes captured, nowhere to go — on
   * every teammate-only row, while the fold's own design points that row's
   * pane at the orchestrator a human can actually talk to.
   */
  it("hands a synthetic subagent row's notes back to the parent session", async () => {
    runHunkReviewSpy.mockImplementation(async () => ({
      ok: true,
      notes: reviewNotes,
    }));
    const { restore, frame } = await openPanel([
      {
        ...WORKTREE_ROW,
        sessions: [
          {
            id: "s1:agent-7",
            agentType: "claude",
            status: "working",
            // The PARENT's pane, exactly as the daemon writes it.
            tmuxPane: "%1",
            tmuxTarget: "w:0.1",
            pid: null,
          },
        ],
      },
    ]);
    try {
      setup.mockInput.pressKey("d");
      const shown = squish(await frame());
      expect(shown).toContain(squish("Send review comments"));
      expect(shown).not.toContain(squish("no agent to send to"));
    } finally {
      restore();
    }
  });

  // The jump leg of the same resolution. The synthetic row's pane is pinned
  // stale here so the two outcomes are distinguishable: resolving to the
  // parent jumps to the store's pane, failing to resolve jumps to the row's.
  it("jumps a synthetic subagent row through the parent's live session", async () => {
    const { restore: restoreExit } = withExitSpy();
    const { restore, frame } = await openPanel([
      {
        ...WORKTREE_ROW,
        sessions: [
          {
            id: "s1:agent-7",
            agentType: "claude",
            status: "working",
            tmuxPane: "%stale",
            tmuxTarget: "w:0.9",
            pid: null,
          },
        ],
      },
    ]);
    try {
      setup.mockInput.pressEnter();
      await frame();
      expect(switchToPaneSpy).toHaveBeenCalledTimes(1);
      expect(switchToPaneSpy.mock.calls[0]?.[0]).toBe("%1");
    } finally {
      restoreExit();
      restore();
    }
  });

  // Split only on a MISS: a real id that happens to contain a colon must not
  // be truncated onto a different session.
  it("prefers a whole id that contains a colon over its prefix", async () => {
    const { restore: restoreExit } = withExitSpy();
    const { restore, frame } = await openPanel(
      [
        {
          ...WORKTREE_ROW,
          sessions: [
            {
              id: "s1:odd",
              agentType: "claude",
              status: "idle",
              tmuxPane: "%stale",
              tmuxTarget: "w:0.9",
              pid: 3,
            },
          ],
        },
      ],
      // The seeded session keeps id `s1` on %1, so a split-always lookup
      // would land on it...
      {},
      // ...while the id the row actually names is a second, different
      // session on its own pane.
      [{ id: "s1:odd", tmuxPane: "%9" }],
    );
    try {
      setup.mockInput.pressEnter();
      await frame();
      expect(switchToPaneSpy).toHaveBeenCalledTimes(1);
      expect(switchToPaneSpy.mock.calls[0]?.[0]).toBe("%9");
    } finally {
      restoreExit();
      restore();
    }
  });
});

describe("repo scope across views", () => {
  let original: typeof fetch;
  beforeEach(() => {
    original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.includes("prune-candidates"))
        return Response.json({ candidates: [], skipped: [] });
      return Response.json({ repos: [], errors: [], headerPR: true });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = original;
  });
  const sessions = () => [
    mockEnrichedSession({
      id: "s1",
      project: "myapp",
      cwd: "/code/myapp",
      mainRepoRoot: "/code/myapp",
      tmuxPane: "%1",
      tmuxTarget: "dev:1.1",
    }),
    mockEnrichedSession({
      id: "s2",
      project: "other",
      cwd: "/code/other",
      mainRepoRoot: "/code/other",
      tmuxPane: "%2",
      tmuxTarget: "dev:1.2",
      status: "waiting",
    }),
  ];
  const frame = async () => {
    await new Promise((done) => setTimeout(done, 0));
    await setup.renderOnce();
    return setup.captureCharFrame();
  };

  // `h`/`l` cycle Sessions, Worktrees, PRs & issues: the key that leads from
  // the narrowed view back to Sessions.
  for (const [key, back] of [
    ["W", "h"],
    ["N", "l"],
  ] as const) {
    it(`${key} narrows only the view it opens; ${back} returns to the whole list`, async () => {
      await renderApp(120, 24, { groupBy: "none" });
      sseCallbacks!.onInit(sessions(), null);
      await frame();
      // `G`: the myapp row, last in the list (the waiting row leads the band).
      setup.mockInput.pressKey("G");
      await frame();
      setup.mockInput.pressKey(key);
      const jumped = (await frame()).split("\n")[0]!;
      expect(jumped).toContain("scope: myapp");
      // The filter is not the Sessions list's: its count stays whole.
      expect(jumped).toContain("Sessions (2) ");
      setup.mockInput.pressKey(back);
      const list = await frame();
      // Back on Sessions: the first tab, so no later tab carries the
      // accent bar.
      expect(list.split("\n")[0]).toStartWith("Sessions (2) ");
      expect(list.split("\n")[0]).not.toContain("━━");
      expect(list.split("\n")[0]).not.toContain("scope: ");
      expect(list).toContain("dev:1.1");
      expect(list).toContain("dev:1.2");
    });
  }

  const strip = async (key?: string) => {
    if (key) setup.mockInput.pressKey(key);
    return (await frame()).split("\n")[0]!;
  };
  const clickTab = async (label: string) => {
    await setup.mockMouse.click((await strip()).indexOf(label) + 1, 0);
    return strip();
  };

  it("does nothing on s in Sessions", async () => {
    await renderApp(120, 24, { groupBy: "none" });
    sseCallbacks!.onInit(sessions(), null);
    await strip("G");
    expect(await strip("s")).toStartWith("Sessions (2) ");
    const list = await frame();
    expect(list).not.toContain("scope: ");
    expect(list).toContain("dev:1.1");
    expect(list).toContain("dev:1.2");
  });

  it("carries the filter between Worktrees and PRs & issues, and ends it on Sessions", async () => {
    await renderApp(120, 24, { groupBy: "none" });
    sseCallbacks!.onInit(sessions(), null);
    await strip("G");
    // From Sessions, a key or a click opens on every repo.
    expect(await strip("l")).not.toContain("scope: ");
    await strip("h");
    expect(await clickTab("PRs & issues")).not.toContain("scope: ");
    await strip("q");

    expect(await strip("W")).toContain("scope: myapp");
    expect(await strip("l")).toContain("scope: myapp");
    expect(await clickTab("Worktrees")).toContain("scope: myapp");
    expect(await strip("N")).toContain("scope: myapp");
    // `q`, `l` past the last view, and a click all end it.
    for (const leave of ["q", "l", "click"]) {
      expect(await strip("N")).toContain("scope: myapp");
      const back =
        leave === "click" ? await clickTab("Sessions") : await strip(leave);
      expect(back).toStartWith("Sessions (2) ");
      expect(back).not.toContain("scope: ");
      expect(await strip("l")).not.toContain("scope: ");
      await strip("q");
    }
  });

  // What a daemon older than `noRemote` sends: still readable, as before.
  it("names the filter at 40 columns when GitHub gives the repo no rows", async () => {
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/prs" || url.pathname === "/issues")
        return Response.json({
          repos: [],
          errors: [
            {
              repoRoot: "/code/myapp",
              error: "This repository has no GitHub remote",
            },
          ],
        });
      return answer(input);
    }) as typeof fetch;
    await renderApp(40, 24, { groupBy: "none" });
    sseCallbacks!.onInit(sessions(), null);
    await strip("G");
    // The strip has no room for the repo and there is no header to carry it.
    expect(await strip("N")).not.toContain("myapp");
    const drawn = await frame();
    expect(drawn).toContain("Unavailable: This repository");
    expect(drawn).toContain("s all repos");
  });

  /** Answers the paths in `routes` and leaves the rest to the default. */
  const route = (
    routes: Record<string, () => Response | Promise<Response>>,
  ) => {
    const answer = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return routes[url.pathname]?.() ?? answer(input);
    }) as typeof fetch;
  };
  const listed = () =>
    Response.json({
      repos: [{ repoRoot: "/code/myapp", repoName: "myapp", worktrees: [] }],
    });
  const words = (drawn: string) => drawn.replace(/[\s│]+/g, " ");

  // The last entry is what still says the view is narrowed.
  for (const [surface, width, props, narrowed] of [
    ["a 100-column preview", 100, { initialPreview: true }, "s all repos"],
    ["a 40-column picker", 40, {}, "s all repos"],
    ["the sidebar", 32, { sidebar: true }, "PRs & issues · myapp"],
  ] as const) {
    it(`shows a GitHub error whole in ${surface} while the other read runs`, async () => {
      const error = "daemon is out of date (restart it: ccmux daemon restart)";
      route({
        "/worktrees": listed,
        "/prs": () =>
          Response.json({
            repos: [],
            errors: [{ repoRoot: "/code/myapp", error }],
          }),
        "/issues": () => new Promise<Response>(() => {}),
      });
      await renderApp(width, 24, { groupBy: "none", ...props });
      sseCallbacks!.onInit(sessions(), null);
      await strip("G");
      await strip("N");
      const drawn = await frame();
      expect(words(drawn)).toContain("Unavailable: daemon is out of date");
      expect(words(drawn)).toContain("ccmux daemon restart)");
      expect(drawn).toContain(narrowed);
    });
  }

  it("names the repo at 40 columns when a text filter matches nothing", async () => {
    route({ "/worktrees": listed });
    await renderApp(40, 24, { groupBy: "none" });
    sseCallbacks!.onInit(sessions(), null);
    await strip("G");
    await strip("N");
    await strip("/");
    expect(await strip("z")).not.toContain("myapp");
    expect(await frame()).toContain('Nothing matches "z" in myapp');
  });

  for (const key of ["W", "N"]) {
    it(`names the repo at 40 columns when the worktree read fails after ${key}`, async () => {
      route({ "/worktrees": () => new Response("", { status: 500 }) });
      await renderApp(40, 24, { groupBy: "none" });
      sseCallbacks!.onInit(sessions(), null);
      await strip("G");
      expect(await strip(key)).not.toContain("myapp");
      // The daemon is usually what is down, and its line paints over the view.
      sseCallbacks!.onConnectionStateChange("reconnecting");
      sseCallbacks!.onError("SSE connection failed");
      expect(await frame()).toContain("Couldn't read worktrees in myapp");
    });
  }

  it("opens every repo, saying why, from a row outside any repo", async () => {
    await renderApp(120, 24, { groupBy: "none" });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "scratch",
          cwd: "/tmp/scratch",
          tmuxPane: "%1",
        }),
      ],
      null,
    );
    await frame();
    for (const key of ["W", "N"]) {
      expect(await strip(key)).not.toContain("scope: ");
      expect(await frame()).toContain("No repo selected, showing all");
      await strip("q");
    }
  });
});

describe("previews in every view", () => {
  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));
  const row = {
    path: "/repo/wt/parking",
    name: "parking",
    repoRoot: "/repo",
    repoName: "repo",
    branch: "feat/parking",
    tip: "sha-parking",
    detached: false,
    isMain: false,
    locked: false,
    dirty: { dirty: true, modified: 1, untracked: 0 },
    upstream: null,
    sessions: [],
  };
  const pr = {
    number: 206,
    title: "park the renderer",
    url: "https://github.com/o/r/pull/206",
    author: "epilande",
    isDraft: false,
    reviewDecision: null,
    ciStatus: "none",
    headRefName: "feat/other",
    headRefOid: "sha-other",
    labels: [],
  };
  let original: typeof fetch;
  const asked: string[] = [];

  beforeEach(() => {
    asked.length = 0;
    original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      asked.push(url.pathname);
      if (url.pathname === "/worktrees/detail")
        return Response.json({
          ok: true,
          detail: {
            path: row.path,
            changes: [{ code: " M", path: "src/park.ts" }],
            total: 1,
            truncated: false,
            commits: [],
          },
        });
      if (url.pathname === "/worktrees/prune-candidates")
        return Response.json({ candidates: [], skipped: [] });
      if (url.pathname === "/worktrees")
        return Response.json({
          repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [row] }],
        });
      if (url.pathname === "/prs/detail")
        return Response.json({
          ok: true,
          detail: {
            number: 206,
            body: "Parks the renderer while hidden.",
            truncated: false,
            baseRefName: "main",
            additions: 1,
            deletions: 1,
            changedFiles: 1,
            checks: [],
          },
        });
      if (url.pathname === "/prs")
        return Response.json({
          repos: [{ repoRoot: "/repo", repoName: "repo", prs: [pr] }],
          errors: [],
        });
      return Response.json({ repos: [], errors: [], headerPR: true });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = original;
  });

  const frame = async (ms = 0) => {
    await settle(ms);
    await setup.renderOnce();
    return setup.captureCharFrame();
  };
  const footer = (text: string) => text.split("\n").at(-2) ?? "";

  it("previews the worktree under the cursor and scrolls it on Tab", async () => {
    await renderApp(160, 30, { groupBy: "none", initialPreview: true });
    setup.mockInput.pressKey("l");
    let text = await frame(250);
    expect(text).toContain("Changes (1)");
    expect(text).toContain("src/park.ts");
    // The Sessions preview is not left running under the panel.
    expect(text).not.toContain("Select a session to preview");

    setup.mockInput.pressKey("\t");
    text = await frame();
    expect(footer(text)).toContain("j/k scroll");
    // Focused, `x` reaches neither the panel nor a pane.
    setup.mockInput.pressKey("x");
    text = await frame();
    expect(text).not.toContain("Remove");
    expect(footer(text)).toContain("j/k scroll");

    setup.mockInput.pressKey("\t");
    text = await frame();
    expect(footer(text)).toContain("x remove");
  });

  it("previews the PR under the cursor in PRs & issues", async () => {
    await renderApp(160, 30, { groupBy: "none", initialPreview: true });
    setup.mockInput.pressKey("l");
    await frame(50);
    setup.mockInput.pressKey("l");
    let text = await frame(400);
    expect(text).toContain("#206 park the renderer");
    expect(text).toContain("Parks the renderer while hidden.");
    expect(asked).toContain("/prs/detail");

    setup.mockInput.pressKey("\t");
    text = await frame();
    expect(footer(text)).toContain("j/k scroll");
  });

  it("toggles the preview with P from a panel", async () => {
    await renderApp(160, 30, { groupBy: "none", initialPreview: true });
    setup.mockInput.pressKey("l");
    expect(await frame(250)).toContain("Changes (1)");
    setup.mockInput.pressKey("P");
    expect(await frame()).not.toContain("Changes (1)");
  });

  it("leaves focus behind when a view-strip click changes views", async () => {
    await renderApp(160, 30, { groupBy: "none", initialPreview: true });
    setup.mockInput.pressKey("l");
    await frame(250);
    setup.mockInput.pressKey("\t");
    let text = await frame();
    expect(footer(text)).toContain("j/k scroll");
    const strip = text.split("\n")[0]!;
    await setup.mockMouse.click(strip.indexOf("PRs & issues") + 1, 0);
    text = await frame(50);
    expect(footer(text)).not.toContain("j/k scroll");
    expect(footer(text)).toContain("q back");
  });
});

describe("one footer across views", () => {
  it("draws the same registry-built line, pinned four included, on every view", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.includes("prune-candidates"))
        return Response.json({ candidates: [], skipped: [] });
      return Response.json({ repos: [], errors: [], headerPR: true });
    }) as typeof fetch;
    try {
      await renderApp(150, 20, { groupBy: "none" });
      sseCallbacks!.onInit(
        [mockEnrichedSession({ id: "s1", tmuxPane: "%1" })],
        null,
      );
      const footer = async () => {
        await new Promise((done) => setTimeout(done, 0));
        await setup.renderOnce();
        const lines = setup.captureCharFrame().split("\n");
        // The bar's rule, then its line.
        expect(lines.at(-3)?.trim()).toMatch(/^─+$/);
        return lines.at(-2)!;
      };
      const sessions = await footer();
      for (const text of ["j/k nav", "h/l views", "? help"])
        expect(sessions).toContain(text);
      expect(sessions).toContain("q quit");
      expect(sessions).not.toContain(" repo");
      for (const text of [": more", "r restart", "x kill"])
        expect(sessions).toContain(text);
      setup.mockInput.pressKey("l");
      const worktrees = await footer();
      for (const text of ["j/k nav", "h/l views", "s this repo", "? help"])
        expect(worktrees).toContain(text);
      expect(worktrees).toContain("x remove");
      expect(worktrees).toContain("q back");
      setup.mockInput.pressKey("l");
      const start = await footer();
      for (const text of ["h/l views", "s this repo", "? help", "q back"])
        expect(start).toContain(text);
      // Same order: every hint the views share sits in the same sequence.
      const shared = ["j/k nav", "h/l views", "enter go", "? help"];
      for (const line of [sessions, worktrees, start]) {
        const at = shared.map((text) => line.indexOf(text));
        expect(at).toEqual([...at].sort((a, b) => a - b));
      }
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("the waiting count on the view tabs", () => {
  const waiting = (id: string, status: "waiting" | "idle") =>
    mockEnrichedSession({ id, status, tmuxPane: `%${id}` });

  it("stays up in every view, counts rows a search hides, and goes with the wait", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({
        repos: [],
        errors: [],
        candidates: [],
        skipped: [],
        worktrees: [],
        headerPR: true,
      })) as unknown as typeof fetch;
    try {
      await renderApp(80, 20, { groupBy: "none" });
      sseCallbacks!.onConnectionStateChange!("connected");
      const send = (status: "waiting" | "idle") =>
        sseCallbacks!.onInit(
          [waiting("1", status), waiting("2", status), waiting("3", "idle")],
          null,
        );
      const top = async () => {
        await new Promise((done) => setTimeout(done, 0));
        await setup.renderOnce();
        return setup.captureCharFrame().split("\n")[0]!.trimEnd();
      };
      send("waiting");
      // Sessions, Worktrees, PRs & issues, and round to Sessions.
      for (let i = 0; i < 4; i++) {
        expect(await top()).toEndWith("─ 2 waiting");
        setup.mockInput.pressKey("l");
      }
      send("idle");
      for (let i = 0; i < 3; i++) {
        expect(await top()).not.toContain("waiting");
        setup.mockInput.pressKey("h");
      }
      // The seven steps ended on Worktrees; the count also ignores a search.
      setup.mockInput.pressKey("q");
      await top();
      send("waiting");
      setup.mockInput.pressKey("/");
      await setup.mockInput.typeText("nothing-matches");
      expect(await top()).toContain("Sessions (0/3)");
      expect(await top()).toEndWith("─ 2 waiting");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("App with showTabs off", () => {
  let original: typeof fetch;
  beforeEach(() => {
    original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.includes("prune-candidates"))
        return Response.json({ candidates: [], skipped: [] });
      return Response.json({ repos: [], errors: [], headerPR: true });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = original;
  });

  const session = (n: number, project = "myapp") =>
    mockEnrichedSession({
      id: `s${n}`,
      project,
      cwd: `/code/${project}`,
      mainRepoRoot: `/code/${project}`,
      tmuxPane: `%${n}`,
      tmuxTarget: `dev:1.${n}`,
    });
  const lines = async () => {
    await new Promise((done) => setTimeout(done, 0));
    await setup.renderOnce();
    // The list is measured on the first pass and scrolled on the next.
    await setup.renderOnce();
    return setup.captureCharFrame().split("\n");
  };
  const press = async (key: string) => {
    setup.mockInput.pressKey(key);
    return lines();
  };
  const open = async (
    width = 120,
    sessions = [session(1), session(2), session(3, "other")],
    props: Record<string, unknown> = {},
    height = 20,
  ) => {
    await renderApp(width, height, {
      groupBy: "none",
      showTabs: false,
      ...props,
    });
    sseCallbacks!.onConnectionStateChange!("connected");
    sseCallbacks!.onInit(sessions, null);
    return lines();
  };
  /** A Claude invoke has no row of its own, only the count. */
  const invoke = (id: string) =>
    sseCallbacks!.onInvocationStarted!({
      type: "invocation_started",
      invocationId: id,
      agent: "claude",
      cwd: "/code/myapp",
      startedAt: "2024-01-15T12:00:00Z",
      timestamp: "2024-01-15T12:00:00Z",
    });
  const TAB_NAMES = /Sessions|Worktrees|PRs/;

  for (const width of [120, 80, 40]) {
    it(`gives the list the first line at ${width} columns`, async () => {
      const on = await open(width, undefined, { showTabs: true });
      const off = await open(width);
      expect(on[0]).toStartWith("Sessions ");
      // Everything under the tabs moves up one, footer aside.
      expect(off.slice(0, 4)).toEqual(on.slice(1, 5));
      expect(off.join("\n")).not.toMatch(TAB_NAMES);
    });
  }

  it("does nothing on h and l in any view, and offers them nowhere", async () => {
    const before = await open();
    expect(before.at(-2)).not.toContain("h/l");
    for (const key of ["h", "l"]) expect(await press(key)).toEqual(before);
    for (const [key, title] of [
      ["W", "Worktrees"],
      ["N", "PRs & issues"],
    ] as const) {
      const view = await press(key);
      expect(view[0]).toStartWith(`${title} · myapp ─`);
      expect(view.at(-2)).toContain("q back");
      expect(view.at(-2)).not.toContain("h/l");
      expect(await press("h")).toEqual(view);
      expect(await press("l")).toEqual(view);
      expect((await press("?")).join("\n")).not.toContain("next view");
      await press("?");
      await press("q");
    }
    expect((await press("?")).join("\n")).not.toContain("next view");
    await press("?");
    // The palette replays keys, so it must not offer the two dead ones.
    setup.mockInput.pressKey(":");
    await setup.mockInput.typeText("view");
    const palette = (await lines()).join("\n");
    expect(palette).not.toContain("Next view");
    expect(palette).not.toContain("Previous view");
  });

  it("opens W and N on the cursor's repo, names it, and goes back to Sessions", async () => {
    const list = await open();
    for (const keys of [["W"], ["N"], ["W", "N"], ["N", "W"]]) {
      let view: string[] = [];
      for (const key of keys) view = await press(key);
      const name = keys.at(-1) === "W" ? "Worktrees" : "PRs & issues";
      expect(view[0]).toStartWith(`${name} · myapp ─`);
      expect(view.at(-2)).toContain("s all repos");
      expect(await press("q")).toEqual(list);
    }
  });

  it("flips the repo filter with s, and the title says which", async () => {
    await open();
    expect((await press("N"))[0]).toStartWith("PRs & issues · myapp ─");
    expect((await press("s"))[0]).toStartWith("PRs & issues ─");
  });

  it("reaches both views from the palette", async () => {
    await open();
    for (const name of ["Worktrees", "PRs & issues"]) {
      setup.mockInput.pressKey(":");
      await lines();
      await setup.mockInput.typeText(name);
      await lines();
      setup.mockInput.pressEnter();
      await lines();
      expect((await lines())[0]).toStartWith(`${name} · myapp ─`);
      await press("q");
    }
  });

  it("brings the line back for each signal and no longer", async () => {
    const list = await open();
    const expectLine = async (text: string) => {
      const now = await lines();
      expect(now[0]).toMatch(/^─+ /);
      expect(now[0]!.trimEnd()).toEndWith(` ${text}`);
      expect(now[0]).not.toMatch(TAB_NAMES);
      // The rows only moved down one.
      expect(now[1]!.slice(4)).toBe(list[0]!.slice(4));
    };
    const health = (degraded: boolean) =>
      sseCallbacks!.onDaemonHealth!(
        degraded
          ? { degraded, reason: "ps failed", since: "2024-01-15T12:00:00Z" }
          : { degraded },
      );

    sseCallbacks!.onConnectionStateChange!("reconnecting");
    await expectLine("● reconnecting");
    sseCallbacks!.onConnectionStateChange!("connected");
    expect(await lines()).toEqual(list);

    health(true);
    await expectLine("▲ degraded");
    health(false);
    expect(await lines()).toEqual(list);

    invoke("inv_x");
    await expectLine("1 invoking");
    sseCallbacks!.onInvocationFinished!({
      type: "invocation_finished",
      timestamp: "2024-01-15T12:00:01Z",
      invocationId: "inv_x",
      agent: "claude",
      status: "succeeded",
      durationMs: 1000,
    });
    expect(await lines()).toEqual(list);

    // The attention band moves the rows, so only the line is compared.
    const wait = (status: "waiting" | "idle") =>
      sseCallbacks!.onInit([{ ...session(1), status }, session(2)], null);
    wait("waiting");
    expect((await lines())[0]!.trimEnd()).toEndWith("─ 1 waiting");
    wait("idle");
    expect((await lines()).join("\n")).not.toContain("waiting");
    sseCallbacks!.onInit([session(1), session(2), session(3, "other")], null);

    // A `V` range counts its marks as it grows.
    await press("V");
    await expectLine("1 marked");
    await press("j");
    await expectLine("2 marked");
    await press("V");
    await press("A");
    expect((await lines())[0]!.slice(4)).toBe(list[0]!.slice(4));
  });

  it("says how many rows f and a search hide", async () => {
    await open(120, [
      session(1),
      mockEnrichedSession({ ...session(2), status: "working" }),
    ]);
    const hidden = await press("f");
    expect(hidden[0]!.trimEnd()).toEndWith(" 1/2 shown · active");
    expect((await press("f"))[0]).not.toContain("shown");
    await press("/");
    await setup.mockInput.typeText("m");
    // Every row matches so far, so there is nothing to say.
    expect((await lines()).join("\n")).not.toContain("shown");
    await setup.mockInput.typeText("nothing-matches");
    const searching = await lines();
    expect(searching[0]!.trimEnd()).toEndWith(" 0/2 shown");
    expect(searching[1]).toContain("nothing-matches");
  });

  it("keeps the cursor's session and the click target when the line comes and goes", async () => {
    // Persistent, so picking a row does not end the process.
    await open(120, undefined, { persistent: true });
    await press("j");
    const rowOf = async (target: string) =>
      (await lines()).findIndex((line) => line.includes(target));
    const home = await rowOf("dev:1.2");
    for (const state of ["reconnecting", "connected"] as const) {
      sseCallbacks!.onConnectionStateChange!(state);
      switchToPaneSpy.mockClear();
      const y = await rowOf("dev:1.2");
      expect(y).toBe(state === "connected" ? home : home + 1);
      setup.mockInput.pressEnter();
      await lines();
      expect(switchToPaneSpy.mock.calls.map((c) => c[0])).toEqual(["%2"]);
      switchToPaneSpy.mockClear();
      await setup.mockMouse.click(20, y);
      await lines();
      expect(switchToPaneSpy.mock.calls.map((c) => c[0])).toEqual(["%2"]);
    }
  });

  it("does not scroll a wheeled list back to the cursor when the line appears", async () => {
    const many = Array.from({ length: 40 }, (_, i) => session(i + 1));
    await open(120, many);
    for (let i = 0; i < 12; i++) await setup.mockMouse.scroll(20, 6, "down");
    const before = await lines();
    expect(before.join("\n")).not.toContain("dev:1.1 ");
    invoke("inv_x");
    const after = await lines();
    expect(after[0]).toContain("1 invoking");
    expect(after[2]).toBe(before[1]!);
  });

  it("brings a wheeled list back to the cursor for a search, as with the tabs on", async () => {
    const many = Array.from({ length: 40 }, (_, i) => session(i + 1));
    await open(120, many);
    for (let i = 0; i < 12; i++) await setup.mockMouse.scroll(20, 6, "down");
    expect((await lines()).join("\n")).not.toContain("dev:1.1 ");
    await press("/");
    await setup.mockInput.typeText("myapp");
    expect((await lines()).join("\n")).toContain("dev:1.1 ");
  });

  it("keeps a cursor on the last drawn row in view when the line appears", async () => {
    const many = Array.from({ length: 40 }, (_, i) => session(i + 1));
    await open(120, many);
    for (let i = 0; i < 25; i++) await press("j");
    // Down, then back up until the cursor's row is the last above the footer.
    for (let i = 0; i < 3; i++) await setup.mockMouse.scroll(20, 6, "down");
    expect((await lines()).at(-4)).not.toContain("dev:1.26 ");
    for (let i = 0; i < 3; i++) await setup.mockMouse.scroll(20, 6, "up");
    expect((await lines()).at(-4)).toContain("dev:1.26 ");
    invoke("inv_x");
    expect((await lines()).join("\n")).toContain("dev:1.26 ");
  });

  it("changes nothing in the sidebar", async () => {
    const opts = { sidebar: true };
    const tour = async (showTabs: boolean) => {
      const seen = [await open(40, undefined, { ...opts, showTabs })];
      for (const key of ["l", "W", "l", "l", "h", "?"])
        seen.push(await press(key));
      return seen;
    };
    const off = await tour(false);
    expect(off).toEqual(await tour(true));
    expect(off[2]!.join("\n")).toContain("Worktrees · myapp");
    expect(off[3]!.join("\n")).toContain("PRs & issues · myapp");
  });
});

describe("App group rename and merge (#42)", () => {
  const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));
  const press = async (key: string, modifiers?: { ctrl?: boolean }) => {
    setup.mockInput.pressKey(key, modifiers);
    await settle();
    await setup.renderOnce();
  };
  const type = async (text: string) => {
    for (const ch of text) setup.mockInput.pressKey(ch);
    await settle();
    await setup.renderOnce();
  };
  const enter = async () => {
    setup.mockInput.pressEnter();
    await settle();
    await setup.renderOnce();
  };
  /** Clear the prompt's prefilled name (Ctrl+U deletes to line start). */
  const clear = () => press("u", { ctrl: true });

  /** Two project groups, alpha and beta, with the cursor on beta's header. */
  async function twoGroups(props: Record<string, unknown> = {}) {
    await renderApp(120, 24, {
      groupBy: "project",
      persistent: true,
      ...props,
    });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "alpha",
          cwd: "/code/alpha",
          tmuxPane: "%1",
        }),
        mockEnrichedSession({
          id: "s2",
          project: "beta",
          cwd: "/code/beta",
          tmuxPane: "%2",
        }),
      ],
      null,
    );
    await setup.renderOnce();
    // Rows: alpha header, s1, beta header, s2. The cursor starts on the
    // alpha header; two rows down is beta's.
    await press("j");
    await press("j");
  }

  const aliasWrites = () =>
    uiStateWrites.filter(
      (w): w is { groupAliases: unknown } =>
        typeof w === "object" && w !== null && "groupAliases" in w,
    );

  it("opens the prompt on e, prefilled with the group's name", async () => {
    await twoGroups();
    await press("e");
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Rename beta");
    expect(frame).toMatch(/›\s*beta/);
    expect(frame).toContain("enter rename · empty or esc cancels");
  });

  it("renames a group with e, a name and Enter", async () => {
    await twoGroups();
    await press("e");
    await clear();
    await type("Backend");
    await enter();
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("Rename beta");
    expect(frame).toContain("Backend");
    expect(aliasWrites().at(-1)).toMatchObject({
      groupAliases: { project: { beta: "Backend" } },
    });
  });

  it("merges two groups when one is renamed to the other's name", async () => {
    await twoGroups();
    await press("e");
    await clear();
    await type("alpha");
    await enter();
    const frame = setup.captureCharFrame();
    // One header holding both sessions, and no beta group left.
    expect(frame).toMatch(/[▾▸] alpha \(2\)/);
    expect(frame).not.toMatch(/[▾▸] beta/);
    expect(frame).toContain("Merged into alpha");
    expect(aliasWrites().at(-1)).toMatchObject({
      groupAliases: { project: { beta: "alpha" } },
    });
  });

  it("marks a renamed or merged header on the row itself", async () => {
    await twoGroups();
    const headerLine = (name: string) =>
      setup
        .captureCharFrame()
        .split("\n")
        .find((l) => new RegExp(`[▾▸] ${name} \\(`).test(l)) ?? "";
    // Under its own name, a header carries no marker.
    expect(headerLine("beta")).not.toMatch(/from|sources/);
    await press("e");
    await clear();
    await type("Backend");
    await enter();
    expect(headerLine("Backend")).toMatch(/Backend \(1\)\s+from beta/);
    await press("e");
    await clear();
    await type("alpha");
    await enter();
    expect(headerLine("alpha")).toMatch(/alpha \(2\)\s+2 sources/);
  });

  it("keeps a renamed header's marker in a narrow sidebar as a glyph", async () => {
    await renderApp(40, 24, { groupBy: "project", sidebar: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({ id: "s1", project: "alpha", tmuxPane: "%1" }),
        mockEnrichedSession({ id: "s2", project: "beta", tmuxPane: "%2" }),
      ],
      null,
    );
    await setup.renderOnce();
    await press("j");
    await press("j");
    await press("e");
    await clear();
    await type("a-much-longer-backend-name");
    await enter();
    // The toast card sits over the top rows; read the header once it goes.
    await settle(1_600);
    await setup.renderOnce();
    const line =
      setup
        .captureCharFrame()
        .split("\n")
        .find((l) => /[▾▸] a-much-longer/.test(l)) ?? "";
    expect(line).toMatch(/a-much-longer-backend-name \(1\)\s+\*/);
  });

  it("cancels on Esc without renaming anything", async () => {
    await twoGroups();
    await press("e");
    await clear();
    await type("Backend");
    deliverEscape(setup.renderer);
    await settle(30);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("Rename beta");
    expect(frame).not.toContain("Backend");
    expect(aliasWrites()).toEqual([]);
  });

  it("cancels on an empty name", async () => {
    await twoGroups();
    await press("e");
    await clear();
    await enter();
    expect(setup.captureCharFrame()).not.toContain("Rename beta");
    expect(aliasWrites()).toEqual([]);
  });

  it("keeps j and k as text in the prompt", async () => {
    await twoGroups();
    await press("e");
    await clear();
    await type("jk");
    await enter();
    expect(aliasWrites().at(-1)).toMatchObject({
      groupAliases: { project: { beta: "jk" } },
    });
  });

  it("renames the group of the selected session row", async () => {
    await twoGroups();
    await press("j"); // s2, in beta
    await press("e");
    expect(setup.captureCharFrame()).toContain("Rename beta");
  });

  it("renames from the sidebar, where the : palette is not offered", async () => {
    await renderApp(34, 24, { groupBy: "project", sidebar: true });
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({ id: "s1", project: "alpha", tmuxPane: "%1" }),
        mockEnrichedSession({ id: "s2", project: "beta", tmuxPane: "%2" }),
      ],
      null,
    );
    await setup.renderOnce();
    await press("j");
    await press("j");
    await press("e");
    expect(setup.captureCharFrame()).toContain("Rename beta");
    await clear();
    await type("Backend");
    await enter();
    expect(setup.captureCharFrame()).toContain("Backend");
    expect(aliasWrites().at(-1)).toMatchObject({
      groupAliases: { project: { beta: "Backend" } },
    });
  });

  it("toasts instead of opening when there are no groups", async () => {
    await renderApp(120, 24, { groupBy: "none", persistent: true });
    sseCallbacks!.onInit(
      [mockEnrichedSession({ id: "s1", project: "alpha", tmuxPane: "%1" })],
      null,
    );
    await setup.renderOnce();
    await press("e");
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("Rename");
    expect(frame).toContain("Grouping is off");
  });

  describe("from the : palette", () => {
    it("opens the rename prompt from Rename group…", async () => {
      await twoGroups();
      await press(":");
      await type("rename group");
      await enter();
      // The row replays `e`, on the next microtask.
      await settle();
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).not.toContain("Type a command");
      expect(frame).toContain("Rename beta");
      await clear();
      await type("Backend");
      await enter();
      expect(aliasWrites().at(-1)).toMatchObject({
        groupAliases: { project: { beta: "Backend" } },
      });
    });

    it("closes the prompt on Esc without running a command", async () => {
      await twoGroups();
      await press(":");
      await type("rename group");
      await enter();
      await settle();
      await setup.renderOnce();
      deliverEscape(setup.renderer);
      await settle(30);
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).not.toContain("Rename beta");
      expect(frame).not.toContain("Type a command");
      expect(aliasWrites()).toEqual([]);
    });

    it("resets a group's name from Reset group name", async () => {
      await twoGroups();
      await press("e");
      await clear();
      await type("alpha");
      await enter();
      // The cursor followed beta onto the merged alpha header.
      expect(setup.captureCharFrame()).not.toMatch(/[▾▸] beta/);
      await press(":");
      await type("reset group name");
      await enter();
      const frame = setup.captureCharFrame();
      expect(frame).toMatch(/[▾▸] alpha \(1\)/);
      expect(frame).toMatch(/[▾▸] beta \(1\)/);
      expect(aliasWrites().at(-1)).toMatchObject({ groupAliases: {} });
    });
  });

  describe("from the group menu", () => {
    it("offers Rename group, and Reset name only on a renamed group", async () => {
      await twoGroups();
      await press("m");
      let frame = setup.captureCharFrame();
      expect(frame).toContain("Rename group");
      expect(frame).not.toContain("Reset name");
      await press("m");

      await press("e");
      await clear();
      await type("Backend");
      await enter();
      await press("m");
      frame = setup.captureCharFrame();
      expect(frame).toContain("Rename group");
      expect(frame).toContain("Reset name");
    });

    it("opens the prompt from Rename group", async () => {
      await twoGroups();
      await press("m");
      // Collapse, New session, then Rename group.
      await press("j");
      await press("j");
      await enter();
      expect(setup.captureCharFrame()).toContain("Rename beta");
    });
  });

  it("follows another instance's rename through state.json in a picker", async () => {
    const stateFile = join(appTestDir, "state.json");
    try {
      await twoGroups();
      writeFileSync(
        stateFile,
        JSON.stringify({ groupAliases: { project: { beta: "Backend" } } }),
      );
      // The watcher debounces 200ms after chokidar sees the write.
      for (let i = 0; i < 40; i++) {
        await settle(50);
        await setup.renderOnce();
        if (setup.captureCharFrame().includes("Backend")) break;
      }
      expect(setup.captureCharFrame()).toContain("Backend");
    } finally {
      rmSync(stateFile, { force: true });
    }
  });
});

describe("App interrupt (i)", () => {
  type Reply = { status: number; body: Record<string, unknown> };
  /** Capture every `/interrupt` POST and answer it with `reply(id)`; every
   *  other request (startup hydration, `/server-info`) gets `serverInfo`. */
  function withInterruptFetch(
    reply: (id: string) => Reply = () => ({
      status: 200,
      body: { success: true },
    }),
    serverSocket: string | null = null,
  ) {
    const interrupted: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const match = String(url).match(/\/sessions\/([^/]+)\/interrupt$/);
      if (match && init?.method === "POST") {
        const id = decodeURIComponent(match[1]!);
        interrupted.push(id);
        const { status, body } = reply(id);
        return Response.json(body, { status });
      }
      if (String(url).includes("/server-info")) {
        return Response.json({ socketPath: serverSocket });
      }
      return Response.json({});
    }) as unknown as typeof fetch;
    return { interrupted, restore: () => (globalThis.fetch = original) };
  }

  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
    }
  };

  const frame = () => squish(setup.captureCharFrame());

  /** alpha working, beta idle, gamma working: three rows with panes. */
  async function renderBoard(
    sessions = [
      { id: "s1", project: "alpha", tmuxPane: "%10", status: "working" },
      { id: "s2", project: "beta", tmuxPane: "%20", status: "idle" },
      { id: "s3", project: "gamma", tmuxPane: "%30", status: "working" },
    ] as Record<string, unknown>[],
  ) {
    await renderApp(120, 20, { groupBy: "none" });
    sseCallbacks!.onInit(
      sessions.map((s) =>
        mockEnrichedSession({ cwd: `/code/${String(s.project)}`, ...s }),
      ),
      null,
    );
    await setup.renderOnce();
  }

  async function press(key: string) {
    setup.mockInput.pressKey(key);
    await settle();
  }

  it("interrupts the selected working row through the daemon", async () => {
    const { interrupted, restore } = withInterruptFetch();
    try {
      await renderBoard();
      // The cursor starts on alpha, which is working.
      await press("i");
      expect(interrupted).toEqual(["s1"]);
      expect(frame()).toContain(squish("Interrupted 1 session"));
    } finally {
      restore();
    }
  });

  it("sends nothing for a selected row that is not working, and says why", async () => {
    const { interrupted, restore } = withInterruptFetch();
    try {
      await renderBoard();
      await press("j"); // beta, idle
      await press("i");
      expect(interrupted).toEqual([]);
      expect(frame()).toContain(squish("Nothing to interrupt (not working)"));
    } finally {
      restore();
    }
  });

  it("does nothing on a group header, like r", async () => {
    const { interrupted, restore } = withInterruptFetch();
    try {
      await renderApp(120, 20, { groupBy: "project" });
      sseCallbacks!.onInit(
        [
          mockEnrichedSession({
            id: "s1",
            project: "alpha",
            cwd: "/code/alpha",
            tmuxPane: "%10",
            status: "working",
          }),
        ],
        null,
      );
      await setup.renderOnce();
      await press("i"); // the cursor starts on the header
      expect(interrupted).toEqual([]);
      expect(frame()).not.toContain(squish("interrupt"));
    } finally {
      restore();
    }
  });

  it("acts on the marks over the cursor row, interrupting only working rows", async () => {
    const { interrupted, restore } = withInterruptFetch();
    try {
      await renderBoard();
      await press("a"); // mark all three
      await press("j"); // the cursor on idle beta must not narrow it to beta
      await press("i");
      expect(interrupted.sort()).toEqual(["s1", "s3"]);
      expect(frame()).toContain(squish("Interrupted 2 · 1 not working"));
    } finally {
      restore();
    }
  });

  it("leaves invoke, paneless and background rows out of a bulk interrupt", async () => {
    const { interrupted, restore } = withInterruptFetch();
    try {
      await renderBoard([
        { id: "s1", project: "alpha", tmuxPane: "%10", status: "working" },
        { id: "s2", project: "beta", tmuxPane: "%20", status: "idle" },
        {
          id: "s3",
          project: "gamma",
          tmuxPane: "%30",
          status: "working",
          originInvocationId: "inv_gamma",
        },
        {
          id: "s4",
          project: "delta",
          tmuxPane: null,
          status: "working",
          trackingMode: "background",
        },
      ]);
      await press("a");
      await press("i");
      expect(interrupted).toEqual(["s1"]);
      // Mixed reasons read as one count.
      expect(frame()).toContain(squish("Interrupted 1 · 3 skipped"));
    } finally {
      restore();
    }
  });

  it("toasts and sends nothing when no mark is working", async () => {
    const { interrupted, restore } = withInterruptFetch();
    try {
      await renderBoard([
        { id: "s1", project: "alpha", tmuxPane: "%10", status: "idle" },
        { id: "s2", project: "beta", tmuxPane: "%20", status: "waiting" },
      ]);
      await press("a");
      await press("i");
      expect(interrupted).toEqual([]);
      expect(frame()).toContain(squish("Nothing to interrupt (2 not working)"));
    } finally {
      restore();
    }
  });

  it("keeps the marks: an interrupt stops a turn and ends nothing", async () => {
    const { restore } = withInterruptFetch();
    try {
      await renderBoard();
      await press("a");
      await press("i");
      expect(frame()).toContain(squish("3 marked"));
    } finally {
      restore();
    }
  });

  it("ends an open V range, then interrupts the marks it made", async () => {
    const { interrupted, restore } = withInterruptFetch();
    try {
      await renderBoard();
      await press("V"); // on alpha
      await press("j"); // alpha + beta
      expect(frame()).toContain(squish("j/k extend"));
      await press("i");
      expect(interrupted).toEqual(["s1"]);
      expect(frame()).not.toContain(squish("j/k extend"));
      expect(frame()).toContain(squish("2 marked"));
    } finally {
      restore();
    }
  });

  it("leaves a double-tap to the daemon, whose refusal reads as just sent", async () => {
    const { interrupted, restore } = withInterruptFetch(() => ({
      status: 429,
      body: { reason: "cooldown", error: "Session was just interrupted" },
    }));
    try {
      await renderBoard([
        { id: "s1", project: "alpha", tmuxPane: "%10", status: "working" },
        { id: "s3", project: "gamma", tmuxPane: "%30", status: "working" },
      ]);
      await press("a");
      await press("i");
      expect(interrupted.sort()).toEqual(["s1", "s3"]);
      expect(frame()).toContain(squish("Nothing to interrupt (2 just sent)"));
    } finally {
      restore();
    }
  });

  it("shows the daemon's own words when the only row fails", async () => {
    const { restore } = withInterruptFetch(() => ({
      status: 500,
      body: { reason: "send-failed", error: "tmux send-keys failed" },
    }));
    try {
      await renderBoard();
      await press("i");
      expect(frame()).toContain(squish("Interrupt failed: tmux send-keys"));
    } finally {
      restore();
    }
  });

  it("refuses a pane on a different tmux server before sending anything", async () => {
    const originalTmux = process.env.TMUX;
    process.env.TMUX = "/tmp/consumer-sock,1,0";
    const { interrupted, restore } = withInterruptFetch(
      undefined,
      "/tmp/daemon-sock",
    );
    try {
      await renderBoard();
      await settle(); // let /server-info land
      await press("i");
      expect(interrupted).toEqual([]);
      // The toast wraps; its first line carries the reason.
      expect(frame()).toContain(squish("Target pane is on a different tmux"));
    } finally {
      restore();
      if (originalTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = originalTmux;
    }
  });

  it("leaves Shift+I unbound", async () => {
    const { interrupted, restore } = withInterruptFetch();
    try {
      await renderBoard();
      setup.mockInput.pressKey("I");
      await settle();
      expect(interrupted).toEqual([]);
    } finally {
      restore();
    }
  });
});

describe("other tmux sessions", () => {
  const settle = () => Bun.sleep(5);

  async function openWithOrdinary(props: Record<string, unknown> = {}) {
    await renderApp(props.sidebar ? 40 : 120, 20, props);
    sseCallbacks!.onInit(
      [mockEnrichedSession({ id: "a", project: "app", tmuxPane: "%1" })],
      null,
    );
    sseCallbacks!.onOrdinaryTmuxSessions!([
      { id: "$3", name: "docs" },
      { id: "$4", name: "builds" },
    ]);
    await setup.renderOnce();
  }
  const press = async (...keys: string[]) => {
    for (const key of keys) setup.mockInput.pressKey(key);
    await settle();
    await setup.renderOnce();
    return setup.captureCharFrame();
  };

  for (const sidebar of [false, true]) {
    it(`t toggles the section and Enter goes to its row (${sidebar ? "sidebar" : "picker"})`, async () => {
      const { exitSpy, restore } = withExitSpy();
      try {
        await openWithOrdinary({ sidebar });
        expect(setup.captureCharFrame()).not.toContain("docs");
        const shown = await press("t");
        expect(shown).toContain("▾ other tmux (2)");
        expect(shown.indexOf("builds")).toBeGreaterThan(shown.indexOf("app"));
        expect(shown.indexOf("docs")).toBeGreaterThan(shown.indexOf("builds"));

        await press("G");
        setup.mockInput.pressEnter();
        await settle();
        expect(switchToSessionSpy.mock.calls).toEqual([["$3"]]);
        expect(exitSpy).toHaveBeenCalledTimes(sidebar ? 0 : 1);

        expect(await press("t")).not.toContain("builds");
        await Bun.sleep(350);
        expect(uiStateWrites).toContainEqual({ showOrdinarySessions: false });
      } finally {
        restore();
      }
    });
  }

  it("highlights a searched name and goes to it on Enter", async () => {
    const { restore } = withExitSpy();
    try {
      await openWithOrdinary({ showOrdinarySessions: true });
      const frame = await press("/", "d", "o", "c");
      expect(frame).toContain("docs");
      expect(frame).not.toContain("builds");
      const lit = setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .filter((span) => span.fg.equals(RGBA.fromHex(theme.yellow)))
        .map((span) => span.text);
      expect(lit).toContain("doc");
      setup.mockInput.pressEnter();
      await settle();
      expect(switchToSessionSpy.mock.calls).toEqual([["$3"]]);
    } finally {
      restore();
    }
  });

  it("stays open and says why when the switch fails", async () => {
    const { exitSpy, restore } = withExitSpy();
    try {
      switchToSessionSpy.mockImplementation(async () => "switch-failed");
      await openWithOrdinary({ showOrdinarySessions: true });
      await press("G");
      setup.mockInput.pressEnter();
      expect(squish(await press())).toContain("Failedtoswitch");
      expect(exitSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("offers an ordinary row none of the agent actions", async () => {
    await openWithOrdinary({
      showOrdinarySessions: true,
      initialPreview: true,
    });
    const before = await press("G");
    expect(before).toContain("No agent in this tmux session");
    for (const key of ["m", "x", "r", "J", "K", "<", ">"])
      expect(await press(key)).toBe(before);
    expect(switchToSessionSpy).not.toHaveBeenCalled();
  });

  it("leaves o to Open on GitHub", async () => {
    await openWithOrdinary();
    expect(await press("o")).toContain("No GitHub PR on this row");
    expect(setup.captureCharFrame()).not.toContain("other tmux");
  });

  it("fits its whole header in a 30-column sidebar", async () => {
    await renderApp(30, 30, { sidebar: true, showOrdinarySessions: true });
    sseCallbacks!.onInit([], null);
    sseCallbacks!.onOrdinaryTmuxSessions!(
      Array.from({ length: 12 }, (_, i) => ({ id: `$${i}`, name: `s${i}` })),
    );
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("▾ other tmux (12)");
  });
});

describe("App upgrade notice", () => {
  const TITLE = "ccmux 1.5: some keys changed";
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 0));
      await setup.renderOnce();
    }
    return setup.captureCharFrame();
  };
  const open = async (props: Record<string, unknown> = {}) => {
    await renderApp(100, 24, { groupBy: "project", ...props });
    sseCallbacks!.onInit(
      ["alpha", "beta"].map((project, i) =>
        mockEnrichedSession({
          id: `s${i}`,
          project,
          cwd: `/code/${project}`,
          tmuxPane: `%${i}`,
        }),
      ),
      null,
    );
    return settle();
  };

  it("does not open unless it is due", async () => {
    expect(await open()).not.toContain(TITLE);
  });

  // The untouched board is the expectation: its cursor, marks, collapsed
  // groups, view and dialogs are all in the frame, so any key that also
  // reached the list would show. Enter collapses the header under the cursor,
  // and Esc and q exit.
  for (const [name, dismiss] of [
    ["Enter", () => setup.mockInput.pressEnter()],
    ["Esc", () => deliverEscape(setup.renderer)],
    ["q", () => setup.mockInput.pressKey("q")],
    ["a click", () => setup.mockMouse.click(50, 12)],
  ] as const) {
    it(`goes away on ${name} and nothing under it moves`, async () => {
      const { exitSpy, restore } = withExitSpy();
      try {
        const untouched = await open();
        const onUpgradeNoticeDismissed = mock(() => {});
        expect(await open({ onUpgradeNoticeDismissed })).toContain(TITLE);
        await dismiss();
        expect(await settle()).toBe(untouched);
        expect(onUpgradeNoticeDismissed).toHaveBeenCalledTimes(1);
        expect(exitSpy).not.toHaveBeenCalled();
        expect(switchToPaneSpy).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    });
  }

  it("swallows every other key and stays open", async () => {
    const untouched = await open();
    const onUpgradeNoticeDismissed = mock(() => {});
    const shown = await open({ onUpgradeNoticeDismissed });
    for (const key of [" ", "h", "l", "j", "x", "a", "W", "N", ":", "?", "/"]) {
      setup.mockInput.pressKey(key);
      expect(await settle()).toBe(shown);
    }
    expect(onUpgradeNoticeDismissed).not.toHaveBeenCalled();
    setup.mockInput.pressEnter();
    expect(await settle()).toBe(untouched);
  });

  it("gives the keys back once dismissed", async () => {
    await open({ onUpgradeNoticeDismissed: () => {} });
    setup.mockInput.pressEnter();
    await settle();
    // The first header is under the cursor: Enter now folds it.
    expect(setup.captureCharFrame()).toContain("▾ alpha");
    setup.mockInput.pressEnter();
    expect(await settle()).toContain("▸ alpha");
  });

  it("keeps clicks off the rows and tabs around it", async () => {
    const shown = await open({ onUpgradeNoticeDismissed: () => {} });
    await setup.mockMouse.click(3, 2);
    await setup.mockMouse.click(20, 0);
    expect(await settle()).toBe(shown);
    expect(switchToPaneSpy).not.toHaveBeenCalled();
  });
});

describe("a picker window nobody is viewing", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("stops polling the preview until its window is viewed again", async () => {
    mockPickerViewed = false;
    await renderApp(120, 20, { groupBy: "none", initialPreview: true });
    sseCallbacks!.onInit(
      [mockEnrichedSession({ id: "s1", tmuxPane: "%10" })],
      "%10",
    );
    await wait(200); // past the capture made on selection
    captureCount = 0;
    await wait(1100); // past the first unfocused poll
    expect(captureCount).toBe(0);

    mockPickerViewed = true;
    setup.renderer.emit("focus");
    await wait(350); // the visibility debounce
    expect(captureCount).toBe(1);
  });
});

describe("what App asks the daemon to refresh", () => {
  let original: typeof fetch;
  let polls: URL[] = [];
  beforeEach(() => {
    original = globalThis.fetch;
    polls = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.startsWith("/repo-facts")) polls.push(url);
      if (url.pathname.includes("prune-candidates"))
        return Response.json({ candidates: [], skipped: [] });
      const repo = { repoRoot: "/code/myapp", repoName: "myapp" };
      if (url.pathname === "/worktrees")
        return Response.json({
          repos: [
            {
              ...repo,
              worktrees: [
                {
                  ...repo,
                  path: "/code/myapp",
                  name: "myapp",
                  branch: "main",
                  tip: "abc",
                  detached: false,
                  isMain: true,
                  locked: false,
                  dirty: { dirty: false, modified: 0, untracked: 0 },
                  upstream: null,
                  sessions: [],
                },
              ],
            },
          ],
        });
      return Response.json({ repos: [], errors: [], headerPR: true });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = original;
  });

  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((done) => setTimeout(done, 0));
      await setup.renderOnce();
    }
  };
  const press = async (key: string) => {
    setup.mockInput.pressKey(key);
    await settle();
  };
  /** One project group, with the cursor on its header. */
  const open = async (props: Record<string, unknown>) => {
    await renderApp(120, 20, {
      groupBy: "project",
      persistent: true,
      initialPreview: false,
      ...props,
    });
    sseCallbacks!.onConnectionStateChange!("connected");
    sseCallbacks!.onInit(
      [
        mockEnrichedSession({
          id: "s1",
          project: "myapp",
          cwd: "/code/myapp",
          mainRepoRoot: "/code/myapp",
          worktreeRoot: "/code/myapp",
          tmuxPane: "%1",
        }),
      ],
      null,
    );
    await settle();
  };
  /** What the next read asks for, which `R` makes at once. */
  const asked = async () => {
    polls = [];
    await press("R");
    const query = polls.at(-1)?.searchParams;
    return {
      issues: query?.get("sources") === "1",
      counts: query?.get("counts") === "1",
    };
  };

  it("stops asking in a window nobody is viewing, until it is shown", async () => {
    await open({});
    expect(polls.length).toBeGreaterThan(0);
    // Switched away: tmux says so, with no key and no preview open.
    mockPickerViewed = false;
    setup.renderer.emit("blur");
    await Bun.sleep(350); // the visibility debounce
    polls = [];
    await Bun.sleep(2_300); // past a poll
    expect(polls).toHaveLength(0);

    mockPickerViewed = true;
    setup.renderer.emit("focus");
    await Bun.sleep(350);
    expect(polls.length).toBeGreaterThan(0);
  });

  it("notices both ways on its own, with no event from tmux", async () => {
    await open({});
    mockPickerViewed = false;
    await Bun.sleep(4_300); // the check while shown
    polls = [];
    await Bun.sleep(2_300); // past a poll
    expect(polls).toHaveLength(0);
    mockPickerViewed = true;
    await Bun.sleep(2_500); // the check while hidden
    expect(polls.length).toBeGreaterThan(0);
  }, 15_000);

  it("asks for counts, not issues, on Sessions with the tab strip", async () => {
    await open({});
    expect(await asked()).toEqual({ issues: false, counts: true });
  });

  it("asks for neither on Sessions with showTabs off, or in the sidebar", async () => {
    await open({ showTabs: false });
    expect(await asked()).toEqual({ issues: false, counts: false });
    await open({ sidebar: true });
    expect(await asked()).toEqual({ issues: false, counts: false });
  });

  for (const props of [{ showTabs: false }, { sidebar: true }])
    it(`asks for issues only while PRs & issues is open, with ${JSON.stringify(props)}`, async () => {
      await open(props);
      await press("N");
      // Narrowed to the cursor's repo, whose header reads `(n of total)`.
      expect(await asked()).toEqual({ issues: true, counts: true });
      await press("s");
      expect(await asked()).toEqual({ issues: true, counts: false });
      await press("q");
      expect(await asked()).toEqual({ issues: false, counts: false });
    });

  it("asks for counts while a repo's preview shows them", async () => {
    await open({ showTabs: false, initialPreview: true });
    expect(setup.captureCharFrame()).toContain("│");
    expect(await asked()).toEqual({ issues: false, counts: true });
    await press("j");
    expect(await asked()).toEqual({ issues: false, counts: false });
    await press("k");
    expect(await asked()).toEqual({ issues: false, counts: true });
    await press("P");
    expect(await asked()).toEqual({ issues: false, counts: false });
  });

  it("asks for counts in Worktrees while the cursor is on a repo header", async () => {
    await open({ showTabs: false, initialPreview: true });
    await press("W");
    expect(await asked()).toEqual({ issues: false, counts: false });
    await press("k");
    expect(await asked()).toEqual({ issues: false, counts: true });
    await press("q");
    await press("P");
    expect(await asked()).toEqual({ issues: false, counts: false });
  });
});
