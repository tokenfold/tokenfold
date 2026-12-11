import { TokenfoldError } from './error.ts';
import { requireInteger } from './options.ts';

/** Time as a dependency, so code that waits or measures can be tested without real delays. */
export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /** Resolves after `ms` milliseconds. Rejects with the signal's reason if it aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const MAX_TIMER_MS = 2_147_483_647;

/** The real clock: `Date.now()` and `setTimeout`. */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    checkDelay(ms);
    const started = performance.now();
    let remaining = ms;
    do {
      signal?.throwIfAborted();
      const delay = Math.min(MAX_TIMER_MS, Math.ceil(remaining));
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(resolve, delay);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      await promise;
      signal?.removeEventListener('abort', onAbort);
      remaining = ms - (performance.now() - started);
    } while (remaining > 0);
  }
}

interface Sleeper {
  readonly at: number;
  readonly remainder: number;
  readonly resolve: () => void;
}

/** A clock that only moves when `advance` is called. For tests. */
export class ManualClock implements Clock {
  readonly maxPending: number;
  #now: number;
  readonly #sleepers = new Set<Sleeper>();

  constructor(start = 0, options: { maxPending?: number } = {}) {
    this.maxPending = requireInteger(options.maxPending ?? 10_000, 'maxPending');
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
    const at = this.#now + ms;
    if (!Number.isFinite(at))
      return Promise.reject(new RangeError('The sleep deadline must be finite.'));
    if (at === this.#now)
      return Promise.reject(new RangeError('The delay is below the clock precision.'));
    // FastTwoSum recovers the part of the deadline lost to rounding.
    const remainder = Math.abs(this.#now) >= ms ? ms - (at - this.#now) : this.#now - (at - ms);
    if (at === Number.MAX_VALUE && remainder > 0)
      return Promise.reject(new RangeError('The sleep deadline exceeds the clock range.'));
    if (this.#sleepers.size >= this.maxPending)
      return Promise.reject(
        new TokenfoldError('queue_full', 'Too many manual clock sleeps are pending.'),
      );
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const sleeper: Sleeper = {
      at,
      remainder,
      resolve: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    const onAbort = (): void => {
      this.#sleepers.delete(sleeper);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    this.#sleepers.add(sleeper);
    return promise;
  }

  /** Moves time forward and wakes every sleeper whose time has come, earliest first. */
  advance(ms: number): void {
    checkDelay(ms);
    const next = this.#now + ms;
    if (!Number.isFinite(next)) throw new RangeError('The advanced clock time must be finite.');
    if (ms > 0 && next === this.#now)
      throw new RangeError('The advance is below the clock precision.');
    this.#now = next;
    const due = [...this.#sleepers]
      .filter((s) => s.at < next || (s.at === next && s.remainder <= 0))
      .sort((a, b) => a.at - b.at || a.remainder - b.remainder);
    for (const sleeper of due) {
      this.#sleepers.delete(sleeper);
      sleeper.resolve();
    }
  }

  /** How many sleeps are waiting. */
  get pending(): number {
    return this.#sleepers.size;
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
