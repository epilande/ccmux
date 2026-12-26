import { describe, expect, it } from "bun:test";
import { createKeySendQueue } from "./key-send-queue";

/** A queue whose sends finish only when the test settles them. */
function heldQueue() {
  const started: string[] = [];
  const pending: PromiseWithResolvers<boolean>[] = [];
  const enqueue = createKeySendQueue((pane, key) => {
    started.push(`${pane} ${key.name}`);
    const send = Promise.withResolvers<boolean>();
    pending.push(send);
    return send.promise;
  });
  return { started, pending, enqueue };
}

const flush = () => new Promise<void>((done) => setImmediate(done));

describe("createKeySendQueue", () => {
  it("starts the first key at once and each later one only after the last settles", async () => {
    const { started, pending, enqueue } = heldQueue();
    enqueue("%1", { name: "a" });
    expect(started).toEqual(["%1 a"]);
    enqueue("%1", { name: "backspace" });
    enqueue("%1", { name: "return" });
    await flush();
    expect(started).toEqual(["%1 a"]);
    pending[0]!.resolve(true);
    await flush();
    expect(started).toEqual(["%1 a", "%1 backspace"]);
    pending[1]!.resolve(true);
    await flush();
    expect(started).toEqual(["%1 a", "%1 backspace", "%1 return"]);
  });

  it("delivers in typed order when earlier sends are the slower ones", async () => {
    const delivered: string[] = [];
    const typed = [..."abcdefgh"];
    const enqueue = createKeySendQueue(async (_pane, key) => {
      const turns = typed.length - typed.indexOf(key.name);
      for (let i = 0; i < turns; i++) await Promise.resolve();
      delivered.push(key.name);
    });
    for (const name of typed) enqueue("%1", { name });
    await flush();
    expect(delivered).toEqual(typed);
  });

  it("keeps each key on the pane it was typed into", async () => {
    const { started, pending, enqueue } = heldQueue();
    enqueue("%1", { name: "a" });
    enqueue("%1", { name: "b" });
    enqueue("%2", { name: "c" });
    for (let i = 0; i < 3; i++) {
      pending[i]!.resolve(true);
      await flush();
    }
    expect(started).toEqual(["%1 a", "%1 b", "%2 c"]);
  });

  it("carries on after a send that fails, rejects or throws, and once drained", async () => {
    const started: string[] = [];
    const enqueue = createKeySendQueue((_pane, key) => {
      started.push(key.name);
      if (key.name === "a") return Promise.resolve(false);
      if (key.name === "b") return Promise.reject(new Error("pane gone"));
      if (key.name === "c") throw new Error("no tmux");
      return Promise.resolve(true);
    });
    for (const name of ["a", "b", "c", "d"]) enqueue("%1", { name });
    await flush();
    expect(started).toEqual(["a", "b", "c", "d"]);
    enqueue("%1", { name: "e" });
    expect(started).toEqual(["a", "b", "c", "d", "e"]);
  });
});
