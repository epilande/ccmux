import { describe, expect, it } from "bun:test";
import {
  BUILTIN_AGENTS,
  findAgentForProcess,
  forkableAgentNames,
  getAgents,
  parseMajorVersion,
  sessionNotificationActions,
} from "./agents";
import { extractVersionFromOutput } from "../daemon/version-resolver";

describe("findAgentForProcess", () => {
  it("matches Antigravity CLI commands without matching the IDE launcher", () => {
    for (const command of [
      "agy",
      "/Users/x/.local/bin/agy",
      "agy -c",
      "agy --conversation abc",
      "/opt/homebrew/Caskroom/antigravity-cli/1.6.1,5833254750781440/antigravity",
      "/home/linuxbrew/.linuxbrew/Caskroom/antigravity-cli/1.6.1,5833254750781440/antigravity --conversation abc",
    ]) {
      expect(findAgentForProcess(command, BUILTIN_AGENTS)?.name).toBe(
        "antigravity",
      );
    }
    expect(
      findAgentForProcess(
        "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity",
        BUILTIN_AGENTS,
      ),
    ).toBeNull();
    expect(findAgentForProcess("antigravity", BUILTIN_AGENTS)).toBeNull();
  });

  it("matches agy via commandPatterns when argv[0] is a wrapper", () => {
    const agent = findAgentForProcess(
      "sh -c /Users/x/.local/bin/agy",
      BUILTIN_AGENTS,
    );
    expect(agent?.name).toBe("antigravity");
    expect(
      findAgentForProcess("claude --agy-flavored-flag", BUILTIN_AGENTS)?.name,
    ).toBe("claude");
  });
  it("matches claude executable", () => {
    const agent = findAgentForProcess("claude --resume abc", BUILTIN_AGENTS);
    expect(agent?.name).toBe("claude");
  });

  it("matches codex executable from absolute path", () => {
    const agent = findAgentForProcess(
      "/opt/tools/codex/codex --help",
      BUILTIN_AGENTS,
    );
    expect(agent?.name).toBe("codex");
  });

  it("matches opencode executable", () => {
    const agent = findAgentForProcess(
      "/usr/local/bin/opencode --continue",
      BUILTIN_AGENTS,
    );
    expect(agent?.name).toBe("opencode");
  });

  it("matches gemini via npx wrapper command", () => {
    const agent = findAgentForProcess(
      "npm exec @google/gemini-cli",
      BUILTIN_AGENTS,
    );
    expect(agent?.name).toBe("gemini");
  });

  it("matches gemini via node .bin shim command", () => {
    const agent = findAgentForProcess(
      "node /Users/test/.npm/_npx/abc/node_modules/.bin/gemini",
      BUILTIN_AGENTS,
    );
    expect(agent?.name).toBe("gemini");
  });

  it("matches gemini via Homebrew node wrapper command", () => {
    const agent = findAgentForProcess(
      "/opt/homebrew/opt/node/bin/node /opt/homebrew/bin/gemini",
      BUILTIN_AGENTS,
    );
    expect(agent?.name).toBe("gemini");
  });

  it("does not match gemini from npm wrapper command args", () => {
    const agent = findAgentForProcess(
      "npm exec gemini-grounding",
      BUILTIN_AGENTS,
    );
    expect(agent).toBeNull();
  });

  it("matches the Copilot native binary by basename and path", () => {
    for (const command of [
      "copilot",
      "/opt/homebrew/lib/node_modules/@github/copilot-darwin-arm64/copilot",
      "copilot --resume abc",
    ]) {
      expect(findAgentForProcess(command, BUILTIN_AGENTS)?.name).toBe(
        "copilot",
      );
    }
  });

  it("does NOT match Copilot's node wrapper processes", () => {
    // The npm/mise/npx wrappers (`node .../bin/copilot`, `npm exec
    // @github/copilot`) spawn the real SEA binary as a child on the same
    // pane tty. Matching the wrapper too would double-detect the pane and
    // flip-flop the pane session's pid every scan, tripping the pane-reuse
    // identity reset (clearing nativeSessionId/logPath/lastPrompt).
    expect(
      findAgentForProcess("npm exec @github/copilot", BUILTIN_AGENTS),
    ).toBeNull();
    expect(
      findAgentForProcess(
        "node /Users/test/.npm/_npx/abc/node_modules/.bin/copilot",
        BUILTIN_AGENTS,
      ),
    ).toBeNull();
  });

  it("does not treat the legacy gh copilot extension as the Copilot CLI", () => {
    // `gh copilot ...` has argv[0] `gh`; the `gh-copilot` shim has a `-`
    // before `copilot`, so neither the basename nor the `/copilot` path
    // pattern matches.
    expect(
      findAgentForProcess("gh copilot suggest", BUILTIN_AGENTS),
    ).toBeNull();
    expect(
      findAgentForProcess(
        "/Users/x/.local/share/gh/extensions/gh-copilot/gh-copilot",
        BUILTIN_AGENTS,
      ),
    ).toBeNull();
  });

  it("resolves omp before pi even though both share the pi-coding-agent path", () => {
    // Guards both halves of the fix for the shared `pi-coding-agent` package
    // name: the BUILTIN_AGENTS ordering and omp's `oh-my-pi` scope dir.
    expect(
      findAgentForProcess(
        "node /Users/x/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js",
        BUILTIN_AGENTS,
      )?.name,
    ).toBe("omp");
    expect(findAgentForProcess("omp", BUILTIN_AGENTS)?.name).toBe("omp");
    expect(findAgentForProcess("omp -c", BUILTIN_AGENTS)?.name).toBe("omp");
    expect(findAgentForProcess("pi", BUILTIN_AGENTS)?.name).toBe("pi");
    expect(findAgentForProcess("pi -c", BUILTIN_AGENTS)?.name).toBe("pi");
    // An upstream pi launcher path (no `oh-my-pi` component) still resolves
    // to pi: omp's scoped pattern cannot claim it.
    expect(
      findAgentForProcess(
        "node /Users/x/node_modules/@mariozechner/pi-coding-agent/dist/cli.js",
        BUILTIN_AGENTS,
      )?.name,
    ).toBe("pi");
  });

  it("matches the bun-shim omp launch, where neither comm nor argv[0] is omp", () => {
    // These are the literal `ps` strings a mise/npm install produces, where
    // the bun shim hides `process.title` (see
    // docs/agent-adapters.md#omp-specific-caveats).
    expect(
      findAgentForProcess(
        "bun /Users/x/.local/share/mise/installs/node/26.3.0/bin/omp --model gemini-2.5-flash",
        BUILTIN_AGENTS,
      )?.name,
    ).toBe("omp");
    expect(
      findAgentForProcess(
        "bun /Users/x/.local/share/mise/installs/node/26.3.0/bin/omp",
        BUILTIN_AGENTS,
      )?.name,
    ).toBe("omp");
    // Standalone/node launch: argv[0] basename is really `omp`.
    expect(
      findAgentForProcess("/usr/local/bin/omp", BUILTIN_AGENTS)?.name,
    ).toBe("omp");
  });

  it("does not match omp-adjacent binaries that merely start with omp", () => {
    // The `bin/omp` pattern's trailing `(?:\s|$)` is what keeps these out.
    expect(findAgentForProcess("bun /x/bin/ompx", BUILTIN_AGENTS)).toBeNull();
    expect(findAgentForProcess("/x/bin/omp-helper", BUILTIN_AGENTS)).toBeNull();
    expect(
      findAgentForProcess("bun /x/bin/omp-helper --flag", BUILTIN_AGENTS),
    ).toBeNull();
  });
});

describe("Copilot version parsing", () => {
  it("extracts the version from `copilot --version` output using defaults", () => {
    // Copilot prints `GitHub Copilot CLI 1.0.71.` plus a second update-hint
    // line; the default patterns take the first version-shaped token.
    const copilot = BUILTIN_AGENTS.find((a) => a.name === "copilot");
    expect(copilot?.versionPatterns).toBeUndefined();
    expect(
      extractVersionFromOutput(
        "GitHub Copilot CLI 1.0.71.\nA newer version is available",
        copilot?.versionPatterns,
      ),
    ).toBe("1.0.71");
  });
});

describe("omp version parsing", () => {
  it("extracts the version from `omp --version` output using defaults", () => {
    // omp prints a single `omp/17.1.3` line; the default patterns take the
    // version-shaped token, so omp needs no `versionPatterns` override.
    const omp = BUILTIN_AGENTS.find((a) => a.name === "omp");
    expect(omp?.versionPatterns).toBeUndefined();
    expect(extractVersionFromOutput("omp/17.1.3", omp?.versionPatterns)).toBe(
      "17.1.3",
    );
  });
});

describe("getAgents", () => {
  it("defines terminal rules for built-in agents", () => {
    const claude = BUILTIN_AGENTS.find((agent) => agent.name === "claude");
    expect(claude?.terminalRules).toEqual([
      {
        matchAny: ["requires approval", "permission rule"],
        status: "waiting",
        attentionType: "permission",
        pendingTool: null,
      },
      {
        matchAll: ["type something.", "enter to select"],
        status: "waiting",
        attentionType: "question",
        pendingTool: null,
      },
      {
        matchAll: ["what would you like to work on", "enter to select"],
        status: "waiting",
        attentionType: "question",
        pendingTool: null,
      },
    ]);
  });

  it("replaces built-in terminal rules when overridden", () => {
    const agents = getAgents({
      agents: {
        codex: {
          terminalRules: [
            {
              matchAny: ["custom prompt"],
              status: "waiting",
              attentionType: "question",
            },
          ],
        },
      },
    });
    const codex = agents.find((agent) => agent.name === "codex");
    expect(codex?.terminalRules).toEqual([
      {
        matchAny: ["custom prompt"],
        status: "waiting",
        attentionType: "question",
        pendingTool: null,
      },
    ]);
  });

  it("replaces built-in errorRules when overridden", () => {
    const agents = getAgents({
      agents: {
        codex: {
          errorRules: [{ match: "custom-only-pattern", kind: "agent_error" }],
        },
      },
    });
    const codex = agents.find((agent) => agent.name === "codex");
    expect(codex?.errorRules).toHaveLength(1);
    expect(codex?.errorRules?.[0].kind).toBe("agent_error");
    // The built-in rate-limit rule must not bleed through after override.
    expect(
      codex?.errorRules?.some(
        (r) => r.match.test("rate limit reached") && r.kind === "rate_limit",
      ),
    ).toBe(false);
  });

  it("declares a verified --model flag on every built-in", () => {
    // Each was read off the agent's own `--help` (agy for antigravity, and
    // `codex resume --help` for the resume path). A new built-in with no
    // modelFlag would refuse `ccmux spawn --model`; re-verify before adding.
    for (const agent of BUILTIN_AGENTS) {
      expect(agent.modelFlag).toBe("--model");
    }
  });

  it("carries a custom agent's modelFlag through the merge", () => {
    const agents = getAgents({
      agents: {
        myagent: { processMatch: "myagent", modelFlag: "-m" },
        codex: { modelFlag: "-m" },
      },
    });
    expect(agents.find((a) => a.name === "myagent")?.modelFlag).toBe("-m");
    expect(agents.find((a) => a.name === "codex")?.modelFlag).toBe("-m");
  });

  it("declares the interrupt keys each built-in was verified with", () => {
    // docs/agent-adapters.md#interrupting-a-turn has the evidence per row. A
    // change here changes what `i` types into a live agent: re-verify first.
    const keys = Object.fromEntries(
      BUILTIN_AGENTS.map((agent) => [agent.name, agent.interrupt?.keys]),
    );
    expect(keys).toEqual({
      claude: ["Escape"],
      opencode: ["Escape", "Escape"],
      codex: ["Escape"],
      cursor: ["C-c"],
      antigravity: ["Escape"],
      gemini: ["Escape"],
      omp: ["Escape"],
      pi: ["Escape"],
      copilot: ["C-c"],
    });
    // Only Claude's vim mode reads Escape as something else first.
    expect(
      BUILTIN_AGENTS.filter((agent) => agent.interrupt?.prelude).map(
        (agent) => agent.name,
      ),
    ).toEqual(["claude"]);
    const claude = BUILTIN_AGENTS.find((agent) => agent.name === "claude");
    expect(claude?.interrupt?.prelude).toEqual({
      whenPaneShows: "-- INSERT --",
      keys: ["Escape"],
    });
  });

  it("carries a configured interrupt through the merge, and leaves a custom agent without one uninterruptible", () => {
    const agents = getAgents({
      agents: {
        myagent: { processMatch: "myagent", interrupt: { keys: ["C-c"] } },
        bare: { processMatch: "bare" },
        codex: { interrupt: { keys: ["C-c"] } },
      },
    });
    expect(agents.find((a) => a.name === "myagent")?.interrupt).toEqual({
      keys: ["C-c"],
    });
    expect(agents.find((a) => a.name === "bare")?.interrupt).toBeUndefined();
    expect(agents.find((a) => a.name === "codex")?.interrupt).toEqual({
      keys: ["C-c"],
    });
  });

  it("refuses an interrupt key that tmux would type as text", () => {
    for (const keys of [[], ["two words"], ["-l"], [""], "Escape"]) {
      expect(() =>
        getAgents({
          agents: {
            myagent: {
              processMatch: "myagent",
              interrupt: { keys } as unknown as { keys: string[] },
            },
          },
        }),
      ).toThrow(/agents\.myagent\.interrupt\.keys/);
    }
  });

  it("parses terminal rules for custom agents", () => {
    const agents = getAgents({
      agents: {
        myagent: {
          processMatch: "myagent",
          terminalRules: [
            {
              matchAny: ["thinking..."],
              status: "working",
            },
            {
              matchAll: ["approve?", "[y/n]"],
              status: "waiting",
              attentionType: "permission",
              pendingTool: "Command",
            },
          ],
        },
      },
    });
    const custom = agents.find((agent) => agent.name === "myagent");
    expect(custom?.terminalRules).toEqual([
      {
        matchAny: ["thinking..."],
        status: "working",
        attentionType: null,
        pendingTool: null,
      },
      {
        matchAll: ["approve?", "[y/n]"],
        status: "waiting",
        attentionType: "permission",
        pendingTool: "Command",
      },
    ]);
  });

  it("rejects terminal rules with both matchAny and matchAll", () => {
    expect(() =>
      getAgents({
        agents: {
          myagent: {
            processMatch: "myagent",
            terminalRules: [
              {
                matchAny: ["foo"],
                matchAll: ["bar"],
                status: "working",
              },
            ],
          },
        },
      }),
    ).toThrow("exactly one of matchAny or matchAll is required");
  });

  it("rejects terminal rules with empty match arrays", () => {
    expect(() =>
      getAgents({
        agents: {
          myagent: {
            processMatch: "myagent",
            terminalRules: [{ matchAny: [], status: "working" }],
          },
        },
      }),
    ).toThrow("match patterns must not be empty");
  });

  it("rejects non-waiting terminal rules with attention metadata", () => {
    expect(() =>
      getAgents({
        agents: {
          myagent: {
            processMatch: "myagent",
            terminalRules: [
              {
                matchAny: ["thinking..."],
                status: "working",
                attentionType: "permission",
              },
            ],
          },
        },
      }),
    ).toThrow("attentionType and pendingTool are only valid for waiting rules");
  });

  it("declares cursor-agent as the cursor launch executable", () => {
    const cursor = BUILTIN_AGENTS.find((agent) => agent.name === "cursor");
    expect(cursor?.executable).toBe("cursor-agent");
  });

  it("merges executable override from preferences", () => {
    const agents = getAgents({
      agents: {
        cursor: { executable: "/opt/cursor/bin/cursor-agent" },
      },
    });
    const cursor = agents.find((agent) => agent.name === "cursor");
    expect(cursor?.executable).toBe("/opt/cursor/bin/cursor-agent");
  });

  it("accepts executable on custom agents", () => {
    const agents = getAgents({
      agents: {
        myagent: {
          processMatch: "myagent",
          executable: "myagent-cli",
          terminalRules: [],
        },
      },
    });
    const custom = agents.find((agent) => agent.name === "myagent");
    expect(custom?.executable).toBe("myagent-cli");
  });

  it("parses errorRules on custom agents", () => {
    const agents = getAgents({
      agents: {
        myagent: {
          processMatch: "myagent",
          terminalRules: [],
          errorRules: [
            {
              match: "myagent rate limit exceeded",
              kind: "rate_limit",
            },
          ],
        },
      },
    });
    const custom = agents.find((agent) => agent.name === "myagent");
    expect(custom?.errorRules).toHaveLength(1);
    expect(custom?.errorRules?.[0].kind).toBe("rate_limit");
    expect(
      custom?.errorRules?.[0].match.test("myagent rate limit exceeded"),
    ).toBe(true);
    expect(custom?.errorRules?.[0].match.test("nothing to see")).toBe(false);
  });

  it("rejects malformed errorRules regex on custom agents", () => {
    expect(() =>
      getAgents({
        agents: {
          myagent: {
            processMatch: "myagent",
            terminalRules: [],
            errorRules: [{ match: "/[unclosed/", kind: "rate_limit" }],
          },
        },
      }),
    ).toThrow(/Invalid regex/);
  });
});

describe("built-in errorRules", () => {
  // The previous /rate limit|usage limit/i caught the assistant's own
  // prose discussing rate limits. New rules require the limit noun to be
  // followed by a "reached/exceeded/exhausted" verb so the regex hits
  // chrome-style notices but not normal discussion.
  const rateLimitProse = [
    "Rate limits prevent abuse by throttling requests.",
    "When you hit your rate limit, wait an hour.",
    "Anthropic's rate limit is documented at /docs/limits.",
    "A typical usage limit is 50 messages per session.",
  ];

  // Notices every agent's regex should still catch.
  const universalNotices = [
    "Claude AI usage limit reached",
    "rate limit exceeded",
    "Daily limit exhausted",
  ];

  it("does not false-positive on assistant discussions of rate limits", () => {
    for (const agent of BUILTIN_AGENTS) {
      const rules = agent.errorRules ?? [];
      for (const text of rateLimitProse) {
        const match = rules.find((r) => r.match.test(text));
        expect(match, `${agent.name} matched prose: ${text}`).toBeUndefined();
      }
    }
  });

  it("still detects real limit notices", () => {
    for (const agent of BUILTIN_AGENTS) {
      const rules = agent.errorRules ?? [];
      if (rules.length === 0) continue;
      for (const text of universalNotices) {
        const match = rules.find((r) => r.match.test(text));
        expect(match, `${agent.name} missed notice: ${text}`).toBeDefined();
      }
    }
  });

  it("catches Claude's 5-hour subscription limit", () => {
    const claude = BUILTIN_AGENTS.find((a) => a.name === "claude");
    const rules = claude?.errorRules ?? [];
    const match = rules.find((r) =>
      r.match.test("5-hour limit reached • Resets at 11:30 PM"),
    );
    expect(match?.kind).toBe("rate_limit");
  });
});

describe("Claude readyPattern", () => {
  // The prompt-ready glyph has changed between Claude versions
  // (`> ` in early Claude Code → `❯ ` in 2.1.x). The default
  // character class accepts both so a glyph rename doesn't break
  // `ccmux invoke claude` outright; users can override the regex via
  // `agents.claude.readyPattern` in ccmux.json when it changes again.
  const claudePattern = BUILTIN_AGENTS.find(
    (a) => a.name === "claude",
  )?.readyPattern;

  it("matches the legacy `> ` prompt glyph", () => {
    expect(claudePattern?.test("> ")).toBe(true);
  });

  it("matches the current `❯` prompt glyph followed by NBSP", () => {
    // U+00A0 NO-BREAK SPACE; \s in JS regex matches it.
    expect(claudePattern?.test("❯ ")).toBe(true);
  });

  it("matches the `❯ ` prompt glyph followed by a regular space", () => {
    expect(claudePattern?.test("❯ ")).toBe(true);
  });

  it("rejects a bare shell prompt that doesn't use chevron glyphs", () => {
    expect(claudePattern?.test("$ ")).toBe(false);
    expect(claudePattern?.test("% ")).toBe(false);
    expect(claudePattern?.test("user@host:~/path$ ls")).toBe(false);
  });

  it("rejects a chevron-glyph shell prompt with a typed command", () => {
    // Critical for the launch sequence: between `tmux send-keys claude`
    // and the binary actually running, the pane shows `❯ claude` on
    // the prompt line. Without the `$` anchor in the default pattern,
    // this line would match and ccmux would send the user's prompt
    // before claude had launched.
    expect(claudePattern?.test("❯ claude")).toBe(false);
    expect(claudePattern?.test("> ls -la")).toBe(false);
  });
});

describe("agents.claude.readyPattern override", () => {
  it("accepts a slash-delimited regex override", () => {
    const agents = getAgents({
      agents: {
        claude: { readyPattern: "/^PROMPT>\\s/" },
      },
    });
    const claude = agents.find((a) => a.name === "claude");
    expect(claude?.readyPattern?.test("PROMPT> ")).toBe(true);
    expect(claude?.readyPattern?.test("❯ ")).toBe(false);
  });

  it("accepts a literal regex string (defaults to case-insensitive)", () => {
    const agents = getAgents({
      agents: {
        claude: { readyPattern: "^ready>" },
      },
    });
    const claude = agents.find((a) => a.name === "claude");
    expect(claude?.readyPattern?.test("READY> ")).toBe(true);
  });

  it("preserves the default when override is absent", () => {
    const agents = getAgents({
      agents: {
        claude: { resumeCommand: "claude --resume {id}" },
      },
    });
    const claude = agents.find((a) => a.name === "claude");
    expect(claude?.readyPattern?.test("❯ ")).toBe(true);
  });

  it("throws on an invalid regex override", () => {
    expect(() =>
      getAgents({
        agents: {
          claude: { readyPattern: "/[unclosed/" },
        },
      }),
    ).toThrow(/Invalid regex/);
  });
});

describe("built-in agent notificationActions defaults", () => {
  it("opencode carries the verified Approve/Deny keys and finished-only Reply", () => {
    const oc = BUILTIN_AGENTS.find((a) => a.name === "opencode");
    expect(oc?.notificationActions?.approve).toEqual(["Enter"]);
    expect(oc?.notificationActions?.deny).toEqual(["Right", "Right", "Enter"]);
    expect(oc?.notificationActions?.permissionReplyPrelude).toBeUndefined();
    expect(oc?.notificationActions?.replyOnQuestion).toBeUndefined();
    expect(oc?.notificationActions?.replyOnFinished).toBe(true);
    // OpenCode trims the leading space in front of `!` and enters shell mode,
    // where Enter executes the text; `/` IS space-defusable.
    expect(oc?.notificationActions?.unsafeReplyPattern).toEqual(/^\s*!/);
  });

  it("codex carries the verified Approve/Deny keys and finished-only Reply", () => {
    const cx = BUILTIN_AGENTS.find((a) => a.name === "codex");
    expect(cx?.notificationActions?.approve).toEqual(["Enter"]);
    expect(cx?.notificationActions?.deny).toEqual(["Escape"]);
    expect(cx?.notificationActions?.permissionReplyPrelude).toBeUndefined();
    expect(cx?.notificationActions?.replyOnQuestion).toBeUndefined();
    expect(cx?.notificationActions?.replyOnFinished).toBe(true);
    // `!` flips Codex shell mode on the first non-whitespace char and RUNS the
    // reply with no approval; a leading space does not defuse it.
    expect(cx?.notificationActions?.unsafeReplyPattern).toEqual(/^\s*!/);
  });

  it("cursor carries the verified Approve/Deny keys and finished-only Reply", () => {
    const cu = BUILTIN_AGENTS.find((a) => a.name === "cursor");
    expect(cu?.notificationActions?.approve).toEqual(["y"]);
    expect(cu?.notificationActions?.deny).toEqual(["C-c"]);
    expect(cu?.notificationActions?.permissionReplyPrelude).toBeUndefined();
    expect(cu?.notificationActions?.replyOnQuestion).toBeUndefined();
    expect(cu?.notificationActions?.replyOnFinished).toBe(true);
    // Cursor's slash autocomplete fuzzy-matches a /token anywhere (leading or
    // whitespace-preceded) and swallows the submitting Enter when the tail
    // matches a real command, so the pattern is positional, not first-char.
    expect(cu?.notificationActions?.unsafeReplyPattern).toEqual(/(^|\s)\/\S/);
  });

  it("gemini carries the verified Approve/Deny keys and finished-only Reply", () => {
    const gm = BUILTIN_AGENTS.find((a) => a.name === "gemini");
    expect(gm?.notificationActions?.approve).toEqual(["1"]);
    expect(gm?.notificationActions?.deny).toEqual(["Escape"]);
    expect(gm?.notificationActions?.permissionReplyPrelude).toBeUndefined();
    expect(gm?.notificationActions?.replyOnQuestion).toBeUndefined();
    expect(gm?.notificationActions?.replyOnFinished).toBe(true);
    // Gemini trims leading whitespace before trigger detection, so neither
    // `/` (slash command) nor `!` (shell mode) is space-defusable.
    expect(gm?.notificationActions?.unsafeReplyPattern).toEqual(/^\s*[/!]/);
  });

  it("antigravity carries the verified Approve/Deny keys and finished-only Reply", () => {
    const ag = BUILTIN_AGENTS.find((a) => a.name === "antigravity");
    expect(ag?.notificationActions?.approve).toEqual(["1"]);
    expect(ag?.notificationActions?.deny).toEqual(["Escape"]);
    expect(ag?.notificationActions?.permissionReplyPrelude).toBeUndefined();
    expect(ag?.notificationActions?.replyOnQuestion).toBeUndefined();
    expect(ag?.notificationActions?.replyOnFinished).toBe(true);
    // Antigravity trims leading whitespace on submit and re-parses the
    // prefixes: `/` executes as a slash command (discarding trailing text),
    // `!` enters shell mode.
    expect(ag?.notificationActions?.unsafeReplyPattern).toEqual(/^\s*[/!]/);
  });

  it("copilot carries the verified Approve/Deny keys and finished-only Reply", () => {
    const cp = BUILTIN_AGENTS.find((a) => a.name === "copilot");
    expect(cp?.notificationActions?.approve).toEqual(["1"]);
    expect(cp?.notificationActions?.deny).toEqual(["Escape"]);
    expect(cp?.notificationActions?.permissionReplyPrelude).toBeUndefined();
    expect(cp?.notificationActions?.replyOnQuestion).toBeUndefined();
    expect(cp?.notificationActions?.replyOnFinished).toBe(true);
    // Copilot trims the leading space on submit and re-parses the prefixes:
    // `/` opens the help overlay, `!` executes as a shell command.
    expect(cp?.notificationActions?.unsafeReplyPattern).toEqual(/^\s*[/!]/);
  });

  it("pi carries a finished-only Reply and deliberately no Approve/Deny (no tool-approval pause exists)", () => {
    const pi = BUILTIN_AGENTS.find((a) => a.name === "pi");
    expect(pi?.notificationActions?.approve).toBeUndefined();
    expect(pi?.notificationActions?.deny).toBeUndefined();
    expect(pi?.notificationActions?.replyOnQuestion).toBeUndefined();
    expect(pi?.notificationActions?.replyOnFinished).toBe(true);
    // pi strips leading whitespace before its `!` bash trigger and executes
    // the text; `/` IS space-defusable (submits as a plain message).
    expect(pi?.notificationActions?.unsafeReplyPattern).toEqual(/^\s*!/);
  });

  it("omp carries Approve/Deny keys and finished-only Reply (unlike its Pi upstream)", () => {
    const omp = BUILTIN_AGENTS.find((a) => a.name === "omp");
    // Enter and Escape are the only safe keys for omp's two-option approval
    // select (see docs/agent-adapters.md#omp-specific-caveats).
    expect(omp?.notificationActions?.approve).toEqual(["Enter"]);
    expect(omp?.notificationActions?.deny).toEqual(["Escape"]);
    expect(omp?.notificationActions?.permissionReplyPrelude).toBeUndefined();
    expect(omp?.notificationActions?.replyOnQuestion).toBeUndefined();
    expect(omp?.notificationActions?.replyOnFinished).toBe(true);
    // omp trims before BOTH its `!` bash trigger and its slash-command
    // dispatch, so neither is space-defusable (live-verified on 17.1.3: a
    // defused ` /new` destroyed the session, and a spaceless ` /<token>`
    // left the fuzzy selector open so Enter invoked an arbitrary match).
    // Guard both leading triggers.
    expect(omp?.notificationActions?.unsafeReplyPattern).toEqual(/^\s*[/!]/);
  });

  it("omp unsafeReplyPattern refuses the live-verified destructive reply shapes", () => {
    const pattern = BUILTIN_AGENTS.find((a) => a.name === "omp")
      ?.notificationActions?.unsafeReplyPattern;
    expect(pattern).toBeDefined();
    // Each of these reached omp's dispatcher despite the leading-space
    // defuse in the live repro; all must be refused fail-closed.
    expect(pattern!.test("/new")).toBe(true);
    expect(pattern!.test("  /clear")).toBe(true);
    expect(pattern!.test("/Users/me/foo.ts")).toBe(true);
    expect(pattern!.test("!rm -rf /tmp/x")).toBe(true);
    expect(pattern!.test("  !ls")).toBe(true);
    // Plain replies must still pass.
    expect(pattern!.test("looks good, ship it")).toBe(false);
    expect(pattern!.test("see src/lib/agents.ts")).toBe(false);
  });
});

describe("parseMajorVersion", () => {
  it("reads the leading major of a resolved version", () => {
    expect(parseMajorVersion("1.18.34")).toBe(1);
    expect(parseMajorVersion("2.0.21")).toBe(2);
    expect(parseMajorVersion("v2.0.21")).toBe(2);
    expect(parseMajorVersion("2026.04.17-787b533")).toBe(2026);
    expect(parseMajorVersion("3")).toBe(3);
  });

  it("is null when there is nothing to read", () => {
    expect(parseMajorVersion(null)).toBeNull();
    expect(parseMajorVersion(undefined)).toBeNull();
    expect(parseMajorVersion("")).toBeNull();
    expect(parseMajorVersion("opencode v2.0.21")).toBeNull();
  });

  it("is null for a 0.0.0 placeholder, whichever major's preview it labels", () => {
    expect(parseMajorVersion("0.0.0")).toBeNull();
    expect(parseMajorVersion("0.0.0-beta-19507")).toBeNull(); // @opencode/cli (2.x)
    expect(parseMajorVersion("v0.0.0-dev-20547")).toBeNull();
    expect(parseMajorVersion("0.0.0-dev-202610030456")).toBeNull(); // opencode-ai (1.x)
    // Only the placeholder: real 0.x releases and longer patch numbers parse.
    expect(parseMajorVersion("0.5.0")).toBe(0);
    expect(parseMajorVersion("0.0.01")).toBe(0);
  });
});

describe("sessionNotificationActions", () => {
  const opencode = BUILTIN_AGENTS.find((a) => a.name === "opencode");
  const claude = BUILTIN_AGENTS.find((a) => a.name === "claude");

  it("keeps OpenCode's approval keys on the verified 1.x prompt", () => {
    const actions = sessionNotificationActions(opencode, "1.18.34");
    expect(actions?.approve).toEqual(["Enter"]);
    expect(actions?.deny).toEqual(["Right", "Right", "Enter"]);
  });

  it("drops them on OpenCode 2, whose wrapping row turns Deny into Approve (issue #214)", () => {
    const actions = sessionNotificationActions(opencode, "2.0.21");
    expect(actions?.approve).toBeUndefined();
    expect(actions?.deny).toBeUndefined();
    // Everything else is left as it was.
    expect(actions?.replyOnFinished).toBe(true);
    expect(actions?.unsafeReplyPattern).toEqual(/^\s*!/);
  });

  it("fails closed while the session's version is unresolved", () => {
    const actions = sessionNotificationActions(opencode, null);
    expect(actions?.approve).toBeUndefined();
    expect(actions?.deny).toBeUndefined();
  });

  it("fails closed on a 0.0.0 preview build, which may be 2.x code", () => {
    // What `opencode --version` prints on `@opencode/cli@beta`, a 2.x build.
    const v2Preview = sessionNotificationActions(opencode, "0.0.0-beta-19507");
    expect(v2Preview?.approve).toBeUndefined();
    expect(v2Preview?.deny).toBeUndefined();
    // A 1.x preview loses its buttons too, on purpose: the version string
    // cannot tell it apart from a 2.x one.
    const v1Preview = sessionNotificationActions(
      opencode,
      "0.0.0-dev-202610030456",
    );
    expect(v1Preview?.approve).toBeUndefined();
    expect(v1Preview?.deny).toBeUndefined();
  });

  it("does not mutate the agent's own map", () => {
    sessionNotificationActions(opencode, "2.0.21");
    expect(opencode?.notificationActions?.deny).toEqual([
      "Right",
      "Right",
      "Enter",
    ]);
  });

  it("passes an ungated agent's map through whatever its version", () => {
    expect(sessionNotificationActions(claude, null)).toBe(
      claude?.notificationActions,
    );
  });

  it("is undefined for an unknown agent", () => {
    expect(sessionNotificationActions(undefined, "1.0.0")).toBeUndefined();
  });

  describe("under a notificationActions override", () => {
    it("keeps the gate when the override copies the builtin keys without it", () => {
      // The README says to copy across the keys you keep; a copied 1.x deny
      // sequence must not come back on OpenCode 2, where it approves.
      const overridden = getAgents({
        agents: {
          opencode: {
            notificationActions: {
              approve: ["Enter"],
              deny: ["Right", "Right", "Enter"],
              replyOnFinished: false,
            },
          },
        },
      }).find((a) => a.name === "opencode");
      expect(
        overridden?.notificationActions?.approvalKeysVerifiedThroughMajor,
      ).toBe(1);
      const actions = sessionNotificationActions(overridden, "2.0.21");
      expect(actions?.approve).toBeUndefined();
      expect(actions?.deny).toBeUndefined();
      expect(actions?.replyOnFinished).toBe(false);
    });

    it("lifts the gate only when the override raises it explicitly", () => {
      const overridden = getAgents({
        agents: {
          opencode: {
            notificationActions: {
              approve: ["Enter"],
              deny: ["Escape"],
              approvalKeysVerifiedThroughMajor: 2,
            },
          },
        },
      }).find((a) => a.name === "opencode");
      expect(sessionNotificationActions(overridden, "2.0.21")?.deny).toEqual([
        "Escape",
      ]);
    });

    it("rejects a gate that is not a non-negative integer", () => {
      expect(() =>
        getAgents({
          agents: {
            opencode: {
              notificationActions: { approvalKeysVerifiedThroughMajor: 1.5 },
            },
          },
        }),
      ).toThrow(/approvalKeysVerifiedThroughMajor/);
    });
  });
});

describe("agents.<builtin>.notificationActions unsafeReplyPattern carry-forward", () => {
  it("carries the builtin guard forward when a partial override omits it", () => {
    const agents = getAgents({
      agents: {
        codex: {
          notificationActions: {
            approve: ["Enter"],
            replyOnFinished: true,
          },
        },
      },
    });
    const codex = agents.find((a) => a.name === "codex");
    // The builtin ships /^\s*!/ (see "codex carries the verified Approve/Deny
    // keys" above); an override that sets other keys but omits
    // unsafeReplyPattern must not silently re-arm unapproved shell execution.
    expect(codex?.notificationActions?.unsafeReplyPattern).toEqual(/^\s*!/);
  });

  it("keeps an explicit override's unsafeReplyPattern instead of the builtin's", () => {
    const agents = getAgents({
      agents: {
        codex: {
          notificationActions: {
            approve: ["Enter"],
            replyOnFinished: true,
            unsafeReplyPattern: "/^custom/",
          },
        },
      },
    });
    const codex = agents.find((a) => a.name === "codex");
    expect(codex?.notificationActions?.unsafeReplyPattern).toEqual(/^custom/);
    expect(codex?.notificationActions?.unsafeReplyPattern?.test("!ls")).toBe(
      false,
    );
  });
});

describe("agents.claude.notificationActions", () => {
  it("carries the built-in reply gates on the default Claude def", () => {
    const claude = BUILTIN_AGENTS.find((a) => a.name === "claude");
    expect(claude?.notificationActions?.replyOnQuestion).toBe(true);
    expect(claude?.notificationActions?.replyOnFinished).toBe(true);
  });

  it("carries the plan keys on the default Claude def (approve = 2, never 1)", () => {
    const claude = BUILTIN_AGENTS.find((a) => a.name === "claude");
    expect(claude?.notificationActions?.planApprove).toEqual(["2"]);
    expect(claude?.notificationActions?.planDeny).toEqual(["Escape"]);
    expect(claude?.notificationActions?.planReplyPrelude).toEqual(["Escape"]);
  });

  it("copies plan keys through a custom notificationActions override", () => {
    const agents = getAgents({
      agents: {
        claude: {
          notificationActions: {
            planApprove: ["9"],
            planDeny: ["q"],
            planReplyPrelude: ["Escape"],
          },
        },
      },
    });
    const claude = agents.find((a) => a.name === "claude");
    expect(claude?.notificationActions?.planApprove).toEqual(["9"]);
    expect(claude?.notificationActions?.planDeny).toEqual(["q"]);
    expect(claude?.notificationActions?.planReplyPrelude).toEqual(["Escape"]);
  });

  it("whole-object replaces the map (omitted keys become undefined)", () => {
    const agents = getAgents({
      agents: {
        claude: {
          notificationActions: { approve: ["y"], deny: ["n"] },
        },
      },
    });
    const claude = agents.find((a) => a.name === "claude");
    expect(claude?.notificationActions?.approve).toEqual(["y"]);
    expect(claude?.notificationActions?.deny).toEqual(["n"]);
    // A partial override drops the builtin reply gates rather than merging them.
    expect(claude?.notificationActions?.answerPrelude).toBeUndefined();
    expect(claude?.notificationActions?.permissionReplyPrelude).toBeUndefined();
    expect(claude?.notificationActions?.replyOnQuestion).toBeUndefined();
    expect(claude?.notificationActions?.replyOnFinished).toBeUndefined();
  });

  it("preserves the built-in map when there is no override", () => {
    const agents = getAgents({
      agents: {
        claude: { resumeCommand: "claude --resume {id}" },
      },
    });
    const claude = agents.find((a) => a.name === "claude");
    expect(claude?.notificationActions?.replyOnQuestion).toBe(true);
    expect(claude?.notificationActions?.replyOnFinished).toBe(true);
  });

  it("parses unsafeReplyPattern from its config string form on an override", () => {
    const agents = getAgents({
      agents: {
        claude: {
          notificationActions: {
            approve: ["1"],
            replyOnFinished: true,
            unsafeReplyPattern: "/^\\s*[/!]/",
          },
        },
      },
    });
    const claude = agents.find((a) => a.name === "claude");
    expect(claude?.notificationActions?.unsafeReplyPattern).toBeInstanceOf(
      RegExp,
    );
    expect(claude?.notificationActions?.unsafeReplyPattern?.test("  !ls")).toBe(
      true,
    );
    expect(
      claude?.notificationActions?.unsafeReplyPattern?.test("plain reply"),
    ).toBe(false);
  });

  it("throws on an invalid unsafeReplyPattern override", () => {
    expect(() =>
      getAgents({
        agents: {
          claude: {
            notificationActions: {
              approve: ["1"],
              unsafeReplyPattern: "/[unclosed/",
            },
          },
        },
      }),
    ).toThrow(/Invalid regex/);
  });
});

describe("agents.<custom>.notificationActions (custom-agent path)", () => {
  it("maps notificationActions and ambiguousPermissionMarker on custom agents", () => {
    // The custom-agent construction branch is separate from mergeAgentConfig;
    // before this mapping existed a from-scratch agent silently lost both keys.
    const agents = getAgents({
      agents: {
        myagent: {
          processMatch: "myagent",
          terminalRules: [],
          notificationActions: {
            approve: ["y"],
            deny: ["n"],
            permissionReplyPrelude: ["Escape"],
            answerPrelude: ["Escape"],
            replyOnQuestion: true,
            replyOnFinished: true,
          },
          ambiguousPermissionMarker: true,
        },
      },
    });
    const custom = agents.find((a) => a.name === "myagent");
    expect(custom?.notificationActions).toEqual({
      approve: ["y"],
      deny: ["n"],
      permissionReplyPrelude: ["Escape"],
      answerPrelude: ["Escape"],
      replyOnQuestion: true,
      replyOnFinished: true,
    });
    expect(custom?.ambiguousPermissionMarker).toBe(true);
  });

  it("leaves both unset on a custom agent that does not configure them", () => {
    const agents = getAgents({
      agents: {
        myagent: { processMatch: "myagent", terminalRules: [] },
      },
    });
    const custom = agents.find((a) => a.name === "myagent");
    expect(custom?.notificationActions).toBeUndefined();
    expect(custom?.ambiguousPermissionMarker).toBeUndefined();
  });

  it("parses unsafeReplyPattern from its config string form for a fully custom agent", () => {
    const agents = getAgents({
      agents: {
        myagent: {
          processMatch: "myagent",
          terminalRules: [],
          notificationActions: {
            approve: ["y"],
            replyOnFinished: true,
            unsafeReplyPattern: "/^\\s*!/",
          },
        },
      },
    });
    const custom = agents.find((a) => a.name === "myagent");
    expect(custom?.notificationActions?.unsafeReplyPattern).toBeInstanceOf(
      RegExp,
    );
    expect(custom?.notificationActions?.unsafeReplyPattern?.test("  !ls")).toBe(
      true,
    );
  });
});

describe("agents.<custom>.readyPattern (custom-agent path)", () => {
  // The merge path (override of a built-in) and the custom-agent path
  // (a brand-new agent with no built-in to merge into) are separate
  // branches in getAgents. The built-in override tests above cover the
  // merge path; these pin the custom-agent path so a typo there
  // wouldn't go unnoticed.
  it("parses readyPattern for a fully custom agent", () => {
    const agents = getAgents({
      agents: {
        myagent: {
          processMatch: "myagent",
          terminalRules: [],
          readyPattern: "/^READY>\\s*$/",
        },
      },
    });
    const custom = agents.find((a) => a.name === "myagent");
    expect(custom?.readyPattern?.test("READY> ")).toBe(true);
    expect(custom?.readyPattern?.test("READY> typed cmd")).toBe(false);
  });

  it("leaves readyPattern undefined when a custom agent omits it", () => {
    const agents = getAgents({
      agents: {
        myagent: {
          processMatch: "myagent",
          terminalRules: [],
        },
      },
    });
    const custom = agents.find((a) => a.name === "myagent");
    expect(custom?.readyPattern).toBeUndefined();
  });

  it("throws on an invalid readyPattern for a custom agent", () => {
    expect(() =>
      getAgents({
        agents: {
          myagent: {
            processMatch: "myagent",
            terminalRules: [],
            readyPattern: "/[unclosed/",
          },
        },
      }),
    ).toThrow(/Invalid regex/);
  });
});

describe("normalizeInvokeMode validation", () => {
  // normalizeInvokeMode is called via mergeAgentConfig (built-in override)
  // and the custom-agent path. These tests pin its three throw branches
  // so a user-supplied agents.<name>.invokeMode in ccmux.json fails fast
  // with an actionable message instead of surfacing as a runtime crash at
  // first invoke.

  it("throws when args is missing or empty", () => {
    expect(() =>
      getAgents({
        agents: {
          myagent: {
            processMatch: "myagent",
            terminalRules: [],
            invokeMode: {
              args: [],
              output: { kind: "stdout" },
            },
          },
        },
      }),
    ).toThrow(/args must be a non-empty argv array/);
  });

  it("throws on an invalid output.kind", () => {
    expect(() =>
      getAgents({
        agents: {
          myagent: {
            processMatch: "myagent",
            terminalRules: [],
            invokeMode: {
              args: ["myagent", "exec"],
              output: { kind: "bogus" as never },
            },
          },
        },
      }),
    ).toThrow(/output\.kind: must be one of/);
  });

  it("throws when output.kind=tmpfile is missing the {tmpfile} placeholder", () => {
    expect(() =>
      getAgents({
        agents: {
          myagent: {
            processMatch: "myagent",
            terminalRules: [],
            invokeMode: {
              args: ["myagent", "exec", "--no-tmpfile-placeholder"],
              output: { kind: "tmpfile" },
            },
          },
        },
      }),
    ).toThrow(/requires a \{tmpfile\} placeholder/);
  });
});

describe("forkableAgentNames", () => {
  it("lists only the built-ins that declare a forkCommand", () => {
    // Claude alone in v1: every other agent's behavior when resuming a LIVE
    // session is unverified (docs/agent-adapters.md#forking-a-session).
    expect(forkableAgentNames()).toEqual(["claude"]);
  });

  it("includes a custom agent configured with one", () => {
    // This is what makes the picker's Fork item appear for a custom agent,
    // so the escape hatch is not built-ins-only.
    const names = forkableAgentNames({
      agents: {
        mine: {
          processMatch: "mine",
          terminalRules: [],
          forkCommand: "mine --branch {id}",
        },
      },
    });
    expect(names).toContain("mine");
  });

  it("never throws on a malformed agents config", () => {
    // This runs on the PICKER AND SIDEBAR STARTUP PATH, which has no catch
    // above it: Commander's async action doesn't handle rejections and
    // src/index.ts installs no unhandledRejection hook. `getAgents` throws on
    // a bad config, so before this guard a single typo in ccmux.json turned
    // `ccmux picker` into a stack trace and an exit — and in the tmux popup
    // binding, a flash-and-close with no message at all.
    const broken = [
      // Custom agent with no processMatch.
      { agents: { mine: { forkCommand: "x --resume {id}" } } },
      // Unparseable regex.
      { agents: { mine: { processMatch: "([", terminalRules: [] } } },
    ];
    for (const prefs of broken) {
      expect(() => getAgents(prefs)).toThrow();
      expect(forkableAgentNames(prefs)).toEqual([]);
    }
  });

  it("hides an agent whose forkCommand could never be built", () => {
    // Truthiness was not enough: preferences are unvalidated JSON, so a
    // number, an object, whitespace, or a template missing {id} all read as
    // "has a forkCommand" and put an item in the menu that fails on click —
    // the exact "reads as broken" outcome hiding it is meant to avoid.
    const unusable: unknown[] = [
      123,
      {},
      [],
      " ",
      "{bin} --fork-session",
    ];
    for (const forkCommand of unusable) {
      const names = forkableAgentNames({
        agents: {
          claude: { forkCommand: forkCommand as string },
        },
      });
      expect(names).not.toContain("claude");
    }
  });

  it("drops a built-in whose forkCommand is overridden away", () => {
    // An empty string is the config-file way to say "do not offer this",
    // and it has to reach the picker as a hidden item rather than an item
    // that fails on click.
    const names = forkableAgentNames({
      agents: { claude: { forkCommand: "" } },
    });
    expect(names).not.toContain("claude");
  });
});
