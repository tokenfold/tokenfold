import type { Message } from '@tokenfold/ai';
import {
  isJsonObject,
  MemoryPromptLock,
  requireInteger,
  requireString,
  TokenfoldError,
} from '@tokenfold/util';

/**
 * A compaction of an append-only transcript. The transcript is never rewritten: a compaction
 * records a summary of everything before `firstKept`, which the model sees in place of it.
 */
export interface Compaction {
  /** A model-written summary of the messages before `firstKept`. */
  readonly summary: string;
  /** Index of the first transcript message kept verbatim. Never a tool result. */
  readonly firstKept: number;
  /** Estimated context tokens before this compaction, for reporting. */
  readonly tokensBefore: number;
  /** Transcript length when the compaction was made. */
  readonly madeAt: number;
}

/**
 * Where a conversation lives. Append-only: messages are added, never changed. An app implements
 * this over its database; `MemorySessionStore` is the in-memory version. Every implementation
 * should pass `sessionStoreConformance` from `@tokenfold/harness/testing`.
 */
export interface SessionStore {
  read(signal?: AbortSignal): Promise<readonly Message[]>;
  append(message: Message, signal?: AbortSignal): Promise<void>;
  readCompaction(signal?: AbortSignal): Promise<Compaction | undefined>;
  writeCompaction(compaction: Compaction, signal?: AbortSignal): Promise<void>;
}

export const MAX_SUMMARY_CHARS: number = 64 * 1024;

/** Keeps a conversation in memory, copying on the way in and out. */
export class MemorySessionStore implements SessionStore {
  readonly maxMessages: number;
  readonly #messages: Message[];
  readonly promptLock: MemoryPromptLock = new MemoryPromptLock();
  readonly #operationIds = new Set<string>();
  #compaction: Compaction | undefined;

  constructor(options: { messages?: readonly Message[]; maxMessages?: number } = {}) {
    this.maxMessages = requireInteger(options.maxMessages ?? 100_000, 'maxMessages', { min: 1 });
    if ((options.messages?.length ?? 0) > this.maxMessages)
      throw new RangeError('messages exceeds maxMessages.');
    this.#messages = structuredClone([...(options.messages ?? [])]);
  }

  async read(signal?: AbortSignal): Promise<readonly Message[]> {
    signal?.throwIfAborted();
    return structuredClone(this.#messages);
  }

  async append(message: Message, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#append(message);
  }

  async appendOnce(operationId: string, message: Message, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    requireString(operationId, 'operationId', { maxLength: 256 });
    if (this.#operationIds.has(operationId)) return;
    this.#append(message);
    this.#operationIds.add(operationId);
  }

  #append(message: Message): void {
    if (this.#messages.length >= this.maxMessages) {
      throw new TokenfoldError(
        'session_full',
        `The session holds at most ${this.maxMessages} messages.`,
      );
    }
    this.#messages.push(structuredClone(message));
  }

  async readCompaction(signal?: AbortSignal): Promise<Compaction | undefined> {
    signal?.throwIfAborted();
    return this.#compaction === undefined ? undefined : { ...this.#compaction };
  }

  async writeCompaction(compaction: Compaction, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#compaction = compactionRecord(compaction);
  }
}

/** Validates a stored compaction against the transcript it indexes. */
export function parseCompaction(value: unknown, transcript: readonly Message[]): Compaction {
  return compactionRecord(value, transcript);
}

function compactionRecord(value: unknown, transcript?: readonly Message[]): Compaction {
  const fail = (reason: string): never => {
    throw new TokenfoldError('invalid_compaction', `Invalid compaction: ${reason}.`);
  };
  if (!isJsonObject(value)) return fail('not an object');
  const { summary, firstKept, tokensBefore, madeAt } = value;
  if (typeof summary !== 'string' || summary.trim() === '' || summary.length > MAX_SUMMARY_CHARS)
    fail('bad summary');
  if (
    typeof firstKept !== 'number' ||
    !Number.isSafeInteger(firstKept) ||
    firstKept < 1 ||
    (transcript !== undefined && firstKept > transcript.length)
  ) {
    fail('firstKept does not match the transcript');
  }
  if (transcript?.[firstKept as number]?.role === 'tool')
    fail('it splits a tool call from its result');
  if (
    typeof tokensBefore !== 'number' ||
    !Number.isSafeInteger(Math.ceil(tokensBefore)) ||
    tokensBefore < 0
  )
    fail('bad token count');
  if (
    typeof madeAt !== 'number' ||
    !Number.isSafeInteger(madeAt) ||
    madeAt < (firstKept as number) ||
    (transcript !== undefined && madeAt > transcript.length)
  ) {
    fail('madeAt does not match the transcript');
  }
  return {
    summary: summary as string,
    firstKept: firstKept as number,
    tokensBefore: Math.ceil(tokensBefore as number),
    madeAt: madeAt as number,
  };
}
