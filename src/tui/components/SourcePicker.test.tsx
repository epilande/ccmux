import { RGBA, TextAttributes } from "@opentui/core";
import { theme } from "../theme";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { testRender } from "@opentui/solid";
import { createSignal } from "solid-js";
import { createMockKeys, createMockMouse } from "@opentui/core/testing";
import {
  deliverEscape,
  expectContentSizedThumb,
  findScrollBoxes,
  scrollbarThumb,
} from "./test-helpers";
import type { CapturedSpan } from "@opentui/core";
import type { IssueListResponse, OpenIssue } from "../../daemon/issue-list";
import type { OpenPR, PRListResponse } from "../../daemon/pr-list";
import type {
  WorktreeListResponse,
  WorktreeRow,
} from "../../daemon/worktree-list";
import {
  SourcePicker,
  sourceAge,
  type SourcePickerProps,
  sourcePickerLayout,
  sourceRowHeight,
} from "./SourcePicker";
import { buildSourceRepos } from "./source-picker-rows";
import { displayWidth } from "../utils/format";

type Setup = Awaited<ReturnType<typeof testRender>>;
let setup: Setup | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;

afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  // `spyOn` + `mockRestore`, never `mock.module`, which leaks across files.
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
});

const openPR = (overrides: Partial<OpenPR> = {}): OpenPR => ({
  number: 156,
  title: "park the renderer while hidden",
  url: "https://github.com/o/r/pull/156",
  author: "epilande",
  isDraft: false,
  reviewDecision: null,
  ciStatus: "none",
  headRefName: "feat/sidebar-parking",
  headRefOid: "sha-156",
  ...overrides,
});

const openIssue = (overrides: Partial<OpenIssue> = {}): OpenIssue => ({
  number: 144,
  title: "Notifications are swallowed",
  url: "https://github.com/o/r/issues/144",
  author: "epilande",
  labels: ["bug"],
  ...overrides,
});

const worktreeRow = (overrides: Partial<WorktreeRow> = {}): WorktreeRow => ({
  path: "/repo/wt/a",
  name: "a",
  repoRoot: "/repo",
  repoName: "repo",
  branch: "feat/a",
  tip: "sha-a",
  detached: false,
  isMain: false,
  locked: false,
  dirty: { dirty: false, modified: 0, untracked: 0 },
  upstream: null,
  sessions: [],
  ...overrides,
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });

interface Handlers {
  prs?: () => Promise<Response>;
  /** `GET /prs/detail`, matched ahead of the `/prs` list. */
  prDetail?: (url: URL) => Promise<Response>;
  issues?: () => Promise<Response>;
  worktrees?: () => Promise<Response>;
}

function installFetch(handlers: Handlers) {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: unknown,
  ) => {
    const url = String(input);
    if (url.includes("/prs/detail") && handlers.prDetail) {
      return handlers.prDetail(new URL(url));
    }
    if (url.includes("/issues")) {
      return handlers.issues?.() ?? json({ repos: [], errors: [] });
    }
    if (url.includes("/prs")) {
      return handlers.prs?.() ?? json({ repos: [], errors: [] });
    }
    return handlers.worktrees?.() ?? json({ repos: [] });
  }) as unknown as typeof fetch);
}

interface Picked {
  prs: { number: number; cursor: string; filter: string }[];
  issues: { number: number; cursor: string; filter: string }[];
  worktrees: {
    path: string;
    sameRepoRegisteredRoots: readonly string[];
    cursor: string;
    filter: string;
  }[];
  closes: number;
}

async function mount(
  handlers: Handlers,
  opts: {
    repo?: string | null;
    width?: number;
    height?: number;
    initialFilter?: string;
    initialCursor?: string | null;
    compact?: boolean;
    facts?: SourcePickerProps["facts"];
    showPreview?: boolean;
    enabled?: boolean;
    /** A focused input beside the picker, standing in for a dialog's. */
    dialogInput?: boolean;
    openResult?: boolean;
    copyResult?: boolean;
    prDetail?: Handlers["prDetail"];
    actions?: Pick<
      SourcePickerProps,
      "onReview" | "onKill" | "onRestart" | "onNew" | "onScope" | "onNavigate"
    >;
  } = {},
) {
  // BEFORE `testRender`, so the component's first load cannot reach a real
  // daemon.
  installFetch({ prDetail: opts.prDetail, ...handlers });
  const picked: Picked = { prs: [], issues: [], worktrees: [], closes: 0 };
  setup = await testRender(
    () => (
      <box flexDirection="column" width="100%" height="100%">
        <SourcePicker
          activeSessionId="s1"
          enabled={opts.enabled}
          {...opts.actions}
          effects={{
            openUrl: () => opts.openResult ?? true,
            copyText: () => ({
              osc52: opts.copyResult ?? true,
              local: false,
            }),
          }}
          repo={opts.repo === undefined ? "/repo" : opts.repo}
          cwd="/repo"
          compact={opts.compact}
          facts={opts.facts}
          showPreview={opts.showPreview}
          previewWidth={50}
          initialFilter={opts.initialFilter}
          initialCursor={opts.initialCursor}
          onClose={() => {
            picked.closes += 1;
          }}
          onPickPR={(target) => picked.prs.push(target)}
          onPickIssue={(target) => picked.issues.push(target)}
          onOpenWorktree={(target) => picked.worktrees.push(target)}
        />
        {opts.dialogInput ? (
          <input id="dialog-field" focused width={30} value="" />
        ) : null}
      </box>
    ),
    { width: opts.width ?? 90, height: opts.height ?? 24 },
  );
  await setup.renderOnce();
  const keys = createMockKeys(setup.renderer);
  const frame = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await setup!.renderOnce();
    return setup!.captureCharFrame();
  };
  /** Escape, actually delivered (see `deliverEscape`). */
  const escape = async () => {
    deliverEscape(setup!.renderer);
    await setup!.renderOnce();
  };
  return {
    picked,
    keys,
    mouse: createMockMouse(setup.renderer),
    escape,
    frame,
    spans: () => setup!.captureSpans(),
  };
}

/** Everything answered, with one PR and one issue. */
async function mountSettled(
  opts: {
    prs?: OpenPR[];
    issues?: OpenIssue[];
    worktrees?: WorktreeRow[];
  } & Parameters<typeof mount>[1] = {},
) {
  const harness = await mount(
    {
      prs: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", prs: opts.prs ?? [] }],
          errors: [],
        } satisfies PRListResponse),
      issues: async () =>
        json({
          repos: [
            { repoRoot: "/repo", repoName: "repo", issues: opts.issues ?? [] },
          ],
          errors: [],
        } satisfies IssueListResponse),
      worktrees: async () =>
        json({
          repos: [
            {
              repoRoot: "/repo",
              repoName: "repo",
              worktrees: opts.worktrees ?? [],
            },
          ],
        } satisfies WorktreeListResponse),
    },
    opts,
  );
  await harness.frame();
  return harness;
}

describe("SourcePicker preview", () => {
  it("re-reads a cached PR body past the daemon's cache on R", async () => {
    const asked: string[] = [];
    let version = 1;
    const harness = await mountSettled({
      prs: [openPR()],
      showPreview: true,
      width: 140,
      prDetail: async (url) => {
        asked.push(url.searchParams.get("refresh") ?? "0");
        // The daemon's cache: only a refresh sees the new body.
        if (url.searchParams.get("refresh") === "1") version = 2;
        return json({
          ok: true,
          detail: {
            number: 156,
            body: `Body v${version}`,
            truncated: false,
            baseRefName: "main",
            additions: 1,
            deletions: 1,
            changedFiles: 1,
            checks: [],
          },
        });
      },
    });
    await new Promise((r) => setTimeout(r, 350));
    expect(await harness.frame()).toContain("Body v1");
    expect(asked).toEqual(["0"]);

    harness.keys.pressKey("R");
    await new Promise((r) => setTimeout(r, 400));
    const frame = await harness.frame();
    expect(asked).toEqual(["0", "1"]);
    expect(frame).toContain("Body v2");
  });
});

describe("SourcePicker", () => {
  it("ends the repo header's rule on the rows' last column", async () => {
    // The rows have no right padding, so the header's rule must not either.
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [openIssue()],
    });
    const lines = (await harness.frame()).split("\n");
    const header = lines.find((l) => /repo \(2\) ─+/.test(l));
    const row = lines.find((l) => l.includes("#156"));
    expect(header).toBeDefined();
    expect(row).toBeDefined();
    const end = (l: string) => l.replace(/[│█\s]+$/, "").length;
    expect(end(header!)).toBe(end(row!));
  });

  it("lists both sources under one repo header with its count", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [openIssue()],
    });
    const frame = await harness.frame();

    expect(frame).toContain("repo (2)");
    expect(frame).toContain("#144");
    expect(frame).toContain("#156 park the renderer while hidden");
    expect(frame).toContain("#144 Notifications are swallowed");
    // The count sits against its own label: in this TUI `·` divides PEERS.
    expect(frame).not.toContain("Pull requests · 1");
  });

  it("gives each kind its own marker", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [openIssue()],
    });
    const frame = await harness.frame();
    const prLine = frame.split("\n").find((line) => line.includes("#156"));
    const issueLine = frame.split("\n").find((line) => line.includes("#144"));

    // They share one list, so the left edge is what says which is which.
    expect(prLine).toContain("⊙");
    expect(issueLine).toContain("○");
    expect(issueLine).not.toContain("⊙");
  });

  it("says what a source is still doing rather than calling it zero", async () => {
    // The issue read never settles, so its section is still pending while the
    // PR one has answered.
    const harness = await mount({
      prs: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
          errors: [],
        }),
      issues: () => new Promise<Response>(() => {}),
      worktrees: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
        }),
    });
    const frame = await harness.frame();

    expect(frame).toContain("repo (1)");
    expect(frame).toContain("Checking GitHub");
    expect(frame).not.toContain("#144");
  });

  /**
   * The first-run state for every existing user, whose daemon predates
   * `/issues` until they restart it. It has to name the fix, under the source
   * it applies to, while the other source still answers.
   */
  it("states a failing source's cause under that source", async () => {
    const harness = await mount({
      prs: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
          errors: [],
        }),
      issues: async () => new Response("nope", { status: 404 }),
      worktrees: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
        }),
    });
    const frame = await harness.frame();

    expect(frame).toContain("ccmux daemon restart");
    // And it costs only its own section.
    expect(frame).toContain("#156 park the renderer while hidden");
  });

  /** A failing or remote-less repo's entry in `errors`. */
  const local = {
    repoRoot: "/notes",
    repoName: "notes",
    error: "no git remotes found",
    noRemote: true as const,
  };
  const failing = {
    repoRoot: "/web",
    repoName: "web",
    error: "gh: rate limited",
  };
  const mountWithErrors = (
    errors: PRListResponse["errors"],
    opts: Parameters<typeof mount>[1] = {},
    rows = [openPR()],
  ) =>
    mount(
      {
        prs: async () =>
          json({
            repos: rows.length
              ? [{ repoRoot: "/repo", repoName: "repo", prs: rows }]
              : [],
            errors,
          }),
        issues: async () => json({ repos: [], errors }),
        worktrees: async () =>
          json({
            repos: errors.map((e) => ({
              repoRoot: e.repoRoot,
              repoName: e.repoName,
              worktrees: [],
            })),
          }),
      },
      opts,
    );

  it("draws the same view with or without a repo that has no GitHub remote", async () => {
    const without = await (await mountWithErrors([], { repo: null })).frame();
    setup!.renderer.destroy();
    fetchSpy!.mockRestore();
    const beside = await (
      await mountWithErrors([local], { repo: null })
    ).frame();
    expect(beside).toContain("#156 park the renderer while hidden");
    expect(beside).toBe(without);
  });

  it("shows a real failure listed after a repo with no GitHub remote", async () => {
    const harness = await mountWithErrors([local, failing], {
      repo: null,
      width: 120,
    });
    expect(await harness.frame()).toContain("web: gh: rate limited");
  });

  it("names the failing repo in the footer and keeps the hints' words", async () => {
    const long = {
      ...failing,
      error: `gh pr list exited 1:\n${"HTTP 502 ".repeat(30)}`,
    };
    const footer = async (errors: PRListResponse["errors"], width: number) => {
      const harness = await mountWithErrors(errors, { repo: null, width });
      const line = (await harness.frame())
        .split("\n")
        .find((l) => l.includes("web"))!;
      setup!.renderer.destroy();
      fetchSpy!.mockRestore();
      return line;
    };
    for (const width of [200, 80]) {
      const line = await footer([long], width);
      expect(line).toContain("web: gh pr list");
      for (const hint of ["h/l views", "s this repo", "? help", "q back"])
        expect(line).toContain(hint);
    }
    // The same repo failing both lists counts once.
    expect(
      await footer(
        [failing, { ...failing, repoRoot: "/api", repoName: "api" }],
        200,
      ),
    ).toContain("web (+1 more): gh: rate limited");
  });

  it("says how many are open where a repo's list was cut at its cap", async () => {
    const header = async (
      rows: number,
      opts: Parameters<typeof mount>[1] = {},
    ) => {
      const fact = <T,>(value: T) => ({ value, updatedAt: 1, stale: false });
      const harness = await mountWithErrors(
        [],
        {
          repo: null,
          facts: {
            headerPR: true,
            repos: [
              {
                repoRoot: "/repo",
                repoName: "repo",
                counts: fact({ prs: 75, issues: 2 }),
              },
              {
                repoRoot: "/web",
                repoName: "web",
                counts: fact({ prs: 5, issues: 0 }),
              },
            ],
          },
          ...opts,
        },
        Array.from({ length: rows }, (_, i) => openPR({ number: i + 1 })),
      );
      const line = (await harness.frame()).match(/repo (\([^)]*\))/)?.[1];
      setup!.renderer.destroy();
      fetchSpy!.mockRestore();
      return line;
    };
    expect(await header(50)).toBe("(50 of 75)");
    // Under the cap the list is whole, whatever the polled count says.
    expect(await header(49)).toBe("(49)");
    // No count yet, so nothing to say.
    expect(await header(50, { facts: undefined })).toBe("(50)");
    // Narrowed, a cut list still counts its own repo; a whole one counts all.
    expect(await header(50, { repo: "/repo" })).toBe("(50 of 75)");
    expect(await header(49, { repo: "/repo" })).toBe("(49 of 82)");
    // A search counts its matches, not what is open.
    expect(await header(50, { initialFilter: "#7" })).toBe("(1)");
  });

  it("says once, by name, that the narrowed repo has no GitHub remote", async () => {
    for (const width of [120, 80, 40]) {
      const harness = await mountWithErrors(
        [local],
        { repo: "/notes", width },
        [],
      );
      const frame = await harness.frame();
      expect(frame.split("notes has no GitHub remote")).toHaveLength(2);
      expect(frame.match(/remote/g)).toHaveLength(1);
      expect(frame).not.toContain("Unavailable");
      expect(frame).toContain("s all repos");
      setup!.renderer.destroy();
      fetchSpy!.mockRestore();
    }
  });

  /** A `github.exclude` repo's entry in `errors`. */
  const excluded = {
    repoRoot: "/gitlab-api",
    repoName: "gitlab-api",
    error: "Excluded by github.exclude",
    excluded: true as const,
  };

  it("draws the same view with or without a repo in github.exclude", async () => {
    const without = await (await mountWithErrors([], { repo: null })).frame();
    setup!.renderer.destroy();
    fetchSpy!.mockRestore();
    const beside = await (
      await mountWithErrors([excluded], { repo: null })
    ).frame();
    expect(beside).toContain("#156 park the renderer while hidden");
    expect(beside).toBe(without);
  });

  it("shows a real failure listed after a repo in github.exclude", async () => {
    const harness = await mountWithErrors([excluded, failing], {
      repo: null,
      width: 120,
    });
    const frame = await harness.frame();
    expect(frame).toContain("gh: rate limited");
    expect(frame).not.toContain("Excluded by");
  });

  it("says once, by name, that the narrowed repo is excluded", async () => {
    for (const width of [120, 80, 40]) {
      const harness = await mountWithErrors(
        [excluded],
        { repo: "/gitlab-api", width },
        [],
      );
      const frame = await harness.frame();
      expect(frame.split("is excluded by github.exclude")).toHaveLength(2);
      expect(frame).toContain("gitlab-api");
      expect(frame).not.toContain("Unavailable");
      expect(frame).toContain("s all repos");
      setup!.renderer.destroy();
      fetchSpy!.mockRestore();
    }
  });

  it("follows an edit to github.exclude while it is open", async () => {
    const factsOf = (...out: string[]): SourcePickerProps["facts"] => ({
      headerPR: true,
      repos: ["/repo", "/web"].map((repoRoot) => ({
        repoRoot,
        repoName: repoRoot.slice(1),
        ...(out.includes(repoRoot)
          ? { excluded: { value: true as const, updatedAt: 1, stale: false } }
          : {}),
      })),
    });
    const [facts, setFacts] = createSignal(factsOf());
    /** What the daemon would answer for `/web` when asked now. */
    let webExcluded = false;
    let reads = 0;
    let held: Promise<void> | undefined;
    const answer = <T,>(rows: T) =>
      json({
        repos: [
          { repoRoot: "/repo", repoName: "repo", ...rows },
          ...(webExcluded
            ? []
            : [{ repoRoot: "/web", repoName: "web", ...rows }]),
        ],
        errors: webExcluded
          ? [{ ...excluded, repoRoot: "/web", repoName: "web" }]
          : [],
      });
    const harness = await mount(
      {
        prs: async () => {
          reads += 1;
          const response = answer({ prs: [openPR()] });
          await held;
          return response;
        },
        issues: async () => {
          const response = answer({ issues: [] });
          await held;
          return response;
        },
        worktrees: async () => json({ repos: [] }),
      },
      {
        repo: null,
        get facts() {
          return facts();
        },
      },
    );
    const rows = async () =>
      (await harness.frame()).split("#156 park the renderer").length - 1;
    expect(await rows()).toBe(2);

    // Its rows go on the next poll, with nothing asked again.
    setFacts(factsOf("/web"));
    expect(await rows()).toBe(1);
    expect(reads).toBe(1);

    // Undone, the rows it already had are simply back.
    setFacts(factsOf());
    expect(await rows()).toBe(2);
    expect(reads).toBe(1);

    // Undone after a refresh that left it out, it has to be asked.
    setFacts(factsOf("/web"));
    webExcluded = true;
    harness.keys.pressKey("R");
    expect(await rows()).toBe(1);
    expect(reads).toBe(2);
    webExcluded = false;
    setFacts(factsOf());
    await harness.frame();
    expect(await rows()).toBe(2);
    expect(reads).toBe(3);

    // Undone while a list that left it out is still on its way.
    setFacts(factsOf("/web"));
    webExcluded = true;
    let release!: () => void;
    held = new Promise<void>((done) => {
      release = done;
    });
    harness.keys.pressKey("R");
    await harness.frame();
    expect(reads).toBe(4);
    held = undefined;
    webExcluded = false;
    setFacts(factsOf());
    release();
    await harness.frame();
    expect(await rows()).toBe(2);
    expect(reads).toBe(5);
  });

  it("moves the cursor off a repo header that github.exclude just hid", async () => {
    const factsOf = (webExcluded: boolean): SourcePickerProps["facts"] => ({
      headerPR: true,
      repos: [
        {
          repoRoot: "/web",
          repoName: "web",
          ...(webExcluded
            ? { excluded: { value: true, updatedAt: 1, stale: false } }
            : {}),
        },
      ],
    });
    const [facts, setFacts] = createSignal(factsOf(false));
    const scopes: (string | null)[] = [];
    const harness = await mount(
      {
        prs: async () =>
          json({
            repos: [
              { repoRoot: "/repo", repoName: "repo", prs: [openPR()] },
              { repoRoot: "/web", repoName: "web", prs: [openPR()] },
            ],
            errors: [],
          }),
        issues: async () => json({ repos: [], errors: [] }),
        worktrees: async () => json({ repos: [] }),
      },
      {
        repo: null,
        initialCursor: "repo:/web",
        get facts() {
          return facts();
        },
        actions: { onScope: (scope) => scopes.push(scope) },
      },
    );
    await harness.frame();
    setFacts(factsOf(true));
    await harness.frame();
    // `s` narrows to the repo the cursor is on.
    harness.keys.pressKey("s");
    await harness.frame();
    expect(scopes).toEqual(["/repo"]);
  });

  it("marks a PR whose head a worktree holds, by SHA", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      worktrees: [worktreeRow({ name: "parking", tip: "sha-156" })],
    });
    expect(await harness.frame()).toContain("→ parking");
  });

  it("marks an issue whose worktree a previous spawn cut", async () => {
    const harness = await mountSettled({
      issues: [openIssue()],
      worktrees: [
        worktreeRow({
          name: "issue-144-notifications",
          branch: "issue-144-notifications",
        }),
      ],
    });
    expect(await harness.frame()).toContain("→ issue-144");
  });

  it("renders detached legacy issue worktrees by their directory name", async () => {
    const harness = await mountSettled({
      issues: [openIssue()],
      worktrees: [
        worktreeRow({
          name: "issue-144-legacy",
          branch: null,
          detached: true,
        }),
      ],
    });
    expect(await harness.frame()).toContain("→ issue-144-legacy");
  });

  it("does not let a non-null branch defer to a matching issue directory", async () => {
    const harness = await mountSettled({
      issues: [openIssue()],
      worktrees: [
        worktreeRow({
          name: "issue-144-legacy",
          branch: "feature/unrelated",
        }),
      ],
    });
    expect(await harness.frame()).not.toContain("→ issue-144-legacy");
  });
});

describe("SourcePicker keys", () => {
  it("says what o and y did, or that they could not", async () => {
    const done = await mountSettled({ prs: [openPR()] });
    await done.keys.pressKey("o");
    expect(await done.frame()).toContain("opened https://");
    await done.keys.pressKey("y");
    expect(await done.frame()).toContain("copied https://");
    setup?.renderer.destroy();
    setup = undefined;

    const failed = await mountSettled({
      prs: [openPR()],
      openResult: false,
      copyResult: false,
    });
    await failed.keys.pressKey("o");
    expect(await failed.frame()).toContain("no browser opener here");
    await failed.keys.pressKey("y");
    expect(await failed.frame()).toContain("copy needs OSC 52 or pbcopy");
  });

  it("moves the cursor with j and k", async () => {
    const harness = await mountSettled({
      prs: [openPR(), openPR({ number: 155, title: "second" })],
      issues: [],
    });

    // The cursor row carries a background, which a char frame cannot show.
    const backgroundOf = (needle: string): number[] => {
      for (const line of harness.spans().lines) {
        const span: CapturedSpan | undefined = line.spans.find((s) =>
          s.text.includes(needle),
        );
        if (span) return span.bg.toInts();
      }
      throw new Error(`no span carrying "${needle}"`);
    };
    const cursorBg = backgroundOf("#156");
    const restBg = backgroundOf("#155");
    expect(cursorBg).not.toEqual(restBg);

    harness.keys.pressKey("j");
    await harness.frame();

    // The highlight MOVED with the cursor, rather than a second row lighting
    // up beside the first.
    expect(backgroundOf("#155")).toEqual(cursorBg);
    expect(backgroundOf("#156")).toEqual(restBg);
  });

  it("clamps rather than wrapping at both ends", async () => {
    const harness = await mountSettled({ prs: [openPR()], issues: [] });
    harness.keys.pressKey("k");
    harness.keys.pressKey("k");
    harness.keys.pressKey("j");
    harness.keys.pressKey("j");
    await harness.frame();
    // Nothing to assert but that it did not throw and the row is still there:
    // one row means every movement is a clamp.
    expect(await harness.frame()).toContain("#156");
  });

  it("starts a PR on enter, carrying the cursor and the filter back", async () => {
    const harness = await mountSettled({ prs: [openPR()], issues: [] });
    harness.keys.pressEnter();
    await harness.frame();

    expect(harness.picked.prs).toHaveLength(1);
    expect(harness.picked.prs[0]?.number).toBe(156);
    expect(harness.picked.prs[0]?.cursor).toContain("156");
  });

  it("starts an issue on enter", async () => {
    const harness = await mountSettled({ prs: [], issues: [openIssue()] });
    harness.keys.pressEnter();
    await harness.frame();

    expect(harness.picked.issues[0]?.number).toBe(144);
    expect(harness.picked.prs).toHaveLength(0);
  });

  /**
   * A source already checked out here is not a spawn question at all: it is
   * the worktree that holds it, and this surface obeys the same one-agent-per-
   * worktree rule the panel does.
   */
  it("opens the worktree instead of spawning when one already holds the row", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      worktrees: [
        worktreeRow({
          name: "parking",
          tip: "sha-156",
          path: "/repo/wt/parking",
        }),
      ],
    });
    harness.keys.pressEnter();
    await harness.frame();

    expect(harness.picked.worktrees[0]?.path).toBe("/repo/wt/parking");
    expect(harness.picked.prs).toHaveLength(0);
  });

  /**
   * The first-read gate only blocks Enter before `/worktrees` answers. A
   * checkout that appears WHILE the picker sits open is invisible on the
   * snapshot Enter used to trust, and spawn would number `issue-<n>-<slug>-2`.
   * Re-reading on Enter is what keeps "already checked out → open it".
   */
  it("opens a checkout that appeared while the picker sat open", async () => {
    let listed: WorktreeRow[] = [];
    const harness = await mount({
      prs: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", prs: [] }],
          errors: [],
        } satisfies PRListResponse),
      issues: async () =>
        json({
          repos: [
            { repoRoot: "/repo", repoName: "repo", issues: [openIssue()] },
          ],
          errors: [],
        } satisfies IssueListResponse),
      worktrees: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: listed }],
        } satisfies WorktreeListResponse),
    });
    expect(await harness.frame()).toContain("#144");
    expect(await harness.frame()).not.toContain("checked out");

    listed = [
      worktreeRow({
        name: "issue-144-notifications",
        branch: "issue-144-notifications",
        path: "/repo/wt/issue-144",
      }),
      worktreeRow({
        name: "nested-child",
        path: "/repo/wt/issue-144/custom/nested-child",
      }),
    ];
    harness.keys.pressEnter();
    for (let i = 0; i < 15; i++) {
      if (
        harness.picked.worktrees.length > 0 ||
        harness.picked.issues.length > 0
      )
        break;
      await harness.frame();
    }

    expect(harness.picked.worktrees[0]?.path).toBe("/repo/wt/issue-144");
    expect(harness.picked.worktrees[0]?.sameRepoRegisteredRoots).toEqual([
      "/repo/wt/issue-144",
      "/repo/wt/issue-144/custom/nested-child",
    ]);
    expect(harness.picked.issues).toHaveLength(0);
  });

  it("opens a detached legacy issue checkout by its directory name", async () => {
    const path = "/repo/custom/deep/checkouts/issue-144-legacy";
    const harness = await mountSettled({
      prs: [],
      issues: [openIssue()],
      worktrees: [
        worktreeRow({
          name: "issue-144-legacy",
          branch: null,
          detached: true,
          path,
        }),
      ],
    });
    harness.keys.pressEnter();
    await harness.frame();

    expect(harness.picked.worktrees[0]?.path).toBe(path);
    expect(harness.picked.worktrees[0]?.sameRepoRegisteredRoots).toEqual([
      path,
    ]);
    expect(harness.picked.issues).toHaveLength(0);
  });

  it("spawns an issue when its matching directory has another branch", async () => {
    const harness = await mountSettled({
      prs: [],
      issues: [openIssue()],
      worktrees: [
        worktreeRow({
          name: "issue-144-legacy",
          branch: "feature/unrelated",
        }),
      ],
    });
    harness.keys.pressEnter();
    await harness.frame();

    expect(harness.picked.worktrees).toHaveLength(0);
    expect(harness.picked.issues[0]?.number).toBe(144);
  });

  it("closes on q", async () => {
    const harness = await mountSettled({ prs: [openPR()] });
    harness.keys.pressKey("q");
    await harness.frame();
    expect(harness.picked.closes).toBe(1);
  });

  it("closes on escape too", async () => {
    const harness = await mountSettled({ prs: [openPR()] });
    await harness.escape();
    expect(harness.picked.closes).toBe(1);
  });

  /**
   * The scroll effect has to SUBSCRIBE, which it only does if every signal it
   * depends on is read before the `listBox` guard.
   *
   * `listBox` is a plain ref rather than a signal, and the scrollbox mounts
   * only once rows arrive, so an effect that reads the guard first bails at
   * mount having tracked nothing — and Solid never runs a dependency-less
   * effect again. The list is then unscrollable for the whole life of the
   * picker while `j` goes on moving a cursor nobody can see, and every key
   * that acts, acts on that invisible row. The panel's counterpart carries
   * the same rule in a comment; this asserts it instead.
   */
  it("scrolls the cursor's row into view past the fold", async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      openPR({
        number: 200 + i,
        title: `pr ${200 + i}`,
        headRefOid: `sha-${200 + i}`,
        headRefName: `feat/${200 + i}`,
      }),
    );
    const harness = await mountSettled({
      prs: many,
      issues: [],
      height: 14,
    });
    // The top of the list is what a fresh picker shows.
    expect(await harness.frame()).toContain("#200");

    for (let i = 0; i < 25; i += 1) harness.keys.pressKey("j");
    const frame = await harness.frame();

    // The cursor is on #225, so #225 must be ON SCREEN and the first row
    // must have scrolled off. Asserting both matters: a viewport that never
    // moved still "contains" the cursor row's number if you only look for it
    // at the top of a long list.
    expect(frame).toContain("#225");
    expect(frame).not.toContain("#200");
  });

  /**
   * The same effect, revived with NO keypress: the cancel-return, reopening
   * on a row far down the list.
   *
   * This is what pins `void scrollboxLayout()`. Once a viewport has a size a
   * `cursorKey` change is enough to re-run the effect, so the test above
   * still passes if that read is deleted as unused — this one does not.
   */
  it("scrolls a seeded cursor into view with no keypress", async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      openPR({
        number: 200 + i,
        title: `pr ${200 + i}`,
        headRefOid: `sha-${200 + i}`,
        headRefName: `feat/${200 + i}`,
      }),
    );
    const harness = await mountSettled({
      prs: many,
      issues: [],
      height: 14,
      initialCursor: "pr:/repo#225",
    });

    const frame = await harness.frame();
    expect(frame).toContain("#225");
    expect(frame).not.toContain("#200");
  });

  /**
   * A movement during the hold starts at the TOP of the list.
   *
   * `cursorIndex` answers 0 for the held key it cannot find, so a naive
   * `cursorIndex() + delta` sends the first `j` to the SECOND row — the user
   * sees no highlight, presses `j` to get one, and lands one past where any
   * list starts. A held cursor sits before the list, and the first movement
   * lands on its first row.
   */
  it("lands the first movement of a held cursor on the first row", async () => {
    const harness = await mount(
      {
        prs: async () =>
          json({
            repos: [
              {
                repoRoot: "/repo",
                repoName: "repo",
                prs: [openPR(), openPR({ number: 155, title: "second" })],
              },
            ],
            errors: [],
          } satisfies PRListResponse),
        issues: () => new Promise<Response>(() => {}),
        worktrees: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
          } satisfies WorktreeListResponse),
      },
      { initialCursor: "issue:/repo#144" },
    );
    await harness.frame();
    expect(await harness.frame()).toContain("#156");

    harness.keys.pressKey("j");
    await harness.frame();
    harness.keys.pressEnter();
    await harness.frame();

    expect(harness.picked.prs).toHaveLength(1);
    expect(harness.picked.prs[0]?.number).toBe(156);
  });

  /**
   * Nothing is actionable until the LOCAL read answers.
   *
   * The GitHub reads can land first, and a PR row drawn before `/worktrees`
   * has answered cannot know it is already checked out — Enter on it would
   * cut a second worktree beside the one that holds it, which is the exact
   * duplicate the one-agent-per-worktree rule exists to prevent.
   */
  it("keeps rows inert until the worktree list answers", async () => {
    let releaseWorktrees: (() => void) | undefined;
    const worktreesArrived = new Promise<void>((resolve) => {
      releaseWorktrees = resolve;
    });
    const harness = await mount({
      prs: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
          errors: [],
        } satisfies PRListResponse),
      issues: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", issues: [] }],
          errors: [],
        } satisfies IssueListResponse),
      worktrees: async () => {
        await worktreesArrived;
        return json({
          repos: [
            {
              repoRoot: "/repo",
              repoName: "repo",
              worktrees: [
                worktreeRow({
                  name: "parking",
                  tip: "sha-156",
                  path: "/repo/wt/parking",
                }),
              ],
            },
          ],
        } satisfies WorktreeListResponse);
      },
    });

    // The PR answer has landed and the local list has not: no row is drawn,
    // and Enter starts nothing.
    expect(await harness.frame()).not.toContain("#156");
    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.prs).toHaveLength(0);
    expect(harness.picked.worktrees).toHaveLength(0);

    releaseWorktrees?.();
    await harness.frame();
    await harness.frame();

    // Once it answers, the row knows a worktree already holds this head, so
    // Enter goes THERE rather than spawning a duplicate.
    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.worktrees[0]?.path).toBe("/repo/wt/parking");
    expect(harness.picked.prs).toHaveLength(0);
  });

  it("does nothing on enter with no row under the cursor", async () => {
    const harness = await mountSettled({ prs: [], issues: [] });
    harness.keys.pressEnter();
    await harness.frame();

    expect(harness.picked.prs).toHaveLength(0);
    expect(harness.picked.issues).toHaveLength(0);
    expect(harness.picked.worktrees).toHaveLength(0);
  });
});

describe("SourcePicker's first cursor", () => {
  /** Issues answered, PRs held until `release`; other repos' rows included. */
  async function issuesFirst(
    prs: () => Response,
    opts: Parameters<typeof mount>[1] = {},
  ) {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const at = (name: string) => ({ repoRoot: `/${name}`, repoName: name });
    const harness = await mount(
      {
        prs: async () => {
          await gate;
          return prs();
        },
        issues: async () =>
          json({
            repos: [
              {
                ...at("repo"),
                issues: [
                  openIssue(),
                  openIssue({ number: 145 }),
                  openIssue({ number: 146, title: "parking lot" }),
                ],
              },
            ],
            errors: [],
          } satisfies IssueListResponse),
        worktrees: async () =>
          json({
            repos: [{ ...at("repo"), worktrees: [] }],
          } satisfies WorktreeListResponse),
      },
      opts,
    );
    await harness.frame();
    expect(await harness.frame()).toContain("#144");
    return {
      ...harness,
      /** Let the PRs in, then press Enter on whatever the cursor is on. */
      async enterAfterPRs() {
        release();
        await harness.frame();
        await harness.frame();
        harness.keys.pressEnter();
        await harness.frame();
        return [
          ...harness.picked.prs.map((p) => p.cursor),
          ...harness.picked.issues.map((i) => i.cursor),
        ];
      },
    };
  }
  const prsIn = (name: string) => () =>
    json({
      repos: [{ repoRoot: `/${name}`, repoName: name, prs: [openPR()] }],
      errors: [],
    } satisfies PRListResponse);

  it("is the first PR even when issues answer first", async () => {
    const h = await issuesFirst(prsIn("repo"));
    expect(await h.enterAfterPRs()).toEqual(["pr:/repo#156"]);
  });

  it("is the first PR even below a repo with only issues", async () => {
    const h = await issuesFirst(prsIn("zoo"), { repo: null });
    expect(await h.enterAfterPRs()).toEqual(["pr:/zoo#156"]);
  });

  it("stays where the user moved it before the PRs answered", async () => {
    const h = await issuesFirst(prsIn("repo"));
    h.keys.pressKey("j");
    await h.frame();
    expect(await h.enterAfterPRs()).toEqual(["issue:/repo#145"]);
  });

  it("stays on the issue the user clicked, already under it", async () => {
    const h = await issuesFirst(prsIn("repo"));
    const lines = (await h.frame()).split("\n");
    await h.mouse.click(
      10,
      lines.findIndex((l) => l.includes("#144")),
    );
    expect(await h.enterAfterPRs()).toEqual(["issue:/repo#144"]);
  });

  it("stays on the issue a search narrowed to", async () => {
    // The last key typed is what drops #144, and the PR matches too.
    const h = await issuesFirst(prsIn("repo"));
    h.keys.pressKey("/");
    await h.frame();
    await h.keys.typeText("pa");
    await h.frame();
    expect(await h.enterAfterPRs()).toEqual(["issue:/repo#146"]);
  });

  it("stays on the issue a pasted search still matches", async () => {
    // Opens with the filter up, so no key follows the seed, only the paste.
    const h = await issuesFirst(prsIn("repo"), { initialFilter: " " });
    await h.keys.pasteBracketedText("n");
    await h.frame();
    expect(await h.enterAfterPRs()).toEqual(["issue:/repo#144"]);
  });

  it("stays on the first issue when there are no PRs", async () => {
    const h = await issuesFirst(() => json({ repos: [], errors: [] }));
    expect(await h.enterAfterPRs()).toEqual(["issue:/repo#144"]);
  });
});

describe("SourcePicker filter", () => {
  // Behind a dialog the filter is still drawn, and OpenTUI focuses whatever a
  // left click lands on: typing meant for the dialog's field would edit the
  // hidden filter instead.
  it("keeps a dialog's focus when the disabled filter is clicked", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [],
      initialFilter: "park",
      enabled: false,
      dialogInput: true,
    });
    const focused = () =>
      (
        setup!.renderer as unknown as {
          currentFocusedRenderable?: { id?: string } | null;
        }
      ).currentFocusedRenderable?.id;
    expect(focused()).toBe("dialog-field");
    const row = (await harness.frame())
      .split("\n")
      .findIndex((line) => line.includes("/ park"));
    expect(row).toBeGreaterThanOrEqual(0);
    await harness.mouse.click(10, row);
    await harness.frame();
    expect(focused()).toBe("dialog-field");
    await harness.keys.typeText("zz");
    expect(await harness.frame()).not.toContain("/ parkzz");
  });

  it("narrows to what was typed, across both kinds at once", async () => {
    const harness = await mountSettled({
      prs: [openPR({ title: "auto-detect nested tmux" })],
      issues: [
        openIssue({ title: "Notifications swallowed in nested tmux" }),
        openIssue({ number: 12, title: "unrelated", author: "someone" }),
      ],
      initialFilter: "nested",
    });
    const frame = await harness.frame();

    // One typed word reaching both kinds is the whole argument for one list
    // over two tabs.
    expect(frame).toContain("#156");
    expect(frame).toContain("#144");
    expect(frame).not.toContain("#12 unrelated");
  });

  it("restates each section's count for what the filter left", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [openIssue()],
      initialFilter: "swallowed",
    });
    const frame = await harness.frame();

    // A repo whose rows all failed to match keeps its headers and says zero,
    // which is the answer to "is it in this one".
    expect(frame).not.toContain("#156");
    expect(frame).toContain("#144");
  });

  it("says nothing matches rather than drawing an empty list", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [openIssue()],
      initialFilter: "kubernetes",
    });
    expect(await harness.frame()).toContain('Nothing matches "kubernetes"');
  });

  /**
   * The row is the session picker's search row, down to being absent until
   * `/` is pressed. A permanently-drawn prompt was the first design and the
   * inconsistency was the whole objection to it: one surface asking to be
   * searched while the other waits to be asked.
   */
  it("hands the filter's non-text preview keys to App and keeps the query", async () => {
    const forwarded: string[] = [];
    const harness = await mountSettled({
      prs: [openPR()],
      actions: {
        // App's: it claims the preview keys and nothing in nav mode's way.
        onNavigate: (event) => {
          const preview = event.ctrl || event.meta || event.name === "tab";
          forwarded.push(
            `${event.ctrl ? "C-" : event.meta ? "M-" : ""}${event.name}`,
          );
          if (preview) event.preventDefault();
          return preview;
        },
      },
    });
    harness.keys.pressKey("/");
    await harness.frame();
    forwarded.length = 0;
    await harness.keys.typeText("park");
    expect(await harness.frame()).toContain("/ park");
    // Tab focuses the preview, Ctrl+D/U scroll it and Alt+H/L size it.
    harness.keys.pressTab();
    harness.keys.pressKey("d", { ctrl: true });
    harness.keys.pressKey("u", { ctrl: true });
    harness.keys.pressKey("h", { meta: true });
    await harness.frame();
    expect(forwarded).toEqual(["tab", "C-d", "C-u", "M-h"]);
    // Letters stay the input's, `P` and App's view keys included, and the
    // query survived the trip.
    await harness.keys.typeText("Plh");
    expect(await harness.frame()).toContain("/ parkPlh");
    expect(forwarded).toEqual(["tab", "C-d", "C-u", "M-h"]);
  });

  it("draws no filter row until the filter is entered", async () => {
    const harness = await mountSettled({ prs: [openPR()] });
    expect(await harness.frame()).not.toContain("Filter pull requests");

    harness.keys.pressKey("/");
    expect(await harness.frame()).toContain("Filter pull requests and issues");
  });

  it("hints the nav keys in nav mode and the input keys in filter mode", async () => {
    const harness = await mountSettled({ prs: [openPR()] });
    // The session list's verb for the same key.
    expect(await harness.frame()).toContain("/ search");

    harness.keys.pressKey("/");
    const filtering = await harness.frame();
    // `q` types here, so the hint that names it must go: the surface would
    // otherwise advertise a key that does something else entirely. What
    // replaces it is the session search's own line.
    expect(filtering).toContain("type to search");
    expect(filtering).toContain("esc cancel");
    expect(filtering).not.toContain("q back");
  });

  /**
   * Esc drops the query along with the row that showed it, which is what
   * `exitSearchMode` does for the session picker's search. Keeping the query
   * while hiding the row would leave the list narrowed with nothing on screen
   * saying why.
   */
  it("drops the query when escape leaves the filter, then closes", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [openIssue()],
      initialFilter: "park",
    });
    // A carried query opens in the filter, so the row is there to leave.
    expect(await harness.frame()).not.toContain("#144");

    await harness.escape();
    const frame = await harness.frame();

    expect(frame).not.toContain("Filter pull requests");
    // The whole list is back, both sections restated.
    expect(frame).toContain("#144");
    expect(frame).toContain("#144");
    // And the first Esc did not close the surface.
    expect(harness.picked.closes).toBe(0);

    await harness.escape();
    expect(harness.picked.closes).toBe(1);
  });

  /**
   * A seeded cursor survives its own source answering LAST.
   *
   * The three reads are independent and the re-seed effect cannot tell "this
   * row is gone" from "this row has not arrived yet". If it clobbers a seeded
   * issue key the moment the PR list lands, the damage is permanent: the
   * cursor now names a row that DOES exist, so when the issue list finally
   * arrives the guard finds the key present and returns. The row comes back
   * and the cursor does not — and Enter starts work on the wrong source.
   */
  it("holds a seeded cursor while its own source is still in flight", async () => {
    let releaseIssues: (() => void) | undefined;
    const issuesArrived = new Promise<void>((resolve) => {
      releaseIssues = resolve;
    });
    const harness = await mount(
      {
        prs: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
            errors: [],
          } satisfies PRListResponse),
        issues: async () => {
          await issuesArrived;
          return json({
            repos: [
              {
                repoRoot: "/repo",
                repoName: "repo",
                issues: [openIssue()],
              },
            ],
            errors: [],
          } satisfies IssueListResponse);
        },
        worktrees: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
          } satisfies WorktreeListResponse),
      },
      { initialCursor: "issue:/repo#144" },
    );

    // The PR list has landed and the issue list has not. The seeded issue row
    // does not exist yet, and the PR row does.
    await harness.frame();
    expect(await harness.frame()).toContain("#156");

    releaseIssues?.();
    await harness.frame();
    await harness.frame();

    // Enter must reach the ISSUE the cursor was seeded on, not the PR that
    // happened to answer first.
    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.prs).toHaveLength(0);
    expect(harness.picked.issues).toHaveLength(1);
    expect(harness.picked.issues[0]?.number).toBe(144);
  });

  /**
   * Enter is INERT while the cursor is held, not merely aimed elsewhere.
   *
   * The hold keeps `cursorKey` naming a row the list does not have yet, and
   * `cursorIndex` answers 0 for a key it cannot find — so without a guard the
   * held state highlights nothing while Enter fires on the first row. That is
   * strictly worse than the clobber the hold replaced, which at least showed
   * the user which row Enter was about to take.
   */
  it("does nothing on enter while the cursor is held for a pending source", async () => {
    let releaseIssues: (() => void) | undefined;
    const issuesArrived = new Promise<void>((resolve) => {
      releaseIssues = resolve;
    });
    const harness = await mount(
      {
        prs: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
            errors: [],
          } satisfies PRListResponse),
        issues: async () => {
          await issuesArrived;
          return json({
            repos: [{ repoRoot: "/repo", repoName: "repo", issues: [] }],
            errors: [],
          } satisfies IssueListResponse);
        },
        worktrees: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
          } satisfies WorktreeListResponse),
      },
      { initialCursor: "issue:/repo#144" },
    );

    // The PR has landed and the issue read has not: the seeded row does not
    // exist, and the only row that does is one the user never aimed at.
    await harness.frame();
    expect(await harness.frame()).toContain("#156");

    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.prs).toHaveLength(0);
    expect(harness.picked.issues).toHaveLength(0);
    expect(harness.picked.worktrees).toHaveLength(0);

    releaseIssues?.();
  });

  /**
   * The hold yields to the user's own typing.
   *
   * A hold that only asked "has the source answered" would keep Enter dead
   * for up to `SOURCE_TIMEOUT_MS` while the user narrows toward a row they
   * can SEE: the filter leaves a visible match, nothing highlights it, and
   * the key does nothing. An edited filter is the proof the user has moved
   * on from the seeded row, so it releases the hold.
   */
  it("releases the hold when the user edits the filter", async () => {
    const harness = await mount(
      {
        prs: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
            errors: [],
          } satisfies PRListResponse),
        issues: () => new Promise<Response>(() => {}),
        worktrees: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
          } satisfies WorktreeListResponse),
      },
      { initialCursor: "issue:/repo#144" },
    );
    await harness.frame();

    harness.keys.pressKey("/");
    await harness.frame();
    for (const ch of "park") harness.keys.pressKey(ch);
    await harness.frame();

    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.prs).toHaveLength(1);
    expect(harness.picked.prs[0]?.number).toBe(156);
  });

  /**
   * ...but a filter that arrived WITH the cursor is not an edit.
   *
   * The cancel-return seeds both at once, and its sources reload from null,
   * so this is exactly the state the hold exists for. "Filter is non-empty"
   * as the release condition would re-seed the cursor onto whatever the
   * carried query leaves standing — here the PR — and Enter would start work
   * on a source the user never picked.
   */
  it("keeps the hold on a reopen that seeds the filter and the cursor together", async () => {
    let releaseIssues: (() => void) | undefined;
    const issuesArrived = new Promise<void>((resolve) => {
      releaseIssues = resolve;
    });
    const harness = await mount(
      {
        prs: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
            errors: [],
          } satisfies PRListResponse),
        issues: async () => {
          await issuesArrived;
          return json({
            repos: [
              { repoRoot: "/repo", repoName: "repo", issues: [openIssue()] },
            ],
            errors: [],
          } satisfies IssueListResponse);
        },
        worktrees: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
          } satisfies WorktreeListResponse),
      },
      // "e" matches the PR and the issue alike, so a wrongly released cursor
      // has a row to land on — the discriminating half of this test.
      { initialCursor: "issue:/repo#144", initialFilter: "e" },
    );
    await harness.frame();
    expect(await harness.frame()).toContain("#156");

    // Held: the seeded row's source has not answered and the filter is
    // untouched, so Enter is inert rather than aimed at the PR.
    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.prs).toHaveLength(0);
    expect(harness.picked.issues).toHaveLength(0);

    releaseIssues?.();
    await harness.frame();
    await harness.frame();

    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.issues).toHaveLength(1);
    expect(harness.picked.issues[0]?.number).toBe(144);
  });

  /**
   * Esc is not an edit.
   *
   * Esc in filter mode clears the query, and a release condition that
   * compared filter VALUES would read that clear as "the user moved on" for
   * the rest of the component's life — the seeded cursor gets re-seeded away
   * while its source is still pending, and Enter then starts the wrong row.
   * Dropping the query says nothing about the held row.
   */
  it("keeps the hold when escape clears a seeded filter", async () => {
    let releaseIssues: (() => void) | undefined;
    const issuesArrived = new Promise<void>((resolve) => {
      releaseIssues = resolve;
    });
    const harness = await mount(
      {
        prs: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
            errors: [],
          } satisfies PRListResponse),
        issues: async () => {
          await issuesArrived;
          return json({
            repos: [
              { repoRoot: "/repo", repoName: "repo", issues: [openIssue()] },
            ],
            errors: [],
          } satisfies IssueListResponse);
        },
        worktrees: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
          } satisfies WorktreeListResponse),
      },
      { initialCursor: "issue:/repo#144", initialFilter: "e" },
    );
    await harness.frame();

    // Esc while the seeded row's source is still pending: the query goes,
    // the hold stays.
    await harness.escape();

    releaseIssues?.();
    await harness.frame();
    await harness.frame();

    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.issues).toHaveLength(1);
    expect(harness.picked.issues[0]?.number).toBe(144);
    expect(harness.picked.prs).toHaveLength(0);
  });

  /**
   * ...and the hold re-engages on a refresh after that Esc.
   *
   * `r` reloads the sources from null, so the seeded row vanishes again. A
   * released-by-value-comparison hold would already be gone (the cleared
   * query never reads as the seed again) and the re-seed effect would clobber
   * the cursor onto whatever answered first.
   */
  it("still holds through a refresh after escape cleared the filter", async () => {
    const releases: (() => void)[] = [];
    const gates: Promise<void>[] = [
      new Promise<void>((resolve) => releases.push(resolve)),
      new Promise<void>((resolve) => releases.push(resolve)),
    ];
    let issueCalls = 0;
    const harness = await mount(
      {
        prs: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
            errors: [],
          } satisfies PRListResponse),
        issues: async () => {
          await gates[issueCalls++];
          return json({
            repos: [
              { repoRoot: "/repo", repoName: "repo", issues: [openIssue()] },
            ],
            errors: [],
          } satisfies IssueListResponse);
        },
        worktrees: async () =>
          json({
            repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
          } satisfies WorktreeListResponse),
      },
      { initialCursor: "issue:/repo#144", initialFilter: "e" },
    );
    await harness.frame();

    await harness.escape();
    releases[0]?.();
    await harness.frame();
    await harness.frame();

    // Refresh: the issue read is in flight again, and the cursor's row is
    // gone with it. The hold must come back rather than the PR inheriting
    // the cursor.
    harness.keys.pressKey("R");
    await harness.frame();
    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.prs).toHaveLength(0);
    expect(harness.picked.issues).toHaveLength(0);

    releases[1]?.();
    await harness.frame();
    await harness.frame();

    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.issues).toHaveLength(1);
    expect(harness.picked.issues[0]?.number).toBe(144);
  });

  /**
   * Esc re-arms the hold, not just preserves it.
   *
   * A one-way released-forever flag overshoots: type anything, Esc, and the
   * component would never hold again — a later `r` refresh nulls both
   * sources and the re-seed clobbers the cursor onto whichever answers
   * first. After Esc drops the query the state is indistinguishable from
   * fresh nav, so the refresh-hold must be back.
   */
  it("re-arms the refresh hold after escape drops a typed query", async () => {
    const releases: (() => void)[] = [];
    const gates: Promise<void>[] = [
      Promise.resolve(),
      new Promise<void>((resolve) => releases.push(resolve)),
    ];
    let issueCalls = 0;
    const harness = await mount({
      prs: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", prs: [openPR()] }],
          errors: [],
        } satisfies PRListResponse),
      issues: async () => {
        await gates[issueCalls++];
        return json({
          repos: [
            { repoRoot: "/repo", repoName: "repo", issues: [openIssue()] },
          ],
          errors: [],
        } satisfies IssueListResponse);
      },
      worktrees: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
        } satisfies WorktreeListResponse),
    });
    await harness.frame();

    // A real edit, then Esc drops it: back to plain nav.
    harness.keys.pressKey("/");
    await harness.frame();
    harness.keys.pressKey("e");
    await harness.frame();
    await harness.escape();

    // Down to the issue row, then refresh: the issue read is in flight again
    // and its row is gone, so the hold must be back rather than the cursor
    // landing on the PR that answered first.
    harness.keys.pressKey("j");
    await harness.frame();
    harness.keys.pressKey("R");
    await harness.frame();
    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.prs).toHaveLength(0);
    expect(harness.picked.issues).toHaveLength(0);

    releases[0]?.();
    await harness.frame();
    await harness.frame();

    harness.keys.pressEnter();
    await harness.frame();
    expect(harness.picked.issues).toHaveLength(1);
    expect(harness.picked.issues[0]?.number).toBe(144);
    expect(harness.picked.prs).toHaveLength(0);
  });

  it("re-seeds the cursor onto a row the filter left standing", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [openIssue()],
      // The cursor names a row this query removes.
      initialCursor: "pr:/repo#156",
      initialFilter: "swallowed",
    });
    harness.keys.pressEnter();
    await harness.frame();

    // Falling to the first surviving row is what makes typing feel like
    // narrowing rather than losing your place.
    expect(harness.picked.issues[0]?.number).toBe(144);
    expect(harness.picked.prs).toHaveLength(0);
  });
});

describe("SourcePicker scrollbar thumb", () => {
  const prs = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      openPR({ number: 100 + i, headRefOid: `sha-${i}` }),
    );
  const issues = (n: number) =>
    Array.from({ length: n }, (_, i) => openIssue({ number: 500 + i }));

  /** Two passes: one lays out and fires the resize listeners, one draws. */
  async function thumbFrame(harness: { frame: () => Promise<string> }) {
    await harness.frame();
    const frame = await harness.frame();
    const [box] = findScrollBoxes(setup!.renderer);
    return { frame, box: box! };
  }

  it("sizes the thumb to the list on first render", async () => {
    const harness = await mountSettled({ prs: prs(25) });
    const f = await thumbFrame(harness);
    expectContentSizedThumb(f.frame, f.box);
  });

  it("follows the list as a late source grows it past the viewport", async () => {
    const late = Promise.withResolvers<Response>();
    const harness = await mount({
      prs: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", prs: prs(1) }],
          errors: [],
        } satisfies PRListResponse),
      issues: () => late.promise,
      worktrees: async () =>
        json({
          repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
        } satisfies WorktreeListResponse),
    });
    let f = await thumbFrame(harness);
    expect(f.frame).toContain("#100");
    expect(scrollbarThumb(f.frame, f.box).expected).toBe(0);
    late.resolve(
      json({
        repos: [{ repoRoot: "/repo", repoName: "repo", issues: issues(40) }],
        errors: [],
      } satisfies IssueListResponse),
    );
    f = await thumbFrame(harness);
    expect(f.frame).toContain("#500");
    expectContentSizedThumb(f.frame, f.box);
  });

  it("re-sizes across a resize round trip", async () => {
    const harness = await mountSettled({ prs: prs(25), height: 60 });
    let f = await thumbFrame(harness);
    expect(scrollbarThumb(f.frame, f.box).expected).toBe(0);
    setup!.resize(90, 24);
    f = await thumbFrame(harness);
    const small = expectContentSizedThumb(f.frame, f.box);
    setup!.resize(90, 60);
    f = await thumbFrame(harness);
    expect(scrollbarThumb(f.frame, f.box)).toEqual({ drawn: 0, expected: 0 });
    setup!.resize(90, 24);
    f = await thumbFrame(harness);
    expect(expectContentSizedThumb(f.frame, f.box)).toBe(small);
  });
});

describe("sourcePickerLayout", () => {
  const repos = (opts: { prs: OpenPR[]; issues: OpenIssue[] }) =>
    buildSourceRepos({
      prs: {
        repos: [{ repoRoot: "/repo", repoName: "repo", prs: opts.prs }],
        errors: [],
      },
      prError: null,
      issues: {
        repos: [{ repoRoot: "/repo", repoName: "repo", issues: opts.issues }],
        errors: [],
      },
      issueError: null,
      worktrees: {
        repos: [{ repoRoot: "/repo", repoName: "repo", worktrees: [] }],
      },
      home: null,
    });

  /**
   * The headers are LINES the cursor never stops on, but they are lines the
   * layout must COUNT: a scroll target computed without them puts every row
   * below one at a position the arithmetic disagrees with, which is the drift
   * the Worktrees panel already paid for over its removable divider.
   */
  it("counts the section headers the cursor cannot land on", () => {
    const built = repos({ prs: [openPR()], issues: [openIssue()] });
    const layout = sourcePickerLayout(built, (row) => sourceRowHeight(row), {
      repoHeaders: false,
    });

    // PRs and issues share one list, with compact metadata on the same line.
    expect(layout.get("pr:/repo#156")).toEqual({ line: 0, height: 1 });
    expect(layout.get("issue:/repo#144")).toEqual({ line: 1, height: 1 });
  });

  it("counts a repo header too, where one is drawn", () => {
    const built = repos({ prs: [openPR()], issues: [] });
    const withHeader = sourcePickerLayout(
      built,
      (row) => sourceRowHeight(row),
      { repoHeaders: true },
    );
    expect(withHeader.get("pr:/repo#156")?.line).toBe(1);
  });

  it("places a one-line row as one line", () => {
    // An issue with no author and no labels has nothing to say on a second
    // line, so it does not draw one.
    const built = repos({
      prs: [],
      issues: [openIssue({ author: null, labels: [] })],
    });
    const layout = sourcePickerLayout(built, (row) => sourceRowHeight(row), {
      repoHeaders: false,
    });
    expect(layout.get("issue:/repo#144")).toEqual({ line: 0, height: 1 });
  });
});

describe("Start key convergence", () => {
  it("marks in the index column and kills attached sessions, never the source", async () => {
    const killed: string[][] = [];
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [openIssue()],
      worktrees: [
        worktreeRow({
          tip: "sha-156",
          sessions: [
            {
              id: "s1",
              agentType: "gemini",
              status: "idle",
              tmuxPane: "%1",
              tmuxTarget: "test:1.0",
              pid: 1,
            },
          ],
        }),
      ],
      actions: { onKill: (ids) => killed.push(ids) },
    });
    harness.keys.pressKey(" ");
    expect(await harness.frame()).toContain("▎✓ ●");
    const mark = harness
      .spans()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text.includes("✓"))!;
    expect(mark.fg.toInts()).toEqual(RGBA.fromHex(theme.text).toInts());
    expect(mark.attributes & TextAttributes.BOLD).toBeTruthy();
    harness.keys.pressKey("j");
    harness.keys.pressKey("x");
    await harness.frame();
    expect(killed).toEqual([["s1"]]);
    harness.keys.pressKey("A", { shift: true });
    harness.keys.pressKey("x");
    expect(await harness.frame()).toContain("No attached sessions");
    expect(killed).toHaveLength(1);
  });
  it("uses d for working-tree review, D for branch review and r for restart", async () => {
    const reviews: boolean[] = [];
    const restarts: string[] = [];
    const harness = await mountSettled({
      prs: [openPR()],
      worktrees: [
        worktreeRow({
          tip: "sha-156",
          sessions: [
            {
              id: "s1",
              agentType: "gemini",
              status: "idle",
              tmuxPane: "%1",
              tmuxTarget: "test:1.0",
              pid: 1,
            },
          ],
        }),
      ],
      actions: {
        onReview: (target) => reviews.push(target.branch),
        onRestart: (id) => restarts.push(id),
      },
    });
    harness.keys.pressKey("d");
    harness.keys.pressKey("D", { shift: true });
    harness.keys.pressKey("r");
    await harness.frame();
    expect(reviews).toEqual([false, true]);
    expect(restarts).toEqual(["s1"]);
  });
  it("lets Enter collapse a header and Space mark its group", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      issues: [openIssue()],
    });
    harness.keys.pressKey("k");
    harness.keys.pressKey(" ");
    expect(
      (await harness.frame()).split("\n").filter((l) => l.includes("✓")),
    ).toHaveLength(2);
    harness.keys.pressEnter();
    expect(await harness.frame()).not.toContain("#156");
    harness.keys.pressKey("z");
    harness.keys.pressKey("r");
    expect(await harness.frame()).toContain("#156");
  });

  for (const fold of [["z", "m"], ["-"]]) {
    it(`brings the cursor out to its repo's header on ${fold.join("")}`, async () => {
      const harness = await mountSettled({
        prs: [openPR()],
        issues: [openIssue()],
      });
      // The cursor seeds onto the first PR row.
      for (const key of fold) harness.keys.pressKey(key);
      const folded = await harness.frame();
      expect(folded).not.toContain("#156");
      // On the header, Enter unfolds it. Left on the hidden row, Enter had
      // no row to act on and the fold stayed shut.
      harness.keys.pressEnter();
      expect(await harness.frame()).toContain("#156");
      expect(harness.picked.prs).toEqual([]);
    });
  }
});

it("keeps the PR number, title and checkout arrow in a compact overlay", async () => {
  const h = await mountSettled({
    width: 30,
    height: 30,
    compact: true,
    prs: [openPR()],
    worktrees: [worktreeRow({ tip: "sha-156" })],
  });
  const line = (await h.frame()).split("\n").find((l) => l.includes("#156"));
  expect(line).toBeDefined();
  // The checkout's name gives way to the title at this width; the arrow,
  // which changes what Enter does, stays.
  expect(line).toContain("#156 park the");
  expect(line).toContain("→");
  expect(line).not.toContain("→ a");
});

it("preserves branch, draft, review, checks and every label at picker width", async () => {
  const h = await mountSettled({
    width: 160,
    prs: [
      openPR({
        headRefName: "feature/metadata",
        isDraft: true,
        reviewDecision: "CHANGES_REQUESTED",
        ciStatus: "failing",
        labels: ["bug", "frontend"],
      }),
    ],
    issues: [openIssue({ labels: ["help wanted", "ux"] })],
  });
  const frame = await h.frame();
  for (const field of [
    "feature/metadata",
    "draft",
    "changes",
    "CI ✗",
    "bug,frontend",
    "help wanted,ux",
    "@epilande",
  ])
    expect(frame).toContain(field);
  const lines = frame.split("\n");
  const title = lines.findIndex((line) => line.includes("#156"));
  expect(lines[title]).toContain("CI ✗");
  expect(lines[title]).toContain("feature/metadata");
});

// The fixed cells are sized for the whole list, so one approved PR with
// checks would spend the default sidebar's room on cells and leave every
// row's title (number included) a lone ellipsis.
for (const width of [30, 26]) {
  it(`keeps every PR's number and title at a ${width}-column compact Start`, async () => {
    const day = 86_400_000;
    const h = await mountSettled({
      width,
      compact: true,
      prs: [
        openPR({
          number: 201,
          ciStatus: "passing",
          reviewDecision: "APPROVED",
          createdAt: new Date(Date.now() - 12 * day).toISOString(),
        }),
        openPR({
          number: 202,
          createdAt: new Date(Date.now() - 3 * day).toISOString(),
        }),
      ],
      issues: [],
    });
    const frame = await h.frame();
    for (const number of ["#201", "#202"]) {
      const line = frame.split("\n").find((l) => l.includes(number));
      expect(line).toBeDefined();
      // The number and the start of the title, not just the number.
      expect(line).toContain(`${number} p`);
    }
  });
}

// A checked-out source carries a `→ name` suffix as well. It used to take
// half the title's room (#156 cut to `#1…`), and then, with the number
// reserved, it still took the title down to `f…`. The number is the row's
// identity and the title is what it says, so both outrank the checkout's
// name: at a narrow width the suffix collapses to a bare `→` first.
const TITLE = "fix(tui): Address the redesign review findings";
/** The title text a row draws after its number, without the checkout. */
const titleAfter = (line: string, number: number) =>
  line
    .slice(line.indexOf(`#${number} `) + `#${number} `.length)
    .split(" →")[0]!
    .split("  ")[0]!
    .trim();
async function checkedOutBesideUnchecked(width: number) {
  const day = 86_400_000;
  const h = await mountSettled({
    width,
    compact: true,
    prs: [
      openPR({
        number: 259,
        title: TITLE,
        headRefOid: "sha-259",
        ciStatus: "passing",
        reviewDecision: "APPROVED",
        createdAt: new Date(Date.now() - 12 * day).toISOString(),
      }),
      openPR({
        number: 258,
        title: TITLE,
        headRefOid: "sha-258",
        ciStatus: "passing",
        reviewDecision: "APPROVED",
        createdAt: new Date(Date.now() - 12 * day).toISOString(),
      }),
    ],
    issues: [],
    worktrees: [worktreeRow({ name: "parking", tip: "sha-259" })],
  });
  const lines = (await h.frame()).split("\n");
  return {
    checkedOut: lines.find((l) => l.includes("#259"))!,
    unchecked: lines.find((l) => l.includes("#258"))!,
  };
}

// Up to mid widths the checkout's name waits until the title has twice its
// readable minimum, so a checked-out title is only the marker's two columns
// short of its neighbour's.
for (const width of [23, 30, 40]) {
  it(`gives a checked-out PR's title all but the marker's columns at ${width}`, async () => {
    const { checkedOut, unchecked } = await checkedOutBesideUnchecked(width);
    expect(checkedOut).toMatch(/#259 \S/);
    expect(checkedOut).toContain("→");
    expect(checkedOut).not.toContain("→ p");
    expect(unchecked).toMatch(/#258 \S/);
    const mine = displayWidth(titleAfter(checkedOut, 259));
    const theirs = displayWidth(titleAfter(unchecked, 258));
    expect(mine).toBeGreaterThanOrEqual(theirs - 2);
    expect(titleAfter(checkedOut, 259)).toMatch(/^fix/);
  });
}

// Wide enough for both, the name shows, beside a title still at least twice
// its readable minimum (`fix(tui): Add…`).
it("shows a checked-out PR's checkout name at 60 columns", async () => {
  const { checkedOut } = await checkedOutBesideUnchecked(60);
  expect(checkedOut).toMatch(/#259 \S/);
  expect(checkedOut).toContain("→ park");
  expect(displayWidth(titleAfter(checkedOut, 259))).toBeGreaterThanOrEqual(13);
});

it("keeps failing checks ahead of a long author and branch in compact Start", async () => {
  const h = await mountSettled({
    width: 30,
    compact: true,
    prs: [
      openPR({
        author: "a-very-long-github-login",
        headRefName: "a-very-long-branch-name",
        ciStatus: "failing",
      }),
    ],
    issues: [],
  });
  expect(await h.frame()).toContain("CI ✗");
});

it("x retains marked sources inside collapsed groups while X only uses expanded rows", async () => {
  const kills: string[][] = [];
  const h = await mountSettled({
    prs: [openPR()],
    worktrees: [
      worktreeRow({
        tip: "sha-156",
        sessions: [
          {
            id: "attached",
            status: "idle",
            agentType: "claude",
            tmuxPane: "%1",
            tmuxTarget: "test:0.1",
            pid: null,
          },
        ],
      }),
    ],
    actions: { onKill: (ids) => kills.push(ids) },
  });
  await h.keys.pressKey(" ");
  await h.keys.pressKey("g");
  await h.keys.pressKey("g");
  await h.keys.pressEnter();
  expect(await h.frame()).not.toContain("#156");
  await h.keys.pressKey("X");
  expect(kills).toEqual([]);
  await h.keys.pressKey("x");
  expect(kills).toEqual([["attached"]]);
});

it("omits missing, invalid and future ages without hiding valid zero-hour ages", () => {
  const now = Date.parse("2024-01-15T12:00:00Z");
  for (const value of [undefined, null, "nonsense", "2024-01-15T12:00:01Z"])
    expect(sourceAge(value, now)).toBe("");
  expect(sourceAge("2024-01-15T12:00:00Z", now)).toBe("0h");
  expect(sourceAge("2024-01-14T12:00:00Z", now)).toBe("1d");
});

it("opening help consumes a pending z prefix before the next restart", async () => {
  const restarted: string[] = [];
  const h = await mountSettled({
    prs: [openPR()],
    worktrees: [
      worktreeRow({
        tip: "sha-156",
        sessions: [
          {
            id: "s1",
            agentType: "claude",
            status: "idle",
            tmuxPane: "%1",
            tmuxTarget: "s:0.1",
            pid: 1,
          },
        ],
      }),
    ],
    actions: {
      onNavigate: (event) => event.name === "?",
      onRestart: (id) => restarted.push(id),
    },
  });
  await h.keys.pressKey("z");
  await h.keys.pressKey("?");
  await h.keys.pressKey("r");
  expect(restarted).toEqual(["s1"]);
});

describe("Start status glyphs", () => {
  it("draws a waiting checkout with the session list's icon, not the background diamond", async () => {
    const harness = await mountSettled({
      prs: [openPR()],
      worktrees: [
        worktreeRow({
          tip: "sha-156",
          sessions: [
            {
              id: "s1",
              agentType: "gemini",
              status: "waiting",
              tmuxPane: "%1",
              tmuxTarget: "test:1.0",
              pid: 1,
            },
          ],
        }),
      ],
    });
    const line =
      (await harness.frame()).split("\n").find((l) => l.includes("#156")) ?? "";
    expect(line).toContain("■");
    expect(line).not.toContain("◆");
  });
});

it("lines CI and age up across rows, with the middle yielding before the title", async () => {
  const day = 86_400_000;
  const h = await mountSettled({
    width: 96,
    prs: [
      openPR({
        number: 7,
        title: "short",
        ciStatus: "passing",
        headRefName: "a",
        createdAt: new Date(Date.now() - 3 * day).toISOString(),
      }),
      openPR({
        number: 8,
        title: "a much longer title that takes most of the row on its own",
        ciStatus: "failing",
        headRefName: "a-branch-name-long-enough-to-yield",
        createdAt: new Date(Date.now() - 120 * day).toISOString(),
      }),
    ],
  });
  const lines = (await h.frame()).split("\n");
  const seven = lines.find((l) => l.includes("#7 short"))!;
  const eight = lines.find((l) => l.includes("#8 a much"))!;
  // Fixed cells: CI starts, and age ends, on the same column on both rows.
  expect(seven.indexOf("CI ✓")).toBe(eight.indexOf("CI ✗"));
  expect(seven.indexOf("3d") + 2).toBe(eight.indexOf("120d") + 4);
  // The long title kept its words; the branch yielded instead.
  expect(eight).toContain("takes most of the row on its own");
  expect(eight).not.toContain("a-branch-name-long-enough-to-yield");
});
