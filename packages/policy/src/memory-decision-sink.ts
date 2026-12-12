import { requireInteger } from '@tokenfold/util';
import type { DecisionSink } from './decision-log.ts';
import { DecisionLogError } from './errors.ts';
import type { DecisionRecord } from './types.ts';

/** Keeps records in memory, at most `max`; past that, appends fail rather than drop audit history. */
export class MemoryDecisionSink implements DecisionSink {
  readonly max: number;
  readonly #records: DecisionRecord[] = [];

  constructor(max = 10_000) {
    this.max = requireInteger(max, 'max', { min: 1 });
  }

  async append(record: DecisionRecord, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#checkCapacity();
    const saved = structuredClone(record);
    signal?.throwIfAborted();
    this.#checkCapacity();
    this.#records.push(saved);
  }

  #checkCapacity(): void {
    if (this.#records.length >= this.max) {
      throw new DecisionLogError('log_full', `The decision log holds at most ${this.max} records.`);
    }
  }

  get records(): readonly DecisionRecord[] {
    return structuredClone(this.#records);
  }
}
