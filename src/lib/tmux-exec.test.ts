import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as preferences from "./preferences";
import { markDaemonProcess, resetTmuxSocketCache } from "./tmux-socket";
import {
  tmuxArgv,
  tmuxArgvFor,
  tmuxBatchArgs,
  tmuxBatches,
  tmuxLiteralArg,
  tmuxShellPrefix,
  tmuxSocketArgs,
} from "./tmux-exec";

const ORIGINAL_ENV = {
  TMUX: process.env.TMUX,
  CCMUX_TMUX_SOCKET: process.env.CCMUX_TMUX_SOCKET,
};

let prefsSpy: ReturnType<
  typeof spyOn<typeof preferences, "getPreferencesSync">
>;

beforeEach(() => {
  prefsSpy = spyOn(preferences, "getPreferencesSync").mockImplementation(
    () => ({}),
  );
  delete process.env.TMUX;
  delete process.env.CCMUX_TMUX_SOCKET;
  resetTmuxSocketCache();
});

afterEach(() => {
  prefsSpy.mockRestore();
  resetTmuxSocketCache();
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/**
 * The regression that matters most: an install with nothing configured must
 * produce exactly the argv every call site spelled out by hand before this
 * module existed. Anything else is a silent behavior change on every user's
 * machine, on every tmux call ccmux makes.
 */
describe("passthrough with no override configured", () => {
  it("builds the bare argv, byte for byte", () => {
    expect(tmuxSocketArgs()).toEqual([]);
    expect(tmuxArgv("list-panes", "-a", "-F", "#{pane_id}")).toEqual([
      "tmux",
      "list-panes",
      "-a",
      "-F",
      "#{pane_id}",
    ]);
    expect(tmuxArgv()).toEqual(["tmux"]);
  });

  it("keeps a caller-resolved binary path", () => {
    expect(
      tmuxArgvFor("/opt/homebrew/bin/tmux", "switch-client", "-t", "%3"),
    ).toEqual(["/opt/homebrew/bin/tmux", "switch-client", "-t", "%3"]);
  });

  it("leaves an embedded shell invocation as a bare `tmux`", () => {
    expect(tmuxShellPrefix()).toBe("tmux");
  });

  it("passes through inside tmux too", () => {
    process.env.TMUX = "/private/tmp/tmux-501/default,1,0";
    expect(tmuxArgv("kill-pane", "-t", "%1")).toEqual([
      "tmux",
      "kill-pane",
      "-t",
      "%1",
    ]);
  });
});

describe("with a socket label configured", () => {
  beforeEach(() => {
    process.env.CCMUX_TMUX_SOCKET = "work";
  });

  it("prepends -L before the command", () => {
    expect(tmuxArgv("list-panes", "-a")).toEqual([
      "tmux",
      "-L",
      "work",
      "list-panes",
      "-a",
    ]);
  });

  it("prepends -L for a caller-resolved binary too", () => {
    expect(tmuxArgvFor("/usr/bin/tmux", "switch-client")).toEqual([
      "/usr/bin/tmux",
      "-L",
      "work",
      "switch-client",
    ]);
  });

  it("quotes the label in an embedded shell invocation", () => {
    expect(tmuxShellPrefix()).toBe("tmux -L 'work'");
  });
});

describe("with a socket path configured", () => {
  beforeEach(() => {
    process.env.CCMUX_TMUX_SOCKET = "/tmp/tmux-501/work";
  });

  it("prepends -S before the command", () => {
    expect(tmuxArgv("display-message", "-p", "#{socket_path}")).toEqual([
      "tmux",
      "-S",
      "/tmp/tmux-501/work",
      "display-message",
      "-p",
      "#{socket_path}",
    ]);
  });

  it("quotes the path in an embedded shell invocation", () => {
    expect(tmuxShellPrefix()).toBe("tmux -S '/tmp/tmux-501/work'");
  });

  it("escapes a single quote so the shell string cannot be broken out of", () => {
    process.env.CCMUX_TMUX_SOCKET = "/tmp/it's here";
    // '/tmp/it' + \' + 's here' reassembles to /tmp/it's here in the shell.
    expect(tmuxShellPrefix()).toBe(`tmux -S '/tmp/it'\\''s here'`);
  });
});

describe("per-process rule reaches the builder", () => {
  it("a client inside tmux builds the bare argv despite an override", () => {
    process.env.CCMUX_TMUX_SOCKET = "work";
    process.env.TMUX = "/private/tmp/tmux-501/default,1,0";
    expect(tmuxArgv("list-panes")).toEqual(["tmux", "list-panes"]);
    expect(tmuxShellPrefix()).toBe("tmux");
  });

  it("the daemon inside tmux still targets the override", () => {
    process.env.CCMUX_TMUX_SOCKET = "work";
    process.env.TMUX = "/private/tmp/tmux-501/default,1,0";
    markDaemonProcess();
    expect(tmuxArgv("list-panes")).toEqual([
      "tmux",
      "-L",
      "work",
      "list-panes",
    ]);
  });
});

describe("tmuxBatchArgs", () => {
  it("joins commands with a lone ; between them", () => {
    expect(
      tmuxBatchArgs([
        ["set-option", "-g", "@a", "1"],
        ["set-option", "-qwu", "-t", "@1", "@b"],
      ]),
    ).toEqual([
      "set-option", "-g", "@a", "1",
      ";",
      "set-option", "-qwu", "-t", "@1", "@b",
    ]);
  });

  it("leaves a single command unchanged", () => {
    expect(tmuxBatchArgs([["set-option", "-g", "@a", "x"]])).toEqual([
      "set-option", "-g", "@a", "x",
    ]);
  });

  // tmux strips a trailing `;` as a separator, and turns a `\` before it into
  // the `;`: sending `...\;` reproduces any value that ends in `;`.
  it.each([
    ["x;", "x\\;"],
    [";", "\\;"],
    ["x\\;", "x\\\\;"],
    ["a;b", "a;b"],
  ])("escapes a trailing ; in %p as %p", (value, sent) => {
    expect(tmuxLiteralArg(value)).toBe(sent);
    expect(tmuxBatchArgs([["set-option", "-g", "@a", value]])).toEqual([
      "set-option", "-g", "@a", sent,
    ]);
  });
});

describe("tmuxBatches", () => {
  const set = (value: string) => ["set-option", "-g", "@a", value];
  const packed = (batch: string[][]) =>
    tmuxBatchArgs(batch).reduce(
      (sum, arg) => sum + Buffer.byteLength(arg) + 1,
      0,
    );
  const wide = { maxArgs: 10_000, maxBytes: 10_000 };

  it("returns no runs for no commands", () => {
    expect(tmuxBatches([], (command: string[]) => command)).toEqual([]);
  });

  it("keeps one run while the commands fit", () => {
    const commands = [set("1"), set("2"), set("3")];
    expect(tmuxBatches(commands, (command) => command)).toEqual([commands]);
  });

  it("splits in order, each run within the byte budget", () => {
    const commands = Array.from({ length: 50 }, (_, i) => set(`value-${i}`));
    const limits = { ...wide, maxBytes: 200 };
    const batches = tmuxBatches(commands, (command) => command, limits);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toEqual(commands);
    for (const batch of batches) expect(packed(batch)).toBeLessThanOrEqual(200);
  });

  // tmux 3.7+ refuses more than 1000 args however short they are.
  it("splits in order, each run within the arg budget", () => {
    const commands = Array.from({ length: 50 }, () => set("1"));
    const limits = { ...wide, maxArgs: 20 };
    const batches = tmuxBatches(commands, (command) => command, limits);
    // Four args and a `;` per command: four commands fit in 20.
    expect(batches).toHaveLength(13);
    expect(batches.flat()).toEqual(commands);
    for (const batch of batches)
      expect(tmuxBatchArgs(batch).length).toBeLessThanOrEqual(20);
  });

  it("keeps the default runs within what tmux accepts", () => {
    const commands = Array.from({ length: 1000 }, (_, i) => [
      "set-option", "-qwu", "-t", `@${i}`, "@ccmux_mark",
    ]);
    const batches = tmuxBatches(commands, (command) => command);
    expect(batches.flat()).toEqual(commands);
    for (const batch of batches) {
      expect(tmuxBatchArgs(batch).length).toBeLessThanOrEqual(1000);
      expect(packed(batch)).toBeLessThan(16384);
    }
  });

  it("counts a glyph by its UTF-8 bytes", () => {
    // A command packs to 21 with `◐` as one byte and 23 with its real three:
    // four fit in 90 only by the wrong count.
    const commands = Array.from({ length: 4 }, () => set("◐"));
    const limits = { ...wide, maxBytes: 90 };
    expect(tmuxBatches(commands, (command) => command, limits)).toHaveLength(2);
  });

  it("sends a command too long to share in a run of its own", () => {
    const long = set("x".repeat(300));
    const batches = tmuxBatches(
      [set("1"), long, set("2")],
      (command) => command,
      { ...wide, maxBytes: 200 },
    );
    expect(batches).toEqual([[set("1")], [long], [set("2")]]);
  });

  it("groups items by the command each one carries", () => {
    const items = [
      { args: set("1"), id: 1 },
      { args: set("2"), id: 2 },
    ];
    expect(tmuxBatches(items, (item) => item.args)).toEqual([items]);
  });
});
