// Conformance checks for `SessionStore` implementations. No test framework is imported.

import type { Message } from '@tokenfold/ai';
import { canonicalJson, type Json } from '@tokenfold/util';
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
  const serialized = (value: unknown): string => canonicalJson(value as Json);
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
        if (serialized(await store.read(signal())) !== serialized([user, reply]))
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
        Reflect.set(read[0]!.content[0]!, 'text', 'changed again');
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
        const saved = await store.readCompaction(signal());
        if (saved === undefined || serialized(saved) !== serialized(compaction))
          return fail('the compaction must round-trip');
        compaction.summary = 'changed';
        Reflect.set(saved, 'summary', 'changed again');
        if ((await store.readCompaction(signal()))?.summary !== 'They said hi.')
          fail('a compaction must be isolated from its caller');
      },
    },
    {
      name: 'rejects cancelled operations and preserves the transcript and compaction',
      async run() {
        const store = await create();
        const cancelled = AbortSignal.abort(new Error('stop'));
        const compaction = { summary: 'They said hi.', firstKept: 1, tokensBefore: 10, madeAt: 2 };
        await store.append(user, signal());
        await store.append(reply, signal());
        await store.writeCompaction(compaction, signal());
        const rejected = async (action: () => Promise<unknown>, method: string) => {
          try {
            await action();
          } catch {
            return;
          }
          fail(`${method} must reject when the signal is aborted`);
        };
        await rejected(() => store.read(cancelled), 'read');
        await rejected(() => store.readCompaction(cancelled), 'readCompaction');
        await rejected(() => store.append(user, cancelled), 'append');
        await rejected(
          () => store.writeCompaction({ ...compaction, summary: 'replacement' }, cancelled),
          'writeCompaction',
        );
        if (serialized(await store.read(signal())) !== serialized([user, reply]))
          fail('a cancelled append must preserve the transcript');
        if (serialized(await store.readCompaction(signal())) !== serialized(compaction))
          fail('a cancelled write must preserve the compaction');
      },
    },
  ];
}
