import { readRepoSourceCounts } from "./repo-source-counts";
import { statSync } from "node:fs";
import { basename, relative, isAbsolute, resolve } from "node:path";
import {
  DAEMON_PORT,
  DAEMON_HOST,
  HEARTBEAT_INTERVAL_MS,
  MAX_SEND_PASTE_CHARS,
  MAX_SEND_TEXT_CHARS,
  PREFS_FILE,
  resolvedHomeDir,
} from "../lib/config";
import {
  getPreferences,
  getPreferencesSync,
  PreferencesFileError,
  readPreferencesFile,
  type Preferences,
} from "../lib/preferences";
import {
  GITHUB_EXCLUDED_MESSAGE,
  githubExcludeFrom,
  type GithubExclude,
} from "../lib/github-exclude";
import {
  resolveWorktreePath,
  validateWorktreeConfig,
} from "../lib/worktree-layout";
import { listTmuxClientTtys } from "../lib/tmux-client";
import { tmuxArgv } from "../lib/tmux-exec";
import { INTERRUPT_KEY_GAP_MS, interruptKeySequence } from "../lib/interrupt";
import { attemptedTmuxSocketPath } from "../lib/tmux-socket";
import { findOrphanedTmuxServer } from "./orphaned-tmux-server";
import {
  capturePane,
  getPaneCurrentCommand,
  isPaneInMode,
  resolvePaneLocation,
  sendKeyToPane,
  sendLiteralToPane,
  sendPromptToPane,
} from "./pane-io";
import { isShellCommand, showsIdleClaudeComposer } from "./pane-classify";
import { resolveSessionRef } from "./session-ref";
import type { SessionRefResolution } from "./session-ref";
import { MAX_TURNS, parseTurnsField, renderTurns } from "./transcript-read";
import { readSessionTranscript } from "./transcript-readers";
import {
  AMBIGUOUS_WAIT_ERROR,
  checkForegroundLiveness,
  defuseLeadingTrigger,
  isAmbiguousWait,
  matchesUnsafeReplyPattern,
  stripControlChars,
} from "./send-guards";
import {
  composeHandoff,
  formatHandoffHeader,
  HandoffQueue,
  MAX_HANDOFF_ATTEMPTS,
  MAX_HANDOFF_NOTE_CHARS,
  normalizeHandoffSpawn,
  unsafeHandoffError,
} from "./handoff";
import {
  buildAgentForkCommand,
  buildAgentSpawnCommand,
  buildTmuxSpawnArgv,
  forkResumesByIdAlone,
  MAX_SPAWN_PROMPT_BYTES,
  normalizeBoolean,
  normalizeClientTty,
  normalizeModel,
  normalizePrompt,
  resolveSpawnFocusArgv,
  normalizeSplit,
  normalizeTarget,
  normalizeWorktreeRequest,
  spawnCommandTooLarge,
  substitutePlaceholders,
  NATIVE_SESSION_ID_PATTERN,
  type BuildResult,
  type SpawnPlacement,
  type SpawnSplit,
} from "./spawn-command";
import {
  createWorktree,
  ensureWorktreesExcluded,
  existingWorktreeFor,
  pickIssueWorktree,
  readCheckoutHead,
  resolveWorktreeName,
  slugForFork,
  slugForIssue,
  slugForPR,
  trackedWorktreeParentError,
  type WorktreeCreation,
} from "./worktree-create";
import {
  branchCheckedOutAt,
  checkPRBranch,
  configurePRBranch,
  prRepoMismatch,
  lookupIssue,
  lookupPR,
  preparePRBranch,
  runGh,
  seedPrompt,
  settleNoRemote,
  type GhRun,
  type PRSource,
} from "./gh-spawn-source";
import { getAgentDisplayName, getAgents, type AgentDef } from "../lib/agents";
import { summaryFromPaneTitle } from "../lib/pane-summary";
import { ownPublishedBuild, type PublishedBuild } from "../lib/build-identity";
import { listSpawnableAgents, spawnBinaryFor } from "../lib/spawnable-agents";
import {
  isBackgroundSession,
  isVisibleSession,
  type SessionManager,
  type SessionEvent,
} from "./sessions";
import type {
  SSEEvent,
  FinishedInvocationStatus,
  DaemonHealth,
  OrdinaryTmuxSession,
  TmuxSocketError,
} from "../types";
import type {
  BranchPR,
  Session,
  TmuxPane,
  EnrichedSession,
} from "../types/session";
import type { AttentionTracker } from "./attention-tracker";
import type { InvocationManager, InvocationEvent } from "./invocation-manager";
import { readInvocationResult } from "./invocation-results";
import { INVOCATION_ID_PATTERN } from "../lib/invoke-helpers";
import { noInvokeModeMessage } from "./invokers/helpers";
import { capabilitiesFor } from "./invokers/invoker";
import type { InvokeInput, InvokeResult } from "./invokers/types";
import type { HookAdapter } from "./hook-adapter";
import { defaultBranchOf } from "./default-branch";
import { PRResolver } from "./pr-resolver";
import { findOrdinaryTmuxSessions } from "./ordinary-tmux-sessions";
import {
  deriveProject,
  deriveProjectInfo,
  projectCache,
  worktreeFacts,
} from "./project-derivation";
import {
  searchTranscript,
  MIN_QUERY_LEN,
  SEARCH_CONCURRENCY,
  type SessionMatches,
} from "./transcript-search";
import {
  pathIsWithin,
  runPrune,
  scanRepos,
  type PRState,
  type PruneCandidate,
  type PruneScan,
  type WorktreeSession,
} from "./worktree-prune";
import {
  fetchPrune,
  listWorktrees,
  normalizePath,
  normalizePathAsync,
  readRepoPlacement,
  resolvePhysicalPath,
  runGit,
  runMetadataGit,
  type GitRun,
  type RepoPlacement,
} from "./worktree-git";
import { readWorktreeDetail } from "./worktree-detail";
import {
  Limiter,
  readIssueDetail,
  readPRDetail,
  type DetailAnswer,
  type IssueDetail,
  type PRDetail,
} from "./source-detail";
import {
  RepoFactsCache,
  wireRepoFacts,
  type RepoFactsResponse,
} from "./repo-facts";
import {
  countRepoWorktrees,
  listRepoWorktreeInventory,
  listAllWorktrees,
  type WorktreeCount,
  type WorktreeCountsResponse,
} from "./worktree-list";
import { listOpenPRs, type OpenPR, type PRListResponse } from "./pr-list";
import {
  listOpenIssues,
  type IssueListResponse,
  type OpenIssue,
} from "./issue-list";
import { RepoAnswerCache } from "./repo-answer-cache";
import { mapWithConcurrency } from "../lib/concurrency";
import {
  moveChangesToWorktree,
  readUncommitted,
  type CreateWorktree,
  type UntrackedMode,
} from "./worktree-move-changes";
import type {
  NotificationActionInput,
  NotificationActionResult,
} from "./notification-action";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Validate a wire `pr`/`issue` field. Absent stays absent; anything present
 * must be a positive whole number, because it goes straight into a `gh` argv
 * and into a directory name.
 */
function normalizeIssueNumber(
  value: unknown,
  field: string,
): BuildResult<number | undefined> {
  if (value === undefined || value === null)
    return { ok: true, value: undefined };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return {
      ok: false,
      error: `Invalid '${field}' field: expected a positive whole number`,
    };
  }
  return { ok: true, value };
}

/**
 * What a `withChanges` spawn relocated, echoed back on success.
 *
 * `moved` counts tracked files; `untracked` says which mode ran and which
 * paths it covered. `leftoverStash` is the one thing a SUCCESSFUL move can
 * still leave behind (the entry was applied but could not be dropped), and it
 * is reported so it can be cleaned up rather than found later as a mystery.
 * `flattenedIndex` says the staged/unstaged split could not be preserved.
 *
 * `source` names the checkout the work came out of. The caller cannot derive
 * it: on a `--fork` spawn the source is the forked session's directory, which
 * is resolved here and nowhere else.
 */
interface SpawnMoveReport {
  moved: number;
  source: string;
  untracked: { mode: UntrackedMode; files: string[] };
  leftoverStash?: string;
  flattenedIndex?: boolean;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

/**
 * The daemon's cached open PR for a branch, as the worktree scan wants it.
 *
 * `PRResolver` only ever holds OPEN pull requests (its lookup filters merged
 * and closed ones out), so a cache hit IS an open-PR answer. An entry whose
 * number cannot be read answers null rather than a PR-less "it's open": null
 * costs one `gh` call, which resolves the same question properly, while a
 * half-answer would reach the panel as a badge with nothing to show.
 */
export function cachedOpenPR(prs: BranchPR[] | null): PRState | null {
  for (const pr of prs ?? []) {
    const number = Number(pr.id);
    if (Number.isInteger(number) && number > 0) {
      return { number, url: pr.href, state: "OPEN" };
    }
  }
  return null;
}

/**
 * Sessions grouped by the checkout they live in, keyed by realpath-normalized
 * worktree root — the `sessionsFor` seam both worktree scans take. Shared so
 * the listing and the prune classification agree on what "a session in this
 * worktree" means.
 *
 * Subagents count. An Agent-tool teammate isolated into its own worktree is
 * not a session — it has no pid, no pane and no row of its own — so keying
 * strictly on `session.worktreeRoot` left every `agent-*` worktree looking
 * abandoned while three teammates were working in it: dead in the panel's
 * sort, invisible to the prune scan's session gate, and offered for a spawn
 * it already had. They are folded in as SYNTHETIC entries below.
 */
function worktreeSessionsByRoot(
  sessions: EnrichedSession[],
): Map<string, WorktreeSession[]> {
  const byWorktree = new Map<string, WorktreeSession[]>();
  const push = (root: string, entry: WorktreeSession): void => {
    const key = normalizePath(root);
    const list = byWorktree.get(key) ?? [];
    list.push(entry);
    byWorktree.set(key, list);
  };

  for (const session of sessions) {
    if (session.worktreeRoot) {
      push(
        session.worktreeRoot,
        worktreeSessionOf(session, session.tmuxTarget),
      );
    }
    for (const { path, entry } of subagentWorktreeSessions(
      session,
      session.tmuxTarget,
    )) {
      push(path, entry);
    }
  }
  return byWorktree;
}

/** A session as the worktree scans count it. */
function worktreeSessionOf(
  session: Readonly<Session>,
  tmuxTarget: string | null,
): WorktreeSession {
  return {
    id: session.id,
    agentType: session.agentType,
    status: session.status,
    tmuxPane: session.tmuxPane,
    tmuxTarget,
    pid: session.pid ?? null,
    // Carried, not filtered out: a background agent still has to GATE a
    // removal when it is working. What it must never get is the SIGTERM —
    // its pid belongs to Claude's supervisor, not to ccmux, exactly as
    // `handleKillSession` says.
    background: isBackgroundSession(session),
  };
}

/**
 * A session's live subagents that work in a worktree of their own, each as
 * a SYNTHETIC entry under its parent (see {@link worktreeSessionsByRoot}),
 * with the worktree it is in.
 */
function subagentWorktreeSessions(
  session: Readonly<Session>,
  tmuxTarget: string | null,
): Array<{ path: string; entry: WorktreeSession }> {
  const entries: Array<{ path: string; entry: WorktreeSession }> = [];
  // `session.subagents` only ever holds live ones — `updateSubagent` drops
  // an entry the moment it goes idle — so no status filter is needed here.
  for (const subagent of session.subagents) {
    if (!subagent.worktreePath) continue;
    entries.push({
      path: subagent.worktreePath,
      entry: {
        // Namespaced under the parent so it can never collide with a real
        // session id, and so the row says which orchestrator owns it.
        id: `${session.id}:${subagent.agentId}`,
        agentType: session.agentType,
        status: subagent.status,
        // The PARENT's pane deliberately: a subagent has none, and the
        // orchestrator is the only thing at that keyboard a human can talk
        // to. Jumping to a teammate's worktree row should land there.
        tmuxPane: session.tmuxPane,
        tmuxTarget,
        // No pid, and `background` for the same reason the Claude
        // background rows carry it: this must GATE a removal while it works,
        // and must never be signalled. The pid it would be signalled by
        // belongs to the parent, so a SIGTERM here would kill the
        // orchestrator to clean up a worktree.
        pid: null,
        background: true,
      },
    });
  }
  return entries;
}

/** A fork's shared deadline: each `group` is one set of reads under it. */
interface ForkBudget {
  group: () => ForkReads;
}

/** One set of a fork's reads under its shared deadline (`forkBudget`). */
interface ForkReads {
  git: GitRun;
  /** `promise`, or null (and timed out) once the deadline passes. */
  within: <T>(promise: Promise<T>) => Promise<T | null>;
  timedOut: () => boolean;
}

const FORK_BASE_ADVICE =
  `Pass '--base <ref>' to choose the start point yourself, or fork again ` +
  `once the source checkout can be read.`;

/** What `readGitInfo` asks `git -C <cwd>`: one line per argument. */
const GIT_INFO_ARGS = [
  "rev-parse",
  "--path-format=absolute",
  "--abbrev-ref",
  "HEAD",
  "--show-toplevel",
  "--git-dir",
  "--git-common-dir",
];

/** The answer to a request whose caller has hung up: nobody reads it. */
function callerGone(headers: Record<string, string>): Response {
  return new Response(null, { status: 499, headers });
}

/** `promise`'s value, or null if it has not settled within `ms`. */
async function settleWithin<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * SSE client connection
 */
interface SSEClient {
  id: string;
  controller: ReadableStreamDefaultController<string>;
}

/** Function to get the current pane cache from the daemon */
type PaneCacheGetter = () => Map<string, TmuxPane>;
type AgentLookup = (agentType: string) => AgentDef | undefined;
interface PaneSendDeps {
  sendLiteralToPane: typeof sendLiteralToPane;
  sendPromptToPane: typeof sendPromptToPane;
  /** Foreground-liveness probe for the handoff guard stack. Optional so every
   *  existing injection site (which predates `/handoff`) still type-checks;
   *  the real `getPaneCurrentCommand` is the fallback. */
  getPaneCommand?: (paneId: string) => Promise<string | null>;
  /** Pane-content probe for the handoff delivery gate. Optional for the same
   *  reason as `getPaneCommand`: every injection site that predates it still
   *  type-checks, and the real `capturePane` is the fallback. */
  capturePane?: (paneId: string, lines?: number) => Promise<string>;
  /** Named-key send for `POST /sessions/:id/interrupt`. Optional for the
   *  same reason; the real `sendKeyToPane` is the fallback. */
  sendKeyToPane?: (paneId: string, key: string) => Promise<boolean>;
  /** Copy-mode probe for the same route; the real `isPaneInMode` is the
   *  fallback. */
  isPaneInMode?: (paneId: string) => Promise<boolean>;
}

/** Runs one actionable-notification callback (constructed in `index.ts` with
 *  its effect deps, so the server stays dumb transport). See
 *  `notification-action.ts`. */
type NotificationActionRunner = (
  input: NotificationActionInput,
) => Promise<NotificationActionResult>;

/** Retracts a session's delivered notification (constructed in `index.ts`,
 *  sharing the delivery closure's backend/dbus state). Fired when the user
 *  focuses a pane whose session had pending attention. Fail-open. */
type NotificationRetractFn = (sessionId: string) => Promise<void>;

/** The session a `POST /spawn` fork continues from. The native id is carried
 *  alongside the session because it is what the fork command interpolates,
 *  and `resolveForkSource` has already established that it is present. */
interface ForkSource {
  session: Readonly<Session>;
  nativeSessionId: string;
}

/** A cwd's git facts, all derived from one `git rev-parse` call. */
interface GitInfo {
  branch: string | null;
  isWorktree: boolean;
  /** Root of the main checkout this cwd's repo hangs off, or null when
   *  unknown (not a repo, or a bare repo with no checkout). */
  mainRepoRoot: string | null;
  /** Root of the checkout the cwd sits in (`--show-toplevel`): the
   *  worktree's own directory, or the main checkout when it isn't one. */
  worktreeRoot: string | null;
}

interface GitInfoCacheEntry {
  info: GitInfo;
  expiresAt: number;
}

/** A cwd git can't answer for: not a repo, unborn HEAD, deleted dir. */
const UNKNOWN_GIT_INFO: GitInfo = {
  branch: null,
  isWorktree: false,
  mainRepoRoot: null,
  worktreeRoot: null,
};

/** What a row shows that git decides (see `DaemonServer.gitFacts`). */
type GitFacts = Pick<
  EnrichedSession,
  "project" | "gitBranch" | "isWorktree" | "mainRepoRoot" | "worktreeRoot"
>;

function sameGitFacts(a: GitFacts, b: GitFacts): boolean {
  return (
    a.project === b.project &&
    a.gitBranch === b.gitBranch &&
    a.isWorktree === b.isWorktree &&
    a.mainRepoRoot === b.mainRepoRoot &&
    a.worktreeRoot === b.worktreeRoot
  );
}

/**
 * `git rev-parse` echoes an option it doesn't understand back as a literal
 * output line AND exits 0, so an older git (or a shim that drops unknown
 * flags) would otherwise hand us `--git-common-dir` as if it were a path —
 * which compares unequal to the git dir and marks EVERY session a worktree.
 * Any answer starting with `--` is therefore unanswerable, not a path.
 */
function isEchoedFlag(line: string): boolean {
  return line.startsWith("--");
}

const GIT_INFO_CACHE_TTL_MS = 30_000;
/**
 * How long a connecting client's `init` waits for git to answer for the
 * cwds it has never seen. Past this, `init` goes out with those rows' log
 * facts, and each fills in when its git lands (`onGitAnswered`). A
 * latency choice, not a correctness one: nothing about ordering depends on
 * it. While git does not answer for a cwd, every client that connects waits
 * this long.
 */
const INIT_GIT_PREFETCH_MS = 3_000;
/** How often to sweep visible sessions' (cwd, branch) keys through the
 *  PR resolver. Sweeps are cheap (cache reads that never spawn git; only
 *  expired PR keys spawn gh), and worst-case PR staleness = resolver TTL +
 *  this interval. */
const PR_SWEEP_INTERVAL_MS = 2 * 60_000;

/**
 * How long a repo's `git fetch --prune` counts as fresh for worktree
 * classification. The fetch is the one network call in a prune scan; opening
 * the prune surface, backing out and opening it again is common enough that
 * paying for it every time is worth avoiding, while a branch deleted on the
 * remote in the last minute is not a case the list needs to catch instantly.
 */
const WORKTREE_FETCH_TTL_MS = 60_000;

/**
 * Seconds a prune request may take before the server drops its connection,
 * in place of the server-wide `idleTimeout` (30s), which Bun applies to a
 * handler that has not answered yet as well as to an idle socket. A scan's
 * worst case under `pruneDeadlines` is just past that, and a removal stops
 * agents and waits for them to exit on top of its own scan.
 */
const PRUNE_REQUEST_TIMEOUT_S = 90;

/**
 * How long one repo's open-PR or open-issue list is served from cache.
 *
 * Modelled on `worktreeFetchedAt` above, but it caches the ANSWER rather than
 * rate-limiting a side effect: `GET /prs` and `GET /issues` have nothing to do
 * but the `gh` call, so a hit has to be able to reply without one. That is
 * what makes a Tab rescope and a return-open free, which is why the TTL lives
 * here and no client keeps a cache of its own.
 */
const SOURCE_LIST_TTL_MS = 60_000;

/**
 * A failed list is held for a SHORT window, deliberately shorter than a
 * success.
 *
 * `pr-resolver.ts` backs failures off HARDER than successes, and is right to:
 * it refreshes in the background, where a doomed retry costs a spawn and buys
 * nothing. This one is in front of someone who is looking at the error and
 * fixing it (`gh auth login` in another pane), and their next open of the
 * panel is the retry. Long enough that a Tab or a reopen a second later does
 * not re-spawn a doomed `gh`; short enough that the fix shows.
 */
const SOURCE_LIST_FAILURE_TTL_MS = 15_000;

/** What one `listOpenPRs` call answers with. */
type PRListAnswer = Awaited<ReturnType<typeof listOpenPRs>>;

/** What one `listOpenIssues` call answers with. */
type IssueListAnswer = Awaited<ReturnType<typeof listOpenIssues>>;

/**
 * What every list and total answers for a repo in `github.exclude`, without
 * asking `gh`. Shaped as a failure for the same reason `noRemote` is: a
 * client older than the `excluded` field shows the `error`.
 */
const GITHUB_EXCLUDED_RESULT = {
  ok: false,
  error: GITHUB_EXCLUDED_MESSAGE,
  excluded: true,
} as const;

/**
 * How many per-item answers each detail cache (`GET /prs/detail`,
 * `GET /issues/detail`) keeps. Keys are `<root>#<n>` and grow with every row
 * a cursor settles on, so unlike the per-repo caches this one needs a bound.
 */
const DETAIL_CACHE_MAX = 200;

/** `gh ... view` detail reads running at once, across both detail routes and
 *  every client. The rest wait their turn. */
const DETAIL_GH_CONCURRENCY = 3;

/** How many repos one source list asks about at once, matching
 *  `worktree-list.ts`. Shared by `GET /prs` and `GET /issues`. */
const SOURCE_REPO_CONCURRENCY = 3;

/** Upper bound on worktrees one prune request may name. Far above any real
 *  repo's worktree count; exists so a malformed body can't ask the daemon to
 *  normalize an unbounded list. */
const MAX_PRUNE_PATHS = 500;

/** How long `POST /sessions/:id/restart` waits for the SIGTERMed agent to
 *  exit before refusing to type the resume command. */
const RESTART_EXIT_TIMEOUT_MS = 5_000;
/** How long restart then waits for the pane's shell to take the foreground
 *  back (it does a moment after the agent exits). */
const RESTART_SHELL_WAIT_MS = 1_000;

const MAX_INVOKE_TIMEOUT_MS = 30 * 60 * 1000;

/** Prefix `ClaudeInvoker` uses for its detached tmux session name. */
const INVOKE_SESSION_PREFIX = "ccmux-invoke-";

/**
 * Pull the `inv_...` invocation id out of a tmux session name when the
 * pane lives inside a `ccmux-invoke-<id>` detached session (the Claude
 * invoke path). Returns null for every normal user session name, and for
 * a malformed remainder that fails `INVOCATION_ID_PATTERN` (defense
 * against a user who happens to name a session `ccmux-invoke-foo`).
 */
function originInvocationIdFromSessionName(
  sessionName: string | null | undefined,
): string | null {
  if (!sessionName || !sessionName.startsWith(INVOKE_SESSION_PREFIX)) {
    return null;
  }
  const id = sessionName.slice(INVOKE_SESSION_PREFIX.length);
  return INVOCATION_ID_PATTERN.test(id) ? id : null;
}

/**
 * Map an `InvocationManager` lifecycle event to its flat SSE event. The
 * record's epoch-ms `startedAt` becomes an ISO string (consistent with
 * every other timestamp on the wire); the board derives the live age from
 * it. `started` carries no session/pane (unknowable at admission).
 */
export function invocationEventToSSE(event: InvocationEvent): SSEEvent {
  const { record } = event;
  const timestamp = new Date().toISOString();
  if (event.type === "started") {
    // Resolved here rather than on the board: a subprocess invoke never
    // becomes a daemon session, so this event is the only chance to give its
    // row the same git-aware project the repo's real sessions group under.
    // Synchronous (a memoized `.git` walk, no spawn) to keep the invocation
    // stream in strict order with `init` and `session_created`, which the
    // board's reconcile and Claude-invoke de-dup both depend on.
    const info = deriveProjectInfo(record.cwd, record.agent);
    return {
      type: "invocation_started",
      timestamp,
      invocationId: record.invocationId,
      agent: record.agent,
      cwd: record.cwd,
      startedAt: new Date(record.startedAt).toISOString(),
      project: info.project,
      isWorktree: info.isWorktree,
      mainRepoRoot: info.mainRepoRoot,
      worktreeRoot: info.worktreeRoot,
    };
  }
  // `finish()` always sets a terminal status before emitting `finished`,
  // so `running` is unreachable here; narrow to it defensively as `failed`.
  const status: FinishedInvocationStatus =
    record.status === "running" ? "failed" : record.status;
  return {
    type: "invocation_finished",
    timestamp,
    invocationId: record.invocationId,
    agent: record.agent,
    status,
    ...(record.durationMs !== undefined
      ? { durationMs: record.durationMs }
      : {}),
    ...(record.kind !== undefined ? { kind: record.kind } : {}),
  };
}
/**
 * Upper bound on `prompt` body bytes. Accommodates realistic piped
 * inputs (git diffs, test logs) while preventing a misbehaving caller
 * from streaming gigabytes of stdin into daemon memory. Symmetric with
 * the much-smaller send-to-session cap (10K) above, but invoke prompts
 * are expected to include diffs and file contents, so the budget is
 * wider.
 */
const MAX_INVOKE_PROMPT_BYTES = 256 * 1024;
const STATE_CHANGING_METHODS = new Set(["POST", "DELETE", "PUT", "PATCH"]);

/** Hostnames that legitimately address the loopback-bound daemon socket. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * Reject any non-loopback `Host` to defeat DNS rebinding: a browser lured to a
 * hostname rebound to 127.0.0.1 still sends that hostname in `Host`, and the
 * Origin guard doesn't cover GET (which can read pane contents). Missing Host is
 * allowed (browsers always send it, so it can't carry the attack).
 */
export function rejectNonLoopbackHost(req: Request): Response | null {
  const host = req.headers.get("Host");
  if (!host) return null;

  let hostname = host;
  if (hostname.startsWith("[")) {
    const close = hostname.indexOf("]");
    if (close !== -1) hostname = hostname.slice(1, close);
  } else {
    // A lone colon is a `:port` suffix; multiple colons is a bare IPv6
    // literal (`::1`) with no port, which we keep intact.
    const colon = hostname.indexOf(":");
    if (colon !== -1 && colon === hostname.lastIndexOf(":")) {
      hostname = hostname.slice(0, colon);
    }
  }

  if (LOOPBACK_HOSTS.has(hostname)) return null;

  return new Response("Invalid Host header", {
    status: 403,
    headers: { "Content-Type": "text/plain" },
  });
}

/**
 * Browsers always send `Origin` on cross-origin fetches with side effects;
 * ccmux's first-party CLIs and the in-process TUI never do. Treat any
 * state-changing request that carries an `Origin` header as a hostile
 * CSRF attempt and reject with 403 + no CORS allowance, so the browser's
 * own CORS layer also blocks the response from being read.
 */
export function rejectCrossOriginBrowser(req: Request): Response | null {
  const origin = req.headers.get("Origin");
  if (!origin) return null;

  let method = req.method;
  if (method === "OPTIONS") {
    const requested = req.headers.get("Access-Control-Request-Method");
    if (requested) method = requested.toUpperCase();
  }
  if (!STATE_CHANGING_METHODS.has(method)) return null;

  return new Response("Cross-origin requests are not allowed", {
    status: 403,
    headers: { "Content-Type": "text/plain" },
  });
}

/**
 * One session's normalized pane-title summary, from the pane the caller
 * already has in hand.
 *
 * The single derivation: `enrichSession` puts it on the wire and
 * `syncPaneSummaries` decides whether a change is worth a broadcast, and if
 * those two read the title differently a row either never updates or updates
 * forever.
 */
function paneSummaryOf(
  session: Session,
  paneInfo: TmuxPane | null | undefined,
): string | null {
  return summaryFromPaneTitle(
    session.agentType,
    paneInfo?.paneTitle ?? null,
    paneInfo?.currentPath ?? session.cwd,
  );
}

/**
 * The session ref in a path segment. A malformed escape (`%zz`) throws
 * URIError, which would escape `handleRequest` as a 500 carrying Bun's HTML
 * error page. The raw segment is a fine ref to try instead: it resolves or
 * 404s.
 */
function decodeRefSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * HTTP/SSE Server for the daemon
 */
export class DaemonServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private sessionManager: SessionManager;
  private sseClients: Map<string, SSEClient> = new Map();
  private heartbeatInterval: Timer | null = null;
  private prSweepInterval: Timer | null = null;
  private getPaneCache: PaneCacheGetter;
  private getAgentByType: AgentLookup;
  private visibleSessions = new Set<string>();
  private lastPaneMetadata = new Map<
    string,
    Pick<EnrichedSession, "summary" | "tmuxTarget"> | null
  >();
  /**
   * The project last put on the wire for each visible session, recorded by
   * `recordBroadcast`, cleared when the row leaves, and seeded by
   * `init` for a row nothing has been broadcast for yet. A row's
   * project can change with no event and no new git answer, when the walk
   * or another session's creation fills the shared project cache, so the
   * git and walk refreshes compare a row against this rather than against
   * what the cache held before (`projectRenamed`).
   */
  private lastProject = new Map<string, string>();
  /**
   * Visible sessions whose clients may not agree on the project: an `init`
   * carried one other than `lastProject`, so the record no longer speaks for
   * every client. `projectRenamed` treats such a row as renamed whatever the
   * record says, and the next broadcast of the row, which every client gets,
   * settles it (`recordBroadcast`).
   */
  private projectUnsettled = new Set<string>();
  /** Rotating start index for `sweepBranchPRs`, see its docstring. */
  private sweepOffset = 0;
  private gitInfoCache = new Map<string, GitInfoCacheEntry>();
  /** Whether the "git echoed our flags back" warning has already been said.
   *  Instance-scoped, which is per daemon process in production and keeps
   *  each test's server isolated. */
  private warnedAboutGitFlags = false;
  /** Coalesces concurrent lookups for one cwd onto a single git spawn. */
  private gitInfoInflight = new Map<string, Promise<GitInfo>>();
  /** {@link INIT_GIT_PREFETCH_MS}; an instance field so tests can set it. */
  private initPrefetchMs = INIT_GIT_PREFETCH_MS;
  /** Cache refreshes already scheduled to run after the current stack (see
   *  `scheduleRefresh`), so a burst of frames for one cwd starts one. */
  private queuedRefreshes = new Set<string>();
  /** `/repo-facts` caller directories resolved to a main checkout root. */
  private repoFactsRootCache = new Map<
    string,
    { root: string | null; expiresAt: number }
  >();
  private prResolver: PRResolver;
  private lastActivePaneId: string | null = null;
  /** The last completed scan's panes, and the ones an agent process is in. */
  private scannedPanes: readonly TmuxPane[] = [];
  private scannedAgentPaneIds: readonly string[] = [];
  /** What clients were last told (`ordinary_tmux_sessions`). */
  private ordinaryTmuxSessions: OrdinaryTmuxSession[] = [];
  /**
   * The tmux socket this daemon scans (`#{socket_path}`), resolved lazily and
   * cached. Exposed via `GET /server-info` so consumers can refuse a cross-server
   * `%N` (see the single-server invariant in pane-discovery.ts).
   */
  private serverSocketPath: string | null = null;
  /**
   * Why the tmux server could not be reached, and which socket was tried.
   * Null whenever the last probe succeeded. Served by `GET /server-info` so a
   * client can say "unreachable at <path>" instead of "no sessions".
   */
  private socketError: TmuxSocketError | null = null;
  /** The `/server-info` probe in flight, shared by every caller that arrives
   *  while it runs (see {@link getServerSocketPath}). */
  private socketProbe: Promise<string | null> | null = null;
  private static readonly MAX_SIDEBAR_SENDERS = 128;
  private lastSidebarState: {
    selectedSessionId: string | null;
    selectedHeaderKey: string | null;
    scrollTop?: number;
  } = { selectedSessionId: null, selectedHeaderKey: null };
  private sidebarSenderVersions = new Map<string, number>();
  private attentionTracker: AttentionTracker;
  private invocationManager: InvocationManager;
  private getHookAdapter: (agentName: string) => HookAdapter | null;
  private paneSendDeps: PaneSendDeps;
  /** Sessions with an interrupt request between its gates and its last key
   *  (see {@link handleInterruptSession}). */
  private interruptsInFlight = new Set<string>();
  /** Sessions being restarted: two overlapping restarts would interleave
   *  their resume commands on one prompt line. */
  private restartsInFlight = new Set<string>();
  private runNotificationAction: NotificationActionRunner | null;
  private retractNotification: NotificationRetractFn | null;
  /** Reads the daemon's live scan-health snapshot. Follows the getPaneCache /
   *  getAgentByType accessor pattern so the server never imports daemon state. */
  private getScanHealth: () => DaemonHealth;
  private headerPR = true;
  /**
   * The compiled `github.exclude` preference: the repos, by main checkout
   * root, that no background or list `gh` call is made for. Read before the
   * server answers anything (`loadGithubExclude` in the constructor), since
   * the first SSE `init` already starts PR lookups, and re-read wherever
   * `headerFacts.pr` is, so an edit applies without a restart. A plain field
   * so a test can stub it through `ServerInternals`.
   *
   * Every gate is HERE and in `RepoFactsCache`, and deliberately not inside
   * `PRResolver`: the prune scan reads PR state through that same resolver,
   * and a worktree is only safe to remove once GitHub has said its PR is not
   * open, excluded repo or not.
   */
  private githubExclude: GithubExclude;
  /** The raw value `githubExclude` was compiled from, to recompile (and
   *  report a problem) once per change rather than once per poll. */
  private githubExcludeRaw: string;
  /** Why `ccmux.json` could not be read last time, to report it once. */
  private preferencesProblem: string | null = null;
  /** Names this daemon instance on every `/repo-facts` answer (see
   *  `RepoFactsResponse.daemonId`). */
  private readonly daemonId = crypto.randomUUID();
  private repoFacts = new RepoFactsCache({
    roots: () => this.cachedSessionRepoRoots(),
    local: (root) => listRepoWorktreeInventory(root),
    excluded: (root) => this.githubExclude.matches(root),
    counts: async (root) =>
      settleNoRemote(root, await readRepoSourceCounts(root)),
    prs: (root, refresh) => this.openPRsFor(root, refresh),
    branchPRs: (root, branch, refresh) =>
      this.branchPRCache.answer(`${root}\0${branch}`, refresh === true, () =>
        listOpenPRs(root, undefined, branch),
      ),
    // Checked again at the `gh` call, which comes after two git reads. It
    // throws because a rejection is not cached, where a failure would be.
    defaultBranch: (root) =>
      defaultBranchOf(root, async (cwd, args) => {
        if (this.githubExclude.matches(root))
          throw new Error(GITHUB_EXCLUDED_MESSAGE);
        return runGh(cwd, args);
      }),
    issues: (root, refresh) => this.openIssuesFor(root, refresh),
    headerPR: async () => {
      const preferences = await this.reloadPreferences();
      this.headerPR = preferences.headerFacts?.pr !== false;
      return this.headerPR;
    },
  });

  startRepoFacts(): void {
    this.repoFacts.start();
  }

  private worktreeFetchedAt = new Map<string, number>();
  /** Each repo's `git fetch --prune` while it runs, keyed like
   *  `worktreeFetchedAt`. Never killed, so never started twice. */
  private worktreeFetchInflight = new Map<string, Promise<boolean>>();
  /**
   * How long each step of a prune scan waits before it fails closed. Fields
   * rather than constants so a test can watch a hang in milliseconds.
   */
  //
  // The steps run as locate/repoLookup (side by side), then fetch, then the
  // repo roots, then the repos (side by side), so the worst case is about
  // 3 + 8 + 2 + 20 = 33s. That has to fit the request's own timeout
  // (`PRUNE_REQUEST_TIMEOUT_S`) and the Worktrees panel's 60s
  // `SCAN_TIMEOUT_MS`, or a hang in one repo would cost the caller every
  // other repo's answer too.
  private pruneDeadlines = {
    /** Resolving one session's directory on disk. */
    locate: 2_000,
    /** git naming the repo a session is in, to bring that repo into scope. */
    repoLookup: 3_000,
    /** Any one read-only git call of the scan itself, killed past it. */
    git: 10_000,
    /** Waiting on `git fetch --prune`, which writes refs and is never killed. */
    fetch: 8_000,
    /** One repo's whole classification, abandoned past it. */
    repo: 20_000,
  };
  /** Every git read the prune scan makes, each bounded. */
  private readonly pruneGit: GitRun = (cwd, args) =>
    runGit(cwd, args, this.pruneDeadlines.git);
  /**
   * One budget for every git read a fork makes of its source checkout. The
   * picker waits 15s for a fork, so this leaves it time to receive the
   * refusal and the creation that follows. A field so tests can shorten it.
   */
  private forkSourceBudgetMs = 8_000;
  /** Share overlapping header reads; completed counts are not cached. */
  private worktreeCountsInflight = new Map<
    string,
    Promise<WorktreeCount | null>
  >();
  /**
   * One repo's open-PR answer, keyed by repo root.
   *
   * The concurrent misses this deduplicates are real and ordinary: a picker
   * and a sidebar with the panel open at once, a Tab rescope, a close and
   * reopen on a cold or expired entry, the panel's `r`, and any direct
   * caller. Why the entry holds the in-flight promise rather than only the
   * settled result, and every other rule the cache keeps, is documented once
   * on {@link RepoAnswerCache}.
   */
  private prListCache = new RepoAnswerCache<OpenPR[]>({
    ttlMs: SOURCE_LIST_TTL_MS,
    failureTtlMs: SOURCE_LIST_FAILURE_TTL_MS,
  });
  /** Repo facts' capped-list branch queries (`gh pr list --head`), on the
   *  repo-wide list's TTLs. The session resolver keeps its own cache. */
  private branchPRCache = new RepoAnswerCache<OpenPR[]>({
    ttlMs: SOURCE_LIST_TTL_MS,
    failureTtlMs: SOURCE_LIST_FAILURE_TTL_MS,
  });
  /**
   * The same, for open issues, and on the same TTLs.
   *
   * A separate instance rather than a shared one keyed by source, so a
   * refresh of one list cannot evict or re-spawn the other. Issues churn
   * slower than PRs, but a different number here would be one more thing to
   * justify with nothing observed to justify it.
   */
  private issueListCache = new RepoAnswerCache<OpenIssue[]>({
    ttlMs: SOURCE_LIST_TTL_MS,
    failureTtlMs: SOURCE_LIST_FAILURE_TTL_MS,
  });
  /**
   * One PR's or issue's detail, keyed `<root>#<n>`, on the list TTLs so a
   * row's body and its list entry go stale together. Bounded, see
   * {@link DETAIL_CACHE_MAX}. A refresh bypasses a fresh success exactly as
   * it does on `/prs`, so the PRs & issues view's `R` re-reads both.
   */
  private prDetailCache = new RepoAnswerCache<PRDetail>({
    ttlMs: SOURCE_LIST_TTL_MS,
    failureTtlMs: SOURCE_LIST_FAILURE_TTL_MS,
    maxEntries: DETAIL_CACHE_MAX,
  });
  private issueDetailCache = new RepoAnswerCache<IssueDetail>({
    ttlMs: SOURCE_LIST_TTL_MS,
    failureTtlMs: SOURCE_LIST_FAILURE_TTL_MS,
    maxEntries: DETAIL_CACHE_MAX,
  });
  private detailLimiter = new Limiter(DETAIL_GH_CONCURRENCY);
  /** The detail routes' runners: plain fields, so a test can stub them the
   *  way it stubs `homeDir`. */
  private detailGh: GhRun = runGh;
  private detailGit: GitRun = runMetadataGit;
  /**
   * Home directory, for the `project` $HOME-boundary guard (S4). A plain
   * field rather than a constructor param, so a test can stub it directly
   * the same way it reaches other private state through `ServerInternals` -
   * matches `DeriveProjectOptions.homeDir` in project-derivation.ts, which
   * exists for the identical reason: Bun's `os.homedir()` doesn't track a
   * test-time `process.env.HOME` override.
   *
   * Realpath'd once here, because what it is compared against (`mainRepoRoot`,
   * read from `git rev-parse --path-format=absolute`) already is: with a
   * symlinked home the equality and the descendant test below both miss and
   * the guard silently no-ops. @see resolvedHomeDir
   */
  private homeDir: string = resolvedHomeDir();
  /** What `/server-info` publishes as `build`: a plain field so a test can
   *  stand in for a daemon whose binary was uninstalled. */
  private publishedBuild: () => PublishedBuild = ownPublishedBuild;
  /**
   * Handoffs waiting for their target to finish its turn. Constructed in the
   * constructor rather than here because its expiry callback re-broadcasts the
   * affected session, which needs `this`.
   */
  private handoffQueue!: HandoffQueue;
  /**
   * One delivery at a time per TARGET session. The tail of each target's
   * chain, dropped once nothing is waiting behind it.
   *
   * A delivery is several awaits long (a liveness probe, a buffer load, a
   * paste, a deliberate 150ms gap, an Enter), and two handoffs that both saw
   * the same idle target used to run all of that concurrently: the pane got
   * two prompts back to back and each caller was told it delivered.
   */
  private handoffDeliveryChain = new Map<string, Promise<void>>();

  constructor(
    sessionManager: SessionManager,
    getPaneCache: PaneCacheGetter,
    getAgentByType: AgentLookup,
    attentionTracker: AttentionTracker,
    invocationManager: InvocationManager,
    getHookAdapter: (agentName: string) => HookAdapter | null,
    paneSendDeps: PaneSendDeps = { sendLiteralToPane, sendPromptToPane },
    runNotificationAction: NotificationActionRunner | null = null,
    retractNotification: NotificationRetractFn | null = null,
    getScanHealth: () => DaemonHealth = () => ({ degraded: false }),
  ) {
    this.sessionManager = sessionManager;
    this.getPaneCache = getPaneCache;
    this.getAgentByType = getAgentByType;
    this.attentionTracker = attentionTracker;
    this.invocationManager = invocationManager;
    this.getHookAdapter = getHookAdapter;
    this.paneSendDeps = paneSendDeps;
    this.runNotificationAction = runNotificationAction;
    this.retractNotification = retractNotification;
    this.getScanHealth = getScanHealth;

    this.handoffQueue = new HandoffQueue({
      onExpire: (record) => {
        console.log(
          `handoff: queued handoff from ${record.fromSessionId} to ${record.toSessionId} expired undelivered`,
        );
        this.rebroadcastSession(record.toSessionId);
      },
    });

    // Listen for session changes. Synchronous end to end: the frame is
    // projected from the state this event left, in the same tick, so frames
    // reach clients in the order the state changed (see `projectSession`).
    this.sessionManager.on("change", (event: SessionEvent) => {
      const sseEvent = this.sessionEventToSSE(event);
      if (sseEvent) this.broadcastEvent(sseEvent);
      // An agent that starts in an ordinary session takes that session's row
      // away with it, rather than at the next scan.
      if (event.session?.tmuxPane) this.syncOrdinaryTmuxSessions();
    });

    // Deliver-on-idle, and queue cleanup for a target that goes away. A
    // SEPARATE subscription from the SSE fan-out above: the broadcast must not
    // wait behind a tmux paste, and this must not be skipped when a session
    // isn't SSE-visible.
    this.sessionManager.on("change", (event: SessionEvent) => {
      void this.onSessionChangeForHandoff(event);
    });

    // Subscribe to invocation lifecycle, mirroring the sessionManager
    // subscription above. Broadcasts a flat `invocation_started` /
    // `invocation_finished` SSE event for every invoke (Claude included).
    // The server stays dumb transport here: the board's de-dup policy
    // (skip-and-wait for Claude, which renders as its real detached
    // session via `session_created`) lives in the TUI, not here.
    this.invocationManager.on("change", (event: InvocationEvent) => {
      this.broadcastEvent(invocationEventToSSE(event));
    });

    // PR lookups resolve in the background; when one lands a changed
    // value, re-broadcast the affected sessions so idle rows pick it up
    // without waiting for their next organic event.
    this.prResolver = new PRResolver({
      onChange: (cwd, branch) => {
        this.onBranchPRsChanged(cwd, branch);
      },
    });
    const { github } = getPreferencesSync();
    this.githubExcludeRaw = JSON.stringify(github ?? null);
    this.githubExclude = this.compileGithubExclude(github);
  }

  private compileGithubExclude(github: unknown): GithubExclude {
    const compiled = githubExcludeFrom(github, { home: this.homeDir });
    // The daemon log is where a hand-edited value is reported; `ccmux config
    // set` refuses the same values before they are written.
    for (const problem of compiled.problems) {
      console.warn(`ccmux: github.exclude: ${problem}`);
    }
    return compiled;
  }

  /**
   * The preferences as they are now, with `github.exclude` applied. A file
   * that can't be read or parsed (a stray comma) gives no preferences, like
   * {@link getPreferences}, but says nothing about the exclude list: the last
   * valid one stays, or one typo would ask GitHub about every excluded repo.
   */
  private async reloadPreferences(): Promise<Preferences> {
    try {
      const preferences = await readPreferencesFile();
      this.preferencesProblem = null;
      this.loadGithubExclude(preferences);
      return preferences;
    } catch (err) {
      if (!(err instanceof PreferencesFileError)) throw err;
      if (err.reason !== this.preferencesProblem) {
        this.preferencesProblem = err.reason;
        console.warn(
          `ccmux: github.exclude: cannot read ${PREFS_FILE}: ${err.reason}; keeping the last valid list`,
        );
      }
      return {};
    }
  }

  /**
   * Take `github.exclude` from a fresh read of the preferences. When it
   * changed, every visible row is re-sent: a repo just excluded loses its
   * badges now rather than at its next organic event, and one just let back
   * in starts its lookups.
   */
  private loadGithubExclude(preferences: Preferences): void {
    const raw = JSON.stringify(preferences.github ?? null);
    if (raw === this.githubExcludeRaw) return;
    this.githubExcludeRaw = raw;
    this.githubExclude = this.compileGithubExclude(preferences.github);
    for (const id of this.visibleSessions) this.rebroadcastSession(id);
  }

  /**
   * Whether the per-session PR lookup is off for `cwd` because its repo is
   * excluded. Read from the git cache alone (an expired entry still names
   * the right repo). With an exclude list set, a cwd git has not answered
   * for yet is treated as excluded: its repo is unknown, and the lookup
   * starts on the answer anyway. With none set this is always false, so
   * nothing changes for a user who never touches the setting.
   */
  private prLookupsExcluded(
    cwd: string,
    info: GitInfo | undefined = this.gitInfoCache.get(cwd)?.info,
  ): boolean {
    if (this.githubExclude.empty) return false;
    return !info || this.githubExclude.matches(info.mainRepoRoot);
  }

  /**
   * Touch every visible session's (cwd, branch) key so the PR resolver
   * refreshes expired entries even when no organic event re-enriches the
   * session. Results are discarded: the point is the `get()` side effect, and
   * any landed change broadcasts via onBranchPRsChanged.
   *
   * Deliberately not routed through `enrichSession`: the sweep needs a PR key,
   * not a fresh git read. It takes the branch straight from the git cache
   * (expired entries included, since a stale key still names the right branch
   * far more often than not) and falls back to the log-derived branch, so a
   * sweep never spawns git. Going through the enrich path instead meant every
   * sweep re-derived git for every distinct visible cwd, forever, on an
   * otherwise idle machine: the git TTL is far below this interval, so it was
   * always expired by sweep time.
   *
   * Iteration starts at a rotating offset into the visible-session list
   * instead of always position 0. `PRResolver.get()` bails out of starting a
   * refresh once its concurrency cap is saturated (`inflight.size >=
   * MAX_CONCURRENT_REFRESHES`), and that check races in list order: a fixed
   * start order means the same handful of leading sessions always win the
   * cap's slots and every key past them is starved forever. Advancing the
   * offset by exactly one session per sweep (not by the cap size) needs no
   * knowledge of the resolver's internal cap and stays correct even if that
   * cap changes: whichever key sits at the new offset is always first in
   * line, so it is guaranteed a refresh attempt that sweep if it is stale
   * (the cap is >= 1). Since the offset visits every list position once per
   * `len` sweeps, every visible key gets at least one refresh attempt within
   * `len` sweeps in the worst case, even though in practice a cap of 4
   * clears a cold cache much faster than that.
   */
  private sweepBranchPRs(): void {
    if (!this.headerPR) return;
    const paneCache = this.getPaneCache();
    const sessions = this.sessionManager
      .getSessions()
      .filter((s) => this.visibleSessions.has(s.id));
    const len = sessions.length;
    if (len === 0) return;
    for (let i = 0; i < len; i++) {
      const session = sessions[(this.sweepOffset + i) % len];
      const cwd = this.effectiveCwd(session, paneCache);
      if (this.prLookupsExcluded(cwd)) continue;
      const branch =
        this.gitInfoCache.get(cwd)?.info.branch ?? session.gitBranch;
      this.prResolver.get(cwd, branch);
    }
    this.sweepOffset = (this.sweepOffset + 1) % len;
  }

  /** Where a session really lives: the pane's cwd (real shell state) when it
   *  has a live pane, else the log-derived cwd. */
  private effectiveCwd(
    session: Session,
    paneCache: Map<string, TmuxPane>,
  ): string {
    const paneInfo = session.tmuxPane ? paneCache.get(session.tmuxPane) : null;
    return paneInfo?.currentPath ?? session.cwd;
  }

  private onBranchPRsChanged(cwd: string, branch: string): void {
    const timestamp = new Date().toISOString();
    const paneCache = this.getPaneCache();
    for (const session of this.sessionManager.getSessions()) {
      if (!this.visibleSessions.has(session.id)) continue;
      // Cheap pre-filter on cwd before projecting: on a cold cache this
      // handler fires once per changed key, so projecting every visible
      // session here is sessions × keys calls.
      if (this.effectiveCwd(session, paneCache) !== cwd) continue;
      const projected = this.projectSession(session);
      if (projected.gitBranch !== branch) continue;
      // Recorded only here, as it is sent: a session this loop skips must
      // keep whatever the last real broadcast told the clients.
      this.recordBroadcast(projected);
      this.broadcastEvent({
        type: "session_updated",
        timestamp,
        session: projected,
      });
    }
  }

  /**
   * Branch + worktree for a cwd, cached and coalesced. Enrichment fans out
   * over every visible session at once (`enrichSessions`), and sessions
   * cluster on a handful of repos, so without the in-flight map an SSE `init`
   * fires one git spawn per session instead of one per distinct cwd.
   */
  private async getGitInfo(cwd: string): Promise<GitInfo> {
    const cached = this.gitInfoCache.get(cwd);
    if (cached && cached.expiresAt > Date.now()) return cached.info;

    const inflight = this.gitInfoInflight.get(cwd);
    if (inflight) return inflight;

    const pending = this.resolveGitInfo(cwd);
    this.gitInfoInflight.set(cwd, pending);
    return pending;
  }

  /**
   * Resolve and cache one cwd's git info. Never rejects, so a poisoned promise
   * can't be shared by every coalesced caller.
   *
   * A thrown spawn (git missing, fork failure) is deliberately not cached: it
   * says nothing about this cwd, so the next call retries. A non-zero exit
   * (not a repo, deleted dir, unborn HEAD) is a real answer and is cached.
   */
  private async resolveGitInfo(cwd: string): Promise<GitInfo> {
    let info: GitInfo;
    let previous: GitInfo | undefined;
    try {
      info = await this.readGitInfo(cwd);
      previous = this.gitInfoCache.get(cwd)?.info;
      // Stamped after the spawn, so a slow git can't hand back an entry that
      // is already most of the way through its TTL.
      this.gitInfoCache.set(cwd, {
        info,
        expiresAt: Date.now() + GIT_INFO_CACHE_TTL_MS,
      });
    } catch {
      return UNKNOWN_GIT_INFO;
    } finally {
      this.gitInfoInflight.delete(cwd);
    }
    // Outside the try above: the prune scan and the fork base wait on this
    // lookup, and a broadcast that throws must not turn git's answer into
    // "not a repository" for them.
    try {
      this.onGitAnswered(cwd, previous, info);
    } catch (err) {
      console.error(
        `ccmux: re-broadcast after git answered for ${cwd} failed:`,
        err,
      );
    }
    return info;
  }

  /**
   * Read a cwd's branch, checkout root, worktree flag and main checkout root
   * with a single spawn: `rev-parse` prints one line per argument, in
   * argument order.
   *
   * `--path-format=absolute` (git >= 2.31) is what makes the two dir answers
   * comparable. Without it git prints a repo root's git dir as a bare `.git`
   * and the common dir relative to the cwd, and it resolves those against
   * its own realpath'd getcwd() while ccmux would resolve them against the
   * cwd STRING — so a plain checkout reached through a symlinked path could
   * compare unequal and read as a worktree. An older git doesn't fail on the
   * flag, it echoes it as an EXTRA stdout line (still answering the rest),
   * so the affected band emits 5 lines, not 4; the `isEchoedFlag` check
   * below runs BEFORE the line-count gate for exactly that reason and turns
   * it into "no git facts" rather than "everything is a worktree" (or, if
   * it ran after, an unreachable warning masked by the length gate).
   *
   * Past the echoed-flag check, gated on exit 0 AND exactly four lines. The
   * exit-code check is what actually guards against a phantom `HEAD`
   * branch: a bare repo with an unborn HEAD still prints one stdout line
   * per argument ("HEAD" and the literal flags) while exiting 128, so a
   * line-count-only gate would parse that as a real answer and misreport
   * the branch. The line-count gate stays as defense-in-depth on top of the
   * exit-code check, not as a substitute for it. A detached HEAD in a real
   * repo still reports the literal `HEAD` (exit 0), which is pre-existing
   * behavior and unchanged.
   */
  private async readGitInfo(cwd: string): Promise<GitInfo> {
    const proc = Bun.spawn(
      ["git", "-C", cwd, ...GIT_INFO_ARGS],
      // stderr is never read, so don't pay for a pipe on this path.
      { stdout: "pipe", stderr: "ignore" },
    );
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    return this.parseGitInfo(cwd, exitCode, stdout);
  }

  /** `readGitInfo`'s reading of git's answer, shared with the fork's bounded
   *  lookup (`forkGitInfo`) so the two can never disagree about a cwd. */
  private parseGitInfo(cwd: string, exitCode: number, stdout: string): GitInfo {
    const lines = stdout
      .trim()
      .split("\n")
      .map((l) => l.trim());
    // Checked before, and independent of, the line-count gate below: real
    // old git doesn't just fail to answer `--path-format` — it echoes the
    // unrecognized flag back as an EXTRA stdout line and still answers the
    // rest, so the affected band emits 5 lines, not 4. Gating on exit 0 and
    // exactly 4 lines first meant that shape hit the length check and
    // returned before this code ever ran, so the warning below could never
    // fire for the real-world case it exists to explain.
    if (exitCode === 0 && lines.some(isEchoedFlag)) {
      // Refusing the reply is right, but silently: every row loses its branch
      // and worktree marker with nothing on screen explaining why. Say it
      // once — the cause is the git binary, so it is the same answer for
      // every cwd on this machine and repeating it per lookup would be noise.
      if (!this.warnedAboutGitFlags) {
        this.warnedAboutGitFlags = true;
        console.warn(
          "ccmux: `git rev-parse` echoed an option back instead of answering it, " +
            "so branch and worktree info are unavailable. This usually means git is " +
            "older than 2.31 (no `--path-format`), or a wrapper on PATH is dropping " +
            "unknown flags. `git --version` should be 2.31 or newer.",
        );
      }
      return UNKNOWN_GIT_INFO;
    }
    if (exitCode !== 0 || lines.length !== 4) return UNKNOWN_GIT_INFO;
    const [branch, topLevel, gitDir, commonDir] = lines;
    return {
      branch: branch || null,
      worktreeRoot: topLevel || null,
      ...worktreeFacts(cwd, gitDir, commonDir, topLevel),
    };
  }

  /**
   * The project name git's answer would give, or null to fall through to
   * `deriveProject`'s $HOME-bounded walk (S4).
   *
   * `git rev-parse` has no notion of `$HOME` as a ceiling, so a literal
   * `~/.git` (someone ran `git init` directly in their home directory for
   * dotfiles) resolves `mainRepoRoot` to `$HOME` for every directory
   * beneath it. Trusting that here would collapse every non-repo directory
   * under home into one group named after the home directory - exactly the
   * regression `deriveProject`'s own stop-at-`$HOME` guard
   * (project-derivation.ts) was written to prevent, just reached through
   * the git-info path instead of the filesystem walk.
   *
   * Only a strict descendant of `$HOME` triggers the bypass: a session
   * whose effective cwd IS `$HOME` still gets git's answer (matching
   * `deriveProject`'s own cwd === homeDir carve-out), and the common
   * bare-repo dotfiles pattern (`~/.cfg --bare` with a worktree at `$HOME`)
   * has `mainRepoRoot` at the bare repo's own path, never literally
   * `$HOME`, so it is unaffected.
   */
  private gitProjectName(
    mainRepoRoot: string | null,
    cwd: string,
  ): string | null {
    if (!mainRepoRoot) return null;
    if (mainRepoRoot === this.homeDir && this.isStrictDescendantOfHome(cwd)) {
      return null;
    }
    return basename(mainRepoRoot);
  }

  private isStrictDescendantOfHome(cwd: string): boolean {
    const rel = relative(this.homeDir, cwd);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  }

  /**
   * A session as its SSE frames carry it, projected from what the daemon
   * holds right now, with no I/O and no await. Every session frame (`init`
   * rows, `session_created`, `session_updated`) is built here in the same
   * tick it is sent, so a frame can never mix two points in time, and frames
   * reach clients in the order the state changed: a removal cannot be
   * overtaken by its row's create, nor a pane move by the pane it left.
   *
   * Git is read from the cache, an expired entry included (a branch rarely
   * changes inside the TTL, and stale beats waiting), the project from the
   * project cache, and PRs from the PR cache. A missing or expired git entry
   * starts one coalesced lookup, as main's enrichment always has, and is not
   * waited on. Nothing else here does I/O: the filesystem walk that names a
   * non-repo directory and the `gh` lookup are refreshes, scheduled to run
   * once the frame has gone (`scheduleRefresh`), and only once git has
   * answered. With a fresh entry it has; with a cold or stale one, the PR
   * lookup waits for the answer to this projection's own git lookup, and the
   * walk for `onGitAnswered`. The lookup takes the branch git names, or the
   * session's own when git names none, as main's does. Until a cwd has ever
   * been answered, its rows carry the session's own log facts.
   */
  private projectSession(
    session: Readonly<Session>,
    asksForPRs = true,
  ): EnrichedSession {
    const paneInfo = this.paneOf(session);
    const cwd = paneInfo?.currentPath ?? session.cwd;
    const cached = this.gitInfoCache.get(cwd);
    const projected = this.composeSession(session, paneInfo, cached?.info);
    if (!cached || cached.expiresAt <= Date.now()) {
      // Chained here rather than run for every git answer: a lookup a
      // local-only caller starts (`GET /worktrees`) must not start PR ones.
      void this.getGitInfo(cwd).then((info) => {
        if (asksForPRs) this.refreshPRs(cwd, info.branch ?? session.gitBranch);
      });
    } else {
      if (asksForPRs) this.refreshPRs(cwd, projected.gitBranch);
      this.nameUnplacedDir(cwd, cached.info, session.project);
    }
    return projected;
  }

  /**
   * Run a cache refresh after the stack that sent the frame is done: a
   * `gh` spawn or a filesystem walk does not belong on it, and a walk on a
   * stalled mount would hold every client. Deduped per key until it runs.
   */
  private scheduleRefresh(key: string, run: () => void): void {
    if (this.queuedRefreshes.has(key)) return;
    this.queuedRefreshes.add(key);
    queueMicrotask(() => {
      this.queuedRefreshes.delete(key);
      try {
        run();
      } catch (err) {
        console.error("ccmux: cache refresh failed:", err);
      }
    });
  }

  /** Refresh the PRs for the branch a git answer gives `cwd` (or, when it
   *  names none, the session's own), for a row the daemon sends. */
  private refreshPRs(cwd: string, branch: string | null): void {
    if (!this.headerPR || !branch || this.prLookupsExcluded(cwd)) return;
    this.scheduleRefresh(`pr\0${cwd}\0${branch}`, () => {
      if (!this.prLookupsExcluded(cwd)) this.prResolver.get(cwd, branch);
    });
  }

  /**
   * A session with git's answer for where it lives, for the HTTP endpoints
   * that read worktree and repo facts off it. Waits for git as main always
   * has, and projects against the pane read before that wait, so the answer
   * is about the cwd it was asked for.
   */
  private async enrichSession(
    session: Session,
    localOnly = false,
  ): Promise<EnrichedSession> {
    const paneInfo = this.paneOf(session);
    const cwd = paneInfo?.currentPath ?? session.cwd;
    const gitInfo = await this.getGitInfo(cwd);
    // git has answered, so this does what main always did after the same
    // wait: walk a directory it places in no repository for its project,
    // and look up PRs for the branch it names (the session's own when it
    // names none).
    if (this.gitProjectName(gitInfo.mainRepoRoot, cwd) === null) {
      deriveProject(cwd, session.project, { homeDir: this.homeDir });
    }
    if (!localOnly && this.headerPR && !this.prLookupsExcluded(cwd, gitInfo)) {
      this.prResolver.get(cwd, gitInfo.branch ?? session.gitBranch);
    }
    return this.composeSession(session, paneInfo, gitInfo, localOnly);
  }

  private paneOf(session: Readonly<Session>): TmuxPane | null {
    return session.tmuxPane
      ? (this.getPaneCache().get(session.tmuxPane) ?? null)
      : null;
  }

  /**
   * The wire shape of a session, from its pane and git's answer for the cwd
   * that pane is in. `gitInfo` undefined means git has never answered for
   * that cwd: the row carries the session's own branch and project, and
   * nothing walks the filesystem for it, since a cwd git has not answered
   * for may sit on a mount that is not answering either.
   */
  private composeSession(
    session: Readonly<Session>,
    paneInfo: TmuxPane | null,
    gitInfo: GitInfo | undefined,
    localOnly = false,
  ): EnrichedSession {
    const tmuxTarget = paneInfo?.target ?? null;
    const paneCwd = paneInfo?.currentPath ?? null;
    const effectiveCwd = paneCwd ?? session.cwd;
    const facts = this.gitFacts(session, effectiveCwd, gitInfo);
    // The cached value only. Refreshes start elsewhere, once git has
    // answered, and onBranchPRsChanged re-broadcasts when one lands a new
    // value. The exclude check is not redundant with the ones on the
    // lookups: a prune scan fills this same cache for an excluded repo.
    const branchPRs =
      localOnly ||
      !this.headerPR ||
      this.prLookupsExcluded(effectiveCwd, gitInfo)
        ? null
        : this.prResolver.peek(effectiveCwd, facts.gitBranch);
    // Derived exactly like tmuxTarget, off the same paneInfo: a Claude
    // invoke runs inside a `ccmux-invoke-<id>` detached session, so the
    // pane's sessionName carries the invocation id. No cold-cache
    // listTmuxPanes fallback: enrichSession re-runs on every
    // session_updated and an active invoke ticks continuously, so a cold
    // cache resolves on the next tick.
    const originInvocationId = originInvocationIdFromSessionName(
      paneInfo?.sessionName,
    );

    // Synchronous map read, and omitted entirely when nothing is queued (the
    // overwhelmingly common case), so the field costs nothing on the wire for
    // sessions it doesn't apply to.
    const queued = this.handoffQueue.peek(session.id);

    return {
      ...session,
      tmuxTarget,
      paneCwd,
      paneTitle: paneInfo?.paneTitle ?? null,
      summary: paneSummaryOf(session, paneInfo),
      ...facts,
      branchPRs,
      originInvocationId,
      ...(queued
        ? {
            pendingHandoff: {
              fromSessionId: queued.fromSessionId,
              queuedAt: new Date(queued.queuedAt).toISOString(),
            },
          }
        : {}),
    };
  }

  /**
   * What a row shows that git decides, for the cwd it lives in, from memory
   * alone. `gitInfo` undefined (git has never answered there) gives the
   * session's own branch and project.
   */
  private gitFacts(
    session: Readonly<Session>,
    effectiveCwd: string,
    gitInfo: GitInfo | undefined,
  ): GitFacts {
    if (!gitInfo) {
      return {
        project: session.project,
        gitBranch: session.gitBranch,
        isWorktree: false,
        mainRepoRoot: null,
        worktreeRoot: null,
      };
    }
    return {
      // One read, one answer: when git resolved this cwd, the repo name is
      // the main checkout's basename from that SAME read, so `project` and
      // the worktree facts below cannot contradict each other.
      //
      // Deriving them separately did contradict, and permanently: git info
      // expires after 30s while `deriveProject`'s cache never evicts, so a
      // cwd that becomes a worktree after its first enrich (git allows
      // `worktree add` into an existing empty directory) kept grouping under
      // the stale name for the daemon's whole life while its label named the
      // new repo. `deriveProject`'s walk remains the name for the cwds git
      // can't answer for (not a repo, bare repo, deleted directory) AND for
      // the cwds `gitProjectName` refuses to bless (a literal `~/.git`
      // repo, S4), read here from its cache only: the walk runs once git
      // has said so, never on a projection (`enrichSession`,
      // `walkProject`), and the session's own project stands in until then.
      project:
        this.gitProjectName(gitInfo.mainRepoRoot, effectiveCwd) ??
        projectCache.get(effectiveCwd)?.project ??
        session.project,
      gitBranch: gitInfo.branch ?? session.gitBranch,
      isWorktree: gitInfo.isWorktree,
      mainRepoRoot: gitInfo.mainRepoRoot,
      worktreeRoot: gitInfo.worktreeRoot,
    };
  }

  /**
   * Push one session's current enrichment to every SSE client. Used when
   * something OUTSIDE the session's own state changed what clients should see
   * about it (a handoff queued, delivered or expired, a git answer or walk
   * that renamed it), where no `SessionManager` event is coming.
   *
   * `asksForPRs` false for a re-send a cache refresh caused (a git answer,
   * the walk): whoever started that refresh may show no PRs at all, and the
   * row's own demand has asked already.
   */
  private rebroadcastSession(sessionId: string, asksForPRs = true): void {
    const session = this.sessionManager.getSession(sessionId);
    if (!session || !this.visibleSessions.has(sessionId)) return;
    const projected = this.projectSession(session, asksForPRs);
    this.recordBroadcast(projected);
    this.broadcastEvent({
      type: "session_updated",
      timestamp: new Date().toISOString(),
      session: projected,
    });
  }

  /**
   * git answered for `cwd`. Every visible row there was projected from
   * `previous` (cold, stale, or the same), so a row whose git facts come out
   * different is re-sent, and so is one whose project differs from the one
   * last sent for it, since another session may have named the directory in
   * the meantime. A row with neither (a "not a repository" for a row already
   * showing its own log facts, or the TTL refresh of an unchanged answer) is
   * left alone. The comparison reads memory only, as a projection does. The
   * git counterpart of `onBranchPRsChanged`.
   *
   * For a directory git places in no repository, this is also where the
   * filesystem walk that names its project is scheduled (`walkProject`). PR
   * lookups are not started here, not even by the re-sends: whoever asked
   * git may show no PRs at all (a local-only `GET /worktrees`).
   */
  private onGitAnswered(
    cwd: string,
    previous: GitInfo | undefined,
    next: GitInfo,
  ): void {
    const rows = this.visibleRowsIn(cwd);
    for (const session of rows) {
      const after = this.gitFacts(session, cwd, next);
      if (
        !sameGitFacts(this.gitFacts(session, cwd, previous), after) ||
        this.projectRenamed(session, after.project)
      ) {
        this.rebroadcastSession(session.id, false);
      }
    }
    const first = rows[0];
    if (first) this.nameUnplacedDir(cwd, next, first.project);
  }

  /**
   * For a directory git has answered is in no repository, schedule the walk
   * that names it (`walkProject`), unless its name is cached already. Called
   * with an answer git has given, fresh: an expired one is no confirmation.
   */
  private nameUnplacedDir(cwd: string, info: GitInfo, fallback: string): void {
    if (this.gitProjectName(info.mainRepoRoot, cwd) !== null) return;
    if (projectCache.has(cwd)) return;
    this.scheduleRefresh(`project\0${cwd}`, () =>
      this.walkProject(cwd, fallback),
    );
  }

  /**
   * Name a directory git places in no repository by `deriveProject`'s
   * filesystem walk, as main names it after its own git wait, and re-send
   * the rows sent under another project. The walk is skipped when something
   * else (another session's creation, an HTTP read) filled the cache since
   * this was scheduled; the rows sent before that still get the name. Runs
   * as a scheduled refresh, never on a projection.
   */
  private walkProject(cwd: string, fallback: string): void {
    const info = this.gitInfoCache.get(cwd)?.info;
    if (!info) return;
    if (!projectCache.has(cwd)) {
      deriveProject(cwd, fallback, { homeDir: this.homeDir });
    }
    for (const session of this.visibleRowsIn(cwd)) {
      if (
        this.projectRenamed(session, this.gitFacts(session, cwd, info).project)
      ) {
        this.rebroadcastSession(session.id, false);
      }
    }
  }

  /** Whether `project` differs from the one last sent for a row, or its
   *  clients may disagree about it (`projectUnsettled`). A row nothing has
   *  been sent for has nothing to correct. */
  private projectRenamed(session: Readonly<Session>, project: string): boolean {
    if (this.projectUnsettled.has(session.id)) return true;
    const sent = this.lastProject.get(session.id);
    return sent !== undefined && sent !== project;
  }

  /** Visible rows whose effective cwd is `cwd`. */
  private visibleRowsIn(cwd: string): Readonly<Session>[] {
    const paneCache = this.getPaneCache();
    return this.sessionManager
      .getSessions()
      .filter(
        (s) =>
          this.visibleSessions.has(s.id) &&
          this.effectiveCwd(s, paneCache) === cwd,
      );
  }

  private recordBroadcast(projected: EnrichedSession): void {
    this.lastPaneMetadata.set(projected.id, {
      summary: projected.summary,
      tmuxTarget: projected.tmuxTarget,
    });
    this.lastProject.set(projected.id, projected.project);
    this.projectUnsettled.delete(projected.id);
  }

  syncPaneSummaries(): void {
    if (this.sseClients.size === 0) return;
    const paneCache = this.getPaneCache();
    for (const session of this.sessionManager.getSessions()) {
      if (!this.visibleSessions.has(session.id)) continue;
      const pane = session.tmuxPane ? paneCache.get(session.tmuxPane) : null;
      const summary = paneSummaryOf(session, pane);
      const tmuxTarget = pane?.target ?? null;
      const previous = this.lastPaneMetadata.get(session.id);
      if (previous === undefined) {
        this.lastPaneMetadata.set(session.id, { summary, tmuxTarget });
      } else if (
        previous?.summary !== summary ||
        previous?.tmuxTarget !== tmuxTarget
      ) {
        this.rebroadcastSession(session.id);
      }
    }
  }

  /** Take a completed scan's view of tmux. Never called for a scan that
   *  failed, so a tmux hiccup keeps the list clients already have. */
  noteTmuxScan(
    panes: readonly TmuxPane[],
    agentPaneIds: readonly string[],
  ): void {
    // A Claude invoke's detached session is ccmux's own, and is briefly a
    // bare shell before the agent starts in it.
    this.scannedPanes = panes.filter(
      (pane) => originInvocationIdFromSessionName(pane.sessionName) === null,
    );
    this.scannedAgentPaneIds = agentPaneIds;
    this.syncOrdinaryTmuxSessions();
  }

  /** Recompute the ordinary tmux sessions and tell clients if they changed. */
  private syncOrdinaryTmuxSessions(): void {
    const agentPaneIds = new Set(this.scannedAgentPaneIds);
    for (const { tmuxPane } of this.sessionManager.getSessions()) {
      if (tmuxPane) agentPaneIds.add(tmuxPane);
    }
    const next = findOrdinaryTmuxSessions(this.scannedPanes, agentPaneIds);
    const previous = this.ordinaryTmuxSessions;
    if (
      next.length === previous.length &&
      next.every(
        ({ id, name }, i) =>
          id === previous[i]!.id && name === previous[i]!.name,
      )
    ) {
      return;
    }
    this.ordinaryTmuxSessions = next;
    this.broadcastEvent({
      type: "ordinary_tmux_sessions",
      timestamp: new Date().toISOString(),
      sessions: next,
    });
  }

  private async enrichSessions(
    sessions: Session[],
    localOnly = false,
  ): Promise<EnrichedSession[]> {
    return Promise.all(sessions.map((s) => this.enrichSession(s, localOnly)));
  }

  private resolveSession(id: string): Session | undefined {
    const session = this.sessionManager.getSession(id);
    if (session) return session;

    // Fall back to pane ID lookup
    return this.sessionManager.getSessions().find((s) => s.tmuxPane === id);
  }

  /**
   * Start the HTTP server
   */
  start(): void {
    this.server = Bun.serve({
      port: DAEMON_PORT,
      hostname: DAEMON_HOST,
      idleTimeout: 30, // Must exceed HEARTBEAT_INTERVAL_MS (15s) for SSE connections
      fetch: (req) => this.handleRequest(req),
    });

    this.heartbeatInterval = setInterval(() => {
      this.broadcastEvent({
        type: "heartbeat",
        timestamp: new Date().toISOString(),
      });
    }, HEARTBEAT_INTERVAL_MS);

    // PR refreshes are demand-driven (a read of a stale key schedules
    // one), so a fully idle session would serve a stale PR indefinitely —
    // e.g. a merged PR lingering as open. Sweeping the visible sessions
    // touches every (cwd, branch) key, capping staleness at the resolver
    // TTL plus this interval; landed changes broadcast through
    // onBranchPRsChanged like any other refresh.
    this.prSweepInterval = setInterval(() => {
      // `github.exclude` is otherwise re-read only while a client polls
      // `/repo-facts`. With none open, an edit would leave this sweep asking
      // about a repo that was just excluded until the next restart.
      void this.reloadPreferences()
        .then(() => this.sweepBranchPRs())
        // A throw here would otherwise go unhandled and crash the daemon.
        .catch((err) => console.error("PR sweep failed:", err));
    }, PR_SWEEP_INTERVAL_MS);

    console.log(`Daemon server listening on ${DAEMON_HOST}:${DAEMON_PORT}`);

    this.installPaneFocusHook();
  }

  stop(): void {
    this.repoFacts.stop();
    this.removePaneFocusHook();
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.prSweepInterval) {
      clearInterval(this.prSweepInterval);
      this.prSweepInterval = null;
    }

    for (const client of this.sseClients.values()) {
      try {
        client.controller.close();
      } catch {
        // Ignore
      }
    }
    this.sseClients.clear();

    if (this.server) {
      this.server.stop();
      this.server = null;
    }
  }

  private static readonly ACTIVE_PANE_HOOKS = [
    "after-select-pane[50]",
    "after-select-window[50]",
    "client-session-changed[50]",
  ] as const;

  /**
   * Install tmux hooks to notify daemon of pane focus changes.
   * Uses after-select-pane, after-select-window, and client-session-changed
   * so switching tmux sessions (`switch-client`) updates focus too.
   */
  private installPaneFocusHook(): void {
    // Require an attached session AND active window + active pane so programmatic
    // select-pane/select-window calls in detached sessions or background windows
    // cannot steal active-pane focus. Trailing `|| true` keeps exit status 0
    // when short-circuited or when the daemon isn't listening (curl exit 7).
    const hookCmd = `run-shell -b '[ -n "#{session_attached}" ] && [ "#{session_attached}" != "0" ] && [ "#{window_active}" = "1" ] && [ "#{pane_active}" = "1" ] && curl -s -m 2 -X POST http://${DAEMON_HOST}:${DAEMON_PORT}/active-pane -H "Content-Type:application/json" -d "{\\"paneId\\":\\"#{pane_id}\\"}" > /dev/null 2>&1 || true'`;
    for (const hook of DaemonServer.ACTIVE_PANE_HOOKS) {
      Bun.spawn(tmuxArgv("set-hook", "-g", hook, hookCmd), {
        stdout: "ignore",
        stderr: "ignore",
      });
    }
  }

  /**
   * Remove pane focus hooks on shutdown
   */
  private removePaneFocusHook(): void {
    for (const hook of DaemonServer.ACTIVE_PANE_HOOKS) {
      Bun.spawn(tmuxArgv("set-hook", "-gu", hook), {
        stdout: "ignore",
        stderr: "ignore",
      });
    }
  }

  private async handleRequest(req: Request): Promise<Response> {
    const badHost = rejectNonLoopbackHost(req);
    if (badHost) return badHost;

    const cross = rejectCrossOriginBrowser(req);
    if (cross) return cross;

    const url = new URL(req.url);
    const path = url.pathname;

    // No Access-Control-Allow-Origin: ccmux has no browser clients, and an
    // omitted Allow-Origin makes the browser refuse to expose response bodies
    // for any read that does sneak through. Methods/Headers are kept for
    // tooling that might preflight a same-origin request.
    const corsHeaders = {
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Route requests
    if (path === "/health" && req.method === "GET") {
      return this.handleHealth(corsHeaders);
    }

    if (path === "/server-info" && req.method === "GET") {
      // The probe runs first so its outcome, not a stale scan verdict, decides
      // `socketError`: a tmux that has come back up clears the diagnostic here.
      const socketPath = await this.getServerSocketPath();
      // Sweep first: a handoff that has already expired is not work in
      // progress, and would otherwise read as busy until the periodic sweep.
      this.handoffQueue.sweep();
      // `build` and `busy` are what the CLI's auto-start path reads to decide
      // whether to replace this daemon (issue #163). Both are additive: a
      // missing `build` is outdated, and a missing `busy` on an identified
      // daemon is busy (fail safe — `/invocations` cannot see queued handoffs).
      // `build` is null once this daemon's own binary is gone, so the CLI
      // that remains after an uninstall replaces it (`publishBuild`).
      return Response.json(
        {
          socketPath,
          socketError: this.socketError,
          health: this.getScanHealth(),
          ...this.publishedBuild(),
          busy: {
            invocations: this.invocationManager
              .listInvocations()
              .filter((record) => record.status === "running").length,
            handoffs: this.handoffQueue.size(),
          },
        },
        { headers: corsHeaders },
      );
    }

    if (path === "/agents" && req.method === "GET") {
      return await this.handleGetSpawnableAgents(corsHeaders);
    }

    if (path === "/sessions" && req.method === "GET") {
      return await this.handleGetSessions(url, corsHeaders);
    }

    if (path === "/search" && req.method === "GET") {
      return await this.handleSearch(url, corsHeaders);
    }

    if (path === "/prs" && req.method === "GET") {
      return await this.handlePRList(url, corsHeaders);
    }

    if (path === "/issues" && req.method === "GET") {
      return await this.handleIssueList(url, corsHeaders);
    }

    if (path === "/prs/detail" && req.method === "GET") {
      return await this.handleSourceDetail("pr", url, corsHeaders);
    }

    if (path === "/issues/detail" && req.method === "GET") {
      return await this.handleSourceDetail("issue", url, corsHeaders);
    }

    if (
      (path === "/repo-facts" && req.method === "GET") ||
      (path === "/repo-facts/refresh" && req.method === "POST")
    ) {
      const roots = await this.repoFactsRoots(
        url.searchParams.get("repo"),
        url.searchParams.get("cwd"),
      );
      void this.repoFacts
        .refresh(roots, req.method === "POST", {
          sources: url.searchParams.get("sources") === "1",
          counts: url.searchParams.get("counts") === "1",
        })
        .catch(() => {});
      return Response.json(
        {
          repos: wireRepoFacts(this.repoFacts.snapshot(roots)),
          headerPR: (await getPreferences()).headerFacts?.pr !== false,
          daemonId: this.daemonId,
        } satisfies RepoFactsResponse,
        { headers: corsHeaders },
      );
    }

    if (path === "/worktrees" && req.method === "GET") {
      return await this.handleWorktreeList(url, corsHeaders);
    }

    if (path === "/worktrees/counts" && req.method === "GET") {
      return await this.handleWorktreeCounts(url, corsHeaders);
    }

    if (path === "/worktrees/detail" && req.method === "GET") {
      return await this.handleWorktreeDetail(url, corsHeaders);
    }

    if (path === "/worktrees/prune-candidates" && req.method === "GET") {
      this.server?.timeout(req, PRUNE_REQUEST_TIMEOUT_S);
      return await this.handlePruneCandidates(url, corsHeaders);
    }

    if (path === "/worktrees/prune" && req.method === "POST") {
      this.server?.timeout(req, PRUNE_REQUEST_TIMEOUT_S);
      return await this.handlePruneWorktrees(req, corsHeaders);
    }

    // Suffixed GET routes must come before the generic GET /sessions/{id} catch-all
    if (
      path.startsWith("/sessions/") &&
      path.endsWith("/screen") &&
      req.method === "GET"
    ) {
      const sessionId = path.slice("/sessions/".length, -"/screen".length);
      return await this.handleScreenSession(sessionId, url, corsHeaders);
    }

    if (
      path.startsWith("/sessions/") &&
      path.endsWith("/transcript") &&
      req.method === "GET"
    ) {
      const raw = path.slice("/sessions/".length, -"/transcript".length);
      const ref = decodeRefSegment(raw);
      return await this.handleSessionTranscript(ref, url, corsHeaders);
    }

    if (
      path.startsWith("/sessions/") &&
      path.endsWith("/resolve") &&
      req.method === "GET"
    ) {
      const raw = path.slice("/sessions/".length, -"/resolve".length);
      return this.handleResolveSession(decodeRefSegment(raw), url, corsHeaders);
    }

    // BEFORE the catch-all GET below, which slices everything after
    // `/sessions/` as the id and would read this path's id as
    // `<id>/dirty`. Any future `GET /sessions/:id/<verb>` needs the same
    // placement.
    if (
      path.startsWith("/sessions/") &&
      path.endsWith("/dirty") &&
      req.method === "GET"
    ) {
      const sessionId = path.slice("/sessions/".length, -"/dirty".length);
      return await this.handleSessionDirty(sessionId, url, corsHeaders);
    }

    if (path.startsWith("/sessions/") && req.method === "GET") {
      const sessionId = path.slice("/sessions/".length);
      return await this.handleGetSession(sessionId, corsHeaders);
    }

    if (path === "/sessions/kill-all" && req.method === "POST") {
      return this.handleKillAllSessions(corsHeaders);
    }

    if (
      path.startsWith("/sessions/") &&
      path.endsWith("/send") &&
      req.method === "POST"
    ) {
      const sessionId = path.slice("/sessions/".length, -"/send".length);
      return await this.handleSendToSession(sessionId, req, corsHeaders);
    }

    if (
      path.startsWith("/sessions/") &&
      path.endsWith("/restart") &&
      req.method === "POST"
    ) {
      const sessionId = path.slice("/sessions/".length, -"/restart".length);
      return await this.handleRestartSession(sessionId, corsHeaders);
    }

    if (
      path.startsWith("/sessions/") &&
      path.endsWith("/interrupt") &&
      req.method === "POST"
    ) {
      const sessionId = path.slice("/sessions/".length, -"/interrupt".length);
      return await this.handleInterruptSession(sessionId, corsHeaders);
    }

    if (
      path.startsWith("/sessions/") &&
      path.endsWith("/kill") &&
      req.method === "POST"
    ) {
      const sessionId = path.slice("/sessions/".length, -"/kill".length);
      return await this.handleKillSession(sessionId, corsHeaders);
    }

    if (
      path.startsWith("/sessions/") &&
      path.endsWith("/seen") &&
      req.method === "POST"
    ) {
      const sessionId = path.slice("/sessions/".length, -"/seen".length);
      return this.handleMarkSeen(sessionId, corsHeaders);
    }

    if (path.startsWith("/sessions/") && req.method === "DELETE") {
      const sessionId = path.slice("/sessions/".length);
      return this.handleDeleteSession(sessionId, corsHeaders);
    }

    if (path === "/active-pane" && req.method === "POST") {
      return await this.handleActivePaneNotification(req, corsHeaders);
    }

    if (path === "/sidebar-state" && req.method === "POST") {
      return await this.handleSidebarStateUpdate(req, corsHeaders);
    }

    if (path === "/sidebar-state" && req.method === "GET") {
      return Response.json(this.lastSidebarState, { headers: corsHeaders });
    }

    if (path === "/spawn" && req.method === "POST") {
      return await this.handleSpawn(req, corsHeaders);
    }

    if (path === "/handoff" && req.method === "POST") {
      return await this.handleHandoff(req, corsHeaders);
    }

    if (path === "/invoke" && req.method === "POST") {
      return await this.handleInvoke(req, corsHeaders);
    }

    if (path === "/notification-action" && req.method === "POST") {
      return await this.handleNotificationActionRequest(req, corsHeaders);
    }

    if (
      path.startsWith("/invoke/") &&
      path.endsWith("/cancel") &&
      req.method === "POST"
    ) {
      const id = path.slice("/invoke/".length, -"/cancel".length);
      return await this.handleInvokeCancel(id, corsHeaders);
    }

    if (path === "/invocations" && req.method === "GET") {
      return Response.json(
        { invocations: this.invocationManager.listInvocations() },
        { headers: corsHeaders },
      );
    }

    if (
      path.startsWith("/invocations/") &&
      path.endsWith("/result") &&
      req.method === "GET"
    ) {
      const id = path.slice("/invocations/".length, -"/result".length);
      return await this.handleInvocationResult(id, corsHeaders);
    }

    if (path === "/events" && req.method === "GET") {
      return this.handleSSE();
    }

    return new Response("Not Found", { status: 404, headers: corsHeaders });
  }

  /**
   * Resolve this daemon's tmux socket path. Works without an attached client
   * (the daemon runs detached): `display-message -p` reads the same server
   * `list-panes -a` scans (the configured socket override, else the inherited
   * env). Caches the first success; a null (no server up yet) is not cached, so
   * the guard engages once tmux is up.
   *
   * The cached success is dropped whenever a pane scan fails
   * ({@link notePaneScanFailure}): a tmux restarted onto a different socket
   * would otherwise leave `/server-info` naming the dead one forever, which
   * flips every client guard into a false "different server" refusal.
   *
   * Concurrent callers share one probe. A failed probe can be slow (it waits on
   * lsof), and two overlapping ones would race: the older failure could land
   * after a newer success and put its error and pid back, which the cached
   * socket would then keep serving to every later re-check.
   */
  private getServerSocketPath(): Promise<string | null> {
    if (this.serverSocketPath) return Promise.resolve(this.serverSocketPath);
    if (!this.socketProbe) {
      this.socketProbe = this.probeServerSocket().finally(() => {
        this.socketProbe = null;
      });
    }
    return this.socketProbe;
  }

  /** One `display-message` probe, recording its outcome. Only ever run through
   *  {@link getServerSocketPath}, which keeps it to one at a time. */
  private async probeServerSocket(): Promise<string | null> {
    try {
      const proc = Bun.spawn(
        tmuxArgv("display-message", "-p", "#{socket_path}"),
        { stdout: "pipe", stderr: "pipe" },
      );
      const [out, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code === 0) {
        this.serverSocketPath = out.trim() || null;
        if (this.serverSocketPath) this.socketError = null;
      } else {
        const message = stderr.trim() || `tmux display-message exited ${code}`;
        // Only a missing socket file spends the lsof pass; a refused
        // connection is a dead server and returns null without spawning.
        const orphanedServerPid = await findOrphanedTmuxServer(message);
        this.socketError = {
          attemptedSocket: attemptedTmuxSocketPath(),
          message,
          ...(orphanedServerPid !== null ? { orphanedServerPid } : {}),
        };
      }
    } catch (error) {
      // No server / spawn failure: leave unresolved, retry on next request.
      this.socketError = {
        attemptedSocket: attemptedTmuxSocketPath(),
        message: errorMessage(error),
      };
    }
    return this.serverSocketPath;
  }

  /**
   * Record a failed pane scan. Invalidates the cached socket so the next
   * `/server-info` re-probes, and keeps the reason around to explain an empty
   * board (the reporter's case in issue #95: a daemon aimed at a stale socket
   * scans a server that is not there and surfaces zero sessions with zero
   * diagnostics). Cleared by the next successful probe.
   */
  notePaneScanFailure(message: string): void {
    this.serverSocketPath = null;
    this.socketError = {
      attemptedSocket: attemptedTmuxSocketPath(),
      message,
    };
  }

  private handleHealth(headers: Record<string, string>): Response {
    const allSessions = this.sessionManager.getSessions();
    const data = {
      status: "ok",
      // Lets `ccmux daemon stop` confirm its pid file names the daemon on
      // THIS port before signalling it (see `stopDaemon`).
      pid: process.pid,
      sessions: allSessions.filter((s) => isVisibleSession(s)).length,
      trackedSessions: allSessions.length,
      clients: this.sseClients.size,
      uptime: process.uptime(),
      health: this.getScanHealth(),
    };

    return Response.json(data, { headers });
  }

  private async handleGetSessions(
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    const showAll = url.searchParams.get("all") === "true";
    // A session read starts PR lookups, so it takes an edit made since the
    // last poll or sweep first (`ccmux show`, or a picker just opened).
    await this.reloadPreferences();
    let sessions = this.sessionManager.getSessions();
    if (!showAll) sessions = sessions.filter((s) => isVisibleSession(s));
    return Response.json(
      { sessions: await this.enrichSessions(sessions) },
      { headers },
    );
  }

  /**
   * The MAIN checkout a directory belongs to, or null when it is not in a
   * (non-bare) git repo.
   *
   * `git worktree list` rather than a `rev-parse`, because the answer has to
   * be the main checkout even when the directory handed in is a linked
   * worktree — and git documents the main checkout as the first entry it
   * prints, for every repo layout.
   *
   * A BARE repo resolves to the bare directory itself. It has no main
   * checkout to point at, but it does have linked worktrees, and those are
   * the rows the panel exists to show — answering null dropped a
   * `clone --bare` + `worktree add` layout from the product entirely. The
   * bare entry is not itself a row (`worktree-list.ts` filters it: there is
   * no working tree to inspect), so what surfaces is a repo group named after
   * the bare directory holding its worktrees.
   */
  private async resolveMainRepoRoot(
    dir: string,
    git?: GitRun,
  ): Promise<string | null> {
    const entries = await listWorktrees(dir, git);
    const main = entries.find((entry) => entry.isMain);
    if (!main) return null;
    // A repo whose root IS `$HOME` is refused, the same carve-out
    // `deriveProject` (stop-at-$HOME walk) and `gitProjectName` (S4) already
    // make. A `~/.git` dotfiles repo makes EVERY directory under the home
    // directory answer "$HOME", so without this one bogus repo group swallows
    // every cwd that is not really in a project — including the caller's cwd,
    // which is the one this discovery exists to add.
    //
    // The bare dotfiles pattern (`~/.cfg --bare` with a worktree AT `$HOME`)
    // is a different shape and is deliberately not refused: the root here is
    // `~/.cfg`, and the `$HOME` row it yields is a real worktree of a real
    // repo rather than the swallow-everything collapse above. It is also
    // barely reachable, since that layout leaves no `.git` at `$HOME` for git
    // to discover from a plain cwd.
    const [root, home] = await Promise.all([
      this.boundedNormalize(main.path),
      this.boundedNormalize(this.homeDir),
    ]);
    return root === home ? null : main.path;
  }

  /**
   * `normalizePath` for the worktree surfaces, without blocking the thread:
   * a path on a mount that stopped answering keeps its own spelling once
   * `pruneDeadlines.locate` passes, rather than freezing the daemon.
   */
  private async boundedNormalize(path: string): Promise<string> {
    return (
      (await settleWithin(
        normalizePathAsync(path),
        this.pruneDeadlines.locate,
      )) ?? path
    );
  }

  /**
   * Repos the live sessions point at: every main checkout among their cwds.
   *
   * Sessions are the repo inventory the daemon derives for itself. One session
   * anywhere in a repo (including its main checkout) brings that repo's whole
   * worktree list into scope, so an abandoned worktree with no session of its
   * own is still found.
   */
  private sessionRepoRoots(sessions: EnrichedSession[]): string[] {
    const roots = new Set<string>();
    for (const session of sessions) {
      if (session.mainRepoRoot) roots.add(session.mainRepoRoot);
    }
    return [...roots];
  }

  /** The same roots as `sessionRepoRoots(enrichSessions(...))`, read from the
   *  git-info cache alone: every open TUI polls `/repo-facts` every 2s. */
  private async cachedSessionRepoRoots(): Promise<string[]> {
    const paneCache = this.getPaneCache();
    const infos = await Promise.all(
      this.sessionManager
        .getSessions()
        .map((session) =>
          this.getGitInfo(this.effectiveCwd(session, paneCache)),
        ),
    );
    return [...new Set(infos.flatMap((info) => info.mainRepoRoot ?? []))];
  }

  private async cachedMainRepoRoot(dir: string): Promise<string | null> {
    const cached = this.repoFactsRootCache.get(dir);
    if (cached && cached.expiresAt > Date.now()) return cached.root;
    const root = await this.resolveMainRepoRoot(dir);
    this.repoFactsRootCache.set(dir, {
      root,
      expiresAt: Date.now() + GIT_INFO_CACHE_TTL_MS,
    });
    return root;
  }

  /** `worktreeRepoRoots` for the polled facts endpoint. Resolutions may be up
   *  to one git-info TTL old, which only delays a new repo's first facts. */
  private async repoFactsRoots(
    filter: string | null,
    cwd: string | null,
  ): Promise<string[]> {
    if (filter) {
      const resolved = await this.cachedMainRepoRoot(filter);
      return resolved ? [resolved] : [];
    }
    const roots = await this.cachedSessionRepoRoots();
    if (cwd) {
      const resolved = await this.cachedMainRepoRoot(cwd);
      const seen = new Set(roots.map(normalizePath));
      if (resolved && !seen.has(normalizePath(resolved))) roots.push(resolved);
    }
    return roots;
  }

  /**
   * The repos every worktree surface works over: listing, prune
   * classification and the prune run itself, which MUST agree — the run
   * re-derives its candidates through this same discovery, so a repo the
   * listing can see and the run cannot is a 409 the user cannot act on.
   *
   * An explicit `repo` is RESOLVED rather than matched against the session
   * roots: the caller may name a linked worktree, and may name a repo no
   * session currently lives in, which is exactly the repo whose stale
   * worktrees you want to reclaim. It still has to be a real non-bare repo;
   * anything else scans nothing rather than falling back to every repo.
   *
   * `cwd` is ADDITIVE rather than a filter: it brings the repo the caller is
   * standing in into scope alongside the session-derived ones, which is what
   * makes a repo whose agents have all exited visible at all.
   */
  private async worktreeRepoRoots(
    sessionRoots: string[],
    filter: string | null,
    cwd: string | null,
    git?: GitRun,
  ): Promise<string[]> {
    if (filter) {
      const resolved = await this.resolveMainRepoRoot(filter, git);
      return resolved ? [resolved] : [];
    }
    const roots = [...sessionRoots];
    if (cwd) {
      // A cwd outside a repo is not an error here — the caller sends whatever
      // directory it was launched from — so it silently contributes nothing.
      const resolved = await this.resolveMainRepoRoot(cwd, git);
      // De-duplicated against the session roots by realpath, not by string.
      // The same repo reached under two spellings (a symlinked home, a `/tmp`
      // that git records as `/private/tmp`) survives `scanRepos`'s own dedupe
      // as one scan, but not before each spelling has taken its own turn
      // through the fetch-TTL map here — which is a second `git fetch` per
      // window against the repo the user is standing in.
      if (resolved) {
        const [seen, key] = await Promise.all([
          Promise.all(roots.map((root) => this.boundedNormalize(root))),
          this.boundedNormalize(resolved),
        ]);
        if (!seen.includes(key)) roots.push(resolved);
      }
    }
    return roots;
  }

  /**
   * Whether a fork with no explicit base starts from the source's own HEAD
   * (`sameRepo`: the source is in the destination's repository) or from the
   * destination's default (git positively places the source in another
   * repository, or in none), or a refusal when git cannot tell.
   */
  private forkPlacement(
    sourceCwd: string,
    [source, destination]: [RepoPlacement, RepoPlacement],
  ): { ok: true; sameRepo: boolean } | { ok: false; error: string } {
    if (source.kind === "unknown" || destination.kind === "unknown") {
      const reason =
        source.kind === "unknown"
          ? source.reason
          : destination.kind === "unknown"
            ? destination.reason
            : "";
      return {
        ok: false,
        error:
          `Cannot tell which repository the fork's source checkout ` +
          `(${sourceCwd}) is in: ${reason}. Forking would start from this ` +
          `repository's default branch and leave out the commits the ` +
          `conversation was written against. ${FORK_BASE_ADVICE}`,
      };
    }
    // Another repository's branch is not a ref this one can cut from.
    const sameRepo =
      source.kind === "repo" &&
      destination.kind === "repo" &&
      source.commonDir === destination.commonDir;
    return { ok: true, sameRepo };
  }

  /**
   * The deadline every read a fork needs runs under, from the destination's
   * own lookup to the source's HEAD, started when the fork is. Each `group`
   * is one set of reads with its own record of whether it ran out, because
   * a read the fork turns out not to need must not refuse it: a slow HEAD is
   * no reason to refuse a fork whose base is the destination's default.
   */
  private forkBudget(): ForkBudget {
    const deadline = Date.now() + this.forkSourceBudgetMs;
    const left = () => deadline - Date.now();
    const group = (): ForkReads => {
      let timedOut = false;
      const git: GitRun = async (cwd, args) => {
        const ms = left();
        if (ms <= 0) {
          timedOut = true;
          return {
            exitCode: 124,
            stdout: "",
            stderr: "the fork's budget ran out",
            timedOut: true,
          };
        }
        const res = await runGit(cwd, args, ms);
        if (res.timedOut) timedOut = true;
        return res;
      };
      const within = async <T>(promise: Promise<T>): Promise<T | null> => {
        const ms = left();
        const answer = ms > 0 ? await settleWithin(promise, ms) : null;
        if (answer === null) timedOut = true;
        return answer;
      };
      return { git, within, timedOut: () => timedOut };
    };
    return { group };
  }

  /**
   * Git's answer for a fork's destination, inside the fork's budget: the
   * cached one while it is fresh, else a bounded read of its own. The
   * picker sends no cwd, so this is the SOURCE's checkout, and the unbounded
   * display lookup a cold or expired cache would start is exactly what a
   * hung source would hold the fork behind.
   */
  private async forkGitInfo(
    cwd: string,
    reads: ForkReads,
  ): Promise<GitInfo | null> {
    const cached = this.gitInfoCache.get(cwd);
    if (cached && cached.expiresAt > Date.now()) return cached.info;
    const res = await reads.git(cwd, GIT_INFO_ARGS);
    if (res.timedOut) return null;
    return this.parseGitInfo(cwd, res.exitCode, res.stdout);
  }

  /** The timeout refusal every fork read shares, naming the checkout. */
  private forkTimedOut(
    checkout: string,
    headers: Record<string, string>,
  ): Response {
    return Response.json(
      {
        error:
          `git did not answer for the fork's source checkout (${checkout}) ` +
          `within ${this.forkSourceBudgetMs}ms. Pass a name ('--worktree <name>') ` +
          `and '--base <ref>' to fork without reading it, or try again once ` +
          `the source checkout answers.`,
      },
      { status: 400, headers },
    );
  }

  /**
   * The repos the live sessions are in, as far as git says within
   * `pruneDeadlines.repoLookup`. A session whose git has not answered by then
   * brings no repo into scope, which only narrows what can be offered: where
   * it IS still gates every repo that is scanned (`locateOccupants`).
   */
  private async boundedSessionRepoRoots(): Promise<string[]> {
    const paneCache = this.getPaneCache();
    const cwds = new Set(
      this.sessionManager
        .getSessions()
        .map((session) => this.effectiveCwd(session, paneCache)),
    );
    const answers = await Promise.all(
      [...cwds].map((cwd) =>
        settleWithin(this.getGitInfo(cwd), this.pruneDeadlines.repoLookup),
      ),
    );
    return [...new Set(answers.flatMap((info) => info?.mainRepoRoot ?? []))];
  }

  /**
   * Where every live session, and every subagent in a worktree of its own,
   * physically is: the prune gate's occupancy, by the directories themselves
   * and never by git's answer for them.
   *
   * git's answer is not evidence of where a session is NOT. It is null for a
   * directory that has been deleted, though the session is still inside the
   * worktree that held it, and a git that hangs gives none at all. A path is
   * evidence: an agent whose `build/` was deleted from under a symlink to a
   * worktree is placed in that worktree by `resolvePhysicalPath`, and held
   * there.
   *
   * A session that cannot be placed at all (a loop, a mount that does not
   * answer, a path that is not absolute) is `unlocated`, and holds every
   * worktree in every repo: nothing can be proved free of it.
   */
  private async locateOccupants(): Promise<{
    sessionsFor: (worktree: string) => WorktreeSession[];
    unlocated: string | null;
  }> {
    const paneCache = this.getPaneCache();
    const occupants = this.sessionManager.getSessions().flatMap((session) => {
      const pane = session.tmuxPane ? paneCache.get(session.tmuxPane) : null;
      const target = pane?.target ?? null;
      return [
        {
          dir: this.effectiveCwd(session, paneCache),
          entry: worktreeSessionOf(session, target),
        },
        ...subagentWorktreeSessions(session, target).map(({ path, entry }) => ({
          dir: path,
          entry,
        })),
      ];
    });
    const located = await Promise.all(
      occupants.map(async (occupant) => ({
        ...occupant,
        at: await resolvePhysicalPath(occupant.dir, this.pruneDeadlines.locate),
      })),
    );
    let unlocated: string | null = null;
    for (const { entry, at } of located) {
      if (at.known) continue;
      unlocated =
        `cannot tell where ${entry.agentType} ${entry.id} is (${at.reason}), ` +
        `so nothing is offered for removal until it can be placed`;
      break;
    }
    return {
      sessionsFor: (worktree) =>
        located.flatMap(({ entry, at }) =>
          at.known && pathIsWithin(worktree, at.path) ? [entry] : [],
        ),
      unlocated,
    };
  }

  /**
   * Classify prunable worktrees across the sessions' repos.
   *
   * The per-repo `git fetch --prune` (what turns a branch deleted on GitHub
   * into a locally visible `[gone]`) is run here rather than inside the scan
   * so it can be rate-limited: opening the prune surface twice in a row
   * should not pay for the network twice.
   *
   * Nothing here waits on git without a bound (`pruneDeadlines`), and a
   * bound that passes only ever takes something OFF the list: a repo whose
   * git hangs offers nothing, and holds up no other repo. Which worktrees a
   * session holds is decided by where it physically is, not by git
   * (`locateOccupants`).
   */
  private async scanPruneCandidates(
    filter: string | null,
    cwd: string | null,
  ): Promise<PruneScan> {
    const [occupancy, repoRoots] = await Promise.all([
      this.locateOccupants(),
      // A scoped scan names its repo, and `worktreeRepoRoots` ignores the
      // session roots when it does, so they are not looked up: a session
      // whose git hangs would only make the scope wait for nothing. Where
      // every session IS still gates the scope (`locateOccupants`).
      (filter
        ? Promise.resolve<string[]>([])
        : this.boundedSessionRepoRoots()
      ).then((sessionRoots) =>
        this.worktreeRepoRoots(sessionRoots, filter, cwd, this.pruneGit),
      ),
    ]);

    // Fetches run together: they are independent network calls against
    // different repos, and serializing them made the scan's fixed cost the
    // SUM of every repo's round-trip. Waited on for a while and no longer:
    // a fetch writes refs, so one that hangs is left to finish rather than
    // killed, and the scan goes ahead on the refs the repo already has.
    //
    // One fetch per repo at a time: a fetch still running when the freshness
    // window ends is waited on again, never joined by a second writer. The
    // window still gates the WAIT as it gates a start, so a hung fetch costs
    // at most one scan per window that wait, not every scan.
    const now = Date.now();
    const fetches: Promise<boolean>[] = [];
    for (const root of repoRoots) {
      const last = this.worktreeFetchedAt.get(root) ?? 0;
      if (now - last < WORKTREE_FETCH_TTL_MS) continue;
      this.worktreeFetchedAt.set(root, now);
      const running = this.worktreeFetchInflight.get(root);
      if (running) {
        fetches.push(running);
        continue;
      }
      const started = fetchPrune(root).finally(() => {
        this.worktreeFetchInflight.delete(root);
      });
      this.worktreeFetchInflight.set(root, started);
      fetches.push(started);
    }
    await settleWithin(Promise.all(fetches), this.pruneDeadlines.fetch);

    return scanRepos(repoRoots, {
      skipFetch: true,
      git: this.pruneGit,
      repoDeadlineMs: this.pruneDeadlines.repo,
      pathDeadlineMs: this.pruneDeadlines.locate,
      lookupTimeoutMs: this.pruneDeadlines.git,
      sessionsFor: occupancy.sessionsFor,
      unlocated: occupancy.unlocated,
      openPR: (dir, branch) => cachedOpenPR(this.prResolver.get(dir, branch)),
    });
  }

  private async handleWorktreeCounts(
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    const roots = [
      ...new Set(
        url.searchParams.getAll("repo").filter(Boolean).map(normalizePath),
      ),
    ];
    // Unlike the panel listing, omitted scope must never scan every session's repo.
    if (roots.length === 0) {
      return Response.json(
        { error: "repo is required" },
        { status: 400, headers },
      );
    }
    try {
      const counts = await mapWithConcurrency(roots, 3, (root) => {
        const existing = this.worktreeCountsInflight.get(root);
        if (existing) return existing;
        const pending = countRepoWorktrees(root).finally(() => {
          this.worktreeCountsInflight.delete(root);
        });
        this.worktreeCountsInflight.set(root, pending);
        return pending;
      });
      const repos = counts.filter(
        (count): count is WorktreeCount =>
          count !== null &&
          normalizePath(count.repoRoot) !== normalizePath(this.homeDir),
      );
      const response: WorktreeCountsResponse = { repos };
      return Response.json(response, { headers });
    } catch (err) {
      return Response.json(
        { error: `Failed to count worktrees: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }
  }

  /**
   * `GET /worktrees` — every worktree of every repo in scope, from local data
   * only. This is the panel's first paint; its slower half (fetch, PR state,
   * prune classification) arrives separately from
   * `GET /worktrees/prune-candidates` and is merged by path.
   *
   * `cwd` is the caller's directory, not a filter: it ADDS the repo it sits in
   * to the session-derived ones. `repo` is the filter, and restricts the
   * answer to that repo alone.
   */
  private async handleWorktreeList(
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    try {
      const sessions = await this.enrichSessions(
        this.sessionManager.getSessions(),
        true,
      );
      const repoRoots = await this.worktreeRepoRoots(
        this.sessionRepoRoots(sessions),
        url.searchParams.get("repo"),
        url.searchParams.get("cwd"),
      );
      const byWorktree = worktreeSessionsByRoot(sessions);
      const response = await listAllWorktrees(repoRoots, {
        sessionsFor: (path) => byWorktree.get(path) ?? [],
      });
      return Response.json(response, { headers });
    } catch (err) {
      return Response.json(
        { error: `Failed to list worktrees: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }
  }

  /**
   * `GET /prs` — every open pull request of every repo in scope.
   *
   * `repo` and `cwd` mean exactly what they mean on `GET /worktrees` and the
   * prune scan, and go through the SAME `worktreeRepoRoots`: the panel merges
   * all three answers into one list, so a repo one of them can see and
   * another cannot is a section attached to nothing.
   *
   * A repo's failure is reported per repo and never fails the response:
   * taking every other repo's list down with it would empty most of the
   * multi-repo view over a fact about one row. A repo with no remote at all
   * rides along as an entry marked `noRemote`, which is not a failure.
   */
  private async handlePRList(
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    try {
      // An edit made a moment ago applies to this answer: the list is read
      // on a key press, which can come before the next poll or sweep.
      await this.reloadPreferences();
      const sessions = await this.enrichSessions(
        this.sessionManager.getSessions(),
      );
      const repoRoots = await this.worktreeRepoRoots(
        this.sessionRepoRoots(sessions),
        url.searchParams.get("repo"),
        url.searchParams.get("cwd"),
      );
      // An EXPLICIT user refresh skips the freshness check, because a refresh
      // key that answers from a 60s cache is a key that does nothing for the
      // one thing on this panel that goes stale on its own: a PR merged a
      // moment ago still reads open. It cannot stampede, because a live call
      // is still JOINED rather than duplicated, and that is a property of the
      // entry rather than of the TTL.
      const refresh = url.searchParams.get("refresh") === "1";
      const response: PRListResponse = { repos: [], errors: [] };
      const answers = await mapWithConcurrency(
        repoRoots,
        SOURCE_REPO_CONCURRENCY,
        async (repoRoot) => ({
          repoRoot,
          result: await this.openPRsFor(repoRoot, refresh),
        }),
      );
      for (const { repoRoot, result } of answers) {
        const repoName = basename(repoRoot);
        if (result.ok) {
          response.repos.push({ repoRoot, repoName, prs: result.value });
        } else {
          response.errors.push({
            repoRoot,
            repoName,
            error: result.error,
            ...(result.noRemote ? { noRemote: true } : {}),
            ...(result.excluded ? { excluded: true } : {}),
          });
        }
      }
      response.repos.sort((a, b) => a.repoName.localeCompare(b.repoName));
      return Response.json(response, { headers });
    } catch (err) {
      return Response.json(
        { error: `Failed to list PRs: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }
  }

  /** One repo's open PRs, through the cache that is also the per-repo lock. */
  private openPRsFor(repoRoot: string, refresh = false): Promise<PRListAnswer> {
    if (this.githubExclude.matches(repoRoot)) {
      return Promise.resolve(GITHUB_EXCLUDED_RESULT);
    }
    return this.prListCache.answer(repoRoot, refresh, async () =>
      settleNoRemote(repoRoot, await listOpenPRs(repoRoot)),
    );
  }

  /**
   * `GET /issues` — every open issue of every repo in scope.
   *
   * A structural clone of {@link handlePRList}, down to the scoping knobs and
   * the per-repo errors, and that is the point: the source picker draws both
   * lists as one surface, so a repo one endpoint can see and the other cannot
   * would be a section attached to nothing.
   *
   * Deliberately NOT folded into `/prs` as an `include=` parameter. The
   * panel's PR view is a consumer that would pay for issue data it drops on
   * the floor; the two lists want independent failure, since a repo with
   * issues disabled must still be able to answer about its PRs; and `refresh`
   * stays per source, so refreshing PRs after a merge does not re-spawn a
   * `gh issue list` too.
   */
  private async handleIssueList(
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    try {
      await this.reloadPreferences();
      const sessions = await this.enrichSessions(
        this.sessionManager.getSessions(),
      );
      const repoRoots = await this.worktreeRepoRoots(
        this.sessionRepoRoots(sessions),
        url.searchParams.get("repo"),
        url.searchParams.get("cwd"),
      );
      const refresh = url.searchParams.get("refresh") === "1";
      const response: IssueListResponse = { repos: [], errors: [] };
      const answers = await mapWithConcurrency(
        repoRoots,
        SOURCE_REPO_CONCURRENCY,
        async (repoRoot) => ({
          repoRoot,
          result: await this.openIssuesFor(repoRoot, refresh),
        }),
      );
      for (const { repoRoot, result } of answers) {
        const repoName = basename(repoRoot);
        if (result.ok) {
          response.repos.push({ repoRoot, repoName, issues: result.value });
        } else {
          response.errors.push({
            repoRoot,
            repoName,
            error: result.error,
            ...(result.noRemote ? { noRemote: true } : {}),
            ...(result.excluded ? { excluded: true } : {}),
          });
        }
      }
      response.repos.sort((a, b) => a.repoName.localeCompare(b.repoName));
      return Response.json(response, { headers });
    } catch (err) {
      return Response.json(
        { error: `Failed to list issues: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }
  }

  /** One repo's open issues, through its own instance of the same cache. */
  private openIssuesFor(
    repoRoot: string,
    refresh = false,
  ): Promise<IssueListAnswer> {
    if (this.githubExclude.matches(repoRoot)) {
      return Promise.resolve(GITHUB_EXCLUDED_RESULT);
    }
    return this.issueListCache.answer(repoRoot, refresh, async () =>
      settleNoRemote(repoRoot, await listOpenIssues(repoRoot)),
    );
  }

  /**
   * `GET /prs/detail?repo=<path>&number=N` and `GET /issues/detail?...`: one
   * PR's or issue's body (and for a PR, its checks by name and its size),
   * for the PRs & issues view's preview.
   *
   * `repo` resolves to its main checkout the way `/prs?repo=` does, so a
   * worktree path and its main checkout share one cache entry. A `gh`
   * failure is `{ ok: false, error }` inside a 200, as on `/prs`: the
   * preview shows it where the body would be. Only a malformed request is a
   * 400.
   */
  private async handleSourceDetail(
    kind: "pr" | "issue",
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    const repo = url.searchParams.get("repo");
    const raw = url.searchParams.get("number") ?? "";
    const number = /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : NaN;
    if (!repo || !Number.isSafeInteger(number)) {
      return Response.json(
        { error: "repo and a positive integer number are required" },
        { status: 400, headers },
      );
    }
    try {
      const root = await this.resolveMainRepoRoot(repo);
      if (!root) {
        return Response.json(
          { error: `not a git repository: ${repo}` },
          { status: 400, headers },
        );
      }
      const refresh = url.searchParams.get("refresh") === "1";
      const key = `${root}#${number}`;
      const run = this.detailGh;
      const result =
        kind === "pr"
          ? await this.prDetailCache.answer(key, refresh, () =>
              this.detailLimiter.run(() => readPRDetail(root, number, run)),
            )
          : await this.issueDetailCache.answer(key, refresh, () =>
              this.detailLimiter.run(() => readIssueDetail(root, number, run)),
            );
      const body: DetailAnswer<PRDetail | IssueDetail> = result.ok
        ? { ok: true, detail: result.value }
        : { ok: false, error: result.error };
      return Response.json(body, { headers });
    } catch (err) {
      return Response.json(
        { error: `Failed to read ${kind} detail: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }
  }

  /**
   * `GET /worktrees/detail?path=<abs>`: one worktree's uncommitted changes
   * and recent commits, for the Worktrees view's preview.
   *
   * The path must be a worktree its own repo has registered (compared by
   * realpath), or the request is refused: this runs git in whatever
   * directory it is handed, and the panel only ever asks about rows the
   * listing gave it. Local only, so it is not cached.
   */
  private async handleWorktreeDetail(
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    const path = url.searchParams.get("path");
    if (!path || !path.startsWith("/")) {
      return Response.json(
        { error: "an absolute path is required" },
        { status: 400, headers },
      );
    }
    try {
      const root = await this.resolveMainRepoRoot(path);
      const wanted = normalizePath(path);
      const registered = root
        ? (await listWorktrees(root)).some(
            (entry) => !entry.bare && normalizePath(entry.path) === wanted,
          )
        : false;
      if (!registered) {
        return Response.json(
          { error: `not a registered worktree: ${path}` },
          { status: 400, headers },
        );
      }
      return Response.json(await readWorktreeDetail(wanted, this.detailGit), {
        headers,
      });
    } catch (err) {
      return Response.json(
        { error: `Failed to read worktree: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }
  }

  private async handlePruneCandidates(
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    try {
      // Same two knobs as `GET /worktrees`, with the same meanings, because
      // the panel asks both for one repo scope and merges the answers by path.
      const scan = await this.scanPruneCandidates(
        url.searchParams.get("repo"),
        url.searchParams.get("cwd"),
      );
      return Response.json(scan, { headers });
    } catch (err) {
      return Response.json(
        { error: `Failed to scan worktrees: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }
  }

  /**
   * Execute a prune run.
   *
   * The request names paths, never candidates: everything that decides what
   * removal does (the reason, whether the branch may be deleted, whether the
   * tree is dirty) is re-derived from a fresh scan in this process. A path the
   * scan does not currently classify as removable is rejected rather than
   * removed, so a stale client list, a repeated request, or a hand-written
   * POST cannot delete a directory that has since become active.
   */
  private async handlePruneWorktrees(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response> {
    let body: {
      paths?: unknown;
      allowDirty?: unknown;
      allowEndIdle?: unknown;
      dryRun?: unknown;
      cleanState?: unknown;
      repo?: unknown;
      cwd?: unknown;
      callerPane?: unknown;
      source?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400, headers });
    }

    // De-duplicated after normalization. Two spellings of one worktree
    // (`/tmp` and `/private/tmp`, or a trailing slash) otherwise produce
    // several outcomes for the same directory, and since branch deletion
    // resolves an outcome by path it always found the FIRST one — so the
    // later "already gone" failures overwrote a successful run's result and
    // rendered it as a wall of errors.
    //
    // Resolved without blocking the thread (`boundedNormalize`): these are
    // the caller's paths, and one on a mount that stopped answering must not
    // freeze the daemon. A path that does not resolve in time keeps its own
    // spelling, which at worst matches no candidate and answers 409.
    const asPaths = async (value: unknown): Promise<string[]> => {
      if (!Array.isArray(value)) return [];
      const spelled = value.filter((v): v is string => typeof v === "string");
      const resolved = await Promise.all(
        spelled.map((v) => this.boundedNormalize(v)),
      );
      return [...new Set(resolved)];
    };
    // O7: reject an over-cap list outright rather than silently truncating.
    // Checked on the RAW array length, before `asPaths` dedupes or
    // normalizes anything — for both fields, since a silently dropped
    // `allowDirty` opt-in fails closed (a real refusal) but is exactly as
    // silent as a dropped path. Checking the raw length, rather than
    // `asPaths(value).length`, also keeps `MAX_PRUNE_PATHS`'s original point
    // intact: a malformed body with an absurd array cannot make the daemon
    // run `normalizePath` (a `realpath` syscall per entry) over all of it
    // just to find out it should have been rejected.
    const overCap = (value: unknown, field: string): Response | null => {
      if (!Array.isArray(value)) return null;
      if (value.length <= MAX_PRUNE_PATHS) return null;
      return Response.json(
        {
          error: `Too many ${field} (${value.length}); the limit is ${MAX_PRUNE_PATHS} per request`,
        },
        { status: 400, headers },
      );
    };
    const pathsCapError = overCap(body.paths, "paths");
    if (pathsCapError) return pathsCapError;
    const allowDirtyCapError = overCap(body.allowDirty, "allowDirty entries");
    if (allowDirtyCapError) return allowDirtyCapError;
    const allowEndIdleCapError = overCap(
      body.allowEndIdle,
      "allowEndIdle entries",
    );
    if (allowEndIdleCapError) return allowEndIdleCapError;

    const [paths, allowDirty, allowEndIdle] = await Promise.all([
      asPaths(body.paths),
      asPaths(body.allowDirty),
      asPaths(body.allowEndIdle),
    ]);
    const cleanState = body.cleanState === true;

    // Validated the same way the spawn endpoint validates its own pane ids: a
    // malformed value is a caller mistake worth naming, not something to
    // quietly pass to the guard as an id that can never match a pane.
    const callerPaneResult = normalizeTarget(body.callerPane, "callerPane");
    if (!callerPaneResult.ok) {
      return Response.json(
        { error: callerPaneResult.error },
        { status: 400, headers },
      );
    }

    if (paths.length === 0 && !cleanState) {
      return Response.json(
        { error: "No worktrees selected" },
        { status: 400, headers },
      );
    }

    try {
      // `cwd` is echoed back from the same request that listed the
      // candidates. It has to be, or the re-derivation below runs over a
      // smaller set of repos than the client was offered and answers 409 for
      // a worktree the user is looking at.
      const scan = await this.scanPruneCandidates(
        typeof body.repo === "string" ? body.repo : null,
        typeof body.cwd === "string" ? body.cwd : null,
      );
      const byPath = new Map<string, PruneCandidate>();
      const candidateKeys = await Promise.all(
        scan.candidates.map((candidate) =>
          this.boundedNormalize(candidate.path),
        ),
      );
      scan.candidates.forEach((candidate, i) => {
        byPath.set(candidateKeys[i], candidate);
      });

      const selected: PruneCandidate[] = [];
      const unknown: string[] = [];
      for (const path of paths) {
        // Already resolved by `asPaths`.
        const candidate = byPath.get(path);
        if (candidate) selected.push(candidate);
        else unknown.push(path);
      }
      if (unknown.length > 0) {
        return Response.json(
          {
            error:
              "Not currently removable (re-open the prune list): " +
              unknown.join(", "),
          },
          { status: 409, headers },
        );
      }

      const result = await runPrune(selected, {
        dryRun: body.dryRun === true,
        cleanOrphanState: cleanState,
        // Normalized on both sides (`asPaths` resolved these): a candidate's
        // path comes from git already resolved through symlinks, so an
        // opt-in echoed back through a client still matches the candidate it
        // was granted for.
        allowDirtyPaths: allowDirty,
        // The second opt-in, on its own axis: the paths whose idle agent
        // sessions the caller agreed to end. Normalized like the dirty list.
        allowEndIdlePaths: allowEndIdle,
        // Read at the moment of removal, not from the scan. The candidate's
        // sessions were idle when they were listed, and the confirmation that
        // followed took as long as a user takes; an agent that went back to
        // work in that window refuses the removal even though its path was
        // opted in.
        //
        // It answers with the pid as well as the status, and the run signals
        // THAT pid: the reconciler may have moved this row onto a different
        // process since the scan, and the check and the kill have to be about
        // one process to mean anything (`handleKillSession` keeps the same
        // rule for the same reason).
        //
        // With the pane and the cwd, because a row moves as well as changes
        // process. A marker claim re-points a session at whatever pane now
        // holds it, so an id the scan found in this worktree can be answering
        // from a sibling checkout by now — idle there, and none of this run's
        // business. `runPrune` compares the cwd against the worktree it is
        // removing and signals nothing that has left.
        liveSession: (id) => {
          const session = this.sessionManager.getSession(id);
          return session
            ? {
                status: session.status,
                pid: session.pid,
                tmuxPane: session.tmuxPane,
                // Where its pane is now, else its own cwd: the same place
                // the scan placed it by, so the two judge one location.
                cwd: this.effectiveCwd(session, this.getPaneCache()),
              }
            : undefined;
        },
        // The caller's own pane, exempt from the last-moment occupancy guard
        // so pruning from a pane inside the worktree still works. It never
        // widens what is prunable: a worktree with a non-idle session is
        // already skipped at classification, and an all-idle one is gated on
        // `allowEndIdle` above.
        callerPane: callerPaneResult.value,
        source: typeof body.source === "string" ? body.source : "api",
      });
      // A removed worktree invalidates the cwd-keyed git cache for every path
      // under it; leaving it would keep answering for a directory that is gone.
      for (const outcome of result.outcomes) {
        if (!outcome.removed) continue;
        for (const cwd of this.gitInfoCache.keys()) {
          if (cwd === outcome.path || cwd.startsWith(`${outcome.path}/`)) {
            this.gitInfoCache.delete(cwd);
          }
        }
      }
      return Response.json(result, { headers });
    } catch (err) {
      return Response.json(
        { error: `Prune failed: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }
  }

  /**
   * On-demand transcript search across the visible Claude/Codex sessions.
   * Reads each session's live transcript (tail-bounded) and returns per-session
   * snippets so the TUI can match text the in-memory prompt index doesn't cover
   * (full history, plus assistant turns). Runs in bounded concurrent batches.
   */
  private async handleSearch(
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    const q = url.searchParams.get("q")?.trim() ?? "";
    if (q.length < MIN_QUERY_LEN) {
      return Response.json(
        { error: "query too short" },
        { status: 400, headers },
      );
    }

    const query = q.toLowerCase();
    const sessions = this.sessionManager
      .getSessions()
      .filter((s) => isVisibleSession(s));

    const results: SessionMatches[] = [];
    for (let i = 0; i < sessions.length; i += SEARCH_CONCURRENCY) {
      const batch = sessions.slice(i, i + SEARCH_CONCURRENCY);
      const settled = await Promise.all(
        batch.map((s) =>
          searchTranscript(
            { id: s.id, agentType: s.agentType, logPath: s.logPath },
            query,
          ),
        ),
      );
      for (const match of settled) {
        // Drop nulls (unsupported agent / no log / read failure) and sessions
        // with no textual hit, so the response carries only genuine matches.
        if (match && match.matches.length > 0) results.push(match);
      }
    }

    return Response.json({ query: q, results }, { headers });
  }

  private async handleGetSession(
    sessionId: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    const session = this.sessionManager.getSession(sessionId);

    if (!session) {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }

    await this.reloadPreferences();
    return Response.json(
      { session: await this.enrichSession(session) },
      { headers },
    );
  }

  private handleMarkSeen(
    sessionId: string,
    headers: Record<string, string>,
  ): Response {
    const session = this.sessionManager.getSession(sessionId);
    if (!session) {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }
    this.attentionTracker.markSeen(sessionId);
    this.sessionManager.markSeen(sessionId);
    return Response.json({ success: true }, { headers });
  }

  /**
   * Uncommitted work in a session's checkout, for the picker's "Move changes
   * to worktree" gate.
   *
   * Lazy and per-session on purpose. This is one `git status` on an explicit
   * user action (opening a context menu), so it costs nothing until someone
   * asks and can never be stale. The alternative, a dirty flag enriched onto
   * every row, would mean a git spawn per session per scan — exactly the cost
   * the PR resolver's cache and sweep exist to avoid.
   *
   * It deliberately reuses `readUncommitted`, the same reader the move itself
   * uses, rather than `readDirtyState`. The two disagree in ways that matter
   * here: `readDirtyState` reports an unreadable checkout as DIRTY (the safe
   * direction for prune, which is destructive) and counts ignored files
   * separately. A gate that said "dirty" where the move would answer
   * "nothing to move" would offer an action that then refuses.
   *
   * Which DIRECTORY it answers about matters for the same reason. A pane that
   * has `cd`ed somewhere else moves out of where it is now, not out of where
   * the session started, so the default is the session's effective cwd — the
   * pane's current path when there is one — exactly like every other
   * cwd-derived fact on a row. A caller that has already decided which
   * directory it will move from can name it with `?cwd=`, which is only
   * checked for shape: this endpoint runs one `git status` and reads nothing
   * out of it but counts, and a stricter rule (must equal the session's own
   * paths) would 400 on a pane cache one tick behind the caller's.
   */
  private async handleSessionDirty(
    sessionId: string,
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    const session = this.sessionManager.getSession(sessionId);
    if (!session) {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }

    const requested = url.searchParams.get("cwd");
    if (requested !== null && !isAbsolute(requested)) {
      return Response.json(
        { error: `'cwd' must be an absolute path, got '${requested}'` },
        { status: 400, headers },
      );
    }

    const checkout =
      requested ?? this.effectiveCwd(session, this.getPaneCache());
    if (!checkout) {
      return Response.json(
        { error: "Session has no working directory" },
        { status: 400, headers },
      );
    }

    const state = await readUncommitted(checkout);
    // Null means the cwd is not a readable git checkout. Reported as
    // `repo: false` rather than as an error: "this row has nothing to move"
    // is a perfectly ordinary answer to the question the menu is asking.
    if (!state) {
      return Response.json(
        { repo: false, dirty: false, modified: 0, untracked: 0 },
        { headers },
      );
    }

    return Response.json(
      {
        repo: true,
        dirty: state.modified + state.untrackedPaths.length > 0,
        modified: state.modified,
        untracked: state.untrackedPaths.length,
      },
      { headers },
    );
  }

  private handleDeleteSession(
    sessionId: string,
    headers: Record<string, string>,
  ): Response {
    const removed = this.sessionManager.removeSession(sessionId);

    if (!removed) {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }

    return Response.json({ success: true }, { headers });
  }

  private async handleActivePaneNotification(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400, headers });
    }

    const paneId = body.paneId;
    if (!paneId || typeof paneId !== "string") {
      return Response.json(
        { error: "Missing paneId" },
        { status: 400, headers },
      );
    }

    // Skip broadcasting if the focused pane belongs to ccmux (sidebar, picker, etc.)
    if (this.getPaneCache().get(paneId)?.ccmuxRole) {
      return Response.json({ success: true, sessionId: null }, { headers });
    }

    // Dedup identical consecutive focus events (caller discards the response)
    if (paneId === this.lastActivePaneId) {
      return Response.json({ success: true }, { headers });
    }
    this.lastActivePaneId = paneId;

    const session = this.resolveSession(paneId);
    const sessionId = session?.id ?? null;

    if (sessionId !== null) {
      const keepScrollTop =
        this.lastSidebarState.selectedSessionId === sessionId &&
        this.lastSidebarState.scrollTop !== undefined;
      this.lastSidebarState = {
        selectedSessionId: sessionId,
        selectedHeaderKey: null,
        ...(keepScrollTop
          ? { scrollTop: this.lastSidebarState.scrollTop }
          : {}),
      };
    }

    // Mark session as seen when user switches to its pane
    if (session?.attentionState) {
      this.attentionTracker.markSeen(session.id, false);
      this.sessionManager.setAttentionState(session.id, "read");
      this.attentionTracker.save();
      // Retract any delivered notification for this session — the user is
      // looking at the pane now, so the alert is stale. Fail-open (the closure
      // swallows its own errors); fire-and-forget so focus handling isn't
      // blocked on a notifier spawn / dbus round-trip.
      void this.retractNotification?.(session.id);
    }

    this.broadcastEvent({
      type: "active_pane",
      timestamp: new Date().toISOString(),
      sessionId,
      paneId,
    });

    return Response.json({ success: true, sessionId }, { headers });
  }

  /**
   * Handle an actionable-notification callback (from the ccmux-notifier app):
   * parse the body, delegate to the shared handler (all safety gating lives
   * there), and map its structured result to an HTTP status. The handler is
   * wired in `index.ts`; when unconfigured (e.g. server tests) this reports
   * 503 so a stray call fails safe rather than 200-ing a no-op.
   */
  private async handleNotificationActionRequest(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response> {
    if (!this.runNotificationAction) {
      return Response.json(
        { ok: false, error: "Notification actions not available" },
        { status: 503, headers },
      );
    }

    let body: {
      sessionId?: unknown;
      action?: unknown;
      statusChangedAt?: unknown;
      attentionGeneration?: unknown;
      userText?: unknown;
      payload?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return Response.json(
        { ok: false, error: "Invalid JSON body" },
        { status: 400, headers },
      );
    }

    // The ccmux-notifier helper passes the daemon's own opaque `--payload`
    // string back verbatim (see notifier/Sources/main.swift `postCallbackAsync`),
    // so sessionId/statusChangedAt live INSIDE it — the daemon stamped that
    // format in `buildCcmuxNotifierArgv`, so it owns parsing it here. Top-level
    // fields remain accepted for hand-testing, but a present `payload` wins.
    let payloadSessionId: string | undefined;
    let payloadStatusChangedAt: string | undefined;
    let payloadAttentionGeneration: number | undefined;
    if (typeof body.payload === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.payload);
      } catch {
        return Response.json(
          { ok: false, error: "Invalid payload JSON" },
          { status: 400, headers },
        );
      }
      if (parsed && typeof parsed === "object") {
        const p = parsed as {
          sessionId?: unknown;
          statusChangedAt?: unknown;
          attentionGeneration?: unknown;
        };
        if (typeof p.sessionId === "string") payloadSessionId = p.sessionId;
        if (typeof p.statusChangedAt === "string") {
          payloadStatusChangedAt = p.statusChangedAt;
        }
        if (typeof p.attentionGeneration === "number") {
          payloadAttentionGeneration = p.attentionGeneration;
        }
      }
    }

    const sessionId =
      payloadSessionId ??
      (typeof body.sessionId === "string" ? body.sessionId : undefined);
    const statusChangedAt =
      payloadStatusChangedAt ??
      (typeof body.statusChangedAt === "string"
        ? body.statusChangedAt
        : undefined);
    const attentionGeneration =
      payloadAttentionGeneration ??
      (typeof body.attentionGeneration === "number"
        ? body.attentionGeneration
        : undefined);

    if (sessionId === undefined || typeof body.action !== "string") {
      return Response.json(
        { ok: false, error: "Missing sessionId or action" },
        { status: 400, headers },
      );
    }

    const input: NotificationActionInput = {
      sessionId,
      action: body.action,
      statusChangedAt,
      attentionGeneration,
      userText: typeof body.userText === "string" ? body.userText : undefined,
    };

    const result = await this.runNotificationAction(input);
    return Response.json(
      result.ok
        ? { ok: true, action: result.action }
        : { ok: false, error: result.error },
      { status: result.code, headers },
    );
  }

  /**
   * Handle sidebar state update - relay selection to all sidebars
   */
  private async handleSidebarStateUpdate(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400, headers });
    }

    const selectedSessionId =
      typeof body.selectedSessionId === "string"
        ? body.selectedSessionId
        : null;
    const selectedHeaderKey =
      typeof body.selectedHeaderKey === "string"
        ? body.selectedHeaderKey
        : null;
    const version = typeof body.version === "number" ? body.version : undefined;
    const senderId =
      typeof body.senderId === "string" ? body.senderId : undefined;
    const scrollTop =
      typeof body.scrollTop === "number" && Number.isFinite(body.scrollTop)
        ? body.scrollTop
        : undefined;

    if (senderId !== undefined && version !== undefined) {
      const prevVersion = this.sidebarSenderVersions.get(senderId) ?? 0;
      if (version <= prevVersion) {
        return Response.json({ success: true, ignored: true }, { headers });
      }
      this.sidebarSenderVersions.delete(senderId);
      this.sidebarSenderVersions.set(senderId, version);
      if (this.sidebarSenderVersions.size > DaemonServer.MAX_SIDEBAR_SENDERS) {
        const oldest = this.sidebarSenderVersions.keys().next().value;
        if (oldest !== undefined) this.sidebarSenderVersions.delete(oldest);
      }
    }

    this.lastSidebarState = {
      selectedSessionId,
      selectedHeaderKey,
      ...(scrollTop !== undefined ? { scrollTop } : {}),
    };

    this.broadcastEvent({
      type: "sidebar_state",
      timestamp: new Date().toISOString(),
      selectedSessionId,
      selectedHeaderKey,
      ...(scrollTop !== undefined ? { scrollTop } : {}),
      version,
      senderId,
    });

    return Response.json({ success: true }, { headers });
  }

  /**
   * Kill a session's agent process
   */
  private async handleKillSession(
    sessionId: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    const session = this.sessionManager.getSession(sessionId);

    if (!session) {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }

    // Background rows' worker pid is owned by Claude's supervisor, never by
    // ccmux, so a direct SIGTERM is unsafe. If the agent defines a stop
    // command, shell out to it and let the supervisor tear the worker down;
    // otherwise the row stays read-only (400). Either way the row itself is
    // NOT removed here: removal is event-driven, via the Background Source's
    // roster watcher noticing the short drop out of `roster.json`.
    if (isBackgroundSession(session)) {
      const agent = this.getAgentByType(session.agentType);
      if (!agent?.backgroundStopCommand) {
        return Response.json(
          {
            error:
              "background session is read-only; this agent has no stop command",
          },
          { status: 400, headers },
        );
      }

      const argv = agent.backgroundStopCommand(session.id);
      try {
        const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
        const exitCode = await proc.exited;
        if (exitCode !== 0) {
          const stderr = (await new Response(proc.stderr).text()).trim();
          // A stop the supervisor has already applied is a success, not a
          // failure: removal lags the stop, so a second `x` inside that window
          // would otherwise report an error for a row that is on its way out.
          if (!agent.backgroundStopAlreadyGone?.test(stderr)) {
            return Response.json(
              { error: `Failed to stop background session: ${stderr}` },
              { status: 500, headers },
            );
          }
        }
      } catch (err: unknown) {
        return Response.json(
          { error: `Failed to stop background session: ${errorMessage(err)}` },
          { status: 500, headers },
        );
      }

      return Response.json({ success: true }, { headers });
    }

    if (!session.pid) {
      return Response.json(
        { error: "Session has no associated process" },
        { status: 400, headers },
      );
    }

    // Read the pid ONCE: `session` is a live reference the reconciler can
    // mutate during the wait below, and the process this call signalled is
    // the only one whose death may remove this row.
    const pid = session.pid;

    try {
      process.kill(pid, "SIGTERM");
    } catch (err: unknown) {
      if (isErrnoException(err) && err.code === "ESRCH") {
        // Process already dead. Nothing to wait for, and the row is stale by
        // definition — remove it now so the client's `x` lands instead of
        // sitting there until the next scan reaps it.
        this.sessionManager.removeSession(sessionId);
        return Response.json({ success: true, killed: true }, { headers });
      }
      return Response.json(
        { error: `Failed to kill process: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }

    // Removal is DEATH-GATED, not acknowledgement-gated: only once the process
    // is confirmed gone does the row go, and it goes here (daemon-side) so
    // every attached client learns about it through the same `session_removed`
    // broadcast rather than each one guessing locally. A process that outlives
    // the cap keeps its row and reports `killed: false`; the scan loop's
    // liveness cleanup owns it from there.
    const exited = await this.waitForExit(pid, 2000);
    if (exited) {
      // A pane-tracked id outlives the process it names: `createPaneTrackedSession`
      // mutates the row in place when a new agent appears in that pane, so a scan
      // tick inside the wait can hand this id a live pid that is not the death we
      // observed. Skip only a DIFFERENT non-null pid — skipping a null one would
      // reintroduce the lag this handler exists to fix.
      const current = this.sessionManager.getSession(sessionId);
      if (!current || current.pid === null || current.pid === pid) {
        this.sessionManager.removeSession(sessionId);
      }
    }

    return Response.json({ success: true, killed: exited }, { headers });
  }

  /**
   * Poll a pid's liveness until it exits or `timeoutMs` elapses. Returns true
   * if the process is gone. Signal 0 is the probe: it throws (ESRCH, or EPERM
   * once the pid is someone else's) exactly when the process we could signal
   * is no longer there.
   */
  private async waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        return true; // Process is gone
      }
      await Bun.sleep(100);
    }
    // Probe once more: the loop exits on the deadline, so without this a
    // process that died during the final sleep is reported as still running.
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    return false;
  }

  /**
   * Restart a session: kill the agent, then resume it in the same tmux pane.
   *
   * Every refusal that can be decided up front happens BEFORE the SIGTERM:
   * killing a session nothing can resume ends it for good. So the resume
   * command is built from the pre-kill row first, and reused after the wait
   * (the reconciler can reset a pane-tracked row's identity mid-wait). The
   * command is typed only once the old process is gone AND the pane is back
   * at a shell; anything else would land in a still-live agent's composer.
   */
  private async handleRestartSession(
    sessionId: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    const session = this.sessionManager.getSession(sessionId);

    if (!session) {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }

    if (!session.tmuxPane) {
      return Response.json(
        { error: "Session has no associated tmux pane" },
        { status: 400, headers },
      );
    }

    const resume = await this.buildRestartCommand(session);
    if (!resume.ok) {
      return Response.json({ error: resume.error }, { status: 400, headers });
    }

    if (await this.exitClosesPane(session)) {
      return Response.json(
        {
          error:
            "The agent is its pane's own command, so stopping it closes the " +
            "pane; restart refused and nothing was killed",
        },
        { status: 400, headers },
      );
    }

    if (this.restartsInFlight.has(sessionId)) {
      return Response.json(
        { error: "Session is already being restarted" },
        { status: 409, headers },
      );
    }
    this.restartsInFlight.add(sessionId);
    try {
      return await this.killAndResume(session, resume.command, headers);
    } finally {
      this.restartsInFlight.delete(sessionId);
    }
  }

  /**
   * Whether the agent is what its pane was opened to run (`tmux new-window
   * claude`), directly or through a launcher that exits with it (npm's `node`
   * wrapper, a `sh -c`), so the pane closes when it stops. An interactive
   * shell gives each job its own process group; an agent still in the pane's
   * own group has no prompt to return to. False when `ps` can't say.
   */
  private async exitClosesPane(session: Readonly<Session>): Promise<boolean> {
    const root = this.paneOf(session)?.panePid;
    if (!session.pid || !root) return false;
    if (session.pid === root) return true;
    try {
      const ps = Bun.spawn(["ps", "-o", "pgid=", "-p", String(session.pid)], {
        stdout: "pipe",
        stderr: "ignore",
      });
      return Number(await new Response(ps.stdout).text()) === root;
    } catch {
      return false;
    }
  }

  /** The half of {@link handleRestartSession} past its up-front refusals. */
  private async killAndResume(
    session: Readonly<Session>,
    resumeCommand: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    // tmux, not the shell, takes keys sent to a pane in copy-mode, and
    // `send-keys` still reports success.
    const inCopyMode = this.paneSendDeps.isPaneInMode ?? isPaneInMode;
    if (session.tmuxPane && (await inCopyMode(session.tmuxPane))) {
      return Response.json(
        {
          error: "Pane is in copy-mode; restart refused and nothing was killed",
        },
        { status: 409, headers },
      );
    }

    const pid = session.pid;
    if (pid) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (err: unknown) {
        if (!isErrnoException(err) || err.code !== "ESRCH") {
          return Response.json(
            { error: `Failed to kill process: ${errorMessage(err)}` },
            { status: 500, headers },
          );
        }
      }

      if (!(await this.waitForExit(pid, RESTART_EXIT_TIMEOUT_MS))) {
        return Response.json(
          {
            error:
              `Process ${pid} did not exit within ${RESTART_EXIT_TIMEOUT_MS / 1000}s ` +
              `of SIGTERM; resume command not sent (run \`${resumeCommand}\` once it exits)`,
          },
          { status: 409, headers },
        );
      }
    }

    // Resume in the same pane via the stable `%N` id, not the cached
    // `session:window.pane` coordinate (which goes stale when a lower-indexed
    // window closes mid-scan). `%N` is immutable for the pane's life.
    //
    // Re-read `session.tmuxPane`: the earlier guard held before the kill-wait,
    // but the binder nulls it if the pane closed during the wait. Bail instead
    // of running `send-keys -t null`.
    const target = session.tmuxPane;
    if (!target) {
      return Response.json(
        {
          error:
            "Session's tmux pane closed during restart; run " +
            `\`${resumeCommand}\` to resume`,
        },
        { status: 409, headers },
      );
    }

    // The pid is not the whole story: a row with no known pid skipped the
    // kill entirely, and a wrapper's exit can leave its agent child in the
    // foreground. The resume command is shell input, so the pane must be
    // sitting at a shell before it is typed.
    const foreground = await this.waitForShellForeground(target);
    if (!isShellCommand(foreground)) {
      const shown = foreground ?? "unknown";
      // Past a kill the agent is gone, so the refusal hands over the command
      // that would have resumed it; without one nothing was touched.
      return Response.json(
        {
          error: pid
            ? `Agent exited but the pane foreground is "${shown}", not a shell; ` +
              `resume command not sent (run \`${resumeCommand}\` to resume)`
            : `Pane foreground is "${shown}", not a shell, and the session has ` +
              "no pid to stop; nothing was killed",
        },
        { status: 409, headers },
      );
    }

    // Asked again: the user can scroll the pane while the agent exits.
    if (await inCopyMode(target)) {
      return Response.json(
        {
          error:
            "Pane is in copy-mode; resume command not sent " +
            `(run \`${resumeCommand}\` to resume)`,
        },
        { status: 409, headers },
      );
    }

    const sent = await this.paneSendDeps.sendLiteralToPane(
      target,
      resumeCommand,
      true,
    );
    if (!sent) {
      return Response.json(
        {
          error:
            "tmux send-keys failed; run " +
            `\`${resumeCommand}\` in the pane to resume`,
        },
        { status: 500, headers },
      );
    }

    return Response.json({ success: true }, { headers });
  }

  /**
   * The command that resumes `session`, or why there is none. An agent's
   * `resumeCommand` wins; only Claude has the `--resume <id>` fallback, since
   * typing the claude binary into another agent's pane starts the wrong agent.
   * A command that names the session (an `{id}` template, or that fallback)
   * needs the native id: the synthetic `<agent>_pane<N>` id resumes nothing,
   * and Claude without one would start a fresh session. Id-less templates
   * (`opencode --continue`, `pi -c`) resume the cwd's latest session and
   * need nothing.
   */
  private async buildRestartCommand(
    session: Session,
  ): Promise<{ ok: true; command: string } | { ok: false; error: string }> {
    const template = this.getAgentByType(session.agentType)?.resumeCommand;
    const noNativeId = {
      ok: false as const,
      error:
        `Session has no native ${getAgentDisplayName(session.agentType)} ` +
        "session ID to resume; restart refused and nothing was killed",
    };

    if (template) {
      if (!template.includes("{id}")) return { ok: true, command: template };
      if (!session.nativeSessionId) return noNativeId;
      return {
        ok: true,
        command: substitutePlaceholders(template, {
          id: session.nativeSessionId,
        }),
      };
    }

    if (session.agentType !== "claude") {
      return {
        ok: false,
        error:
          `Agent '${session.agentType}' has no resume command; set ` +
          `'agents.${session.agentType}.resumeCommand' in ccmux.json to restart it`,
      };
    }
    if (!session.nativeSessionId) return noNativeId;
    const { command = "claude" } = await getPreferences();
    return {
      ok: true,
      command: `${command} --resume ${session.nativeSessionId}`,
    };
  }

  /**
   * The pane's foreground command, polled briefly until it is a shell: the
   * shell takes the terminal back a moment after the agent exits. Null when
   * the probe fails (a closed pane), which the caller treats as not-a-shell.
   */
  private async waitForShellForeground(pane: string): Promise<string | null> {
    const getPaneCommand =
      this.paneSendDeps.getPaneCommand ?? getPaneCurrentCommand;
    const deadline = Date.now() + RESTART_SHELL_WAIT_MS;
    let foreground = await getPaneCommand(pane);
    while (!isShellCommand(foreground) && Date.now() < deadline) {
      await Bun.sleep(100);
      foreground = await getPaneCommand(pane);
    }
    return foreground;
  }

  /**
   * Kill all sessions with active processes, and reap every in-flight
   * invoke worker.
   *
   * Invoke teardown is owned here, not by the client: a subprocess invoke
   * has no session for the SIGTERM loop to reach, and a Claude invoke runs
   * `claude` in a detached `ccmux-invoke-<id>` session that SIGTERM alone
   * does not unwind (the invoker keeps polling for the turn end until its
   * per-invocation timeout). The daemon's `listInvocations()` is the
   * authoritative set of what is in flight; cancelling each one aborts the
   * invoker so it tears down its own resources and emits
   * `invocation_finished`. The client's in-flight set is a lossy mirror
   * (it never hydrates invokes it did not see start), so relying on it
   * would strand any invoke a mid-run-opened TUI never observed.
   */
  private handleKillAllSessions(headers: Record<string, string>): Response {
    // `cancel()` only fires the async abort; the synchronous SIGTERM loop below
    // may still reach a Claude invoke's live pid first, but the `cancelled`
    // outcome holds (the turn-end poll exits on the abort, not the SIGTERM).
    let cancelledInvocations = 0;
    for (const record of this.invocationManager.listInvocations()) {
      if (record.status !== "running") continue;
      this.invocationManager.cancel(record.invocationId);
      cancelledInvocations++;
    }

    // Exclude background rows from this bulk sweep: ccmux never owns their
    // worker pid (Claude's supervisor does), so stopping one means shelling out
    // to the agent's `backgroundStopCommand` per row. Deliberate asymmetry:
    // single-row `x` (handleKillSession) and kill-group DO stop them.
    const sessions = this.sessionManager
      .getSessions()
      .filter((s) => s.pid !== null && !isBackgroundSession(s));

    let killed = 0;
    let failed = 0;

    for (const session of sessions) {
      try {
        process.kill(session.pid!, "SIGTERM");
        killed++;
      } catch (err: unknown) {
        if (isErrnoException(err) && err.code === "ESRCH") {
          killed++; // Already dead counts as success
        } else {
          failed++;
        }
      }
    }

    return Response.json(
      { success: true, killed, failed, cancelledInvocations },
      { headers },
    );
  }

  /**
   * `POST /sessions/:id/interrupt`: stop the turn a session is running by
   * typing its agent's interrupt keys (`AgentDef.interrupt`) into its pane,
   * the picker's `i`. It never ends the session.
   *
   * Every refusal is checked here, against the daemon's own state, rather
   * than trusted from the caller, whose copy of the row can be a beat old:
   *
   * - An invoke-driven row is refused, never cancelled: a one-shot's run is
   *   unwound through `POST /invoke/:id/cancel`, which `x` already offers.
   * - A row with no pane (background, subprocess invoke) has nowhere to type.
   * - Only a `working` row takes the keys. Escape on a `waiting` row is a
   *   permission Deny, and on an idle one it clears a draft or arms rewind;
   *   Ctrl+C at idle arms an exit.
   * - A second interrupt is refused (429) while the first is in flight, and
   *   then while its interrupt tag is live (`markInterruptRequested`): a key
   *   that lands does not flip the row to idle until the agent's next marker,
   *   log line or scan, so a double-tap would pass the gate above and land on
   *   the composer. The in-flight slot is taken BEFORE any await, so two
   *   requests racing in cannot both pass.
   * - A pane whose foreground is no longer the agent (a shell, an editor)
   *   gets nothing, the same fail-closed check every send runs.
   */
  private async handleInterruptSession(
    sessionId: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    const refuse = (status: number, reason: string, error: string) =>
      Response.json({ error, reason }, { status, headers });

    const session = this.sessionManager.getSession(sessionId);
    if (!session) return refuse(404, "not-found", "Session not found");
    // Derived the way enrichment derives it (the pane's tmux session name):
    // the stored row is deliberately invocation-unaware.
    if (originInvocationIdFromSessionName(this.paneOf(session)?.sessionName)) {
      return refuse(
        409,
        "invoke",
        "Session is an invocation; cancel it instead of interrupting",
      );
    }
    const pane =
      session.trackingMode === "background" ? null : session.tmuxPane;
    if (!pane) {
      return refuse(400, "no-pane", "Session has no associated tmux pane");
    }
    if (session.status !== "working") {
      return refuse(
        409,
        "not-working",
        `Session is ${session.status}; only a working session is interrupted`,
      );
    }
    const spec = this.getAgentByType(session.agentType)?.interrupt;
    if (!spec || spec.keys.length === 0) {
      return refuse(
        400,
        "no-interrupt-key",
        `No interrupt key is configured for ${session.agentType}`,
      );
    }

    if (
      this.interruptsInFlight.has(sessionId) ||
      this.sessionManager.isInterruptPending(sessionId)
    ) {
      return refuse(429, "cooldown", "Session was just interrupted");
    }

    this.interruptsInFlight.add(sessionId);
    try {
      const { live, foreground } = await checkForegroundLiveness(
        pane,
        this.paneSendDeps.getPaneCommand ?? getPaneCurrentCommand,
      );
      if (!live) {
        return refuse(
          409,
          "not-at-agent",
          `Session is no longer at the agent (pane foreground is "${foreground ?? "unknown"}")`,
        );
      }
      // tmux, not the agent, takes keys sent to a pane in copy-mode.
      if (await (this.paneSendDeps.isPaneInMode ?? isPaneInMode)(pane)) {
        return refuse(409, "pane-in-mode", "Pane is in copy-mode");
      }

      const paneContent = spec.prelude
        ? await (this.paneSendDeps.capturePane ?? capturePane)(pane, 20)
        : "";
      const keys = interruptKeySequence(spec, paneContent);
      // Every await takes a beat, and a turn that ended meanwhile must not
      // get a key meant for it, so the row is re-read before EACH key,
      // including the later keys of a sequence (OpenCode's second Escape,
      // the Escape after Claude's INSERT prelude).
      const stillWorking = () => {
        const current = this.sessionManager.getSession(sessionId);
        return current?.status === "working" && current.tmuxPane === pane;
      };
      if (!stillWorking()) {
        return refuse(
          409,
          "not-working",
          "Session stopped working before the interrupt was sent",
        );
      }

      // The tag makes the row's next drop to idle the stop the user asked
      // for, and lifts Claude's 30s stale-pane guard. It stays when a send
      // fails: an earlier key may already have landed.
      this.sessionManager.markInterruptRequested(sessionId);
      const sendKey = this.paneSendDeps.sendKeyToPane ?? sendKeyToPane;
      const sent: string[] = [];
      for (const key of keys) {
        if (sent.length > 0) {
          await Bun.sleep(INTERRUPT_KEY_GAP_MS);
          if (!stillWorking()) break;
        }
        // Target the stable `%N` id, as every send does.
        if (!(await sendKey(pane, key))) {
          return refuse(500, "send-failed", `tmux send-keys ${key} failed`);
        }
        sent.push(key);
      }
      return Response.json({ success: true, keys: sent }, { headers });
    } finally {
      this.interruptsInFlight.delete(sessionId);
    }
  }

  /**
   * Send text to a session's tmux pane
   */
  private async handleSendToSession(
    sessionId: string,
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response> {
    const session = this.resolveSession(sessionId);

    if (!session) {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }

    if (!session.tmuxPane) {
      return Response.json(
        { error: "Session has no associated tmux pane" },
        { status: 400, headers },
      );
    }

    let body: { text?: string; enter?: boolean };
    try {
      body = (await req.json()) as { text?: string; enter?: boolean };
    } catch {
      return Response.json(
        { error: "Invalid JSON body" },
        { status: 400, headers },
      );
    }

    const { text: rawText, enter = true } = body;
    if (!rawText || typeof rawText !== "string") {
      return Response.json(
        { error: "Missing or invalid 'text' field" },
        { status: 400, headers },
      );
    }

    // Defense in depth: the payload is delivered via `tmux paste-buffer -p`
    // (bracketed paste) whenever it's multiline or over the literal cap, and
    // a literal ESC byte inside a bracketed paste can emit its `ESC[201~`
    // terminator early, leaking the remainder of the payload as live
    // keystrokes into the pane. Strip C0/DEL/C1 controls up front (keeping
    // `\t`/`\n`, mirroring the review hand-back's client-side strip in
    // `review.ts`) so the cap check below runs against the text that's
    // actually sent, and so callers who don't sanitize client-side (e.g. a
    // future `/handoff`) are covered here regardless.
    const text = stripControlChars(rawText, {
      keepNewlines: true,
      keepTabs: true,
    });

    // A payload of nothing but control chars (e.g. a lone ESC) strips to the
    // empty string. `sendLiteralToPane(target, "", true)` would still press
    // Enter with nothing queued in front of it, submitting whatever already
    // sits in the pane's composer or accepting a pending dialog — reject
    // before that reaches the pane rather than let stripping manufacture a
    // no-op-looking Enter press.
    if (text.length === 0) {
      return Response.json(
        { error: "Text is empty after control-character sanitization" },
        { status: 400, headers },
      );
    }

    // Single-line text under MAX_SEND_TEXT_CHARS goes argv-bound through
    // `send-keys -l`; anything multiline, or over that cap, goes through the
    // stdin-fed `load-buffer`/`paste-buffer` path instead, which is capped
    // much higher since it isn't argv-bound. Reject only above the paste cap.
    const usesPastePath =
      text.includes("\n") || text.length > MAX_SEND_TEXT_CHARS;
    const cap = usesPastePath ? MAX_SEND_PASTE_CHARS : MAX_SEND_TEXT_CHARS;
    if (text.length > cap) {
      return Response.json(
        {
          error: `Text exceeds maximum length of ${cap.toLocaleString("en-US")} characters`,
        },
        { status: 400, headers },
      );
    }

    // Target the stable `%N` pane id (guaranteed non-null by the guard above),
    // NOT the cached `session:window.pane` coordinate, which goes stale on a
    // window renumber within the scan interval and would inject text into the
    // wrong pane. `%N` is immutable for the pane's life.
    const target = session.tmuxPane;

    const sent = usesPastePath
      ? await this.paneSendDeps.sendPromptToPane(target, text, enter)
      : await this.paneSendDeps.sendLiteralToPane(target, text, enter);
    if (!sent) {
      return Response.json(
        { error: "Failed to send to session" },
        { status: 500, headers },
      );
    }

    return Response.json({ success: true }, { headers });
  }

  /**
   * Capture pane content for a session
   */
  private async handleScreenSession(
    sessionId: string,
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    const session = this.resolveSession(sessionId);

    if (!session) {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }

    if (!session.tmuxPane) {
      return Response.json(
        { error: "Session has no associated tmux pane" },
        { status: 400, headers },
      );
    }

    const lines = parseInt(url.searchParams.get("lines") ?? "50", 10);
    const lineCount = isNaN(lines) || lines < 1 ? 50 : lines;

    const content = await capturePane(session.tmuxPane, lineCount);

    return Response.json(
      {
        content,
        sessionId: session.id,
        paneId: session.tmuxPane,
        lines: lineCount,
      },
      { headers },
    );
  }

  /**
   * `GET /sessions/:ref/resolve?callerPane=%7`: which session a REFERENCE
   * names (see `session-ref.ts`), and its current state.
   *
   * Only sessions clients can see: a caller goes on to follow the row over
   * SSE, and a hidden one never sends an event, its removal included.
   */
  private handleResolveSession(
    ref: string,
    url: URL,
    headers: Record<string, string>,
  ): Response {
    const resolution = resolveSessionRef(ref, {
      sessions: this.sessionManager
        .getSessions()
        .filter((s) => isVisibleSession(s)),
      panes: this.getPaneCache(),
      callerPane: url.searchParams.get("callerPane"),
    });
    if (resolution.outcome === "not-found") {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }
    if (resolution.outcome === "ambiguous") {
      return Response.json(
        {
          error: `Ambiguous session reference "${ref}"`,
          candidates: resolution.candidates,
        },
        { status: 409, headers },
      );
    }
    const { session, tier, exact, proximity } = resolution;
    return Response.json(
      {
        session: {
          id: session.id,
          status: session.status,
          tmuxPane: session.tmuxPane,
          previousStatus: session.previousStatus,
        },
        resolution: { ref, tier, exact, proximity },
      },
      { headers },
    );
  }

  /**
   * `GET /sessions/:ref/transcript?turns=N&callerPane=%7` — the last N turns
   * of a session's conversation, read from the agent's own transcript.
   *
   * The `:ref` segment is a session REFERENCE (see `session-ref.ts`), not
   * only an id: exact refs behave as `resolveSession` always has, and a
   * fuzzy ref is scoped by the caller's pane. An ambiguous ref is REFUSED
   * with the full candidate list rather than guessed at.
   *
   * No reader for the agent, or nothing readable yet, degrades to a pane
   * capture (`source: "pane"`). `capturePane` returns "" on ANY failure, so
   * an empty capture is a 400 rather than an empty success.
   */
  private async handleSessionTranscript(
    ref: string,
    url: URL,
    headers: Record<string, string>,
  ): Promise<Response> {
    const resolution = resolveSessionRef(ref, {
      sessions: this.sessionManager.getSessions(),
      panes: this.getPaneCache(),
      callerPane: url.searchParams.get("callerPane"),
    });

    if (resolution.outcome === "not-found") {
      return Response.json(
        { error: "Session not found" },
        { status: 404, headers },
      );
    }
    if (resolution.outcome === "ambiguous") {
      return Response.json(
        {
          error: `Ambiguous session reference "${ref}"`,
          candidates: resolution.candidates,
        },
        { status: 409, headers },
      );
    }

    const session = resolution.session;
    // A read CLAMPS a count it can't fully serve (the asymmetry with
    // `POST /handoff`, which refuses, is explained there), but a value that is
    // not a count at all was never a request for N turns and is refused rather
    // than silently read as 1, which `turns=true` used to be.
    const requested = parseTurnsField(url.searchParams.get("turns"));
    if (requested.kind === "invalid") {
      return Response.json(
        { error: "Invalid 'turns' value (expected a whole number)" },
        { status: 400, headers },
      );
    }
    const turns =
      requested.kind === "absent" || requested.value < 1
        ? 1
        : Math.min(requested.value, MAX_TURNS);

    const resolved = {
      ref,
      tier: resolution.tier,
      exact: resolution.exact,
      proximity: resolution.proximity,
    };

    const transcript = await readSessionTranscript(session, turns);
    if (transcript) {
      return Response.json(
        {
          sessionId: session.id,
          agentType: session.agentType,
          source: "transcript",
          // Transcript text is agent-authored and reaches a TTY on the way
          // out, so an ESC sequence in it would be INTERPRETED (a title
          // change, an OSC 52 clipboard write). Newlines and tabs survive:
          // unlike the pane branch below, this text carries code.
          turns: transcript.turns.map((turn) => ({
            ...turn,
            text: stripControlChars(turn.text, {
              keepNewlines: true,
              keepTabs: true,
            }),
          })),
          truncated: transcript.truncated,
          resolution: resolved,
        },
        { headers },
      );
    }

    if (!session.tmuxPane) {
      return Response.json(
        { error: "Session has no readable transcript and no tmux pane" },
        { status: 400, headers },
      );
    }

    const capture = stripControlChars(await capturePane(session.tmuxPane), {
      keepNewlines: true,
    }).trim();
    if (capture.length === 0) {
      return Response.json(
        { error: "Session has no readable transcript and its pane is empty" },
        { status: 400, headers },
      );
    }

    return Response.json(
      {
        sessionId: session.id,
        agentType: session.agentType,
        source: "pane",
        // Role is nominal here: a screen capture is not a parsed turn.
        turns: [{ role: "assistant", text: capture }],
        // Always: `capturePane` reads the visible tail (50 lines by
        // default), so a pane capture is never the whole response.
        truncated: true,
        resolution: resolved,
      },
      { headers },
    );
  }

  /**
   * `POST /handoff` — read one session's last response and give it to
   * another session (or to a session spawned for it).
   *
   * Composed SERVER-SIDE, deliberately: the payload never transits the
   * caller's context, and the provenance header can therefore be trusted to
   * describe the session it names.
   *
   * Every refusal here is a refusal on purpose. The three that matter:
   *
   * - An AMBIGUOUS ref, at either end, is refused with the candidate list and
   *   never guessed at. Delivering a prompt into the wrong session is the
   *   worst thing this endpoint can do, so it is the one thing it will not
   *   risk (settled decision 6 in `session-handoff-plan.md`).
   * - A target in `waiting` is refused: answering a permission dialog with a
   *   pasted peer response is not a thing anyone asked for.
   * - A source with no readable transcript is refused rather than degraded to
   *   a pane capture. A screen scrape is fine to READ (`GET /transcript`
   *   falls back to one) and useless as a PROMPT: box drawing, spinners and
   *   half a composer are noise the receiving agent has to reason about.
   */
  private async handleHandoff(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response> {
    let body: {
      from?: unknown;
      to?: unknown;
      turns?: unknown;
      note?: unknown;
      callerPane?: unknown;
      spawn?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return Response.json(
        { error: "Invalid JSON body" },
        { status: 400, headers },
      );
    }

    if (typeof body.from !== "string" || body.from.trim() === "") {
      return Response.json(
        { error: "Missing or invalid 'from' field" },
        { status: 400, headers },
      );
    }
    const fromRef = body.from;

    const spawnRequest = normalizeHandoffSpawn(body.spawn);
    if (!spawnRequest.ok) {
      return Response.json(
        { error: spawnRequest.error },
        { status: 400, headers },
      );
    }

    const toRef = body.to;
    if (spawnRequest.value && toRef != null) {
      return Response.json(
        {
          error:
            "'to' and 'spawn' are mutually exclusive: a handoff either goes to an existing session or opens a new one",
        },
        { status: 400, headers },
      );
    }
    // Blank-after-trim is the same mistake as absent, and it is refused the
    // same way at BOTH ends: `to: "   "` would otherwise reach the resolver
    // as a ref nothing can match and come back as a confusing 404.
    if (
      !spawnRequest.value &&
      (typeof toRef !== "string" || toRef.trim() === "")
    ) {
      return Response.json(
        { error: "Missing or invalid 'to' field (or pass 'spawn')" },
        { status: 400, headers },
      );
    }

    // REFUSED, where `GET /transcript` clamps the same field to the legal
    // range. The asymmetry is the consequence: a read that asks for too much
    // gets the most it can have, while this endpoint PASTES into somebody
    // else's composer, so a caller who miscounted should learn that from an
    // error rather than from a peer receiving a different amount of context
    // than they asked to send.
    const requested = parseTurnsField(body.turns);
    if (
      requested.kind === "invalid" ||
      (requested.kind === "ok" &&
        (requested.value < 1 || requested.value > MAX_TURNS))
    ) {
      return Response.json(
        { error: `Invalid 'turns' field (expected 1-${MAX_TURNS})` },
        { status: 400, headers },
      );
    }
    const turns = requested.kind === "ok" ? requested.value : 1;

    let note: string | undefined;
    if (body.note != null) {
      if (typeof body.note !== "string") {
        return Response.json(
          { error: "Invalid 'note' field" },
          { status: 400, headers },
        );
      }
      // Trimmed BEFORE the cap, because the header would have trimmed it
      // anyway: a note is measured as what actually travels.
      const trimmed = body.note.trim();
      // The header folds a note to one line and drops it when nothing is left,
      // so a note of pure whitespace would travel as no note at all behind a
      // 200 that says it was sent. Refused instead, at the only moment the
      // sender is still listening.
      if (trimmed === "") {
        return Response.json(
          { error: "Invalid 'note' field (a note cannot be only whitespace)" },
          { status: 400, headers },
        );
      }
      if (trimmed.length > MAX_HANDOFF_NOTE_CHARS) {
        return Response.json(
          {
            error: `Note exceeds ${MAX_HANDOFF_NOTE_CHARS} characters (a note is a one-liner; put the detail in the payload)`,
          },
          { status: 400, headers },
        );
      }
      note = trimmed;
    }

    const callerPane =
      typeof body.callerPane === "string" ? body.callerPane : null;
    const refContext = {
      sessions: this.sessionManager.getSessions(),
      panes: this.getPaneCache(),
      callerPane,
    };

    const fromResolution = resolveSessionRef(fromRef, refContext);
    if (fromResolution.outcome !== "resolved") {
      return this.refuseRef("from", fromRef, fromResolution, headers);
    }
    const source = fromResolution.session;

    // Read through the reader layer IN-PROCESS rather than over HTTP: the
    // endpoint is the same daemon, and a loopback round-trip would only add a
    // way for the two ends to disagree about what was read.
    const transcript = await readSessionTranscript(source, turns);
    if (!transcript) {
      return Response.json(
        {
          error:
            `Session ${source.id} (${source.agentType}) has no readable transcript. ` +
            `A handoff will not fall back to a pane capture: a screen scrape is not a prompt.`,
          reason: "no-transcript",
        },
        { status: 409, headers },
      );
    }

    // The SAME renderer `ccmux last --turns N` prints and the picker's Copy
    // dialog puts on the clipboard: one turn bare (it IS the last response),
    // several with `user:` / `assistant:` labels. A receiver therefore sees
    // exactly what the CLI would have shown for the same count, which is what
    // makes the header's session id a usable pointer rather than a different
    // rendering of the same conversation.
    const payload = stripControlChars(renderTurns(transcript.turns), {
      keepNewlines: true,
      keepTabs: true,
    }).trim();
    if (payload.length === 0) {
      return Response.json(
        {
          error: `Session ${source.id} has nothing to hand off (its last response is empty)`,
          reason: "empty-payload",
        },
        { status: 409, headers },
      );
    }

    // The pane's real cwd where there is one, `session.cwd` only as the
    // fallback. For a native Claude session `session.cwd` can be a
    // `decodeProjectPath` guess, which cannot tell a `-` in a directory name
    // from the `/` it encodes, and the receiving agent may `cd` into what
    // the header quotes (issue #121). Same notion of "where this session lives"
    // the git/PR enrichment already uses, so the header's cwd and its branch
    // can never describe two different directories.
    const sourceCwd = this.effectiveCwd(source, refContext.panes);
    // `session.gitBranch` plus the git cache, never a fresh `git` spawn: the
    // header reports what the daemon already knows and omits the segment when
    // it knows nothing, rather than paying a subprocess for a decoration.
    const branch =
      this.gitInfoCache.get(sourceCwd)?.info.branch ?? source.gitBranch;
    const header = formatHandoffHeader(
      {
        sessionId: source.id,
        agentType: source.agentType,
        cwd: sourceCwd,
        branch,
      },
      new Date(),
      note,
    );
    // One cap for both destinations. The paste path's cap is the binding one
    // for an existing session, and it sits well under `POST /spawn`'s own
    // prompt budget, so a handoff behaves identically whichever way it lands.
    const composed = composeHandoff(header, payload, MAX_SEND_PASTE_CHARS);
    const truncated = composed.truncated || transcript.truncated;

    // THE control-char guarantee, on the FINAL composed text — the exact bytes
    // that get pasted. The strip above covers the transcript payload, which is
    // only one of the composed text's sources: the note is caller-supplied and
    // merely whitespace-folded (`\x1b` is not `\s`), and a cwd may legally
    // contain control bytes on POSIX, so either can carry an ESC into the
    // header. A literal ESC inside a bracketed paste can emit its `ESC[201~`
    // terminator early and leak the remainder into the pane as live
    // keystrokes, so nothing downstream of here may be un-stripped.
    const text = stripControlChars(composed.text, {
      keepNewlines: true,
      keepTabs: true,
    });

    const from = {
      sessionId: source.id,
      agentType: source.agentType,
      resolution: {
        ref: fromRef,
        tier: fromResolution.tier,
        exact: fromResolution.exact,
        proximity: fromResolution.proximity,
      },
    };

    if (spawnRequest.value) {
      return await this.handoffToNewSession(
        text,
        { from, truncated, chars: text.length },
        {
          agent: spawnRequest.value.agent ?? source.agentType,
          // Same live cwd the header quotes: a spawn defaulting to the
          // source's directory must open where the header says the work is,
          // not in a decoded guess at it (issue #121).
          cwd: spawnRequest.value.cwd ?? sourceCwd,
          callerPane,
        },
        headers,
      );
    }

    const toResolution = resolveSessionRef(String(toRef), refContext);
    if (toResolution.outcome !== "resolved") {
      return this.refuseRef("to", String(toRef), toResolution, headers);
    }
    const target = toResolution.session;

    if (target.id === source.id) {
      return Response.json(
        {
          error: "A session cannot hand off to itself",
          reason: "self-handoff",
        },
        { status: 400, headers },
      );
    }

    const to = {
      sessionId: target.id,
      agentType: target.agentType,
      resolution: {
        ref: String(toRef),
        tier: toResolution.tier,
        exact: toResolution.exact,
        proximity: toResolution.proximity,
      },
    };

    // Guard stack, in order. `ambiguousWait` and the pane check come before
    // the status branch because they disqualify the target outright: queueing
    // for a row that can never safely receive a paste would just defer the
    // same refusal by up to half an hour.
    if (isAmbiguousWait(target)) {
      return Response.json(
        { error: AMBIGUOUS_WAIT_ERROR, reason: "ambiguous-wait", from, to },
        { status: 409, headers },
      );
    }
    if (!target.tmuxPane) {
      return Response.json(
        {
          error: `Session ${target.id} has no tmux pane to deliver into`,
          reason: "no-pane",
          from,
          to,
        },
        { status: 409, headers },
      );
    }

    if (target.status === "waiting") {
      return Response.json(
        {
          error:
            `Session ${target.id} has a pending prompt. A handoff is never used to answer one: ` +
            `resolve it in the pane, then hand off again.`,
          reason: "target-waiting",
          from,
          to,
        },
        { status: 409, headers },
      );
    }

    const queueArgs = { source, target, text, truncated, from, to, headers };
    if (target.status === "working") {
      return this.queueHandoff(queueArgs);
    }

    // Serialized per target, so a second handoff aimed at the same idle
    // session waits for the first to finish rather than pasting over it.
    const delivery = await this.serializeHandoffDelivery(target.id, () =>
      this.deliverHandoff(target, text),
    );
    // The target stopped being idle while we waited our turn (or while the
    // liveness probe ran). That is the `working` case arriving late, so it
    // gets the `working` answer: queued, with a delivery owed on idle.
    if (!delivery.ok && delivery.reason === "target-busy") {
      return this.queueHandoff(queueArgs);
    }
    if (!delivery.ok) {
      return Response.json(
        { error: delivery.error, reason: delivery.reason, from, to },
        { status: delivery.code, headers },
      );
    }

    return Response.json(
      {
        status: "delivered",
        from,
        to,
        chars: text.length,
        truncated,
      },
      { headers },
    );
  }

  /**
   * Queue a handoff for a target that is mid-turn, and answer its sender.
   *
   * The unsafe-payload check runs HERE as well as at delivery, and the
   * duplication is the point: both of its inputs are already frozen (the
   * composed text, and the target agent's own pattern), so a payload that
   * agent can never receive is knowable now. Without this the sender was told
   * "queued" and the dequeue-time check silently dropped the record half an
   * hour later, with nobody left to report it to.
   */
  private queueHandoff(args: {
    source: Session;
    target: Session;
    text: string;
    truncated: boolean;
    from: unknown;
    to: unknown;
    headers: Record<string, string>;
  }): Response {
    const { source, target, text, truncated, from, to, headers } = args;

    const agentDef = this.getAgentByType(target.agentType);
    if (
      matchesUnsafeReplyPattern(
        text,
        agentDef?.notificationActions?.unsafeReplyPattern,
      )
    ) {
      return Response.json(
        {
          error: unsafeHandoffError(target.agentType),
          reason: "unsafe-payload",
          from,
          to,
        },
        { status: 409, headers },
      );
    }

    const { record, replaced } = this.handoffQueue.enqueue({
      fromSessionId: source.id,
      toSessionId: target.id,
      text,
      truncated,
    });
    this.rebroadcastSession(target.id);
    // The live status, not the snapshot this handoff was resolved against:
    // the caller can reach here from the idle path too, when the target
    // turned over mid-request.
    const status = this.sessionManager.getSession(target.id)?.status ?? "busy";
    console.log(
      `handoff: queued ${source.id} -> ${target.id} (target is ${status})` +
        (replaced
          ? `, replacing a pending handoff from ${replaced.fromSessionId}`
          : ""),
    );
    // The target may have gone idle between the status read above and the
    // enqueue, in which case its `working -> idle` event has already fired
    // and nothing else is coming to trigger delivery. Re-read and deliver
    // now if so; `take()` makes the double-delivery race impossible.
    void this.deliverQueuedHandoff(target.id);
    return Response.json(
      {
        status: "queued",
        from,
        to,
        chars: text.length,
        truncated,
        queuedAt: new Date(record.queuedAt).toISOString(),
        expiresAt: new Date(record.expiresAt).toISOString(),
        ...(replaced
          ? { replaced: { fromSessionId: replaced.fromSessionId } }
          : {}),
      },
      { headers },
    );
  }

  /**
   * Run `fn` with no other handoff delivery in flight for `sessionId`.
   *
   * A plain mutex rather than a queue with a depth limit: the things that can
   * contend here are a `POST /handoff` and a deliver-on-idle, and both are
   * already bounded (one pending record per target, one HTTP request per
   * sender). The chain entry is removed by whichever link is last, so an idle
   * target costs nothing.
   */
  private async serializeHandoffDelivery<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prior = this.handoffDeliveryChain.get(sessionId);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    this.handoffDeliveryChain.set(sessionId, held);
    // A prior link that threw must not strand everyone behind it.
    if (prior) await prior.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.handoffDeliveryChain.get(sessionId) === held) {
        this.handoffDeliveryChain.delete(sessionId);
      }
    }
  }

  /** Render an unresolved session ref as the right refusal for its end. */
  private refuseRef(
    end: "from" | "to",
    ref: string,
    resolution: Exclude<SessionRefResolution, { outcome: "resolved" }>,
    headers: Record<string, string>,
  ): Response {
    if (resolution.outcome === "ambiguous") {
      return Response.json(
        {
          error: `Ambiguous session reference "${ref}" for '${end}'`,
          reason: "ambiguous-ref",
          end,
          candidates: resolution.candidates,
        },
        { status: 409, headers },
      );
    }
    return Response.json(
      {
        error: `Session not found for '${end}': ${ref}`,
        reason: "not-found",
        end,
      },
      { status: 404, headers },
    );
  }

  /**
   * The delivery half of the guard stack, re-runnable. Everything it checks
   * can have moved since the handoff was composed (a queued one waits up to
   * half an hour), which is exactly why the dequeue path calls this rather
   * than trusting the checks that ran at enqueue time.
   *
   * Call it through {@link serializeHandoffDelivery}: it is several awaits
   * long, and two concurrent runs against one target both paste.
   */
  private async deliverHandoff(
    target: Session,
    text: string,
  ): Promise<
    { ok: true } | { ok: false; code: number; reason: string; error: string }
  > {
    if (isAmbiguousWait(target)) {
      return {
        ok: false,
        code: 409,
        reason: "ambiguous-wait",
        error: AMBIGUOUS_WAIT_ERROR,
      };
    }
    if (!target.tmuxPane) {
      return {
        ok: false,
        code: 409,
        reason: "no-pane",
        error: `Session ${target.id} has no tmux pane to deliver into`,
      };
    }
    if (target.status !== "idle") {
      return {
        ok: false,
        code: 409,
        reason: target.status === "waiting" ? "target-waiting" : "target-busy",
        error: `Session ${target.id} is ${target.status}; a handoff is only ever delivered into an idle composer`,
      };
    }

    // Fail CLOSED: the reconciler keeps a dead agent's session idle with its
    // pane still bound, so a handoff pasted after the agent exited would run
    // a peer's prose as shell commands.
    const { live, foreground } = await checkForegroundLiveness(
      target.tmuxPane,
      this.paneSendDeps.getPaneCommand ?? getPaneCurrentCommand,
    );
    if (!live) {
      return {
        ok: false,
        code: 409,
        reason: "not-at-agent",
        error: `Session ${target.id} is no longer at the agent (pane foreground is "${foreground ?? "unknown"}")`,
      };
    }

    // The status check above ran BEFORE a subprocess round trip, and the
    // caller's own read ran before that. Re-read and act on the current
    // value: the idle window this handoff was cleared for may have closed
    // while we asked, and pasting into a composer mid-turn is the one thing
    // the whole guard stack exists to prevent. `target-busy` is what the
    // caller turns into a queue.
    const current = this.sessionManager.getSession(target.id) ?? target;
    if (current.status !== "idle") {
      return {
        ok: false,
        code: 409,
        reason: current.status === "waiting" ? "target-waiting" : "target-busy",
        error: `Session ${target.id} is ${current.status}; a handoff is only ever delivered into an idle composer`,
      };
    }

    // Run on the FINAL composed text. The header makes a leading `/` or `!`
    // impossible, so the defuse below is provably a no-op today — but the
    // per-agent unsafe shapes are NOT about the leading character (most
    // composers trim before trigger detection, and Cursor fuzzy-matches a
    // `/token` anywhere), so a payload that happens to contain one is a
    // refusal rather than something the defuse can neutralize.
    //
    // This runs on the PASTE path only. `handoffToNewSession` deliberately
    // skips it: a spawn hands the text to the agent in argv, so it is never
    // typed into a composer and no slash-trigger can fire from it.
    const agentDef = this.getAgentByType(target.agentType);
    if (
      matchesUnsafeReplyPattern(
        text,
        agentDef?.notificationActions?.unsafeReplyPattern,
      )
    ) {
      return {
        ok: false,
        code: 409,
        reason: "unsafe-payload",
        error: unsafeHandoffError(target.agentType),
      };
    }

    // Fresh pane evidence, last and closest to the paste. Every check above
    // asks about METADATA: a stored flag, a status derived up to a scan tick
    // ago, the pane's foreground process, the payload's shape. So the re-read
    // above catches a status that CHANGED and never one that was never right —
    // and a marker that outlived its prompt (issue #117) is exactly the
    // second kind. `paste-buffer` is swallowed by a live dialog, but the
    // trailing Enter still lands on it, selecting the highlighted default
    // (verified live on 2.1.222: a Write tool approved, the payload lost).
    //
    // Same predicate the #117 downgrade uses, in the safe direction: deliver
    // only where the pane POSITIVELY shows an idle composer. `invoke` already
    // refuses to type until this glyph appears (`isPromptReady`), so this is
    // delivery reaching parity with a gate that already ships.
    //
    // SHRINKS the window, does not close it: a prompt drawn in the 150ms
    // before the Enter still receives it. Closing that needs a re-check
    // between the paste and the submit.
    //
    // Claude-scoped like the downgrade arm: the pane vocabulary is Claude's,
    // and what a paste does to another agent's dialog is unverified. An
    // unreadable pane returns "" and is a fail-OPEN no-op, matching
    // `capturePane`'s own contract.
    if (target.agentType === "claude" && agentDef?.readyPattern) {
      const capture = this.paneSendDeps.capturePane ?? capturePane;
      let paneText: string;
      try {
        paneText = await capture(target.tmuxPane, 50);
      } catch {
        paneText = "";
      }
      if (
        paneText &&
        !showsIdleClaudeComposer(paneText, agentDef.readyPattern)
      ) {
        return {
          ok: false,
          code: 409,
          reason: "pane-not-ready",
          error: `Session ${target.id} has something other than an empty composer on screen; a handoff is only ever delivered into an idle composer`,
        };
      }
    }

    const sent = await this.paneSendDeps.sendPromptToPane(
      target.tmuxPane,
      defuseLeadingTrigger(text),
      true,
    );
    if (!sent) {
      return {
        ok: false,
        code: 500,
        reason: "send-failed",
        error: `Failed to deliver the handoff to session ${target.id}`,
      };
    }
    return { ok: true };
  }

  /**
   * React to a session change on behalf of the handoff queue: deliver when
   * the target reaches idle, and drop the record when the target goes away.
   */
  private async onSessionChangeForHandoff(event: SessionEvent): Promise<void> {
    if (event.type === "removed") {
      if (event.sessionId) this.handoffQueue.drop(event.sessionId);
      return;
    }
    const session = event.session;
    // Any transition INTO idle, not `working -> idle` specifically: a target
    // can pass through `waiting` on its way (a permission prompt mid-turn),
    // and the queued handoff is still owed a delivery when it comes out.
    if (!session || session.status !== "idle") return;
    if (!this.handoffQueue.peek(session.id)) return;
    await this.deliverQueuedHandoff(session.id);
  }

  /**
   * Deliver a target's queued handoff, if it has one and is ready for it.
   *
   * The record is TAKEN before delivery, so two overlapping idle observations
   * cannot paste it twice.
   *
   * A failure splits two ways, because the sender was already told "queued"
   * and is not listening any more. A DETERMINISTIC refusal (unsafe-payload,
   * not-at-agent, target-waiting, ambiguous-wait, no-pane) drops the record
   * and logs why: re-running a check that just said no would only say no
   * again. A TRANSIENT one (the tmux send failed, the target turned over
   * between the readiness check and the paste, or `pane-not-ready`: a pane
   * that is not showing an idle composer right now may well be showing one a
   * second later, after a redraw or once the user is done mid-keystroke, so
   * it is a retry and not a verdict) puts the record back with its attempt
   * counted, for the next idle transition to retry, up to
   * {@link MAX_HANDOFF_ATTEMPTS}. Retries never extend the TTL, so half an
   * hour remains the outer bound either way.
   */
  private async deliverQueuedHandoff(sessionId: string): Promise<void> {
    const session = this.sessionManager.getSession(sessionId);
    if (!session || session.status !== "idle") return;
    const record = this.handoffQueue.take(sessionId);
    if (!record) return;

    const result = await this.serializeHandoffDelivery(sessionId, () =>
      this.deliverHandoff(session, record.text),
    );
    if (result.ok) {
      console.log(
        `handoff: delivered queued handoff ${record.fromSessionId} -> ${sessionId} on idle`,
      );
    } else if (
      result.reason === "send-failed" ||
      result.reason === "target-busy" ||
      result.reason === "pane-not-ready"
    ) {
      const attempts = (record.attempts ?? 0) + 1;
      const requeued =
        attempts < MAX_HANDOFF_ATTEMPTS &&
        this.handoffQueue.requeue({ ...record, attempts });
      console.log(
        requeued
          ? `handoff: re-queued ${record.fromSessionId} -> ${sessionId} after a transient failure ` +
              `(attempt ${attempts}/${MAX_HANDOFF_ATTEMPTS}): ${result.error}`
          : `handoff: dropped queued handoff ${record.fromSessionId} -> ${sessionId} ` +
              `after ${attempts} attempt(s): ${result.error}`,
      );
    } else {
      console.log(
        `handoff: dropped queued handoff ${record.fromSessionId} -> ${sessionId}: ${result.error}`,
      );
    }
    this.rebroadcastSession(sessionId);
  }

  /**
   * `--spawn`: open a new session and give it the handoff as its opening
   * prompt, by riding `POST /spawn` rather than re-deriving any of it.
   *
   * A multiline prompt survives spawn's `send-keys`-without-`-l` layer intact
   * (verified live for claude and codex): the prompt is always inside single
   * quotes, so every embedded newline arrives while the shell is mid-string
   * and reads as a continuation, and the raw bytes land in argv unchanged.
   *
   * `unsafeReplyPattern` deliberately does NOT run here. It guards a paste
   * into a live composer, where a `/token` can fire a slash command; a spawn
   * delivers the text in argv to a process that has not started yet, so there
   * is no composer and no trigger to defuse.
   */
  private async handoffToNewSession(
    text: string,
    summary: { from: unknown; truncated: boolean; chars: number },
    spawn: {
      agent: string;
      cwd: string;
      callerPane: string | null;
    },
    headers: Record<string, string>,
  ): Promise<Response> {
    // `composeHandoff` caps the text in UTF-16 CHARS while the spawn path
    // budgets it in BYTES, so a CJK- or emoji-heavy payload can sit under the
    // char cap and still overrun the argv budget. Caught here, in handoff's
    // own terms: forwarded, it comes back as a 400 about an invalid 'prompt'
    // field, which is not a field this caller ever sent.
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > MAX_SPAWN_PROMPT_BYTES) {
      return Response.json(
        {
          error:
            `The composed handoff exceeds the spawn prompt budget ` +
            `(${bytes} bytes > ${MAX_SPAWN_PROMPT_BYTES}); retry with fewer --turns`,
          reason: "too-large",
          from: summary.from,
        },
        { status: 409, headers },
      );
    }

    const spawnBody: Record<string, unknown> = {
      agent: spawn.agent,
      cwd: spawn.cwd,
      prompt: text,
    };
    if (spawn.callerPane) spawnBody.callerPane = spawn.callerPane;

    const response = await this.handleSpawn(
      new Request("http://localhost/spawn", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(spawnBody),
      }),
      headers,
    );
    const spawned = (await response.json()) as {
      error?: string;
      paneId?: string;
    };
    if (!response.ok) {
      return Response.json(
        {
          error: spawned.error ?? `Spawn failed (HTTP ${response.status})`,
          reason: "spawn-failed",
          from: summary.from,
        },
        { status: response.status, headers },
      );
    }

    const notes: string[] = [];
    // Surfaced rather than auto-answered: codex holds its initial prompt
    // behind a directory-trust prompt the first time it runs in a cwd, so a
    // handoff into a fresh worktree looks stalled until someone answers it.
    // Answering a trust prompt on the user's behalf is not this endpoint's
    // call to make.
    if (spawn.agent === "codex") {
      notes.push(
        "codex asks to trust a directory the first time it runs there and holds the initial prompt behind that question; " +
          "if the new pane looks stalled, answer the trust prompt in it and the handoff will submit.",
      );
    }

    return Response.json(
      {
        status: "spawned",
        from: summary.from,
        to: {
          agentType: spawn.agent,
          cwd: spawn.cwd,
          paneId: spawned.paneId ?? null,
        },
        chars: summary.chars,
        truncated: summary.truncated,
        ...(notes.length > 0 ? { notes } : {}),
      },
      { headers },
    );
  }

  /**
   * Handle SSE connection.
   *
   * The client replaces its whole list on `init`, so `init` must be the
   * first state frame it sees and every later frame must postdate it.
   * Registering the client, reading the snapshot and sending `init` are
   * therefore one synchronous step: nothing can be broadcast between them,
   * so a change either is in `init` or follows it. Before that step the
   * client is not registered at all, and needs no buffer.
   *
   * The only wait is for git, and it comes first and is bounded
   * ({@link INIT_GIT_PREFETCH_MS}): on a just-restarted daemon every sidebar
   * reconnects to a cold git cache at once, and rows sent before git answers
   * carry log facts until it does. While git does not answer for a cwd, each
   * client that connects waits out that bound.
   */
  private handleSSE(): Response {
    const clientId = crypto.randomUUID();
    let cancelled = false;

    const stream = new ReadableStream<string>({
      start: async (controller) => {
        await this.prefetchGitInfo();
        await this.reloadPreferences();
        // Gone while git was answering: never registered, nothing to undo.
        if (cancelled) return;

        // From here to the send, one synchronous step.
        this.sseClients.set(clientId, { id: clientId, controller });

        // Send init event with pane-matched + background (paneless) sessions
        const matched = this.sessionManager
          .getSessions()
          .filter((s) => isVisibleSession(s));
        for (const s of matched) this.visibleSessions.add(s.id);
        const sessions = matched.map((s) => this.projectSession(s));
        // A row nothing has been broadcast for is known to clients through
        // `init` alone, so a later rename is measured against what this one
        // carried. A row with a record keeps it, since clients that saw its
        // last broadcast never get this `init`; if this `init` carried
        // something else, the clients now disagree until the next broadcast.
        for (const row of sessions) {
          const pane = this.lastPaneMetadata.get(row.id);
          if (pane === undefined) {
            this.lastPaneMetadata.set(row.id, {
              summary: row.summary,
              tmuxTarget: row.tmuxTarget,
            });
          } else if (
            pane?.summary !== row.summary ||
            pane?.tmuxTarget !== row.tmuxTarget
          ) {
            this.lastPaneMetadata.set(row.id, null);
          }
          const sent = this.lastProject.get(row.id);
          if (sent === undefined) this.lastProject.set(row.id, row.project);
          else if (sent !== row.project) this.projectUnsettled.add(row.id);
        }
        const initEvent: SSEEvent = {
          type: "init",
          timestamp: new Date().toISOString(),
          sessions,
          activePaneId: this.lastActivePaneId,
          // Snapshot of active + recently-finished invocations so a client
          // (re)connecting after a missed `invocation_finished` can reconcile
          // its synthetic rows and in-flight count against daemon truth.
          invocations: this.invocationManager
            .listInvocations()
            .map((r) => ({ invocationId: r.invocationId, status: r.status })),
          // Carried on init so a client joining mid-degradation banners it
          // immediately, without waiting for the next transition broadcast.
          health: this.getScanHealth(),
          ordinaryTmuxSessions: this.ordinaryTmuxSessions,
        };
        this.sendToClient(controller, initEvent);
      },
      cancel: () => {
        cancelled = true;
        this.sseClients.delete(clientId);
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }

  /**
   * Ask git about every cwd a visible row lives in that it has never
   * answered for, and wait up to {@link INIT_GIT_PREFETCH_MS} for it. Giving
   * up writes nothing: the lookups carry on, and each one that lands
   * re-broadcasts its rows like any other (`onGitAnswered`).
   */
  private async prefetchGitInfo(): Promise<void> {
    const paneCache = this.getPaneCache();
    const cold = new Set<string>();
    for (const session of this.sessionManager.getSessions()) {
      if (!isVisibleSession(session)) continue;
      const cwd = this.effectiveCwd(session, paneCache);
      if (!this.gitInfoCache.has(cwd)) cold.add(cwd);
    }
    if (cold.size === 0) return;
    let timer: Timer | undefined;
    await Promise.race([
      Promise.all([...cold].map((cwd) => this.getGitInfo(cwd))),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.initPrefetchMs);
      }),
    ]);
    clearTimeout(timer);
  }

  /**
   * Convert session event to SSE event, filtering paneless sessions.
   * Tracks visibility state so the TUI only sees pane-matched sessions.
   * Synchronous: the frame is projected from the state the event left.
   */
  private sessionEventToSSE(event: SessionEvent): SSEEvent | null {
    const timestamp = new Date().toISOString();

    switch (event.type) {
      case "created": {
        const session = event.session!;
        // Background rows (paneless by nature) and transcript-backed native
        // rows (visible even before — or without — a pane) emit their
        // session_created at creation. Pane-tracked sessions start
        // tmuxPane=null and are suppressed until a pane is assigned
        // (promoted in the "updated" branch).
        if (isVisibleSession(session)) {
          this.visibleSessions.add(session.id);
          const projected = this.backfillInvocationLink(session);
          this.recordBroadcast(projected);
          return { type: "session_created", timestamp, session: projected };
        }
        return null;
      }

      case "updated": {
        const session = event.session!;
        const isVisibleNow = isVisibleSession(session);
        const wasVisible = this.visibleSessions.has(session.id);

        if (isVisibleNow && !wasVisible) {
          // Pane just assigned — promote to visible as "created"
          this.visibleSessions.add(session.id);
          const projected = this.backfillInvocationLink(session);
          this.recordBroadcast(projected);
          return { type: "session_created", timestamp, session: projected };
        }
        if (isVisibleNow && wasVisible) {
          const projected = this.backfillInvocationLink(session);
          this.recordBroadcast(projected);
          return { type: "session_updated", timestamp, session: projected };
        }
        if (!isVisibleNow && wasVisible) {
          // Pane lost — demote from visible
          this.visibleSessions.delete(session.id);
          this.lastPaneMetadata.delete(session.id);
          this.lastProject.delete(session.id);
          this.projectUnsettled.delete(session.id);
          return {
            type: "session_removed",
            timestamp,
            sessionId: session.id,
          };
        }
        // No pane, never visible — suppress
        return null;
      }

      case "removed": {
        const sessionId = event.sessionId!;
        if (this.visibleSessions.has(sessionId)) {
          this.visibleSessions.delete(sessionId);
          this.lastPaneMetadata.delete(sessionId);
          this.lastProject.delete(sessionId);
          this.projectUnsettled.delete(sessionId);
          return {
            type: "session_removed",
            timestamp,
            sessionId,
          };
        }
        return null;
      }
    }
  }

  /**
   * Project a session and, when it belongs to a Claude invoke, back-fill the
   * invocation record with where it landed so `ccmux invoke list` shows the
   * session/pane and the board can cancel it via POST /invoke/:id/cancel.
   * Runs on every visible create/update (idempotent field write) because a
   * native invoke session is now visible BEFORE its pane binds, so the
   * pane can arrive on any later update, not only at promotion.
   */
  private backfillInvocationLink(session: Readonly<Session>): EnrichedSession {
    const enriched = this.projectSession(session);
    if (enriched.originInvocationId) {
      this.invocationManager.linkSession(
        enriched.originInvocationId,
        session.id,
        session.tmuxPane,
      );
    }
    return enriched;
  }

  private sendToClient(
    controller: ReadableStreamDefaultController<string>,
    event: SSEEvent,
  ): void {
    this.sendFrame(controller, `data: ${JSON.stringify(event)}\n\n`);
  }

  /**
   * Enqueue an already-encoded SSE frame on one client. `broadcastEvent`
   * calls this per client with a frame stringified once (issue #55 item 3),
   * instead of each client re-running `JSON.stringify` on the same event.
   */
  private sendFrame(
    controller: ReadableStreamDefaultController<string>,
    frame: string,
  ): void {
    try {
      controller.enqueue(frame);
    } catch {
      // Client disconnected - clean up dead client
      for (const [id, client] of this.sseClients.entries()) {
        if (client.controller === controller) {
          this.sseClients.delete(id);
          break;
        }
      }
    }
  }

  /**
   * Resolve `POST /spawn`'s `fork` field to the session whose conversation
   * the new pane should continue, or `undefined` when this is an ordinary
   * spawn.
   *
   * The id may be either the tracked ccmux id (what the picker holds) or the
   * agent's own native id (what a human reads off `ccmux show` or the
   * agent's UI); for a native-tracked session the two are the same string.
   */
  private resolveForkSource(body: {
    fork?: unknown;
    resume?: string;
    prompt?: unknown;
  }): BuildResult<ForkSource | undefined> {
    const { fork } = body;
    if (fork === undefined || fork === null)
      return { ok: true, value: undefined };

    // A LOOKUP KEY, not a value that reaches a shell: it is compared against
    // ids ccmux itself minted and never interpolated into a command (what
    // gets interpolated is the resolved `nativeSessionId`, which the builder
    // pattern-checks itself). So this is a sanity bound, not the injection
    // guard. The strict pattern used to live here and locked out legitimate
    // pane-tracked ids: a custom agent named `my.agent` yields
    // `my.agent_pane3`, which it rejected, making those rows unforkable.
    if (
      typeof fork !== "string" ||
      fork.length === 0 ||
      fork.length > 256 ||
      // eslint-disable-next-line no-control-regex
      /[\x00-\x1f\x7f]/.test(fork)
    ) {
      return { ok: false, error: "Invalid 'fork' field" };
    }
    // Fork is a way to START a session, not a modifier on one: each of these
    // builds its own command, so accepting the combination would mean
    // silently honoring one and dropping the other.
    // `!= null`, matching `normalizePrompt`'s treatment of null as absent. A
    // client that serializes omitted fields as null could otherwise never
    // fork at all.
    if (body.resume != null || body.prompt != null) {
      return {
        ok: false,
        error: "Cannot combine 'fork' with 'resume' or 'prompt'",
      };
    }

    const session =
      this.sessionManager.getSession(fork) ??
      this.sessionManager.getSessionByNativeSessionId(fork);
    if (!session) {
      return { ok: false, error: `Unknown session to fork: ${fork}` };
    }
    // Pane-tracked-only rows: ccmux knows a pane runs an agent but not which
    // conversation it holds, and there is nothing to continue from.
    if (!session.nativeSessionId) {
      return {
        ok: false,
        error:
          `Session ${fork} has no native session id to fork from. ` +
          `Install hooks with 'ccmux setup' so ccmux can track which conversation a pane holds.`,
      };
    }
    // Paneless background rows carry BOTH an agent type and a native session
    // id, so they reach here looking forkable. The picker hides the action
    // for them, but that is a display gate: this is where it has to be true.
    // "Fork into a pane beside the original" is meaningless without a pane,
    // and `claude --bg` is precisely the two-live-processes-on-one-session
    // case docs/agent-adapters.md says must be verified before an agent earns
    // a fork, which nobody has done for background workers.
    if (isBackgroundSession(session)) {
      return {
        ok: false,
        error:
          `Session ${fork} is a background agent, which has no pane to fork beside. ` +
          `Forking a background worker is not supported.`,
      };
    }
    // The destination check is NOT here, because it depends on the agent's
    // fork template and this runs before the agent is resolved. A `{path}`
    // fork accepts any destination the ordinary spawn path does (resuming by
    // transcript path skips directory resolution altogether), while an
    // id-form one is repo-scoped: see `forkDestinationProblem`, which the
    // route calls before its first side effect.
    return {
      ok: true,
      value: { session, nativeSessionId: session.nativeSessionId },
    };
  }

  /**
   * Why `cwd` cannot host a fork of `session`, or null when it can.
   *
   * Only asked of an id-form template (see `forkResumesByIdAlone`), which
   * resolves the conversation against the SOURCE's repository. Same repo, not
   * same directory: every checkout git reports is a directory the id resolves
   * from, so a sibling worktree is a legal destination and the plain equality
   * test this replaces refused ones that work. A destination git cannot place
   * (neither side is a repo) is held to equality, since a project directory
   * derived from a cwd is all the agent has left to look in.
   */
  private async forkDestinationProblem(
    session: Session,
    cwd: string,
    // The fork's budget, started only when the repositories have to be
    // looked up: both lookups are git reads a hung checkout could hold, and
    // on a cold cache the display lookup would wait unbounded.
    budgetedReads: () => ForkReads,
  ): Promise<{ problem: string | null; destination?: GitInfo }> {
    if (resolve(cwd) === resolve(session.cwd)) return { problem: null };
    const reads = budgetedReads();
    const [destination, source] = await Promise.all([
      this.forkGitInfo(cwd, reads),
      this.forkGitInfo(session.cwd, reads),
    ]);
    if (!destination || !source) {
      const silent = !source ? session.cwd : cwd;
      return {
        problem:
          `git did not answer for ${silent} within ${this.forkSourceBudgetMs}ms, so ` +
          `whether ${cwd} is in the source session's repository cannot be checked, and ` +
          `'agents.${session.agentType}.forkCommand' resumes by session id, which only ` +
          `works there. Fork into the source's own directory (${session.cwd}), or try ` +
          `again once ${silent} answers.`,
      };
    }
    if (
      destination.mainRepoRoot !== null &&
      destination.mainRepoRoot === source.mainRepoRoot
    ) {
      return { problem: null, destination };
    }
    return {
      problem:
        `Cannot fork ${session.agentType} into ${cwd}: ` +
        `'agents.${session.agentType}.forkCommand' resumes by session id, which the agent ` +
        `resolves against the source session's repository (${session.cwd}), so the fork would ` +
        `come up in a pane with no conversation. Fork into a directory in that repository, or ` +
        `set that template to the transcript-path form ("{bin} --resume '{path}' --fork-session"), ` +
        `which resumes from anywhere.`,
    };
  }

  /**
   * The agents this machine can start, for the picker's new-session dialog.
   *
   * Names are enumerated from the config, but every one is then resolved
   * through the daemon's OWN lookup — the same one `POST /spawn` uses — and
   * dropped if it isn't there. The daemon builds its agent list once at
   * boot, so reading the config directly would list an agent added since
   * then and have Enter answer "Unknown agent". Listing only what /spawn
   * will accept keeps the menu honest; a newly configured agent appears
   * after `ccmux daemon restart`, which its hooks need anyway.
   *
   * Resolved per request rather than cached: this is asked for only when
   * that dialog opens, and a cache would hide an agent installed on PATH
   * since boot (which needs no restart).
   */
  private async handleGetSpawnableAgents(
    headers: Record<string, string>,
  ): Promise<Response> {
    try {
      const preferences = await getPreferences();
      const known = getAgents(preferences)
        .map((agent) => this.getAgentByType(agent.name))
        .filter((agent): agent is AgentDef => agent !== undefined);
      return Response.json(
        {
          agents: listSpawnableAgents(known, {
            claudeCommand: preferences.command,
          }),
        },
        { headers },
      );
    } catch (err: unknown) {
      // `getAgents` throws on a malformed custom-agent block, and the
      // message names the offending key — worth surfacing rather than
      // leaving the dialog with an empty list and no explanation.
      return Response.json(
        { error: `Failed to resolve agents: ${errorMessage(err)}` },
        { status: 500, headers },
      );
    }
  }

  /**
   * Spawn a new agent session in a tmux pane
   */
  private async handleSpawn(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response> {
    let body: {
      agent?: string;
      cwd?: string;
      resume?: string;
      fork?: unknown;
      prompt?: unknown;
      split?: SpawnSplit;
      target?: string;
      callerPane?: string;
      callerTty?: unknown;
      detach?: unknown;
      worktree?: unknown;
      pr?: unknown;
      issue?: unknown;
      model?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return Response.json(
        { error: "Invalid JSON body" },
        { status: 400, headers },
      );
    }

    const { resume } = body;

    // Forking is resolved first because the SOURCE session supplies both the
    // agent and the default cwd, so the usual "is cwd present" check below
    // can only run once we know whether a source will fill it in.
    const forkResult = this.resolveForkSource(body);
    if (!forkResult.ok) {
      return Response.json(
        { error: forkResult.error },
        { status: 400, headers },
      );
    }
    const forkSource = forkResult.value;

    // The picker sends no cwd when forking: a fork belongs in the source's
    // directory by default. Forking somewhere else is still expressible (an
    // explicit cwd wins), which is the seam the worktree destination uses.
    const cwd = body.cwd ?? forkSource?.session.cwd;
    const agentName = forkSource?.session.agentType ?? body.agent ?? "claude";

    if (!cwd || typeof cwd !== "string") {
      return Response.json(
        { error: "Missing or invalid 'cwd' field" },
        { status: 400, headers },
      );
    }

    const splitResult = normalizeSplit(body.split);
    if (!splitResult.ok) {
      return Response.json(
        { error: splitResult.error },
        { status: 400, headers },
      );
    }
    const split = splitResult.value;

    // `target` is an explicit placement request; `callerPane` is merely
    // where the request came from. They differ for a new window: an
    // explicit target inserts next to it (renumbering later windows),
    // while the caller's pane only pins the SESSION, appending at the end.
    const targetResult = normalizeTarget(body.target);
    if (!targetResult.ok) {
      return Response.json(
        { error: targetResult.error },
        { status: 400, headers },
      );
    }
    const target = targetResult.value;

    const callerPaneResult = normalizeTarget(body.callerPane, "callerPane");
    if (!callerPaneResult.ok) {
      return Response.json(
        { error: callerPaneResult.error },
        { status: 400, headers },
      );
    }
    const callerPane = callerPaneResult.value;

    // The tty of the tmux client the caller is attached with. Only the CLI
    // knows it (the daemon has no client of its own), and it is only ever
    // used to move that client to a pane in another session — see
    // `buildSpawnFocusArgv`.
    const callerTtyResult = normalizeClientTty(body.callerTty);
    if (!callerTtyResult.ok) {
      return Response.json(
        { error: callerTtyResult.error },
        { status: 400, headers },
      );
    }
    const callerTty = callerTtyResult.value;

    const promptResult = normalizePrompt(body.prompt);
    if (!promptResult.ok) {
      return Response.json(
        { error: promptResult.error },
        { status: 400, headers },
      );
    }
    const prompt = promptResult.value;

    // The value is spliced unquoted into the agent command, so the pattern
    // check here is what keeps it inert. Whether the agent takes a model
    // flag at all is the builders' call, once the agent is resolved.
    const modelResult = normalizeModel(body.model);
    if (!modelResult.ok) {
      return Response.json(
        { error: modelResult.error },
        { status: 400, headers },
      );
    }
    const model = modelResult.value;

    // Every other spawn field goes through a normalizer; `detach` used to be
    // an unchecked cast, so `{"detach":"false"}` (a truthy string) reached
    // tmux as `true`, passing `-d` and suppressing `select-window` — the
    // opposite of what the caller wrote.
    const detachResult = normalizeBoolean(body.detach, "detach");
    if (!detachResult.ok) {
      return Response.json(
        { error: detachResult.error },
        { status: 400, headers },
      );
    }
    const detach = detachResult.value ?? false;

    // `resume` is interpolated into a shell command typed into the pane, so an
    // unconstrained value is command injection. Constrain it like `/invoke`.
    // `!= null` so an explicitly-null field means absent, as it does for
    // `prompt` (see `normalizePrompt`); a client that serializes omitted
    // fields as null was otherwise rejected outright.
    if (resume != null) {
      if (
        typeof resume !== "string" ||
        !NATIVE_SESSION_ID_PATTERN.test(resume)
      ) {
        return Response.json(
          { error: "Invalid 'resume' field" },
          { status: 400, headers },
        );
      }
    }

    // Validate cwd exists and is a directory
    try {
      const stat = statSync(cwd);
      if (!stat.isDirectory()) {
        return Response.json(
          { error: `Not a directory: ${cwd}` },
          { status: 400, headers },
        );
      }
    } catch {
      return Response.json(
        { error: `Directory does not exist: ${cwd}` },
        { status: 400, headers },
      );
    }

    // A worktree destination replaces the cwd for everything downstream, so it
    // is resolved here: past this point the handler is the ordinary spawn
    // path, and placement, split direction and per-agent prompt handling apply
    // to the new checkout without knowing it is one.
    const worktreeRequest = normalizeWorktreeRequest(body.worktree);
    if (!worktreeRequest.ok) {
      return Response.json(
        { error: worktreeRequest.error },
        { status: 400, headers },
      );
    }
    // Moving changes and forking are compatible intentions and an
    // incompatible pair of operations: the move EMPTIES the checkout it takes
    // the work from (a stash push, with deliberately no reset behind it), and
    // a fork's whole premise is that the original session keeps running in
    // that checkout. The agent would find its files gone mid-conversation.
    // Refused before the stash and before the worktree, so a rejected request
    // leaves nothing to put back.
    if (forkSource && worktreeRequest.value?.withChanges) {
      return Response.json(
        {
          error:
            `Cannot fork ${forkSource.session.agentType} with 'worktree.withChanges': ` +
            `moving the changes empties the checkout they come from, and the session being forked ` +
            `is still running in ${forkSource.session.cwd}. Fork into the worktree without it, or ` +
            `move the changes with an ordinary spawn.`,
        },
        { status: 400, headers },
      );
    }

    const prResult = normalizeIssueNumber(body.pr, "pr");
    if (!prResult.ok) {
      return Response.json({ error: prResult.error }, { status: 400, headers });
    }
    const issueResult = normalizeIssueNumber(body.issue, "issue");
    if (!issueResult.ok) {
      return Response.json(
        { error: issueResult.error },
        { status: 400, headers },
      );
    }
    // The CLI refuses each of these too, and each is repeated here for the
    // usual reason: the endpoint is public, the picker will grow its own way
    // in (issue #151), and every one of them would otherwise be honored
    // half-way — a name that loses to the derived one, a base that loses to
    // the PR head, a fork whose source decides the agent AND the checkout.
    const sourceFlag =
      prResult.value !== undefined
        ? "pr"
        : issueResult.value !== undefined
          ? "issue"
          : undefined;
    if (prResult.value !== undefined && issueResult.value !== undefined) {
      return Response.json(
        {
          error:
            "'pr' and 'issue' cannot both be set: each brings its own worktree",
        },
        { status: 400, headers },
      );
    }
    if (sourceFlag) {
      const conflict = forkSource
        ? "fork"
        : resume != null
          ? "resume"
          : worktreeRequest.value?.name !== undefined
            ? "worktree.name"
            : worktreeRequest.value?.withChanges
              ? "worktree.withChanges"
              : prResult.value !== undefined &&
                  worktreeRequest.value?.base !== undefined
                ? "worktree.base"
                : undefined;
      if (conflict) {
        return Response.json(
          {
            error: `'${sourceFlag}' cannot be combined with '${conflict}': ${sourceFlag} decides the worktree, its name and where it starts from`,
          },
          { status: 400, headers },
        );
      }
    }

    // Resolve agent definition (custom agents from config are also valid)
    const agent = this.getAgentByType(agentName);
    if (!agent) {
      return Response.json(
        { error: `Unknown agent: ${agentName}` },
        { status: 400, headers },
      );
    }

    // A fork by session id only resolves inside the source's repository, so
    // its destination is checked here: before the worktree and the pane, and
    // after the agent whose template decides whether the question applies at
    // all. A `{path}` fork is destination-independent and skips this.
    //
    // A fork's budget starts at its FIRST git lookup, whichever that is:
    // this check's, when it has to look the repositories up, else the
    // destination's in the worktree block below. Started lazily, so the
    // tmux placement probe and anything else in between spends none of it.
    let forkBudget: ForkBudget | null = null;
    const startForkBudget = (): ForkBudget =>
      (forkBudget ??= this.forkBudget());
    /** The destination git answer this check read, so the worktree block
     *  reads it once for the request rather than twice. */
    let checkedDestination: GitInfo | undefined;
    if (forkSource && forkResumesByIdAlone(agent)) {
      const checked = await this.forkDestinationProblem(
        forkSource.session,
        cwd,
        () => startForkBudget().group(),
      );
      if (checked.problem) {
        return Response.json(
          { error: checked.problem },
          { status: 400, headers },
        );
      }
      checkedDestination = checked.destination;
    }

    // Resolving the PR or issue HERE, before the command is built, is what
    // lets its title and URL become the agent's opening prompt: the command
    // is one string built once, and the worktree block below runs after it.
    // Both lookups are read-only `gh` calls, so a refusal at this point has
    // left nothing behind.
    let prSource: PRSource | undefined;
    let sourceWorktreeName: string | undefined;
    let spawnPrompt = prompt;
    if (sourceFlag) {
      // Seeded only when the agent can actually be spawned with a prompt.
      // Every built-in can; a custom agent without `promptCommand` would
      // otherwise have `--pr` refused outright for a prompt it never asked
      // for, when the checkout is most of what it wanted. A user-supplied
      // prompt is left to hit that refusal unchanged.
      const canSeed = agent.promptCommand !== undefined || prompt !== undefined;
      if (prResult.value !== undefined) {
        const found = await lookupPR(cwd, prResult.value);
        if (!found.ok) {
          return Response.json(
            { error: found.error },
            { status: 400, headers },
          );
        }
        prSource = found.value;
        sourceWorktreeName = slugForPR(
          found.value.number,
          found.value.headRefName,
        );
        if (canSeed) {
          spawnPrompt = seedPrompt(
            `PR #${found.value.number}`,
            found.value.title,
            found.value.url,
            prompt,
          );
        }
      } else if (issueResult.value !== undefined) {
        const found = await lookupIssue(cwd, issueResult.value);
        if (!found.ok) {
          return Response.json(
            { error: found.error },
            { status: 400, headers },
          );
        }
        sourceWorktreeName = slugForIssue(
          found.value.number,
          found.value.title,
        );
        if (canSeed) {
          spawnPrompt = seedPrompt(
            `Issue #${found.value.number}`,
            found.value.title,
            found.value.url,
            prompt,
          );
        }
      }
    }

    // Build agent command
    const preferences = await getPreferences();
    const cmd = spawnBinaryFor(agent, preferences.command);

    // The two builders are deliberately separate functions: forking is a
    // different command shape, and keeping its construction out of the
    // placement logic below is what lets a worktree destination reuse it.
    const commandResult = forkSource
      ? buildAgentForkCommand({
          agent,
          binary: cmd,
          sessionId: forkSource.nativeSessionId,
          // The builder decides whether it needs this and refuses when a
          // `{path}` template cannot get a readable transcript out of it.
          // Everything here runs before the first side effect, so that
          // refusal is a 400 with no pane and no worktree behind it.
          logPath: forkSource.session.logPath,
          model,
        })
      : buildAgentSpawnCommand({
          agent,
          binary: cmd,
          resume,
          prompt: spawnPrompt,
          model,
        });
    if (!commandResult.ok) {
      return Response.json(
        { error: commandResult.error },
        { status: 400, headers },
      );
    }
    const command = commandResult.value;

    // Measured on the BUILT command, because that is the argv element tmux
    // gets: the raw-prompt cap cannot promise it fits (the template adds bytes
    // and escaping a quote-heavy prompt multiplies them), and an oversized
    // single argument makes `Bun.spawn` THROW on Linux rather than exit
    // non-zero. Still ahead of the worktree and the pane, so this stays a 400
    // with nothing created.
    const oversizedCommand = spawnCommandTooLarge(command);
    if (oversizedCommand) {
      return Response.json(
        { error: oversizedCommand },
        { status: 400, headers },
      );
    }

    // Resolve placement. The pane is probed even on the split path, where
    // tmux would report its own failure, so that a stale pane is one
    // consistent 400 rather than a 400 on one branch and a raw-stderr 500
    // on the other.
    const placementPane = target ?? callerPane;
    let placement: SpawnPlacement | undefined;
    // The session the new pane will land in, and the one the caller is
    // looking at. Equal for every spawn that places by `callerPane`; they
    // diverge only when an explicit `target` names a pane in another session,
    // which is the case `buildSpawnFocusArgv` has to switch the client for.
    let placementSessionId: string | undefined;
    let callerSessionId: string | undefined;
    if (placementPane) {
      const location = await resolvePaneLocation(placementPane);
      if (!location) {
        return Response.json(
          { error: `Unknown target pane: ${placementPane}` },
          { status: 400, headers },
        );
      }
      placementSessionId = location.sessionId;
      if (placementPane === callerPane) callerSessionId = location.sessionId;
      if (split) {
        placement = { kind: "pane", id: placementPane };
      } else if (target) {
        // Explicitly named: put the window right after that one, even
        // though tmux renumbers the windows after it.
        placement = { kind: "window", id: location.windowId };
      } else {
        // Implicit: the caller only means "my session", so append at the
        // end. Inserting here would shift every later window's index and
        // break `select-window -t N` muscle memory and bindings.
        placement = { kind: "session", id: location.sessionId };
      }
    }

    // A second pane probe, deliberately narrow: it runs only when an explicit
    // target decided the placement AND the caller sent a client to move, so
    // an ordinary spawn costs exactly the tmux round-trips it always did.
    // Best-effort — a caller pane that vanished between the request and here
    // leaves the session unknown, which `buildSpawnFocusArgv` reads as "not
    // provably cross-session" and answers with today's `select-window`.
    if (
      !detach &&
      callerTty &&
      callerPane &&
      placementSessionId !== undefined &&
      callerSessionId === undefined
    ) {
      callerSessionId = (await resolvePaneLocation(callerPane))?.sessionId;
    }

    // Creating the worktree is the handler's first side effect, so it comes
    // last among the things that can still refuse the request. Everything
    // above resolves the agent, the command and the placement from the
    // request alone and never reads the destination directory, so a bad
    // agent name or a stale target pane now 400s without leaving a checkout
    // and a branch behind for the user to clean up.
    let spawnCwd = cwd;
    let worktreeInfo: WorktreeCreation | undefined;
    let moveInfo: SpawnMoveReport | undefined;
    /** A `--pr` tracking-config write that failed after the worktree existed. */
    let prConfigProblem: string | undefined;
    /** Non-fatal notes from a successful spawn, echoed to the caller. */
    const warnings: string[] = [];
    // `pr`/`issue` imply a worktree without one being asked for: the whole
    // point of both flags is a checkout to work in. The synthesized request
    // is empty except for the `base` an `--issue --base` rides in on, which
    // `normalizeWorktreeRequest` has already validated.
    const worktreeValue =
      worktreeRequest.value ?? (sourceFlag ? {} : undefined);
    if (worktreeValue) {
      const layout = preferences.worktree ?? {};
      const layoutError = validateWorktreeConfig(preferences.worktree);
      if (layoutError) {
        return Response.json(
          { error: `${layoutError} (fix it in ${PREFS_FILE})` },
          { status: 400, headers },
        );
      }
      // Inside the fork's budget (started above, before the id-form check):
      // the picker sends no cwd, so this lookup is the SOURCE's checkout,
      // and a hung one must still get its refusal to the caller in time.
      let gitInfo: GitInfo;
      if (forkSource) {
        // Already read, inside the budget, by the id-form check above.
        const answer =
          checkedDestination ??
          (await this.forkGitInfo(cwd, startForkBudget().group()));
        if (!answer) return this.forkTimedOut(cwd, headers);
        gitInfo = answer;
      } else {
        gitInfo = await this.getGitInfo(cwd);
      }
      if (!gitInfo.mainRepoRoot) {
        return Response.json(
          { error: `Not inside a git repository: ${cwd}` },
          { status: 400, headers },
        );
      }
      const mainRepoRoot = gitInfo.mainRepoRoot;
      const { withChanges, untracked, ...creation } = worktreeValue;

      // A FORK's destination takes both its name and its start point from the
      // source checkout's HEAD, because neither default fits one:
      //
      // - There is no prompt to derive a name from (`resolveForkSource`
      //   refuses `fork` with `prompt`), so a bare `worktree: {}` would
      //   otherwise be refused outright for want of a name. `<branch>-fork`
      //   is derived, not explicit: two forks of one branch are two
      //   conversations, and the second must get its own checkout rather than
      //   silently joining the first's.
      // - `resolveBase` defaults to the MAIN checkout's branch, and a fork is
      //   routinely taken from an agent sitting in a linked worktree on a
      //   feature branch. Cutting from main would start the continued
      //   conversation on history missing every commit it was written
      //   against. Same reasoning as a move's, which resolves its own base
      //   the same way (`worktree-move-changes.ts`).
      //
      // The base is only taken when the source shares this repository: a
      // `{path}` fork accepts any destination, and another repo's branch is
      // not a ref this one can cut from. The NAME is a label, so it travels
      // either way.
      //
      // Which repository the source is in is read fresh from git, never from
      // the display cache, and an answer git cannot give is a refusal: a
      // fork whose source could not be read would otherwise pass for one
      // from another repository and quietly start from the destination's
      // default branch, without every commit it was written against.
      //
      // Nothing is read from the source that the request already supplies:
      // with a name and a base both given, the source's git is never asked,
      // so one that hangs costs the fork nothing. What IS read shares one
      // budget (`forkSourceBudgetMs`), sized to leave time to answer inside
      // the picker's 15s, so a source whose git hangs gets its refusal to
      // the caller rather than a dropped connection.
      let derivedName: string | undefined;
      if (forkSource) {
        const sourceCwd = forkSource.session.cwd;
        const needsName =
          creation.name === undefined || creation.name.trim() === "";
        const needsBase = creation.base === undefined;
        if (needsName || needsBase) {
          // Started by the destination lookup above at the latest.
          const budget = startForkBudget();
          // Placement decides whether HEAD is needed at all: a source git
          // places in ANOTHER repository starts from the destination's
          // default, so with a name given, its HEAD is never waited for.
          // HEAD is still read alongside, to save a round trip when it IS
          // needed; its own group's timeout only counts if it is awaited.
          const headReads = budget.group();
          const headRead = readCheckoutHead(sourceCwd, headReads.git);
          headRead.catch(() => {});
          let sameRepo = false;
          if (needsBase) {
            const placeReads = budget.group();
            const canonical = (path: string) =>
              placeReads.within(normalizePathAsync(path));
            const placements = await Promise.all([
              readRepoPlacement(sourceCwd, placeReads.git, canonical),
              readRepoPlacement(mainRepoRoot, placeReads.git, canonical),
            ]);
            if (placeReads.timedOut()) {
              return this.forkTimedOut(sourceCwd, headers);
            }
            const placed = this.forkPlacement(sourceCwd, placements);
            if (!placed.ok) {
              return Response.json(
                { error: placed.error },
                { status: 400, headers },
              );
            }
            sameRepo = placed.sameRepo;
          }
          if (needsName || sameRepo) {
            const head = await headRead;
            // Before anything reads a null HEAD as "no commits yet": a
            // source that did not answer is a different refusal, with its
            // own cure.
            if (headReads.timedOut()) {
              return this.forkTimedOut(sourceCwd, headers);
            }
            if (head) derivedName = slugForFork(head.label) || undefined;
            if (sameRepo) {
              if (!head) {
                return Response.json(
                  {
                    error:
                      `Cannot read the HEAD of the fork's source checkout (${sourceCwd}), ` +
                      `so the fork cannot start from it. ${FORK_BASE_ADVICE}`,
                  },
                  { status: 400, headers },
                );
              }
              creation.base = head.ref;
            }
          }
        }
        // Refused here rather than left to `resolveWorktreeName`, whose
        // generic answer offers a name "or a prompt to derive it from" and
        // sends half of a fork's users after something the route refuses
        // (`resolveForkSource` rejects `fork` with `prompt`). Only when the
        // request brought no name of its own: an explicit one needs nothing
        // derived, and the two ways of arriving here — a branch that
        // slugifies to nothing, and a HEAD that reads as null — are both
        // cured by typing one.
        if (
          derivedName === undefined &&
          (creation.name === undefined || creation.name.trim() === "")
        ) {
          return Response.json(
            {
              error:
                `Cannot derive a worktree name from the fork's source checkout ` +
                `(${forkSource.session.cwd}): its branch name has nothing usable in it, or it ` +
                `has no commits yet. Name the worktree yourself: pass '--worktree <name>', or ` +
                `type a name in the dialog's Name row.`,
            },
            { status: 400, headers },
          );
        }
      }

      const named = resolveWorktreeName(
        creation.name,
        sourceFlag ? undefined : (prompt ?? undefined),
        sourceWorktreeName ?? derivedName,
      );
      if (!named.ok)
        return Response.json({ error: named.error }, { status: 400, headers });
      const destination = resolveWorktreePath(mainRepoRoot, named.name, layout);
      if (!destination.ok)
        return Response.json(
          { error: destination.error },
          { status: 400, headers },
        );
      // Before any stash: Move changes must refuse this the same way the
      // engine does, while the source checkout is still untouched.
      const trackedParent = await trackedWorktreeParentError(
        mainRepoRoot,
        destination,
      );
      if (trackedParent)
        return Response.json(
          { error: trackedParent },
          { status: 400, headers },
        );
      if (withChanges && creation.name !== undefined) {
        const occupied = await existingWorktreeFor(
          mainRepoRoot,
          creation.name,
          undefined,
          layout,
        );
        if (!occupied.ok)
          return Response.json(
            { error: occupied.error, reason: "create-failed" },
            { status: 400, headers },
          );
        if (occupied.worktree) {
          return Response.json(
            {
              error: `Worktree '${creation.name}' already exists at ${occupied.worktree.path}; moving changes needs a fresh worktree (pick another name, or leave the name empty to derive one from the prompt).`,
              reason: "create-failed",
            },
            { status: 400, headers },
          );
        }
      }

      // A `--pr` spawn checks out the PR's OWN head ref, so its branch is
      // decided here rather than by the worktree's name. Three steps, in
      // this order:
      //
      // 1. `checkPRBranch` refuses a fork PR whose head name is unsafe to
      //    use (the user's `main`, a branch that does not track it). This
      //    comes first because step 2 skips every identity check.
      // 2. The branch already being checked out somewhere is opened rather
      //    than refused: Enter on a checked-out PR goes THERE. Confirmed
      //    again under the repo lock inside `createWorktree`.
      // 3. Otherwise the fetch and the branch decision, which
      //    `preparePRBranch` runs under the repo lock and releases before
      //    returning — it must not still hold it when `createWorktree` takes
      //    the same lock below.
      let prBranch: string | undefined;
      let prBranchExisted: boolean | undefined;
      // Whether the existing branch this spawn lands on is proven to track
      // this PR. `configurePRBranch` may write only such a branch or one the
      // spawn creates. An occupied same-repo branch that proves nothing is
      // still opened (its name is the PR's head in the PR's own repo), but
      // its pull and push config is the user's and stays as it is.
      let prBranchProven = false;
      // `undefined` until prepare looks the base up. Occupied skips prepare,
      // and `configurePRBranch` must not treat that as a decline (a `null`
      // would unset the `ccmux-base` the first spawn recorded).
      let prBase: string | null | undefined;
      if (prSource) {
        // Before the branch check and well before the fetch: `gh` resolved
        // the number through its own repo selection, and the fetch below is
        // hardcoded to `origin`. If those name different repositories,
        // everything after this point would be about the wrong PR.
        const mismatch = await prRepoMismatch(mainRepoRoot, prSource);
        if (mismatch) {
          return Response.json({ error: mismatch }, { status: 400, headers });
        }
        const checked = await checkPRBranch(mainRepoRoot, prSource);
        if (!checked.ok) {
          return Response.json(
            { error: checked.error },
            { status: 400, headers },
          );
        }
        prBranch = prSource.headRefName;
        const occupied = await branchCheckedOutAt(mainRepoRoot, prBranch);
        if (occupied) {
          // Open that checkout rather than refusing. `createWorktree` will
          // confirm under the repo lock and open it; skip the fetch — the
          // branch is already here. Leave `prBase` unset so the later
          // `configurePRBranch` does not wipe a still-correct `ccmux-base`.
          // Occupied means the branch exists; carried, not re-derived
          // (see `branchExists` in `worktree-create.ts`).
          prBranchExisted = true;
          prBranchProven = checked.value.proven;
        } else {
          const prepared = await preparePRBranch(mainRepoRoot, prSource);
          if (!prepared.ok) {
            return Response.json(
              { error: prepared.error },
              { status: 400, headers },
            );
          }
          // Prepare refuses any existing branch that does not track the PR.
          prBranchProven = prepared.value.branchExisted;
          // Only this answer came through the checks that prove the branch is
          // this PR's, and the prep released the repo lock before returning,
          // so the create must not re-derive it (issue #157).
          prBranchExisted = prepared.value.branchExisted;
          // The SHA, never `FETCH_HEAD`: the base-branch fetch inside the prep
          // has already overwritten that ref.
          creation.base = prepared.value.head;
          prBase = prepared.value.baseRemoteRef;
        }
      }

      // Here rather than only inside the creation engine, because ORDER
      // matters: a move reads the source's status BEFORE it creates anything,
      // so an exclude written during creation lands too late to keep this
      // run's sibling worktrees out of the copy list and the counts. The
      // engine calls it too, and it is idempotent, so this is a cheap
      // `check-ignore` on the path that needs it earliest.
      if (withChanges)
        await ensureWorktreesExcluded(
          mainRepoRoot,
          undefined,
          destination.path,
        );

      /**
       * The creation engine, adapted to the move module's seam.
       *
       * Two conversions: the repo root and the name-deriving prompt are
       * curried away (the move module knows neither), and a refusal becomes a
       * throw, which is how that module classifies a `create-failed` — the
       * arm that puts the stashed work back before returning.
       *
       * The full creation result is captured on the way past, because the
       * response still owes the caller the branch it landed on and whether
       * the worktree was made or merely opened. The seam carries the path and
       * `created`, the latter because the move's rollback deletes what it
       * made and must be able to tell a fresh worktree from an opened one.
       */
      const createForMove: CreateWorktree = async (opts) => {
        const created = await createWorktree(
          mainRepoRoot,
          {
            ...opts,
            prompt: prompt ?? undefined,
          },
          { layout },
        );
        if (!created.ok) throw new Error(created.error);
        worktreeInfo = created.result;
        return {
          path: created.result.path,
          created: created.result.created,
          // Carried for the move's rollback messages: removing a worktree
          // leaves its branch, and the user is the one who has to clean it up.
          branch: created.result.branch,
        };
      };

      // The first side effect is next. A caller that hung up while the
      // source was being read (or anything above was waiting) gets nothing
      // made on its behalf.
      if (req.signal.aborted) return callerGone(headers);

      if (withChanges) {
        // The preflight above refuses known occupied names before setup. The
        // move repeats the guard after creation because another spawn may
        // claim the branch in between; that refusal restores the stash.
        // Routed THROUGH the move, never beside it: the module owns the
        // ordering that keeps the work recoverable (stash, create, apply,
        // drop) and the rollback for every failure in it, so creating the
        // worktree here as well would both duplicate the checkout and step
        // outside those guarantees.
        const moved = await moveChangesToWorktree({
          source: cwd,
          name: creation.name,
          base: creation.base,
          untracked,
          createWorktree: createForMove,
        });
        if (!moved.ok) {
          // Every move failure is a 400, including the ones that fail
          // mid-git: the request was refused in full, nothing was spawned,
          // and the module has already put the source back. `reason` and
          // `stashSha` ride along because a stranded stash entry is the one
          // thing the user may still have to clean up by hand, and a 5xx is
          // the status callers report without the body.
          return Response.json(
            {
              error: moved.error,
              reason: moved.reason,
              ...(moved.stashSha ? { stashSha: moved.stashSha } : {}),
              ...(moved.sourceRestored !== undefined
                ? { sourceRestored: moved.sourceRestored }
                : {}),
              // Deliberately no `worktree`: the module takes back whatever it
              // created on every failure after creation, so echoing one here
              // would name a directory that is no longer there.
            },
            { status: 400, headers },
          );
        }
        spawnCwd = moved.worktreePath;
        moveInfo = {
          moved: moved.moved,
          // The module's own answer, not the request's `cwd`: a stash empties
          // the whole checkout, and the request routinely names a
          // subdirectory of it (a pane's cwd, the CLI's pwd).
          source: moved.source,
          untracked: moved.untracked,
          ...(moved.leftoverStash
            ? { leftoverStash: moved.leftoverStash }
            : {}),
          ...(moved.flattenedIndex ? { flattenedIndex: true } : {}),
        };
      } else {
        const issueNumber = issueResult.value;
        const created = await createWorktree(
          mainRepoRoot,
          {
            ...creation,
            // No prompt on the pr/issue paths, deliberately:
            // `resolveWorktreeName` PREFERS a prompt over a derived name, so
            // threading the seeded one through would silently rename the
            // worktree after the PR's title and lose the `pr-<n>-` prefix that
            // keeps it clear of Claude Code's own `pr-<n>` directories.
            prompt: sourceFlag ? undefined : (prompt ?? undefined),
            derivedName: sourceWorktreeName ?? derivedName,
            // No base recorded on the PR path, deliberately: `creation.base` is
            // the PR's own head sha, so the record would make the branch its
            // own review base. `configurePRBranch` writes that key here with
            // the branch the PR targets, and when it cannot, no key is what
            // lets the picker's `D` fall back to its heuristic base.
            ...(prBranch
              ? {
                  branch: prBranch,
                  branchExists: prBranchExisted,
                  recordBase: false,
                }
              : {}),
            // Under the lock, so a checkout that appeared while the picker
            // sat open is still found: numbering `issue-<n>-<slug>-2` would
            // break Enter's "already checked out → open it" guarantee.
            ...(issueNumber !== undefined
              ? {
                  reuseExisting: (trees) =>
                    pickIssueWorktree(issueNumber, trees),
                }
              : {}),
          },
          // The request's own signal: it may wait for the repo lock behind
          // another spawn, and a caller that leaves meanwhile gets nothing.
          { layout, signal: req.signal },
        );
        if (!created.ok) {
          if (req.signal.aborted) return callerGone(headers);
          return Response.json(
            { error: created.error },
            { status: 400, headers },
          );
        }
        worktreeInfo = created.result;
        spawnCwd = created.result.path;
        // After creation, and on the reused-branch path too: every write is
        // idempotent, so a proven branch missing `pushRemote` heals.
        //
        // `branchCreated` rather than prepare's "no such branch": one the
        // user checked out since then is opened, and it is theirs.
        //
        // A failure is CARRIED rather than returned here, because by now the
        // worktree exists: it is reported through `setupFailure` below, which
        // is the convention for everything that goes wrong after setup landed
        // (the worktree is deliberately not rolled back, and the response has
        // to name what the user now owns). Declared above the block so this
        // survives it.
        if (prSource && !prBranchProven && !created.result.branchCreated) {
          warnings.push(
            `left the tracking config of '${created.result.branch}' as it was: it is already checked out and does not track PR #${prSource.number}`,
          );
        } else if (prSource) {
          const configured = await configurePRBranch(
            mainRepoRoot,
            created.result.branch,
            prSource,
            prBase,
          );
          if (!configured.ok) prConfigProblem = configured.error;
          // A key that could not be written but does not decide where a push
          // goes. Reported, never fatal; see `configurePRBranch`.
          else if (configured.value.baseNote) {
            warnings.push(configured.value.baseNote);
          }
        }
      }
    }

    /**
     * Decorate a failure that happens AFTER the setup steps landed.
     *
     * Neither the worktree nor the move is rolled back here. The worktree is
     * left because create-or-open makes a retry correct and unwinding would
     * risk deleting one that already existed; the move is left because the
     * only thing that could undo it is putting the changes back, and by this
     * point they are a real working tree in the new checkout, not a stash
     * entry anybody can replay. Both are safe ONLY if the user is told, so
     * every note below exists to name state they now own.
     *
     * The move note comes first, and does not care whether the worktree was
     * created or opened: "the spawn failed" reads as "nothing happened", and
     * the one thing that definitely happened is that their uncommitted work
     * is no longer where they left it.
     *
     * The retry advice splits three ways. After a move there is nothing left
     * to move, so re-running the same command would refuse; the useful action
     * is starting an agent in the worktree. Otherwise only an explicit name
     * is stable, since a derived name that is already taken gets a numeric
     * suffix and a re-run would build a sibling.
     */
    const withSetupNotes = (error: string): string => {
      const notes: string[] = [];
      if (moveInfo) {
        notes.push(
          `your uncommitted changes were already moved out of ${moveInfo.source} to ${spawnCwd}`,
        );
      }
      if (worktreeInfo?.created) {
        const cwdArgument = `'${worktreeInfo.path.replace(/'/g, `'\\''`)}'`;
        const retry = moveInfo
          ? `re-running has nothing left to move, so start an agent there with --cwd ${cwdArgument} instead`
          : worktreeRequest.value?.name === undefined
            ? `re-running will create a numbered sibling, start an agent with --cwd ${cwdArgument} to reuse this one`
            : "re-running the same command will reuse it";
        notes.push(
          `the worktree '${worktreeInfo.name}' was created at ${worktreeInfo.path} and left in place; ${retry}`,
        );
      }
      return notes.length > 0 ? `${error} (${notes.join("; ")})` : error;
    };

    /**
     * The body for one of those failures. `move` rides along for the same
     * reason it does on success: the counts are only knowable here, and a
     * caller that has to explain a half-done spawn needs them most.
     */
    const setupFailure = (error: string): Record<string, unknown> => ({
      error: withSetupNotes(error),
      ...(moveInfo ? { move: moveInfo } : {}),
    });

    // A `--pr` whose tracking config could not be written in full. Reported
    // here, through the same notes every post-setup failure uses, and BEFORE
    // the pane: starting an agent in a worktree whose branch may push to the
    // wrong repository is the one outcome this must not produce silently.
    // The worktree stays, as it does for every other failure past this line.
    if (prConfigProblem) {
      return Response.json(setupFailure(prConfigProblem), {
        status: 500,
        headers,
      });
    }

    // Without a worktree, or with one that was only REOPENED (nothing was
    // written for it), the pane is the first side effect, so a caller that
    // has left gets none. A worktree this request created exists by now,
    // and the agent it was made for still starts in it.
    if ((!worktreeInfo || !worktreeInfo.created) && req.signal.aborted) {
      return callerGone(headers);
    }

    // Create tmux pane
    // A new window is named after the worktree when the spawn has one (the
    // `--worktree` name, `issue-<n>-...`, `pr-<n>-...`, a reused checkout),
    // else after the agent; `buildTmuxSpawnArgv` ignores it for a split.
    const spawnArgv = buildTmuxSpawnArgv({
      split,
      cwd: spawnCwd,
      placement,
      detach,
      windowName: worktreeInfo?.name ?? agent.name,
    });
    const tmuxCmd = spawnArgv[0];
    // Hoisted so the outer catch (below) can kill a pane that was created
    // before a later step throws, not just before one that exits non-zero.
    // `Bun.spawn` throws rather than exiting non-zero for an oversized argv
    // (E2BIG on macOS, a single over-128KiB argument on Linux), and that
    // throw happens on the send-keys spawn, well after the pane exists.
    let paneId: string | undefined;
    // Past this point a throw can happen with a pane already created, so
    // every failure has to take it back down. Leaving it would strand an
    // empty shell the caller never asked for, and a caller retrying a
    // failing spawn would pile them up. No-ops if the pane was never
    // created (paneId still unset).
    const killPane = async (): Promise<void> => {
      if (!paneId) return;
      try {
        await Bun.spawn(tmuxArgv("kill-pane", "-t", paneId), {
          stdout: "pipe",
          stderr: "pipe",
        }).exited;
      } catch {
        // Best effort: the original failure is what we report.
      }
    };
    try {
      const proc = Bun.spawn(tmuxArgv(...spawnArgv), {
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        const stderr = await new Response(proc.stderr).text();
        return Response.json(
          setupFailure(`tmux ${tmuxCmd} failed: ${stderr.trim()}`),
          { status: 500, headers },
        );
      }

      paneId = (await new Response(proc.stdout).text()).trim();

      // Send the agent command into the new pane.
      //
      // No `-l --`, unlike `sendLiteralToPane`'s policy for user-typed
      // content: this string is a COMMAND for the shell, and it always
      // begins with the agent binary, so it can't start with a `-` that
      // send-keys would read as a flag. Prompt text only ever appears
      // inside it as a single-quoted argument, so no part of it can be
      // interpreted as a tmux key name.
      const sendProc = Bun.spawn(
        tmuxArgv("send-keys", "-t", paneId, command, "Enter"),
        { stdout: "pipe", stderr: "pipe" },
      );
      const sendExit = await sendProc.exited;
      if (sendExit !== 0) {
        const stderr = await new Response(sendProc.stderr).text();
        await killPane();
        return Response.json(
          setupFailure(`Failed to send command to pane: ${stderr.trim()}`),
          { status: 500, headers },
        );
      }

      // Switch to the new pane unless detached. The session is already
      // running by this point (send-keys succeeded), so a failure here is
      // only a lost focus switch, not a failed spawn: it must not kill the
      // pane or turn the response into an error, or a working session the
      // caller can already see in `tmux list-panes` would be reported as
      // failed and torn down out from under them. Best effort, log and
      // continue.
      const focusArgv = await resolveSpawnFocusArgv(
        {
          paneId,
          detach,
          callerTty,
          placementSessionId,
          callerSessionId,
        },
        listTmuxClientTtys,
      );
      if (focusArgv) {
        try {
          const focusProc = Bun.spawn(tmuxArgv(...focusArgv), {
            stdout: "pipe",
            stderr: "pipe",
          });
          const focusExit = await focusProc.exited;
          // Reported rather than swallowed: the response still says
          // `success: true` (it is), so a silently skipped switch would leave
          // the user with a pane they were told about, a view that never
          // moved, and nothing anywhere to explain it. `can't find client` is
          // the live failure mode now that a tty arrives from off-process.
          if (focusExit !== 0) {
            const stderr = (await new Response(focusProc.stderr).text()).trim();
            console.error(
              `tmux ${focusArgv[0]} for pane ${paneId} exited ${focusExit}` +
                (stderr ? `: ${stderr}` : ""),
            );
          }
        } catch (err: unknown) {
          console.error(`Failed to focus pane ${paneId}: ${errorMessage(err)}`);
        }
      }

      // `worktree` is echoed back because the caller asked for a destination
      // it did not name: the path, branch and base ref are decided here, and
      // `created` / `branchCreated` say which of the two the request made
      // rather than found, so a caller can report it without overclaiming.
      //
      // `move` reports what a `withChanges` spawn actually relocated, for the
      // same reason: the counts are only knowable here, and `leftoverStash`
      // is the one thing a SUCCESSFUL move can still leave behind.
      return Response.json(
        {
          success: true,
          paneId,
          command,
          worktree: worktreeInfo,
          move: moveInfo,
          // Things that went wrong without making the spawn wrong. Omitted
          // when empty so an ordinary spawn's body is unchanged.
          ...(warnings.length > 0 ? { warnings } : {}),
        },
        { headers },
      );
    } catch (err: unknown) {
      // Covers a throwing spawn anywhere in the block above (e.g. an
      // oversized send-keys argv), not just a non-zero exit: `paneId` may
      // already be set, and `killPane` no-ops otherwise.
      await killPane();
      return Response.json(
        setupFailure(`Failed to spawn session: ${errorMessage(err)}`),
        { status: 500, headers },
      );
    }
  }

  private async handleInvoke(
    req: Request,
    headers: Record<string, string>,
  ): Promise<Response> {
    // The `invocationId` is echoed back on every failure response so the
    // CLI can correlate against the id it generated locally. Captured by
    // the inner helper once we've validated it; before that, it's
    // intentionally omitted from the response body.
    let invocationId: string | undefined;
    const badRequest = (message: string): Response =>
      Response.json(
        {
          success: false,
          ...(invocationId !== undefined ? { invocationId } : {}),
          kind: "unknown",
          message,
        },
        { status: 400, headers },
      );

    let body: {
      invocationId?: string;
      agent?: string;
      prompt?: string;
      cwd?: string;
      sessionId?: string;
      timeoutMs?: number;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("Invalid JSON body");
    }

    const {
      invocationId: rawInvocationId,
      agent: agentName,
      prompt,
      cwd,
      sessionId,
      timeoutMs,
    } = body;

    if (
      !rawInvocationId ||
      typeof rawInvocationId !== "string" ||
      !INVOCATION_ID_PATTERN.test(rawInvocationId)
    ) {
      return badRequest("Missing or invalid 'invocationId'");
    }
    invocationId = rawInvocationId;

    if (!agentName || typeof agentName !== "string") {
      return badRequest("Missing or invalid 'agent'");
    }
    if (!prompt || typeof prompt !== "string") {
      return badRequest("Missing or invalid 'prompt'");
    }
    if (Buffer.byteLength(prompt, "utf8") > MAX_INVOKE_PROMPT_BYTES) {
      return badRequest(
        `Prompt exceeds maximum size of ${MAX_INVOKE_PROMPT_BYTES} bytes`,
      );
    }
    if (!cwd || typeof cwd !== "string") {
      return badRequest("Missing or invalid 'cwd'");
    }
    try {
      const stat = statSync(cwd);
      if (!stat.isDirectory()) return badRequest(`Not a directory: ${cwd}`);
    } catch {
      return badRequest(`Directory does not exist: ${cwd}`);
    }

    if (sessionId !== undefined) {
      if (
        typeof sessionId !== "string" ||
        !NATIVE_SESSION_ID_PATTERN.test(sessionId)
      ) {
        return badRequest("Invalid 'sessionId'");
      }
    }

    if (timeoutMs !== undefined) {
      if (
        typeof timeoutMs !== "number" ||
        !Number.isFinite(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > MAX_INVOKE_TIMEOUT_MS
      ) {
        return badRequest(
          `Invalid 'timeoutMs' (must be 1..${MAX_INVOKE_TIMEOUT_MS})`,
        );
      }
    }

    const agent = this.getAgentByType(agentName);
    if (!agent) return badRequest(`Unknown agent: ${agentName}`);

    // Resolve the invoker so `capabilitiesFor` can derive invoke-time
    // gates from `AgentDef`. Undefined here means a custom ccmux.json
    // agent that isn't `claude` and lacks `invokeMode`; reject up front
    // with the same `agent_error` shape `InvocationManager.invoke` would
    // have produced as defense-in-depth, so existing CLI matchers keying
    // on the word `invokeMode` keep working. `noInvokeModeMessage` is the
    // shared template.
    const invoker = this.invocationManager.getInvokerFor(agent);
    if (!invoker) {
      // 200 (not 400): same rationale as `hooks_missing` below. The CLI
      // routes on `data.kind`, not status.
      return Response.json(
        {
          success: false,
          invocationId,
          kind: "agent_error",
          message: noInvokeModeMessage(agent),
        },
        { status: 200, headers },
      );
    }

    // Hooks precheck applies only to invokers that need them for session
    // correlation (today: the Claude tmux path). Subprocess invocations
    // shell out to a non-interactive subcommand and don't need hooks for
    // invoke itself. Skipped when no adapter is registered (custom
    // ccmux.json agents have no built-in hook integration).
    if (capabilitiesFor(agent, invoker).requiresHooks) {
      const adapter = this.getHookAdapter(agent.name);
      if (adapter && !adapter.isInstalled()) {
        // 200 (not 400): the request is well-formed; the agent's hooks
        // not being installed is a logical runtime gate, mirroring how
        // rate_limit / timeout / agent_error are returned. The CLI keys
        // off `data.kind` either way and maps to exit code 3.
        return Response.json(
          {
            success: false,
            invocationId,
            kind: "hooks_missing",
            message: `Run \`ccmux setup --agent ${agent.name}\``,
          },
          { status: 200, headers },
        );
      }
    }

    // Claude's binary is user-overridable so wrappers/forks still work.
    // The subprocess path reads its binary from `invokeMode.args[0]`.
    const preferences = await getPreferences();
    const claudeBinary =
      agent.name === "claude" ? (preferences.command ?? "claude") : undefined;

    const input: InvokeInput = {
      invocationId,
      agent,
      claudeBinary,
      prompt,
      cwd,
      sessionId,
      timeoutMs: timeoutMs ?? 300_000,
    };
    let result: InvokeResult;
    try {
      result = await this.invocationManager.invoke(input);
    } catch (err) {
      result = {
        success: false,
        invocationId,
        kind: "unknown",
        message: errorMessage(err),
      };
    }
    // Logical agent failures (rate_limit, timeout, hooks_missing, cancelled,
    // agent_error, unknown) ride on 200 so the CLI's `data.kind` is the
    // single source of truth for outcome. Protocol-level rejections
    // (missing/invalid fields) still return 400 above.
    return Response.json(result, { status: 200, headers });
  }

  private async handleInvokeCancel(
    invocationId: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    if (!INVOCATION_ID_PATTERN.test(invocationId)) {
      return Response.json(
        { success: false, message: "Invalid 'invocationId'" },
        { status: 400, headers },
      );
    }
    // Classify BEFORE cancelling so the CLI can ack truthfully instead of
    // always printing "Cancelled": a `running` record is genuinely being
    // cancelled; a terminal record already finished; no record means the
    // id is unknown (a typo, or a cancel racing ahead of invoke(), which
    // the manager stashes for the pending start). `cancel()` itself stays
    // best-effort and returns true either way.
    const record = this.invocationManager.getInvocation(invocationId);
    const state: "cancelling" | "already_finished" | "not_found" =
      record === undefined
        ? "not_found"
        : record.status === "running"
          ? "cancelling"
          : "already_finished";
    const ok = this.invocationManager.cancel(invocationId);
    return Response.json({ success: ok, state }, { status: 200, headers });
  }

  /**
   * Return an invocation's full captured output from the ephemeral
   * `/tmp` result store. Reap-tolerant: a gone file (reaped, never
   * written, or written by a since-restarted daemon) is a clean
   * `{ available: false }` on 200, never an error, so `ccmux invoke
   * result <id>` can print a clean "result no longer available" miss.
   * Only the subprocess invoke path writes results; Claude invokes drive
   * a tmux session with no stdout buffer, so their result is always a
   * miss in v1.
   */
  private async handleInvocationResult(
    invocationId: string,
    headers: Record<string, string>,
  ): Promise<Response> {
    if (!INVOCATION_ID_PATTERN.test(invocationId)) {
      return Response.json(
        { available: false, message: "Invalid 'invocationId'" },
        { status: 400, headers },
      );
    }
    const output = await readInvocationResult(invocationId);
    if (output === null) {
      return Response.json({ available: false }, { status: 200, headers });
    }
    return Response.json({ available: true, output }, { status: 200, headers });
  }

  private broadcastEvent(event: SSEEvent): void {
    // Stringify once for every client instead of once per client (issue #55
    // item 3): matters most during event bursts with several attached
    // picker/sidebar clients.
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of this.sseClients.values()) {
      this.sendFrame(client.controller, frame);
    }
  }

  /**
   * Push the daemon's current scan-health to every connected client. Called by
   * the daemon on each degraded/recovered transition; reads the snapshot
   * through the same accessor as the init frame so the wire value is always
   * consistent with what a fresh connect would see.
   */
  broadcastDaemonHealth(): void {
    this.broadcastEvent({
      type: "daemon_health",
      timestamp: new Date().toISOString(),
      health: this.getScanHealth(),
    });
  }
}
