import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Through the real CLI: `lib/config` freezes the preferences path at import,
// and config.test.ts mocks `lib/preferences` for the whole test process.
let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ccmux-prefs-"));
  file = join(home, "ccmux.json");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function run(...args: string[]) {
  const socket = join(home, "no-such-tmux");
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../index.ts"), ...args],
    {
      cwd: join(import.meta.dir, "../.."),
      env: {
        ...process.env,
        CCMUX_HOME: home,
        CCMUX_TMUX_SOCKET: socket,
        TMUX: `${socket},0,0`,
      },
    },
  );
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const TRAILING_COMMA = '{\n  "theme": "nord",,\n  "sidebar": { "width": 42 }\n}\n';

describe("a ccmux.json that can't be used", () => {
  for (const [name, content, reason] of [
    ["a stray comma", TRAILING_COMMA, "JSON Parse error"],
    ["a half-finished edit", '{ "theme": "nord", "sid', "JSON Parse error"],
    ["an empty file", "", "Unexpected end of JSON input"],
    ["a top-level array", '["nord"]', "expected a JSON object"],
    ["a top-level null", "null", "expected a JSON object"],
  ]) {
    for (const [key, value] of [
      ["showPreview", "false"],
      ["sidebar.width", "35"],
    ]) {
      it(`survives config set ${key} with ${name}`, () => {
        writeFileSync(file, content);
        const { exitCode, stdout, stderr } = run("config", "set", key, value);
        expect(exitCode).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toStartWith(`Cannot update ${file}: `);
        expect(stderr).toContain(reason);
        expect(readFileSync(file, "utf-8")).toBe(content);
      });
    }
  }

  for (const github of ['"~/work/*"', '["~/work/*"]', "7", "false"]) {
    it(`survives config set github.exclude with github set to ${github}`, () => {
      const content = `{ "theme": "nord", "github": ${github} }`;
      writeFileSync(file, content);
      const { exitCode, stdout, stderr } = run(
        "config",
        "set",
        "github.exclude",
        '["~/mirrors/**"]',
      );
      expect(exitCode).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toBe(
        `Cannot update ${file}: github must be an object\n` +
          "The file was left unchanged. Fix it, then try again.\n",
      );
      expect(readFileSync(file, "utf-8")).toBe(content);
    });
  }

  it("survives a sidebar width drag", () => {
    writeFileSync(file, TRAILING_COMMA);
    const { exitCode, stderr } = run("sidebar", "--apply-width", "35");
    expect(exitCode).toBe(1);
    expect(stderr).toStartWith(`Cannot update ${file}: `);
    expect(readFileSync(file, "utf-8")).toBe(TRAILING_COMMA);
  });

  // Root reads any file, so there is nothing to refuse.
  it.skipIf(process.getuid?.() === 0)("survives being unreadable", () => {
    writeFileSync(file, '{ "theme": "nord" }');
    chmodSync(file, 0o200);
    const { exitCode, stderr } = run("config", "set", "showPreview", "false");
    chmodSync(file, 0o600);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("EACCES");
    expect(readFileSync(file, "utf-8")).toBe('{ "theme": "nord" }');
  });

  it("still reads as no preferences", () => {
    writeFileSync(file, TRAILING_COMMA);
    const { exitCode, stdout } = run("config", "get", "theme");
    expect(exitCode).toBe(0);
    expect(stdout).toBe("theme: (not set)\n");
  });

  // The daemon reads it this way while it starts, where a throw is a daemon
  // that does not come up.
  it("still reads as no preferences synchronously", () => {
    for (const content of [TRAILING_COMMA, "null", '["nord"]']) {
      writeFileSync(file, content);
      const result = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          'import { getPreferencesSync } from "./src/lib/preferences"; console.log(JSON.stringify(getPreferencesSync()));',
        ],
        {
          cwd: join(import.meta.dir, "../.."),
          env: { ...process.env, CCMUX_HOME: home },
        },
      );
      expect(result.stdout.toString()).toBe("{}\n");
    }
  });
});

describe("a usable ccmux.json", () => {
  it("is created on the first write", () => {
    expect(existsSync(file)).toBe(false);
    expect(run("config", "set", "theme", "nord").exitCode).toBe(0);
    expect(readFileSync(file, "utf-8")).toBe('{\n  "theme": "nord"\n}\n');
  });

  it("keeps its other settings", () => {
    writeFileSync(file, '{"theme":"nord","sidebar":{"position":"right"}}');
    expect(run("config", "set", "sidebar.width", "35").exitCode).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({
      theme: "nord",
      sidebar: { position: "right", width: 35 },
    });
  });
});
