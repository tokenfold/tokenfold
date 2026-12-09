import { type Clock, requireInteger, SystemClock } from '@tokenfold/util';
import { ModelTimeoutError, ProviderError } from './errors.ts';
import type { Model, ModelEvent, ModelInfo, ModelRequest } from './types.ts';

/**
 * Starts a stream and waits for its first event. Errors before the first event are thrown from
 * here, so a decorator can still retry or fall back; once an event exists, the stream is committed.
 */
async function firstEvent(
  model: Model,
  request: ModelRequest,
): Promise<{ first: IteratorResult<ModelEvent>; rest: AsyncIterator<ModelEvent> }> {
  request.signal.throwIfAborted();
  const rest = model.stream(request)[Symbol.asyncIterator]();
  try {
    return { first: await raceAbort(rest.next(), request.signal), rest };
  } catch (error) {
    await raceAbort(closeIterator(rest), request.signal);
    throw error;
  }
}

async function* resume(
  first: IteratorResult<ModelEvent>,
  rest: AsyncIterator<ModelEvent>,
  signal: AbortSignal,
): AsyncGenerator<ModelEvent> {
  let next = first;
  try {
    signal.throwIfAborted();
    while (!next.done) {
      yield next.value;
      signal.throwIfAborted();
      next = await raceAbort(rest.next(), signal);
      signal.throwIfAborted();
    }
  } finally {
    if (!next.done) await raceAbort(closeIterator(rest), signal);
  }
}

async function closeIterator(iterator: AsyncIterator<ModelEvent>): Promise<void> {
  try {
    await iterator.return?.();
  } catch {
    // Cleanup must preserve the stream outcome.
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
      let started: Awaited<ReturnType<typeof firstEvent>>;
      try {
        started = await firstEvent(this.#inner, request);
      } catch (error) {
        request.signal.throwIfAborted();
        if (!(error instanceof ProviderError) || !error.retryable || attempt >= this.maxRetries) {
          throw error;
        }
        await this.#clock.sleep(this.#delay(attempt, error), request.signal);
        continue;
      }
      yield* resume(started.first, started.rest, request.signal);
      return;
    }
  }

  #delay(attempt: number, error: ProviderError): number {
    if (error.retryAfterMs !== undefined) return Math.min(error.retryAfterMs, this.maxDelayMs);
    const backoff = Math.min(this.baseDelayMs * 2 ** attempt, this.maxDelayMs);
    return Math.round(backoff * (0.5 + this.#random() / 2));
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
    let timer: AbortController | undefined;
    let timeout: ModelTimeoutError | undefined;
    const arm = (which: 'first_event' | 'idle', ms: number | undefined): void => {
      if (ms === undefined) return;
      const deadline = new AbortController();
      timer = deadline;
      void this.#clock.sleep(ms, deadline.signal).then(
        () => {
          if (deadline.signal.aborted) return;
          timeout = new ModelTimeoutError(this.provider, which, ms);
          controller.abort(timeout);
        },
        (error: unknown) => {
          if (!deadline.signal.aborted) controller.abort(error);
        },
      );
    };
    const iterator = this.#inner.stream({ ...request, signal })[Symbol.asyncIterator]();
    let completed = false;
    try {
      arm('first_event', this.firstEventMs);
      while (true) {
        signal.throwIfAborted();
        const next = await raceAbort(iterator.next(), signal);
        timer?.abort();
        signal.throwIfAborted();
        if (next.done) {
          completed = true;
          return;
        }
        yield next.value;
        signal.throwIfAborted();
        arm('idle', this.idleMs);
      }
    } catch (error) {
      if (timeout !== undefined && !request.signal.aborted) throw timeout;
      throw error;
    } finally {
      timer?.abort();
      if (!completed) {
        const wasAborted = signal.aborted;
        controller.abort();
        const cleanup = closeIterator(iterator);
        if (!wasAborted) await cleanup;
      }
    }
  }
}

/** Resolves with `promise`, or rejects with the signal's reason if it aborts first. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // The inner promise may still reject later; it is abandoned, so mark it handled.
    promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([promise, aborted]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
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
      let started: Awaited<ReturnType<typeof firstEvent>>;
      try {
        started = await firstEvent(model, request);
      } catch (error) {
        request.signal.throwIfAborted();
        lastError = error;
        continue;
      }
      yield* resume(started.first, started.rest, request.signal);
      return;
    }
    throw lastError;
  }
}
