import { describe, it, expect } from "bun:test";
import type { LineMeaning } from "../transcript-read";
import {
  LINE_CLASSIFIERS,
  classifyOpenCode1Message,
  classifyOpenCode2Row,
  roleTextsFromMeaning,
} from "./index";

/**
 * Prove the two folds stay aligned: skip means no searchable text, a user
 * or assistant line means the same text both folds see, and Codex's
 * authoritative `task_complete` is the documented exception (turn fold
 * keeps it, search fold drops the duplicate).
 */
function assertFolds(
  meaning: LineMeaning,
  expected: { kind: "skip" } | { kind: "user" | "assistant"; text: string },
): void {
  expect(meaning.kind).toBe(expected.kind);
  if (expected.kind === "skip") {
    expect(roleTextsFromMeaning(meaning)).toEqual([]);
    return;
  }
  if (meaning.kind === "skip") return;
  expect(meaning.text).toBe(expected.text);
  if (meaning.kind === "assistant" && meaning.authoritative) {
    expect(roleTextsFromMeaning(meaning)).toEqual([]);
    return;
  }
  expect(roleTextsFromMeaning(meaning)).toEqual([
    { role: expected.kind, text: expected.text },
  ]);
}

describe("LINE_CLASSIFIERS registry", () => {
  it("covers every JSON-value transcript agent (OpenCode is the two-arg exception)", () => {
    expect([...LINE_CLASSIFIERS.keys()].sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "copilot",
      "cursor",
      "gemini",
      "omp",
      "pi",
    ]);
    expect(LINE_CLASSIFIERS.get("pi")).toBe(LINE_CLASSIFIERS.get("omp"));
  });
});

describe("roleTextsFromMeaning", () => {
  it("emits nothing for skip", () => {
    expect(roleTextsFromMeaning({ kind: "skip" })).toEqual([]);
  });

  it("emits the same role and text the turn fold would keep", () => {
    expect(
      roleTextsFromMeaning({ kind: "user", text: "hi", timestamp: "t0" }),
    ).toEqual([{ role: "user", text: "hi" }]);
    expect(
      roleTextsFromMeaning({
        kind: "assistant",
        text: "hello",
        timestamp: "t1",
      }),
    ).toEqual([{ role: "assistant", text: "hello" }]);
  });

  it("skips Codex authoritative completions (search fold, not turn fold)", () => {
    const meaning: LineMeaning = {
      kind: "assistant",
      text: "## Findings",
      timestamp: "t5",
      authoritative: true,
    };
    expect(roleTextsFromMeaning(meaning)).toEqual([]);
    expect(meaning.text).toBe("## Findings");
  });
});

describe("per-agent classifier / search-fold alignment", () => {
  const claude = LINE_CLASSIFIERS.get("claude")!;
  const codex = LINE_CLASSIFIERS.get("codex")!;
  const copilot = LINE_CLASSIFIERS.get("copilot")!;
  const cursor = LINE_CLASSIFIERS.get("cursor")!;
  const pi = LINE_CLASSIFIERS.get("pi")!;
  const antigravity = LINE_CLASSIFIERS.get("antigravity")!;
  const gemini = LINE_CLASSIFIERS.get("gemini")!;

  it("claude: string user + text blocks vs tool results, thinking, markup, isMeta", () => {
    assertFolds(
      claude({
        type: "user",
        timestamp: "t0",
        message: { content: "please refactor the parser module" },
      }),
      { kind: "user", text: "please refactor the parser module" },
    );
    assertFolds(
      claude({
        type: "assistant",
        timestamp: "t1",
        message: {
          content: [
            { type: "thinking", thinking: "hidden parser reasoning" },
            { type: "text", text: "I will start by reading the parser." },
            { type: "tool_use", id: "t1", name: "Read", input: {} },
          ],
        },
      }),
      { kind: "assistant", text: "I will start by reading the parser." },
    );
    assertFolds(
      claude({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "first paragraph" },
            { type: "text", text: "second paragraph" },
          ],
        },
      }),
      { kind: "assistant", text: "first paragraph\nsecond paragraph" },
    );
    assertFolds(
      claude({
        type: "user",
        message: {
          content: [{ type: "tool_result", content: "secret tool output" }],
        },
      }),
      { kind: "skip" },
    );
    assertFolds(
      claude({
        type: "user",
        message: {
          content:
            "<command-name>/model</command-name><command-args>opus</command-args>",
        },
      }),
      { kind: "skip" },
    );
    assertFolds(
      claude({
        type: "user",
        isMeta: true,
        message: { content: "Another Claude session sent a message" },
      }),
      { kind: "skip" },
    );
    assertFolds(claude(null), { kind: "skip" });
    assertFolds(
      claude({
        type: "assistant",
        message: { content: "match but wrong shape" },
      }),
      { kind: "skip" },
    );
  });

  it("codex: user_message + agent_message vs reasoning, and task_complete is turn-only", () => {
    assertFolds(
      codex({
        type: "event_msg",
        timestamp: "t1",
        payload: {
          type: "user_message",
          message: "investigate the daemon race",
        },
      }),
      { kind: "user", text: "investigate the daemon race" },
    );
    assertFolds(
      codex({
        type: "event_msg",
        timestamp: "t2",
        payload: {
          type: "agent_message",
          message: "The daemon race is in the reconciler.",
        },
      }),
      { kind: "assistant", text: "The daemon race is in the reconciler." },
    );
    assertFolds(
      codex({
        type: "event_msg",
        payload: { type: "agent_reasoning", text: "race reasoning noise" },
      }),
      { kind: "skip" },
    );
    assertFolds(codex({ type: "event_msg", payload: null }), { kind: "skip" });
    const complete = codex({
      type: "event_msg",
      timestamp: "t5",
      payload: {
        type: "task_complete",
        last_agent_message: "## Findings",
      },
    });
    expect(complete).toEqual({
      kind: "assistant",
      text: "## Findings",
      timestamp: "t5",
      authoritative: true,
    });
    expect(roleTextsFromMeaning(complete)).toEqual([]);
  });

  it("copilot: plain-string messages vs the re-inlined system prompt", () => {
    assertFolds(
      copilot({
        type: "user.message",
        timestamp: "t2",
        data: { content: "reply with ok" },
      }),
      { kind: "user", text: "reply with ok" },
    );
    assertFolds(
      copilot({
        type: "assistant.message",
        timestamp: "t5",
        data: { content: "ok" },
      }),
      { kind: "assistant", text: "ok" },
    );
    assertFolds(
      copilot({
        type: "system.message",
        data: { role: "system", content: "You are the GitHub Copilot CLI…" },
      }),
      { kind: "skip" },
    );
    assertFolds(copilot({ type: "assistant.message", data: { content: "" } }), {
      kind: "skip",
    });
  });

  it("cursor: unwraps <user_query>, skips tool_use and turn_ended", () => {
    assertFolds(
      cursor({
        role: "user",
        message: {
          content: [
            {
              type: "text",
              text: "<timestamp>Sunday</timestamp>\n<user_query>\nreply with ok\n</user_query>",
            },
          ],
        },
      }),
      { kind: "user", text: "reply with ok" },
    );
    assertFolds(
      cursor({
        role: "assistant",
        message: {
          content: [
            { type: "text", text: "hello" },
            { type: "tool_use", name: "Shell" },
          ],
        },
      }),
      { kind: "assistant", text: "hello" },
    );
    assertFolds(cursor({ type: "turn_ended", status: "success" }), {
      kind: "skip",
    });
  });

  it("pi / omp: stopReason stop vs toolUse, and the first-class toolResult role", () => {
    assertFolds(
      pi({
        type: "message",
        timestamp: "t1",
        message: { role: "user", content: [{ type: "text", text: "hi" }] },
      }),
      { kind: "user", text: "hi" },
    );
    assertFolds(
      pi({
        type: "message",
        timestamp: "t4",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "hmm" },
            { type: "text", text: "done" },
          ],
        },
      }),
      { kind: "assistant", text: "done" },
    );
    assertFolds(
      pi({
        type: "message",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "text", text: "narrating" }],
        },
      }),
      { kind: "skip" },
    );
    assertFolds(
      pi({
        type: "message",
        message: {
          role: "toolResult",
          content: [{ type: "text", text: "output" }],
        },
      }),
      { kind: "skip" },
    );
  });

  it("antigravity: PLANNER_RESPONSE/DONE vs tool-only and USER_REQUEST wrap", () => {
    assertFolds(
      antigravity({
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "t5",
        content: "second reply",
      }),
      { kind: "assistant", text: "second reply" },
    );
    assertFolds(
      antigravity({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "t4",
        content:
          "<USER_REQUEST>\nsecond prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>",
      }),
      { kind: "user", text: "second prompt" },
    );
    assertFolds(
      antigravity({
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: null,
        tool_calls: [{ name: "run_command" }],
      }),
      { kind: "skip" },
    );
  });

  it("gemini: gemini/user messages vs info/error", () => {
    assertFolds(gemini({ type: "gemini", timestamp: "t1", content: "pong" }), {
      kind: "assistant",
      text: "pong",
    });
    assertFolds(
      gemini({
        type: "user",
        timestamp: "t0",
        content: [{ text: "native array prompt" }],
      }),
      { kind: "user", text: "native array prompt" },
    );
    assertFolds(
      gemini({
        type: "user",
        content: JSON.stringify([{ text: "stringified prompt" }]),
      }),
      { kind: "user", text: "stringified prompt" },
    );
    assertFolds(gemini({ type: "info", content: "update available" }), {
      kind: "skip",
    });
    assertFolds(gemini({ type: "error", content: "[API Error]" }), {
      kind: "skip",
    });
  });

  it("opencode 1.x: completed assistant vs mid-turn toolUse", () => {
    assertFolds(
      classifyOpenCode1Message({ role: "user" }, [
        { type: "text", text: "hi" },
      ]),
      { kind: "user", text: "hi" },
    );
    assertFolds(
      classifyOpenCode1Message({ role: "assistant" }, [
        { type: "text", text: "done" },
        { type: "step-finish", reason: "stop" },
      ]),
      { kind: "assistant", text: "done" },
    );
    assertFolds(
      classifyOpenCode1Message({ role: "assistant" }, [
        { type: "text", text: "narrating" },
        { type: "step-finish", reason: "tool-start" },
      ]),
      { kind: "skip" },
    );
  });

  it("opencode 2.x: user/assistant rows vs idle boundary", () => {
    assertFolds(classifyOpenCode2Row("user", { text: "second prompt" }), {
      kind: "user",
      text: "second prompt",
    });
    assertFolds(
      classifyOpenCode2Row("assistant", {
        content: [{ type: "text", text: "second reply" }, { type: "tool" }],
      }),
      { kind: "assistant", text: "second reply" },
    );
    assertFolds(classifyOpenCode2Row("idle", { outcome: "succeeded" }), {
      kind: "skip",
    });
  });
});
