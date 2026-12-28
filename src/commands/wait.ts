/**
 * `ccmux wait <session-ref> --status <s[,s]>`: block until a session is in
 * one of the given states.
 *
 * LEVEL-triggered: it subscribes first and then reads the current state, so
 * a session already in a target state returns at once, or after a short
 * doubt when it is `idle` with no turn on record (see `mayBeUnread`). That
 * also means it cannot tell "finished" from "has not started yet"; `ccmux
 * batch` returns only once its sessions have started or been given up on.
 *
 * The exit code is the answer: 0 reached, 2 the session went away, 124
 * timeout, 1 anything that stopped it from knowing (bad ref, no daemon).
 */

import { Command, InvalidArgumentError } from "commander";
import { getDaemonUrl } from "../lib/config";
import { daemonBody, daemonError } from "../lib/daemon-json";
import {
  mayBeUnread,
  streamSessions,
  UNREAD_IDLE_MS,
  type SessionStream,
  type StreamedSession,
} from "../lib/session-stream";
import type { SessionRefCandidate } from "../daemon/session-ref";
import type { SessionStatus } from "../types/session";
import { renderCandidates, resolutionEcho } from "./last";
import type { RefResolution } from "./last";
import { ensureDaemon } from "./shared";
import { callerPane, daemonTmuxSocket } from "./spawn";

export const SESSION_STATUSES = ["idle", "working", "waiting"] as const;

export const WAIT_EXIT = {
  reached: 0,
  error: 1,
  removed: 2,
  timeout: 124,
} as const;

/**
 * How long a vanished session may take to come back before it counts as
 * removed. The daemon swaps a session's id for a better one (a heuristic
 * match replaced by a hook-backed one) by removing the old row and creating
 * the new one on the same pane, which must not read as the session ending.
 */
const REMOVAL_SETTLE_MS = 3_000;

/** The longest delay a timer can hold; a bigger one fires immediately. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function parseStatuses(value: string): SessionStatus[] {
  const statuses = value.split(",").map((part) => part.trim());
  for (const status of statuses) {
    if (!(SESSION_STATUSES as readonly string[]).includes(status)) {
      throw new InvalidArgumentError(
        `Expected one or more of ${SESSION_STATUSES.join(", ")}, comma-separated.`,
      );
    }
  }
  return statuses as SessionStatus[];
}

export function parseWaitTimeout(value: string): number {
  const ms = Number(value);
  if (!/^\d+$/.test(value) || ms < 1 || ms > MAX_TIMEOUT_MS) {
    throw new InvalidArgumentError(
      `Expected a number of milliseconds from 1 to ${MAX_TIMEOUT_MS}.`,
    );
  }
  return ms;
}

export type WaitOutcome =
  | { kind: "reached"; status: SessionStatus }
  | { kind: "removed" }
  | { kind: "timeout" }
  | { kind: "error"; message: string };

export type ResolveRef = (
  signal: AbortSignal,
) => Promise<
  { ok: true; session: StreamedSession } | { ok: false; message: string }
>;

export interface WaitDeps {
  stream: SessionStream;
  /** Turns the ref into a session. Called once the stream is live. */
  resolve: ResolveRef;
  removalSettleMs?: number;
  unreadIdleMs?: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function waitForStatus(
  statuses: readonly SessionStatus[],
  timeoutMs: number | undefined,
  deps: WaitDeps,
): Promise<WaitOutcome> {
  const controller = new AbortController();
  const settleMs = deps.removalSettleMs ?? REMOVAL_SETTLE_MS;
  const sessions = new Map<string, StreamedSession>();
  /** Gone since we subscribed, which a slower ref lookup may not know yet. */
  const removed = new Set<string>();
  let target: { id: string; pane: string | null } | null = null;
  let resolving = false;
  let timeout: Timer | undefined;
  let removal: Timer | undefined;
  let unread: Timer | undefined;

  const { promise, resolve: finish } = Promise.withResolvers<WaitOutcome>();

  const check = () => {
    if (!target) return;
    const { id, pane } = target;
    const session =
      sessions.get(id) ??
      (pane === null
        ? undefined
        : [...sessions.values()].find((s) => s.tmuxPane === pane));
    if (!session || !mayBeUnread(session)) {
      clearTimeout(unread);
      unread = undefined;
    }
    if (!session) {
      removal ??= setTimeout(() => finish({ kind: "removed" }), settleMs);
      return;
    }
    clearTimeout(removal);
    removal = undefined;
    // The pane can bind later than the session appears, and is what finds
    // the replacement if this row is swapped out.
    target = { id: session.id, pane: session.tmuxPane ?? pane };
    if (!statuses.includes(session.status)) return;
    const reached = { kind: "reached", status: session.status } as const;
    if (mayBeUnread(session)) {
      unread ??= setTimeout(
        () => finish(reached),
        deps.unreadIdleMs ?? UNREAD_IDLE_MS,
      );
    } else {
      finish(reached);
    }
  };

  const resolveTarget = async () => {
    if (resolving) return;
    resolving = true;
    try {
      const answer = await deps.resolve(controller.signal);
      if (!answer.ok) {
        finish({ kind: "error", message: answer.message });
        return;
      }
      const { session } = answer;
      if (!sessions.has(session.id) && !removed.has(session.id)) {
        sessions.set(session.id, session);
      }
      target = { id: session.id, pane: session.tmuxPane };
      check();
    } catch (error) {
      finish({
        kind: "error",
        message: `Failed to reach the daemon: ${errorText(error)}`,
      });
    }
  };

  if (timeoutMs !== undefined) {
    timeout = setTimeout(
      () =>
        finish(
          // Out of time to doubt it: a session that never had a turn would
          // otherwise time out on every short wait.
          unread === undefined
            ? { kind: "timeout" }
            : { kind: "reached", status: "idle" },
        ),
      timeoutMs,
    );
  }
  deps
    .stream(
      {
        onInit(rows) {
          sessions.clear();
          for (const row of rows) sessions.set(row.id, row);
          void resolveTarget();
        },
        onSession(session) {
          removed.delete(session.id);
          sessions.set(session.id, session);
          check();
        },
        onRemoved(sessionId) {
          removed.add(sessionId);
          sessions.delete(sessionId);
          check();
        },
      },
      controller.signal,
    )
    .then(
      () => finish({ kind: "error", message: "Lost the daemon" }),
      (error: unknown) =>
        finish({
          kind: "error",
          message: `Lost the daemon: ${errorText(error)}`,
        }),
    );

  try {
    return await promise;
  } finally {
    clearTimeout(timeout);
    clearTimeout(removal);
    clearTimeout(unread);
    controller.abort();
  }
}

interface ResolveResponse {
  session: StreamedSession;
  resolution: RefResolution;
}

/** Resolve a ref through the daemon, which is what knows where panes are. */
function daemonResolver(ref: string): ResolveRef {
  return async (signal) => {
    const params = new URLSearchParams();
    const pane = callerPane(await daemonTmuxSocket());
    if (pane) params.set("callerPane", pane);
    const response = await fetch(
      `${getDaemonUrl()}/sessions/${encodeURIComponent(ref)}/resolve?${params}`,
      { signal },
    );
    if (response.status === 409) {
      const data = (await response.json().catch(() => null)) as {
        candidates?: SessionRefCandidate[];
      } | null;
      return {
        ok: false,
        message: renderCandidates(ref, data?.candidates ?? []),
      };
    }
    if (!response.ok) {
      const error = await daemonError(response);
      return {
        ok: false,
        message:
          response.status === 404
            ? `Session not found: ${ref}`
            : (error ?? `HTTP ${response.status}`),
      };
    }
    const data = await daemonBody<ResolveResponse>(response, "session");
    const echo = resolutionEcho({
      sessionId: data.session.id,
      resolution: data.resolution,
    });
    if (echo) console.error(echo);
    return { ok: true, session: data.session };
  };
}

export function createWaitCommand(): Command {
  return new Command("wait")
    .description(
      "Wait until a session is in a state. Prints the state; exits 0 reached, 2 session removed, 124 timeout, 1 error",
    )
    .argument(
      "<session-ref>",
      "Session id, %pane, session:window.pane, self, agent type, or project name",
    )
    .requiredOption(
      "--status <statuses>",
      `States to wait for, comma-separated (${SESSION_STATUSES.join(", ")})`,
      parseStatuses,
    )
    .option(
      "--timeout <ms>",
      "Give up after this many milliseconds (default: wait forever)",
      parseWaitTimeout,
    )
    .action(
      async (
        ref: string,
        options: { status: SessionStatus[]; timeout?: number },
      ) => {
        await ensureDaemon();
        const outcome = await waitForStatus(options.status, options.timeout, {
          stream: streamSessions,
          resolve: daemonResolver(ref),
        });
        switch (outcome.kind) {
          case "reached":
            console.log(outcome.status);
            break;
          case "removed":
            console.error(`Session ended before reaching the state: ${ref}`);
            break;
          case "timeout":
            console.error(`Timed out after ${options.timeout}ms: ${ref}`);
            break;
          case "error":
            console.error(outcome.message);
            break;
        }
        process.exit(WAIT_EXIT[outcome.kind]);
      },
    );
}
