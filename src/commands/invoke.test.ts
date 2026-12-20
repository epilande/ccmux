import { describe, it, expect, afterEach } from "bun:test";
import {
  createInvokeCommand,
  formatAge,
  formatInvocation,
  isValidInvocationId,
  resolveInvokeCwd,
} from "./invoke";
import type { InvocationRecord } from "../daemon/invocation-manager";

describe("formatAge", () => {
  it("renders seconds / minutes / hours buckets", () => {
    const now = Date.now();
    expect(formatAge(now - 5_000)).toBe("5s");
    expect(formatAge(now - 125_000)).toBe("2m");
    expect(formatAge(now - 7_200_000)).toBe("2h");
  });

  it("clamps a future startedAt to 0s", () => {
    expect(formatAge(Date.now() + 10_000)).toBe("0s");
  });
});

describe("formatInvocation", () => {
  function rec(over: Partial<InvocationRecord>): InvocationRecord {
    return {
      invocationId: "inv_x",
      agent: "claude",
      cwd: "/tmp",
      startedAt: Date.now(),
      status: "running",
      ...over,
    };
  }

  it("renders a running invocation with a live age", () => {
    const line = formatInvocation(
      rec({ status: "running", startedAt: Date.now() - 3_000 }),
    );
    expect(line).toContain("inv_x");
    expect(line).toContain("claude");
    expect(line).toContain("running");
  });

  it("renders a succeeded invocation with its duration", () => {
    const line = formatInvocation(
      rec({ status: "succeeded", durationMs: 4_000 }),
    );
    expect(line).toContain("succeeded");
    expect(line).toContain("4s");
  });

  it("renders a failed invocation with its kind", () => {
    const line = formatInvocation(
      rec({ status: "failed", kind: "rate_limit", durationMs: 1_000 }),
    );
    expect(line).toContain("failed (rate_limit)");
  });

  it("renders a cancelled invocation as cancelled, not failed", () => {
    // Regression guard for the cancel-status fix: a cancel must read as
    // `cancelled`, never `failed (cancelled)`.
    const line = formatInvocation(
      rec({ status: "cancelled", kind: "cancelled", durationMs: 1_000 }),
    );
    expect(line).toContain("cancelled");
    expect(line).not.toContain("failed");
  });
});

describe("isValidInvocationId", () => {
  it("accepts a well-formed id", () => {
    expect(isValidInvocationId("inv_abc123")).toBe(true);
    expect(isValidInvocationId("inv_" + "a".repeat(32))).toBe(true);
  });

  it("rejects malformed ids", () => {
    expect(isValidInvocationId("nope")).toBe(false);
    expect(isValidInvocationId("inv_")).toBe(false); // too short
    expect(isValidInvocationId("inv_" + "a".repeat(33))).toBe(false); // too long
    expect(isValidInvocationId("inv_abc/../etc")).toBe(false); // separators
    expect(isValidInvocationId("inv_abc-123")).toBe(false); // dash not allowed
  });
});

// `bin/ccmux` cds into the install before running, and the daemon runs
// chdir'd to `/`. The caller's directory is only known here, through
// CCMUX_CALLER_PWD, so every test pins it to a path that is NOT process.cwd()
// (otherwise the default case would pass against the install directory).
describe("resolveInvokeCwd", () => {
  const saved = process.env.CCMUX_CALLER_PWD;

  afterEach(() => {
    if (saved === undefined) delete process.env.CCMUX_CALLER_PWD;
    else process.env.CCMUX_CALLER_PWD = saved;
  });

  it("defaults to the caller's directory, not the install's", () => {
    process.env.CCMUX_CALLER_PWD = "/home/dev/project";
    expect(resolveInvokeCwd()).toBe("/home/dev/project");
    expect(resolveInvokeCwd(undefined)).not.toBe(process.cwd());
  });

  it("resolves --cwd . to the caller's directory, not /", () => {
    process.env.CCMUX_CALLER_PWD = "/home/dev/project";
    expect(resolveInvokeCwd(".")).toBe("/home/dev/project");
  });

  it("resolves --cwd ../x against the caller's directory", () => {
    process.env.CCMUX_CALLER_PWD = "/home/dev/project";
    expect(resolveInvokeCwd("../x")).toBe("/home/dev/x");
  });

  it("passes an absolute --cwd through unchanged", () => {
    process.env.CCMUX_CALLER_PWD = "/home/dev/project";
    expect(resolveInvokeCwd("/srv/app")).toBe("/srv/app");
  });

  it("falls back to process.cwd() when the wrapper did not set it", () => {
    delete process.env.CCMUX_CALLER_PWD;
    expect(resolveInvokeCwd()).toBe(process.cwd());
  });

  // A commander default is evaluated when the command is built, which is
  // after `bin/ccmux` has cd'd into the install, so it would bypass
  // resolveInvokeCwd's default entirely.
  it("leaves --cwd without a commander default", () => {
    const option = createInvokeCommand().options.find(
      (o) => o.long === "--cwd",
    );
    expect(option).toBeDefined();
    expect(option?.defaultValue).toBeUndefined();
  });
});
