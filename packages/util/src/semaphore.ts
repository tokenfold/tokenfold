import { TokenfoldError } from './error.ts';
import { requireInteger } from './options.ts';

export interface SemaphoreOptions {
  /** How many tasks may run at once. */
  limit: number;
  /** How many tasks may wait for a slot before `run` rejects with `queue_full`. Defaults to 10,000. */
  maxWaiting?: number;
  /** Most results collected by one map. Defaults to 100,000. */
  maxMapItems?: number;
}

/** Limits how many async tasks run at once. Waiting tasks start in the order they arrived. */
export class Semaphore {
  readonly limit: number;
  readonly maxWaiting: number;
  readonly maxMapItems: number;
  #running = 0;
  readonly #waiting = new Map<() => void, (reason: unknown) => void>();
  #closed = false;

  constructor(options: SemaphoreOptions) {
    const { limit, maxWaiting = 10_000 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('limit must be a positive safe integer.');
    if (!Number.isSafeInteger(maxWaiting) || maxWaiting < 0)
      throw new RangeError('maxWaiting must be a non-negative safe integer.');
    this.maxMapItems = requireInteger(options.maxMapItems ?? 100_000, 'maxMapItems');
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

  /**
   * Runs `fn` over every item with at most `limit` running at once. Results keep input order.
   * Items are pulled from the iterable only as workers free up, so `map` never waits on more than
   * `limit` slots and cannot fill the waiting queue. The first failure, or an abort, rejects the
   * promise at once and stops pulling items; tasks already started keep running, since aborting
   * them is up to the task.
   */
  map<T, R>(
    items: Iterable<T>,
    fn: (item: T, index: number) => Promise<R>,
    signal?: AbortSignal,
  ): Promise<R[]> {
    try {
      signal?.throwIfAborted();
      this.#checkOpen();
    } catch (error) {
      return Promise.reject(error);
    }
    const { promise, resolve, reject } = Promise.withResolvers<R[]>();
    const results: R[] = [];
    let iterator: Iterator<T> | undefined;
    let index = 0;
    let workers = 0;
    let exhausted = false;
    let settled = false;
    const onAbort = (): void => fail(signal?.reason);
    const finish = (): void => {
      settled = true;
      exhausted = true;
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      finish();
      try {
        iterator?.return?.();
      } catch {
        // The first failure is the one reported.
      }
      reject(error);
    };
    const work = async (): Promise<void> => {
      while (!exhausted) {
        signal?.throwIfAborted();
        this.#checkOpen();
        iterator ??= items[Symbol.iterator]();
        const next = iterator.next();
        if (next.done) {
          exhausted = true;
          return;
        }
        if (index >= this.maxMapItems) {
          fail(new TokenfoldError('map_limit', 'The input exceeds maxMapItems.'));
          return;
        }
        const position = index++;
        // Grow the pool one worker per pulled item, up to the limit.
        if (workers < this.limit) spawn();
        results[position] = await this.run(() => fn(next.value, position), signal);
      }
    };
    const spawn = (): void => {
      workers++;
      Promise.resolve()
        .then(work)
        .then(() => {
          workers--;
          if (workers === 0 && !settled) {
            finish();
            resolve(results);
          }
        }, fail);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    spawn();
    return promise;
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
