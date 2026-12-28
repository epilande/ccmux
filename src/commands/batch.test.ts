/**
 * `ccmux batch` and `ccmux wait` as processes, against a stand-in daemon on a
 * port of its own: what the in-process tests cannot show is the exit code,
 * which stream each line goes to, signals, and the real SSE client.
 *
 * `/server-info` answers with something that is not JSON on purpose. The CLI
 * reads that as "a current daemon"; anything it could call outdated would
 * have it kill the listener on the port, which here is the test runner.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../daemon/worktree-git";
import type { StreamedSession } from "../lib/session-stream";

/** Each case starts real processes, which a busy CI runner is slow to do. */
const PROCESS_TIMEOUT_MS = 30_000;

const PACKAGE_ROOT = join(import.meta.dir, "../..");

let root: string;
let repo: string;
let daemon: ReturnType<typeof fakeDaemon>;

type SpawnBody = Record<string, unknown> & {
  worktree?: { name?: string };
};

function fakeDaemon() {
  const requests: string[] = [];
  const spawns: SpawnBody[] = [];
  const sessions = new Map<string, StreamedSession>();
  const clients = new Set<ReadableStreamDefaultController<string>>();
  let onSpawn: (pane: string) => void = () => {};
  const send = (to: ReadableStreamDefaultController<string>, event: object) =>
    to.enqueue(`data: ${JSON.stringify(event)}\n\n`);
  const broadcast = (event: object) => {
    for (const client of clients) send(client, event);
  };
  const set = (session: StreamedSession) => {
    sessions.set(session.id, session);
    broadcast({ type: "session_updated", session });
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { pathname } = new URL(req.url);
      requests.push(`${req.method} ${pathname}`);
      if (pathname === "/health") return Response.json({ status: "ok" });
      if (pathname === "/server-info") return new Response("not json");
      if (pathname === "/events") {
        let mine: ReadableStreamDefaultController<string>;
        return new Response(
          new ReadableStream<string>({
            start(controller) {
              mine = controller;
              clients.add(controller);
              send(controller, {
                type: "init",
                sessions: [...sessions.values()],
              });
            },
            cancel: () => void clients.delete(mine),
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      const ref = /^\/sessions\/(.+)\/resolve$/.exec(pathname)?.[1];
      if (ref) {
        const session = sessions.get(decodeURIComponent(ref));
        return session
          ? Response.json({
              session,
              resolution: { ref, tier: "id", exact: true, proximity: null },
            })
          : Response.json({ error: "Session not found" }, { status: 404 });
      }
      if (pathname === "/spawn") {
        const body = (await req.json()) as SpawnBody;
        spawns.push(body);
        const name = body.worktree?.name ?? "derived";
        if (name === "bad") {
          return Response.json({ error: "no room" }, { status: 400 });
        }
        const paneId = `%${spawns.length}`;
        setTimeout(() => onSpawn(paneId), 5);
        return Response.json({
          success: true,
          paneId,
          command: "x",
          worktree: {
            name,
            path: `/wt/${name}`,
            branch: name,
            created: name !== "two",
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  return {
    port: server.port,
    requests,
    spawns,
    set,
    remove(id: string) {
      sessions.delete(id);
      broadcast({ type: "session_removed", sessionId: id });
    },
    whenSpawned: (fn: (pane: string) => void) => (onSpawn = fn),
    stop: () => server.stop(true),
  };
}

function session(
  pane: string,
  status: StreamedSession["status"],
): StreamedSession {
  return { id: `s${pane}`, tmuxPane: pane, status, previousStatus: null };
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ccmux-batch-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  // A declared launcher, so the plan does not depend on what is on PATH.
  mkdirSync(join(root, "home"));
  writeFileSync(
    join(root, "home", "ccmux.json"),
    JSON.stringify({ command: "fake-claude" }),
  );
  await runGit(repo, ["init", "--initial-branch=main"]);
  daemon = fakeDaemon();
});

afterEach(() => {
  daemon.stop();
  rmSync(root, { recursive: true, force: true });
});

function launch(...args: string[]) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CCMUX_HOME: join(root, "home"),
    CCMUX_PORT: String(daemon.port),
    CCMUX_CALLER_PWD: repo,
  };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return Bun.spawn([process.execPath, "src/index.ts", ...args], {
    cwd: PACKAGE_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function finish(proc: ReturnType<typeof launch>) {
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function eventually(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

const TWO = ["batch", "--worktree", "{t}", "--var", "t=one,two"];

describe("ccmux batch", () => {
  it(
    "prints the plan on --dry-run without contacting a daemon",
    async () => {
      const run = await finish(
        launch(...TWO, "--prompt", "do {t}\nnow", "--dry-run"),
      );
      expect(run.code).toBe(0);
      expect(run.stdout.trimEnd().split("\n")).toEqual([
        "#  UNIT          WORKTREE  BRANCH  PROMPT",
        "1  claude t=one  one       one     do one↵now",
        "2  claude t=two  two       two     do two↵now",
      ]);
      expect(daemon.requests).toEqual([]);
    },
    PROCESS_TIMEOUT_MS,
  );

  it(
    "fails before contacting a daemon on a bad plan",
    async () => {
      const runs = await Promise.all(
        [
          [...TWO, "--prompt", "{typo}"],
          ["batch", "--worktree", "same", "--var", "t=1,2"],
          ["batch", "--worktree", "x", "--max-concurrent", "1"],
          ["batch", "--issue", "1,#1"],
          ["batch", "--issue", "x"],
          ["batch", "--worktree", "x", "--max-concurrent", "0"],
        ].map((args) => finish(launch(...args))),
      );
      expect(runs.map((run) => run.code)).toEqual([1, 1, 1, 1, 1, 1]);
      expect(runs.map((run) => run.stdout)).toEqual(["", "", "", "", "", ""]);
      expect(runs[0].stderr).toContain("Unknown variable {typo}");
      expect(runs[1].stderr).toContain("would share");
      expect(runs[2].stderr).toContain("--max-concurrent needs --prompt");
      expect(runs[3].stderr).toContain("#1 is listed twice");
      expect(daemon.requests).toEqual([]);
    },
    PROCESS_TIMEOUT_MS,
  );

  it(
    "spawns detached under the limit, reports failures, and exits 1",
    async () => {
      daemon.whenSpawned((pane) => {
        daemon.set(session(pane, "idle"));
        daemon.set(session(pane, "working"));
      });
      const proc = launch(
        "batch",
        "--worktree",
        "{t}",
        "--var",
        "t=one,bad,two",
        "--prompt",
        "do {t}",
        "--max-concurrent",
        "1",
      );
      await eventually(() => daemon.spawns.length === 1);
      await Bun.sleep(100);
      expect(daemon.spawns.length).toBe(1);
      daemon.set(session("%1", "waiting"));
      const run = await finish(proc);

      expect(daemon.spawns.map((body) => body.worktree?.name)).toEqual([
        "one",
        "bad",
        "two",
      ]);
      expect(daemon.spawns[0]).toMatchObject({
        agent: "claude",
        cwd: repo,
        prompt: "do one",
        detach: true,
        split: false,
      });
      expect(run.stdout.trimEnd().split("\n")).toEqual([
        "PANE  STATUS   #  UNIT          WORKTREE",
        "%1    waiting  1  claude t=one  /wt/one",
        "-     failed   2  claude t=bad  -",
        "%3    working  3  claude t=two  /wt/two",
      ]);
      expect(run.stderr).toContain("[2/3] claude t=bad: failed: no room");
      expect(run.stderr.match(/Reusing worktree .*/g)).toEqual([
        "Reusing worktree /wt/two",
      ]);
      expect(run.code).toBe(1);
    },
    PROCESS_TIMEOUT_MS,
  );

  it(
    "stops on SIGINT with the summary and 130",
    async () => {
      daemon.whenSpawned((pane) => daemon.set(session(pane, "working")));
      const proc = launch(...TWO, "--prompt", "x", "--max-concurrent", "1");
      await eventually(() => daemon.spawns.length === 1);
      await Bun.sleep(100);
      proc.kill("SIGINT");
      const run = await finish(proc);
      expect(run.code).toBe(130);
      expect(run.stdout).toMatch(/%1 +working/);
      expect(run.stdout).toMatch(/- +not started/);
      expect(daemon.spawns.length).toBe(1);
    },
    PROCESS_TIMEOUT_MS,
  );
});

describe("ccmux wait", () => {
  it(
    "answers with a typed exit code",
    async () => {
      daemon.set(session("%1", "waiting"));
      daemon.set(session("%2", "working"));
      const [reached, timeout, missing, usage] = await Promise.all([
        finish(launch("wait", "s%1", "--status", "idle,waiting")),
        finish(launch("wait", "s%2", "--status", "idle", "--timeout", "50")),
        finish(launch("wait", "nope", "--status", "idle")),
        finish(launch("wait", "s%1", "--status", "done")),
      ]);
      expect(reached).toEqual({ stdout: "waiting\n", stderr: "", code: 0 });
      expect(timeout.code).toBe(124);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("Session not found: nope");
      expect(usage.code).toBe(1);
    },
    PROCESS_TIMEOUT_MS,
  );

  it(
    "exits 2 when the session goes away, and 1 when the daemon does",
    async () => {
      daemon.set(session("%1", "working"));
      const events = () =>
        daemon.requests.filter((r) => r.endsWith("/resolve")).length;
      const removed = launch("wait", "s%1", "--status", "idle");
      await eventually(() => events() === 1);
      daemon.remove("s%1");
      expect((await finish(removed)).code).toBe(2);

      daemon.set(session("%2", "working"));
      const lost = launch("wait", "s%2", "--status", "idle");
      await eventually(() => events() === 2);
      daemon.stop();
      const run = await finish(lost);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("Lost the daemon");
    },
    PROCESS_TIMEOUT_MS,
  );
});
