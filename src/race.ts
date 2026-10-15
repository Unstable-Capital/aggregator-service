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
export function raceToQuorum<N extends string, T>(tasks: RaceTask<N, T>[], quorum: number, timeoutMs: number): Promise<RaceResult<N, T>> {
  const result: RaceResult<N, T> = { ok: [], failed: [], dropped: [] };
  if (tasks.length === 0) return Promise.resolve(result);
  const need = Math.max(1, Math.min(quorum, tasks.length));
  const controllers = tasks.map(() => new AbortController());
  const settled = tasks.map(() => false);

  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      finished = true;
      tasks.forEach((t, i) => {
        if (settled[i]) return;
        result.dropped.push(t.name);
        controllers[i]!.abort(new Error("dropped after quorum"));
      });
      resolve(result);
    };

    tasks.forEach((task, i) => {
      const ctrl = controllers[i]!;
      const timer = setTimeout(() => ctrl.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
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
      Promise.race([task.run(ctrl.signal), aborted]).then(
        (value) => settle(() => result.ok.push({ name: task.name, value })),
        (err) => settle(() => result.failed.push({ name: task.name, reason: errorMessage(err) })),
      );
    });
  });
}

/** `promise`'s value, or `fallback` if `ms` pass first; the timer is cleared either way. */
export async function within<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<F>((resolve) => (timer = setTimeout(resolve, ms, fallback)))]);
  } finally {
    clearTimeout(timer);
  }
}
