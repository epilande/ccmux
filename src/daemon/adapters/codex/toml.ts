/**
 * Narrow TOML helpers for `~/.codex/config.toml`: the codex hooks feature
 * flag, and the `thread-id` item in the terminal title (at the end of the
 * file, with its own rules).
 *
 * Codex renamed the flag from `codex_hooks` to `hooks` (under `[features]`)
 * around release 0.124, and made it stable/default-on by 0.130. The read
 * side recognizes either name; the write side preserves whichever name is
 * already present, and uses `hooks = true` for new writes.
 *
 * New writes used to use `codex_hooks = true`, so pre-0.124 Codex kept
 * working and newer Codex saw a harmless orphan key. That tradeoff has
 * expired: current Codex prints a deprecation warning for `codex_hooks`
 * on every run, so the compat write now costs every current user a
 * visible warning to serve a version ~30 releases back that also
 * predates the flag going default-on. Fresh installs write the modern
 * name; pre-0.124 Codex is no longer served by `ccmux setup`.
 *
 * Existing configs are deliberately NOT migrated. The writer preserves
 * whichever key a user already has (including flipping a `codex_hooks =
 * false` back to `codex_hooks = true`) rather than silently rewriting a
 * user-authored value -- the same reasoning that keeps uninstall from
 * touching the flag. Renaming in place would also risk a duplicate-key
 * TOML error on a config carrying both names, which Codex rejects at
 * load.
 *
 * Supported form: the standard table form
 *
 *   [features]
 *   hooks = true           # or `codex_hooks = true` pre-0.124
 *
 * Unsupported alternate forms (a user hand-editing their config may still
 * produce these; detection treats them as absent):
 *   - Dotted top-level key:   `features.codex_hooks = true`
 *   - Inline table:           `features = { codex_hooks = true }`
 *   - Quoted keys:            `"features"."codex_hooks" = true`
 *
 * If a user has the flag set via one of the unsupported forms, installing
 * the standard form alongside it would create a TOML duplicate-key error
 * that Codex rejects at load. The caller is expected to surface the raw
 * error in that case so the user can reconcile manually.
 *
 * The writer is line-oriented and preserves comments, blank lines, and
 * user formatting within sections we don't touch.
 */

const FEATURES_HEADER = /^\[\s*features\s*\](?:\s*#.*)?$/;
const ARRAY_TABLE_HEADER = /^\[\[/;
const TABLE_HEADER = /^\[/;
const HOOKS_KV = /^(codex_hooks|hooks)\s*=\s*(true|false)(?:\s|#|$)/;

/**
 * True when `[features]` enables the codex hooks feature under either
 * `codex_hooks = true` (pre-0.124) or `hooks = true` (0.124+). When both
 * keys are present, any `= true` wins (logical OR), so a user with a
 * stale `codex_hooks = false` alongside `hooks = true` (or vice versa)
 * is correctly reported as enabled.
 */
export function isCodexHooksEnabled(content: string): boolean {
  let inFeatures = false;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (ARRAY_TABLE_HEADER.test(line)) {
      inFeatures = false;
      continue;
    }
    if (TABLE_HEADER.test(line)) {
      inFeatures = FEATURES_HEADER.test(line);
      continue;
    }
    if (inFeatures) {
      const m = line.match(HOOKS_KV);
      if (m && m[2] === "true") return true;
    }
  }
  return false;
}

/**
 * Returns content with the codex hooks feature flag ensured to be `true`.
 * Idempotent. Preserves existing comments, blank lines, and the relative
 * ordering of other sections/keys.
 *
 * Resolution order inside `[features]`:
 *   1. If any `(codex_hooks|hooks) = true` already exists, leave content
 *      untouched. Other duplicate keys (including a stale `= false`) are
 *      left alone so we don't silently rewrite user-authored values.
 *   2. Otherwise, if any `(codex_hooks|hooks) = false` exists, flip the
 *      first one to `true` in place, preserving its key name.
 *   3. Otherwise, insert `hooks = true`, the name current Codex expects
 *      and the only one it does not warn about.
 */
export function ensureCodexHooksEnabled(content: string): string {
  if (content === "") {
    return "[features]\nhooks = true\n";
  }

  const lines = content.split("\n");

  let featuresStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (FEATURES_HEADER.test(lines[i].trim())) {
      featuresStart = i;
      break;
    }
  }

  if (featuresStart === -1) {
    const trimmed = content.replace(/\n+$/, "");
    if (trimmed === "") return "[features]\nhooks = true\n";
    return `${trimmed}\n\n[features]\nhooks = true\n`;
  }

  let sectionEnd = lines.length;
  for (let i = featuresStart + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (TABLE_HEADER.test(t) || ARRAY_TABLE_HEADER.test(t)) {
      sectionEnd = i;
      break;
    }
  }

  for (let i = featuresStart + 1; i < sectionEnd; i++) {
    const m = lines[i].trim().match(HOOKS_KV);
    if (m && m[2] === "true") return content;
  }

  for (let i = featuresStart + 1; i < sectionEnd; i++) {
    const m = lines[i].trim().match(HOOKS_KV);
    if (m) {
      const keyName = m[1];
      const flipRe = new RegExp(`(${keyName}\\s*=\\s*)false\\b`);
      lines[i] = lines[i].replace(flipRe, "$1true");
      return ensureTrailingNewline(lines.join("\n"));
    }
  }

  lines.splice(featuresStart + 1, 0, "hooks = true");
  return ensureTrailingNewline(lines.join("\n"));
}

function ensureTrailingNewline(s: string): string {
  return s.endsWith("\n") ? s : s + "\n";
}

const TUI_HEADER = /^\[\s*tui\s*\](?:\s*#.*)?$/;

/** Codex's own default title items, plus the `thread-id` ccmux reads back. */
const TITLE_ITEMS = ["activity", "thread-name", "project-name", "thread-id"];

/**
 * The exact line setup writes. The comment is what lets uninstall tell it from
 * a title the user picked.
 */
const TITLE_LINE = `terminal_title = [${TITLE_ITEMS.map((item) => `"${item}"`).join(", ")}] # added by ccmux`;

export type CodexTitleEdit =
  /** `content` now has the title; write it. */
  | { kind: "added"; content: string }
  /** The configured title already shows the thread id. */
  | { kind: "present" }
  /** The user chose their own title, without the id. */
  | { kind: "custom" }
  /** The config doesn't parse, or its shape has no safe place for the key. */
  | { kind: "unsupported" };

/**
 * Add `thread-id` to Codex's terminal title, unless a title is configured
 * already (an empty list, which turns the title off, counts as one).
 *
 * Unlike the feature flag, a wrong "absent" here would overwrite a choice the
 * user made, so a real parser decides, and it checks the edit too: TOML
 * rejects a second `tui` table, which is what appending one to a config that
 * uses `tui.x = ...` or `tui = {...}` would create.
 */
export function addCodexThreadIdTitle(content: string): CodexTitleEdit {
  const before = readTerminalTitle(content);
  if (before === null) return { kind: "unsupported" };
  if (before !== undefined) {
    // `session-id` is Codex's older name for the same item.
    const shown =
      Array.isArray(before) &&
      (before.includes("thread-id") || before.includes("session-id"));
    return { kind: shown ? "present" : "custom" };
  }

  const lines = content.split("\n");
  const header = lines.findIndex((line) => TUI_HEADER.test(line.trim()));
  let next: string;
  if (header !== -1) {
    lines.splice(header + 1, 0, TITLE_LINE);
    next = ensureTrailingNewline(lines.join("\n"));
  } else {
    const body = content.trimEnd();
    next = `${body}${body && "\n\n"}[tui]\n${TITLE_LINE}\n`;
  }
  return Bun.deepEquals(readTerminalTitle(next), TITLE_ITEMS)
    ? { kind: "added", content: next }
    : { kind: "unsupported" };
}

/** Drop the title line setup added. A title the user edited since stays. */
export function removeCodexThreadIdTitle(content: string): string {
  return content
    .split("\n")
    .filter((line) => line !== TITLE_LINE)
    .join("\n");
}

/** `undefined` when no title is configured, null when the config won't parse. */
function readTerminalTitle(content: string): unknown {
  try {
    const config = Bun.TOML.parse(content) as {
      tui?: { terminal_title?: unknown };
    };
    return config.tui?.terminal_title;
  } catch {
    return null;
  }
}
