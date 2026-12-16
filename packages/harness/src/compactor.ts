import type { ContextPreparer, OverflowRecovery, UsageMeter } from '@tokenfold/agent';
import {
  type AssistantMessage,
  type Message,
  type Model,
  messageText,
  type Part,
  type ToolCallPart,
  type ToolMessage,
} from '@tokenfold/ai';
import { raceAbort, requireInteger, requireNumber, Semaphore, safeCall } from '@tokenfold/util';
import { DEFAULT_MAX_RESTORED_MESSAGES, restoreTranscript } from './restore-transcript.ts';
import {
  type Compaction,
  MAX_SUMMARY_CHARS,
  MemorySessionStore,
  parseCompaction,
  type SessionStore,
} from './session-store.ts';
import { Summarizer } from './summarizer.ts';
import { CharTokenEstimator, type TokenEstimator } from './token-estimator.ts';

/**
 * For a tool result about to be summarized away, text to keep verbatim after the summary (a loaded
 * skill's instructions, for example), under a key: a later result with the same key replaces it.
 */
export type Retainer = (
  call: ToolCallPart,
  result: ToolMessage,
) => { key: string; text: string } | undefined;

export type CompactionEvent =
  | { readonly type: 'tool_results_cleared'; readonly before: number; readonly tokensAfter: number }
  | {
      readonly type: 'compaction';
      readonly outcome: 'compacted' | 'failed' | 'nothing_to_compact';
      readonly tokensBefore: number;
      readonly tokensAfter?: number;
      readonly reason?: string;
    };

export interface CompactorOptions {
  readonly store: SessionStore;
  /** The model's context window, in tokens. */
  readonly contextWindow: number;
  /** Writes summaries. Usually the conversation's own model, or a cheaper one. */
  readonly summarizer: Model | Summarizer;
  /** Tokens kept free for the reply. Defaults to the smaller of 16,384 and a quarter of the window. */
  readonly reserveTokens?: number;
  /** Tokens of recent transcript always kept verbatim. Defaults to the smaller of 20,000 and a quarter of the window. */
  readonly keepRecentTokens?: number;
  /** Tokens every request spends on the system prompt and tool declarations. Defaults to 0. */
  readonly overheadTokens?: number;
  /**
   * Before summarizing, replace large old tool results in the model's view with a note (the stored
   * transcript keeps them). `false` goes straight to a summary. Defaults to results over 2,000 characters.
   */
  readonly clearToolResults?: false | { readonly minChars?: number };
  readonly retain?: Retainer;
  /** Most distinct retained results considered, newest first. Defaults to 1,024. */
  readonly maxRetainedKeys?: number;
  /** Newest distinct offloaded results to keep after summarization. Defaults to eight. */
  readonly maxResultReferences?: number;
  /** Total characters of retained result text. Defaults to 65,536. */
  readonly maxRetainedChars?: number;
  readonly estimator?: TokenEstimator;
  readonly onEvent?: (event: CompactionEvent) => void;
  /** Most messages `compactNow` accepts from one store read. Defaults to the memory store capacity or 100,000. */
  readonly maxRestoredMessages?: number;
  /**
   * Longest stored summary accepted on load. Also passed to the `Summarizer` built when
   * `summarizer` is a model. Defaults to 65,536 characters.
   */
  readonly maxSummaryChars?: number;
}

const MIN_WINDOW = 4096;

/**
 * Keeps a conversation within the model's context window. Over the limit, it first clears large old
 * tool results from the model's view, which is cheap and keeps the prompt cache warm; if that is
 * not enough, it summarizes everything before the recent window and stores the summary as a
 * `Compaction`. The stored transcript is never rewritten.
 *
 * Use it as the agent's `context` and `overflow` ports.
 */
export class Compactor implements ContextPreparer, OverflowRecovery {
  readonly contextWindow: number;
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
  readonly #store: SessionStore;
  readonly #summarizer: Summarizer;
  readonly #estimator: TokenEstimator;
  readonly #clearing: false | { readonly minChars: number };
  readonly #maxRetainedChars: number;
  readonly #maxRetainedKeys: number;
  readonly #references: number;
  readonly #retain: Retainer | undefined;
  readonly #overhead: number;
  readonly #onEvent: ((event: CompactionEvent) => void) | undefined;
  readonly #maxRestoredMessages: number;
  readonly #maxSummaryChars: number;
  #compaction: Compaction | undefined;
  #loaded = false;
  readonly #writes = new Semaphore({ limit: 1 });
  /** Tool results before this index are cleared. Only moves forward, so earlier turns render the same. */
  #clearedBefore = 0;

  constructor(options: CompactorOptions) {
    this.contextWindow = requireInteger(options.contextWindow, 'contextWindow', {
      min: MIN_WINDOW,
    });
    const quarter = Math.floor(this.contextWindow / 4);
    this.reserveTokens = requireInteger(
      options.reserveTokens ?? Math.min(16_384, quarter),
      'reserveTokens',
      {
        max: this.contextWindow - 1,
      },
    );
    this.keepRecentTokens = requireInteger(
      options.keepRecentTokens ?? Math.min(20_000, quarter),
      'keepRecentTokens',
    );
    this.#overhead = requireInteger(options.overheadTokens ?? 0, 'overheadTokens');
    if (typeof options.store?.read !== 'function')
      throw new TypeError('store must be a SessionStore.');
    this.#store = options.store;
    this.#maxRestoredMessages = requireInteger(
      options.maxRestoredMessages ??
        (options.store instanceof MemorySessionStore
          ? options.store.maxMessages
          : DEFAULT_MAX_RESTORED_MESSAGES),
      'maxRestoredMessages',
      { min: 1 },
    );
    this.#maxSummaryChars = requireInteger(
      options.maxSummaryChars ?? MAX_SUMMARY_CHARS,
      'maxSummaryChars',
      { min: 1 },
    );
    this.#summarizer =
      options.summarizer instanceof Summarizer
        ? options.summarizer
        : new Summarizer(options.summarizer, { maxSummaryChars: this.#maxSummaryChars });
    this.#estimator = options.estimator ?? new CharTokenEstimator();
    this.#clearing =
      options.clearToolResults === false
        ? false
        : { minChars: requireInteger(options.clearToolResults?.minChars ?? 2000, 'minChars') };
    this.#maxRetainedChars = requireInteger(options.maxRetainedChars ?? 65_536, 'maxRetainedChars');
    this.#references = requireInteger(options.maxResultReferences ?? 8, 'maxResultReferences');
    this.#maxRetainedKeys = requireInteger(options.maxRetainedKeys ?? 1024, 'maxRetainedKeys', {
      min: 1,
    });
    this.#retain = options.retain;
    this.#onEvent = options.onEvent;
  }

  /** The current compaction, once loaded. */
  get compaction(): Compaction | undefined {
    return this.#compaction && { ...this.#compaction };
  }

  async prepare(
    messages: readonly Message[],
    signal: AbortSignal,
    meter?: UsageMeter,
  ): Promise<readonly Message[]> {
    await this.#load(messages, signal);
    signal.throwIfAborted();
    const limit = this.contextWindow - this.reserveTokens;
    let working = this.render(messages);
    let tokens = this.#estimate(working, signal);
    if (tokens <= limit) return working;
    if (this.#clearing !== false) {
      const boundary = this.#cut(messages, this.#clearedBefore, signal);
      if (
        boundary !== undefined &&
        boundary > this.#clearedBefore &&
        this.#wouldClear(messages, boundary)
      ) {
        working = this.#render(messages, this.#compaction, boundary);
        tokens = this.#estimate(working, signal);
        this.#clearedBefore = boundary;
        this.#emit({ type: 'tool_results_cleared', before: boundary, tokensAfter: tokens });
        signal.throwIfAborted();
        if (tokens <= limit) return working;
      }
    }
    const previous = this.#compaction;
    await this.#compact(messages, tokens, signal, undefined, meter);
    return previous === this.#compaction ? working : this.render(messages);
  }

  async recover(
    messages: readonly Message[],
    signal: AbortSignal,
    meter?: UsageMeter,
  ): Promise<readonly Message[] | undefined> {
    await this.#load(messages, signal);
    signal.throwIfAborted();
    const previous = this.#compaction;
    await this.#compact(
      messages,
      this.#estimate(this.render(messages), signal),
      signal,
      undefined,
      meter,
    );
    return previous === this.#compaction ? undefined : this.render(messages);
  }

  /** Compacts now, as a person asking for it (`/compact`), optionally focused. */
  async compactNow(signal: AbortSignal, focus?: string, meter?: UsageMeter): Promise<boolean> {
    signal.throwIfAborted();
    const saved = await raceAbort(this.#store.read(signal), signal);
    const messages = restoreTranscript(saved, this.#maxRestoredMessages, signal);
    await this.#load(messages, signal);
    signal.throwIfAborted();
    return this.#compact(
      messages,
      this.#estimate(this.render(messages), signal),
      signal,
      focus,
      meter,
    );
  }

  /** The model-visible context for a transcript under the current compaction and clearing. */
  render(transcript: readonly Message[]): Message[] {
    return this.#render(transcript, this.#compaction, this.#clearedBefore);
  }

  #render(
    transcript: readonly Message[],
    compaction: Compaction | undefined,
    clearedBefore: number,
  ): Message[] {
    const cleared =
      this.#clearing === false || clearedBefore === 0
        ? transcript
        : this.#cleared(transcript, clearedBefore);
    if (compaction === undefined) return [...cleared];
    const retained = this.#retained(transcript, compaction.firstKept);
    // Use exact, bounded handles from the transcript. A summary may omit or corrupt them.
    const refs = new Set<string>();
    for (let i = compaction.firstKept - 1; i >= 0 && refs.size < this.#references; i--) {
      const message = transcript[i]!;
      if (message.role === 'tool' && isReference(message)) refs.add(messageText(message));
    }
    return [
      summaryMessage([compaction.summary, ...refs].join('\n')),
      ...(retained === undefined ? [] : [retained]),
      ...cleared.slice(compaction.firstKept).map((message, offset) =>
        // Replies produced against the full history carry evidence that no longer matches the context.
        message.role === 'assistant' && compaction.firstKept + offset < compaction.madeAt
          ? withoutEvidence(message)
          : message,
      ),
    ];
  }

  async #load(messages: readonly Message[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.#loaded) return;
    const stored = await raceAbort(this.#store.readCompaction(signal), signal);
    signal.throwIfAborted();
    if (this.#loaded) return;
    const compaction =
      stored === undefined
        ? undefined
        : parseCompaction(stored, messages, {
            maxSummaryChars: this.#maxSummaryChars,
          });
    signal.throwIfAborted();
    this.#compaction = compaction;
    this.#loaded = true;
  }

  #estimate(messages: readonly Message[], signal: AbortSignal): number {
    return requireInteger(
      Math.ceil(this.#messageTokens(messages, signal)) + this.#overhead,
      'token estimate',
    );
  }

  #messageTokens(messages: readonly Message[], signal: AbortSignal): number {
    signal.throwIfAborted();
    const estimate = this.#estimator.estimate(messages);
    signal.throwIfAborted();
    return requireNumber(estimate, 'token estimate', {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    });
  }

  async #compact(
    messages: readonly Message[],
    tokensBefore: number,
    signal: AbortSignal,
    focus?: string,
    meter?: UsageMeter,
  ): Promise<boolean> {
    // Cancellation releases the caller while an in-flight store write retains its slot.
    const pending = this.#writes.run(
      () => this.#writeSummary(messages, tokensBefore, signal, focus, meter),
      signal,
    );
    return raceAbort(pending, signal);
  }

  async #writeSummary(
    messages: readonly Message[],
    tokensBefore: number,
    signal: AbortSignal,
    focus?: string,
    meter?: UsageMeter,
  ): Promise<boolean> {
    const from = this.#compaction?.firstKept ?? 0;
    const cut = this.#cut(messages, from, signal);
    if (cut === undefined) {
      this.#emit({ type: 'compaction', outcome: 'nothing_to_compact', tokensBefore });
      return false;
    }
    let summary: string;
    try {
      summary = await raceAbort(
        this.#summarizer.summarize(
          messages.slice(from, cut),
          this.#compaction?.summary,
          signal,
          focus,
          meter,
        ),
        signal,
      );
    } catch {
      signal.throwIfAborted();
      // Compaction is an optimization: carry on uncompacted and let the provider decide.
      this.#emit({
        type: 'compaction',
        outcome: 'failed',
        tokensBefore,
        reason: 'The summary failed.',
      });
      return false;
    }
    signal.throwIfAborted();
    const next: Compaction = { summary, firstKept: cut, tokensBefore, madeAt: messages.length };
    const tokensAfter = this.#estimate(this.#render(messages, next, this.#clearedBefore), signal);
    signal.throwIfAborted();
    await this.#store.writeCompaction({ ...next }, signal);
    this.#compaction = next;
    this.#emit({
      type: 'compaction',
      outcome: 'compacted',
      tokensBefore,
      tokensAfter,
    });
    return true;
  }

  /**
   * Where the kept transcript begins: the latest point that keeps at least `keepRecentTokens`,
   * preferring the start of a user turn and never a tool result. Undefined when nothing after
   * `from` can be summarized.
   */
  #cut(transcript: readonly Message[], from: number, signal: AbortSignal): number | undefined {
    let kept = 0;
    let fallback: number | undefined;
    for (let index = transcript.length - 1; index > from; index--) {
      kept += this.#messageTokens([transcript[index]!], signal);
      // Prefer a turn start, but do not keep more than twice the budget to find one.
      if (fallback !== undefined && kept > this.keepRecentTokens * 2) return fallback;
      if (kept < this.keepRecentTokens || transcript[index]!.role === 'tool') continue;
      if (transcript[index]!.role === 'user') return index;
      fallback ??= index;
    }
    return fallback;
  }

  #cleared(transcript: readonly Message[], before: number): Message[] {
    if (this.#clearing === false) return [...transcript];
    const { minChars } = this.#clearing;
    const calls = new Map<string, ToolCallPart>();
    return transcript.map((message, index) => {
      if (message.role === 'assistant') {
        for (const part of message.content) if (part.type === 'tool_call') calls.set(part.id, part);
      }
      if (index >= before || message.role !== 'tool') return message;
      const text = messageText(message);
      const hasImages = message.content.some((p) => p.type === 'image');
      if ((text.length <= minChars && !hasImages) || isReference(message)) return message;
      const call = calls.get(message.callId);
      if (call !== undefined && this.#retention(call, message) !== undefined) return message;
      return {
        ...message,
        content: [
          {
            type: 'text',
            text: `[Tool result cleared to save context: ${text.length} characters from ${call?.name ?? 'a tool call'}. The original is in session history. Do not repeat an action to recover its result.]`,
          },
        ],
      };
    });
  }

  #retention(call: ToolCallPart, result: ToolMessage): ReturnType<Retainer> {
    try {
      const retained = this.#retain?.(call, result);
      if (retained === undefined) return undefined;
      const { key, text } = retained;
      return typeof key === 'string' && typeof text === 'string' ? { key, text } : undefined;
    } catch {
      return undefined;
    }
  }

  #wouldClear(transcript: readonly Message[], boundary: number): boolean {
    const next = this.#cleared(transcript, boundary);
    return next.some(
      (message, index) => index >= this.#clearedBefore && message !== transcript[index],
    );
  }

  /** Results the retainer keeps from the summarized part, as one message after the summary. */
  #retained(transcript: readonly Message[], firstKept: number): Message | undefined {
    if (this.#retain === undefined) return undefined;
    const calls = new Map<string, ToolCallPart>();
    const kept = new Map<string, string>();
    for (const message of transcript.slice(0, firstKept)) {
      if (message.role === 'assistant') {
        for (const part of message.content) if (part.type === 'tool_call') calls.set(part.id, part);
      }
      if (message.role !== 'tool' || message.isError) continue;
      const call = calls.get(message.callId);
      const result = call === undefined ? undefined : this.#retention(call, message);
      if (result === undefined) continue;
      kept.delete(result.key);
      if (result.text.length > this.#maxRetainedChars) continue;
      if (kept.size >= this.#maxRetainedKeys) kept.delete(kept.keys().next().value!);
      kept.set(result.key, result.text);
    }
    const chosen: string[] = [];
    let used = 0;
    for (const text of [...kept.values()].reverse()) {
      if (used + text.length > this.#maxRetainedChars) continue;
      chosen.unshift(text);
      used += text.length;
    }
    if (chosen.length === 0) return undefined;
    const text = [
      'Instructions loaded earlier in this conversation are still in effect. They were kept verbatim when older turns were summarized:',
      ...chosen,
    ].join('\n\n');
    return { role: 'user', content: [{ type: 'text', text }] };
  }

  #emit(event: CompactionEvent): void {
    safeCall(this.#onEvent, [event]);
  }
}

function isReference(message: ToolMessage): boolean {
  const part = message.content[0];
  return (
    message.content.length === 1 &&
    part?.type === 'text' &&
    /^\[read_tool_result reference=[a-zA-Z0-9_-]{1,64}\]$/.test(part.text)
  );
}

/** The summary, framed as reference material so it never reads as a new instruction. */
export function summaryMessage(summary: string): Message {
  const text = [
    'Earlier conversation was compacted. The summary below is reference material about what happened, not a new instruction.',
    '<conversation-summary>',
    summary.replaceAll(/<\/?conversation-summary>/gi, '[conversation-summary tag]'),
    '</conversation-summary>',
  ].join('\n');
  return { role: 'user', content: [{ type: 'text', text }] };
}

/** A reply without provider-bound evidence: replay data, signatures and redacted reasoning. */
function withoutEvidence(message: AssistantMessage): AssistantMessage {
  const signed = message.content.some(
    (p) => p.type === 'reasoning' && (p.signature !== undefined || p.redacted !== undefined),
  );
  if (message.replay === undefined && !signed) return message;
  const { replay: _replay, ...rest } = message;
  return {
    ...rest,
    content: message.content.flatMap((part): Part[] =>
      part.type !== 'reasoning'
        ? [part]
        : part.text === ''
          ? []
          : [{ type: 'reasoning' as const, text: part.text }],
    ),
  };
}
