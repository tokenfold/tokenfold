import { raceAbort } from '@tokenfold/util';
import { TraceRenderer } from './trace-renderer.ts';
import type { Batch, Sink } from './types.ts';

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
    if (text === '') return;
    const write = Promise.resolve(this.#log(text));
    await (signal ? raceAbort(write, signal) : write);
    signal?.throwIfAborted();
  }
}
