import { BoundedQueue } from '@tokenfold/util';
import type { Judge } from './types.ts';

/** One request a `StaticJudge` received. */
export interface JudgeRequest {
  readonly system: string;
  readonly user: string;
}

/**
 * A `Judge` that answers from a script, for tests. Given a list, it replies with each entry in turn
 * and repeats the last one. It records what it was asked, and rejects with the abort reason when
 * the signal is aborted.
 */
export class StaticJudge implements Judge {
  readonly #replies: string[];
  readonly #requests: BoundedQueue<JudgeRequest>;
  #answered = 0;

  /** `maxRequests` bounds the recorded requests; older ones are dropped. Defaults to 1,000. */
  constructor(replies: string | readonly string[], options: { maxRequests?: number } = {}) {
    const list = typeof replies === 'string' ? [replies] : [...(replies ?? [])];
    if (list.length === 0 || list.some((reply) => typeof reply !== 'string'))
      throw new TypeError('replies must be one or more strings.');
    this.#replies = list;
    this.#requests = new BoundedQueue({ maxItems: options.maxRequests ?? 1000 });
  }

  /** The requests received, oldest first. */
  get requests(): readonly JudgeRequest[] {
    return structuredClone(this.#requests.toArray());
  }

  async judge(request: {
    readonly system: string;
    readonly user: string;
    readonly signal: AbortSignal;
  }): Promise<string> {
    request.signal.throwIfAborted();
    const recorded = { system: request.system, user: request.user };
    request.signal.throwIfAborted();
    this.#requests.push(recorded);
    const index = Math.min(this.#answered++, this.#replies.length - 1);
    return this.#replies[index]!;
  }

  close(): void {
    this.#requests.close();
    this.#replies.length = 0;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
