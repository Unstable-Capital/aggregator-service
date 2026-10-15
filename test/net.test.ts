import { test } from "node:test";
import assert from "node:assert/strict";
import { TtlCache } from "../src/net/cache.ts";
import { RateLimiter } from "../src/net/limiter.ts";

test("rate limiter: a burst passes at once, then requests are spaced at the rate", async () => {
  const limiter = new RateLimiter(20, 2); // 50 ms apart after a burst of 2
  const started = Date.now();
  const at: number[] = [];
  await Promise.all([1, 2, 3, 4].map(() => limiter.acquire().then(() => at.push(Date.now() - started))));
  assert.ok(at[1]! < 30, `burst: ${at}`);
  assert.ok(at[3]! >= 90 && at[3]! < 400, `spaced: ${at}`);
});

test("rate limiter: a waiting request rejects when its signal aborts", async () => {
  const limiter = new RateLimiter(1, 1);
  await limiter.acquire();
  const ctrl = new AbortController();
  const waiting = limiter.acquire(ctrl.signal);
  setTimeout(() => ctrl.abort(new Error("timed out")), 20);
  await assert.rejects(waiting, /timed out/);
});

test("TTL cache: shares a load, serves it until expiry, and does not keep failures", async () => {
  let now = 0;
  let loads = 0;
  const cache = new TtlCache<number>(1_000, () => now);
  const load = async () => ++loads;
  assert.deepEqual(await Promise.all([cache.get("k", load), cache.get("k", load)]), [1, 1]);
  now = 999;
  assert.equal(await cache.get("k", load), 1);
  now = 1_000;
  assert.equal(await cache.get("k", load), 2);
  await assert.rejects(cache.get("bad", () => Promise.reject(new Error("down"))), /down/);
  assert.equal(await cache.get("bad", load), 3);
});
