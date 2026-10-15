import { setTimeout as sleep } from "node:timers/promises";

/**
 * Token bucket: on average `ratePerSecond` requests per second, in bursts of up to `burst`.
 * One per aggregator, shared by every quote in the process, so concurrent callers stay under the API's limit.
 * Timed on the monotonic clock: a wall-clock step back (NTP, a restored VM) must not drain the bucket.
 */
export class RateLimiter {
  private tokens: number;
  private last = performance.now();

  constructor(
    readonly ratePerSecond: number,
    readonly burst = Math.max(1, ratePerSecond),
  ) {
    this.tokens = burst;
  }

  /** Wait for a slot; rejects as soon as `signal` aborts. */
  async acquire(signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const now = performance.now();
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.ratePerSecond);
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      // timers/promises rejects with a generic AbortError; surface the signal's own reason (e.g. the timeout).
      await sleep(Math.ceil(((1 - this.tokens) / this.ratePerSecond) * 1000), undefined, { signal }).catch((err: unknown) => {
        throw signal?.reason ?? err;
      });
    }
  }
}
