/**
 * `ccmux batch [agents]`: one spawned session per combination of agents,
 * issues, PRs and variables, each in its own worktree.
 *
 * A client-side loop over `POST /spawn`. The daemon stays a per-unit executor
 * with no idea a batch exists, so quitting this command stops the launching
 * and nothing else. Results are not collected: each session is an ordinary
 * one, read with `ccmux last` or watched with `ccmux wait`.
 *
 * stdout carries only the table; progress and errors go to stderr.
 */

import { Command, InvalidArgumentError } from "commander";
import { stripControlChars } from "../daemon/gh-spawn-source";
import { getAgents } from "../lib/agents";
import { getDaemonUrl } from "../lib/config";
import { daemonError } from "../lib/daemon-json";
import { getPreferences } from "../lib/preferences";
import { streamSessions } from "../lib/session-stream";
import {
  describeUnit,
  parseList,
  parseVar,
  planBatch,
  type BatchVar,
  type PlannedUnit,
} from "./batch-plan";
import { runPool, type LaunchResult, type PoolResult } from "./batch-pool";
import { ensureDaemon } from "./shared";
import {
  callerPane,
  daemonTmuxSocket,
  parseNumber,
  resolveSpawnCwd,
  type SpawnResponse,
} from "./spawn";

/** Commander reports only its own error class as a usage error. */
function asArgument<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new InvalidArgumentError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

function parseAgents(value: string): string[] {
  return asArgument(() => parseList(value));
}

/** `12,#15`, adding to an earlier use of the flag rather than dropping it. */
function parseNumbers(flag: string) {
  const parseOne = parseNumber(flag);
  return (value: string, previous: number[] = []): number[] => {
    const numbers = [
      ...previous,
      ...asArgument(() => parseList(value)).map((part) => parseOne(part)),
    ];
    // Checked again as numbers: `12,#12` are one issue spelled two ways.
    const repeated = numbers.find((n, i) => numbers.indexOf(n) !== i);
    if (repeated !== undefined) {
      throw new InvalidArgumentError(`#${repeated} is listed twice.`);
    }
    return numbers;
  };
}

function collectVar(value: string, previous: BatchVar[] = []): BatchVar[] {
  return [...previous, asArgument(() => parseVar(value))];
}

function parseMaxConcurrent(value: string): number {
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    throw new InvalidArgumentError("Expected a whole number, 1 or more.");
  }
  return Number(value);
}

/** Left-aligned columns, the last one unpadded. */
export function renderTable(rows: string[][]): string {
  const widths = rows[0].map((_, column) =>
    Math.max(...rows.map((row) => Bun.stringWidth(row[column]))),
  );
  return rows
    .map((row) =>
      row
        .map((cell, i) =>
          i === row.length - 1
            ? cell
            : cell + " ".repeat(widths[i] - Bun.stringWidth(cell)),
        )
        .join("  "),
    )
    .join("\n");
}

/** One line of a table, whatever the text is made of. */
function cell(text: string): string {
  return stripControlChars(text.replace(/\r?\n/g, "↵"));
}

/** Text for stderr. It can quote a branch name, which a fork's author picks. */
function printable(text: string): string {
  return text.split("\n").map(stripControlChars).join("\n");
}

function worktreeCell(unit: PlannedUnit): string {
  // Its path, since the name a new one would get is not what it is called.
  if (unit.reuses) {
    return `${unit.reuses} ${unit.reusesMain ? "(exists, main checkout)" : "(exists)"}`;
  }
  return unit.derivedName
    ? `${unit.worktreeName} (numbered if taken)`
    : unit.worktreeName;
}

/** What `--dry-run` prints: every unit, and exactly what it opens with. */
export function renderPlan(units: PlannedUnit[]): string {
  return renderTable([
    ["#", "UNIT", "WORKTREE", "BRANCH", "PROMPT"],
    ...units.map((unit) => [
      String(unit.index),
      cell(describeUnit(unit)),
      worktreeCell(unit),
      cell(unit.branch ?? "(as worktree)"),
      unit.fullPrompt === undefined ? "-" : cell(unit.fullPrompt),
    ]),
  ]);
}

/** The closing table. The pane leads: it is what `wait` and `last` take. */
export function renderSummary(
  units: PlannedUnit[],
  result: PoolResult,
  worktrees: ReadonlyMap<number, string>,
): string {
  return renderTable([
    ["PANE", "STATUS", "#", "UNIT", "WORKTREE"],
    ...units.map((unit, i) => {
      const report = result.units[i];
      return [
        report.paneId ?? "-",
        report.state,
        String(unit.index),
        cell(describeUnit(unit)),
        worktrees.get(i) ?? "-",
      ];
    }),
  ]);
}

export function batchExitCode(
  result: PoolResult,
  cancelled: "SIGINT" | "SIGTERM" | null,
): number {
  if (cancelled) return cancelled === "SIGINT" ? 130 : 143;
  const failed = result.units.some((unit) => unit.state === "failed");
  return failed || result.fatal !== undefined ? 1 : 0;
}

/** `POST /spawn` for one unit. Never throws. */
async function launchUnit(
  unit: PlannedUnit,
  request: { cwd: string; base?: string; callerPane?: string },
  onWorktree: (path: string) => void,
): Promise<LaunchResult> {
  const worktree =
    unit.worktree !== undefined
      ? {
          name: typeof unit.worktree === "string" ? unit.worktree : undefined,
          base: request.base,
        }
      : request.base !== undefined
        ? { base: request.base }
        : undefined;
  try {
    const response = await fetch(`${getDaemonUrl()}/spawn`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: unit.agent,
        cwd: request.cwd,
        prompt: unit.prompt,
        split: false,
        callerPane: request.callerPane,
        // A batch never takes the user's view away from them.
        detach: true,
        worktree,
        pr: unit.pr,
        issue: unit.issue,
      }),
    });
    if (!response.ok) {
      const error = await daemonError(response);
      return { ok: false, error: error ?? `HTTP ${response.status}` };
    }
    const data = (await response.json()) as SpawnResponse;
    // The one sign of a daemon too old for the flag, which drops it and
    // starts the agent in the checkout the batch was run from.
    if (!data.worktree) {
      return {
        ok: false,
        fatal: true,
        error:
          `the running ccmux daemon is too old for this and started the agent in ` +
          `${request.cwd} instead of a worktree (pane ${data.paneId}). ` +
          `Restart it with 'ccmux daemon restart'`,
      };
    }
    onWorktree(data.worktree.path);
    if (data.worktree.created === false) {
      console.error(
        `Reusing worktree ${data.worktree.path}` +
          (request.base !== undefined
            ? " (--base ignored: the worktree already existed)"
            : ""),
      );
    }
    for (const warning of data.warnings ?? []) {
      console.error(`Warning: ${printable(warning)}`);
    }
    return { ok: true, paneId: data.paneId };
  } catch (error) {
    return {
      ok: false,
      error:
        `lost the daemon while spawning: ${error instanceof Error ? error.message : String(error)} ` +
        `(the session may still have started; check 'ccmux show')`,
    };
  }
}

interface BatchOptions {
  cwd?: string;
  prompt?: string;
  worktree?: string | true;
  base?: string;
  issue?: number[];
  pr?: number[];
  var?: BatchVar[];
  maxConcurrent?: number;
  wait?: boolean;
  dryRun?: boolean;
}

export function createBatchCommand(): Command {
  return new Command("batch")
    .description(
      "Spawn one session per combination of agents, issues, PRs and variables, each in its own worktree",
    )
    .argument("[agents]", "Agents to spawn, comma-separated", parseAgents, [
      "claude",
    ])
    .option(
      "--prompt <template>",
      "Initial prompt; {agent}, {issue}, {pr} and every --var are filled in per session ({{name}} for a literal {name})",
    )
    .option(
      "--worktree [template]",
      "Worktree name, filled in the same way (derived from --prompt when omitted)",
    )
    .option(
      "--base <ref>",
      "Branch new worktrees from this ref (default: the repository's current branch)",
    )
    .option(
      "--issue <numbers>",
      "One session per issue, comma-separated, in a worktree named after it",
      parseNumbers("issue"),
    )
    .option(
      "--pr <numbers>",
      "One session per pull request, comma-separated, on its branch",
      parseNumbers("PR"),
    )
    .option(
      "--var <key=values>",
      "One session per value, comma-separated; repeat for more variables, which multiply",
      collectVar,
    )
    .option(
      "--max-concurrent <n>",
      "Hold the next session back while this many are working (one waiting for you does not count)",
      parseMaxConcurrent,
    )
    .option(
      "--wait",
      "Return once no session is working, rather than once all have started",
    )
    .option(
      "--dry-run",
      "Check everything and print the plan, creating nothing",
    )
    .option("--cwd <dir>", "Repository to work in")
    .action(async (agents: string[], options: BatchOptions) => {
      const cwd = resolveSpawnCwd(options.cwd);
      const issues = options.issue ?? [];
      const prs = options.pr ?? [];
      const hasWork =
        options.prompt !== undefined || issues.length > 0 || prs.length > 0;
      const idleFlag =
        options.maxConcurrent !== undefined
          ? "--max-concurrent"
          : options.wait
            ? "--wait"
            : undefined;
      if (idleFlag && !hasWork) {
        console.error(
          `${idleFlag} needs --prompt, --issue or --pr: without one no session starts working`,
        );
        process.exit(1);
      }

      const preferences = await getPreferences();
      const plan = await planBatch(
        {
          agents,
          issues,
          prs,
          vars: options.var ?? [],
          prompt: options.prompt,
          worktree: options.worktree,
          base: options.base,
          cwd,
        },
        {
          agents: getAgents(preferences),
          claudeCommand: preferences.command,
          layout: preferences.worktree,
        },
      );
      if (!plan.ok) {
        for (const error of plan.errors) console.error(printable(error));
        console.error("Nothing was spawned.");
        process.exit(1);
      }
      const units = plan.value;
      if (options.dryRun) {
        console.log(renderPlan(units));
        return;
      }

      // Past every refusal, so a typo never leaves a daemon behind.
      await ensureDaemon();
      const pane = callerPane(await daemonTmuxSocket());
      const worktrees = new Map<number, string>();

      const stop = new AbortController();
      let cancelled: "SIGINT" | "SIGTERM" | null = null;
      const cancel = (name: "SIGINT" | "SIGTERM") => {
        // A second one is for a spawn that will not finish.
        if (cancelled) process.exit(name === "SIGINT" ? 130 : 143);
        cancelled = name;
        console.error(
          "Stopping: no more sessions will be started, and those already running are left alone.",
        );
        stop.abort();
      };
      process.on("SIGINT", cancel);
      process.on("SIGTERM", cancel);

      const result = await runPool({
        units: units.map((unit, i) => ({
          startsWorking: unit.fullPrompt !== undefined,
          launch: () =>
            launchUnit(
              unit,
              { cwd, base: options.base, callerPane: pane },
              (path) => worktrees.set(i, path),
            ),
        })),
        maxConcurrent: options.maxConcurrent,
        wait: options.wait,
        stream: streamSessions,
        signal: stop.signal,
        onLaunched(i, launched) {
          const label = `[${i + 1}/${units.length}] ${cell(describeUnit(units[i]))}`;
          console.error(
            launched.ok
              ? `${label}: spawned in ${launched.paneId}`
              : `${label}: failed: ${printable(launched.error)}`,
          );
        },
      });

      if (result.fatal !== undefined) {
        console.error(`Stopped early: ${result.fatal}`);
      }
      const silent = result.units.filter((u) => u.state === "no session");
      if (silent.length > 0) {
        console.error(
          `No agent session appeared in ${silent.map((u) => u.paneId).join(", ")}: ` +
            `it may be asking whether to trust the folder, or have failed to start.`,
        );
      }
      const code = batchExitCode(result, cancelled);
      process.stdout.write(`${renderSummary(units, result, worktrees)}\n`, () =>
        process.exit(code),
      );
    });
}
