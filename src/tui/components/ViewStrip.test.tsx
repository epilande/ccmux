import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";
import { fitStrip, ViewStrip, type StripStatus } from "./ViewStrip";
import type { RepoFacts } from "../../daemon/repo-facts";
import { RGBA, TextAttributes } from "@opentui/core";
import { applyTheme, resetTheme, theme } from "../theme";
import { contrastRatio } from "../text-roles";
import { BUILTIN_THEME_NAMES } from "../themes";
import {
  createRepoFacts,
  factsText,
  mergeRepoFacts,
  suppliedKeys,
} from "../utils/repo-facts";

type StripProps = Parameters<typeof ViewStrip>[0];
let setup: Awaited<ReturnType<typeof testRender>>;
afterEach(() => {
  setup?.renderer.destroy();
  resetTheme();
});

const hex = (c: string) => RGBA.fromHex(c).toInts();

it("draws a titled rule, marks the active view by its label, and fills counts only when facts arrive", async () => {
  const [facts, setFacts] = createSignal<RepoFacts[]>([
    { repoRoot: "/repo", repoName: "repo" },
  ]);
  setup = await testRender(
    () => (
      <ViewStrip
        view="worktrees"
        scope={null}
        sessions={2}
        facts={facts()}
        onView={() => {}}
      />
    ),
    { width: 96, height: 2 },
  );
  await setup.renderOnce();
  const line = setup.captureCharFrame().split("\n")[0]!;
  // The first tab starts flush at column 0, and no tab, active or not, has
  // an accent rule before it.
  expect(line.startsWith("Sessions (2) ── Worktrees ── PRs & issues ─")).toBe(
    true,
  );
  expect(line).not.toContain("━");
  // Every repo is showing, so the right end says nothing: rule to the edge.
  expect(line).toMatch(/ ─+$/);
  expect(line.length).toBe(96);
  const spans = setup.captureSpans().lines[0]!.spans;
  const active = spans.find((s) => s.text.includes("Worktrees"));
  expect(active?.fg.toInts()).toEqual(hex(theme.text));
  expect(active!.attributes & TextAttributes.BOLD).not.toBe(0);
  const idle = spans.find((s) => s.text.includes("Sessions"));
  expect(idle?.fg.toInts()).toEqual(hex(theme.subtext));
  expect(idle!.attributes & TextAttributes.BOLD).toBe(0);
  // The rule before the active tab is the same plain border rule.
  const rules = spans.filter((s) => s.text.startsWith("──"));
  for (const rule of rules) expect(rule.fg.toInts()).toEqual(hex(theme.border));
  // No chip: nothing on the line carries a surface background.
  for (const s of spans) {
    expect(s.bg.toInts()).not.toEqual(hex(theme.surface));
  }
  setFacts([
    {
      repoRoot: "/repo",
      repoName: "repo",
      counts: { value: { prs: 80, issues: 2 }, updatedAt: 1, stale: false },
      worktrees: {
        value: { repoRoot: "/repo", repoName: "repo", worktrees: [] },
        updatedAt: 1,
        stale: false,
      },
    },
  ]);
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain(
    "Worktrees (0) ── PRs & issues (82)",
  );
  expect(setup.captureCharFrame().split("\n")[1]?.trim()).toBe("");
  // The active label's count takes its color and weight; an inactive
  // count stays subtext and plain.
  const counted = setup.captureSpans().lines[0]!.spans;
  const activeCount = counted.find((s) => s.text.includes("Worktrees (0)"));
  expect(activeCount?.fg.toInts()).toEqual(hex(theme.text));
  expect(activeCount!.attributes & TextAttributes.BOLD).not.toBe(0);
  const idleCount = counted.find((s) => s.text.includes("PRs & issues (82)"));
  expect(idleCount?.fg.toInts()).toEqual(hex(theme.subtext));
  expect(idleCount!.attributes & TextAttributes.BOLD).toBe(0);
});

it("marks every view's tab the same way and never moves a column between them", async () => {
  const frames: string[] = [];
  for (const view of ["sessions", "worktrees", "start"] as const) {
    setup = await testRender(
      () => (
        <ViewStrip
          view={view}
          scope="/code/dotfiles"
          sessions={4}
          total={16}
          facts={[]}
          onView={() => {}}
        />
      ),
      { width: 80, height: 1 },
    );
    await setup.renderOnce();
    frames.push(setup.captureCharFrame());
    const spans = setup.captureSpans().lines[0]!.spans;
    const name = {
      sessions: "Sessions",
      worktrees: "Worktrees",
      start: "PRs & issues",
    };
    for (const [v, label] of Object.entries(name)) {
      const span = spans.find((s) => s.text.includes(label));
      const isActive = v === view;
      expect([v, span?.fg.toInts()]).toEqual([
        v,
        hex(isActive ? theme.text : theme.subtext),
      ]);
      expect([v, (span!.attributes & TextAttributes.BOLD) !== 0]).toEqual([
        v,
        isActive,
      ]);
    }
    expect(setup.captureCharFrame()).not.toContain("━");
    setup.renderer.destroy();
  }
  // Only colors and weight differ: the characters are identical.
  expect(frames[1]).toBe(frames[0]);
  expect(frames[2]).toBe(frames[0]);
});

it.each(BUILTIN_THEME_NAMES)(
  "makes the active tab the one that stands out most in %s",
  async (name) => {
    applyTheme(name);
    setup = await testRender(
      () => (
        <ViewStrip
          view="worktrees"
          scope={null}
          sessions={4}
          facts={[]}
          onView={() => {}}
        />
      ),
      { width: 80, height: 1 },
    );
    await setup.renderOnce();
    const spans = setup.captureSpans().lines[0]!.spans;
    const contrast = (label: string) => {
      const [r, g, b] = spans
        .find((s) => s.text.includes(label))!
        .fg.toInts()
        .map((v) => v.toString(16).padStart(2, "0"));
      return contrastRatio(`#${r}${g}${b}`, theme.base);
    };
    const active = contrast("Worktrees");
    expect(active).toBeGreaterThan(contrast("Sessions"));
    expect(active).toBeGreaterThan(contrast("PRs & issues"));
  },
);

it("marks a stale worktree count with a tilde", async () => {
  setup = await testRender(
    () => (
      <ViewStrip
        view="worktrees"
        scope={null}
        sessions={1}
        facts={[
          {
            repoRoot: "/repo",
            repoName: "repo",
            worktrees: {
              value: { repoRoot: "/repo", repoName: "repo", worktrees: [] },
              updatedAt: 1,
              stale: true,
            },
          },
        ]}
        onView={() => {}}
      />
    ),
    { width: 96, height: 2 },
  );
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain("Worktrees (0~)");
});

it("scopes totals to the repo and names it, colored, at the right edge", async () => {
  setup = await testRender(
    () => (
      <ViewStrip
        view="start"
        scope="/repo"
        sessions={1}
        facts={[
          {
            repoRoot: "/repo",
            repoName: "repo",
            counts: {
              value: { prs: 1, issues: 2 },
              updatedAt: 1,
              stale: false,
            },
          },
          {
            repoRoot: "/other",
            repoName: "other",
            counts: {
              value: { prs: 10, issues: 20 },
              updatedAt: 1,
              stale: false,
            },
          },
        ]}
        onView={() => {}}
      />
    ),
    { width: 96, height: 1 },
  );
  await setup.renderOnce();
  const frame = setup.captureCharFrame();
  // Scoped, the count carries the total the scope hides, as Sessions' does.
  expect(frame).toContain("PRs & issues (3/33)");
  expect(frame.trimEnd().endsWith(" scope: repo")).toBe(true);
  const scope = setup
    .captureSpans()
    .lines[0]!.spans.find((s) => s.text === "repo");
  expect(scope?.fg.toInts()).toEqual(hex(theme.blue));
});

it("sums the repos that answered and marks the total partial when one never did", async () => {
  const facts: RepoFacts[] = [
    {
      repoRoot: "/github",
      repoName: "github",
      counts: { value: { prs: 4, issues: 7 }, updatedAt: 1, stale: false },
      worktrees: {
        value: { repoRoot: "/github", repoName: "github", worktrees: [] },
        updatedAt: 1,
        stale: false,
      },
    },
    // Has not answered yet, so the fact is absent.
    { repoRoot: "/local", repoName: "local" },
  ];
  setup = await testRender(
    () => (
      <ViewStrip
        view="start"
        scope={null}
        sessions={2}
        facts={facts}
        onView={() => {}}
      />
    ),
    { width: 96, height: 1 },
  );
  await setup.renderOnce();
  const frame = setup.captureCharFrame();
  expect(frame).toContain("Worktrees (0~)");
  expect(frame).toContain("PRs & issues (11~)");
});

it("keeps the counts unmarked through a restart and marks only what the deadline still lacks", async () => {
  const warm = (root: string, trees: number): RepoFacts => ({
    repoRoot: root,
    repoName: root.slice(1),
    counts: { value: { prs: 2, issues: 3 }, updatedAt: 1, stale: false },
    worktrees: {
      value: {
        repoRoot: root,
        repoName: root.slice(1),
        worktrees: Array.from({ length: trees }, (_, n) => ({
          path: `${root}/${n}`,
          branch: `b${n}`,
          isMain: n === 0,
        })),
      },
      updatedAt: 1,
      stale: false,
    },
  });
  const before = [warm("/repo", 4), warm("/other", 55)];
  const [facts, setFacts] = createSignal<RepoFacts[]>(before);
  setup = await testRender(
    () => (
      <ViewStrip
        view="sessions"
        scope={null}
        sessions={1}
        facts={facts()}
        onView={() => {}}
      />
    ),
    { width: 100, height: 1 },
  );
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain(
    "Sessions (1) ── Worktrees (59) ── PRs & issues (10) ─",
  );
  // The new daemon's first answer: the caller's repo bare, the other not
  // found yet. Merged the way `createRepoFacts` does inside the window
  // that answer opens, nothing blanks and nothing shrinks.
  const merged = mergeRepoFacts(
    before,
    [{ repoRoot: "/repo", repoName: "repo" }],
    new Set(suppliedKeys(before)),
  );
  expect(factsText(merged[0])).toBe("main + 3 worktrees");
  setFacts(merged);
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain(
    "Sessions (1) ── Worktrees (59) ── PRs & issues (10) ─",
  );
  // The deadline: whatever the new daemon still has not produced is marked,
  // the way the hold's timer folds the last answer (both repos, bare) over
  // the screen.
  const marked = mergeRepoFacts(merged, [
    { repoRoot: "/repo", repoName: "repo" },
    { repoRoot: "/other", repoName: "other" },
  ]);
  expect(factsText(marked[0])).toBe("main + 3 worktrees ~");
  setFacts(marked);
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain(
    "Sessions (1) ── Worktrees (59~) ── PRs & issues (10~) ─",
  );
  // Fresh facts replace the carried ones, and the `~` goes.
  setFacts(mergeRepoFacts(marked, before));
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain(
    "Sessions (1) ── Worktrees (59) ── PRs & issues (10) ─",
  );
});

it("keeps a partial total's ~ through a restart that briefly omits a repo with no facts", async () => {
  // /github answered; /local has not yet, so the totals are partial. The new
  // daemon's first answer lists only the caller's repo.
  const github: RepoFacts = {
    repoRoot: "/github",
    repoName: "github",
    counts: { value: { prs: 4, issues: 7 }, updatedAt: 1, stale: false },
    worktrees: {
      value: {
        repoRoot: "/github",
        repoName: "github",
        worktrees: [{ path: "/github", branch: "main", isMain: true }],
      },
      updatedAt: 1,
      stale: false,
    },
  };
  const state = {
    daemonId: "A",
    repos: [github, { repoRoot: "/local", repoName: "local" }],
  };
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json({
      repos: state.repos,
      headerPR: true,
      daemonId: state.daemonId,
    })) as unknown as typeof fetch);
  try {
    let cache!: ReturnType<typeof createRepoFacts>;
    setup = await testRender(
      () => {
        cache = createRepoFacts({
          connected: () => false,
          sources: () => false,
          counts: () => true,
          cwd: () => "/github",
        });
        return (
          <ViewStrip
            view="sessions"
            scope={null}
            sessions={1}
            facts={cache.data().repos}
            onView={() => {}}
          />
        );
      },
      { width: 100, height: 1 },
    );
    await cache.refresh();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(
      "Sessions (1) ── Worktrees (1~) ── PRs & issues (11~) ─",
    );
    state.daemonId = "B";
    state.repos = [{ repoRoot: "/github", repoName: "github" }];
    await cache.refresh();
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain(
      "Sessions (1) ── Worktrees (1~) ── PRs & issues (11~) ─",
    );
  } finally {
    fetchSpy.mockRestore();
  }
});

const strip = async (width: number, extra: Partial<StripProps> = {}) => {
  setup = await testRender(
    () => (
      <ViewStrip
        view="sessions"
        scope={null}
        sessions={3}
        facts={[]}
        onView={() => {}}
        {...extra}
      />
    ),
    { width, height: 2 },
  );
  await setup.renderOnce();
  // Line 2 must stay blank: an overflowing strip wraps onto the head line.
  expect(setup.captureCharFrame().split("\n")[1]?.trim()).toBe("");
  return setup.captureCharFrame().split("\n")[0]!.trimEnd();
};
it("counts a repo with no GitHub remote as answered, and any other as not", async () => {
  const fact = <T,>(value: T, stale = false) => ({
    value,
    updatedAt: 1,
    stale,
  });
  const named = (name: string) => ({ repoRoot: `/${name}`, repoName: name });
  const github = {
    ...named("github"),
    counts: fact({ prs: 10, issues: 14 }),
  };
  const local = { ...named("local"), noRemote: fact(true as const) };
  const start = async (facts: RepoFacts[]) =>
    (await strip(100, { facts })).match(/PRs & issues( \([^)]*\))?/)?.[0];

  expect(await start([local, github])).toBe(await start([github]));
  expect(await start([local, github])).toBe("PRs & issues (24)");
  expect(await start([local, github, named("pending")])).toBe(
    "PRs & issues (24~)",
  );
  expect(
    await start([
      local,
      { ...github, counts: { ...github.counts, stale: true } },
    ]),
  ).toBe("PRs & issues (24~)");
  // A remote was added and its first lookup failed.
  expect(
    await start([github, { ...local, noRemote: fact(true as const, true) }]),
  ).toBe("PRs & issues (24~)");
  expect(await start([local])).toBe("PRs & issues");
});

it("counts a repo in github.exclude as answered, adding nothing", async () => {
  const fact = <T,>(value: T, stale = false) => ({
    value,
    updatedAt: 1,
    stale,
  });
  const named = (name: string) => ({ repoRoot: `/${name}`, repoName: name });
  const github = {
    ...named("github"),
    counts: fact({ prs: 10, issues: 14 }),
  };
  const excluded = { ...named("gitlab"), excluded: fact(true as const) };
  const start = async (facts: RepoFacts[], scope: string | null = null) =>
    (await strip(100, { facts, scope })).match(
      /PRs & issues( \([^)]*\))?/,
    )?.[0];

  expect(await start([excluded, github])).toBe("PRs & issues (24)");
  expect(await start([excluded, github])).toBe(await start([github]));
  // Alone, there is nothing to count and nothing unconfirmed.
  expect(await start([excluded])).toBe("PRs & issues");
  // Narrowed to the other repo, the total is not made partial by it.
  expect(await start([excluded, github], "/github")).toBe(
    "PRs & issues (24/24)",
  );
});

const fgOf = (text: string) =>
  setup
    .captureSpans()
    .lines[0]!.spans.find((s) => s.text.includes(text))
    ?.fg.toInts();

it("renders the healthy board exactly as the plain titled rule", async () => {
  const bare = await strip(96);
  setup.renderer.destroy();
  const healthy = await strip(96, {
    connectionState: "connected",
    daemonDegraded: false,
    invokeInFlight: 0,
    hideIdle: false,
  });
  expect(healthy).toBe(bare);
  // Tabs 42, and the rule to the last column: 96 - 42 = 54.
  expect(healthy).toBe(
    `Sessions (3) ── Worktrees ── PRs & issues ${"─".repeat(54)}`,
  );
});

it("marks a lost connection with its state color, never when connected", async () => {
  expect(await strip(96, { connectionState: "reconnecting" })).toEndWith(
    "─ ● reconnecting",
  );
  expect(fgOf("reconnecting")).toEqual(hex(theme.yellow));
  setup.renderer.destroy();
  expect(await strip(96, { connectionState: "disconnected" })).toEndWith(
    "─ ● disconnected",
  );
  expect(fgOf("disconnected")).toEqual(hex(theme.red));
  setup.renderer.destroy();
  expect(await strip(96, { connectionState: "connected" })).not.toContain("●");
});

it("shows degraded and in-flight invokes only while they hold", async () => {
  expect(await strip(96, { daemonDegraded: true })).toEndWith("─ ▲ degraded");
  expect(fgOf("degraded")).toEqual(hex(theme.yellow));
  setup.renderer.destroy();
  expect(await strip(96, { invokeInFlight: 2 })).toEndWith("─ 2 invoking");
  expect(fgOf("invoking")).toEqual(hex(theme.peach));
  setup.renderer.destroy();
  const quiet = await strip(96, { daemonDegraded: false, invokeInFlight: 0 });
  expect(quiet).not.toContain("degraded");
  expect(quiet).not.toContain("invoking");
});

it("counts hidden rows as (n/total) and flags hide-idle apart from search", async () => {
  const idle = await strip(96, { total: 8, hideIdle: true });
  expect(idle).toContain("Sessions (3/8)");
  // The active tab's count rides in its color; the rest of the strip's
  // read text is subtext, not overlay (under 4.5:1 on base in every
  // built-in theme).
  expect(fgOf("3/8")).toEqual(hex(theme.text));
  expect(idle).toEndWith("─ active");
  expect(fgOf("active")).toEqual(hex(theme.subtext));
  setup.renderer.destroy();
  const search = await strip(96, { total: 8 });
  expect(search).toContain("Sessions (3/8)");
  expect(search).not.toContain("active");
});

it("counts marked rows only while there are some", async () => {
  expect(await strip(96, { marked: 3 })).toEndWith("─ 3 marked");
  expect(fgOf("3 marked")).toEqual(hex(theme.subtext));
  setup.renderer.destroy();
  expect(await strip(96, { marked: 0 })).not.toContain("marked");
});

describe("the waiting count", () => {
  const views = ["sessions", "worktrees", "start"] as const;

  it("reads the same in every view, in the waiting color", async () => {
    for (const [width, text] of [
      [120, "─ 2 waiting"],
      [80, "─ 2 waiting"],
      [60, "─ 2 waiting"],
      [40, "─ ■2"],
    ] as const) {
      const lines: string[] = [];
      for (const view of views) {
        lines.push(await strip(width, { view, waiting: 2 }));
        expect(fgOf(text.slice(2))).toEqual(hex(theme.red));
        setup.renderer.destroy();
      }
      expect(lines[0]).toMatch(/^Sessions.* Worktrees.* PRs & issues ─/);
      expect(lines[0]).toEndWith(text);
      expect(lines[0]!.length).toBe(width);
      expect(lines[1]).toBe(lines[0]);
      expect(lines[2]).toBe(lines[0]);
    }
  });

  it("says nothing with no one waiting", async () => {
    for (const view of views) {
      const line = await strip(80, { view, waiting: 0 });
      expect(line).not.toMatch(/waiting|■/);
      expect(line).toMatch(/issues ─+$/);
      setup.renderer.destroy();
    }
  });

  it("thins the rules between tabs only when a signal needs the columns", async () => {
    expect(await strip(40, { waiting: 2 })).toBe(
      "Sessions ─ Worktrees ─ PRs & issues ─ ■2",
    );
    setup.renderer.destroy();
    // Two signals take the short name instead, with the rules whole again.
    expect(await strip(40, { waiting: 2, marked: 3 })).toBe(
      "Sessions ── Worktrees ── PRs ─── ■2 · ✓3",
    );
  });
});

it("orders every signal ahead of the scope and keeps the rule edge to edge", async () => {
  const line = await strip(130, {
    scope: "/code/orbit-web",
    connectionState: "reconnecting",
    daemonDegraded: true,
    invokeInFlight: 1,
    hideIdle: true,
    total: 8,
  });
  expect(line).toEndWith(
    "─ ● reconnecting · ▲ degraded · 1 invoking · active · scope: orbit-web",
  );
  expect(line.length).toBe(130);
});

describe("fitStrip priority", () => {
  const all: StripStatus = {
    connectionState: "reconnecting",
    daemonDegraded: true,
    invokeInFlight: 2,
    hideIdle: true,
    marked: 3,
  };
  const counts = { sessions: " (15)", worktrees: " (4/18)", start: " (6/24)" };
  const line = (
    width: number,
    status: StripStatus,
    scopeName = "orbit-web",
  ) => {
    const fit = fitStrip({ counts, status, scopeName, width });
    const tabs = (["sessions", "worktrees", "start"] as const)
      .map((v) => `${fit.tabs[v].name}${fit.tabs[v].count}`)
      .join(" ");
    const right = [
      ...fit.signals.map((s) => s.text),
      ...(fit.scope ? [fit.prefix + fit.scope] : []),
    ].join(fit.sep);
    return `${tabs} | ${right}`;
  };
  /** Every distinct form the strip takes from 200 columns down to `min`. */
  const steps = (min: number, status: StripStatus, scopeName?: string) => {
    const seen: string[] = [];
    for (let width = 200; width >= min; width--) {
      const text = line(width, status, scopeName);
      if (seen.at(-1) !== text) seen.push(text);
    }
    return seen;
  };

  it("gives up the prefix, then the counts, then the repo's name", () => {
    const COUNTED = "Sessions (15) Worktrees (4/18) PRs & issues (6/24)";
    const BARE = "Sessions Worktrees PRs & issues";
    expect(steps(40, {})).toEqual([
      `${COUNTED} | scope: orbit-web`,
      `${COUNTED} | orbit-web`,
      `${BARE} | orbit-web`,
      `${BARE} | orbit-w…`,
      `${BARE} | orbit-…`,
      `${BARE} | orbit…`,
      `${BARE} | orbi…`,
      `${BARE} | orb…`,
      `${BARE} | or…`,
      `${BARE} | o…`,
      // 40 and 41 columns: the header and the footer carry the filter.
      `${BARE} | `,
    ]);
  });

  it("shrinks the signals ahead of the counts, and never drops the last three", () => {
    const COUNTED = "Sessions (15) Worktrees (4/18) PRs & issues (6/24)";
    const seen = steps(40, all);
    expect(seen.slice(0, 8)).toEqual([
      `${COUNTED} | ● reconnecting · ▲ degraded · 2 invoking · active · 3 marked · scope: orbit-web`,
      `${COUNTED} | ● reconnecting · ▲ degraded · 2 invoking · active · 3 marked · orbit-web`,
      `${COUNTED} | ● reconnecting · ▲ degraded · active · 3 marked · orbit-web`,
      `${COUNTED} | ● reconnecting · ▲ degraded · 3 marked · orbit-web`,
      `${COUNTED} | ● reconnecting · ▲ degraded · ✓3 · orbit-web`,
      `${COUNTED} | ● · ▲ degraded · ✓3 · orbit-web`,
      `${COUNTED} | ● · ▲ · ✓3 · orbit-web`,
      "Sessions Worktrees PRs & issues | ● · ▲ · ✓3 · orbit-web",
    ]);
    // `PRs` only once the name is gone and the signals still do not fit.
    expect(seen.at(-1)).toBe("Sessions Worktrees PRs | ● ▲ ✓3");
    for (const text of seen) {
      expect(text).toMatch(/●.*▲.*(3 marked|✓3)/);
      if (text.includes("PRs |")) expect(text).not.toContain("…");
    }
  });

  it("never shortens a name for the scope or a droppable signal at 40 columns", () => {
    for (const status of [{}, { invokeInFlight: 2 }, { hideIdle: true }])
      expect(line(40, status)).toBe("Sessions Worktrees PRs & issues | ");
  });

  it("keeps the full names beside any one signal at 40 columns, and shortens for two", () => {
    for (const [status, text] of [
      [{ waiting: 2 }, "■2"],
      [{ marked: 3 }, "✓3"],
      [{ daemonDegraded: true }, "▲"],
      [{ connectionState: "disconnected" as const }, "●"],
    ] as const)
      expect(line(40, status)).toBe(
        `Sessions Worktrees PRs & issues | ${text}`,
      );
    expect(line(40, { waiting: 2, marked: 3 })).toBe(
      "Sessions Worktrees PRs | ■2 · ✓3",
    );
  });
});

it("draws the three full names at 40 columns, narrowed or not", async () => {
  for (const scope of [null, "/code/orbit-web"]) {
    expect(await strip(40, { scope })).toBe(
      "Sessions ── Worktrees ── PRs & issues ──",
    );
    setup.renderer.destroy();
  }
});

it("keeps the waiting and marked counts and both warnings at any width", async () => {
  for (const width of [24, 30, 36, 40, 60, 120]) {
    const line = await strip(width, {
      connectionState: "disconnected",
      daemonDegraded: true,
      waiting: 3,
      marked: 12,
      scope: "/code/some-repo",
    });
    expect(line).toMatch(/●.*▲.*(3 waiting|■3).*(12 marked|✓12)/);
    expect(line.length).toBeLessThanOrEqual(width);
    setup.renderer.destroy();
  }
});

/**
 * Three repos with facts, so every count is a number and a scoped one shows
 * its total (`(2/9)`), the widest the strip's tabs get.
 */
function factsFor(...names: string[]): RepoFacts[] {
  return names.map((name, i) => ({
    repoRoot: `/code/${name}`,
    repoName: name,
    worktrees: {
      value: {
        repoRoot: `/code/${name}`,
        repoName: name,
        worktrees: Array.from({ length: i + 2 }, (_, n) => ({
          path: `/code/${name}/${n}`,
          branch: `b${n}`,
          isMain: n === 0,
        })),
      },
      updatedAt: 1,
      stale: false,
    },
    counts: {
      value: { prs: 3 * (i + 1), issues: 5 * (i + 1) },
      updatedAt: 1,
      stale: false,
    },
  }));
}

describe("a narrowed strip", () => {
  const facts = factsFor("dotfiles", "api-server", "orbit-web");

  it("counts the repo's share on both narrowed tabs and names it at the right edge", async () => {
    const lines: string[] = [];
    for (const view of ["worktrees", "start"] as const) {
      lines.push(
        await strip(120, {
          view,
          scope: "/code/orbit-web",
          sessions: 15,
          facts,
        }),
      );
      setup.renderer.destroy();
    }
    expect(lines[0]).toMatch(
      /^Sessions \(15\) ── Worktrees \(4\/9\) ── PRs & issues \(24\/48\) ─+ scope: orbit-web$/,
    );
    expect(lines[0]!.length).toBe(120);
    // Switching views changes only color and weight.
    expect(lines[1]).toBe(lines[0]);
  });

  it("says nothing at the right end with every repo showing", async () => {
    for (const view of ["sessions", "worktrees", "start"] as const) {
      const line = await strip(80, { view, sessions: 15, facts });
      expect(line).toMatch(
        /^Sessions \(15\) ── Worktrees \(9\) ── PRs & issues \(48\) ─+$/,
      );
      setup.renderer.destroy();
    }
  });
});

it("draws a signal that arrives after the first paint ahead of the scope", async () => {
  const [degraded, setDegraded] = createSignal(false);
  const [invoking, setInvoking] = createSignal(0);
  setup = await testRender(
    () => (
      <ViewStrip
        view="sessions"
        scope={null}
        sessions={3}
        facts={[]}
        daemonDegraded={degraded()}
        invokeInFlight={invoking()}
        onView={() => {}}
      />
    ),
    { width: 96, height: 1 },
  );
  await setup.renderOnce();
  const line = () => setup.captureCharFrame().split("\n")[0]!.trimEnd();
  expect(line()).toMatch(/issues ─+$/);
  setDegraded(true);
  setInvoking(1);
  await setup.renderOnce();
  expect(line()).toEndWith("─ ▲ degraded · 1 invoking");
  expect(line().length).toBe(96);
  setDegraded(false);
  setInvoking(0);
  await setup.renderOnce();
  expect(line()).toMatch(/issues ─+$/);
  expect(line().length).toBe(96);
});

describe("with the tabs off", () => {
  const counts = { sessions: " (2)", worktrees: " (4)", start: " (6)" };
  const all: StripStatus = {
    connectionState: "reconnecting",
    daemonDegraded: true,
    invokeInFlight: 2,
    hideIdle: true,
    marked: 3,
  };
  const texts = (width: number, title: string, status = all) => {
    const fit = fitStrip({
      counts,
      status,
      scopeName: "ignored",
      title,
      shown: "2/8",
      width,
    });
    return [fit.title, fit.signals.map((s) => s.text).join(fit.sep), fit.scope];
  };

  it("spends the signals before the title, and never the last three", () => {
    expect(texts(120, "")).toEqual([
      "",
      "● reconnecting · ▲ degraded · 2 invoking · 2/8 shown · active · 3 marked",
      "",
    ]);
    expect(texts(40, "")).toEqual([
      "",
      "● reconnecting · ▲ degraded · 3 marked",
      "",
    ]);
    const title = "PRs & issues · payments-reconciliation";
    expect(texts(120, title)[0]).toBe(title);
    expect(texts(40, title)).toEqual([
      "PRs & issues · payments-re…",
      "● · ▲ · ✓3",
      "",
    ]);
  });

  it("fits every width it is given", async () => {
    for (const view of ["sessions", "worktrees", "start"] as const)
      for (const width of [120, 80, 40, 20]) {
        setup = await testRender(
          () => (
            <ViewStrip
              {...all}
              tabs={false}
              view={view}
              scope="/code/payments-reconciliation-service"
              sessions={2}
              total={8}
              facts={[]}
              onView={() => {}}
            />
          ),
          { width, height: 2 },
        );
        await setup.renderOnce();
        const [line, next] = setup.captureCharFrame().split("\n");
        expect(line).toMatch(/─ .*●.*▲.*3( marked)?$/);
        expect(next!.trim()).toBe("");
        setup.renderer.destroy();
      }
  });
});
