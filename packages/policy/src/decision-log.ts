import { canonicalJson, type Digest, type Json, requireInteger, sha256 } from '@tokenfold/util';
import { DecisionLogError } from './errors.ts';
import type { DecisionBody, DecisionRecord } from './types.ts';

/** Where decision records go. `append` must not resolve until the record is durable. */
export interface DecisionSink {
  append(record: DecisionRecord, signal?: AbortSignal): Promise<void>;
}

/** The hash the first record of a chain points back to. */
export const GENESIS: Digest = `sha256:${'0'.repeat(64)}` as Digest;

/** Keeps records in memory, at most `max`; past that, appends fail rather than drop audit history. */
export class MemoryDecisionSink implements DecisionSink {
  readonly max: number;
  readonly #records: DecisionRecord[] = [];

  constructor(max = 10_000) {
    this.max = requireInteger(max, 'max', { min: 1 });
  }

  async append(record: DecisionRecord, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#records.length >= this.max) {
      throw new DecisionLogError('log_full', `The decision log holds at most ${this.max} records.`);
    }
    this.#records.push(structuredClone(record));
  }

  get records(): readonly DecisionRecord[] {
    return this.#records;
  }
}

async function hashOf(body: DecisionBody, seq: number, prevHash: Digest): Promise<Digest> {
  return sha256(canonicalJson({ ...body, seq, prevHash } as unknown as Json));
}

/**
 * An append-only, hash-chained log of decisions. Each record's hash covers its body, its sequence
 * number and the previous record's hash, so changing, removing or reordering any record breaks the
 * chain from that point on. Appends are serialized; a record counts only once the sink has it.
 */
export class DecisionLog {
  readonly #sink: DecisionSink;
  #last: { seq: number; hash: Digest } | undefined;
  #tail: Promise<unknown> = Promise.resolve();

  /** `last` continues an existing chain from its newest record. */
  constructor(sink: DecisionSink, options: { last?: { seq: number; hash: Digest } } = {}) {
    if (typeof sink?.append !== 'function') throw new TypeError('sink must be a DecisionSink.');
    this.#sink = sink;
    if (options.last !== undefined) {
      requireInteger(options.last.seq, 'last.seq', { min: 1 });
      this.#last = { ...options.last };
    }
  }

  /** Chains and stores a record. Rejects, leaving the chain unchanged, when the sink fails. */
  append(body: DecisionBody, signal?: AbortSignal): Promise<DecisionRecord> {
    const run = async (): Promise<DecisionRecord> => {
      const seq = (this.#last?.seq ?? 0) + 1;
      const prevHash = this.#last?.hash ?? GENESIS;
      const record: DecisionRecord = {
        ...body,
        seq,
        prevHash,
        hash: await hashOf(body, seq, prevHash),
      };
      await this.#sink.append(record, signal);
      this.#last = { seq, hash: record.hash };
      return record;
    };
    const next = this.#tail.then(run, run);
    this.#tail = next.catch(() => undefined);
    return next;
  }

  /** The newest record's sequence number and hash, for continuing the chain elsewhere. */
  get last(): { readonly seq: number; readonly hash: Digest } | undefined {
    return this.#last;
  }

  /**
   * Checks a chain: every hash recomputes, sequence numbers count up by one, and each record points
   * at the one before. `brokenAt` is the sequence number of the first bad record.
   */
  static async verify(
    records: Iterable<DecisionRecord> | AsyncIterable<DecisionRecord>,
  ): Promise<{ ok: boolean; count: number; brokenAt?: number }> {
    let count = 0;
    let previous: DecisionRecord | undefined;
    for await (const record of records) {
      count++;
      const { seq, prevHash, hash, ...body } = record;
      const linked =
        previous === undefined
          ? seq === 1
            ? prevHash === GENESIS
            : true
          : seq === previous.seq + 1 && prevHash === previous.hash;
      const intact = linked && (await hashOf(body, seq, prevHash)) === hash;
      if (!intact) return { ok: false, count, brokenAt: seq };
      previous = record;
    }
    return { ok: true, count };
  }
}
