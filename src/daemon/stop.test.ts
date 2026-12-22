import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  readFileSync,
  writeFileSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  rmSync,
} from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { spawn, type ChildProcess } from "child_process";
import { stopDaemon, isDaemonRunning } from "./lifecycle";
import { DAEMON_PORT, getPidFilePath } from "../lib/config";
import { DaemonServer } from "./server";
import { SessionManager } from "./sessions";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";

/**
 * Tests spawn real processes to test actual signal delivery rather than
 * mocking process.kill. The cross-port tests go further: each "daemon" is a
 * real stand-in that listens on its own ephemeral port, answers `/health`
 * with its pid, and carries `daemon start` in its argv, so the command line
 * cannot tell them apart; only the port check can.
 */

const spawnedPids: number[] = [];

function spawnSleepProcess(): number {
  const child = spawn("sleep", ["60"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  spawnedPids.push(child.pid!);
  return child.pid!;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Save/restore the real PID file so tests don't interfere with a running daemon */
let savedPidFileContent: string | null = null;
let tempCcmuxHome: string | null = null;
// Restored (not deleted) on teardown: the test preload's isolated CCMUX_HOME
// must outlive this file, or later subprocesses fall back to ~/.config/ccmux.
const originalCcmuxHome = process.env.CCMUX_HOME;
const originalFetch = globalThis.fetch;
const originalBunSpawn = Bun.spawn;

function getTestPidFile(): string {
  return getPidFilePath();
}

function savePidFile() {
  tempCcmuxHome = join(
    tmpdir(),
    `ccmux-stop-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  process.env.CCMUX_HOME = tempCcmuxHome;
  const pidFile = getTestPidFile();
  mkdirSync(dirname(pidFile), { recursive: true });
  savedPidFileContent = existsSync(pidFile)
    ? readFileSync(pidFile, "utf-8")
    : null;
}

function restorePidFile() {
  for (const pid of spawnedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  spawnedPids.length = 0;
  globalThis.fetch = originalFetch;
  Bun.spawn = originalBunSpawn;

  const pidFile = getTestPidFile();
  if (savedPidFileContent !== null) {
    writeFileSync(pidFile, savedPidFileContent);
  } else if (existsSync(pidFile)) {
    unlinkSync(pidFile);
  }
  if (tempCcmuxHome) {
    rmSync(tempCcmuxHome, { recursive: true, force: true });
    tempCcmuxHome = null;
  }
  if (originalCcmuxHome === undefined) delete process.env.CCMUX_HOME;
  else process.env.CCMUX_HOME = originalCcmuxHome;
}

/**
 * A stand-in ccmux daemon: `bun <script> daemon start`, listening on an
 * ephemeral loopback port. `reportsPid: false` mimics a daemon built before
 * `/health` carried its pid.
 */
async function startStandInDaemon(
  options: { reportsPid?: boolean } = {},
): Promise<{ pid: number; port: number }> {
  const { reportsPid = true } = options;
  const script = join(tempCcmuxHome!, `stand-in-${Math.random()}.ts`);
  writeFileSync(
    script,
    `const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => Response.json(${reportsPid ? "{ status: 'ok', pid: process.pid }" : "{ status: 'ok' }"}),
});
console.log(server.port);
setInterval(() => {}, 1 << 30);
`,
  );
  const child: ChildProcess = spawn(
    process.execPath,
    [script, "daemon", "start"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  spawnedPids.push(child.pid!);
  const port = await new Promise<number>((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const line = out.split("\n")[0];
      if (out.includes("\n") && line) resolve(parseInt(line, 10));
    });
    child.on("exit", () => reject(new Error("stand-in daemon exited")));
  });
  return { pid: child.pid!, port };
}

/** A loopback port nothing listens on: bound once to learn it, then released. */
function freePort(): number {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = server.port!;
  server.stop(true);
  return port;
}

function writePidFileFor(port: number, pid: number): void {
  writeFileSync(getPidFilePath(port), String(pid));
}

/** Waits briefly for a signalled process to go away. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

describe("getPidFilePath", () => {
  beforeEach(savePidFile);
  afterEach(restorePidFile);

  it("keeps the historical ccmux.pid for the default port", () => {
    expect(getPidFilePath(2269)).toBe(join(tempCcmuxHome!, "ccmux.pid"));
  });

  it("gives every other port its own file", () => {
    expect(getPidFilePath(2270)).toBe(join(tempCcmuxHome!, "ccmux-2270.pid"));
    expect(getPidFilePath(2270)).not.toBe(getPidFilePath(2271));
  });

  it("defaults to the configured daemon port", () => {
    expect(getPidFilePath()).toBe(getPidFilePath(DAEMON_PORT));
  });
});

describe("stopDaemon", () => {
  beforeEach(savePidFile);
  afterEach(restorePidFile);

  it("reports not-running when no PID file exists", async () => {
    const port = freePort();
    expect(await stopDaemon(port)).toEqual({ kind: "not-running" });
  });

  it("stops the daemon confirmed on its own port and removes its PID file", async () => {
    const daemon = await startStandInDaemon();
    writePidFileFor(daemon.port, daemon.pid);

    expect(await stopDaemon(daemon.port)).toEqual({
      kind: "stopped",
      pid: daemon.pid,
    });
    await settle();
    expect(isAlive(daemon.pid)).toBe(false);
    expect(existsSync(getPidFilePath(daemon.port))).toBe(false);
  });

  it("clears the PID file when its process is already dead", async () => {
    const port = freePort();
    writePidFileFor(port, 999999);
    expect(await stopDaemon(port)).toEqual({ kind: "not-running" });
    expect(existsSync(getPidFilePath(port))).toBe(false);
  });

  it("a stop on one port leaves the daemon on another port alone", async () => {
    const a = await startStandInDaemon();
    const b = await startStandInDaemon();
    writePidFileFor(a.port, a.pid);
    writePidFileFor(b.port, b.pid);

    expect(await stopDaemon(b.port)).toEqual({ kind: "stopped", pid: b.pid });
    await settle();

    expect(isAlive(b.pid)).toBe(false);
    expect(isAlive(a.pid)).toBe(true);
    expect(readFileSync(getPidFilePath(a.port), "utf-8")).toBe(String(a.pid));
  });

  it("never signals another port's daemon named by this port's PID file", async () => {
    // The pre-fix shape: one shared file, last written by the daemon on
    // port A, read by `CCMUX_PORT=<b> ccmux daemon stop`.
    const a = await startStandInDaemon();
    const emptyPort = freePort();
    writePidFileFor(a.port, a.pid);
    writePidFileFor(emptyPort, a.pid);

    // A live daemon and an empty port: it could as well be this port's daemon
    // stuck before it binds, so it is reported rather than signalled.
    expect(await stopDaemon(emptyPort)).toEqual({
      kind: "unconfirmed",
      pid: a.pid,
    });
    await settle();

    expect(isAlive(a.pid)).toBe(true);
    expect(existsSync(getPidFilePath(emptyPort))).toBe(true);
    expect(readFileSync(getPidFilePath(a.port), "utf-8")).toBe(String(a.pid));
  });

  it("never signals another port's daemon when this port has its own daemon", async () => {
    const a = await startStandInDaemon();
    const b = await startStandInDaemon();
    writePidFileFor(a.port, a.pid);
    writePidFileFor(b.port, a.pid); // wrong file: names A, B is the listener

    expect(await stopDaemon(b.port)).toEqual({ kind: "not-running" });
    await settle();

    // Neither was signalled; the caller's orphan path owns B from here.
    expect(isAlive(a.pid)).toBe(true);
    expect(isAlive(b.pid)).toBe(true);
    expect(readFileSync(getPidFilePath(a.port), "utf-8")).toBe(String(a.pid));
  });

  it("does not signal a stale PID that now belongs to an unrelated process", async () => {
    const innocent = spawnSleepProcess();
    const port = freePort();
    writePidFileFor(port, innocent);

    expect(await stopDaemon(port)).toEqual({ kind: "not-running" });
    await settle();

    expect(isAlive(innocent)).toBe(true);
    expect(existsSync(getPidFilePath(port))).toBe(false);
  });

  it("stops a daemon that predates the /health pid when the port listener confirms it", async () => {
    const daemon = await startStandInDaemon({ reportsPid: false });
    writePidFileFor(daemon.port, daemon.pid);
    // The listener lookup, not the health body, is the confirmation here.
    Bun.spawn = ((cmd: string[]) => ({
      stdout: new Blob([
        cmd[0] === "ps"
          ? "/usr/bin/bun x daemon start"
          : cmd[0] === "lsof"
            ? `${daemon.pid}\n`
            : "",
      ]).stream(),
      exited: Promise.resolve(0),
    })) as unknown as typeof Bun.spawn;

    expect(await stopDaemon(daemon.port)).toEqual({
      kind: "stopped",
      pid: daemon.pid,
    });
    await settle();
    expect(isAlive(daemon.pid)).toBe(false);
  });

  it("does not signal the port's listener when it is not a ccmux daemon", async () => {
    // A recycled PID that now serves this very port: only its command line
    // says it is not ours.
    const innocent = spawnSleepProcess();
    const port = freePort();
    writePidFileFor(port, innocent);
    globalThis.fetch = (async () =>
      new Response("not ccmux")) as unknown as typeof fetch;
    Bun.spawn = ((cmd: string[]) => ({
      stdout: new Blob([
        cmd[0] === "ps" ? "sleep 60" : `${innocent}\n`,
      ]).stream(),
      exited: Promise.resolve(0),
    })) as unknown as typeof Bun.spawn;

    expect(await stopDaemon(port)).toEqual({ kind: "not-running" });
    await settle();
    expect(isAlive(innocent)).toBe(true);
  });

  it("refuses, and keeps the file, when /health times out and no tool can look", async () => {
    const suspect = spawnSleepProcess();
    const port = freePort();
    writePidFileFor(port, suspect);
    globalThis.fetch = (async () => {
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof fetch;
    Bun.spawn = ((cmd: string[]) => {
      if (cmd[0] !== "ps") throw new Error(`Executable not found: ${cmd[0]}`);
      return {
        stdout: new Blob(["/usr/bin/bun x daemon start"]).stream(),
        exited: Promise.resolve(0),
      };
    }) as unknown as typeof Bun.spawn;

    expect(await stopDaemon(port)).toEqual({
      kind: "unconfirmed",
      pid: suspect,
    });
    await settle();
    expect(isAlive(suspect)).toBe(true);
    expect(existsSync(getPidFilePath(port))).toBe(true);
  });

  it("refuses, and keeps the file, when nothing can confirm a daemon-looking PID", async () => {
    // No lookup tool, and a daemon that answers without naming its pid: the
    // PID file's process looks like a daemon but cannot be tied to the port.
    const suspect = spawnSleepProcess();
    const port = freePort();
    writePidFileFor(port, suspect);
    globalThis.fetch = (async () =>
      Response.json({ status: "ok" })) as unknown as typeof fetch;
    Bun.spawn = ((cmd: string[]) => {
      if (cmd[0] !== "ps") throw new Error(`Executable not found: ${cmd[0]}`);
      return {
        stdout: new Blob(["/usr/bin/bun x daemon start"]).stream(),
        exited: Promise.resolve(0),
      };
    }) as unknown as typeof Bun.spawn;

    expect(await stopDaemon(port)).toEqual({
      kind: "unconfirmed",
      pid: suspect,
    });
    await settle();
    expect(isAlive(suspect)).toBe(true);
    expect(existsSync(getPidFilePath(port))).toBe(true);
  });

  it("drops an unconfirmable PID file whose process is plainly not a daemon", async () => {
    const innocent = spawnSleepProcess();
    const port = freePort();
    writePidFileFor(port, innocent);
    globalThis.fetch = (async () =>
      Response.json({ status: "ok" })) as unknown as typeof fetch;
    Bun.spawn = ((cmd: string[]) => {
      if (cmd[0] !== "ps") throw new Error(`Executable not found: ${cmd[0]}`);
      return {
        stdout: new Blob(["sleep 60"]).stream(),
        exited: Promise.resolve(0),
      };
    }) as unknown as typeof Bun.spawn;

    expect(await stopDaemon(port)).toEqual({ kind: "not-running" });
    await settle();
    expect(isAlive(innocent)).toBe(true);
    expect(existsSync(getPidFilePath(port))).toBe(false);
  });
});

describe("GET /health", () => {
  it("reports the daemon's own pid, which stopDaemon confirms against", async () => {
    const manager = new SessionManager();
    const server = new DaemonServer(
      manager,
      () => new Map(),
      () => undefined,
      new AttentionTracker(5_000),
      new InvocationManager(
        manager,
        new InvocationRegistry(
          stubInvoker("claude-interactive"),
          stubInvoker("subprocess"),
        ),
      ),
      () => null,
    ) as unknown as { handleRequest(req: Request): Promise<Response> };

    const response = await server.handleRequest(
      new Request("http://127.0.0.1/health"),
    );
    expect(await response.json()).toMatchObject({ pid: process.pid });
  });
});

describe("isDaemonRunning", () => {
  beforeEach(savePidFile);
  afterEach(restorePidFile);

  it("should return false when no PID file exists", () => {
    const pidFile = getTestPidFile();
    if (existsSync(pidFile)) unlinkSync(pidFile);
    expect(isDaemonRunning()).toBe(false);
  });

  it("should return true for alive process", () => {
    const pid = spawnSleepProcess();
    writeFileSync(getTestPidFile(), String(pid));
    expect(isDaemonRunning()).toBe(true);
    process.kill(pid, "SIGKILL");
  });

  it("should return false and clean up stale PID file for dead process", () => {
    const pidFile = getTestPidFile();
    writeFileSync(pidFile, "999999");
    expect(isDaemonRunning()).toBe(false);
    expect(existsSync(pidFile)).toBe(false);
  });

  it("only reads the PID file for its own port", () => {
    const pid = spawnSleepProcess();
    writePidFileFor(DAEMON_PORT + 1, pid);
    expect(isDaemonRunning()).toBe(false);
  });
});
