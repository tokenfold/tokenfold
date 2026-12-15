import type { Message } from '@tokenfold/ai';
import { requireInteger, TokenfoldError } from '@tokenfold/util';
import type { Checkpointer } from './types.ts';

/** Keeps saved messages in memory. For tests and short-lived runs. */
export class MemoryCheckpointer implements Checkpointer {
  readonly maxMessages: number;
  readonly #messages: Message[] = [];

  #closed = false;

  constructor(options: { maxMessages?: number } = {}) {
    this.maxMessages = requireInteger(options.maxMessages ?? 10_000, 'maxMessages', { min: 1 });
  }

  async save(message: Message, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.#checkWritable();
    const saved = structuredClone(message);
    signal.throwIfAborted();
    this.#checkWritable();
    this.#messages.push(saved);
  }

  #checkWritable(): void {
    if (this.#closed) throw new TokenfoldError('closed', 'The checkpointer is closed.');
    if (this.#messages.length >= this.maxMessages) {
      throw new TokenfoldError(
        'checkpoint_full',
        `MemoryCheckpointer holds at most ${this.maxMessages} messages.`,
      );
    }
  }

  close(): void {
    this.#closed = true;
    this.#messages.length = 0;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  get messages(): readonly Message[] {
    return structuredClone(this.#messages);
  }
}
