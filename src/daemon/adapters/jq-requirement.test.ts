import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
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
  SESSION_END_HOOK_SCRIPT,
  SESSION_START_HOOK_SCRIPT,
  STATE_NOTIFY_HOOK_SCRIPT,
} from "./claude/hook-scripts";
import { describeJqProblems } from "./jq-requirement";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

// Every command the Claude hooks (and `ccmux setup`) call, except jq. A
// curated dir rather than a trimmed PATH, because macOS 15+ ships
// /usr/bin/jq: dropping Homebrew from PATH would not remove it.
const HOOK_TOOLS = [
  "bash",
  "cat",
  "date",
  "grep",
  "mkdir",
  "mv",
  "ps",
  "rm",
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

async function run(
  argv: string[],
  stdin: string,
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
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

beforeEach(() => {
  root = join(
    tmpdir(),
    `ccmux-jq-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  ccmuxHome = join(root, "ccmux");
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("requiresJq is set on exactly the built-in adapters whose hooks need jq", () => {
  const flagged = createBuiltinHookAdapters()
    .filter((a) => a.requiresJq)
    .map((a) => a.agentType);
  expect(new Set(flagged)).toEqual(
    new Set(["claude", "codex", "cursor", "copilot", "antigravity"]),
  );
});

describe("Claude hooks", () => {
  const SID = "jq-sid-1";
  const markers = () => {
    const dir = join(ccmuxHome, "session-pids");
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  const runHook = (script: string, payload: object, withJq: boolean) => {
    const scriptPath = join(root, "hook.sh");
    writeFileSync(scriptPath, script, { mode: 0o755 });
    const bin = makeBinDir(join(root, "bin"), withJq);
    return run([join(bin, "bash"), scriptPath], JSON.stringify(payload), {
      PATH: bin,
      HOME: join(root, "home"),
      CCMUX_HOME: ccmuxHome,
    });
  };

  const cases: Array<[string, string, object]> = [
    ["SessionStart", SESSION_START_HOOK_SCRIPT, { session_id: SID }],
    ["SessionEnd", SESSION_END_HOOK_SCRIPT, { session_id: SID }],
    [
      "Notification",
      STATE_NOTIFY_HOOK_SCRIPT,
      { session_id: SID, notification_type: "idle_prompt" },
    ],
  ];
  for (const [name, script, payload] of cases) {
    it(`${name} without jq: exits 1 with a message and writes no marker`, async () => {
      const result = await runHook(script, payload, false);
      // Exit 1 plus stderr is a visible, non-blocking hook error in Claude.
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("ccmux: jq not found on PATH");
      expect(markers()).toEqual([]);
    });
  }

  // Positive control: the same curated PATH plus jq writes the marker, so
  // the cases above fail because jq is missing and not some other tool.
  it("SessionStart with jq writes the marker", async () => {
    const result = await runHook(SESSION_START_HOOK_SCRIPT, cases[0][2], true);
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(markers()).toEqual([`claude-${SID}.json`]);
  });
});

describe("describeJqProblems", () => {
  const adapter = (agentType: string, installed = true): HookAdapter =>
    ({
      agentType,
      requiresJq: true,
      isInstalled: () => installed,
    }) as HookAdapter;
  const noJq = (cmd: string) => (cmd === "jq" ? null : `/usr/bin/${cmd}`);

  it("warns for installed jq hooks, saying only Claude sessions disappear", () => {
    const [withClaude] = describeJqProblems(
      [adapter("claude"), adapter("codex"), adapter("cursor", false)],
      noJq,
    );
    expect(withClaude).toContain("the claude, codex hooks write no session");
    expect(withClaude).toContain("Claude sessions disappear");
    expect(withClaude).toContain("brew install jq");

    const [codexOnly] = describeJqProblems([adapter("codex")], noJq);
    expect(codexOnly).not.toContain("disappear");
  });

  it("says nothing when jq is on PATH or no jq hook is installed", () => {
    expect(describeJqProblems([adapter("claude")], (c) => c)).toEqual([]);
    expect(describeJqProblems([adapter("claude", false)], noJq)).toEqual([]);
  });
});

// The real CLI under a throwaway HOME / CCMUX_HOME. The port is one nothing
// listens on, so the restart-hint health probe never reaches a live daemon.
describe("ccmux setup without jq", () => {
  it("refuses the Claude hooks, still installs Pi, and exits 1", async () => {
    const home = join(root, "home");
    const result = await run(
      [
        process.execPath,
        join(REPO_ROOT, "src/index.ts"),
        "setup",
        "--agent",
        "claude",
        "--agent",
        "pi",
      ],
      "",
      {
        PATH: makeBinDir(join(root, "bin"), false),
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        CCMUX_HOME: ccmuxHome,
        CCMUX_PORT: "23199",
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("Failed: jq not found on PATH");
    expect(result.stdout).toContain("brew install jq");
    expect(result.stdout).toContain("Setup complete for 1 agent");
    expect(result.stdout).toContain("1 agent failed");
    expect(existsSync(join(home, ".pi"))).toBe(true);
    expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
  }, 30_000);
});
