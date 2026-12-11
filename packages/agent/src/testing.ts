// Test helpers for code built on the agent loop.

import type { Message } from '@tokenfold/ai';
import { canonicalJson, type Json } from '@tokenfold/util';
import type { AgentEvent, AgentObserver, Checkpointer } from './types.ts';

/** Collects every event a run emits. */
export class RecordingObserver implements AgentObserver {
  readonly events: AgentEvent[] = [];

  onEvent(event: AgentEvent): void {
    this.events.push(event);
  }

  /** Events of one type, typed. */
  of<T extends AgentEvent['type']>(type: T): Extract<AgentEvent, { type: T }>[] {
    return this.events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
  }
}

/** One conformance check: throws when an implementation breaks its contract. */
export interface ConformanceCase {
  readonly name: string;
  run(): Promise<void>;
}

/** Checks every `Checkpointer` should pass. `read` returns what the checkpointer holds. */
export function checkpointerConformance(
  create: () => { checkpointer: Checkpointer; read(): Promise<readonly Message[]> },
): ConformanceCase[] {
  const fail = (message: string): never => {
    throw new Error(`Checkpointer contract: ${message}`);
  };
  const serialized = (messages: readonly Message[]): string =>
    canonicalJson(messages as unknown as Json);
  const user: Message = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
  return [
    {
      name: 'keeps messages in the order saved',
      async run() {
        const { checkpointer, read } = create();
        const reply: Message = { role: 'assistant', content: [{ type: 'text', text: 'hello' }] };
        await checkpointer.save(user, new AbortController().signal);
        await checkpointer.save(reply, new AbortController().signal);
        const saved = await read();
        if (serialized(saved) !== serialized([user, reply]))
          fail('messages must be kept in order, unchanged');
      },
    },
    {
      name: 'reads an isolated snapshot of saved messages',
      async run() {
        const { checkpointer, read } = create();
        const signal = new AbortController().signal;
        await checkpointer.save(user, signal);
        const snapshot = await read();
        await checkpointer.save(user, signal);
        if (snapshot.length !== 1) fail('later saves must not change an earlier snapshot');
        Reflect.set(snapshot[0]!.content[0]!, 'text', 'edited');
        Reflect.set(snapshot, 'length', 0);
        const saved = await read();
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
      async run() {
        const { checkpointer, read } = create();
        await checkpointer.save(user, new AbortController().signal);
        const controller = new AbortController();
        controller.abort(new Error('stop'));
        try {
          await checkpointer.save(user, controller.signal);
        } catch {
          if (serialized(await read()) !== serialized([user]))
            fail('a cancelled save must preserve the transcript');
          return;
        }
        fail('save must reject when the signal is aborted');
      },
    },
    {
      name: 'is not affected by later changes to a saved message',
      async run() {
        const { checkpointer, read } = create();
        const message = { role: 'user', content: [{ type: 'text', text: 'before' }] } as {
          role: 'user';
          content: { type: 'text'; text: string }[];
        };
        await checkpointer.save(message, new AbortController().signal);
        message.content[0]!.text = 'after';
        const saved = await read();
        if (
          saved.length !== 1 ||
          saved[0]?.content[0]?.type !== 'text' ||
          saved[0].content[0].text !== 'before'
        )
          fail('a saved message must not change afterwards');
      },
    },
  ];
}
