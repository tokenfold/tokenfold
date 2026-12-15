import { type Clock, raceAbort, requireInteger, SystemClock } from '@tokenfold/util';
import { ModelTimeoutError } from '../errors/model-timeout-error.ts';
import { closeIterator } from '../stream-iterator.ts';
import type { Model, ModelEvent, ModelInfo, ModelRequest } from '../types.ts';
import { incomplete, requireSignal } from './attempt-events.ts';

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
    requireSignal(request);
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
