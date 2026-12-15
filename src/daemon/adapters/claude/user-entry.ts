/**
 * What a Claude Code transcript `user` entry actually is. Claude writes far
 * more than prompts under `type: "user"`, and two consumers must agree on the
 * difference: the status machine (does this entry start a turn?) and the
 * transcript reader (are these the user's words?). One classifier keeps a
 * transcript format change from being fixed in one and missed in the other.
 */

export type ClaudeUserEntryKind =
  /** Something Claude answers with a turn: a typed prompt, a background-task
   *  notification, a teammate message, a `!` shell command. */
  | "prompt"
  /** A prompt-type slash command (a skill or a custom command). It starts a
   *  turn like a prompt, but its text is Claude's markup, not the user's
   *  words. */
  | "command"
  /** An `isMeta` message Claude answers with a turn: a cross-session or
   *  coordinator message, a background-task notification, stop-hook
   *  feedback, a queued plugin prompt. It starts work like a prompt, but it
   *  is not the user's words. */
  | "injected"
  /** Claude's own bookkeeping, which never starts a turn: a local slash
   *  command's record, caveat or output (`/clear`, `/model`), and `isMeta`
   *  text arrays (a plugin's notice, or a skill's expanded prompt and image
   *  placeholders, which ride inside a turn something else started). */
  | "bookkeeping"
  /** Claude's record of an interrupt (Escape mid-turn, or an escaped
   *  permission prompt): a text array reading `[Request interrupted by
   *  user]` or `[Request interrupted by user for tool use]`. The turn is
   *  over and Claude waits at its composer; no hook says so. */
  | "interrupt"
  /** Array content: tool results, which belong to the turn they interrupt. */
  | "tool-result";

/**
 * Leading tags of a local slash command's entries: the `<command-name>`
 * record, the caveat Claude files ahead of it ("not sent to you as a
 * request"), and the output. Matched as a PREFIX because each entry is
 * entirely markup, so a real prompt that merely quotes a tag is unaffected.
 *
 * A `!` shell command's `<bash-input>` / `<bash-stdout>` pair is deliberately
 * NOT here, although it is markup too: Claude Code 2.1.296 answers it with a
 * model turn (observed live, every time), so it starts work like a prompt.
 */
const BOOKKEEPING_PREFIXES = [
  "<command-name>",
  "<local-command-caveat>",
  "<local-command-stdout>",
  "<local-command-stderr>",
];

/**
 * Both kinds of slash command write the same tags, and the LEADING one
 * is what tells them apart. A prompt-type command leads with
 * `<command-message>` (and is followed by an `isMeta` entry carrying the
 * expanded prompt, then the turn). A local command leads with
 * `<command-name>`, sits behind an `isMeta` `<local-command-caveat>`, and
 * runs no turn. Claude Code builds the two shapes in separate functions, and
 * every transcript sampled across 2.1.247-2.1.296 follows the split.
 */
const COMMAND_PREFIX = "<command-message>";

/** The text both of Claude's interrupt records start with (2.1.346, and
 *  every transcript sampled before it). */
const INTERRUPT_PREFIX = "[Request interrupted by user";

/** A text-only array whose every item is an interrupt record. Never a
 *  `tool_result`: a rejected tool's result is its own entry, written ahead
 *  of the interrupt record, and a result that merely quotes the phrase is
 *  not text-typed. */
function isInterruptRecord(content: unknown[]): boolean {
  return (
    content.length > 0 &&
    content.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string" &&
        (item as { text: string }).text.startsWith(INTERRUPT_PREFIX),
    )
  );
}

/**
 * Classify one `user` entry. Shape-guarded: a JSON-valid but schema-invalid
 * entry classifies rather than throws.
 */
export function classifyClaudeUserEntry(entry: {
  isMeta?: unknown;
  message?: { content?: unknown };
}): ClaudeUserEntryKind {
  const content = entry.message?.content;
  const isMeta = entry.isMeta === true;
  // isMeta is checked before the content shape: injected text arrays are not
  // tool results. Every isMeta text array sampled across 2.1.269-2.1.299 is
  // either passive or inside a running turn, while an isMeta string, the
  // local-command caveat aside, was answered with a turn every time.
  if (typeof content !== "string") {
    if (isMeta) return "bookkeeping";
    return Array.isArray(content) && isInterruptRecord(content)
      ? "interrupt"
      : "tool-result";
  }
  const text = content.trimStart();
  if (BOOKKEEPING_PREFIXES.some((prefix) => text.startsWith(prefix))) {
    return "bookkeeping";
  }
  if (isMeta) return "injected";
  if (text.startsWith(COMMAND_PREFIX)) return "command";
  return "prompt";
}
