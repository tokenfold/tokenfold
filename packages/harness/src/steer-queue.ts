import type { SteeringSource } from '@tokenfold/agent';
import type { UserMessage } from '@tokenfold/ai';
import { requireInteger, requireOneOf, TokenfoldError } from '@tokenfold/util';
import { copyMessage } from './copy-message.ts';
import { checkPromptSize, type PromptLimits, promptLimits } from './prompt-limits.ts';

interface Steer {
  readonly message: UserMessage;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * Messages a person sends while a run is working, delivered at the start of the next turn:
 * `one-at-a-time` (the default) gives each its own turn; `all` delivers everything queued at once.
 */
export class SteerQueue implements SteeringSource {
  readonly maxQueued: number;
  #mode: 'one-at-a-time' | 'all';
  #queue: Steer[] = [];
  #run: object | undefined;
  #disposed = false;
  readonly #limits: PromptLimits;

  constructor(options: {
    maxQueued: number;
    mode?: 'one-at-a-time' | 'all';
    /** Most characters of text in one message. Defaults to 1,000,000. */
    maxPromptChars?: number;
    /** Most decoded bytes of images in one message. Defaults to 20 MiB. */
    maxPromptImageBytes?: number;
  }) {
    this.maxQueued = requireInteger(options?.maxQueued, 'maxQueued', { min: 1 });
    this.#limits = promptLimits(options);
    this.#mode = requireOneOf(options.mode ?? 'one-at-a-time', 'mode', ['one-at-a-time', 'all']);
  }

  get mode(): 'one-at-a-time' | 'all' {
    return this.#mode;
  }

  set mode(value: 'one-at-a-time' | 'all') {
    this.#mode = requireOneOf(value, 'mode', ['one-at-a-time', 'all']);
  }

  /** Accept steering for a run that has started. Throws `closed` once the queue is disposed. */
  open(): void {
    if (this.#disposed) throw closedError();
    this.#run ??= {};
  }

  /** The run ended: anything not delivered is refused. */
  close(
    reason: unknown = new TokenfoldError(
      'steer_not_delivered',
      'The run ended before the message was delivered.',
    ),
  ): void {
    this.#run = undefined;
    for (const steer of this.#queue.splice(0)) steer.reject(reason);
  }

  /** Queues a message; resolves when it is handed to the run, rejects if the run ends first. */
  async push(message: UserMessage, signal?: AbortSignal): Promise<void> {
    const run = this.#run;
    const check = (): void => {
      signal?.throwIfAborted();
      if (this.#disposed) throw closedError();
      if (!run || this.#run !== run)
        throw new TokenfoldError('not_running', 'There is no running prompt to steer.');
      if (this.#queue.length >= this.maxQueued)
        throw new TokenfoldError('queue_full', 'Too many steering messages are waiting.');
    };
    check();
    const saved = copyMessage(() => message);
    if (saved?.role !== 'user' || !Array.isArray(saved.content))
      throw new TypeError('A prompt must be text or a user message.');
    checkPromptSize(saved, this.#limits);
    check();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const entry = { message: saved, resolve, reject };
    const onAbort = (): void => {
      const index = this.#queue.indexOf(entry);
      if (index < 0) return;
      this.#queue.splice(index, 1);
      reject(signal?.reason);
    };
    this.#queue.push(entry);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await promise;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Refuses undelivered messages and closes the queue for good: `open` and `push` then fail with `closed`. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#disposed = true;
    this.close(closedError());
  }

  async take(signal?: AbortSignal): Promise<readonly UserMessage[]> {
    signal?.throwIfAborted();
    const taken = this.mode === 'all' ? this.#queue.splice(0) : this.#queue.splice(0, 1);
    for (const steer of taken) steer.resolve();
    return taken.map((steer) => steer.message);
  }

  get size(): number {
    return this.#queue.length;
  }
}

function closedError(): TokenfoldError {
  return new TokenfoldError('closed', 'The steering queue is closed.');
}
