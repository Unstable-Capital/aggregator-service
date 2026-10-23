import { errorMessage } from "./log.ts";

export interface RaceTask<N extends string, T> {
  name: N;
  run: (signal: AbortSignal) => Promise<T>;
}

export interface RaceResult<N extends string, T> {
  /** In arrival order. */
  ok: { name: N; value: T }[];
  failed: { name: N; reason: string }[];
  /** Still running when the quorum was reached; aborted, their answers never used. */
  dropped: N[];
}

/**
 * Run the tasks concurrently, each with its own time limit, and resolve once `quorum` of them have succeeded or
 * all have settled. Tasks still running then are aborted and reported as dropped: a late answer is never used.
 * A task that ignores its signal still counts as timed out when its limit passes.
 */
export function raceToQuorum<N extends string, T>(tasks: RaceTask<N, T>[], quorum: number, timeoutMs: number, signal?: AbortSignal): Promise<RaceResult<N, T>> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const result: RaceResult<N, T> = { ok: [], failed: [], dropped: [] };
  if (tasks.length === 0) return Promise.resolve(result);
  const need = Math.max(1, Math.min(quorum, tasks.length));
  const controllers = tasks.map(() => new AbortController());
  const settled = tasks.map(() => false);

  return new Promise((resolve, reject) => {
    let finished = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const cleanup = () => {
      timers.forEach(clearTimeout);
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      if (finished) return;
      finished = true;
      cleanup();
      controllers.forEach((ctrl, i) => { if (!settled[i]) ctrl.abort(signal!.reason); });
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    const finish = () => {
      finished = true;
      cleanup();
      tasks.forEach((t, i) => {
        if (settled[i]) return;
        result.dropped.push(t.name);
        controllers[i]!.abort(new Error("dropped after quorum"));
      });
      resolve(result);
    };

    tasks.forEach((task, i) => {
      if (finished) return;
      const ctrl = controllers[i]!;
      const timer = setTimeout(() => ctrl.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
      timers.push(timer);
      const aborted = new Promise<never>((_, reject) => ctrl.signal.addEventListener("abort", () => reject(ctrl.signal.reason), { once: true }));
      // Settled, recorded and checked against the quorum in one step, so an answer arriving in the same turn as
      // the quorum is reported once (as dropped), never as both a result and dropped.
      const settle = (record: () => void) => {
        clearTimeout(timer);
        if (finished) return;
        settled[i] = true;
        record();
        if (result.ok.length >= need || settled.every(Boolean)) finish();
      };
      let running: Promise<T>;
      try { running = task.run(ctrl.signal); } catch (err) { running = Promise.reject(err); }
      Promise.race([running, aborted]).then(
        (value) => settle(() => result.ok.push({ name: task.name, value })),
        (err) => settle(() => result.failed.push({ name: task.name, reason: errorMessage(err) })),
      );
    });
  });
}

/** `promise`'s value, or `fallback` if `ms` pass first; the timer is cleared either way. */
export async function within<T, F>(promise: Promise<T>, ms: number, fallback: F, signal?: AbortSignal): Promise<T | F> {
  if (signal?.aborted) {
    void promise.catch(() => {}); // A cancelled caller still consumes a late rejection from shared work.
    throw signal.reason;
  }
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  try {
    const waits: Promise<T | F>[] = [promise, new Promise<F>((resolve) => (timer = setTimeout(resolve, ms, fallback)))];
    if (signal) waits.push(new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    }));
    return await Promise.race(waits);
  } finally {
    clearTimeout(timer);
    if (abort) signal!.removeEventListener("abort", abort);
  }
}
