import type { Message } from '@tokenfold/ai';
import type { EventDispatcher } from './event-dispatcher.ts';
import { awaitCheckpoint } from './support.ts';
import type { Checkpointer } from './types.ts';

/**
 * The conversation as the run builds it. Every message is saved through the checkpointer before it
 * is added, so storage never lags what the run has acted on.
 */
export class Transcript {
  readonly messages: Message[];
  readonly added: Message[] = [];
  readonly #checkpointer: Checkpointer;
  readonly #events: EventDispatcher;
  readonly #signal: AbortSignal;

  constructor(
    messages: readonly Message[],
    checkpointer: Checkpointer,
    events: EventDispatcher,
    signal: AbortSignal,
  ) {
    this.messages = structuredClone([...messages]);
    this.#checkpointer = checkpointer;
    this.#events = events;
    this.#signal = signal;
  }

  /** Saves, then records and announces. `signal` defaults to the run's; close-out after a stop passes its own. */
  async save(message: Message, signal: AbortSignal = this.#signal): Promise<void> {
    signal.throwIfAborted();
    const write = this.#checkpointer.save(message, signal);
    await awaitCheckpoint(write, signal);
    this.messages.push(message);
    this.added.push(message);
    await this.#events.emit({ type: 'message', message });
  }
}
