/**
 * How a live agent's turn is interrupted from outside its pane: the keys
 * `POST /sessions/:id/interrupt` types into it (the picker's `i`).
 *
 * The keys are per agent and none of them is a safe default. An interrupt
 * key that misses its turn lands on an idle composer, where Escape clears a
 * draft (Claude, double-Escape opens rewind) and Ctrl+C arms "press again to
 * exit" (Copilot, Pi, Codex), so an agent earns `interrupt` only once its
 * keys have been checked against a live turn. Per-agent findings live in
 * `docs/agent-adapters.md#interrupting-a-turn`.
 */

/** One agent's interrupt: the runtime shape on `AgentDef.interrupt`, and the
 *  config shape in ccmux.json (both are plain strings). */
export interface InterruptSpec {
  /** Named tmux keys sent in order, {@link INTERRUPT_KEY_GAP_MS} apart. */
  keys: string[];
  /**
   * Extra keys sent FIRST when the bottom of the pane shows `whenPaneShows`
   * (case-insensitive): a mode in which the agent reads the interrupt key as
   * something else. Claude's vim mode is the case: in INSERT the first
   * Escape only leaves the mode (`-- INSERT --` gives way to `esc to
   * interrupt`) and the turn runs on.
   */
  prelude?: { whenPaneShows: string; keys: string[] };
}

/**
 * How long a sent interrupt stays pending on its session (the interrupt tag,
 * `SessionManager.markInterruptRequested`). A key that lands does not flip
 * the row to idle at once: the status waits on the agent's next marker, log
 * line or pane scan. While the tag is live a second interrupt is refused, so
 * a double-tap cannot hit the idle composer the first key returned it to,
 * and the row's next drop to idle reads as the stop the user asked for (no
 * Finished, no unread). Bounded so keys that missed cannot silence a real
 * finish later, and long enough to span a normal scan and Copilot's "Ctrl+C
 * again to exit" window.
 */
export const INTERRUPT_TAG_TTL_MS = 10_000;

/**
 * The gap between two keys of one interrupt. Two Escapes sent back to back
 * can reach the agent as one `ESC ESC` read (Alt+Escape), which OpenCode's
 * press-twice interrupt does not count as two presses.
 */
export const INTERRUPT_KEY_GAP_MS = 150;

/** How many lines from the bottom of a capture a prelude's marker is looked
 *  for in: the footer, not the conversation above it, which can quote it. */
const PRELUDE_TAIL_LINES = 6;

/**
 * The keys to send for one interrupt, given the agent's spec and a capture of
 * its pane (`""` when none was taken or it failed, which sends no prelude).
 */
export function interruptKeySequence(
  spec: InterruptSpec,
  paneContent: string,
): string[] {
  const prelude = spec.prelude;
  if (!prelude) return [...spec.keys];
  const tail = paneContent
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-PRELUDE_TAIL_LINES)
    .join("\n")
    .toLowerCase();
  return tail.includes(prelude.whenPaneShows.toLowerCase())
    ? [...prelude.keys, ...spec.keys]
    : [...spec.keys];
}

/**
 * A key `tmux send-keys` takes as a KEY name rather than literal text: one
 * of tmux's named keys or a single letter or digit, optionally with `C-`,
 * `M-` or `S-` modifiers (`Escape`, `C-c`, `M-Enter`). tmux types any other
 * word (`hello`, `Esc`) as text into the live agent, so config is refused
 * instead.
 */
const TMUX_KEY_NAME =
  /^(?:[CMS]-)*(?:[A-Za-z0-9]|Escape|Enter|Tab|BTab|BSpace|Space|Up|Down|Left|Right|Home|End|PageUp|PageDown|PPage|NPage|IC|DC|F(?:[1-9]|1[0-2]))$/;

function parseKeyList(value: unknown, fieldName: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((key) => typeof key === "string" && TMUX_KEY_NAME.test(key))
  ) {
    throw new Error(
      `Invalid ${fieldName}: must be a non-empty array of tmux key names (e.g. ["Escape"], ["C-c"])`,
    );
  }
  return [...(value as string[])];
}

/** Validate a ccmux.json `interrupt` block into the runtime shape. Shared by
 *  the built-in override and the custom-agent construction. */
export function parseInterruptSpec(
  config: unknown,
  fieldName: string,
): InterruptSpec {
  if (typeof config !== "object" || config === null) {
    throw new Error(`Invalid ${fieldName}: must be an object with "keys"`);
  }
  const { keys, prelude } = config as Record<string, unknown>;
  const spec: InterruptSpec = { keys: parseKeyList(keys, `${fieldName}.keys`) };
  if (prelude !== undefined) {
    const { whenPaneShows, keys: preludeKeys } = (prelude ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof whenPaneShows !== "string" || whenPaneShows.trim() === "") {
      throw new Error(
        `Invalid ${fieldName}.prelude.whenPaneShows: must be a non-empty string`,
      );
    }
    spec.prelude = {
      whenPaneShows,
      keys: parseKeyList(preludeKeys, `${fieldName}.prelude.keys`),
    };
  }
  return spec;
}
