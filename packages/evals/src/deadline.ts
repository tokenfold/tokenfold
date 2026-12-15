import type { Clock } from '@tokenfold/util';
import { EvalsError } from './errors.ts';

/** One cancellable deadline shared by all stages of a trial or judgment. */
export class EvalDeadline {
  readonly signal: AbortSignal;
  readonly #started: number;
  readonly #clock: Clock;
  readonly #ms: number;
  readonly #stop = new AbortController();
  readonly #timeout: EvalsError;
  #elapsed = 0;

  constructor(clock: Clock, ms: number, parent: AbortSignal) {
    parent.throwIfAborted();
    this.#clock = clock;
    this.#ms = ms;
    this.#timeout = new EvalsError('eval_timeout', `Timed out after ${ms} ms.`);
    this.signal = AbortSignal.any([parent, this.#stop.signal]);
    this.#started = this.#now() ?? 0;
    if (!this.signal.aborted) void this.#wait();
  }

  #now(): number | undefined {
    try {
      const now = this.#clock.now();
      if (!Number.isFinite(now)) throw new RangeError('Clock time must be finite.');
      return now;
    } catch (cause) {
      this.#clockFailed(cause);
      return undefined;
    }
  }

  #clockFailed(cause: unknown): void {
    this.#stop.abort(new EvalsError('clock_error', 'The trial clock failed.', { cause }));
  }

  async #wait(): Promise<void> {
    try {
      do {
        await this.#clock.sleep(this.#ms - this.#elapsed, this.signal);
        this.measure();
      } while (!this.signal.aborted);
    } catch (cause) {
      if (!this.signal.aborted) this.#clockFailed(cause);
    }
  }

  measure(): number {
    if (!this.signal.aborted) {
      const now = this.#now();
      if (now !== undefined) {
        this.#elapsed = Math.max(0, now - this.#started);
        if (this.#elapsed >= this.#ms) this.#stop.abort(this.#timeout);
      }
    }
    return this.#elapsed;
  }

  get failure(): string | undefined {
    if (!this.#stop.signal.aborted) return undefined;
    return this.#stop.signal.reason === this.#timeout
      ? `Timed out after ${this.#ms} ms.`
      : 'The trial clock failed.';
  }

  check(): number {
    const ms = this.measure();
    this.signal.throwIfAborted();
    return ms;
  }

  close(): void {
    this.#stop.abort();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
