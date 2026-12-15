import { Agent } from '@tokenfold/agent';
import type { Message } from '@tokenfold/ai';
import {
  isJsonObject,
  MemoryPromptLock,
  requireInteger,
  requireString,
  TokenfoldError,
} from '@tokenfold/util';
import { copyMessage } from './copy-message.ts';
import { interruptedResult } from './interrupted-result.ts';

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

/** The default for `maxSummaryChars`: 64 KiB of summary text. */
export const MAX_SUMMARY_CHARS: number = 64 * 1024;

/** Keeps a conversation in memory, copying on the way in and out. */
export class MemorySessionStore implements SessionStore {
  readonly maxMessages: number;
  readonly maxSummaryChars: number;
  readonly #messages: Message[];
  readonly promptLock: MemoryPromptLock = new MemoryPromptLock();
  readonly #operationIds = new Set<string>();
  #compaction: Compaction | undefined;
  #closed = false;

  constructor(
    options: {
      messages?: readonly Message[];
      maxMessages?: number;
      /** Longest compaction summary accepted. Defaults to 65,536 characters. */
      maxSummaryChars?: number;
    } = {},
  ) {
    this.maxMessages = requireInteger(options.maxMessages ?? 100_000, 'maxMessages', { min: 1 });
    this.maxSummaryChars = requireInteger(
      options.maxSummaryChars ?? MAX_SUMMARY_CHARS,
      'maxSummaryChars',
      { min: 1 },
    );
    const messages = options.messages ?? [];
    const count = messages.length;
    if (count > this.maxMessages) throw new RangeError('messages exceeds maxMessages.');
    const initial: Message[] = [];
    for (let i = 0; i < count; i++) initial.push(copyMessage(() => messages[i]!));
    this.#messages = initial;
  }

  async read(signal?: AbortSignal): Promise<readonly Message[]> {
    signal?.throwIfAborted();
    this.#checkOpen();
    return structuredClone(this.#messages);
  }

  async append(message: Message, signal?: AbortSignal): Promise<void> {
    this.#append(message, signal);
  }

  async appendOnce(operationId: string, message: Message, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#checkOpen();
    requireString(operationId, 'operationId', { maxLength: 256 });
    this.#append(message, signal, operationId);
  }

  #append(message: Message, signal?: AbortSignal, operationId?: string): void {
    signal?.throwIfAborted();
    this.#checkOpen();
    if (operationId !== undefined && this.#operationIds.has(operationId)) return;
    this.#checkSpace(1);
    const saved = copyMessage(() => message);
    signal?.throwIfAborted();
    this.#checkOpen();
    if (operationId !== undefined && this.#operationIds.has(operationId)) return;
    const open =
      operationId !== undefined && saved.role === 'user'
        ? Agent.unresolvedCalls(this.#messages)
        : [];
    this.#checkSpace(open.length + 1);
    for (const call of open) this.#messages.push(interruptedResult(call.id, false));
    this.#messages.push(saved);
    if (operationId !== undefined) this.#operationIds.add(operationId);
  }

  #checkOpen(): void {
    if (this.#closed) throw new TokenfoldError('closed', 'The session store is closed.');
  }

  close(): void {
    this.#closed = true;
    this.promptLock.close();
    this.#messages.length = 0;
    this.#operationIds.clear();
    this.#compaction = undefined;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  #checkSpace(count: number): void {
    if (this.#messages.length + count > this.maxMessages) {
      throw new TokenfoldError(
        'session_full',
        `The session holds at most ${this.maxMessages} messages.`,
      );
    }
  }

  async readCompaction(signal?: AbortSignal): Promise<Compaction | undefined> {
    signal?.throwIfAborted();
    this.#checkOpen();
    return this.#compaction === undefined ? undefined : { ...this.#compaction };
  }

  async writeCompaction(compaction: Compaction, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#checkOpen();
    const saved = parseCompaction(compaction, this.#messages, {
      maxSummaryChars: this.maxSummaryChars,
    });
    signal?.throwIfAborted();
    this.#checkOpen();
    this.#compaction = saved;
  }
}

/**
 * Validates a stored compaction against the transcript it indexes. `maxSummaryChars` defaults to
 * 65,536.
 */
export function parseCompaction(
  value: unknown,
  transcript: readonly Message[],
  options: { readonly maxSummaryChars?: number } = {},
): Compaction {
  const maxSummaryChars = requireInteger(
    options.maxSummaryChars ?? MAX_SUMMARY_CHARS,
    'maxSummaryChars',
    { min: 1 },
  );
  const fail = (reason: string): never => {
    throw new TokenfoldError('invalid_compaction', `Invalid compaction: ${reason}.`);
  };
  if (!isJsonObject(value)) return fail('not an object');
  let fields: { summary: unknown; firstKept: unknown; tokensBefore: unknown; madeAt: unknown };
  try {
    const { summary, firstKept, tokensBefore, madeAt } = value;
    fields = { summary, firstKept, tokensBefore, madeAt };
  } catch (cause) {
    throw new TokenfoldError('invalid_compaction', 'The compaction could not be read.', { cause });
  }
  const { summary, firstKept, tokensBefore, madeAt } = fields;
  if (typeof summary !== 'string' || summary.length > maxSummaryChars || summary.trim() === '')
    fail('bad summary');
  if (typeof firstKept !== 'number' || !Number.isSafeInteger(firstKept) || firstKept < 1)
    return fail('firstKept does not match the transcript');
  let length: number;
  let splitsToolResult: boolean;
  try {
    length = transcript.length;
    splitsToolResult = firstKept < length && transcript[firstKept]?.role === 'tool';
  } catch (cause) {
    throw new TokenfoldError('invalid_compaction', 'The transcript boundary could not be read.', {
      cause,
    });
  }
  if (firstKept > length) return fail('firstKept does not match the transcript');
  if (splitsToolResult) fail('it splits a tool call from its result');
  if (
    typeof tokensBefore !== 'number' ||
    !Number.isSafeInteger(Math.ceil(tokensBefore)) ||
    tokensBefore < 0
  )
    fail('bad token count');
  if (
    typeof madeAt !== 'number' ||
    !Number.isSafeInteger(madeAt) ||
    madeAt < firstKept ||
    madeAt > length
  ) {
    fail('madeAt does not match the transcript');
  }
  return {
    summary: summary as string,
    firstKept,
    tokensBefore: Math.ceil(tokensBefore as number),
    madeAt: madeAt as number,
  };
}
