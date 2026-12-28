/**
 * Turning a `ccmux batch` command line into the units it will spawn.
 *
 * Everything here runs before a daemon is contacted or anything is created,
 * and is the whole of `--dry-run`. It is read-only: the `gh` lookups and git
 * reads are the ones `POST /spawn` makes for itself, reused so that the plan
 * names what the daemon will actually do.
 *
 * The check that matters most is {@link findCollisions}. For a single spawn,
 * landing on a worktree that already exists is a feature (an explicit name,
 * `--issue` and `--pr` all REOPEN one), so the daemon does not refuse two
 * units that resolve to the same checkout: it silently puts two agents in it.
 */

import { statSync } from "node:fs";
import type { AgentDef } from "../lib/agents";
import { mapWithConcurrency } from "../lib/concurrency";
import { listSpawnableAgents, spawnBinaryFor } from "../lib/spawnable-agents";
import {
  resolveWorktreePath,
  validateWorktreeConfig,
  type WorktreeConfig,
} from "../lib/worktree-layout";
import {
  checkPRBranch,
  lookupIssue,
  lookupPR,
  prRepoMismatch,
  seedPrompt,
  untrackedPRBranch,
  type GhRun,
  type IssueSource,
  type PRSource,
} from "../daemon/gh-spawn-source";
import {
  buildAgentSpawnCommand,
  normalizePrompt,
  spawnCommandTooLarge,
} from "../daemon/spawn-command";
import {
  existingWorktreeFor,
  localBranchExists,
  pickIssueWorktree,
  resolveBase,
  resolveWorktreeName,
  slugForIssue,
  slugForPR,
} from "../daemon/worktree-create";
import {
  listWorktrees,
  runGit,
  type GitRun,
  type WorktreeEntry,
} from "../daemon/worktree-git";

/** `--var key=a,b`, split. */
export interface BatchVar {
  key: string;
  values: string[];
}

export interface BatchSpec {
  agents: string[];
  issues: number[];
  prs: number[];
  vars: BatchVar[];
  /** Template. */
  prompt?: string;
  /** Template, or `true` for a name derived from the prompt. */
  worktree?: string | true;
  base?: string;
  cwd: string;
}

/** One point of the cartesian product, templates filled in. */
export interface ExpandedUnit {
  index: number;
  agent: string;
  issue?: number;
  pr?: number;
  vars: Record<string, string>;
  prompt?: string;
  worktree?: string | true;
}

/** A unit that passed every check, with what the daemon will make of it. */
export interface PlannedUnit extends ExpandedUnit {
  worktreeName: string;
  /** Null when the daemon picks it along with a derived name. */
  branch: string | null;
  /** An existing checkout this unit will open instead of creating one. */
  reuses?: string;
  /** That checkout is the main one, which only an issue or PR may open. */
  reusesMain?: boolean;
  /** The name is a guess at a title and gets `-2`, `-3` when taken. */
  derivedName: boolean;
  /** What the agent opens with, the issue or PR lines included. */
  fullPrompt?: string;
}

export type PlanResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/** Set by the axes of their own, so `--var` cannot redefine them. */
const RESERVED_VARS = ["agent", "issue", "pr"];

/** `{{name}}` first, so an escaped one is never read as a variable. Braces
 *  around anything but a plain name are left alone: prompts carry JSON. */
const TEMPLATE_VAR =
  /\{\{([A-Za-z_][A-Za-z0-9_-]*)\}\}|\{([A-Za-z_][A-Za-z0-9_-]*)\}/g;

/** Parse one `--var key=a,b`. Throws with the message to show. */
export function parseVar(raw: string): BatchVar {
  const eq = raw.indexOf("=");
  const key = eq === -1 ? raw : raw.slice(0, eq);
  if (eq === -1 || !VAR_NAME.test(key)) {
    throw new Error(
      `Expected key=value[,value...] with a key of letters, digits, '-' and '_', got '${raw}'.`,
    );
  }
  if (RESERVED_VARS.includes(key)) {
    throw new Error(
      `'${key}' is already a variable of its own; pick another name.`,
    );
  }
  return { key, values: parseList(raw.slice(eq + 1)) };
}

/** Split a comma list, refusing blanks and repeats: each is a typo that
 *  would otherwise spawn an agent nobody meant to. */
export function parseList(raw: string): string[] {
  const values = raw.split(",").map((value) => value.trim());
  if (values.some((value) => value === "")) {
    throw new Error(`Empty value in '${raw}'.`);
  }
  const repeated = values.find((value, i) => values.indexOf(value) !== i);
  if (repeated !== undefined) {
    throw new Error(
      `'${repeated}' is listed twice. To repeat a unit, add a variable to tell them apart, such as --var try=1,2.`,
    );
  }
  return values;
}

/** The names a template uses that `known` does not have. */
function unknownVars(template: string, known: readonly string[]): string[] {
  const unknown = new Set<string>();
  for (const match of template.matchAll(TEMPLATE_VAR)) {
    if (match[2] !== undefined && !known.includes(match[2]))
      unknown.add(match[2]);
  }
  return [...unknown];
}

/** One pass, so a value that itself looks like `{x}` is never expanded. */
export function renderTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  return template.replace(
    TEMPLATE_VAR,
    (whole, escaped: string | undefined, name: string | undefined) =>
      escaped !== undefined ? `{${escaped}}` : (vars[name ?? ""] ?? whole),
  );
}

/** Check the command line against itself and expand it. Pure. */
export function expandBatch(spec: BatchSpec): PlanResult<ExpandedUnit[]> {
  const errors: string[] = [];
  const hasSource = spec.issues.length > 0 || spec.prs.length > 0;
  if (spec.issues.length > 0 && spec.prs.length > 0) {
    errors.push(
      "--issue and --pr cannot be used together: each brings its own worktree",
    );
  }
  if (hasSource && spec.worktree !== undefined) {
    errors.push(
      `${spec.prs.length > 0 ? "--pr" : "--issue"} cannot be used with --worktree: it decides the worktree and its name`,
    );
  }
  if (spec.prs.length > 0 && spec.base !== undefined) {
    errors.push(
      "--base cannot be used with --pr: the pull request's own head is what gets checked out",
    );
  }
  if (!hasSource && spec.worktree === undefined) {
    errors.push(
      "A batch needs a worktree per unit: pass --worktree [name], --issue or --pr",
    );
  }
  const keys = spec.vars.map((v) => v.key);
  for (const key of new Set(keys.filter((k, i) => keys.indexOf(k) !== i))) {
    errors.push(
      `--var ${key} is given twice; list its values in one: --var ${key}=a,b`,
    );
  }

  const known = [
    "agent",
    ...(spec.issues.length > 0 ? ["issue"] : []),
    ...(spec.prs.length > 0 ? ["pr"] : []),
    ...keys,
  ];
  for (const [flag, template] of [
    ["--prompt", spec.prompt],
    ["--worktree", spec.worktree],
  ] as const) {
    if (typeof template !== "string") continue;
    for (const name of unknownVars(template, known)) {
      errors.push(
        `Unknown variable {${name}} in ${flag} (known: ${known.join(", ")}). Write {{${name}}} for a literal {${name}}.`,
      );
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  type Point = Omit<ExpandedUnit, "index" | "prompt" | "worktree">;
  let points: Point[] = spec.agents.map((agent) => ({ agent, vars: {} }));
  const cross = <T>(values: T[], set: (point: Point, value: T) => Point) => {
    if (values.length > 0)
      points = points.flatMap((p) => values.map((value) => set(p, value)));
  };
  cross(spec.issues, (p, issue) => ({ ...p, issue }));
  cross(spec.prs, (p, pr) => ({ ...p, pr }));
  for (const { key, values } of spec.vars) {
    cross(values, (p, value) => ({ ...p, vars: { ...p.vars, [key]: value } }));
  }

  return {
    ok: true,
    value: points.map((point, i) => {
      const vars: Record<string, string> = {
        ...point.vars,
        agent: point.agent,
        ...(point.issue !== undefined ? { issue: String(point.issue) } : {}),
        ...(point.pr !== undefined ? { pr: String(point.pr) } : {}),
      };
      return {
        ...point,
        index: i + 1,
        prompt:
          spec.prompt === undefined
            ? undefined
            : renderTemplate(spec.prompt, vars),
        worktree:
          typeof spec.worktree === "string"
            ? renderTemplate(spec.worktree, vars)
            : spec.worktree,
      };
    }),
  };
}

export interface PlanDeps {
  agents: AgentDef[];
  /** The `command` preference: how the user launches Claude. */
  claudeCommand?: string;
  layout?: WorktreeConfig;
  gh?: GhRun;
  git?: GitRun;
  which?: (command: string) => string | null;
}

/** How many `gh` lookups run at once. */
const GH_CONCURRENCY = 5;

/** Resolve every unit against `gh`, git and the agent list, or say
 *  everything that is wrong at once. */
export async function planBatch(
  spec: BatchSpec,
  deps: PlanDeps,
): Promise<PlanResult<PlannedUnit[]>> {
  const expanded = expandBatch(spec);
  if (!expanded.ok) return expanded;
  const git = deps.git ?? runGit;
  const fail = (...errors: string[]) => ({ ok: false as const, errors });

  try {
    if (!statSync(spec.cwd).isDirectory())
      return fail(`Not a directory: ${spec.cwd}`);
  } catch {
    return fail(`Directory does not exist: ${spec.cwd}`);
  }
  const layoutError = validateWorktreeConfig(deps.layout);
  if (layoutError) return fail(layoutError);
  const worktrees = await listWorktrees(spec.cwd, git);
  const main = worktrees.find((entry) => entry.isMain && !entry.bare);
  if (!main) return fail(`Not inside a git repository: ${spec.cwd}`);
  const repo: Repo = {
    root: main.path,
    worktrees: worktrees.filter((entry) => !entry.bare),
    layout: deps.layout ?? {},
    git,
  };

  const errors: string[] = [];
  const agents = new Map<string, AgentDef>();
  const spawnable = new Set(
    listSpawnableAgents(deps.agents, {
      claudeCommand: deps.claudeCommand,
      which: deps.which,
    }).map((agent) => agent.name),
  );
  for (const name of spec.agents) {
    const agent = deps.agents.find((a) => a.name === name);
    if (!agent) errors.push(`Unknown agent: ${name}`);
    else if (!spawnable.has(name)) errors.push(`${name} is not on PATH`);
    else agents.set(name, agent);
  }

  if (spec.base !== undefined) {
    const base = await resolveBase(repo.root, spec.base, git);
    if (!base.ok) errors.push(base.error);
  }

  // Once per number, however many units share it. Errors are collected from
  // the results rather than as they land, so they read in the order typed.
  const issues = new Map<number, IssueSource>();
  const prs = new Map<number, PRSource>();
  const problems = [
    ...(await mapWithConcurrency(spec.issues, GH_CONCURRENCY, async (n) => {
      const found = await lookupIssue(spec.cwd, n, deps.gh);
      if (!found.ok) return found.error;
      issues.set(n, found.value);
      return null;
    })),
    ...(await mapWithConcurrency(spec.prs, GH_CONCURRENCY, async (n) => {
      const found = await lookupPR(spec.cwd, n, deps.gh);
      if (!found.ok) return found.error;
      const mismatch = await prRepoMismatch(repo.root, found.value, git);
      if (mismatch) return mismatch;
      const checked = await checkPRBranch(repo.root, found.value, git);
      if (!checked.ok) return checked.error;
      // The daemon opens an unproven branch that is checked out somewhere,
      // and refuses one that is not.
      const branch = found.value.headRefName;
      if (
        !checked.value.proven &&
        !repo.worktrees.some((entry) => entry.branch === branch) &&
        (await localBranchExists(repo.root, branch, git))
      ) {
        return untrackedPRBranch(found.value);
      }
      prs.set(n, found.value);
      return null;
    })),
  ];
  errors.push(...problems.filter((problem) => problem !== null));
  if (errors.length > 0) return { ok: false, errors };

  const planned: { unit: PlannedUnit; path: string | null }[] = [];
  for (const unit of expanded.value) {
    const agent = agents.get(unit.agent);
    if (!agent) continue;
    const source =
      unit.pr !== undefined
        ? { label: `PR #${unit.pr}`, found: prs.get(unit.pr) }
        : unit.issue !== undefined
          ? { label: `Issue #${unit.issue}`, found: issues.get(unit.issue) }
          : undefined;
    // The same rule `POST /spawn` seeds by: an agent that cannot start with
    // a prompt still gets its checkout, unless the user asked for a prompt.
    const canSeed =
      agent.promptCommand !== undefined || unit.prompt !== undefined;
    const fullPrompt =
      source?.found && canSeed
        ? seedPrompt(
            source.label,
            source.found.title,
            source.found.url,
            unit.prompt,
          )
        : unit.prompt;
    const problem =
      promptProblem(unit.prompt) ??
      commandProblem(agent, deps.claudeCommand, fullPrompt);
    if (problem) {
      errors.push(`Unit ${unit.index} (${unit.agent}): ${problem}`);
      continue;
    }
    const placed = await placeUnit(unit, repo, issues, prs);
    if (!placed.ok) {
      errors.push(`Unit ${unit.index} (${unit.agent}): ${placed.error}`);
      continue;
    }
    const { path, ...placement } = placed.value;
    planned.push({ unit: { ...unit, ...placement, fullPrompt }, path });
  }
  // One bad template usually fails every unit the same way.
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)] };

  const collisions = findCollisions(planned);
  if (collisions.length > 0) return { ok: false, errors: collisions };
  return { ok: true, value: planned.map(({ unit }) => unit) };
}

function promptProblem(prompt: string | undefined): string | undefined {
  const normalized = normalizePrompt(prompt);
  return normalized.ok ? undefined : normalized.error;
}

function commandProblem(
  agent: AgentDef,
  claudeCommand: string | undefined,
  prompt: string | undefined,
): string | undefined {
  const command = buildAgentSpawnCommand({
    agent,
    binary: spawnBinaryFor(agent, claudeCommand),
    prompt,
  });
  return command.ok ? spawnCommandTooLarge(command.value) : command.error;
}

interface Repo {
  root: string;
  worktrees: WorktreeEntry[];
  layout: WorktreeConfig;
  git: GitRun;
}

type Placement = Pick<
  PlannedUnit,
  "worktreeName" | "branch" | "reuses" | "reusesMain" | "derivedName"
> & {
  /** Where the checkout is or will be; null when the daemon numbers it. */
  path: string | null;
};

/** The worktree the daemon will land this unit in. */
async function placeUnit(
  unit: ExpandedUnit,
  repo: Repo,
  issues: Map<number, IssueSource>,
  prs: Map<number, PRSource>,
): Promise<{ ok: true; value: Placement } | { ok: false; error: string }> {
  const issue = unit.issue !== undefined ? issues.get(unit.issue) : undefined;
  const pr = unit.pr !== undefined ? prs.get(unit.pr) : undefined;
  if (typeof unit.worktree === "string" && unit.worktree.trim() === "") {
    return { ok: false, error: "--worktree expands to an empty name" };
  }
  const named = resolveWorktreeName(
    typeof unit.worktree === "string" ? unit.worktree : undefined,
    issue || pr ? undefined : unit.prompt,
    issue
      ? slugForIssue(issue.number, issue.title)
      : pr
        ? slugForPR(pr.number, pr.headRefName)
        : undefined,
  );
  if (!named.ok) return named;
  const destination = resolveWorktreePath(repo.root, named.name, repo.layout);
  if (!destination.ok) return destination;

  const reuse = (existing: { path: string } | null | undefined) =>
    existing
      ? { reuses: existing.path, reusesMain: existing.path === repo.root }
      : {};
  if (pr) {
    const branch = pr.headRefName;
    const existing = repo.worktrees.find((entry) => entry.branch === branch);
    return {
      ok: true,
      value: {
        worktreeName: named.name,
        branch,
        derivedName: false,
        path: existing?.path ?? null,
        ...reuse(existing),
      },
    };
  }
  if (issue) {
    const existing = pickIssueWorktree(
      issue.number,
      repo.worktrees.map((entry) => ({
        name: entry.path.slice(entry.path.lastIndexOf("/") + 1),
        path: entry.path,
        branch: entry.branch,
      })),
    );
    return {
      ok: true,
      value: {
        worktreeName: named.name,
        branch: existing ? existing.branch : null,
        derivedName: !existing,
        path: existing?.path ?? null,
        ...reuse(existing),
      },
    };
  }
  if (named.derived) {
    return {
      ok: true,
      value: {
        worktreeName: named.name,
        branch: null,
        derivedName: true,
        path: null,
      },
    };
  }
  const existing = await existingWorktreeFor(
    repo.root,
    named.name,
    repo.git,
    repo.layout,
  );
  if (!existing.ok) return existing;
  return {
    ok: true,
    value: {
      worktreeName: named.name,
      branch: existing.worktree?.branch ?? named.name,
      derivedName: false,
      path: existing.worktree?.path ?? destination.path,
      ...reuse(existing.worktree),
    },
  };
}

/**
 * Units that would share a checkout, one message per group.
 *
 * Compared on what the daemon normalizes a unit to, never on what was typed:
 * `Fix A` and `fix-a` are one worktree, and so are two long names that only
 * differ past the slug cap. A bare `--worktree` name is exempt, since the
 * daemon numbers those apart.
 */
function findCollisions(
  planned: { unit: PlannedUnit; path: string | null }[],
): string[] {
  const groups = new Map<string, PlannedUnit[]>();
  const add = (key: string, unit: PlannedUnit) => {
    groups.set(key, [...(groups.get(key) ?? []), unit]);
  };
  for (const { unit, path } of planned) {
    if (unit.issue !== undefined) add(`issue #${unit.issue}`, unit);
    // Case-folded: on a case-insensitive disk `Fix` and `fix` are one ref.
    else if (unit.branch !== null)
      add(`branch '${unit.branch.toLowerCase()}'`, unit);
    if (path !== null) add(`worktree ${path}`, unit);
  }
  const messages = new Map<string, string>();
  for (const [what, units] of groups) {
    if (units.length < 2) continue;
    const who = units.map((u) => `${u.index} (${describeUnit(u)})`).join(", ");
    if (messages.has(who)) continue;
    const hint =
      units[0].issue !== undefined || units[0].pr !== undefined
        ? "To run several agents on one, give each its own worktree: --var n=<number> --worktree '{agent}-{n}'"
        : "Use every axis in --worktree, such as '{agent}-...'";
    messages.set(
      who,
      `Units ${who} would share ${what}, putting ${units.length} agents in one checkout. ${hint}.`,
    );
  }
  return [...messages.values()];
}

/** A unit's axis values, `claude issue=12 topic=auth`. */
export function describeUnit(unit: ExpandedUnit): string {
  return [
    unit.agent,
    ...(unit.issue !== undefined ? [`issue=${unit.issue}`] : []),
    ...(unit.pr !== undefined ? [`pr=${unit.pr}`] : []),
    ...Object.entries(unit.vars).map(([key, value]) => `${key}=${value}`),
  ].join(" ");
}
