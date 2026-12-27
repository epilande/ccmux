import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { SessionState } from "../../types/session";
import {
  deriveFullFromJsonl,
  deriveIncrementalFromJsonl,
  type JsonlLogFormat,
} from "./jsonl-log-reader";

/** Records every non-empty line it is handed, so a drop or a repeat shows. */
const format: JsonlLogFormat<string> = {
  createInitialState: () => ({
    status: "idle",
    attentionType: null,
    pendingTool: null,
    inPlanMode: false,
    prompts: [],
  }),
  parseEntries: (content) => content.split("\n").filter(Boolean),
  applyEntries: (prev: SessionState, entries) => ({
    ...prev,
    prompts: [...(prev.prompts ?? []), ...entries],
  }),
};

describe("jsonl-log-reader", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccmux-jsonl-reader-"));
    path = join(dir, "log.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("ends the full read at the last newline, in bytes", async () => {
    writeFileSync(path, "é→✻\nhalf");
    const { state, newOffset } = await deriveFullFromJsonl(path, format);
    expect(state.prompts).toEqual(["é→✻"]);
    expect(newOffset).toBe(Buffer.byteLength("é→✻\n"));
  });

  it("does not record an offset for a half-written first line", async () => {
    writeFileSync(path, "ha");
    const { newOffset, failed } = await deriveFullFromJsonl(path, format);
    expect(newOffset).toBe(0);
    expect(failed).toBe(true);
  });

  it("treats an empty file as a real, empty log", async () => {
    writeFileSync(path, "");
    const { state, newOffset, failed } = await deriveFullFromJsonl(
      path,
      format,
    );
    expect(state.prompts).toEqual([]);
    expect(newOffset).toBe(0);
    expect(failed).toBeUndefined();
  });

  it("flags a failed read", async () => {
    const { failed } = await deriveFullFromJsonl(dir, format);
    expect(failed).toBe(true);
  });

  it("counts invalid UTF-8 as the bytes it takes on disk", async () => {
    writeFileSync(path, "a\n");
    const full = await deriveFullFromJsonl(path, format);
    // 0xff decodes to a 3-byte replacement character.
    appendFileSync(path, Buffer.from([0xff, 0x0a]));
    const second = await deriveIncrementalFromJsonl(
      path,
      full.newOffset,
      full.state,
      format,
    );
    expect(second.newOffset).toBe(4);
    appendFileSync(path, "b\n");
    const third = await deriveIncrementalFromJsonl(
      path,
      second.newOffset,
      second.state,
      format,
    );
    expect(third.state.prompts).toEqual(["a", "\ufffd", "b"]);
  });

  it("reads each line exactly once however the writes are split", async () => {
    const all = Buffer.from("one\ntwö\nthree\n");
    for (let cut = 1; cut < all.length; cut++) {
      writeFileSync(path, all.subarray(0, cut));
      const first = await deriveFullFromJsonl(path, format);
      appendFileSync(path, all.subarray(cut));
      const { state, newOffset } = await deriveIncrementalFromJsonl(
        path,
        first.newOffset,
        first.state,
        format,
      );
      expect(state.prompts).toEqual(["one", "twö", "three"]);
      expect(newOffset).toBe(all.length);
    }
  });
});
