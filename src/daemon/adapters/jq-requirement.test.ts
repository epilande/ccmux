import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { HookAdapter } from "../hook-adapter";
import { createBuiltinHookAdapters } from ".";
import {
  PREINVOCATION_HOOK_SCRIPT as AGY_PREINVOCATION,
  STOP_HOOK_SCRIPT as AGY_STOP,
} from "./antigravity/hook-scripts";
import {
  SESSION_END_HOOK_SCRIPT as CLAUDE_SESSION_END,
  SESSION_START_HOOK_SCRIPT as CLAUDE_SESSION_START,
  STATE_NOTIFY_HOOK_SCRIPT as CLAUDE_STATE_NOTIFY,
} from "./claude/hook-scripts";
import {
  renderPermissionRequestScript as codexPermissionRequest,
  renderSessionStartScript as codexSessionStart,
  renderStopScript as codexStop,
} from "./codex/hook-scripts";
import { COPILOT_MARKER_SCRIPT } from "./copilot/hook-scripts";
import {
  renderBeforeSubmitPromptScript as cursorBeforeSubmit,
  renderSessionEndScript as cursorSessionEnd,
  renderSessionStartScript as cursorSessionStart,
  renderStopScript as cursorStop,
} from "./cursor/hook-scripts";
import {
  JQ_MISSING_FILE,
  clearJqMissingReport,
  describeJqProblems,
  findJqBlockedAgents,
  jqBlockedInstallMessage,
  readJqMissingReport,
} from "./jq-requirement";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

// Every command the hook scripts (and `ccmux setup`) call, except jq. A
// curated dir rather than a trimmed PATH, because macOS 15+ ships
// /usr/bin/jq: dropping Homebrew from PATH would not remove it.
const HOOK_TOOLS = [
  "bash",
  "cat",
  "date",
  "grep",
  "head",
  "mkdir",
  "mv",
  "ps",
  "rm",
  "sed",
  "tr",
];

function makeBinDir(dir: string, withJq: boolean): string {
  mkdirSync(dir, { recursive: true });
  for (const tool of withJq ? [...HOOK_TOOLS, "jq"] : HOOK_TOOLS) {
    const real = Bun.which(tool);
    if (!real) throw new Error(`test needs ${tool} on PATH`);
    symlinkSync(real, join(dir, tool));
  }
  return dir;
}

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function run(
  argv: string[],
  stdin: string,
  env: Record<string, string>,
): Promise<RunResult> {
  const proc = Bun.spawn(argv, {
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env,
    cwd: REPO_ROOT,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

let root: string;
let ccmuxHome: string;
let markersDir: string;

beforeEach(() => {
  root = join(
    tmpdir(),
    `ccmux-jq-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  ccmuxHome = join(root, "ccmux");
  markersDir = join(ccmuxHome, "session-pids");
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface HookCase {
  agent: string;
  name: string;
  script: () => string;
  payload: Record<string, unknown>;
  args?: string[];
  /** What the agent's contract allows on the missing-jq path. */
  expect: { exitCode: number; stdout: string; stderr: "message" | "empty" };
  /** Marker a working (jq present) run writes, for the positive control. */
  marker?: string;
}

const SID = "jq-sid-1";
const CLAUDE_FAIL = { exitCode: 1, stdout: "", stderr: "message" } as const;
const SILENT = { exitCode: 0, stdout: "", stderr: "empty" } as const;

const HOOK_CASES: HookCase[] = [
  {
    agent: "claude",
    name: "SessionStart",
    script: () => CLAUDE_SESSION_START,
    payload: { session_id: SID },
    expect: CLAUDE_FAIL,
    marker: `claude-${SID}.json`,
  },
  {
    agent: "claude",
    name: "SessionEnd",
    script: () => CLAUDE_SESSION_END,
    payload: { session_id: SID },
    expect: CLAUDE_FAIL,
  },
  {
    agent: "claude",
    name: "Notification",
    script: () => CLAUDE_STATE_NOTIFY,
    payload: { session_id: SID, notification_type: "idle_prompt" },
    expect: CLAUDE_FAIL,
    marker: `claude-${SID}.json`,
  },
  {
    agent: "codex",
    name: "SessionStart",
    script: () => codexSessionStart(markersDir),
    payload: { session_id: SID, transcript_path: "/tmp/t.jsonl" },
    expect: SILENT,
    marker: `codex-${SID}.json`,
  },
  {
    agent: "codex",
    name: "Stop",
    script: () => codexStop(markersDir),
    payload: { session_id: SID },
    expect: SILENT,
  },
  {
    agent: "codex",
    name: "PermissionRequest",
    script: () => codexPermissionRequest(markersDir),
    payload: { session_id: SID, tool_name: "Bash" },
    expect: SILENT,
  },
  {
    agent: "cursor",
    name: "sessionStart",
    script: () => cursorSessionStart(markersDir),
    payload: { conversation_id: SID },
    expect: SILENT,
    marker: `cursor-${SID}.json`,
  },
  {
    agent: "cursor",
    name: "sessionEnd",
    script: () => cursorSessionEnd(markersDir),
    payload: { conversation_id: SID },
    expect: SILENT,
  },
  {
    agent: "cursor",
    name: "beforeSubmitPrompt",
    script: () => cursorBeforeSubmit(markersDir),
    payload: { conversation_id: SID, prompt: "hi" },
    expect: SILENT,
    marker: `cursor-${SID}.json`,
  },
  {
    agent: "cursor",
    name: "stop",
    script: () => cursorStop(markersDir),
    payload: { conversation_id: SID },
    expect: SILENT,
    marker: `cursor-${SID}.json`,
  },
  {
    agent: "copilot",
    name: "session-start",
    script: () => COPILOT_MARKER_SCRIPT,
    args: ["session-start"],
    payload: { sessionId: SID },
    expect: SILENT,
    marker: `copilot-${SID}.json`,
  },
  {
    agent: "antigravity",
    name: "PreInvocation",
    script: () => AGY_PREINVOCATION,
    payload: { conversationId: SID },
    expect: { exitCode: 0, stdout: "{}\n", stderr: "empty" },
    marker: `antigravity-${SID}.json`,
  },
  {
    agent: "antigravity",
    name: "Stop",
    script: () => AGY_STOP,
    payload: { conversationId: SID },
    expect: { exitCode: 0, stdout: "{}\n", stderr: "empty" },
    marker: `antigravity-${SID}.json`,
  },
];

async function runHook(c: HookCase, withJq: boolean): Promise<RunResult> {
  const scriptPath = join(root, "hook.sh");
  writeFileSync(scriptPath, c.script(), { mode: 0o755 });
  const bin = makeBinDir(join(root, withJq ? "bin-jq" : "bin"), withJq);
  return run(
    [join(bin, "bash"), scriptPath, ...(c.args ?? [])],
    JSON.stringify(c.payload),
    { PATH: bin, HOME: join(root, "home"), CCMUX_HOME: ccmuxHome },
  );
}

function markerFiles(): string[] {
  return existsSync(markersDir)
    ? readdirSync(markersDir).filter((f) => f.endsWith(".json"))
    : [];
}

it("requiresJq is set on exactly the built-in adapters whose hooks need jq", () => {
  const flagged = createBuiltinHookAdapters()
    .filter((a) => a.requiresJq)
    .map((a) => a.agentType);
  expect(new Set(flagged)).toEqual(new Set(HOOK_CASES.map((c) => c.agent)));
});

describe("hook scripts with jq absent from PATH", () => {
  for (const c of HOOK_CASES) {
    it(`${c.agent} ${c.name}: writes no marker, leaves the breadcrumb, and keeps the agent's exit contract`, async () => {
      const result = await runHook(c, false);

      expect(result.exitCode).toBe(c.expect.exitCode);
      expect(result.stdout).toBe(c.expect.stdout);
      if (c.expect.stderr === "message") {
        expect(result.stderr).toContain("ccmux: jq not found on PATH");
      } else {
        expect(result.stderr).toBe("");
      }
      expect(markerFiles()).toEqual([]);

      const report = readJqMissingReport(ccmuxHome);
      expect(report?.agent).toBe(c.agent);
      expect(report?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      // The breadcrumb sits beside the markers dir, never inside it, so the
      // marker watcher cannot mistake it for a session.
      expect(existsSync(join(markersDir, JQ_MISSING_FILE))).toBe(false);
    });
  }
});

it("a silent hook stays silent when the breadcrumb cannot be written", async () => {
  // A regular file where the ccmux dir should be: mkdir and the breadcrumb
  // open both fail, and Codex reads stderr on some exits as a Deny.
  writeFileSync(ccmuxHome, "not a dir");
  const result = await runHook(
    HOOK_CASES.find((c) => c.agent === "codex" && c.name === "Stop")!,
    false,
  );
  expect(result).toEqual({ stdout: "", stderr: "", exitCode: 0 });
});

// Positive control: the same curated PATH plus jq writes the marker, so the
// tests above fail because jq is missing and not because some other tool is.
describe("hook scripts with jq on the curated PATH", () => {
  for (const c of HOOK_CASES.filter((h) => h.marker)) {
    it(`${c.agent} ${c.name}: writes ${c.marker} and no breadcrumb`, async () => {
      const result = await runHook(c, true);

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(markerFiles()).toEqual([c.marker!]);
      expect(readJqMissingReport(ccmuxHome)).toBeNull();
    });
  }
});

function fakeAdapter(
  agentType: string,
  opts: { requiresJq?: boolean; installed?: boolean } = {},
): HookAdapter {
  return {
    agentType,
    requiresJq: opts.requiresJq,
    isInstalled: () => opts.installed ?? true,
  } as HookAdapter;
}

const noJq = (cmd: string): string | null =>
  cmd === "jq" ? null : `/usr/bin/${cmd}`;
const withJq = (cmd: string): string | null => `/usr/bin/${cmd}`;

describe("findJqBlockedAgents", () => {
  const adapters = [
    fakeAdapter("claude", { requiresJq: true }),
    fakeAdapter("codex", { requiresJq: true }),
    fakeAdapter("opencode"),
  ];

  it("blocks every jq-dependent agent not already skipped when jq is missing", () => {
    expect(findJqBlockedAgents(adapters, new Set(["codex"]), noJq)).toEqual(
      new Set(["claude"]),
    );
  });

  it("blocks nothing when jq is on PATH", () => {
    expect(findJqBlockedAgents(adapters, new Set(), withJq)).toEqual(new Set());
  });
});

describe("describeJqProblems", () => {
  it("names the installed jq-dependent hooks when jq is missing", () => {
    const lines = describeJqProblems(
      [
        fakeAdapter("claude", { requiresJq: true }),
        fakeAdapter("cursor", { requiresJq: true, installed: false }),
        fakeAdapter("pi"),
      ],
      { which: noJq, ccmuxDir: ccmuxHome },
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("the claude hooks write no session markers");
    expect(lines[0]).toContain("Claude sessions disappear from ccmux");
    expect(lines[0]).toContain("brew install jq");
  });

  it("does not claim sessions disappear for agents that stay pane-tracked", () => {
    const [line] = describeJqProblems(
      [fakeAdapter("codex", { requiresJq: true })],
      { which: noJq, ccmuxDir: ccmuxHome },
    );
    expect(line).toContain("the codex hooks write no session markers");
    expect(line).not.toContain("disappear");
    expect(jqBlockedInstallMessage("codex")).not.toContain("disappear");
    expect(jqBlockedInstallMessage("claude")).toContain("disappear");
  });

  it("reports a hook's breadcrumb even when jq is on this PATH", () => {
    mkdirSync(ccmuxHome, { recursive: true });
    writeFileSync(
      join(ccmuxHome, JQ_MISSING_FILE),
      "2026-12-15T10:00:00Z codex\n",
    );
    const lines = describeJqProblems(
      [fakeAdapter("codex", { requiresJq: true })],
      { which: withJq, ccmuxDir: ccmuxHome },
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(
      "The codex hooks ran without jq on their PATH (last at 2026-12-15T10:00:00Z)",
    );
    expect(lines[0]).toContain("make sure your agents' PATH has it too");
    expect(lines[0]).not.toContain("brew install jq");
  });

  it("says nothing when no jq-dependent hook is installed", () => {
    expect(
      describeJqProblems(
        [fakeAdapter("claude", { requiresJq: true, installed: false })],
        { which: noJq, ccmuxDir: ccmuxHome },
      ),
    ).toEqual([]);
  });

  it("clearJqMissingReport removes the breadcrumb", () => {
    mkdirSync(ccmuxHome, { recursive: true });
    writeFileSync(join(ccmuxHome, JQ_MISSING_FILE), "x claude\n");
    clearJqMissingReport(ccmuxHome);
    expect(readJqMissingReport(ccmuxHome)).toBeNull();
  });
});

// End to end through the real CLI under a throwaway HOME / CCMUX_HOME. The
// port is one nothing listens on, so the restart-hint health probe can never
// reach a live daemon.
describe("ccmux setup with jq absent from PATH", () => {
  const SETUP_TIMEOUT_MS = 30_000;

  function cliEnv(bin: string): Record<string, string> {
    return {
      PATH: bin,
      HOME: join(root, "home"),
      CCMUX_HOME: ccmuxHome,
      CCMUX_PORT: "23199",
    };
  }

  function setup(bin: string, ...args: string[]): Promise<RunResult> {
    return run(
      [process.execPath, join(REPO_ROOT, "src/index.ts"), "setup", ...args],
      "",
      cliEnv(bin),
    );
  }

  const claudeSettings = () => join(root, "home", ".claude", "settings.json");

  it(
    "refuses to install Claude hooks, exits 1, and prints the install hint",
    async () => {
      const result = await setup(
        makeBinDir(join(root, "bin"), false),
        "--agent",
        "claude",
      );

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain("Failed: jq not found on PATH");
      expect(result.stdout).toContain("brew install jq");
      expect(result.stdout).toContain("1 agent failed");
      expect(existsSync(claudeSettings())).toBe(false);
      expect(existsSync(join(root, "home", ".claude", "hooks"))).toBe(false);
    },
    SETUP_TIMEOUT_MS,
  );

  it(
    "still installs agents that do not need jq",
    async () => {
      const result = await setup(
        makeBinDir(join(root, "bin"), false),
        "--agent",
        "claude",
        "--agent",
        "pi",
      );

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain("Failed: jq not found on PATH");
      expect(result.stdout).toContain("Setup complete for 1 agent");
      expect(result.stdout).toContain("1 agent failed");
      expect(existsSync(join(root, "home", ".pi"))).toBe(true);
      expect(existsSync(claudeSettings())).toBe(false);
    },
    SETUP_TIMEOUT_MS,
  );

  it(
    "with jq: clears the breadcrumb for installed hooks whose agent is not on PATH",
    async () => {
      const bin = makeBinDir(join(root, "bin-jq"), true);
      await setup(bin, "--agent", "claude");
      writeFileSync(
        join(ccmuxHome, JQ_MISSING_FILE),
        "2026-12-15T10:00:00Z claude\n",
      );

      const rerun = await setup(bin);
      expect(rerun.stdout).toContain("No agents set up");
      expect(readJqMissingReport(ccmuxHome)).toBeNull();
    },
    SETUP_TIMEOUT_MS,
  );

  it(
    "with jq: installs, clears a stale breadcrumb, then --status flags jq once it is gone",
    async () => {
      mkdirSync(ccmuxHome, { recursive: true });
      writeFileSync(
        join(ccmuxHome, JQ_MISSING_FILE),
        "2026-12-15T10:00:00Z claude\n",
      );

      const installed = await setup(
        makeBinDir(join(root, "bin-jq"), true),
        "--agent",
        "claude",
      );
      expect(installed.exitCode).toBe(0);
      expect(installed.stdout).not.toContain("Failed");
      expect(existsSync(claudeSettings())).toBe(true);
      expect(readFileSync(claudeSettings(), "utf-8")).toContain(
        "ccmux-session-start",
      );
      expect(readJqMissingReport(ccmuxHome)).toBeNull();

      const status = await setup(
        makeBinDir(join(root, "bin"), false),
        "--status",
        "--agent",
        "claude",
      );
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain("claude: installed");
      expect(status.stdout).toContain(
        "the claude hooks write no session markers",
      );
    },
    SETUP_TIMEOUT_MS,
  );
});
