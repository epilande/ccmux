import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";
import { sessionAutoOpenHookCommand } from "./sidebar";
import { SIDEBAR_PANE_CONDITION } from "../lib/pane-role";
import { tmuxArgvFor } from "../lib/tmux-exec";
import { isProcessAlive } from "../daemon/lifecycle";

const tmuxBinary = Bun.which("tmux");
const root = resolve(import.meta.dir, "../..");

it.skipIf(!tmuxBinary)("auto-opens sidebars in new sessions and windows until toggled off", async () => {
  const home = mkdtempSync(join(tmpdir(), "ccmux-sidebar-"));
  const socket = `/tmp/ccmux-sidebar-${crypto.randomUUID()}`;
  const bin = join(home, "bin");
  const env = {
    ...process.env,
    CCMUX_HOME: home,
    CCMUX_TMUX_SOCKET: socket,
    TMUX: `${socket},0,0`,
    PATH: `${bin}:${process.env.PATH}`,
  };
  mkdirSync(bin);
  writeFileSync(
    join(bin, "ccmux"),
    `#!${process.execPath}
import { claimOwnPane } from ${JSON.stringify(join(root, "src/lib/pane-role.ts"))};
import { tmuxArgv } from ${JSON.stringify(join(root, "src/lib/tmux-exec.ts"))};
await claimOwnPane("sidebar");
const window = Bun.spawnSync(tmuxArgv("display-message", "-p", "-t", process.env.TMUX_PANE, "#{window_id}")).stdout.toString().trim();
Bun.spawnSync(tmuxArgv("wait-for", "-S", "sidebar-ready-" + window));
Bun.spawnSync(tmuxArgv("wait-for", "sidebar-exit"));
`,
    { mode: 0o755 },
  );

  function tmux(...args: string[]): string {
    const result = Bun.spawnSync(
      tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, ...args),
      { env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  function sidebar(...args: string[]): void {
    const result = Bun.spawnSync(
      [process.execPath, "src/index.ts", "sidebar", ...args],
      { cwd: root, env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }

  async function expectSidebar(target: string, width: number): Promise<void> {
    const window = tmux("display-message", "-p", "-t", target, "#{window_id}");
    const ready = Bun.spawn(tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, "wait-for", `sidebar-ready-${window}`), { env, timeout: 5000 });
    // The after-new-session split waits out the pre-attach window, so arrival
    // is bounded rather than immediate: poll for the pane, then its shape.
    let panes = 0;
    for (let i = 0; i < 30 && panes !== 2; i++) {
      panes = tmux("list-panes", "-t", target, "-F", "#{pane_id}")
        .split("\n")
        .filter(Boolean).length;
      if (panes !== 2) await Bun.sleep(200);
    }
    expect(panes).toBe(2);
    expect(await ready.exited).toBe(0);
    const expected = `ccmux-sidebar:${width}`;
    const shapes = tmux("list-panes", "-t", target, "-F", "#{pane_title}:#{pane_width}").split("\n");
    expect(shapes.filter((pane) => pane === expected)).toHaveLength(1);
    expect(shapes).toHaveLength(2);
    expect(tmux("display-message", "-p", "-t", target, "#{pane_title}")).not.toBe("ccmux-sidebar");
  }

  try {
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "seed", "-x", "160", "-y", "40", "sleep 60");
    tmux("set-option", "-g", "default-shell", "/bin/sh");
    sidebar("--toggle", "--width", "30");
    expect(tmux("show-hooks", "-g")).toContain("--width 30");
    await expectSidebar("seed:", 30);

    tmux("new-session", "-d", "-s", "fresh", "-x", "160", "-y", "40", "sleep 60");
    await expectSidebar("fresh:", 30);
    const firstWindow = tmux("display-message", "-p", "-t", "fresh:", "#{window_id}");
    const secondWindow = tmux("new-window", "-d", "-t", "fresh:", "-P", "-F", "#{window_id}", "sleep 60");
    await expectSidebar(secondWindow, 30);

    tmux("new-session", "-d", "-s", "mirror", "-t", "fresh");
    expect(tmux("list-panes", "-t", firstWindow, "-F", "#{pane_id}").split("\n")).toHaveLength(2);
    const sharedWindow = tmux("new-window", "-d", "-t", "mirror:", "-P", "-F", "#{window_id}", "sleep 60");
    await expectSidebar(sharedWindow, 30);

    tmux("new-session", "-d", "-s", "first-group", "-t", "newgroup");
    await expectSidebar("first-group:", 30);

    sidebar("--apply-width", "42");
    tmux("new-session", "-d", "-s", "resized", "-x", "160", "-y", "40", "sleep 60");
    await expectSidebar("resized:", 42);
    const resizedWindow = tmux("new-window", "-d", "-t", "resized:", "-P", "-F", "#{window_id}", "sleep 60");
    await expectSidebar(resizedWindow, 42);
    expect(tmux("list-panes", "-t", firstWindow, "-F", "#{pane_width}", "-f", '#{==:#{pane_title},ccmux-sidebar}')).toBe("42");

    sidebar("--toggle");
    tmux("new-session", "-d", "-s", "disabled", "-x", "160", "-y", "40", "sleep 60");
    expect(tmux("list-panes", "-t", "disabled:", "-F", "#{pane_id}").split("\n")).toHaveLength(1);
    const disabledWindow = tmux("new-window", "-d", "-t", "disabled:", "-P", "-F", "#{window_id}", "sleep 60");
    expect(tmux("list-panes", "-t", disabledWindow, "-F", "#{pane_id}").split("\n")).toHaveLength(1);
  } finally {
    Bun.spawnSync(tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, "kill-server"), { env });
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

// Issue #305: the toggle used to find sidebars by pane title alone.
it.skipIf(!tmuxBinary)("toggles off exactly its own sidebars, whatever the panes are titled", async () => {
  const home = mkdtempSync(join(tmpdir(), "ccmux-sidebar-"));
  const socket = `/tmp/ccmux-sidebar-${crypto.randomUUID()}`;
  const bin = join(home, "bin");
  const env = {
    ...process.env,
    CCMUX_HOME: home,
    CCMUX_TMUX_SOCKET: socket,
    TMUX: `${socket},0,0`,
    PATH: `${bin}:${process.env.PATH}`,
  };
  mkdirSync(bin);
  writeFileSync(
    join(bin, "ccmux"),
    `#!${process.execPath}
import { claimOwnPane } from ${JSON.stringify(join(root, "src/lib/pane-role.ts"))};
process.on("SIGTERM", () => process.exit(0));
await claimOwnPane("sidebar");
if (process.env.CLAIMED) await Bun.write(process.env.CLAIMED, "");
await Bun.sleep(60000);
`,
    { mode: 0o755 },
  );

  function tmux(...args: string[]): string {
    const result = Bun.spawnSync(
      tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, ...args),
      { env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  function toggle(): void {
    const result = Bun.spawnSync(
      [process.execPath, "src/index.ts", "sidebar", "--toggle"],
      { cwd: root, env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
  const newWindow = (command: string): string =>
    tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "main:", command);
  const role = (pane: string): string =>
    tmux("display-message", "-p", "-t", pane, "#{@ccmux_role}");
  const panes = (): string[] =>
    tmux("list-panes", "-a", "-F", "#{pane_id}").split("\n").sort();
  async function waitFor(what: string, done: () => boolean): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (done()) return;
      await Bun.sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  try {
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "main", "-x", "160", "-y", "40", "sleep 60");
    tmux("set-option", "-g", "default-shell", "/bin/sh");
    const ordinary = [tmux("list-panes", "-a", "-F", "#{pane_id}")];

    // An ordinary pane with the sidebar's title.
    const titled = newWindow("sleep 60");
    tmux("select-pane", "-t", titled, "-T", "ccmux-sidebar");
    ordinary.push(titled);

    // A shell whose hand-run sidebar was killed before it could clean up.
    const shell = newWindow("/bin/sh");
    tmux("send-keys", "-t", shell, "ccmux sidebar", "Enter");
    await waitFor("the hand-run sidebar", () => role(shell) !== "");
    process.kill(Number(role(shell).split(":")[1]), "SIGKILL");
    expect(role(shell)).not.toBe("");
    ordinary.push(shell);

    // A shell whose hand-run sidebar exited normally: the marker is cleared.
    const quit = newWindow("/bin/sh");
    tmux("send-keys", "-t", quit, "ccmux sidebar", "Enter");
    await waitFor("the sidebar to quit", () => role(quit) !== "");
    process.kill(Number(role(quit).split(":")[1]), "SIGTERM");
    await waitFor("its marker to clear", () => role(quit) === "");
    ordinary.push(quit);

    // A sidebar in a terminal nested in a pane inherits that pane's TMUX_PANE.
    const nested = newWindow("/bin/sh");
    const claimed = join(home, "claimed");
    tmux("send-keys", "-t", nested, `TMUX_PANE=${titled} CLAIMED=${claimed} ccmux sidebar`, "Enter");
    await waitFor("the nested sidebar", () => existsSync(claimed));
    expect(role(titled)).toBe("");
    ordinary.push(nested);

    // A sidebar pane respawned as something else. Its marker is still there.
    const respawned = newWindow("ccmux sidebar");
    await waitFor("the respawned sidebar", () => role(respawned) !== "");
    const marker = role(respawned);
    tmux("respawn-pane", "-k", "-t", respawned, "sleep 60");
    tmux("set-option", "-p", "-t", respawned, "@ccmux_role", marker);
    ordinary.push(respawned);

    // A sidebar typed into a shell: only its marker identifies it.
    const handRun = tmux("split-window", "-d", "-h", "-P", "-F", "#{pane_id}", "-t", ordinary[0], "/bin/sh");
    tmux("send-keys", "-t", handRun, "ccmux sidebar", "Enter");
    await waitFor("the second hand-run sidebar", () => role(handRun) !== "");
    tmux("select-pane", "-t", handRun, "-T", "notes");

    toggle();
    const spawned = panes().filter((pane) => ![...ordinary, handRun].includes(pane));
    // One each for the windows without a sidebar; none beside the renamed one.
    expect(spawned).toHaveLength(ordinary.length - 1);
    await waitFor("the spawned sidebars", () => spawned.every((pane) => role(pane) !== ""));
    tmux("select-pane", "-t", spawned[0], "-T", "notes");
    // As opened by a build without the option: only its start command is left.
    tmux("set-option", "-p", "-u", "-t", spawned[1], "@ccmux_role");

    // The resize hook's own test agrees, except on the killed sidebar's shell:
    // it cannot see that a process is gone.
    const hookMatches = panes().filter(
      (pane) => tmux("display-message", "-p", "-t", pane, `#{?${SIDEBAR_PANE_CONDITION},1,0}`) === "1",
    );
    expect(hookMatches).toEqual([...spawned, handRun, shell].sort());

    toggle();
    expect(panes()).toEqual(ordinary.sort());
    expect(tmux("show-hooks", "-g")).not.toContain("ccmux sidebar");
  } finally {
    Bun.spawnSync(tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, "kill-server"), { env });
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

it.skipIf(!tmuxBinary)("--restart respawns only the open sidebars, leaving the layout as it was", async () => {
  const home = mkdtempSync(join(tmpdir(), "ccmux-sidebar-"));
  const socket = `/tmp/ccmux-sidebar-${crypto.randomUUID()}`;
  const bin = join(home, "bin");
  // A daemon stand-in that reads as current, so no real one is started.
  const daemon = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("not json"),
  });
  const { TMUX: _tmux, TMUX_PANE: _pane, ...inherited } = process.env;
  const env = {
    ...inherited,
    CCMUX_HOME: home,
    CCMUX_PORT: String(daemon.port),
    CCMUX_TMUX_SOCKET: socket,
    PATH: `${bin}:${process.env.PATH}`,
  };
  mkdirSync(bin);
  // Boots like a sidebar: claims its pane, then re-pins it to `--width`.
  writeFileSync(
    join(bin, "ccmux"),
    `#!${process.execPath}
import { claimOwnPane } from ${JSON.stringify(join(root, "src/lib/pane-role.ts"))};
import { repinSidebarPaneWidth } from ${JSON.stringify(join(root, "src/commands/sidebar.ts"))};
const width = process.argv[process.argv.indexOf("--width") + 1];
await repinSidebarPaneWidth(process.env.TMUX_PANE, Number(width));
await claimOwnPane("sidebar");
// Like the real one, which can outlive its pane.
process.on("SIGHUP", () => {});
await Bun.sleep(60000);
`,
    { mode: 0o755 },
  );

  function tmux(...args: string[]): string {
    const result = Bun.spawnSync(
      tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, ...args),
      { env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  // Async: the stand-in daemon answers from this process.
  async function restart(args: string[] = [], extraEnv = {}): Promise<string> {
    const proc = Bun.spawn(
      [process.execPath, "src/index.ts", "sidebar", "--restart", ...args],
      { cwd: root, env: { ...env, ...extraEnv }, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if ((await proc.exited) !== 0) throw new Error(err);
    return out.trim();
  }
  const pid = (pane: string): string =>
    tmux("display-message", "-p", "-t", pane, "#{pane_pid}");
  const role = (pane: string): string =>
    tmux("display-message", "-p", "-t", pane, "#{@ccmux_role}");
  const layout = (): string =>
    tmux("list-panes", "-a", "-F", "#{window_id} #{pane_id} #{pane_width} #{pane_active} #{window_active} #{window_zoomed_flag} #{window_layout}");
  async function waitFor(what: string, done: () => boolean): Promise<void> {
    for (let i = 0; i < 100; i++) {
      if (done()) return;
      await Bun.sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  }
  const sidebarIn = (window: string, width: number): string =>
    tmux("split-window", "-fhbd", "-l", String(width), "-t", window, "-P", "-F", "#{pane_id}", "sleep 0.10 && exec ccmux sidebar --width 30");
  const newWindow = (command: string): string =>
    tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "main:", command);

  try {
    // No server yet.
    expect(await restart()).toBe("No open sidebars");

    tmux("-f", "/dev/null", "new-session", "-d", "-s", "main", "-x", "160", "-y", "40", "sleep 60");
    tmux("set-option", "-g", "default-shell", "/bin/sh");
    const plain = tmux("list-panes", "-a", "-F", "#{pane_id}");
    expect(await restart()).toBe("No open sidebars");

    const resized = sidebarIn(newWindow("sleep 60"), 30);
    const behindZoom = newWindow("sleep 60");
    const hidden = sidebarIn(behindZoom, 30);
    const zoomed = sidebarIn(newWindow("sleep 60"), 30);
    const shell = newWindow("/bin/sh");
    tmux("send-keys", "-t", shell, "ccmux sidebar --width 30", "Enter");
    const sidebars = [resized, hidden, zoomed];
    await waitFor("the sidebars", () => [...sidebars, shell].every((pane) => role(pane) !== ""));
    // Dragged after it opened, so its start command still says 30.
    tmux("resize-pane", "-t", resized, "-x", "44");
    tmux("resize-pane", "-Z", "-t", behindZoom);
    tmux("select-pane", "-t", zoomed);
    tmux("resize-pane", "-Z", "-t", zoomed);

    const before = layout();
    const oldPids = sidebars.map(pid);
    const oldRoles = sidebars.map(role);
    const others = [plain, behindZoom, shell].map(pid);

    expect(await restart()).toBe(
      "Restarted 3 sidebars\nLeft 1 sidebar started from a shell alone; quit and rerun by hand",
    );
    await waitFor("the restarted sidebars", () =>
      sidebars.every((pane, i) => role(pane) !== oldRoles[i]),
    );
    expect(layout()).toBe(before);
    expect(oldPids.filter((p) => isProcessAlive(Number(p)))).toEqual([]);
    expect([plain, behindZoom, shell].map(pid)).toEqual(others);
    expect(tmux("display-message", "-p", "-t", resized, "#{pane_start_command}")).toContain("--width 44");

    // Flags that would change the layout are refused before anything restarts.
    const pids = sidebars.map(pid);
    for (const flag of [["--width", "50"], ["--position", "right"]]) {
      await expect(restart(flag)).rejects.toThrow(`${flag[0]} cannot be used with --restart`);
    }
    expect(sidebars.map(pid)).toEqual(pids);

    // `--socket` wins over the server the command is run from, and a relative
    // path means the caller's directory.
    const elsewhere = { TMUX: `${socket}-other,0,0`, TMUX_PANE: "%0" };
    expect(await restart([], elsewhere)).toBe("No open sidebars");
    expect(
      await restart(["--socket", basename(socket)], { ...elsewhere, CCMUX_CALLER_PWD: dirname(socket) }),
    ).toContain("Restarted 3 sidebars");
    expect(sidebars.map(pid).filter((p) => pids.includes(p))).toEqual([]);
    expect(layout()).toBe(before);
    await expect(restart(["--socket", `${socket}-other`])).rejects.toThrow("Could not list tmux panes");
    await expect(restart(["--socket", ""])).rejects.toThrow("--socket is empty");
  } finally {
    const pids = Bun.spawnSync(
      tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, "list-panes", "-a", "-F", "#{@ccmux_role}"),
      { env },
    ).stdout.toString();
    Bun.spawnSync(tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, "kill-server"), { env });
    for (const [, surface] of pids.matchAll(/sidebar:(\d+)/g)) {
      try {
        process.kill(Number(surface), "SIGKILL");
      } catch {
        // Gone with the server.
      }
    }
    daemon.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

it.skipIf(!tmuxBinary)("--restart --socket leaves a replaced daemon on the server it tracked", async () => {
  const home = mkdtempSync(join(tmpdir(), "ccmux-sidebar-"));
  const bin = join(home, "bin");
  const src = join(home, "src");
  const tracked = join(home, "tracked.sock");
  const other = join(home, "other.sock");
  const env: Record<string, string | undefined> = {
    // Nothing inherited but PATH: an exported XDG_CONFIG_HOME or the like would
    // lead the real daemon this starts, and what it runs, out of this home.
    HOME: home,
    CCMUX_HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
  };
  const tmux = (socket: string, ...args: string[]): string =>
    Bun.spawnSync(tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, ...args), { env }).stdout.toString().trim();
  mkdirSync(bin);
  mkdirSync(src);
  writeFileSync(join(bin, "ccmux"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  // The daemon's boot version check; the real one can outlive the cleanup below.
  writeFileSync(join(bin, "cursor-agent"), "#!/bin/sh\n", { mode: 0o755 });
  // Outside the checkout, whose built bundle would make a source run leave an
  // outdated daemon alone.
  const cli = join(src, "index.ts");
  writeFileSync(cli, `import ${JSON.stringify(join(root, "src/index.ts"))};\n`);
  // No `build`, so it reads as outdated.
  writeFileSync(
    join(src, "old.ts"),
    `const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) =>
  req.url.endsWith("/health") ? Response.json({})
  : req.url.endsWith("/server-info") ? Response.json({ socketPath: ${JSON.stringify(tracked)}, busy: { invocations: 0, handoffs: 0 } })
  : new Response("Not Found", { status: 404 }) });
console.log(server.port);
`,
  );
  const old = Bun.spawn([process.execPath, join(src, "old.ts"), "daemon", "start"], { env, stdout: "pipe" });

  try {
    const { value } = await old.stdout.getReader().read();
    env.CCMUX_PORT = new TextDecoder().decode(value).trim();
    for (const socket of [tracked, other]) {
      tmux(socket, "-f", "/dev/null", "new-session", "-d", "-s", "main", "-x", "160", "-y", "40", "sleep 60");
    }
    tmux(other, "split-window", "-fhbd", "-l", "30", "exec ccmux sidebar --width 30");

    const proc = Bun.spawn(
      [process.execPath, cli, "sidebar", "--restart", "--socket", other],
      { cwd: root, env, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(err).toContain("Daemon is outdated; restarting...");
    expect(out.trim()).toBe("Restarted 1 sidebar");

    const info = await fetch(`http://127.0.0.1:${env.CCMUX_PORT}/server-info`).then((res) => res.json());
    expect(info).toMatchObject({ socketPath: tmux(tracked, "display-message", "-p", "#{socket_path}"), build: {} });
  } finally {
    old.kill("SIGKILL");
    const pidFile = readdirSync(home).find((name) => /^ccmux.*\.pid$/.test(name));
    if (pidFile) process.kill(Number(readFileSync(join(home, pidFile), "utf8")), "SIGKILL");
    for (const socket of [tracked, other]) tmux(socket, "kill-server");
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

it.skipIf(!tmuxBinary)("repins a sidebar pane to the configured width when it settled wrong", async () => {
  const home = mkdtempSync(join(tmpdir(), "ccmux-sidebar-"));
  const socket = `/tmp/ccmux-sidebar-${crypto.randomUUID()}`;
  const env = {
    ...process.env,
    CCMUX_HOME: home,
    CCMUX_TMUX_SOCKET: socket,
    TMUX: `${socket},0,0`,
  };

  function tmux(...args: string[]): string {
    const result = Bun.spawnSync(
      tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, ...args),
      { env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  // The boot re-pin runs inside the sidebar process, so drive it through a
  // subprocess: this test process may itself sit in tmux, where ambient
  // resolution ignores CCMUX_TMUX_SOCKET and the call would miss the socket.
  const driver = join(home, "repin-driver.ts");
  writeFileSync(
    driver,
    `import { repinSidebarPaneWidth } from ${JSON.stringify(join(root, "src/commands/sidebar.ts"))};\nawait repinSidebarPaneWidth(process.argv[2], Number(process.argv[3]));\n`,
  );
  function repin(paneId: string, width: number): void {
    const result = Bun.spawnSync([process.execPath, driver, paneId, String(width)], { env });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }

  const paneWidth = (paneId: string): string =>
    tmux("display-message", "-p", "-t", paneId, "#{pane_width}");

  try {
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "repin", "-x", "160", "-y", "40", "sleep 60");
    const pane = tmux("split-window", "-h", "-d", "-t", "repin:", "-P", "-F", "#{pane_id}", "-l", "100", "sleep 60");
    expect(paneWidth(pane)).toBe("100");

    repin(pane, 30);
    expect(paneWidth(pane)).toBe("30");

    repin(pane, 30);
    expect(paneWidth(pane)).toBe("30");
  } finally {
    Bun.spawnSync(tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, "kill-server"), { env });
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it.skipIf(!tmuxBinary)("re-arms the resize hook when a mixed-version upgrade orphaned the auto-open hooks", async () => {
  const home = mkdtempSync(join(tmpdir(), "ccmux-sidebar-"));
  const socket = `/tmp/ccmux-sidebar-${crypto.randomUUID()}`;
  const env = {
    ...process.env,
    CCMUX_HOME: home,
    CCMUX_TMUX_SOCKET: socket,
    TMUX: `${socket},0,0`,
  };

  function tmux(...args: string[]): string {
    const result = Bun.spawnSync(
      tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, ...args),
      { env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  const driver = join(home, "repair-driver.ts");
  writeFileSync(
    driver,
    `import { repairResizeHook } from ${JSON.stringify(join(root, "src/commands/sidebar.ts"))};\nawait repairResizeHook(Number(process.argv[2]));\n`,
  );
  function repair(width: number): void {
    const result = Bun.spawnSync([process.execPath, driver, String(width)], { env });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }

  const resizeHookBody = (): string =>
    tmux("show-hooks", "-gw")
      .split("\n")
      .find((line) => line.includes("window-resized[99]")) ?? "";

  try {
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "repair", "-x", "160", "-y", "40", "sleep 60");

    repair(30);
    expect(resizeHookBody()).toBe("");

    // A pre-`after-new-session` build's toggle-off leaves the new hook live
    // while removing the hooks it knew, including `window-resized[99]`.
    tmux("set-hook", "-g", "after-new-session[99]", "split-window -fhbd 'sleep 60 && exec ccmux sidebar'");
    repair(30);
    expect(resizeHookBody()).toContain("-x 30");

    // A body from before `@ccmux_role` misses a renamed sidebar: replaced.
    tmux("set-hook", "-g", "window-resized[99]", "run-shell -C '#{P:#{?#{==:#{pane_title},ccmux-sidebar},resize-pane -t #{pane_id} -x 40 ; ,}}'");
    expect(resizeHookBody()).not.toContain("@ccmux_role");
    repair(30);
    expect(resizeHookBody()).toContain("@ccmux_role");
    // The other sidebars were opened at the old hook's width.
    expect(resizeHookBody()).toContain("-x 40");
  } finally {
    Bun.spawnSync(tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, "kill-server"), { env });
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it.skipIf(!tmuxBinary)("waits out the pre-attach window before splitting the initial sidebar", async () => {
  const home = mkdtempSync(join(tmpdir(), "ccmux-sidebar-"));
  const socket = `/tmp/ccmux-sidebar-${crypto.randomUUID()}`;
  const bin = join(home, "bin");
  const env = {
    ...process.env,
    CCMUX_HOME: home,
    CCMUX_TMUX_SOCKET: socket,
    TMUX: `${socket},0,0`,
    PATH: `${bin}:${process.env.PATH}`,
  };
  mkdirSync(bin);
  // A stand-in that keeps the pane alive: the hook's spawn command must not
  // boot a real ccmux inside the test server.
  writeFileSync(join(bin, "ccmux"), "#!/bin/sh\nsleep 300\n", { mode: 0o755 });

  function tmux(...args: string[]): string {
    const result = Bun.spawnSync(
      tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, ...args),
      { env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  const paneWidths = (target: string): string[] =>
    tmux("list-panes", "-t", target, "-F", "#{pane_left}:#{pane_width}")
      .split("\n")
      .sort();

  try {
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "seed", "-x", "80", "-y", "24", "sleep 60");
    tmux("set-hook", "-g", "after-new-session[99]", sessionAutoOpenHookCommand(30, "left"));

    // The attaching client resizes the window during the bounded wait; the
    // split must land at the resized window, not the pre-attach default that
    // tmux would then redistribute proportionally.
    tmux("new-session", "-d", "-s", "flash", "-x", "80", "-y", "24", "sleep 60");
    tmux("resize-window", "-t", "flash:", "-x", "220", "-y", "50");
    // The bounded attach-wait runs in tmux's real shell against the platform
    // clock, so the deferral window can only be observed as real time; the
    // polls below watch the actual pane count rather than a fixed duration.
    for (let i = 0; i < 25; i++) {
      if (tmux("list-panes", "-t", "flash:", "-F", "#{pane_id}").split("\n").length === 2) break;
      await Bun.sleep(200);
    }
    expect(paneWidths("flash:")).toEqual(["0:30", "31:189"]);

    // A session nobody attaches still gets its sidebar, just after the wait.
    tmux("new-session", "-d", "-s", "lonely", "-x", "80", "-y", "24", "sleep 60");
    await Bun.sleep(300);
    expect(tmux("list-panes", "-t", "lonely:", "-F", "#{pane_id}").split("\n")).toHaveLength(1);
    for (let i = 0; i < 25; i++) {
      if (tmux("list-panes", "-t", "lonely:", "-F", "#{pane_id}").split("\n").length === 2) break;
      await Bun.sleep(200);
    }
    expect(paneWidths("lonely:")).toEqual(["0:30", "31:49"]);
  } finally {
    Bun.spawnSync(tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, "kill-server"), { env });
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it.skipIf(!tmuxBinary)("passes a shell-metacharacter start directory to the split without executing it", async () => {
  const home = mkdtempSync(join(tmpdir(), "ccmux-sidebar-"));
  const socket = `/tmp/ccmux-sidebar-${crypto.randomUUID()}`;
  const bin = join(home, "bin");
  const env = {
    ...process.env,
    CCMUX_HOME: home,
    CCMUX_TMUX_SOCKET: socket,
    TMUX: `${socket},0,0`,
    PATH: `${bin}:${process.env.PATH}`,
  };
  mkdirSync(bin);
  writeFileSync(join(bin, "ccmux"), "#!/bin/sh\nsleep 300\n", { mode: 0o755 });
  // No slashes: the metacharacters must stay a single directory name. The
  // injected command writes a tmux environment variable, observable without
  // creating a file at a relative path.
  const dir = join(home, "weird x$(tmux set-environment -g CCMUX_INJECTED 1)");
  const otherDir = join(home, "other window cwd");
  mkdirSync(dir);
  mkdirSync(otherDir);

  function tmux(...args: string[]): string {
    const result = Bun.spawnSync(
      tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, ...args),
      { env },
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  try {
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "seed", "-x", "160", "-y", "40", "sleep 60");
    tmux("set-hook", "-g", "after-new-session[99]", sessionAutoOpenHookCommand(30, "left"));
    tmux("new-session", "-d", "-s", "meta", "-x", "160", "-y", "40", "-c", dir, "sleep 60");
    // Switch the session's current window during the wait: split-window
    // resolves a `-c` format against the current window, so the hook must use
    // the fire-time snapshot of the captured pane, not a live expansion.
    tmux("new-window", "-d", "-t", "meta:", "-c", otherDir, "sleep 60");
    tmux("select-window", "-t", "meta:1");
    for (let i = 0; i < 30; i++) {
      if (tmux("list-panes", "-t", "meta:0", "-F", "#{pane_id}").split("\n").filter(Boolean).length === 2) break;
      await Bun.sleep(200);
    }
    const paths = tmux("list-panes", "-t", "meta:0", "-F", "#{pane_current_path}").split("\n").sort();
    const real = realpathSync(dir);
    expect(paths).toEqual([real, real]);
    expect(tmux("show-environment", "-g").split("\n").some((line) => line.startsWith("CCMUX_INJECTED"))).toBe(false);
  } finally {
    Bun.spawnSync(tmuxArgvFor(tmuxBinary ?? "tmux", "-S", socket, "kill-server"), { env });
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
