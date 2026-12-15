import { type Clock, raceAbort, requireInteger, SystemClock } from '@tokenfold/util';
import { ProviderError } from '../errors/provider-error.ts';
import type { Model, ModelEvent, ModelInfo, ModelRequest } from '../types.ts';
import { attemptEvents, requireSignal } from './attempt-events.ts';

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
    requireSignal(request);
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
