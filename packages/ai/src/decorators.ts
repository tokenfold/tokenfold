import { type Clock, raceAbort, requireInteger, SystemClock } from '@tokenfold/util';
import { ModelTimeoutError, ProviderError } from './errors.ts';
import { closeIterator } from './stream-iterator.ts';
import type { Model, ModelEvent, ModelInfo, ModelRequest } from './types.ts';

function incomplete(provider: string): ProviderError {
  return new ProviderError(
    provider,
    'incomplete',
    'The provider stream ended before its final reply.',
    {
      retryable: true,
    },
  );
}

/** Each attempt owns the signal sent to the provider, including during iterator cleanup. */
async function* attemptEvents(model: Model, request: ModelRequest): AsyncGenerator<ModelEvent> {
  request.signal.throwIfAborted();
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, request.signal]);
  let iterator: AsyncIterator<ModelEvent> | undefined;
  let finished = false;
  try {
    iterator = model.stream({ ...request, signal })[Symbol.asyncIterator]();
    while (true) {
      signal.throwIfAborted();
      const next = await raceAbort(iterator.next(), signal);
      signal.throwIfAborted();
      if (next.done) {
        finished = true;
        throw incomplete(model.provider);
      }
      if (next.value.type === 'done') {
        yield next.value;
        return;
      }
      yield next.value;
    }
  } finally {
    lifetime.abort();
    if (iterator && !finished) await raceAbort(closeIterator(iterator), request.signal);
  }
}

export interface RetryOptions {
  /** Retries after the first attempt. Defaults to 3. */
  maxRetries?: number;
  /** First backoff delay. Doubles each retry, with jitter. Defaults to 500 ms. */
  baseDelayMs?: number;
  /** Longest delay, including a provider's `Retry-After`. Defaults to 30 s. */
  maxDelayMs?: number;
  clock?: Clock;
  /** Returns a number in [0, 1) for jitter. Defaults to `Math.random`. */
  random?: () => number;
}

/**
 * Retries a retryable `ProviderError` that happens before the first event. Once anything has
 * streamed, the reply is committed and an error passes through, so a retry never repeats output
 * the caller has already shown. Honors a provider's `Retry-After`, capped at `maxDelayMs`.
 */
export class RetryingModel implements Model {
  readonly id: string;
  readonly provider: string;
  readonly info: ModelInfo;
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly #inner: Model;
  readonly #clock: Clock;
  readonly #random: () => number;

  constructor(inner: Model, options: RetryOptions = {}) {
    this.#inner = inner;
    this.id = inner.id;
    this.provider = inner.provider;
    this.info = inner.info;
    this.maxRetries = requireInteger(options.maxRetries ?? 3, 'maxRetries', { max: 20 });
    this.baseDelayMs = requireInteger(options.baseDelayMs ?? 500, 'baseDelayMs');
    this.maxDelayMs = requireInteger(options.maxDelayMs ?? 30_000, 'maxDelayMs');
    this.#clock = options.clock ?? new SystemClock();
    this.#random = options.random ?? Math.random;
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    for (let attempt = 0; ; attempt++) {
      let committed = false;
      try {
        for await (const event of attemptEvents(this.#inner, request)) {
          request.signal.throwIfAborted();
          committed = true;
          yield event;
        }
        return;
      } catch (error) {
        request.signal.throwIfAborted();
        if (
          committed ||
          !(error instanceof ProviderError) ||
          !error.retryable ||
          attempt >= this.maxRetries
        ) {
          throw error;
        }
        await raceAbort(
          this.#clock.sleep(this.#delay(attempt, error), request.signal),
          request.signal,
        );
      }
    }
  }

  #delay(attempt: number, error: ProviderError): number {
    if (error.retryAfterMs !== undefined) return Math.min(error.retryAfterMs, this.maxDelayMs);
    const backoff = Math.min(this.baseDelayMs * 2 ** attempt, this.maxDelayMs);
    try {
      const jitter = this.#random();
      if (Number.isFinite(jitter) && jitter >= 0 && jitter < 1)
        return Math.round(backoff * (0.5 + jitter / 2));
    } catch {
      // A jitter source is optional to the retry.
    }
    return backoff;
  }
}

export interface TimeoutOptions {
  readonly clock?: Clock;
  /** Longest wait for the first event. */
  firstEventMs?: number;
  /** Longest wait for the next provider event after the first. Time spent consuming an event is excluded. */
  idleMs?: number;
}

/**
 * Gives up on a reply that does not start in `firstEventMs` or goes quiet for `idleMs`, aborting the
 * underlying request and throwing a retryable `ModelTimeoutError`. Wrap it in `RetryingModel` to
 * retry a reply that never started.
 */
export class TimeoutModel implements Model {
  readonly id: string;
  readonly provider: string;
  readonly info: ModelInfo;
  readonly #clock: Clock;
  readonly firstEventMs: number | undefined;
  readonly idleMs: number | undefined;
  readonly #inner: Model;

  constructor(inner: Model, options: TimeoutOptions) {
    this.#inner = inner;
    this.id = inner.id;
    this.provider = inner.provider;
    this.info = inner.info;
    this.#clock = options.clock ?? new SystemClock();
    if (options.firstEventMs === undefined && options.idleMs === undefined) {
      throw new TypeError('Set firstEventMs, idleMs or both.');
    }
    this.firstEventMs =
      options.firstEventMs === undefined
        ? undefined
        : requireInteger(options.firstEventMs, 'firstEventMs', { min: 1 });
    this.idleMs =
      options.idleMs === undefined
        ? undefined
        : requireInteger(options.idleMs, 'idleMs', { min: 1 });
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    const controller = new AbortController();
    const signal = AbortSignal.any([request.signal, controller.signal]);
    request.signal.throwIfAborted();
    let iterator: AsyncIterator<ModelEvent> | undefined;
    let completed = false;
    let which: 'first_event' | 'idle' = 'first_event';
    try {
      while (true) {
        signal.throwIfAborted();
        const ms = which === 'first_event' ? this.firstEventMs : this.idleMs;
        const timer = new AbortController();
        const started = ms === undefined ? 0 : this.#clock.now();
        const expire = (): void => {
          if (!timer.signal.aborted && ms !== undefined)
            controller.abort(new ModelTimeoutError(this.provider, which, ms));
        };
        let next: IteratorResult<ModelEvent>;
        try {
          if (ms !== undefined) {
            void this.#clock.sleep(ms, timer.signal).then(expire, (error: unknown) => {
              if (!timer.signal.aborted) controller.abort(error);
            });
          }
          iterator ??= this.#inner.stream({ ...request, signal })[Symbol.asyncIterator]();
          if (ms !== undefined && this.#clock.now() - started >= ms) expire();
          signal.throwIfAborted();
          next = await raceAbort(iterator.next(), signal);
        } finally {
          if (ms !== undefined && this.#clock.now() - started >= ms) expire();
          timer.abort();
          signal.throwIfAborted();
        }
        if (next.done) {
          completed = true;
          throw incomplete(this.provider);
        }
        if (next.value.type === 'done') {
          yield next.value;
          return;
        }
        yield next.value;
        which = 'idle';
      }
    } finally {
      const wasAborted = signal.aborted;
      controller.abort();
      if (iterator && !completed) {
        const cleanup = closeIterator(iterator);
        if (!wasAborted) await raceAbort(cleanup, request.signal);
      }
    }
  }
}

/**
 * Tries each model in order, moving to the next only when one fails before its first event. A
 * failure after streaming has started passes through. The caller's abort is never a reason to fall
 * back. When every model fails, the last error is thrown.
 */
export class FallbackModel implements Model {
  readonly id: string;
  readonly provider: string;
  readonly info: ModelInfo;
  readonly models: readonly Model[];

  constructor(models: readonly Model[]) {
    if (models.length === 0) throw new TypeError('FallbackModel needs at least one model.');
    this.models = [...models];
    const first = this.models[0]!;
    this.id = first.id;
    this.provider = first.provider;
    this.info = first.info;
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    let lastError: unknown;
    for (const model of this.models) {
      let committed = false;
      try {
        for await (const event of attemptEvents(model, request)) {
          request.signal.throwIfAborted();
          committed = true;
          yield event;
        }
        return;
      } catch (error) {
        request.signal.throwIfAborted();
        if (committed) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }
}
