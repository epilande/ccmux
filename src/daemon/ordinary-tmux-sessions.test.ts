import { describe, expect, it } from "bun:test";
import type { TmuxPane } from "../types";
import { findOrdinaryTmuxSessions } from "./ordinary-tmux-sessions";

function pane(
  paneId: string,
  sessionId: string,
  sessionName: string,
  windowIndex = 0,
): TmuxPane {
  return {
    paneId,
    panePid: 1,
    sessionName,
    sessionId,
    windowIndex,
    paneIndex: 0,
    target: `${sessionName}:${windowIndex}.0`,
    tty: null,
    startTime: null,
    windowActivity: null,
    paneTitle: null,
    currentCommand: "zsh",
    currentPath: null,
  };
}

const names = (panes: TmuxPane[], ...agents: string[]) =>
  findOrdinaryTmuxSessions(panes, new Set(agents)).map((s) => s.name);

describe("findOrdinaryTmuxSessions", () => {
  it("lists each session once, by name, whatever its windows and panes", () => {
    expect(
      findOrdinaryTmuxSessions(
        [
          pane("%1", "$1", "scratch"),
          pane("%2", "$1", "scratch", 1),
          pane("%3", "$2", "builds"),
          pane("%4", "$1", "scratch", 1),
        ],
        new Set(),
      ),
    ).toEqual([
      { id: "$2", name: "builds" },
      { id: "$1", name: "scratch" },
    ]);
  });

  it("leaves out a session with an agent in any window", () => {
    expect(
      names(
        [
          pane("%1", "$1", "app"),
          pane("%2", "$1", "app", 1),
          pane("%3", "$1", "app", 2),
          pane("%4", "$2", "docs"),
        ],
        "%2",
      ),
    ).toEqual(["docs"]);
  });

  it("leaves out every session an agent's window is linked into", () => {
    expect(
      names(
        [
          pane("%1", "$1", "app"),
          pane("%2", "$2", "mirror"),
          pane("%1", "$2", "mirror", 1),
          pane("%3", "$3", "docs"),
        ],
        "%1",
      ),
    ).toEqual(["docs"]);
  });
});
