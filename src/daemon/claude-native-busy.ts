import type { ProcessInfo, Session, TmuxPane } from "../types/session";
import type { ProcessTree } from "./process-tree";

export interface ClaudeNativeAgent {
  pid: number;
  sessionId: string;
  startedAt: number;
  kind: string;
  status: string;
}

export const NATIVE_BUSY_MAX_AGE_MS = 15_000;
const MAX_BYTES = 1024 * 1024;

export function parseClaudeNativeAgents(
  output: string,
): ClaudeNativeAgent[] | null {
  try {
    const rows: unknown = JSON.parse(output);
    if (!Array.isArray(rows)) return null;
    const result: ClaudeNativeAgent[] = [];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) return null;
      const value = row as Record<string, unknown>;
      if (
        !Number.isSafeInteger(value.pid) ||
        Number(value.pid) <= 0 ||
        typeof value.sessionId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          value.sessionId,
        ) ||
        typeof value.startedAt !== "number" ||
        !Number.isFinite(value.startedAt) ||
        value.startedAt <= 0 ||
        typeof value.kind !== "string" ||
        typeof value.status !== "string"
      )
        return null;
      result.push({
        pid: Number(value.pid),
        sessionId: value.sessionId,
        startedAt: value.startedAt,
        kind: value.kind,
        status: value.status,
      });
    }
    return result;
  } catch {
    return null;
  }
}

export async function readClaudeNativeAgents(
  command: string[] = ["claude", "agents", "--json"],
  timeoutMs = 1500,
): Promise<ClaudeNativeAgent[] | null> {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child = Bun.spawn(command, {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const proc = child;
    const read = async () => {
      if (!proc.stdout || typeof proc.stdout === "number") return null;
      const reader = proc.stdout.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_BYTES) {
            proc.kill();
            return null;
          }
          chunks.push(value);
        }
        if ((await proc.exited) !== 0) return null;
        return parseClaudeNativeAgents(Buffer.concat(chunks).toString("utf8"));
      } finally {
        reader.releaseLock();
      }
    };
    return await Promise.race([
      read(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          proc.kill();
          resolve(null);
        }, timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class ClaudeNativeBusy {
  private identities = new Map<string, { pid: number; paneId: string }>();
  private observedAt = 0;

  clear(): void {
    this.identities.clear();
    this.observedAt = 0;
  }

  update(
    rows: ClaudeNativeAgent[] | null,
    processes: ProcessInfo[],
    panes: TmuxPane[],
    tree: ProcessTree,
    now = Date.now(),
  ): void {
    this.clear();
    if (!rows) return;
    this.observedAt = now;
    const pidCounts = new Map<number, number>();
    const uuidCounts = new Map<string, number>();
    for (const row of rows) {
      pidCounts.set(row.pid, (pidCounts.get(row.pid) ?? 0) + 1);
      uuidCounts.set(row.sessionId, (uuidCounts.get(row.sessionId) ?? 0) + 1);
    }
    for (const row of rows) {
      if (
        row.kind !== "interactive" ||
        row.status !== "busy" ||
        pidCounts.get(row.pid) !== 1 ||
        uuidCounts.get(row.sessionId) !== 1
      )
        continue;
      const matches = processes.filter(
        (p) => p.pid === row.pid && p.agentType === "claude",
      );
      if (matches.length !== 1) continue;
      const process = matches[0];
      if (
        process.startTime === null ||
        Math.abs(process.startTime - row.startedAt) > 2000 ||
        row.startedAt > now + 2000
      )
        continue;
      const paneIds = new Set(
        panes
          .filter(
            (pane) =>
              tree.findAgentDescendant(pane.panePid, new Set([row.pid])) ===
              row.pid,
          )
          .map((pane) => pane.paneId),
      );
      if (paneIds.size !== 1) continue;
      this.identities.set(row.sessionId, {
        pid: row.pid,
        paneId: [...paneIds][0],
      });
    }
  }

  isBusy(session: Session, now = Date.now()): boolean {
    if (
      session.agentType !== "claude" ||
      session.trackingMode === "background" ||
      session.status !== "idle" ||
      session.attentionType !== null ||
      session.pendingTool !== null ||
      session.attentionState !== null ||
      !session.nativeSessionId ||
      now < this.observedAt ||
      now - this.observedAt > NATIVE_BUSY_MAX_AGE_MS
    )
      return false;
    const identity = this.identities.get(session.nativeSessionId);
    return (
      !!identity &&
      identity.pid === session.pid &&
      identity.paneId === session.tmuxPane
    );
  }
}
