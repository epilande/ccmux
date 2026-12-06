import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  SESSION_START_HOOK_SCRIPT,
  SESSION_END_HOOK_SCRIPT,
  STATE_NOTIFY_HOOK_SCRIPT,
} from "./hook-scripts";

// The exact runtime template every Claude hook now uses to resolve its markers dir.
// Single-quoted so the `${...}`/`$HOME` are literal (no TS interpolation). This is the
// behavior under test: the dir is resolved from $CCMUX_HOME at hook RUNTIME, not baked
// in at install time, so one installed hook serves both normal use and an isolated home.
const RUNTIME_MARKERS_DIR =
  'MARKERS_DIR="${CCMUX_HOME:-$HOME/.config/ccmux}/session-pids"';

interface ScriptResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

describe("claude hook script templates", () => {
  describe.each([
    ["ccmux-session-start.sh", SESSION_START_HOOK_SCRIPT],
    ["ccmux-session-end.sh", SESSION_END_HOOK_SCRIPT],
    ["ccmux-state-notify.sh", STATE_NOTIFY_HOOK_SCRIPT],
  ] as const)("%s", (_name, script) => {
    it("resolves the markers dir from CCMUX_HOME at runtime", () => {
      expect(script).toContain(RUNTIME_MARKERS_DIR);
    });

    it("does not bake a compile-time markers path", () => {
      // Pre-change scripts inlined an absolute MARKERS_DIR from config at build time.
      // Guard against a regression that reintroduces a literal (non-`$`) home path.
      expect(script).not.toMatch(/^MARKERS_DIR="\/[^$]/m);
    });

    it("starts with a bash shebang", () => {
      expect(script.startsWith("#!/bin/bash")).toBe(true);
    });
  });

  it("session-start writes a claude- marker via atomic tmp+mv", () => {
    expect(SESSION_START_HOOK_SCRIPT).toContain(
      'MARKER_FILE="$MARKERS_DIR/claude-$SESSION_ID.json"',
    );
    expect(SESSION_START_HOOK_SCRIPT).toContain(
      'mv "$MARKER_FILE.tmp" "$MARKER_FILE"',
    );
    expect(SESSION_START_HOOK_SCRIPT).toContain('agent_type: "claude"');
  });

  it("session-start resolves the real claude pid by walking ancestry, not $PPID", () => {
    // Regression: Claude Code 2.1.250 runs hooks from a tty-less `sh -c`
    // wrapper, so trusting $PPID stored a dead pid + tty "?" and the marker
    // never bound. The walk prefers a comm=claude ancestor, else the first
    // ancestor with a real controlling terminal, rejecting every no-tty
    // spelling (macOS/BSD ps prints "??", Linux prints "?").
    expect(SESSION_START_HOOK_SCRIPT).toMatch(/claude\|\*\/claude/);
    expect(SESSION_START_HOOK_SCRIPT).toContain('""|"?"|"??"|"-"');
    expect(SESSION_START_HOOK_SCRIPT).toContain('--arg pid "$CLAUDE_PID"');
    expect(SESSION_START_HOOK_SCRIPT).toContain('--arg tty "$CLAUDE_TTY"');
  });

  it("state-notify backfills pid/tty from the ancestry walk, not $PPID", () => {
    expect(STATE_NOTIFY_HOOK_SCRIPT).toMatch(/claude\|\*\/claude/);
    expect(STATE_NOTIFY_HOOK_SCRIPT).toContain('--arg pid "$CLAUDE_PID"');
    expect(STATE_NOTIFY_HOOK_SCRIPT).toContain('--arg tty "$CLAUDE_TTY"');
  });
});

describe("claude hook script execution (requires bash + jq)", () => {
  let tempRoot: string;
  let scriptPath: string;

  beforeEach(() => {
    tempRoot = join(
      tmpdir(),
      `ccmux-claude-script-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    mkdirSync(tempRoot, { recursive: true });
    scriptPath = join(tempRoot, "hook.sh");
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function writeScript(content: string): void {
    writeFileSync(scriptPath, content, { mode: 0o755 });
  }

  async function runScript(
    stdin: string,
    env: Record<string, string | undefined>,
  ): Promise<ScriptResult> {
    const proc = Bun.spawn(["/bin/bash", scriptPath], {
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  it("session-start writes the marker under $CCMUX_HOME/session-pids when CCMUX_HOME is set", async () => {
    writeScript(SESSION_START_HOOK_SCRIPT);
    const ccmuxHome = join(tempRoot, "isolated-home");
    const result = await runScript(
      JSON.stringify({
        session_id: "sid-isolated",
        hook_event_name: "SessionStart",
      }),
      { ...process.env, CCMUX_HOME: ccmuxHome, HOME: join(tempRoot, "real") },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");

    const markerFile = join(
      ccmuxHome,
      "session-pids",
      "claude-sid-isolated.json",
    );
    expect(existsSync(markerFile)).toBe(true);
    const marker = JSON.parse(readFileSync(markerFile, "utf-8"));
    expect(marker.agent_type).toBe("claude");
    expect(marker.session_id).toBe("sid-isolated");
    expect(marker.state).toBe("idle");
  });

  it("session-start falls back to $HOME/.config/ccmux/session-pids when CCMUX_HOME is unset", async () => {
    writeScript(SESSION_START_HOOK_SCRIPT);
    const fakeHome = join(tempRoot, "real");
    const result = await runScript(
      JSON.stringify({
        session_id: "sid-default",
        hook_event_name: "SessionStart",
      }),
      // CCMUX_HOME: undefined makes Bun.spawn unset it even if the dev's shell exports one.
      { ...process.env, HOME: fakeHome, CCMUX_HOME: undefined },
    );
    expect(result.exitCode).toBe(0);

    const markerFile = join(
      fakeHome,
      ".config",
      "ccmux",
      "session-pids",
      "claude-sid-default.json",
    );
    expect(existsSync(markerFile)).toBe(true);
  });

  it("session-end removes the marker under $CCMUX_HOME/session-pids", async () => {
    writeScript(SESSION_END_HOOK_SCRIPT);
    const ccmuxHome = join(tempRoot, "isolated-home");
    const markersDir = join(ccmuxHome, "session-pids");
    mkdirSync(markersDir, { recursive: true });
    const markerFile = join(markersDir, "claude-sid-end.json");
    writeFileSync(markerFile, JSON.stringify({ session_id: "sid-end" }));

    const result = await runScript(
      JSON.stringify({ session_id: "sid-end", hook_event_name: "SessionEnd" }),
      { ...process.env, CCMUX_HOME: ccmuxHome },
    );
    expect(result.exitCode).toBe(0);
    expect(existsSync(markerFile)).toBe(false);
  });

  it("state-notify creates the marker under $CCMUX_HOME/session-pids with the mapped state", async () => {
    writeScript(STATE_NOTIFY_HOOK_SCRIPT);
    const ccmuxHome = join(tempRoot, "isolated-home");
    const result = await runScript(
      JSON.stringify({
        session_id: "sid-notify",
        notification_type: "permission_prompt",
      }),
      { ...process.env, CCMUX_HOME: ccmuxHome },
    );
    expect(result.exitCode).toBe(0);

    const markerFile = join(
      ccmuxHome,
      "session-pids",
      "claude-sid-notify.json",
    );
    expect(existsSync(markerFile)).toBe(true);
    const marker = JSON.parse(readFileSync(markerFile, "utf-8"));
    expect(marker.agent_type).toBe("claude");
    expect(marker.state).toBe("waiting_permission");
  });

  /** Run state-notify against a fresh marker and return the parsed result. */
  async function runStateNotify(
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    writeScript(STATE_NOTIFY_HOOK_SCRIPT);
    const ccmuxHome = join(tempRoot, "isolated-home");
    const result = await runScript(JSON.stringify(payload), {
      ...process.env,
      CCMUX_HOME: ccmuxHome,
    });
    expect(result.exitCode).toBe(0);
    const markerFile = join(
      ccmuxHome,
      "session-pids",
      `claude-${payload.session_id}.json`,
    );
    expect(existsSync(markerFile)).toBe(true);
    return JSON.parse(readFileSync(markerFile, "utf-8"));
  }

  it("state-notify parses the tool name out of a permission message", async () => {
    const marker = await runStateNotify({
      session_id: "sid-tool",
      notification_type: "permission_prompt",
      message: "Claude needs your permission to use Bash",
    });
    expect(marker.state).toBe("waiting_permission");
    expect(marker.pending_tool).toBe("Bash");
  });

  it("state-notify preserves an mcp__ tool name", async () => {
    const marker = await runStateNotify({
      session_id: "sid-mcp",
      notification_type: "permission_prompt",
      message: "Claude needs your permission to use mcp__github__create_issue",
    });
    expect(marker.pending_tool).toBe("mcp__github__create_issue");
  });

  it("state-notify leaves pending_tool null when the message has no tool", async () => {
    const marker = await runStateNotify({
      session_id: "sid-noshape",
      notification_type: "permission_prompt",
      message: "something unexpected with no parseable tool",
    });
    expect(marker.state).toBe("waiting_permission");
    expect(marker.pending_tool).toBeNull();
  });

  it("state-notify clears pending_tool on an idle_prompt", async () => {
    const marker = await runStateNotify({
      session_id: "sid-idle",
      notification_type: "idle_prompt",
      message: "Claude is waiting for your input",
    });
    expect(marker.state).toBe("idle");
    expect(marker.pending_tool).toBeNull();
  });
});

describe("claude state-notify marker timestamps (requires bash + jq)", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = join(
      tmpdir(),
      `ccmux-claude-stamp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    // A `date` that answers a fixed 2001 epoch: a script that stamps with
    // `date +%s` (whole seconds) lands outside the run's window below, so
    // this fails deterministically instead of only near a second boundary.
    mkdirSync(join(tempRoot, "bin"), { recursive: true });
    writeFileSync(join(tempRoot, "bin", "date"), "#!/bin/sh\necho 1000000000\n", {
      mode: 0o755,
    });
    writeFileSync(join(tempRoot, "hook.sh"), STATE_NOTIFY_HOOK_SCRIPT, {
      mode: 0o755,
    });
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  async function notify(notificationType: string): Promise<{
    marker: Record<string, unknown>;
    before: number;
    after: number;
  }> {
    const ccmuxHome = join(tempRoot, "home");
    const before = Date.now() / 1000;
    const proc = Bun.spawn(["/bin/bash", join(tempRoot, "hook.sh")], {
      stdin: new TextEncoder().encode(
        JSON.stringify({
          session_id: "sid-stamp",
          notification_type: notificationType,
        }),
      ),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        CCMUX_HOME: ccmuxHome,
        PATH: `${join(tempRoot, "bin")}:${process.env.PATH}`,
      },
    });
    expect(await proc.exited).toBe(0);
    // Exclusive bound one ms past the sample: jq's `now` has sub-ms
    // precision, while Date.now() is floored to the ms it is still in.
    const after = (Date.now() + 1) / 1000;
    const marker = JSON.parse(
      readFileSync(
        join(ccmuxHome, "session-pids", "claude-sid-stamp.json"),
        "utf-8",
      ),
    );
    return { marker, before, after };
  }

  it("stamps fractional seconds when it creates the marker", async () => {
    const { marker, before, after } = await notify("permission_prompt");
    for (const key of ["state_timestamp", "timestamp"]) {
      expect(marker[key]).toBeGreaterThanOrEqual(before);
      expect(marker[key]).toBeLessThan(after);
    }
  });

  it("stamps fractional seconds when it updates an existing marker", async () => {
    await notify("permission_prompt");
    const { marker, before, after } = await notify("idle_prompt");
    expect(marker.state).toBe("idle");
    expect(marker.state_timestamp).toBeGreaterThanOrEqual(before);
    expect(marker.state_timestamp).toBeLessThan(after);
  });
});
