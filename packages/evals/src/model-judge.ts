import { type Clock, isJsonObject, raceAbort, requireInteger, SystemClock } from '@tokenfold/util';
import { EvalDeadline } from './deadline.ts';
import { EvalsError } from './errors.ts';
import type { Judge } from './types.ts';

/** A model as the eval package sees it: anything with `@tokenfold/ai`'s `Model.stream` shape. */
export interface ModelLike {
  stream(request: {
    system?: string;
    messages: readonly { role: 'user'; content: readonly { type: 'text'; text: string }[] }[];
    signal: AbortSignal;
    cache?: false;
    reasoning?: 'low';
  }): AsyncIterable<{
    readonly type: string;
    readonly message?: {
      readonly stopReason?: string;
      readonly interrupted?: boolean;
      readonly content: readonly { readonly type: string; readonly text?: string }[];
    };
  }>;
}

/** Adapts a model to the `Judge` port: one user message in, the reply's text out. */
export class ModelJudge implements Judge {
  readonly #model: ModelLike;

  readonly #clock: Clock;
  readonly #timeoutMs: number;
  readonly #maxEvents: number;
  readonly #maxParts: number;
  readonly #maxReplyChars: number;

  constructor(
    model: ModelLike,
    options: {
      clock?: Clock;
      timeoutMs?: number;
      maxEvents?: number;
      maxParts?: number;
      maxReplyChars?: number;
    } = {},
  ) {
    if (typeof model?.stream !== 'function')
      throw new TypeError('model must have a stream method.');
    this.#clock = options.clock ?? new SystemClock();
    if (typeof this.#clock.now !== 'function' || typeof this.#clock.sleep !== 'function')
      throw new TypeError('clock must be a Clock.');
    this.#timeoutMs = requireInteger(options.timeoutMs ?? 60_000, 'timeoutMs', { min: 1 });
    this.#maxEvents = requireInteger(options.maxEvents ?? 100_000, 'maxEvents', { min: 1 });
    this.#maxParts = requireInteger(options.maxParts ?? 512, 'maxParts', { min: 1 });
    this.#maxReplyChars = requireInteger(options.maxReplyChars ?? 1_000_000, 'maxReplyChars', {
      min: 1,
    });
    this.#model = model;
  }

  async judge(request: { system: string; user: string; signal: AbortSignal }): Promise<string> {
    const deadline = new EvalDeadline(this.#clock, this.#timeoutMs, request.signal);
    try {
      deadline.check();
      const text = await this.#read(request.system, request.user, deadline);
      deadline.check();
      return text;
    } finally {
      deadline.close();
    }
  }

  async #read(system: string, user: string, deadline: EvalDeadline): Promise<string> {
    const { signal } = deadline;
    const events = this.#model
      .stream({
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        signal,
        cache: false,
      })
      [Symbol.asyncIterator]();
    let finished = false;
    try {
      for (let count = 0; count < this.#maxEvents; count++) {
        signal.throwIfAborted();
        const next = await raceAbort(events.next(), signal);
        deadline.check();
        if (next.done) {
          finished = true;
          throw incomplete();
        }
        const event: unknown = next.value;
        if (!isJsonObject(event) || typeof event.type !== 'string') throw incomplete();
        if (event.type === 'done')
          return judgmentText(event.message, this.#maxParts, this.#maxReplyChars);
      }
      throw new EvalsError('judgment_limit', 'The judge model exceeded its event limit.');
    } finally {
      if (!finished && events.return) {
        try {
          await raceAbort(events.return(), signal);
        } finally {
          signal.throwIfAborted();
        }
      }
    }
  }
}

function incomplete(): EvalsError {
  return new EvalsError('incomplete_judgment', 'The judge model did not finish a text reply.');
}

function judgmentText(value: unknown, maxParts: number, maxChars: number): string {
  if (!isJsonObject(value)) throw incomplete();
  const { content, interrupted, stopReason } = value;
  if (
    !Array.isArray(content) ||
    (interrupted !== undefined && interrupted !== false) ||
    (stopReason !== undefined && stopReason !== 'stop')
  )
    throw incomplete();
  if (content.length > maxParts)
    throw new EvalsError('judgment_limit', 'The judge reply exceeds its part limit.');
  let chars = 0;
  const text: string[] = [];
  for (const part of content) {
    if (!isJsonObject(part) || typeof part.type !== 'string' || part.type === 'tool_call')
      throw incomplete();
    if (part.type === 'text') {
      const piece = part.text;
      if (typeof piece !== 'string') throw incomplete();
      chars += piece.length;
      if (chars > maxChars)
        throw new EvalsError('judgment_limit', 'The judge reply exceeds its text limit.');
      text.push(piece);
    }
  }
  return text.join('');
}
