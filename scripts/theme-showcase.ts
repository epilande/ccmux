#!/usr/bin/env bun
/**
 * Reproducible theme-showcase montage for ccmux.
 *
 * Renders `ccmux picker` once per built-in theme via thrall, composites each
 * capture onto that theme's own `base` color, labels it, and tiles them all
 * into a single PNG you can attach to a PR.
 *
 * The theme list and every per-theme color are read straight from the registry
 * (`src/tui/themes`), so adding or recoloring a theme is picked up automatically
 * with no edits here -- same self-maintaining principle as `themes.test.ts`.
 *
 * Usage:
 *   bun scripts/theme-showcase.ts [options]
 *
 * Options:
 *   --out <path>           Output PNG (default: $TMPDIR/ccmux-theme-showcase.png)
 *   --font-family <name>   Font for rendering: one installed family or a
 *                          .ttf/.otf/.ttc file, not a comma-separated stack.
 *                          Default: $CCMUX_SHOWCASE_FONT if set, else thrall's
 *                          own default ($THRALL_FONT, or the system monospace).
 *   --no-preview           Capture the list only (default shows the preview pane)
 *   --theme a,b,c          Subset of theme names (default: every built-in)
 *   --cols N / --rows N    Capture geometry (default 200x44, or 150x44 no-preview)
 *   --tile-cols N          Montage columns (default 2)
 *   --tile-width N         Downscaled tile width in the montage (default 1400)
 *   --keep                 Keep the per-theme temp tiles (for debugging)
 *
 * Requirements: a running ccmux daemon (the montage reflects LIVE sessions, so
 * its content is representative, not byte-stable; `CCMUX_PORT` picks the daemon),
 * `thrall` >= 0.8, and ImageMagick (`magick`) on PATH.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { homedir, tmpdir } from "os";
import { DAEMON_PORT } from "../src/lib/config";
import { settleUpgradeNotice } from "../src/lib/upgrade-notice";
import { BUILTIN_THEMES, BUILTIN_THEME_NAMES } from "../src/tui/themes";

// Render geometry, passed explicitly so the computed list/preview divider stays
// in lockstep with what thrall actually rasterizes.
const CELL_W = 9;
const CELL_H = 18;
const PADDING = 18;
const PIXEL_RATIO = 2;
const FONT_SIZE = 14;
// Frame background thrall paints on empty cells; we recolor exactly this value
// to each theme's base afterwards.
const BACKDROP = "#0d1117";
// Every color is pinned so agent output in the preview pane, which uses the
// terminal's own palette, renders the same whatever THRALL_THEME says.
const TERMINAL_THEME = [
  `background=${BACKDROP}`,
  "foreground=#c9d1d9",
  "black=#000000",
  "red=#cd3131",
  "green=#0dbc79",
  "yellow=#e5e510",
  "blue=#2472c8",
  "magenta=#bc3fbc",
  "cyan=#11a8cd",
  "white=#e5e5e5",
  "bright-black=#666666",
  "bright-red=#f14c4c",
  "bright-green=#23d18b",
  "bright-yellow=#f5f543",
  "bright-blue=#3b8eea",
  "bright-magenta=#d670d6",
  "bright-cyan=#29b8db",
  "bright-white=#ffffff",
].join(",");
// Capture once the picker has been quiet for SETTLE_MS, or at DEADLINE_MS if it
// never is (a working session's spinner or a ticking age keeps it moving).
const SETTLE_MS = 1100;
const DEADLINE_MS = 8000;
// ccmux's default previewWidth (percent of width given to the preview pane).
const PREVIEW_WIDTH_PCT = 40;
const HEALTH_URL = `http://127.0.0.1:${DAEMON_PORT}/health`;

const argv = process.argv.slice(2);
const has = (name: string): boolean => argv.includes(name);
const flag = (name: string, fallback: string): string => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? (argv[i + 1] as string) : fallback;
};
const int = (name: string, fallback: number): number => {
  const v = Number.parseInt(flag(name, String(fallback)), 10);
  if (!Number.isFinite(v) || v <= 0) {
    console.error(`Invalid value for ${name} (expected a positive integer)`);
    process.exit(1);
  }
  return v;
};

const PREVIEW = !has("--no-preview");
const OUT = flag("--out", join(tmpdir(), "ccmux-theme-showcase.png"));
const FONT = flag("--font-family", process.env.CCMUX_SHOWCASE_FONT ?? "");
const COLS = int("--cols", PREVIEW ? 200 : 150);
const ROWS = int("--rows", 44);
const TILE_COLS = int("--tile-cols", 2);
const TILE_WIDTH = int("--tile-width", 1400);
const KEEP = has("--keep");

const themeArg = flag("--theme", "");
const THEMES = themeArg
  ? themeArg
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : BUILTIN_THEME_NAMES;

const unknown = THEMES.filter((t) => !BUILTIN_THEMES[t]);
if (unknown.length) {
  console.error(`Unknown theme(s): ${unknown.join(", ")}`);
  console.error(`Available: ${BUILTIN_THEME_NAMES.join(", ")}`);
  process.exit(1);
}

function hexRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

/** Perceptual luminance (0..1) of a hex color; > 0.5 reads as a light theme. */
function isLight(hex: string): boolean {
  const [r, g, b] = hexRgb(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.5;
}

/** "tokyo-night-day" -> "Tokyo Night Day". */
function title(key: string): string {
  return key
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

const RENDER_ARGS = [
  "--cell-width",
  String(CELL_W),
  "--cell-height",
  String(CELL_H),
  "--padding",
  String(PADDING),
  "--pixel-ratio",
  String(PIXEL_RATIO),
  "--size",
  String(FONT_SIZE),
  "--theme",
  TERMINAL_THEME,
  ...(FONT ? ["--font", FONT] : []),
  "--hide-cursor",
];

/**
 * Give every cell without a background an explicit BACKDROP one. thrall nudges
 * low-contrast text over its theme background toward a readable color, which
 * would repaint the very theme colors we are showcasing; it leaves text on an
 * explicit background alone.
 */
function pinBackground(ansi: string): string {
  const bg = `48;2;${hexRgb(BACKDROP).join(";")}`;
  return ansi
    .split("\r\n")
    .map(
      (line) =>
        `\x1b[${bg}m` +
        line.replace(/\x1b\[([\d;]*)m/g, (_, params: string) => {
          // Match whole 38/48 colors first so an RGB part is never read as a code.
          const pinned = (params || "0").replace(
            /[34]8;(?:2;\d+;\d+;\d+|5;\d+)|\d+/g,
            (code) => (code === "0" ? `0;${bg}` : code === "49" ? bg : code),
          );
          return `\x1b[${pinned}m`;
        }),
    )
    .join("\r\n");
}

/** Render a screen of ANSI text to a PNG. */
async function render(ansi: string, rows: number, out: string): Promise<void> {
  await run(
    [
      "thrall",
      "save",
      "--input",
      "-",
      "--out",
      out,
      "--cols",
      String(COLS),
      "--rows",
      String(rows),
      ...RENDER_ARGS,
    ],
    new TextEncoder().encode(pinBackground(ansi)),
  );
}

// A window frame would shift every pixel the crop math relies on.
const { THRALL_FRAME: _frame, ...childEnv } = process.env;

async function run(cmd: string[], stdin?: Uint8Array): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv,
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`${cmd[0]} exited ${code}\n${err.trim()}`);
  }
  return out;
}

// The live thrall session, so an interrupt can end it: sessions outlive us.
let activeSession: string | null = null;

function stopActiveSession(): void {
  if (!activeSession) return;
  Bun.spawnSync(["thrall", "stop", activeSession], {
    stdout: "ignore",
    stderr: "ignore",
  });
  activeSession = null;
}

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.on(signal, () => {
    stopActiveSession();
    process.exit(code);
  });
}

/**
 * Run `cmd` in a thrall session and save its settled screen to `out`. A one-shot
 * `thrall save -- cmd` would be shorter, but it has no deadline option and waits
 * 30s on a screen that never goes quiet.
 */
async function capture(
  session: string,
  cmd: string[],
  out: string,
): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  activeSession = session;
  try {
    await run([
      "thrall",
      "start",
      session,
      "--quiet",
      // Home, not the caller's repo: the picker counts the repo it starts in.
      "--cwd",
      homedir(),
      "--cols",
      String(COLS),
      "--rows",
      String(ROWS),
      "--until",
      "Sessions",
      "--timeout",
      String(DEADLINE_MS),
      "--",
      ...cmd,
    ]);
    let screen = "";
    let quietSince = Date.now();
    do {
      const next = await run(["thrall", "show", session, "--ansi"]);
      if (next !== screen) {
        screen = next;
        quietSince = Date.now();
      }
      await Bun.sleep(100);
    } while (Date.now() < deadline && Date.now() - quietSince < SETTLE_MS);
    // Only the rows: a line break after the last one would scroll the first away.
    await render(screen.split("\r\n").slice(0, ROWS).join("\r\n"), ROWS, out);
  } finally {
    stopActiveSession();
  }
}

async function daemonHealthy(): Promise<boolean> {
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  if (!Bun.which("thrall")) {
    console.error(
      "thrall is not on PATH. This script renders the picker with it; install\n" +
        "thrall 0.8 or later and try again.",
    );
    process.exit(1);
  }

  if (!(await daemonHealthy())) {
    console.error(
      `ccmux daemon is not responding on :${DAEMON_PORT}. Start it (\`ccmux daemon start\`)\n` +
        "and make sure some sessions exist -- the montage renders the live picker.",
    );
    process.exit(1);
  }

  // Output pixel geometry (matches thrall's: (cells*cell + 2*padding) * ratio)
  // and the list/preview divider, both derived rather than measured.
  const W = (COLS * CELL_W + 2 * PADDING) * PIXEL_RATIO;
  const H = (ROWS * CELL_H + 2 * PADDING) * PIXEL_RATIO;
  const listCols = Math.floor((COLS * (100 - PREVIEW_WIDTH_PCT)) / 100);
  const dividerX = Math.round((PADDING + listCols * CELL_W) * PIXEL_RATIO);

  const root = mkdtempSync(join(tmpdir(), "ccmux-showcase-home-"));
  const work = mkdtempSync(join(tmpdir(), "ccmux-showcase-tiles-"));
  const tiles: string[] = [];

  console.log(
    `Rendering ${THEMES.length} theme(s) at ${COLS}x${ROWS}` +
      `${PREVIEW ? " with preview" : " (list only)"}, font="${FONT || "thrall default"}"`,
  );

  for (const name of THEMES) {
    const palette = BUILTIN_THEMES[name];
    if (!palette) continue; // already validated; satisfies the type guard
    const base = palette.semantic.base;
    const light = isLight(base);

    // Isolated CCMUX_HOME so we set theme/preview without touching real config.
    const home = join(root, name);
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "ccmux.json"),
      // Pin previewWidth so the rendered list/preview split matches the
      // PREVIEW_WIDTH_PCT the crop math uses (no reliance on the store default).
      JSON.stringify({
        theme: name,
        showPreview: PREVIEW,
        previewWidth: PREVIEW_WIDTH_PCT,
      }),
    );
    // A config on disk and no marker is what a 1.4 install looks like.
    settleUpgradeNotice(home);

    const shot = join(work, `shot-${name}.png`);
    await capture(
      `ccmux-showcase-${process.pid}-${name}`,
      [
        "env",
        `CCMUX_HOME=${home}`,
        "ccmux",
        "picker",
        PREVIEW ? "--preview" : "--no-preview",
      ],
      shot,
    );

    // Recolor the backdrop to the theme base. Dark themes recolor the
    // whole frame (preview content stays readable on a dark base). Light themes
    // with a preview pane are region-aware: only the list region takes the light
    // base, the preview pane keeps the neutral dark backdrop so the passthrough
    // agent output (which assumes a dark terminal) stays legible beside it.
    const tileBody = join(work, `body-${name}.png`);
    if (light && PREVIEW) {
      const left = join(work, `l-${name}.png`);
      const right = join(work, `r-${name}.png`);
      await run([
        "magick",
        shot,
        "-crop",
        `${dividerX}x${H}+0+0`,
        "+repage",
        "-fuzz",
        "0%",
        "-fill",
        base,
        "-opaque",
        BACKDROP,
        left,
      ]);
      await run([
        "magick",
        shot,
        "-crop",
        `${W - dividerX}x${H}+${dividerX}+0`,
        "+repage",
        right,
      ]);
      await run(["magick", left, right, "+append", tileBody]);
    } else {
      await run([
        "magick",
        shot,
        "-fuzz",
        "0%",
        "-fill",
        base,
        "-opaque",
        BACKDROP,
        tileBody,
      ]);
    }

    // Label banner: theme name in the theme's own text color, on its base.
    const [r, g, b] = hexRgb(palette.semantic.text);
    const label = `${title(name)}${light ? "  (light)" : ""}`;
    const banner = `\x1b[1;38;2;${r};${g};${b}m  ${label}\x1b[0m`;
    const lbl = join(work, `lbl-${name}.png`);
    await render(banner, 1, lbl);
    const lblc = join(work, `lblc-${name}.png`);
    await run([
      "magick",
      lbl,
      "-fuzz",
      "0%",
      "-fill",
      base,
      "-opaque",
      BACKDROP,
      lblc,
    ]);

    const tile = join(work, `tile-${name}.png`);
    await run([
      "magick",
      lblc,
      tileBody,
      "-background",
      base,
      "-gravity",
      "West",
      "-append",
      tile,
    ]);
    tiles.push(tile);
    const treatment = light
      ? PREVIEW
        ? "  (light, region-aware)"
        : "  (light)"
      : "";
    console.log(`  ${name}${treatment}`);
  }

  // Tile into the final montage. Labels are baked into each tile, so no text is
  // rendered here (`-label ""` avoids ImageMagick's font/ghostscript path).
  await run([
    "magick",
    "montage",
    "-label",
    "",
    ...tiles,
    "-tile",
    `${TILE_COLS}x`,
    "-geometry",
    `${TILE_WIDTH}x>+16+16`,
    "-background",
    BACKDROP,
    "-depth",
    "8",
    "-define",
    "png:compression-level=9",
    "-strip",
    OUT,
  ]);

  if (!KEEP) {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  } else {
    console.log(`\nKept tiles in ${work}`);
  }

  console.log(`\nMontage written: ${OUT}  (${THEMES.length} themes)`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
