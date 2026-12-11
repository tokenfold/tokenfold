import type { Message } from '@tokenfold/ai';
import { requireInteger, TokenfoldError } from '@tokenfold/util';
import type { Checkpointer } from './types.ts';

/** Keeps saved messages in memory. For tests and short-lived runs. */
export class MemoryCheckpointer implements Checkpointer {
  readonly maxMessages: number;
  readonly #messages: Message[] = [];

  constructor(options: { maxMessages?: number } = {}) {
    this.maxMessages = requireInteger(options.maxMessages ?? 10_000, 'maxMessages', { min: 1 });
  }

  async save(message: Message, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.#checkCapacity();
    const saved = structuredClone(message);
    signal.throwIfAborted();
    this.#checkCapacity();
    this.#messages.push(saved);
  }

  #checkCapacity(): void {
    if (this.#messages.length >= this.maxMessages) {
      throw new TokenfoldError(
        'checkpoint_full',
        `MemoryCheckpointer holds at most ${this.maxMessages} messages.`,
      );
    }
  }

  get messages(): readonly Message[] {
    return structuredClone(this.#messages);
  }
}
