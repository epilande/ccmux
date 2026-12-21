import { afterEach, describe, expect, it } from "bun:test";
import { claimOwnPane, parsePaneRole } from "./pane-role";

/** A pid that existed a moment ago and no longer does. */
function deadPid(): number {
  return Bun.spawnSync(["true"]).pid;
}

const PANE_PID = "4242";
const live = (role: string) => `${role}:${process.pid}:${PANE_PID}`;

describe("parsePaneRole: @ccmux_role", () => {
  it("recognizes a pane whose surface is running", () => {
    expect(parsePaneRole([live("sidebar"), PANE_PID, ""])).toBe("sidebar");
    expect(parsePaneRole([live("picker"), PANE_PID, "/bin/zsh"])).toBe(
      "picker",
    );
  });

  // The option outlives the process: Ctrl-C a sidebar run by hand and the
  // user's shell is still in that pane.
  it("ignores a marker whose surface has exited", () => {
    const marker = `sidebar:${deadPid()}:${PANE_PID}`;
    expect(parsePaneRole([marker, PANE_PID, "/bin/zsh"])).toBe(null);
  });

  // ...and it outlives a respawn, which puts something else in the pane.
  it("ignores a marker written for an earlier process of the pane", () => {
    expect(parsePaneRole([live("sidebar"), "5555", '"sleep 1000"'])).toBe(null);
  });

  it("ignores anything it did not write", () => {
    for (const marker of [
      "",
      "sidebar",
      "sidebar:",
      `editor:${process.pid}:${PANE_PID}`,
      `sidebar:0:${PANE_PID}`,
      `x${live("sidebar")}`,
    ]) {
      expect(parsePaneRole([marker, PANE_PID, ""])).toBe(null);
    }
  });

  // A separator in a path or title ahead of these shifts its text in here.
  it("ignores a marker in a row with extra fields", () => {
    expect(parsePaneRole([live("sidebar"), PANE_PID, "", "4243", ""])).toBe(
      null,
    );
  });

  it("reads missing fields as an ordinary pane", () => {
    expect(parsePaneRole([])).toBe(null);
  });
});

describe("parsePaneRole: start command", () => {
  const role = (command: string) => parsePaneRole(["", PANE_PID, command]);

  // Every spawn command released so far, v1.0.0 through v1.4.8. tmux 3.2 and
  // later report the command in double quotes.
  it.each([
    "sleep 0.10 && exec ccmux sidebar",
    "sleep 0.70 && exec env CCMUX_PORT=2270 ccmux sidebar",
    "sleep 0.70 && exec ccmux sidebar --width 30",
    "sleep 1.20 && exec env CCMUX_PORT=2270 ccmux sidebar --width 30",
  ])("recognizes a sidebar spawned by any release: %s", (command) => {
    expect(role(command)).toBe("sidebar");
    expect(role(`"${command}"`)).toBe("sidebar");
  });

  it.each([
    "ccmux sidebar",
    "exec ccmux sidebar --position right --width 40",
    "/opt/homebrew/bin/ccmux sidebar",
    "~/.bun/bin/ccmux sidebar --width 30",
  ])("recognizes one the user bound as a pane command: %s", (command) => {
    expect(role(command)).toBe("sidebar");
  });

  // Each of these runs, or may still be running, something other than ccmux.
  it.each([
    "",
    "/bin/zsh",
    "sleep 1000; echo ccmux sidebar",
    "ccmux sidebar; exec zsh",
    "ccmux sidebar && nvim",
    "ccmux sidebar || nvim",
    "nvim;/usr/bin/ccmux sidebar",
    "nvim 'ccmux sidebar'",
    "nvim ccmux sidebar",
    "ccmux sidebar\\nnvim",
    "ccmux sidebar-notes",
    "ccmux sidebar --width $(nvim)",
    "ccmux sidebar --toggle",
    "my-ccmux sidebar",
    "ccmux-sidebar",
  ])("leaves an ordinary pane alone: %s", (command) => {
    expect(role(command)).toBe(null);
    expect(role(`"${command}"`)).toBe(null);
  });

  it("does not match on the part of a command before the separator", () => {
    expect(parsePaneRole(["", PANE_PID, "ccmux sidebar", " nvim"])).toBe(null);
  });

  it("recognizes a persistent picker but not a one-shot one", () => {
    expect(role("ccmux picker --persistent")).toBe("picker");
    expect(role('"exec ccmux picker --icons dot --persistent --preview"')).toBe(
      "picker",
    );
    expect(role("ccmux picker")).toBe(null);
    expect(role("ccmux picker --no-persistent")).toBe(null);
    expect(role("ccmux picker --persistent; nvim")).toBe(null);
  });
});

describe("claimOwnPane", () => {
  const originalPane = process.env.TMUX_PANE;
  const originalSpawn = Bun.spawn;
  afterEach(() => {
    if (originalPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = originalPane;
    Bun.spawn = originalSpawn;
  });

  it("touches no pane when it is not in one", async () => {
    delete process.env.TMUX_PANE;
    let spawned = 0;
    Bun.spawn = (() => {
      spawned++;
      throw new Error("no spawn expected");
    }) as unknown as typeof Bun.spawn;
    await claimOwnPane("picker");
    expect(spawned).toBe(0);
  });
});
