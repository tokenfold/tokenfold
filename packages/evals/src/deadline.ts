import type { Clock } from '@tokenfold/util';
import { EvalsError } from './errors.ts';

/** One cancellable deadline shared by all stages of a trial or judgment. */
export class EvalDeadline {
  readonly signal: AbortSignal;
  readonly started: number;
  readonly #clock: Clock;
  readonly #ms: number;
  readonly #stop = new AbortController();
  readonly #timeout: EvalsError;

  constructor(clock: Clock, ms: number, parent: AbortSignal) {
    parent.throwIfAborted();
    this.started = clock.now();
    this.#clock = clock;
    this.#ms = ms;
    this.#timeout = new EvalsError('eval_timeout', `Timed out after ${ms} ms.`);
    this.signal = AbortSignal.any([parent, this.#stop.signal]);
    void clock.sleep(ms, this.signal).then(
      () => this.#stop.abort(this.#timeout),
      (error: unknown) => this.#stop.abort(error),
    );
  }

  check(): void {
    if (this.#clock.now() - this.started >= this.#ms) this.#stop.abort(this.#timeout);
    this.signal.throwIfAborted();
  }

  close(): void {
    this.#stop.abort();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
