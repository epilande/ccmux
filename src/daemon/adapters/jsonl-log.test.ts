import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { LogAdapter } from "../log-adapter";
import { CodexLogAdapter } from "./codex/log-adapter";
import { codexEventMsg, codexSessionMeta, jsonl } from "./codex/test-helpers";
import { CopilotLogAdapter } from "./copilot/log-adapter";

const copilotEvent = (timestamp: string, type: string, data: object = {}) =>
  jsonl({ type, data, timestamp, id: type, parentId: null });

interface AgentLog {
  agent: string;
  create: () => LogAdapter;
  /** Header plus a first prompt, leaving the turn working. */
  working: string;
  /** The turn's end. */
  finished: string;
  /** A second prompt. */
  prompt: (text: string) => string;
}

const LOGS: AgentLog[] = [
  {
    agent: "codex",
    create: () => new CodexLogAdapter(),
    working: jsonl(
      codexSessionMeta(),
      codexEventMsg("2026-04-01T12:00:01Z", { type: "task_started" }),
      codexEventMsg("2026-04-01T12:00:01Z", {
        type: "user_message",
        message: "first",
      }),
    ),
    finished: jsonl(
      codexEventMsg("2026-04-01T12:00:02Z", { type: "task_complete" }),
    ),
    prompt: (message) =>
      jsonl(
        codexEventMsg("2026-04-01T12:00:03Z", {
          type: "user_message",
          message,
        }),
      ),
  },
  {
    agent: "copilot",
    create: () => new CopilotLogAdapter(),
    working:
      copilotEvent("2026-04-01T12:00:00Z", "session.start") +
      copilotEvent("2026-04-01T12:00:01Z", "user.message", {
        content: "first",
      }),
    finished: copilotEvent("2026-04-01T12:00:02Z", "assistant.turn_end"),
    prompt: (content) =>
      copilotEvent("2026-04-01T12:00:03Z", "user.message", { content }),
  },
];

/**
 * Run `onRead` right after the next whole-file read returns, before the
 * adapter continues: the window an agent's append can land in.
 */
function afterNextRead(onRead: () => void) {
  const realFile = Bun.file.bind(Bun);
  let pending = true;
  const open = (path: string) => {
    const file = realFile(path);
    const hook =
      <T>(read: () => Promise<T>) =>
      async () => {
        const result = await read();
        if (pending) {
          pending = false;
          onRead();
        }
        return result;
      };
    return {
      // Re-stat on every access, as a reader taking a fresh size would.
      get size() {
        return realFile(path).size;
      },
      slice: (start: number) => file.slice(start),
      text: hook(() => file.text()),
      bytes: hook(() => file.bytes()),
    };
  };
  return spyOn(Bun, "file").mockImplementation(
    open as unknown as typeof Bun.file,
  );
}

describe.each(LOGS)(
  "$agent log reads during an append",
  ({ create, working, finished, prompt }) => {
    let dir: string;
    let path: string;
    let adapter: LogAdapter;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "ccmux-jsonl-log-"));
      path = join(dir, "log.jsonl");
      adapter = create();
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("picks up lines appended during the first read, once each", async () => {
      writeFileSync(path, working);
      const file = afterNextRead(() =>
        appendFileSync(path, finished + prompt("second") + finished),
      );
      try {
        const first = await adapter.deriveFullState(path);
        // The append landed after the read, so only the next read can see it.
        expect(first.state.status).toBe("working");
        expect(first.newOffset).toBe(Buffer.byteLength(working));

        const next = await adapter.deriveIncrementalState(
          path,
          first.newOffset,
          first.state,
        );
        expect(next.hasNewEntries).toBe(true);
        expect(next.state.status).toBe("idle");
        expect(next.state.prompts).toEqual(["first", "second"]);

        const last = await adapter.deriveIncrementalState(
          path,
          next.newOffset,
          next.state,
        );
        expect(last.hasNewEntries).toBe(false);
      } finally {
        file.mockRestore();
      }
    });

    it("picks up a line that was half-written at the first read", async () => {
      const line = Buffer.from(prompt("héllo"));
      // Between the two bytes of "é".
      const cut = line.indexOf(Buffer.from("é")) + 1;
      writeFileSync(path, working);
      appendFileSync(path, line.subarray(0, cut));

      const first = await adapter.deriveFullState(path);
      expect(first.newOffset).toBe(Buffer.byteLength(working));

      appendFileSync(path, line.subarray(cut));
      const next = await adapter.deriveIncrementalState(
        path,
        first.newOffset,
        first.state,
      );
      expect(next.state.prompts).toEqual(["first", "héllo"]);
    });

    it("counts file bytes, so invalid UTF-8 doesn't move the offset", async () => {
      const bad = Buffer.from([0xff, 0xfe, 0x0a]);
      writeFileSync(path, Buffer.concat([Buffer.from(working), bad]));
      const first = await adapter.deriveFullState(path);
      appendFileSync(path, bad);
      const next = await adapter.deriveIncrementalState(
        path,
        first.newOffset,
        first.state,
      );
      expect(next.newOffset).toBe(Buffer.byteLength(working) + 6);
    });

    it("flags a failed first read", async () => {
      expect((await adapter.deriveFullState(dir)).failed).toBe(true);
      expect((await adapter.deriveFullState(join(dir, "missing"))).failed).toBe(
        true,
      );
    });
  },
);
