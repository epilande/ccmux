/**
 * The daemon's session events for CLI commands that wait on them
 * (`ccmux wait`, `ccmux batch`).
 *
 * Unlike the TUI's `SSEClient`, this never reconnects by itself: a caller
 * that exits with a typed code has to be told the moment it stops seeing
 * the truth, and each decides what a drop means. `init` is the first event
 * of every connection and carries every session, so subscribing IS reading
 * the current state: nothing can change unseen between the two.
 */

import { getDaemonUrl, HEARTBEAT_INTERVAL_MS } from "./config";
import type { SSEEvent } from "../types/events";
import type { SessionStatus } from "../types/session";

/** The session fields these commands read off the wire. */
export interface StreamedSession {
  id: string;
  status: SessionStatus;
  tmuxPane: string | null;
  previousStatus: SessionStatus | null;
}

/**
 * An `idle` the daemon may not have read yet. It creates every row as `idle`
 * and fills in the real status afterwards, at boot (it serves this stream
 * before reading any session) and when it swaps a session's id. A turn that
 * really ended sets `previousStatus`; a session that never had one does not,
 * so this can only be waited out, for {@link UNREAD_IDLE_MS}.
 */
export function mayBeUnread(session: StreamedSession): boolean {
  return session.status === "idle" && session.previousStatus === null;
}

export const UNREAD_IDLE_MS = 3_000;

export interface SessionStreamHandlers {
  /** Every session, replacing whatever an earlier connection said. */
  onInit(sessions: StreamedSession[]): void;
  /** A session appeared or changed. */
  onSession(session: StreamedSession): void;
  onRemoved(sessionId: string): void;
}

/**
 * Follow the stream until `signal` aborts (resolves) or it is lost (rejects).
 * Injectable, so the commands' logic is testable without a daemon.
 */
export type SessionStream = (
  handlers: SessionStreamHandlers,
  signal: AbortSignal,
) => Promise<void>;

/** Silence longer than this means the daemon is hung, not idle. */
const STALL_MS = HEARTBEAT_INTERVAL_MS * 3;

function dispatch(frame: string, handlers: SessionStreamHandlers): void {
  if (!frame.startsWith("data: ")) return;
  let event: SSEEvent;
  try {
    event = JSON.parse(frame.slice("data: ".length)) as SSEEvent;
  } catch {
    return;
  }
  if (event.type === "init") handlers.onInit(event.sessions);
  else if (
    event.type === "session_created" ||
    event.type === "session_updated"
  ) {
    handlers.onSession(event.session);
  } else if (event.type === "session_removed") {
    handlers.onRemoved(event.sessionId);
  }
}

export const streamSessions: SessionStream = async (handlers, signal) => {
  const stalled = new AbortController();
  let watchdog: Timer | undefined;
  const alive = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => stalled.abort(), STALL_MS);
  };
  alive();
  try {
    const response = await fetch(`${getDaemonUrl()}/events`, {
      signal: AbortSignal.any([signal, stalled.signal]),
      headers: { Accept: "text/event-stream" },
    });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) throw new Error("the daemon closed the connection");
      alive();
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) dispatch(frame, handlers);
    }
  } catch (error) {
    if (signal.aborted) return;
    if (stalled.signal.aborted) {
      throw new Error(`the daemon went silent for ${STALL_MS / 1000}s`);
    }
    throw error;
  } finally {
    clearTimeout(watchdog);
  }
};
