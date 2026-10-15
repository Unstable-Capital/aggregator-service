import { test } from "node:test";
import assert from "node:assert/strict";
import { raceToQuorum } from "../src/race.ts";

/** A task answering `value` after `ms` (or failing with `fail`), recording whether it saw its abort. */
function task(name: string, ms: number, opts: { fail?: string; ignoreAbort?: boolean } = {}) {
  const t = {
    name,
    abortedWith: undefined as string | undefined,
    run: (signal: AbortSignal) =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => (opts.fail ? reject(new Error(opts.fail)) : resolve(`${name}-value`)), ms);
        if (opts.ignoreAbort) return void timer.unref(); // keeps running past the test without holding the process
        signal.addEventListener("abort", () => {
          t.abortedWith = (signal.reason as Error).message;
          clearTimeout(timer);
          reject(signal.reason);
        });
      }),
  };
  return t;
}

test("resolves once the quorum has succeeded; slower tasks are aborted and reported as dropped", async () => {
  const slow = task("slow", 5_000);
  const started = Date.now();
  const r = await raceToQuorum([task("a", 10), slow, task("b", 30)], 2, 10_000);
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(r.ok, [{ name: "a", value: "a-value" }, { name: "b", value: "b-value" }]);
  assert.deepEqual(r.dropped, ["slow"]);
  assert.deepEqual(r.failed, []);
  assert.equal(slow.abortedWith, "dropped after quorum");
});

test("failures do not count toward the quorum; it waits for the rest", async () => {
  const r = await raceToQuorum([task("bad", 5, { fail: "HTTP 500: boom" }), task("a", 20), task("b", 40)], 2, 1_000);
  assert.deepEqual(r.ok.map((x) => x.name), ["a", "b"]);
  assert.deepEqual(r.failed, [{ name: "bad", reason: "HTTP 500: boom" }]);
  assert.deepEqual(r.dropped, []);
});

test("each task has its own time limit, even one that ignores its abort signal", async () => {
  const started = Date.now();
  const stuck = task("stuck", 60_000, { ignoreAbort: true });
  const r = await raceToQuorum([task("a", 10), task("slow", 60_000), stuck], 2, 100);
  assert.ok(Date.now() - started < 1_000, "returned at the time limit");
  assert.deepEqual(r.ok.map((x) => x.name), ["a"]);
  assert.deepEqual(r.failed.map((x) => [x.name, x.reason]).sort(), [["slow", "timed out after 100 ms"], ["stuck", "timed out after 100 ms"]]);
});

test("answers arriving in the same turn as the quorum are dropped, never also reported as results", async () => {
  const now = (name: string, fail?: string) => ({
    name,
    run: async () => {
      if (fail) throw new Error(fail);
      return `${name}-value`;
    },
  });
  const r = await raceToQuorum([now("a"), now("b"), task("c", 5_000)], 1, 1_000);
  assert.deepEqual(r, { ok: [{ name: "a", value: "a-value" }], failed: [], dropped: ["b", "c"] });
  const r2 = await raceToQuorum([now("a"), now("bad", "boom"), now("b"), now("late"), task("c", 5_000)], 2, 1_000);
  assert.deepEqual(r2, { ok: [{ name: "a", value: "a-value" }, { name: "b", value: "b-value" }], failed: [{ name: "bad", reason: "boom" }], dropped: ["late", "c"] });
});

test("a quorum larger than the task count waits for all; no tasks resolves empty", async () => {
  const r = await raceToQuorum([task("a", 10), task("b", 30)], 5, 1_000);
  assert.deepEqual(r.ok.map((x) => x.name), ["a", "b"]);
  assert.deepEqual(await raceToQuorum([], 2, 1_000), { ok: [], failed: [], dropped: [] });
});
