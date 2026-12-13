import { describe, it, expect } from "bun:test";
import {
  bulkRestartable,
  killActionPath,
  restartActionPath,
} from "./invoke-actions";

describe("killActionPath", () => {
  it("kills a normal session via /sessions/:id/kill", () => {
    expect(
      killActionPath({ id: "claude_pane1", originInvocationId: null }),
    ).toBe("/sessions/claude_pane1/kill");
  });

  it("cancels a subprocess invoke row via /invoke/:id/cancel (id === originInvocationId)", () => {
    expect(
      killActionPath({ id: "inv_abcd", originInvocationId: "inv_abcd" }),
    ).toBe("/invoke/inv_abcd/cancel");
  });

  it("cancels a Claude invoke row by its INVOCATION id, not the session id", () => {
    // A Claude invoke row's id is the native session id, distinct from the
    // invocation id — the cancel must target originInvocationId.
    expect(
      killActionPath({
        id: "claude_session_xyz",
        originInvocationId: "inv_claude9",
      }),
    ).toBe("/invoke/inv_claude9/cancel");
  });
});

describe("restartActionPath", () => {
  it("restarts a normal session via /sessions/:id/restart", () => {
    expect(
      restartActionPath({ id: "claude_pane1", originInvocationId: null }),
    ).toBe("/sessions/claude_pane1/restart");
  });

  it("cancels (no meaningful restart) an invoke row by its invocation id", () => {
    expect(
      restartActionPath({
        id: "claude_session_xyz",
        originInvocationId: "inv_claude9",
      }),
    ).toBe("/invoke/inv_claude9/cancel");
  });
});

describe("bulkRestartable", () => {
  it("keeps a pane-tracked row", () => {
    expect(
      bulkRestartable({
        originInvocationId: null,
        tmuxPane: "%10",
        trackingMode: "pane",
      }),
    ).toBe(true);
  });

  it("skips an invoke-driven row, even one with a pane", () => {
    // restartActionPath would cancel it, which a bulk restart must not do.
    expect(
      bulkRestartable({
        originInvocationId: "inv_claude9",
        tmuxPane: "%10",
        trackingMode: "pane",
      }),
    ).toBe(false);
  });

  it("skips a paneless row, which the daemon refuses with a 400", () => {
    expect(
      bulkRestartable({
        originInvocationId: null,
        tmuxPane: null,
        trackingMode: "pane",
      }),
    ).toBe(false);
  });

  it("skips a background agent row", () => {
    expect(
      bulkRestartable({
        originInvocationId: null,
        tmuxPane: null,
        trackingMode: "background",
      }),
    ).toBe(false);
  });
});
