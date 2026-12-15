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
  readonly maxPending: number;
  readonly #lifetime = new AbortController();
  #pending = 0;

  constructor(options: { maxPending?: number } = {}) {
    this.maxPending = requireInteger(options.maxPending ?? 10_000, 'maxPending');
  }

  now(): number {
    return Date.now();
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    checkDelay(ms);
    signal?.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    if (this.#pending >= this.maxPending)
      throw new TokenfoldError('queue_full', 'Too many real clock sleeps are pending.');
    const active = signal
      ? AbortSignal.any([signal, this.#lifetime.signal])
      : this.#lifetime.signal;
    this.#pending++;
    try {
      const started = performance.now();
      let remaining = ms;
      do {
        active.throwIfAborted();
        const delay = Math.min(MAX_TIMER_MS, Math.ceil(remaining));
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, delay);
        const onAbort = (): void => {
          clearTimeout(timer);
          reject(active.reason);
        };
        active.addEventListener('abort', onAbort, { once: true });
        await promise;
        active.removeEventListener('abort', onAbort);
        remaining = ms - (performance.now() - started);
      } while (remaining > 0);
      active.throwIfAborted();
    } finally {
      this.#pending--;
    }
  }

  close(): void {
    this.#lifetime.abort(new TokenfoldError('closed', 'The system clock is closed.'));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}

export function checkDelay(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError('ms must be a non-negative number.');
}
