import { describe, it, expect, spyOn } from "bun:test";
import { RepoAnswerCache } from "./repo-answer-cache";
import type { SourceResult } from "./gh-spawn-source";

const TTL = 60_000;
const FAILURE_TTL = 15_000;

function cache(): RepoAnswerCache<string> {
  return new RepoAnswerCache<string>({
    ttlMs: TTL,
    failureTtlMs: FAILURE_TTL,
  });
}

/** A fetch that counts its calls and answers with whatever it is handed. */
function counting(...results: SourceResult<string>[]) {
  let calls = 0;
  const fetch = (): Promise<SourceResult<string>> => {
    const result = results[Math.min(calls, results.length - 1)]!;
    calls += 1;
    return Promise.resolve(result);
  };
  return { fetch, calls: () => calls };
}

const ok = (value: string): SourceResult<string> => ({ ok: true, value });
const bad = (error: string): SourceResult<string> => ({ ok: false, error });

/**
 * Age the settled entry by rewriting the timestamp the TTL is measured from,
 * which is exactly what the seam exists for: a boundary is reached without
 * waiting for it.
 */
function age(
  subject: RepoAnswerCache<string>,
  repo: string,
  byMs: number,
): void {
  const entry = subject.entries.get(repo);
  if (!entry?.done) throw new Error("entry has not settled");
  entry.done.at -= byMs;
}

describe("RepoAnswerCache", () => {
  it("serves a fresh success without calling fetch again", async () => {
    const subject = cache();
    const source = counting(ok("first"), ok("second"));

    await subject.answer("/repo", false, source.fetch);
    const again = await subject.answer("/repo", false, source.fetch);

    expect(again).toEqual(ok("first"));
    expect(source.calls()).toBe(1);
  });

  it("calls again once the success TTL has passed", async () => {
    const subject = cache();
    const source = counting(ok("first"), ok("second"));

    await subject.answer("/repo", false, source.fetch);
    age(subject, "/repo", TTL);
    const again = await subject.answer("/repo", false, source.fetch);

    expect(again).toEqual(ok("second"));
    expect(source.calls()).toBe(2);
  });

  it("caches per repo, so one repo's answer never serves another", async () => {
    const subject = cache();
    const source = counting(ok("a"), ok("b"));

    const first = await subject.answer("/a", false, source.fetch);
    const second = await subject.answer("/b", false, source.fetch);

    expect(first).toEqual(ok("a"));
    expect(second).toEqual(ok("b"));
    expect(source.calls()).toBe(2);
  });

  it("registers the entry before the first await, so a same-tick caller joins", async () => {
    const subject = cache();
    let calls = 0;
    let release: (result: SourceResult<string>) => void = () => {};
    const fetch = (): Promise<SourceResult<string>> => {
      calls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    };

    // Both callers start in the SAME tick, which is the case the registration
    // ordering exists for: nothing has settled and nothing has been awaited.
    const first = subject.answer("/repo", false, fetch);
    const second = subject.answer("/repo", false, fetch);
    expect(calls).toBe(1);
    expect(second).toBe(first);

    release(ok("shared"));
    expect(await first).toEqual(ok("shared"));
    expect(await second).toEqual(ok("shared"));
  });

  it("joins an in-flight call rather than racing a refresh against it", async () => {
    const subject = cache();
    let calls = 0;
    let release: (result: SourceResult<string>) => void = () => {};
    const fetch = (): Promise<SourceResult<string>> => {
      calls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    };

    const first = subject.answer("/repo", false, fetch);
    // The refresh arrives while the first call is still running. It must JOIN:
    // a second `gh` here would be two calls for one repo, and the slow one
    // could land after the fast one and stamp its stale answer fresh.
    const refreshed = subject.answer("/repo", true, fetch);
    expect(calls).toBe(1);
    expect(refreshed).toBe(first);

    release(ok("shared"));
    await first;
  });

  it("lets a refresh bypass a fresh success", async () => {
    const subject = cache();
    const source = counting(ok("stale"), ok("fresh"));

    await subject.answer("/repo", false, source.fetch);
    const again = await subject.answer("/repo", true, source.fetch);

    expect(again).toEqual(ok("fresh"));
    expect(source.calls()).toBe(2);
  });

  it("refuses to let a refresh bypass a fresh FAILURE", async () => {
    const subject = cache();
    const source = counting(bad("gh: not logged in"), ok("recovered"));

    await subject.answer("/repo", false, source.fetch);
    const again = await subject.answer("/repo", true, source.fetch);

    // Key-repeat on a refresh key must not serial-spawn one doomed call per
    // press. The held failure is what makes that free.
    expect(again).toEqual(bad("gh: not logged in"));
    expect(source.calls()).toBe(1);
  });

  it("lets a refresh ask again about a repo that had no remote", async () => {
    const subject = cache();
    const none = { ...bad("no git remotes found"), noRemote: true as const };
    const source = counting(none, ok("remote added"));

    await subject.answer("/repo", false, source.fetch);
    expect(await subject.answer("/repo", false, source.fetch)).toEqual(none);
    expect(await subject.answer("/repo", true, source.fetch)).toEqual(
      ok("remote added"),
    );
  });

  it("holds a failure for the failure TTL, not the success TTL", async () => {
    const subject = cache();
    const source = counting(bad("gh: not logged in"), ok("recovered"));

    await subject.answer("/repo", false, source.fetch);
    // Past the failure window but well inside the success one: a failure that
    // inherited the success TTL would still be served here.
    age(subject, "/repo", FAILURE_TTL);
    const again = await subject.answer("/repo", false, source.fetch);

    expect(again).toEqual(ok("recovered"));
    expect(source.calls()).toBe(2);
  });

  it("still holds a failure inside its own window", async () => {
    const subject = cache();
    const source = counting(bad("gh: not logged in"), ok("recovered"));

    // Keep the one-millisecond boundary independent of real clock ticks.
    const clock = spyOn(Date, "now").mockReturnValue(
      Date.parse("2024-01-15T12:00:00Z"),
    );
    try {
      await subject.answer("/repo", false, source.fetch);
      age(subject, "/repo", FAILURE_TTL - 1);
      const again = await subject.answer("/repo", false, source.fetch);

      expect(again).toEqual(bad("gh: not logged in"));
      expect(source.calls()).toBe(1);

      age(subject, "/repo", 1);
      expect(await subject.answer("/repo", false, source.fetch)).toEqual(
        ok("recovered"),
      );
      expect(source.calls()).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("drops the entry when a fetch throws, so the repo cannot wedge in flight", async () => {
    const subject = cache();
    let calls = 0;
    const fetch = (): Promise<SourceResult<string>> => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new Error("unforeseen"))
        : Promise.resolve(ok("recovered"));
    };

    await expect(subject.answer("/repo", false, fetch)).rejects.toThrow(
      "unforeseen",
    );
    expect(subject.entries.has("/repo")).toBe(false);

    // The next caller gets a real call rather than the rejected promise for
    // the daemon's whole life.
    expect(await subject.answer("/repo", false, fetch)).toEqual(
      ok("recovered"),
    );
    expect(calls).toBe(2);
  });

  it("leaves a newer entry alone when an older call throws late", async () => {
    const subject = cache();
    let reject: (err: Error) => void = () => {};
    const slow = (): Promise<SourceResult<string>> =>
      new Promise((_resolve, rejectIt) => {
        reject = rejectIt;
      });

    const first = subject.answer("/repo", false, slow);
    first.catch(() => {});
    // Force the entry to look settled-and-stale so the next call replaces it
    // rather than joining, then let the ORIGINAL call fail.
    const entry = subject.entries.get("/repo")!;
    entry.done = { at: Date.now() - TTL, result: ok("placeholder") };
    const second = await subject.answer("/repo", false, () =>
      Promise.resolve(ok("second")),
    );
    reject(new Error("late failure"));
    await Promise.resolve();

    expect(second).toEqual(ok("second"));
    expect(subject.entries.get("/repo")?.done?.result).toEqual(ok("second"));
  });
});

describe("RepoAnswerCache maxEntries", () => {
  const bounded = (maxEntries: number) =>
    new RepoAnswerCache<string>({
      ttlMs: TTL,
      failureTtlMs: FAILURE_TTL,
      maxEntries,
    });
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("evicts the oldest settled entries past the cap", async () => {
    const subject = bounded(2);
    for (const key of ["a", "b", "c"]) {
      await subject.answer(key, false, () => Promise.resolve(ok(key)));
      await settle();
    }
    expect([...subject.entries.keys()]).toEqual(["b", "c"]);
  });

  it("counts a re-asked key as the newest", async () => {
    const subject = bounded(2);
    await subject.answer("a", false, () => Promise.resolve(ok("a")));
    await subject.answer("b", false, () => Promise.resolve(ok("b")));
    await settle();
    // Refresh `a`: it is re-fetched, so it is now the newest.
    await subject.answer("a", true, () => Promise.resolve(ok("a2")));
    await settle();
    await subject.answer("c", false, () => Promise.resolve(ok("c")));
    await settle();
    expect([...subject.entries.keys()]).toEqual(["a", "c"]);
  });

  it("never evicts a call still in flight, which is the lock", async () => {
    const subject = bounded(1);
    let finish: (result: SourceResult<string>) => void = () => {};
    const slow = new Promise<SourceResult<string>>((resolve) => {
      finish = resolve;
    });
    const first = subject.answer("a", false, () => slow);
    await subject.answer("b", false, () => Promise.resolve(ok("b")));
    await settle();
    // Over the cap, but `a` is still running: `b` went instead, trimmed the
    // moment it settled rather than at some later miss.
    expect([...subject.entries.keys()]).toEqual(["a"]);
    // A second caller for `a` joins rather than spawning another call.
    let calls = 0;
    const joined = subject.answer("a", false, () => {
      calls += 1;
      return Promise.resolve(ok("dup"));
    });
    finish(ok("a"));
    expect(await first).toEqual(ok("a"));
    expect(await joined).toEqual(ok("a"));
    expect(calls).toBe(0);
    await settle();
    expect(subject.entries.size).toBe(1);
  });

  it("trims back to the cap as a burst of concurrent misses settles", async () => {
    const subject = bounded(2);
    const finishers: ((result: SourceResult<string>) => void)[] = [];
    const answers = ["a", "b", "c", "d"].map((key) =>
      subject.answer(
        key,
        false,
        () =>
          new Promise<SourceResult<string>>((resolve) => {
            finishers.push(resolve);
          }),
      ),
    );
    // All four are locks, so none can go yet.
    expect(subject.entries.size).toBe(4);
    for (const [i, finish] of finishers.entries()) finish(ok(String(i)));
    await Promise.all(answers);
    await settle();
    // The oldest settled ones went; the newest two are kept.
    expect([...subject.entries.keys()]).toEqual(["c", "d"]);
  });
});
