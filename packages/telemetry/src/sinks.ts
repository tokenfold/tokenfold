import { requireInteger } from '@tokenfold/util';
import { TraceRenderer } from './trace-renderer.ts';
import type { Batch, Sink } from './types.ts';

/** Keeps batches in memory, oldest dropped past `maxBatches`. For tests and debugging. */
export class MemorySink implements Sink {
  readonly maxBatches: number;
  readonly #batches: Batch[] = [];

  constructor(maxBatches = 1000) {
    this.maxBatches = requireInteger(maxBatches, 'maxBatches', { min: 1 });
  }

  async export(batch: Batch, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const snapshot = structuredClone(batch);
    signal?.throwIfAborted();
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

  clear(): void {
    this.#batches.length = 0;
  }
}

/** Writes each batch as a readable span tree, one line per span. */
export class ConsoleSink implements Sink {
  readonly #log: (line: string) => void;
  readonly #renderer = new TraceRenderer();

  constructor(log: (line: string) => void = (line) => console.log(line)) {
    this.#log = log;
  }

  async export(batch: Batch, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const text = this.#renderer.render(batch);
    signal?.throwIfAborted();
    if (text !== '') await this.#log(text);
  }
}

/**
 * Sends every batch to several sinks at once, for example two backends. Each sink gets the batch
 * even when another fails; the first failure is rethrown afterwards.
 */
export class TeeSink implements Sink {
  readonly #sinks: readonly Sink[];

  constructor(sinks: readonly Sink[]) {
    this.#sinks = [...sinks];
    for (const sink of this.#sinks) {
      if (typeof sink?.export !== 'function')
        throw new TypeError('Every sink needs an export method.');
    }
  }

  async export(batch: Batch, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#sinks.length === 0) return;
    const snapshot = structuredClone(batch);
    signal?.throwIfAborted();
    const results = await Promise.allSettled(
      this.#sinks.map(async (sink, index) =>
        sink.export(
          index === this.#sinks.length - 1 ? snapshot : structuredClone(snapshot),
          signal,
        ),
      ),
    );
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
  }
}
