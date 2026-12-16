/**
 * The one place a `tmux` command line is built.
 *
 * Every call site goes through {@link tmuxArgv} so a configured socket override
 * (see `tmux-socket.ts`) reaches all of them at once, and so a future
 * multi-server wrapper has a single seam to widen. With no override configured
 * the argv is byte-identical to the bare `["tmux", ...args]` it replaced, which
 * `tmux-exec.test.ts` asserts directly.
 *
 * The override is resolved per call rather than once at module load: the daemon
 * marks itself (`markDaemonProcess`) after this module is first imported, and
 * an env lookup is nothing next to the subprocess that follows it.
 */

import { activeTmuxSocketOverride } from "./tmux-socket";

/** `["-S", path]`, `["-L", label]`, or `[]` when no override applies. */
export function tmuxSocketArgs(): string[] {
  const override = activeTmuxSocketOverride();
  if (!override) return [];
  return override.kind === "path"
    ? ["-S", override.value]
    : ["-L", override.value];
}

/** argv for a tmux command, using a caller-resolved binary path. */
export function tmuxArgvFor(binary: string, ...args: string[]): string[] {
  return [binary, ...tmuxSocketArgs(), ...args];
}

/** argv for a tmux command, resolving `tmux` through PATH. */
export function tmuxArgv(...args: string[]): string[] {
  return tmuxArgvFor("tmux", ...args);
}

/**
 * tmux parses any argument that ends in `;` as a command separator, so
 * `send-keys -l ";"` sends nothing and `"a;"` sends `a`. Such an argument is
 * sent as `...\;`, which tmux turns back into the original value.
 */
export function tmuxLiteralArg(arg: string): string {
  return arg.endsWith(";") ? `${arg.slice(0, -1)}\\;` : arg;
}

/**
 * Join several tmux commands into the args of ONE invocation, separated by
 * `;`, each argument passed through {@link tmuxLiteralArg}. tmux stops at the
 * first command that fails, so a caller whose commands can miss their target
 * passes `-q` on them.
 */
export function tmuxBatchArgs(commands: readonly string[][]): string[] {
  return commands.flatMap((command, index) => [
    ...(index === 0 ? [] : [";"]),
    ...command.map(tmuxLiteralArg),
  ]);
}

/**
 * tmux refuses a whole invocation, with "command too long", when its args
 * pack to more than about 16 KB, or (3.7 and later) number over 1000. Half of
 * each leaves headroom.
 */
const TMUX_BATCH_LIMITS = { maxArgs: 500, maxBytes: 8192 };

/**
 * Group items into runs whose commands fit in one `tmuxBatchArgs` invocation,
 * keeping their order. A command too long to share still gets a run alone.
 */
export function tmuxBatches<T>(
  items: readonly T[],
  commandOf: (item: T) => string[],
  { maxArgs, maxBytes } = TMUX_BATCH_LIMITS,
): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let args = 0;
  let bytes = 0;
  for (const item of items) {
    const command = tmuxBatchArgs([commandOf(item)]);
    // Count the `;` before each command as one more arg; tmux packs every
    // arg with a NUL.
    const itemArgs = command.length + 1;
    const itemBytes = command.reduce(
      (sum, arg) => sum + Buffer.byteLength(arg) + 1,
      2,
    );
    if (
      batch.length > 0 &&
      (args + itemArgs > maxArgs || bytes + itemBytes > maxBytes)
    ) {
      batches.push(batch);
      batch = [];
      args = 0;
      bytes = 0;
    }
    batch.push(item);
    args += itemArgs;
    bytes += itemBytes;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/**
 * Run a tmux command synchronously and return its stdout, or null on failure.
 *
 * Synchronous (unlike ccmux's other tmux queries) because the "osc"
 * notification backend's probe and termname sniff run inside synchronous
 * delivery code; both are cheap, infrequent reads. `binary` lets the daemon
 * pass its once-resolved absolute `tmux` path.
 */
export function tmuxCaptureSync(
  args: string[],
  binary = "tmux",
): string | null {
  try {
    const result = Bun.spawnSync(tmuxArgvFor(binary, ...args), {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (!result.success) return null;
    return result.stdout.toString();
  } catch {
    return null;
  }
}

/** POSIX single-quoting, for a tmux invocation embedded in a shell string. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `tmux ...` prefix for a nested invocation inside a shell string (a
 * `run-shell` body, a hook). `"tmux"` with no override, so the surrounding
 * string is unchanged in the default case.
 */
export function tmuxShellPrefix(): string {
  const args = tmuxSocketArgs();
  if (args.length === 0) return "tmux";
  return `tmux ${args[0]} ${shellQuote(args[1])}`;
}
