import { TokenfoldError } from './error.ts';

export interface SemaphoreOptions {
  /** How many tasks may run at once. */
  limit: number;
  /** How many tasks may wait for a slot before `run` rejects with `queue_full`. Defaults to 10,000. */
  maxWaiting?: number;
}

interface Waiter {
  readonly start: () => void;
}

/** Limits how many async tasks run at once. Waiting tasks start in the order they arrived. */
export class Semaphore {
  readonly limit: number;
  readonly maxWaiting: number;
  #running = 0;
  #waiting: Waiter[] = [];

  constructor(options: SemaphoreOptions) {
    const { limit, maxWaiting = 10_000 } = options;
    if (!Number.isInteger(limit) || limit < 1)
      throw new RangeError('limit must be an integer of at least 1.');
    if (!Number.isInteger(maxWaiting) || maxWaiting < 0) {
      throw new RangeError('maxWaiting must be a non-negative integer.');
    }
    this.limit = limit;
    this.maxWaiting = maxWaiting;
  }

  /** Tasks running now. */
  get running(): number {
    return this.#running;
  }

  /** Tasks waiting for a slot. */
  get waiting(): number {
    return this.#waiting.length;
  }

  /**
   * Runs `task` once a slot is free. If the signal aborts while the task is still waiting, it
   * never starts and the promise rejects with the signal's reason. Aborting a task that has
   * started is up to the task.
   */
  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.#running >= this.limit) await this.#wait(signal);
    else this.#running++;
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      this.#release();
    }
  }

  /** Runs `fn` over every item with at most `limit` running at once. Results keep input order. */
  map<T, R>(
    items: Iterable<T>,
    fn: (item: T, index: number) => Promise<R>,
    signal?: AbortSignal,
  ): Promise<R[]> {
    return Promise.all(this.#mapTasks(items, fn, signal));
  }

  *#mapTasks<T, R>(
    items: Iterable<T>,
    fn: (item: T, index: number) => Promise<R>,
    signal?: AbortSignal,
  ): Generator<Promise<R>> {
    signal?.throwIfAborted();
    let index = 0;
    for (const item of items) {
      const position = index++;
      signal?.throwIfAborted();
      this.#checkCapacity();
      yield this.run(() => fn(item, position), signal);
      signal?.throwIfAborted();
    }
  }

  #checkCapacity(): void {
    if (this.#running >= this.limit && this.#waiting.length >= this.maxWaiting) {
      throw new TokenfoldError('queue_full', `More than ${this.maxWaiting} tasks are waiting.`);
    }
  }

  #wait(signal: AbortSignal | undefined): Promise<void> {
    this.#checkCapacity();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const waiter: Waiter = {
      start: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    const onAbort = (): void => {
      this.#waiting = this.#waiting.filter((w) => w !== waiter);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    this.#waiting.push(waiter);
    return promise;
  }

  #release(): void {
    const next = this.#waiting.shift();
    if (next) next.start();
    else this.#running--;
  }
}
