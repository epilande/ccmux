import { afterEach, describe, expect, it } from "bun:test";
import {
  createDetachedTmuxSession,
  sweepOrphanInvokeSessions,
} from "./detached-session";

const originalSpawn = Bun.spawn;
afterEach(() => {
  Bun.spawn = originalSpawn;
});

/** Records every argv and answers with whatever `reply` prints for it. */
function mockSpawn(reply: (cmd: string[]) => string): string[][] {
  const calls: string[][] = [];
  Bun.spawn = ((cmd: string[]) => {
    calls.push(cmd);
    return {
      stdout: new Blob([reply(cmd)]).stream(),
      exited: Promise.resolve(0),
    };
  }) as unknown as typeof Bun.spawn;
  return calls;
}

describe("createDetachedTmuxSession", () => {
  it("records this daemon as the owner in the command that creates the session", async () => {
    const calls = mockSpawn(() => "%7\n");

    expect(
      await createDetachedTmuxSession("ccmux-invoke-inv_a", "/repo"),
    ).toEqual({ paneId: "%7" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("new-session");
    expect(calls[0]!.slice(calls[0]!.indexOf(";"))).toEqual([
      ";",
      "set-option",
      "-q",
      "-t",
      "=ccmux-invoke-inv_a:",
      "@ccmux_owner_pid",
      String(process.pid),
    ]);
  });
});

describe("sweepOrphanInvokeSessions", () => {
  it("spares a live daemon's invoke sessions and reaps the rest", async () => {
    // Two real live pids: `ps` says the first is a daemon, the second is not
    // (a dead owner's pid that something else now uses).
    const daemon = process.pid;
    const recycled = process.ppid;
    const calls = mockSpawn((cmd) => {
      if (cmd[0] === "ps") {
        if (cmd.includes(String(daemon))) return "bun x daemon start";
        // Like the real `ps`, nothing for a dead pid.
        return cmd.includes(String(recycled)) ? "zsh" : "";
      }
      if (!cmd.includes("list-sessions")) return "";
      return [
        `${daemon} ccmux-invoke-live`,
        `${recycled} ccmux-invoke-recycled`,
        "999999 ccmux-invoke-dead",
        " ccmux-invoke-unmarked",
        " work",
        "",
      ].join("\n");
    });

    expect(await sweepOrphanInvokeSessions()).toBe(3);
    expect(calls[0]!.at(-1)).toBe("#{@ccmux_owner_pid} #{session_name}");
    expect(
      calls.filter((c) => c.includes("kill-session")).map((c) => c.at(-1)),
    ).toEqual([
      "ccmux-invoke-recycled",
      "ccmux-invoke-dead",
      "ccmux-invoke-unmarked",
    ]);
    // Untruncated, or a long command line loses its `daemon start`.
    expect(calls.filter((c) => c[0] === "ps" && !c.includes("-ww"))).toEqual(
      [],
    );
  });
});
