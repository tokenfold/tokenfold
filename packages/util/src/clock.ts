/** Time as a dependency, so code that waits or measures can be tested without real delays. */
export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /** Resolves after `ms` milliseconds. Rejects with the signal's reason if it aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The real clock: `Date.now()` and `setTimeout`. */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    const refused = refuse(ms, signal);
    if (refused) return refused;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    return promise;
  }
}

interface Sleeper {
  readonly at: number;
  readonly resolve: () => void;
}

/** A clock that only moves when `advance` is called. For tests. */
export class ManualClock implements Clock {
  #now: number;
  #sleepers: Sleeper[] = [];

  constructor(start = 0) {
    if (!Number.isFinite(start)) throw new RangeError('start must be a finite number.');
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    const refused = refuse(ms, signal);
    if (refused) return refused;
    if (ms === 0) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const sleeper: Sleeper = {
      at: this.#now + ms,
      resolve: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    const onAbort = (): void => {
      this.#sleepers = this.#sleepers.filter((s) => s !== sleeper);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    this.#sleepers.push(sleeper);
    return promise;
  }

  /** Moves time forward and wakes every sleeper whose time has come, earliest first. */
  advance(ms: number): void {
    checkDelay(ms);
    this.#now += ms;
    const due = this.#sleepers.filter((s) => s.at <= this.#now).sort((a, b) => a.at - b.at);
    this.#sleepers = this.#sleepers.filter((s) => s.at > this.#now);
    for (const sleeper of due) sleeper.resolve();
  }

  /** How many sleeps are waiting. */
  get pending(): number {
    return this.#sleepers.length;
  }
}

/** A rejected promise when a sleep cannot start, so `sleep` always rejects instead of throwing. */
function refuse(ms: number, signal: AbortSignal | undefined): Promise<never> | undefined {
  try {
    checkDelay(ms);
  } catch (error) {
    return Promise.reject(error);
  }
  if (signal?.aborted) return Promise.reject(signal.reason);
  return undefined;
}

function checkDelay(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError('ms must be a non-negative number.');
}
