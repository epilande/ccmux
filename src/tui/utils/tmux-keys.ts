import { tmuxLiteralArg } from "../../lib/tmux-exec";

/**
 * The parts of an OpenTUI `KeyEvent` the translation reads. OpenTUI reports a
 * shifted letter as its lowercase name plus `shift` (`A` is `a` + shift), an
 * Alt combination as `meta` (and `option` for CSI-modified keys), and
 * Shift+Tab as `tab` + shift.
 */
export interface ForwardedKey {
  name: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  option?: boolean;
}

/** OpenTUI key names that tmux knows by another name. */
const NAMED_KEYS: Record<string, string> = {
  return: "Enter",
  enter: "Enter",
  // A bare LF is what Ctrl+J sends; OpenTUI names it rather than flagging ctrl.
  linefeed: "C-j",
  tab: "Tab",
  backspace: "BSpace",
  escape: "Escape",
  space: "Space",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "PPage",
  pagedown: "NPage",
  insert: "IC",
  delete: "DC",
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, `F${i + 1}`]),
  ),
};

function modifierPrefix(ctrl: boolean, alt: boolean, shift: boolean): string {
  return `${ctrl ? "C-" : ""}${alt ? "M-" : ""}${shift ? "S-" : ""}`;
}

/** OpenTUI leaves the name empty for Alt plus a punctuation or non-ASCII
 * character (`ESC ;`, `ESC é`); the character is still in the sequence. */
function altCharFromSequence(sequence: string | undefined): string | null {
  const match = /^\x1b([^\x00-\x1f\x7f])$/u.exec(sequence ?? "");
  return match ? match[1]! : null;
}

function isPrintableChar(value: string): boolean {
  return [...value].length === 1 && !/[\x00-\x1f\x7f]/.test(value);
}

/**
 * The `tmux send-keys` arguments (after `-t <pane>`) that reproduce a key the
 * user typed into a focused preview, or null for a key with no tmux spelling.
 * Case survives (shift on a letter sends the capital), modifiers on named keys
 * become tmux's `C-`/`M-`/`S-` prefixes, Shift+Tab is `BTab`, Alt+char is
 * `M-<char>`, and plain characters go through `-l` so tmux never reads one as
 * a key name. Every argument that could end in `;` is escaped, since tmux
 * otherwise parses it as a command separator and drops it.
 */
export function tmuxKeyArgs(event: ForwardedKey): string[] | null {
  const ctrl = Boolean(event.ctrl);
  const shift = Boolean(event.shift);
  const recovered =
    event.name === "" ? altCharFromSequence(event.sequence) : null;
  const alt = Boolean(event.meta || event.option || recovered);
  const name = recovered ?? event.name;

  if (name === "backtab" || (name === "tab" && shift)) {
    return [`${modifierPrefix(ctrl, alt, false)}BTab`];
  }

  const named = NAMED_KEYS[name];
  if (named) return [`${modifierPrefix(ctrl, alt, shift)}${named}`];

  if (!isPrintableChar(name)) return null;

  if (ctrl) {
    const key = `${modifierPrefix(true, alt, false)}${name.toLowerCase()}`;
    return [tmuxLiteralArg(key)];
  }
  const char = shift && /^[a-z]$/.test(name) ? name.toUpperCase() : name;
  if (alt) return [tmuxLiteralArg(`M-${char}`)];
  return ["-l", "--", tmuxLiteralArg(char)];
}
