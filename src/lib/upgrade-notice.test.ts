import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  settleFreshInstall,
  settleUpgradeNotice,
  upgradeNoticeDue,
} from "./upgrade-notice";

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ccmux-upgrade-notice-"));
  home = join(root, "ccmux");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function seed(name: string, content = "{}") {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, name), content);
}

describe("upgrade notice", () => {
  // Each is something 1.4 leaves behind on its own: hand-written config, UI
  // state, or only what the daemon wrote for someone who changed neither.
  for (const [name, content] of [
    ["ccmux.json", '{"theme":"nord"}'],
    ["state.json", '{"version":1,"lastSeen":{}}'],
    ["state.json", "{ torn"],
    ["ccmux.log", ""],
  ] as const) {
    it(`is due once over an existing ${name} (${content || "empty"})`, () => {
      seed(name, content);
      settleFreshInstall(home);
      expect(upgradeNoticeDue(home)).toBe(true);

      settleUpgradeNotice(home);
      expect(upgradeNoticeDue(home)).toBe(false);
      // A later launch runs the same pair again.
      settleFreshInstall(home);
      expect(upgradeNoticeDue(home)).toBe(false);
      expect(readFileSync(join(home, name), "utf-8")).toBe(content);
    });
  }

  it("stays dismissed when another writer rewrites state.json", () => {
    seed("state.json", '{"groupBy":"cwd"}');
    settleUpgradeNotice(home);
    seed("state.json", '{"version":1,"lastSeen":{}}');
    expect(upgradeNoticeDue(home)).toBe(false);
  });

  it("is never due on a fresh install, whatever 1.5 writes next", () => {
    expect(upgradeNoticeDue(home)).toBe(false);
    settleFreshInstall(home);
    seed("state.json", '{"version":1,"lastSeen":{}}');
    seed("ccmux.json");
    expect(upgradeNoticeDue(home)).toBe(false);
  });

  it("takes an empty dir as a fresh install", () => {
    mkdirSync(home, { recursive: true });
    settleFreshInstall(home);
    seed("ccmux.json");
    expect(upgradeNoticeDue(home)).toBe(false);
  });

  it("neither throws nor claims an upgrade when it cannot write", () => {
    writeFileSync(join(root, "file"), "");
    const blocked = join(root, "file", "ccmux");
    expect(() => settleFreshInstall(blocked)).not.toThrow();
    expect(upgradeNoticeDue(blocked)).toBe(false);
  });

  describe("through the CLI", () => {
    const run = (...args: string[]) => {
      const { exitCode, stderr } = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "../index.ts"), ...args],
        {
          cwd: join(import.meta.dir, "../.."),
          env: { ...process.env, CCMUX_HOME: home },
        },
      );
      expect(stderr.toString()).toBe("");
      expect(exitCode).toBe(0);
    };

    it("settles a fresh install before the command writes its own files", () => {
      run("config", "set", "theme", "nord");
      expect(existsSync(join(home, "ccmux.json"))).toBe(true);
      expect(upgradeNoticeDue(home)).toBe(false);
    });

    for (const args of [
      ["completion", "zsh"],
      ["__complete", "zsh", "--", "ccmux", ""],
    ])
      it(`writes nothing for ${args.join(" ")}`, () => {
        run(...args);
        expect(existsSync(home)).toBe(false);
      });

    it("leaves an upgrade due after a command that is not the picker", () => {
      seed("ccmux.json");
      run("config", "set", "theme", "nord");
      expect(upgradeNoticeDue(home)).toBe(true);
    });
  });
});
