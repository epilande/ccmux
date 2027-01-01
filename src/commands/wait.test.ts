import { describe, expect, it } from "bun:test";
import type {
  SessionStreamHandlers,
  StreamedSession,
} from "../lib/session-stream";
import type { SessionStatus } from "../types/session";
import {
  parseStatuses,
  parseWaitTimeout,
  waitForStatus,
  type ResolveRef,
} from "./wait";

function row(
  status: SessionStatus,
  extra: Partial<StreamedSession> = {},
): StreamedSession {
  return { id: "s1", status, tmuxPane: "%1", previousStatus: null, ...extra };
}

/** Start a wait on `s1` over a scripted stream. */
function start(
  statuses: SessionStatus[],
  initial: StreamedSession[],
  options: { timeoutMs?: number; resolve?: ResolveRef } = {},
) {
  let handlers!: SessionStreamHandlers;
  let end!: (error: Error) => void;
  const order: string[] = [];
  const done = waitForStatus(statuses, options.timeoutMs, {
    removalSettleMs: 20,
    unreadIdleMs: 40,
    stream: (h, signal) => {
      order.push("subscribe");
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      handlers = h;
      end = reject;
      signal.addEventListener("abort", () => resolve());
      queueMicrotask(() => h.onInit(initial));
      return promise;
    },
    resolve:
      options.resolve ??
      (async () => {
        order.push("resolve");
        const session = initial.find((s) => s.id === "s1");
        return session
          ? { ok: true, session }
          : { ok: false, message: "Session not found: s1" };
      }),
  });
  return {
    done,
    order,
    say: (session: StreamedSession) => handlers.onSession(session),
    remove: (id: string) => handlers.onRemoved(id),
    drop: () => end(new Error("reset")),
  };
}

describe("argument parsing", () => {
  it("takes one or more states", () => {
    expect(parseStatuses("idle")).toEqual(["idle"]);
    expect(parseStatuses("idle, waiting")).toEqual(["idle", "waiting"]);
    for (const bad of ["done", "", "idle,"]) {
      expect(() => parseStatuses(bad)).toThrow("Expected one or more of");
    }
  });

  it("refuses a timeout a timer cannot hold", () => {
    expect(parseWaitTimeout("500")).toBe(500);
    for (const bad of ["0", "-1", "1.5", "5s", "2147483648"]) {
      expect(() => parseWaitTimeout(bad)).toThrow("milliseconds");
    }
  });
});

describe("waitForStatus", () => {
  it("returns at once for a session already there, subscribing first", async () => {
    const wait = start(["idle"], [row("idle", { previousStatus: "working" })]);
    expect(await wait.done).toEqual({ kind: "reached", status: "idle" });
    expect(wait.order).toEqual(["subscribe", "resolve"]);
  });

  // The daemon lists a session as idle until it has read it: just after it
  // starts, and when a session's id is replaced.
  it("does not believe an idle with no turn behind it at once", async () => {
    const wait = start(["idle"], [row("idle")]);
    await Bun.sleep(10);
    wait.say(row("working"));
    await Bun.sleep(50);
    wait.remove("s1");
    wait.say(row("idle", { id: "s2" }));
    wait.say(row("working", { id: "s2" }));
    expect(await Promise.race([wait.done, Bun.sleep(60)])).toBeUndefined();
    wait.say(row("idle", { id: "s2", previousStatus: "working" }));
    expect(await wait.done).toEqual({ kind: "reached", status: "idle" });
  });

  it("believes it after a while, or when out of time", async () => {
    const reached = { kind: "reached", status: "idle" } as const;
    expect(await start(["idle"], [row("idle")]).done).toEqual(reached);
    const short = start(["idle"], [row("idle")], { timeoutMs: 10 });
    expect(await short.done).toEqual(reached);
  });

  it("waits for any of several states", async () => {
    const wait = start(["idle", "waiting"], [row("working")]);
    await Bun.sleep(1);
    wait.say(row("idle", { id: "other", tmuxPane: "%2" }));
    wait.say(row("working"));
    wait.say(row("waiting"));
    expect(await wait.done).toEqual({ kind: "reached", status: "waiting" });
  });

  it("reports a removed session", async () => {
    const wait = start(["idle"], [row("working")]);
    await Bun.sleep(1);
    wait.remove("s1");
    expect(await wait.done).toEqual({ kind: "removed" });
  });

  it("follows the pane when the session's id is replaced", async () => {
    const wait = start(["idle"], [row("working")]);
    await Bun.sleep(1);
    wait.remove("s1");
    wait.say(row("working", { id: "s2" }));
    await Bun.sleep(40);
    wait.say(row("idle", { id: "s2" }));
    expect(await wait.done).toEqual({ kind: "reached", status: "idle" });
  });

  it("sees a removal that lands while the ref is being looked up", async () => {
    const lookup = Promise.withResolvers<void>();
    const wait = start(["idle"], [row("working")], {
      resolve: async () => {
        await lookup.promise;
        return { ok: true, session: row("working") };
      },
    });
    await Bun.sleep(1);
    wait.remove("s1");
    lookup.resolve();
    expect(await wait.done).toEqual({ kind: "removed" });
  });

  it("times out, whatever it is stuck on", async () => {
    const never = start(["idle"], [row("working")], { timeoutMs: 10 });
    expect(await never.done).toEqual({ kind: "timeout" });
    const lookup = start(["idle"], [row("idle")], {
      timeoutMs: 10,
      resolve: () => new Promise(() => {}),
    });
    expect(await lookup.done).toEqual({ kind: "timeout" });
  });

  it("reports a bad ref and a lost daemon as errors", async () => {
    expect(await start(["idle"], []).done).toEqual({
      kind: "error",
      message: "Session not found: s1",
    });
    const wait = start(["idle"], [row("working")]);
    await Bun.sleep(1);
    wait.drop();
    expect(await wait.done).toEqual({
      kind: "error",
      message: "Lost the daemon: reset",
    });
  });
});
