import type { ToolCall } from '@tokenfold/agent';
import { BoundedQueue, requireInteger, TokenfoldError } from '@tokenfold/util';
import type { ApprovalAnswer, ApprovalPrompt, Approver } from './policy.ts';

/** One approval request a `ScriptedApprover` received. */
export interface ApprovalRequest {
  readonly call: ToolCall;
  readonly prompt: ApprovalPrompt;
}

/**
 * An in-memory `Approver` for tests: answers requests with the scripted answers, in order, and
 * records each request. Rejects with `script_exhausted` once the answers run out.
 */
export class ScriptedApprover implements Approver {
  readonly #answers: ApprovalAnswer[];
  readonly #requests: BoundedQueue<ApprovalRequest>;

  constructor(
    answers: readonly ApprovalAnswer[],
    options: { maxRequests?: number; maxAnswers?: number } = {},
  ) {
    this.#requests = new BoundedQueue({ maxItems: options.maxRequests ?? 1000 });
    if (!Array.isArray(answers)) throw new TypeError('answers must be an array.');
    const maxAnswers = requireInteger(options.maxAnswers ?? 10_000, 'maxAnswers');
    const count = answers.length;
    if (count > maxAnswers) throw new RangeError(`A script accepts at most ${maxAnswers} answers.`);
    const snapshot: ApprovalAnswer[] = [];
    for (let i = 0; i < count; i++) snapshot.push(answers[i]!);
    this.#answers = structuredClone(snapshot);
  }

  /** The most recent requests, oldest first. */
  get requests(): readonly ApprovalRequest[] {
    return structuredClone(this.#requests.toArray());
  }

  /** Answers not yet given. */
  get remaining(): number {
    return this.#answers.length;
  }

  async approve(
    call: ToolCall,
    prompt: ApprovalPrompt,
    signal: AbortSignal,
  ): Promise<ApprovalAnswer> {
    signal.throwIfAborted();
    const request = structuredClone({ call, prompt });
    signal.throwIfAborted();
    this.#requests.push(request);
    const answer = this.#answers.shift();
    if (answer === undefined)
      throw new TokenfoldError('script_exhausted', 'The scripted approver has no answers left.');
    return structuredClone(answer);
  }

  close(): void {
    this.#answers.length = 0;
    this.#requests.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
