import { requireInteger, TokenfoldError } from '@tokenfold/util';
import type { Batch, Sink } from './types.ts';

/** Keeps batches in memory, oldest dropped past `maxBatches`. For tests and debugging. */
export class MemorySink implements Sink {
  readonly maxBatches: number;
  readonly #batches: Batch[] = [];

  #closed = false;

  constructor(maxBatches = 1000) {
    this.maxBatches = requireInteger(maxBatches, 'maxBatches', { min: 1 });
  }

  async export(batch: Batch, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#checkOpen();
    const snapshot = structuredClone(batch);
    signal?.throwIfAborted();
    this.#checkOpen();
    this.#batches.push(snapshot);
    if (this.#batches.length > this.maxBatches) this.#batches.shift();
  }

  get batches(): readonly Batch[] {
    return structuredClone(this.#batches);
  }

  /** Every span received, across batches. */
  get spans(): Batch['spans'] {
    return structuredClone(this.#batches.flatMap((b) => b.spans));
  }

  /** Every metric received, across batches. */
  get metrics(): Batch['metrics'] {
    return structuredClone(this.#batches.flatMap((b) => b.metrics));
  }

  #checkOpen(): void {
    if (this.#closed) throw new TokenfoldError('closed', 'The memory sink is closed.');
  }

  close(): void {
    this.#closed = true;
    this.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  clear(): void {
    this.#batches.length = 0;
  }
}
