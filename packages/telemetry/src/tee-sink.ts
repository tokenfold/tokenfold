import { raceAbort } from '@tokenfold/util';
import { snapshotSinks } from './snapshot-sinks.ts';
import type { Batch, Sink } from './types.ts';

/**
 * Sends every batch to several sinks at once, for example two backends. Each sink gets the batch
 * even when another fails; the first failure is rethrown afterwards.
 */
export class TeeSink implements Sink {
  readonly #sinks: readonly Sink[];

  constructor(sinks: readonly Sink[], options: { readonly maxSinks?: number } = {}) {
    this.#sinks = snapshotSinks(sinks, options.maxSinks);
  }

  async export(batch: Batch, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#sinks.length === 0) return;
    const snapshot = structuredClone(batch);
    signal?.throwIfAborted();
    const exports = Promise.allSettled(
      this.#sinks.map(async (sink, index) => {
        signal?.throwIfAborted();
        return sink.export(
          index === this.#sinks.length - 1 ? snapshot : structuredClone(snapshot),
          signal,
        );
      }),
    );
    const results = await (signal ? raceAbort(exports, signal) : exports);
    signal?.throwIfAborted();
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
  }
}
