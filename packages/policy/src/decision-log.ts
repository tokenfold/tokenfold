import {
  canonicalJson,
  type Digest,
  isDigest,
  type Json,
  raceAbort,
  requireInteger,
  Semaphore,
  safeCall,
  sha256,
} from '@tokenfold/util';
import { DecisionLogError } from './errors.ts';
import type { DecisionBody, DecisionRecord } from './types.ts';

/** Where decision records go. `append` must not resolve until the record is durable. */
export interface DecisionSink {
  append(record: DecisionRecord, signal?: AbortSignal): Promise<void>;
}

/** The hash the first record of a chain points back to. */
export const GENESIS: Digest = `sha256:${'0'.repeat(64)}` as Digest;

async function hashOf(
  body: DecisionBody,
  seq: number,
  prevHash: Digest,
  signal?: AbortSignal,
): Promise<Digest> {
  return sha256(canonicalJson({ ...body, seq, prevHash } as unknown as Json), signal);
}

type Checkpoint = Pick<DecisionRecord, 'seq' | 'hash'>;

function checkpoint(
  last: Checkpoint,
  name: 'last' | 'expectedHead' = 'last',
): { seq: number; hash: Digest } {
  const { seq, hash } = last;
  requireInteger(seq, `${name}.seq`, { min: name === 'expectedHead' ? 0 : 1 });
  if (!isDigest(hash)) throw new TypeError(`${name}.hash must be a SHA-256 digest.`);
  if (seq === 0 && hash !== GENESIS)
    throw new TypeError('Sequence zero requires the genesis hash.');
  return { seq, hash };
}

/**
 * An append-only, hash-chained log of decisions. Each record's hash covers its body, its sequence
 * number and the previous record's hash, so changing, removing or reordering any record breaks the
 * chain from that point on. Appends are serialized; a record counts only once the sink has it.
 */
export class DecisionLog {
  readonly #sink: DecisionSink;
  #last: { seq: number; hash: Digest } | undefined;
  readonly #writes: Semaphore;

  /** `last` continues an existing chain from its newest record. */
  constructor(sink: DecisionSink, options: { last?: Checkpoint; maxWaiting?: number } = {}) {
    if (typeof sink?.append !== 'function') throw new TypeError('sink must be a DecisionSink.');
    this.#writes = new Semaphore({ limit: 1, maxWaiting: options.maxWaiting ?? 10_000 });
    this.#sink = sink;
    if (options.last !== undefined) this.#last = checkpoint(options.last);
  }

  /** Chains and stores a record. Rejects, leaving the chain unchanged, when the sink fails. */
  async append(body: DecisionBody, signal?: AbortSignal): Promise<DecisionRecord> {
    signal?.throwIfAborted();
    const snapshot = structuredClone(body);
    return this.#writes.run(async () => {
      signal?.throwIfAborted();
      const seq = (this.#last?.seq ?? 0) + 1;
      if (!Number.isSafeInteger(seq))
        throw new DecisionLogError(
          'log_full',
          'The decision log has reached its maximum sequence number.',
        );
      const prevHash = this.#last?.hash ?? GENESIS;
      const record: DecisionRecord = {
        ...snapshot,
        seq,
        prevHash,
        hash: await hashOf(snapshot, seq, prevHash, signal),
      };
      signal?.throwIfAborted();
      await this.#sink.append(structuredClone(record), signal);
      this.#last = { seq, hash: record.hash };
      return record;
    }, signal);
  }

  /** The newest record's sequence number and hash, for continuing the chain elsewhere. */
  get last(): { readonly seq: number; readonly hash: Digest } | undefined {
    return this.#last && { ...this.#last };
  }

  /**
   * Checks a chain: every hash recomputes, sequence numbers count up by one, and each record points
   * at the one before. `brokenAt` is the sequence number of the first bad record.
   */
  static async verify(
    records: Iterable<DecisionRecord> | AsyncIterable<DecisionRecord>,
    options: {
      last?: Checkpoint;
      expectedHead?: Checkpoint;
      signal?: AbortSignal;
      maxRecords?: number;
    } = {},
  ): Promise<{ ok: boolean; count: number; brokenAt?: number }> {
    const { signal } = options;
    signal?.throwIfAborted();
    const limit = requireInteger(options.maxRecords ?? 100_000, 'maxRecords', { min: 1 });
    let count = 0;
    let previous =
      options.last === undefined ? { seq: 0, hash: GENESIS } : checkpoint(options.last);
    const head =
      options.expectedHead === undefined
        ? undefined
        : checkpoint(options.expectedHead, 'expectedHead');
    if (head && head.seq < previous.seq) throw new RangeError('expectedHead precedes last.');
    if (head?.seq === previous.seq && head.hash !== previous.hash)
      return { ok: false, count, brokenAt: previous.seq };
    for await (const record of readRecords(records, signal)) {
      if (count >= limit) throw new DecisionLogError('log_limit', 'Too many records to verify.');
      count++;
      const entry = readEntry(record);
      if (entry === undefined) return { ok: false, count, brokenAt: previous.seq + 1 };
      const { seq, prevHash, hash, body } = entry;
      if (head && (seq > head.seq || (seq === head.seq && hash !== head.hash)))
        return { ok: false, count, brokenAt: seq };
      const linked = seq === previous.seq + 1 && prevHash === previous.hash;
      const intact = linked && (await hashOf(body, seq, prevHash, signal)) === hash;
      if (!intact) return { ok: false, count, brokenAt: seq };
      previous = { seq, hash };
    }
    if (head && previous.seq < head.seq) return { ok: false, count, brokenAt: previous.seq + 1 };
    return { ok: true, count };
  }
}

function readEntry(
  record: DecisionRecord,
): { seq: number; prevHash: Digest; hash: Digest; body: DecisionBody } | undefined {
  try {
    const { seq, prevHash, hash, ...body } = record;
    if (!Number.isSafeInteger(seq) || seq < 1) return undefined;
    return { seq, prevHash, hash, body };
  } catch {
    return undefined;
  }
}

async function* readRecords(
  records: Iterable<DecisionRecord> | AsyncIterable<DecisionRecord>,
  signal?: AbortSignal,
): AsyncGenerator<DecisionRecord> {
  let iterator: Iterator<DecisionRecord> | AsyncIterator<DecisionRecord> | undefined;
  let done = false;
  try {
    iterator =
      Symbol.asyncIterator in records
        ? records[Symbol.asyncIterator]()
        : records[Symbol.iterator]();
    while (true) {
      signal?.throwIfAborted();
      const pending = Promise.resolve(iterator.next());
      const next = await (signal ? raceAbort(pending, signal) : pending);
      signal?.throwIfAborted();
      if (next === null || typeof next !== 'object')
        throw new TypeError('Expected an iterator result.');
      const finished = next.done;
      if (finished !== undefined && typeof finished !== 'boolean')
        throw new TypeError('Expected a boolean iterator flag.');
      if (finished) {
        done = true;
        return;
      }
      yield next.value;
    }
  } catch (cause) {
    signal?.throwIfAborted();
    throw new DecisionLogError('log_read_failed', 'The decision log reader failed.', { cause });
  } finally {
    if (!done) safeCall(() => iterator?.return?.(), []);
  }
}
