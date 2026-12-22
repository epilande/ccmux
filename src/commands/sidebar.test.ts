import { describe, it, expect } from "bun:test";
import {
  parseToggleState,
  parseAutoOpenHook,
  parseSidebarPaneIds,
  parseResizeHook,
  resizeHookCommand,
  spawnDelaySeconds,
  ccmuxPortEnvPrefix,
  sidebarSpawnCmd,
} from "./sidebar";
import { SIDEBAR_PANE_CONDITION } from "../lib/pane-role";
import { PANE_FIELD_SEP } from "../lib/tmux-format";

// Joins fields with the same separator the production format strings use.
const row = (...fields: string[]) => fields.join(PANE_FIELD_SEP);

// PANE_ROLE_FIELDS values: option, pane pid, start command.
const PLAIN = ["", "1", "/bin/zsh"];
const SIDEBAR = [`sidebar:${process.pid}:1`, "1", "/bin/zsh"];

describe("parseToggleState", () => {
  it("extracts sidebar panes, windows, and non-sidebar paths", () => {
    // Format: "#{pane_id}<sep>#{session_name}:#{window_index}<sep>#{pane_current_path}<sep>#{session_attached}<sep>#{window_active}<sep>PANE_ROLE_FIELDS"
    const output = [
      row("%0", "main:0", "/home/user/project-a", "1", "1", ...PLAIN),
      row("%1", "main:0", "/somewhere/else", "1", "1", ...SIDEBAR),
      row("%2", "main:1", "/home/user/project-b", "1", "0", ...PLAIN),
      row("%3", "work:0", "/somewhere/else", "0", "1", ...SIDEBAR),
      row("%4", "work:0", "/home/user/work", "0", "1", ...PLAIN),
    ].join("\n");
    const result = parseToggleState(output);
    expect(result.sidebarPaneIds).toEqual(["%1", "%3"]);
    expect(result.sidebarWindows).toEqual(new Set(["main:0", "work:0"]));
    expect(result.windows).toEqual(
      new Map([
        ["main:0", "/home/user/project-a"],
        ["main:1", "/home/user/project-b"],
        ["work:0", "/home/user/work"],
      ]),
    );
  });

  it("marks active windows of attached sessions only", () => {
    const output = [
      // attached session, active window -> priority
      row("%0", "main:0", "/a", "1", "1", ...PLAIN),
      // attached session, inactive window
      row("%1", "main:1", "/b", "1", "0", ...PLAIN),
      // detached session, active window -> not priority
      row("%2", "work:0", "/c", "0", "1", ...PLAIN),
    ].join("\n");
    const result = parseToggleState(output);
    expect(result.activeWindows).toEqual(new Set(["main:0"]));
  });

  it("leaves activeWindows empty when attachment fields are absent", () => {
    const output = row("%0", "main:0", "/home/user");
    const result = parseToggleState(output);
    expect(result.activeWindows).toEqual(new Set());
    expect(result.windows.get("main:0")).toBe("/home/user");
  });

  it("uses first non-sidebar pane path per window", () => {
    const output = [
      row("%0", "main:0", "/wrong/path", "1", "1", ...SIDEBAR),
      row("%1", "main:0", "/correct/path", "1", "1", ...PLAIN),
      row("%2", "main:0", "/other/path", "1", "1", ...PLAIN),
    ].join("\n");
    const result = parseToggleState(output);
    expect(result.windows.get("main:0")).toBe("/correct/path");
  });

  it("returns empty results for no sidebars", () => {
    const output = [
      row("%0", "main:0", "/home/user", "1", "1", ...PLAIN),
      row("%1", "main:1", "/home/user/code", "1", "0", ...PLAIN),
    ].join("\n");
    const result = parseToggleState(output);
    expect(result.sidebarPaneIds).toEqual([]);
    expect(result.sidebarWindows).toEqual(new Set());
    expect(result.windows.size).toBe(2);
  });

  it("returns empty results for empty output", () => {
    const result = parseToggleState("");
    expect(result.sidebarPaneIds).toEqual([]);
    expect(result.sidebarWindows).toEqual(new Set());
    expect(result.activeWindows).toEqual(new Set());
    expect(result.windows.size).toBe(0);
  });

  it("handles sidebar-only windows (no non-sidebar pane path)", () => {
    const output = row("%0", "main:0", "/some/path", "1", "1", ...SIDEBAR);
    const result = parseToggleState(output);
    expect(result.sidebarPaneIds).toEqual(["%0"]);
    expect(result.sidebarWindows).toEqual(new Set(["main:0"]));
    expect(result.windows.has("main:0")).toBe(false);
  });
});

describe("spawnDelaySeconds", () => {
  it("delays the first background batch past the active-window head start", () => {
    expect(spawnDelaySeconds(0)).toBeCloseTo(0.7);
    expect(spawnDelaySeconds(3)).toBeCloseTo(0.7);
  });

  it("staggers subsequent batches by the batch step", () => {
    expect(spawnDelaySeconds(4)).toBeCloseTo(0.95);
    expect(spawnDelaySeconds(7)).toBeCloseTo(0.95);
    expect(spawnDelaySeconds(8)).toBeCloseTo(1.2);
  });
});

describe("parseAutoOpenHook", () => {
  it("detects registered hook", () => {
    const output = [
      "after-new-session[0] -> run-shell 'some command'",
      "after-new-window[99] -> split-window -fhbd -l 30 -c '#{pane_current_path}' 'sleep 0.1 && exec ccmux sidebar'",
    ].join("\n");
    expect(parseAutoOpenHook(output)).toBe(true);
  });

  it("recognizes a surviving session hook for width updates", () => {
    const output =
      "after-new-session[99] split-window -fhbd -l 30 'sleep 0.1 && exec ccmux sidebar'";
    expect(parseAutoOpenHook(output)).toBe(true);
  });

  it("returns false when hook is absent", () => {
    const output = "after-new-session[0] -> run-shell 'some command'";
    expect(parseAutoOpenHook(output)).toBe(false);
  });

  it("returns false when index exists but no sidebar", () => {
    const output = "after-new-window[99] -> run-shell 'other command'";
    expect(parseAutoOpenHook(output)).toBe(false);
  });

  it("returns false for empty output", () => {
    expect(parseAutoOpenHook("")).toBe(false);
  });

  it("returns false when keywords match on different lines", () => {
    const output = [
      "after-new-window[99] -> run-shell 'unrelated command'",
      "after-new-session[0] -> run-shell 'ccmux sidebar'",
    ].join("\n");
    expect(parseAutoOpenHook(output)).toBe(false);
  });
});

describe("parseSidebarPaneIds", () => {
  it("extracts sidebar pane IDs from mixed panes", () => {
    const output = [
      row("%0", ...PLAIN),
      row("%1", ...SIDEBAR),
      row("%2", `picker:${process.pid}:1`, "1", "/bin/zsh"),
      row("%3", "", "1", '"sleep 0.10 && exec ccmux sidebar"'),
    ].join("\n");
    expect(parseSidebarPaneIds(output)).toEqual(["%1", "%3"]);
  });

  it("returns empty array when no sidebars", () => {
    const output = [row("%0", ...PLAIN), row("%1", ...PLAIN)].join("\n");
    expect(parseSidebarPaneIds(output)).toEqual([]);
  });

  it("returns empty array for empty output", () => {
    expect(parseSidebarPaneIds("")).toEqual([]);
  });
});

describe("resizeHookCommand", () => {
  // Verified live on tmux 3.3a and 3.8: resizing one window re-pins only that window's
  // sidebar, a sidebar-less window is a no-op, and no ccmux process is started.
  it("emits the exact synchronous tmux command hook body", () => {
    expect(resizeHookCommand(30)).toBe(
      `run-shell -C '#{P:#{?${SIDEBAR_PANE_CONDITION},resize-pane -t #{pane_id} -x 30 ; ,}}'`,
    );
  });

  it("never boots ccmux", () => {
    // The whole point of the rewrite: a client attach resizes every window, and
    // a ~120ms CLI boot per firing is what made that quadratic.
    expect(resizeHookCommand(42)).not.toContain("ccmux sidebar --resize");
  });

  it("scopes the work to the resized window synchronously in-process", () => {
    const cmd = resizeHookCommand(42);
    expect(cmd).toStartWith("run-shell -C '");
    // Must NOT pass -t "#{hook_window}" to run-shell (run-shell -t expects a
    // target-pane without format-expanding its flag, which silently fails).
    expect(cmd).not.toContain("hook_window");
    // No background shell (`run-shell -b`) or global `list-panes -a`.
    expect(cmd).not.toContain("run-shell -b");
    expect(cmd).not.toContain("list-panes -a");
  });

  it("uses native tmux #{P:...} pane loop, never the pane title", () => {
    const cmd = resizeHookCommand(42);
    expect(cmd).toContain("#{P:");
    expect(cmd).toContain("@ccmux_role");
    expect(cmd).not.toContain("pane_title");
    expect(cmd).toContain("resize-pane -t #{pane_id} -x 42");
  });

  it("bakes the width in and stays free of single quotes inside body", () => {
    expect(resizeHookCommand(77)).toContain("-x 77");
    // The body is single-quoted at the tmux layer, which cannot escape a quote.
    const body = resizeHookCommand(77).replace(/^run-shell -C '/, "");
    expect(body.slice(0, -1)).not.toContain("'");
  });
});

describe("parseResizeHook", () => {
  it("detects the registered pure-shell resize hook", () => {
    const output = [
      "after-new-window[99] -> split-window -fhbd -l 30 'sleep 0.1 && exec ccmux sidebar'",
      `window-resized[99] -> ${resizeHookCommand(30)}`,
    ].join("\n");
    expect(parseResizeHook(output)).toBe(true);
  });

  it("still detects the legacy ccmux-booting hook body", () => {
    // Hooks live inside a running tmux server: an upgraded build must
    // recognize (and so be able to replace) a body registered before it.
    const output =
      "window-resized[99] -> run-shell -b 'ccmux sidebar --resize --width 30 --socket /tmp/tmux-501/default'";
    expect(parseResizeHook(output)).toBe(true);
  });

  it("still detects the hook body that filtered on the pane title", () => {
    const output =
      'window-resized[99] run-shell -C "#{P:#{?#{==:#{pane_title},ccmux-sidebar},resize-pane -t #{pane_id} -x 30 ; ,}}"';
    expect(parseResizeHook(output)).toBe(true);
  });

  it("returns false when hook is absent", () => {
    const output =
      "after-new-window[99] -> split-window -fhbd -l 30 'sleep 0.1 && exec ccmux sidebar'";
    expect(parseResizeHook(output)).toBe(false);
  });

  it("does not match the legacy after-resize-window hook name", () => {
    const output =
      "after-resize-window[99] -> run-shell -b 'ccmux sidebar --resize --width 30 --socket /tmp/tmux-501/default'";
    expect(parseResizeHook(output)).toBe(false);
  });

  it("returns false when index exists but wrong command", () => {
    const output = "window-resized[99] -> run-shell 'other command'";
    expect(parseResizeHook(output)).toBe(false);
  });

  it("returns false for empty output", () => {
    expect(parseResizeHook("")).toBe(false);
  });

  it("returns false when keywords match on different lines", () => {
    const output = [
      "window-resized[99] -> run-shell 'unrelated command'",
      "after-new-window[99] -> split-window 'ccmux sidebar'",
    ].join("\n");
    expect(parseResizeHook(output)).toBe(false);
  });
});

describe("ccmuxPortEnvPrefix", () => {
  // CCMUX_PORT is process-global; snapshot and restore around each case.
  const original = process.env.CCMUX_PORT;
  const withPort = (value: string | undefined, fn: () => void) => {
    if (value === undefined) delete process.env.CCMUX_PORT;
    else process.env.CCMUX_PORT = value;
    try {
      fn();
    } finally {
      if (original === undefined) delete process.env.CCMUX_PORT;
      else process.env.CCMUX_PORT = original;
    }
  };

  it("returns no prefix when CCMUX_PORT is unset", () => {
    withPort(undefined, () => expect(ccmuxPortEnvPrefix()).toBe(""));
  });

  it("forwards a valid non-default port", () => {
    withPort("2270", () =>
      expect(ccmuxPortEnvPrefix()).toBe("env CCMUX_PORT=2270 "),
    );
  });

  it("forwards an explicitly-set default port", () => {
    withPort("2269", () =>
      expect(ccmuxPortEnvPrefix()).toBe("env CCMUX_PORT=2269 "),
    );
  });

  it("returns no prefix for non-numeric, zero, or out-of-range values", () => {
    for (const bad of ["", "garbage", "0", "-1", "70000", "22.5"]) {
      withPort(bad, () => expect(ccmuxPortEnvPrefix()).toBe(""));
    }
  });

  it("bakes the forwarded port and the resolved width into the spawn command", () => {
    withPort("2270", () =>
      expect(sidebarSpawnCmd(0.1, 40)).toBe(
        "sleep 0.10 && exec env CCMUX_PORT=2270 ccmux sidebar --width 40",
      ),
    );
  });

  it("leaves the spawn command bare except the width when no port is forwarded", () => {
    withPort(undefined, () =>
      expect(sidebarSpawnCmd(0.6, 30)).toBe(
        "sleep 0.60 && exec ccmux sidebar --width 30",
      ),
    );
  });
});
