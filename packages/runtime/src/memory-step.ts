import {
  type Clock,
  copyJson,
  isJsonObject,
  type Json,
  raceAbort,
  requireString,
  SystemClock,
  TokenfoldError,
} from '@tokenfold/util';
import {
  checkedStepOptions,
  checkTimeout,
  type DurableStep,
  requireSignal,
  type StepContext,
  type StepOptions,
  type StepRunOptions,
  type WaitForEventOptions,
} from './durable-step.ts';
import { integerOptions } from './options.ts';
import { TransientStepError } from './transient-step-error.ts';

export interface MemoryStepOptions {
  /** Recorded results to replay, as `snapshot()` returned them. */
  readonly completed?: Readonly<Record<string, Json>>;
  readonly clock?: Clock;
  /** Most steps one run records or runs at once. Defaults to 10,000. */
  readonly maxSteps?: number;
  /** Maximum canonical JSON bytes per restored value, result or event. Defaults to 16 MiB. */
  readonly maxRecordBytes?: number;
  /** Most events queued before a step waits for them. Defaults to 10,000. */
  readonly maxQueuedEvents?: number;
}

/**
 * Steps in memory. `snapshot()` returns the recorded results, and a new `MemoryStep` built from it
 * replays them, which is how tests simulate a crash and restart. `close()` stops every pending
 * timer, retry and wait.
 */
export class MemoryStep implements DurableStep {
  readonly #completed = new Map<string, Json>();
  readonly #pending = new Map<string, Promise<Json>>();
  readonly #clock: Clock;
  readonly #events = new Map<string, Json[]>();
  readonly #waiters = new Map<string, ((payload: Json) => void)[]>();
  readonly #maxSteps: number;
  readonly #maxRecordBytes: number;
  readonly #maxQueuedEvents: number;
  #queuedEvents = 0;
  readonly #runs = new Map<string, number>();
  readonly #closed = new AbortController();

  constructor(options: MemoryStepOptions = {}) {
    this.#clock = options.clock ?? new SystemClock();
    const limit = integerOptions(options);
    this.#maxSteps = limit('maxSteps', 10_000);
    this.#maxRecordBytes = limit('maxRecordBytes', 16 * 1024 * 1024);
    this.#maxQueuedEvents = limit('maxQueuedEvents', 10_000);
    const { completed = {} } = options;
    if (
      !isJsonObject(completed) ||
      Object.getPrototypeOf(Object.getPrototypeOf(completed) ?? Object.prototype) !== null
    )
      throw new TypeError('completed must be a plain object.');
    const names = Object.keys(completed);
    if (names.length > this.#maxSteps) throw new RangeError('completed exceeds maxSteps.');
    for (const name of names) {
      requireString(name, 'name', { maxLength: 256 });
      this.#completed.set(name, this.#copyRecord(completed[name]!));
    }
  }

  /** Recorded results by step name. */
  snapshot(): Record<string, Json> {
    return structuredClone(Object.fromEntries(this.#completed));
  }

  /** Attempt count for a retained name. At most maxSteps names are kept for diagnostics. */
  runs(name: string): number {
    return this.#runs.get(name) ?? 0;
  }

  async do<T extends Json>(
    name: string,
    fn: (ctx: StepContext) => Promise<T>,
    options: StepRunOptions,
  ): Promise<T> {
    requireString(name, 'name', { maxLength: 256 });
    const signal = requireSignal(options?.signal, 'options.signal');
    signal.throwIfAborted();
    this.#closed.signal.throwIfAborted();
    const recorded = this.#completed.get(name);
    if (recorded !== undefined) return structuredClone(recorded) as T;
    const active = this.#pending.get(name);
    if (active !== undefined) return structuredClone(await raceAbort(active, signal)) as T;
    if (this.#completed.size + this.#pending.size >= this.#maxSteps)
      throw new TokenfoldError('too_many_steps', `A run holds at most ${this.#maxSteps} steps.`);
    const { signal: _signal, ...rest } = options;
    const checked = checkedStepOptions(rest);
    const { promise, resolve, reject } = Promise.withResolvers<Json>();
    promise.catch(() => undefined);
    this.#pending.set(name, promise);
    // Cancelling aborts the callback's signal and stops retries; the caller rejects once the
    // callback settles, so the name stays reserved while the callback still runs. Closing rejects
    // at once.
    const stop = AbortSignal.any([signal, this.#closed.signal]);
    const closed = this.#closed.signal;
    const onClose = (): void => reject(closed.reason);
    closed.addEventListener('abort', onClose, { once: true });
    this.#run(name, fn, checked, stop, reject).then(
      (value) => {
        closed.removeEventListener('abort', onClose);
        this.#completed.set(name, value);
        this.#pending.delete(name);
        resolve(value);
      },
      (error: unknown) => {
        closed.removeEventListener('abort', onClose);
        this.#pending.delete(name);
        reject(error);
      },
    );
    return structuredClone(await promise) as T;
  }

  async #run<T extends Json>(
    name: string,
    fn: (ctx: StepContext) => Promise<T>,
    options: StepOptions,
    stop: AbortSignal,
    onTimeout: (error: unknown) => void,
  ): Promise<Json> {
    const { retries, timeoutMs } = options;
    const { limit = 0, delayMs = 0, backoff } = retries ?? {};
    let base = delayMs;
    for (let attempt = 1; ; attempt++) {
      stop.throwIfAborted();
      const runs = this.#runs.get(name) ?? 0;
      if (runs === 0 && this.#runs.size >= this.#maxSteps)
        this.#runs.delete(this.#runs.keys().next().value!);
      this.#runs.set(name, runs + 1);
      const expiry = new AbortController();
      const signal = AbortSignal.any([stop, expiry.signal]);
      let timedOut = false;
      const cancelTimeout =
        timeoutMs === undefined
          ? undefined
          : startTimeout(this.#clock, timeoutMs, stop, (error) => {
              timedOut = true;
              expiry.abort(error);
              onTimeout(error);
            });
      let value: Json;
      try {
        value = await fn({ attempt, signal });
      } catch (error) {
        cancelTimeout?.();
        if (timedOut || stop.aborted || attempt > limit) throw error;
        const hint = error instanceof TransientStepError ? error.retryAfterMs : undefined;
        const delay = Math.max(base, hint ?? 0);
        if (backoff === 'exponential') base = Math.min(base * 2, Number.MAX_VALUE);
        if (backoff === 'linear') base = delayMs * (attempt + 1);
        await raceAbort(this.#clock.sleep(delay, stop), stop);
        continue;
      }
      cancelTimeout?.();
      return this.#copyRecord(value ?? null);
    }
  }

  async sleepUntil(name: string, at: number, signal: AbortSignal): Promise<void> {
    await this.do(
      name,
      async ({ signal: active }) => {
        if (!Number.isFinite(at)) throw new RangeError('Expected a finite timestamp.');
        const wait = at - this.#clock.now();
        if (wait > 0) await raceAbort(this.#clock.sleep(wait, active), active);
        return null;
      },
      { signal },
    );
  }

  async waitForEvent<T extends Json>(name: string, options: WaitForEventOptions): Promise<T> {
    const signal = requireSignal(options?.signal, 'options.signal');
    return this.do(
      name,
      ({ signal: active }) => {
        const type = requireString(options.type, 'type', { maxLength: 256 });
        const timeoutMs = checkTimeout(options.timeoutMs);
        const queued = this.#events.get(type);
        if (queued?.length) {
          const value = queued.shift() as T;
          this.#queuedEvents--;
          if (queued.length === 0) this.#events.delete(type);
          return Promise.resolve(value);
        }
        const { promise, resolve, reject } = Promise.withResolvers<Json>();
        const list = this.#waiters.get(type) ?? [];
        list.push(resolve);
        this.#waiters.set(type, list);
        const fail = (error: unknown): void => {
          const index = list.indexOf(resolve);
          if (index >= 0) list.splice(index, 1);
          if (list.length === 0 && this.#waiters.get(type) === list) this.#waiters.delete(type);
          reject(error);
        };
        const onAbort = (): void => fail(active.reason);
        if (active.aborted) onAbort();
        else active.addEventListener('abort', onAbort, { once: true });
        try {
          const cancelTimeout = startTimeout(this.#clock, timeoutMs, active, fail);
          return promise.finally(() => {
            cancelTimeout();
            active.removeEventListener('abort', onAbort);
          }) as Promise<T>;
        } catch (error) {
          fail(error);
          return promise as Promise<T>;
        }
      },
      { signal },
    );
  }

  /** Delivers an event to the first waiting step of its type, or queues it for the next one. */
  send(type: string, payload: Json): void {
    this.#closed.signal.throwIfAborted();
    requireString(type, 'type', { maxLength: 256 });
    const value = this.#copyRecord(payload);
    this.#closed.signal.throwIfAborted();
    const waiters = this.#waiters.get(type);
    if (waiters?.length) {
      waiters.shift()!(value);
      if (waiters.length === 0) this.#waiters.delete(type);
      return;
    }
    if (this.#queuedEvents >= this.#maxQueuedEvents)
      throw new TokenfoldError(
        'event_queue_full',
        `A run holds at most ${this.#maxQueuedEvents} queued events.`,
      );
    const queue = this.#events.get(type) ?? [];
    queue.push(value);
    this.#events.set(type, queue);
    this.#queuedEvents++;
  }

  /**
   * Stops every pending timeout, retry delay, sleep and event wait, and rejects their callers with
   * a `step_closed` error. Recorded results stay readable through `snapshot()`. Idempotent.
   */
  close(): void {
    if (this.#closed.signal.aborted) return;
    this.#closed.abort(new TokenfoldError('step_closed', 'The step was closed.'));
    this.#events.clear();
    this.#queuedEvents = 0;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  #copyRecord(value: Json): Json {
    return copyJson(value, { maxBytes: this.#maxRecordBytes });
  }
}

function startTimeout(
  clock: Clock,
  ms: number,
  stop: AbortSignal,
  reject: (error: unknown) => void,
): () => void {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, stop]);
  void clock.sleep(ms, signal).then(
    () => {
      if (!signal.aborted)
        reject(new TokenfoldError('step_timeout', `Step took longer than ${ms} ms.`));
    },
    (error: unknown) => {
      if (!signal.aborted) reject(error);
    },
  );
  return () => controller.abort();
}
