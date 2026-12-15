import { isJsonObject, type Json, requireInteger, requireOneOf } from '@tokenfold/util';
import { integerOptions } from './options.ts';

/** How a step retries and how long one attempt may take. */
export interface StepOptions {
  /** Attempts after the first, and the wait between them. */
  readonly retries?: {
    readonly limit: number;
    readonly delayMs: number;
    readonly backoff?: 'constant' | 'linear' | 'exponential';
  };
  /** Longest callers wait for one attempt. */
  readonly timeoutMs?: number;
}

/** Options for one `DurableStep.do` call. */
export interface StepRunOptions extends StepOptions {
  /** Cancels the step: stops waiting, retrying and sleeping, and is passed to the callback. */
  readonly signal: AbortSignal;
}

/** What a step's callback receives. */
export interface StepContext {
  /** The attempt number, starting at 1. */
  readonly attempt: number;
  /** Aborts when the caller cancels, the attempt times out or the step is closed. */
  readonly signal: AbortSignal;
}

/** Options for `DurableStep.waitForEvent`. */
export interface WaitForEventOptions {
  readonly type: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

/**
 * Durable execution. Each step runs to completion once: its result is recorded under its name, and
 * when the surrounding work is replayed after a crash, a completed step returns its recorded result
 * instead of running again. Names must be deterministic (never derived from the time).
 *
 * Every method takes an `AbortSignal`. Cancelling aborts the callback's `ctx.signal`, stops retry
 * delays, sleeps and event waits, and rejects the call. A step that did not complete is not
 * recorded, so it runs again when the work is replayed.
 *
 * A durable-execution engine with `do`, `sleepUntil` and `waitForEvent` satisfies this;
 * `MemoryStep` is the in-memory version. Every implementation should pass `durableStepConformance`
 * from `@tokenfold/runtime/testing`.
 */
export interface DurableStep {
  do<T extends Json>(
    name: string,
    fn: (ctx: StepContext) => Promise<T>,
    options: StepRunOptions,
  ): Promise<T>;
  sleepUntil(name: string, at: number, signal: AbortSignal): Promise<void>;
  waitForEvent<T extends Json>(name: string, options: WaitForEventOptions): Promise<T>;
}

/** Validated retry and timeout options, without the signal. */
export function checkedStepOptions(options: StepOptions = {}): StepOptions {
  if (!isJsonObject(options as Json)) throw new TypeError('Expected stepOptions object.');
  const { retries, timeoutMs } = options;
  const checked: { retries?: NonNullable<StepOptions['retries']>; timeoutMs?: number } = {};
  if (timeoutMs !== undefined) checked.timeoutMs = checkTimeout(timeoutMs);
  if (retries !== undefined) {
    const { backoff } = retries;
    const integer = integerOptions(retries);
    checked.retries = {
      limit: integer('limit', undefined, 0),
      delayMs: integer('delayMs', undefined, 0),
      ...(backoff === undefined
        ? {}
        : {
            backoff: requireOneOf(backoff, 'backoff', ['constant', 'linear', 'exponential']),
          }),
    };
  }
  return checked;
}

export function checkTimeout(ms: number): number {
  return requireInteger(ms, 'timeoutMs', { max: 2_147_483_647 });
}

export function requireSignal(signal: unknown, name = 'signal'): AbortSignal {
  if (!(signal instanceof AbortSignal)) throw new TypeError(`${name} must be an AbortSignal.`);
  return signal;
}
