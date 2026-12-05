/**
 * Route tests for `GET /repo-facts` and `POST /repo-facts/refresh`: both
 * name the daemon instance that answered, so a TUI can tell a restarted
 * daemon's cold cache from a running one's real answer.
 */

import { describe, expect, it, mock } from "bun:test";
import { DaemonServer } from "./server";
import { SessionManager } from "./sessions";
import { AttentionTracker } from "./attention-tracker";
import { InvocationManager } from "./invocation-manager";
import { InvocationRegistry } from "./invokers/registry";
import { stubInvoker } from "./invokers/test-helpers";
import { BUILTIN_AGENTS } from "../lib/agents";
import type { RepoFactsResponse } from "./repo-facts";

type Internals = {
  handleRequest(req: Request): Promise<Response>;
};

function createServer(): Internals {
  const manager = new SessionManager();
  const invocationManager = new InvocationManager(
    manager,
    new InvocationRegistry(
      stubInvoker("claude-interactive"),
      stubInvoker("subprocess"),
    ),
  );
  const server = new DaemonServer(
    manager,
    () => new Map(),
    (agentType: string) => BUILTIN_AGENTS.find((a) => a.name === agentType),
    new AttentionTracker(5_000),
    invocationManager,
    () => null,
    {
      sendLiteralToPane: mock(async () => true),
      sendPromptToPane: mock(async () => true),
    },
  );
  return server as unknown as Internals;
}

async function facts(
  server: Internals,
  method: "GET" | "POST",
): Promise<RepoFactsResponse> {
  const path = method === "GET" ? "/repo-facts" : "/repo-facts/refresh";
  const response = await server.handleRequest(
    new Request(`http://localhost${path}`, { method }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as RepoFactsResponse;
}

describe("the repo-facts daemon id", () => {
  it("is the same on both routes for as long as the daemon runs", async () => {
    const server = createServer();
    const first = await facts(server, "GET");
    expect(typeof first.daemonId).toBe("string");
    expect(first.daemonId).not.toBe("");
    expect((await facts(server, "POST")).daemonId).toBe(first.daemonId);
    expect((await facts(server, "GET")).daemonId).toBe(first.daemonId);
  });
  it("differs between two daemon instances", async () => {
    const one = await facts(createServer(), "GET");
    const two = await facts(createServer(), "GET");
    expect(one.daemonId).not.toBe(two.daemonId);
  });
});
