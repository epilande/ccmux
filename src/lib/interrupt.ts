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
   * Extra keys sent FIRST when the pane's footer (below the composer) shows
   * `whenPaneShows` (case-insensitive): a mode in which the agent reads the interrupt key as
   * something else. Claude's vim mode is the case: in INSERT the first
   * Escape only leaves the mode (`-- INSERT --` gives way to `esc to
   * interrupt`) and the turn runs on.
   */
  prelude?: { whenPaneShows: string; keys: string[] };
}

/**
 * How long an interrupt tag lives (`SessionManager.markInterruptSending`).
 * It is set as the first key goes out, and while it is live a second
 * interrupt is refused: a key that lands does not flip the row to idle at
 * once (the status waits on the agent's next marker, log line or pane scan),
 * and a double-tap would pass the `working` gate again and hit the idle
 * composer the first key returned it to.
 *
 * Once the key that stops the turn goes out (the last of the sequence), the
 * tag is also attributed (`SessionManager.attributeInterrupt`):
 *
 * - the row's next drop to idle is read as the stop the user asked for
 *   (`endReason: "interrupted"`): no Finished notification, no unread mark,
 *   unless the agent's own record says the turn finished normally;
 * - Claude's stale-pane check runs without its 30s activity guard, and the
 *   daemon scans every {@link INTERRUPT_RESCAN_MS}, so a turn stopped before
 *   it wrote anything (no transcript record) idles in about a second.
 *
 * The tag belongs to one turn: its end consumes it, and a prompt sent after
 * it drops it. Bounded so that keys which missed cannot silence a real
 * finish later on. Long enough for the slowest agent here to settle, and to
 * outlast Copilot's "Ctrl+C again to exit" window.
 */
export const INTERRUPT_TAG_TTL_MS = 10_000;

/**
 * How soon after an interrupt the daemon scans again, and how often while
 * any interrupt is pending. Not sooner: a Claude log processed in the last
 * second is skipped by every reconciler arm (the watcher's 1s debounce).
 */
export const INTERRUPT_RESCAN_MS = 1_300;

/**
 * The gap between two keys of one interrupt. Two Escapes sent back to back
 * can reach the agent as one `ESC ESC` read (Alt+Escape), which OpenCode's
 * press-twice interrupt does not count as two presses.
 */
export const INTERRUPT_KEY_GAP_MS = 150;

/** A full-width horizontal rule: the border a TUI draws around its composer.
 *  Box-drawing dashes only, and nothing else on the line, so neither a prose
 *  line with a dash in it nor an answer's own `────` beside a sidebar counts:
 *  Claude's `─` borders, and OpenCode's composer bottom edge (`╹▀▀▀…`, the
 *  same on 1.19.6, 2.0.21 and 2.5.1), under which it draws `esc interrupt`. */
const RULE_LINE = /^\s*╹?(?:[─━]{8,}|▀{8,})\s*$/;

/** OpenCode's composer bottom edge by its start alone: `╹`, a run of `▀`,
 *  then a blank or the end. Past 120 columns OpenCode draws a sidebar on the
 *  right, and a long cwd:branch wraps its last line onto the edge's own row,
 *  which `RULE_LINE` then misses. A `╹▀` row is the edge whatever follows it;
 *  a `─` rule with text after it stays a body line. */
const OPENCODE_COMPOSER_EDGE = /^\s*╹▀{8,}(?:\s|$)/;

/**
 * The lines of a capture a prelude's marker, or the running turn's
 * interrupt control between keys (`paneShowsTurnRunning`), is looked for in:
 * the footer under the composer, never the conversation above it, which can
 * quote either (a NORMAL-mode Claude whose last answer mentions
 * `-- INSERT --` must not get a second Escape at its idle composer, nor an
 * OpenCode one whose answer quotes `esc interrupt`). That is everything
 * below the last horizontal rule, or with no rule in the capture, the last
 * non-blank line alone. A footer the capture missed sends no prelude, which
 * is the safe miss: the one key leaves the mode and the turn runs on.
 */
export function paneFooter(paneContent: string): string {
  const lines = paneContent.split("\n").filter((line) => line.trim() !== "");
  let lastRule = -1;
  for (const [index, line] of lines.entries()) {
    if (RULE_LINE.test(line) || OPENCODE_COMPOSER_EDGE.test(line)) {
      lastRule = index;
    }
  }
  const footer = lastRule === -1 ? lines.slice(-1) : lines.slice(lastRule + 1);
  return footer.join("\n").toLowerCase();
}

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
  return paneFooter(paneContent).includes(prelude.whenPaneShows.toLowerCase())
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
