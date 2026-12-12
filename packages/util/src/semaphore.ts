import { TokenfoldError } from './error.ts';

export interface SemaphoreOptions {
  /** How many tasks may run at once. */
  limit: number;
  /** How many tasks may wait for a slot before `run` rejects with `queue_full`. Defaults to 10,000. */
  maxWaiting?: number;
}

/** Limits how many async tasks run at once. Waiting tasks start in the order they arrived. */
export class Semaphore {
  readonly limit: number;
  readonly maxWaiting: number;
  #running = 0;
  readonly #waiting = new Map<() => void, (reason: unknown) => void>();
  #closed = false;

  constructor(options: SemaphoreOptions) {
    const { limit, maxWaiting = 10_000 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('limit must be a positive safe integer.');
    if (!Number.isSafeInteger(maxWaiting) || maxWaiting < 0)
      throw new RangeError('maxWaiting must be a non-negative safe integer.');
    this.limit = limit;
    this.maxWaiting = maxWaiting;
  }

  /** Tasks running now. */
  get running(): number {
    return this.#running;
  }

  /** Tasks waiting for a slot. */
  get waiting(): number {
    return this.#waiting.size;
  }

  /**
   * Runs `task` once a slot is free. If the signal aborts while the task is still waiting, it
   * never starts and the promise rejects with the signal's reason. Aborting a task that has
   * started is up to the task.
   */
  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    this.#checkOpen();
    if (this.#running >= this.limit) await this.#wait(signal);
    else this.#running++;
    try {
      signal?.throwIfAborted();
      this.#checkOpen();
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
    this.#checkOpen();
    let index = 0;
    for (const item of items) {
      const position = index++;
      signal?.throwIfAborted();
      this.#checkCapacity();
      yield this.run(() => fn(item, position), signal);
      signal?.throwIfAborted();
      this.#checkOpen();
    }
  }

  #checkOpen(): void {
    if (this.#closed) throw new TokenfoldError('closed', 'The semaphore is closed.');
  }

  close(): void {
    this.#closed = true;
    const reason = new TokenfoldError('closed', 'The semaphore is closed.');
    for (const reject of this.#waiting.values()) reject(reason);
    this.#waiting.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  #checkCapacity(): void {
    if (this.#running >= this.limit && this.#waiting.size >= this.maxWaiting) {
      throw new TokenfoldError('queue_full', `More than ${this.maxWaiting} tasks are waiting.`);
    }
  }

  async #wait(signal: AbortSignal | undefined): Promise<void> {
    this.#checkCapacity();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onAbort = (): void => {
      this.#waiting.delete(resolve);
      reject(signal?.reason);
    };
    this.#waiting.set(resolve, reject);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await promise;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  #release(): void {
    const next = this.#waiting.keys().next();
    if (next.done) this.#running--;
    else {
      this.#waiting.delete(next.value);
      next.value();
    }
  }
}
