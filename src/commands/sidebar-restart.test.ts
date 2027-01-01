import { describe, expect, it } from "bun:test";
import {
  parseSidebarPanes,
  restartSidebars,
  type TmuxRunner,
} from "./sidebar-restart";
import { PANE_FIELD_SEP } from "../lib/tmux-format";

const START = '"sleep 0.10 && exec ccmux sidebar --width 30"';

/** One listing line; defaults are a healthy spawned sidebar off screen. */
function pane(
  id: string,
  over: {
    dead?: string;
    width?: string;
    windowPanes?: string;
    zoomed?: string;
    visible?: string;
    marker?: string;
    pid?: string;
    start?: string;
  } = {},
): string {
  return [
    id,
    over.dead ?? "0",
    over.width ?? "30",
    over.windowPanes ?? "2",
    over.zoomed ?? "0",
    over.visible ?? "0",
    over.marker ?? "",
    over.pid ?? "4000",
    over.start ?? START,
  ].join(PANE_FIELD_SEP);
}

describe("parseSidebarPanes", () => {
  const ids = (...lines: string[]) =>
    parseSidebarPanes(lines.join("\n"), 1).panes.map((p) => p.paneId);

  it("picks spawned sidebars and nothing else", () => {
    expect(
      ids(
        pane("%1"),
        pane("%2", { start: "/bin/zsh" }),
        pane("%3", { start: '"ccmux picker --persistent"' }),
        pane("%4", { start: '"ccmux sidebar && vim"' }),
        pane("%5", { start: "ccmux sidebar" }),
      ),
    ).toEqual(["%1", "%5"]);
    expect(parseSidebarPanes("", 1)).toEqual({ panes: [], inShell: 0 });
  });

  it("counts a sidebar typed into a shell without picking its pane", () => {
    const shell = pane("%1", {
      marker: `sidebar:${process.pid}:4000`,
      start: "/bin/zsh",
    });
    expect(parseSidebarPanes(shell, 1)).toEqual({ panes: [], inShell: 1 });
  });

  it("leaves a dead pane alone: that sidebar was quit", () => {
    expect(ids(pane("%1", { dead: "1" }))).toEqual([]);
  });

  it("leaves out the sidebar doing the restarting", () => {
    const output = [pane("%1", { pid: "77" }), pane("%2")].join("\n");
    expect(parseSidebarPanes(output, 77).panes.map((p) => p.paneId)).toEqual([
      "%2",
    ]);
  });

  it("knows a sidebar whose pane process is the shell that launched it", () => {
    const line = pane("%1", {
      marker: `sidebar:${process.pid}:4000`,
      start: "ccmux sidebar",
    });
    expect(parseSidebarPanes(line, process.pid).panes).toEqual([]);
    expect(parseSidebarPanes(line, 1).panes[0].pids).toEqual([
      4000,
      process.pid,
    ]);
  });

  it("lists a pane shared by a session group once, visible if any view is", () => {
    const { panes } = parseSidebarPanes(
      [pane("%1"), pane("%1", { visible: "1" })].join("\n"),
      1,
    );
    expect(panes).toHaveLength(1);
    expect(panes[0].visible).toBe(true);
  });

  it("keeps the current width, but not one that is the whole window", () => {
    const width = (over: Parameters<typeof pane>[1]) =>
      parseSidebarPanes(pane("%1", over), 1).panes[0].width;
    expect(width({ width: "44" })).toBe(44);
    expect(width({ width: "200", zoomed: "1" })).toBe(30);
    expect(width({ width: "200", windowPanes: "1" })).toBe(30);
    expect(
      width({ width: "200", windowPanes: "1", start: "ccmux sidebar" }),
    ).toBe(null);
  });

  it("keeps the port and path the pane was launched with", () => {
    const start = '"sleep 0.70 && exec env CCMUX_PORT=2270 /opt/x/ccmux sidebar"';
    expect(parseSidebarPanes(pane("%1", { start }), 1).panes[0].launcher).toBe(
      "env CCMUX_PORT=2270 /opt/x/ccmux",
    );
  });
});

describe("restartSidebars", () => {
  const ok = { exitCode: 0, stdout: "", stderr: "" };

  function harness(
    listing: Partial<typeof ok> | Error,
    respawn: (paneId: string) => Partial<typeof ok> = () => ({}),
  ) {
    const respawns: string[][] = [];
    const logs: string[] = [];
    const reaped: number[] = [];
    const tmux: TmuxRunner = async (command, ...args) => {
      if (command === "list-panes") {
        if (listing instanceof Error) throw listing;
        return { ...ok, ...listing };
      }
      respawns.push([command, ...args]);
      return { ...ok, ...respawn(args[2]) };
    };
    return {
      respawns,
      logs,
      reaped,
      deps: {
        tmux,
        launcherExists: () => true,
        configuredWidth: async () => 36,
        // Never the default here: that one kills the pids in the listing.
        reap: async (pids: readonly number[]) => void reaped.push(...pids),
        log: (line: string) => void logs.push(line),
      },
    };
  }

  it("respawns each sidebar in place, visible ones first", async () => {
    const h = harness({
      stdout: [
        pane("%1", { width: "44" }),
        pane("%2", { visible: "1" }),
        pane("%3", { windowPanes: "1", start: "ccmux sidebar" }),
        pane("%4", { start: "/bin/zsh" }),
      ].join("\n"),
    });
    expect(await restartSidebars(h.deps)).toEqual({
      restarted: 3,
      inShell: 0,
      failures: [],
    });
    const respawn = (id: string, command: string) => [
      "respawn-pane",
      "-k",
      "-t",
      id,
      command,
    ];
    expect(h.respawns).toEqual([
      respawn("%1", "sleep 0.70 && exec ccmux sidebar --width 44"),
      respawn("%2", "sleep 0.10 && exec ccmux sidebar --width 30"),
      respawn("%3", "sleep 0.70 && exec ccmux sidebar --width 36"),
    ]);
    expect(h.logs).toEqual([]);
  });

  it("does nothing, quietly, with no sidebars, no server or no tmux", async () => {
    const missing = Object.assign(new Error("no tmux"), { code: "ENOENT" });
    for (const listing of [
      { stdout: pane("%1", { start: "/bin/zsh" }) },
      { exitCode: 1, stderr: "no server running on /tmp/tmux-1000/default" },
      {
        exitCode: 1,
        stderr: "error connecting to /tmp/x (No such file or directory)",
      },
      missing,
    ]) {
      const h = harness(listing);
      let prepared = false;
      const result = await restartSidebars({
        ...h.deps,
        prepare: async () => void (prepared = true),
      });
      expect(result).toEqual({ restarted: 0, inShell: 0, failures: [] });
      expect(h.respawns).toEqual([]);
      expect(h.logs).toEqual([]);
      expect(prepared).toBe(false);
    }
  });

  it("fails when a server the caller named cannot be reached", async () => {
    const stderr = "error connecting to /tmp/x (No such file or directory)";
    const h = harness({ exitCode: 1, stderr });
    const result = await restartSidebars({ ...h.deps, requireServer: true });
    expect(result.failures).toEqual([`Could not list tmux panes: ${stderr}`]);
  });

  it("logs panes it could not restart and still does the others", async () => {
    const h = harness(
      {
        stdout: [pane("%1"), pane("%2", { pid: "4002" }), pane("%3")].join(
          "\n",
        ),
      },
      (id) => {
        if (id === "%3") throw new Error("spawn failed");
        return id === "%1"
          ? { exitCode: 1, stderr: "respawn pane failed" }
          : {};
      },
    );
    const result = await restartSidebars(h.deps);
    expect(result.restarted).toBe(1);
    // Only the pane that was respawned has an old process to clear away.
    expect(h.reaped).toEqual([4002]);
    expect(h.logs).toEqual([
      "Could not restart sidebar %1: respawn pane failed",
      "Could not restart sidebar %3: Error: spawn failed",
    ]);
    expect(result.failures).toEqual(h.logs);
  });

  it("is quiet about a sidebar closed since the listing", async () => {
    const h = harness({ stdout: pane("%1") }, () => ({
      exitCode: 1,
      stderr: "can't find pane: %1",
    }));
    expect(await restartSidebars(h.deps)).toEqual({
      restarted: 0,
      inShell: 0,
      failures: [],
    });
  });

  it("never kills a sidebar whose command no longer resolves", async () => {
    const h = harness({ stdout: pane("%1") });
    const result = await restartSidebars({
      ...h.deps,
      launcherExists: () => false,
    });
    expect(h.respawns).toEqual([]);
    expect(result.failures).toHaveLength(1);
  });

  it("logs instead of throwing when tmux cannot be asked", async () => {
    for (const listing of [
      new Error("spawn failed"),
      { exitCode: 1, stderr: "server exited unexpectedly" },
    ]) {
      const h = harness(listing);
      expect((await restartSidebars(h.deps)).failures).toHaveLength(1);
      expect(h.logs).toHaveLength(1);
    }
  });
});
