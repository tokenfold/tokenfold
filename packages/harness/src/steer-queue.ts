import type { SteeringSource } from '@tokenfold/agent';
import type { UserMessage } from '@tokenfold/ai';
import { requireInteger, requireOneOf, TokenfoldError } from '@tokenfold/util';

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
  #open = false;

  constructor(options: { maxQueued: number; mode?: 'one-at-a-time' | 'all' }) {
    this.maxQueued = requireInteger(options.maxQueued, 'maxQueued');
    this.#mode = requireOneOf(options.mode ?? 'one-at-a-time', 'mode', ['one-at-a-time', 'all']);
  }

  get mode(): 'one-at-a-time' | 'all' {
    return this.#mode;
  }

  set mode(value: 'one-at-a-time' | 'all') {
    this.#mode = requireOneOf(value, 'mode', ['one-at-a-time', 'all']);
  }

  /** Accept steering for a run that has started. */
  open(): void {
    this.#open = true;
  }

  /** The run ended: anything not delivered is refused. */
  close(
    reason: unknown = new TokenfoldError(
      'steer_not_delivered',
      'The run ended before the message was delivered.',
    ),
  ): void {
    this.#open = false;
    for (const steer of this.#queue.splice(0)) steer.reject(reason);
  }

  /** Queues a message; resolves when it is handed to the run, rejects if the run ends first. */
  push(message: UserMessage): Promise<void> {
    if (!this.#open)
      return Promise.reject(
        new TokenfoldError('not_running', 'There is no running prompt to steer.'),
      );
    if (this.#queue.length >= this.maxQueued)
      return Promise.reject(
        new TokenfoldError('queue_full', 'Too many steering messages are waiting.'),
      );
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.#queue.push({ message: structuredClone(message), resolve, reject });
    return promise;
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
