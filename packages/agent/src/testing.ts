import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
// Test helpers for code built on the agent loop.

import type { Message } from '@tokenfold/ai';
import { BoundedQueue, canonicalJson, type Json, TokenfoldError } from '@tokenfold/util';
import type { AgentEvent, AgentObserver, Checkpointer } from './types.ts';

/** Records the latest run events. */
export class RecordingObserver implements AgentObserver {
  readonly #events: BoundedQueue<AgentEvent>;

  constructor(options: { maxEvents?: number } = {}) {
    this.#events = new BoundedQueue({ maxItems: options.maxEvents ?? 10_000 });
  }

  get events(): AgentEvent[] {
    return structuredClone(this.#events.toArray());
  }

  close(): void {
    this.#events.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  onEvent(event: AgentEvent): void {
    this.#events.push(structuredClone(event));
  }

  /** Events of one type, typed. */
  of<T extends AgentEvent['type']>(type: T): Extract<AgentEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
  }
}

/** One conformance check: throws when an implementation breaks its contract. */
export type { ConformanceCase } from '@tokenfold/util/testing';

/** Checks every `Checkpointer` should pass. `read` returns what the checkpointer holds. */
export function checkpointerConformance(
  create: (signal?: AbortSignal) => {
    checkpointer: Checkpointer;
    read(signal?: AbortSignal): Promise<readonly Message[]>;
  },
): ConformanceCase[] {
  const fail = (message: string): never => {
    throw new TokenfoldError('conformance_failed', `Checkpointer contract: ${message}`);
  };
  const serialized = (messages: readonly Message[]): string =>
    canonicalJson(messages as unknown as Json);
  const user: Message = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
  return conformanceCases([
    {
      name: 'keeps messages in the order saved',
      async run(signal) {
        const { checkpointer, read } = create(signal);
        const reply: Message = { role: 'assistant', content: [{ type: 'text', text: 'hello' }] };
        await checkpointer.save(user, signal);
        await checkpointer.save(reply, signal);
        const saved = await read(signal);
        if (serialized(saved) !== serialized([user, reply]))
          fail('messages must be kept in order, unchanged');
      },
    },
    {
      name: 'reads an isolated snapshot of saved messages',
      async run(signal) {
        const { checkpointer, read } = create(signal);
        await checkpointer.save(user, signal);
        const snapshot = await read(signal);
        await checkpointer.save(user, signal);
        if (snapshot.length !== 1) fail('later saves must not change an earlier snapshot');
        Reflect.set(snapshot[0]!.content[0]!, 'text', 'edited');
        Reflect.set(snapshot, 'length', 0);
        const saved = await read(signal);
        if (
          saved.length !== 2 ||
          saved[0]?.content[0]?.type !== 'text' ||
          saved[0].content[0].text !== 'hi'
        )
          fail('editing a snapshot must not change saved messages');
      },
    },
    {
      name: 'refuses to save after the signal aborts',
      async run(signal) {
        const { checkpointer, read } = create(signal);
        await checkpointer.save(user, signal);
        const controller = new AbortController();
        controller.abort(new Error('stop'));
        try {
          await checkpointer.save(user, controller.signal);
        } catch {
          if (serialized(await read(signal)) !== serialized([user]))
            fail('a cancelled save must preserve the transcript');
          return;
        }
        fail('save must reject when the signal is aborted');
      },
    },
    {
      name: 'is not affected by later changes to a saved message',
      async run(signal) {
        const { checkpointer, read } = create(signal);
        const message = { role: 'user', content: [{ type: 'text', text: 'before' }] } as {
          role: 'user';
          content: { type: 'text'; text: string }[];
        };
        await checkpointer.save(message, signal);
        message.content[0]!.text = 'after';
        const saved = await read(signal);
        if (
          saved.length !== 1 ||
          saved[0]?.content[0]?.type !== 'text' ||
          saved[0].content[0].text !== 'before'
        )
          fail('a saved message must not change afterwards');
      },
    },
  ]);
}
