// Conformance checks for `SessionStore` implementations. No test framework is imported.

import type { Message } from '@tokenfold/ai';
import type { SessionStore } from './session-store.ts';

export interface ConformanceCase {
  readonly name: string;
  run(): Promise<void>;
}

/** Checks every `SessionStore` should pass. `create` returns an empty store. */
export function sessionStoreConformance(
  create: () => SessionStore | Promise<SessionStore>,
): ConformanceCase[] {
  const fail = (message: string): never => {
    throw new Error(`SessionStore contract: ${message}`);
  };
  const user: Message = { role: 'user', content: [{ type: 'text', text: 'hi' }] };
  const reply: Message = { role: 'assistant', content: [{ type: 'text', text: 'hello' }] };
  const signal = (): AbortSignal => new AbortController().signal;
  return [
    {
      name: 'starts empty and keeps messages in order, unchanged',
      async run() {
        const store = await create();
        if ((await store.read(signal())).length !== 0) fail('a new store must be empty');
        await store.append(user, signal());
        await store.append(reply, signal());
        if (JSON.stringify(await store.read(signal())) !== JSON.stringify([user, reply]))
          fail('messages must round-trip in order');
      },
    },
    {
      name: 'is not changed through returned or appended objects',
      async run() {
        const store = await create();
        const message = structuredClone(user) as unknown as { content: { text: string }[] };
        await store.append(message as unknown as Message, signal());
        message.content[0]!.text = 'changed';
        const read = (await store.read(signal())) as unknown as { content: { text: string }[] }[];
        if (read[0]!.content[0]!.text !== 'hi') fail('an appended message must be copied');
        read[0]!.content[0]!.text = 'changed again';
        if (JSON.stringify(await store.read(signal())).includes('changed'))
          fail('read must return a copy');
      },
    },
    {
      name: 'stores and returns the compaction',
      async run() {
        const store = await create();
        if ((await store.readCompaction(signal())) !== undefined)
          fail('a new store has no compaction');
        await store.append(user, signal());
        await store.append(reply, signal());
        const compaction = { summary: 'They said hi.', firstKept: 1, tokensBefore: 10, madeAt: 2 };
        await store.writeCompaction(compaction, signal());
        if (JSON.stringify(await store.readCompaction(signal())) !== JSON.stringify(compaction))
          fail('the compaction must round-trip');
      },
    },
    {
      name: 'refuses to write after the signal aborts',
      async run() {
        const store = await create();
        const controller = new AbortController();
        controller.abort(new Error('stop'));
        try {
          await store.append(user, controller.signal);
        } catch {
          return;
        }
        fail('append must reject when the signal is aborted');
      },
    },
  ];
}
