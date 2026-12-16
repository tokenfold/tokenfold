import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ManualClock } from '@tokenfold/util';
import { MemoryContext, MemoryRecordStore } from '../src/index.ts';
import { memoryStoreConformance } from '../src/testing.ts';

const signal = new AbortController().signal;
for (const c of memoryStoreConformance(() => new MemoryRecordStore())) it(c.name, () => c.run());
it('expires scoped records, bounds storage and ranks feedback after relevance', async () => {
  const clock = new ManualClock();
  const store = new MemoryRecordStore({ clock, maxItems: 2, ttlMs: 10 });
  for (const id of ['a', 'b'])
    await store.put('s', { id, text: 'deploy tests', kind: 'workflow' }, signal);
  await assert.rejects(store.put('s', { id: 'c', text: 'more', kind: 'knowledge' }, signal), {
    code: 'store_full',
  });
  await store.rate('s', 'b', true, signal);
  assert.equal((await store.search('s', { text: 'tests' }, signal))[0]?.id, 'b');
  assert.deepEqual(await store.search('s', { text: 'tests missing', minScore: 0.6 }, signal), []);
  assert.deepEqual(await store.search('s', { text: 'tests', kind: 'entity' }, signal), []);
  clock.advance(10);
  assert.equal(await store.get('s', 'b', signal), undefined);
  await store.put('s', { id: 'c', text: 'more', kind: 'knowledge' }, signal);
  store.close();
  await assert.rejects(store.get('s', 'c', signal), { code: 'closed' });
});
it('fails closed on a policy exception and respects cancellation', async () => {
  const store = new MemoryRecordStore({
    policy: {
      async allow() {
        throw new Error('private');
      },
    },
  });
  await assert.rejects(store.get('a', 'x', signal), { code: 'denied' });
  await assert.rejects(store.search('a', { text: 'x' }, AbortSignal.abort()), {
    name: 'AbortError',
  });
});
it('injects bounded references before the latest user question without modifying history', async () => {
  const store = new MemoryRecordStore();
  await store.put('s', { id: 'k', kind: 'knowledge', text: 'Test policy' }, signal);
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'test' }] }];
  const visible = await new MemoryContext(store, { scope: 's' }).prepare(messages, signal);
  assert.equal(messages.length, 1);
  assert.equal(visible.length, 2);
  assert.match(visible[0]!.content[0]!.text, /Test policy/);
  assert.deepEqual(
    await new MemoryContext(store, { scope: 's', maxChars: 4 }).prepare(messages, signal),
    messages,
  );
});
it('cannot commit a pending write after closing or cancelling', async () => {
  const record = { id: 'a', kind: 'entity', text: 'Alice' } as const;
  const store = new MemoryRecordStore();
  const ctl = new AbortController();
  const pending = store.put('s', record, ctl.signal);
  ctl.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(await store.get('s', 'a', signal), undefined);
  const writing = store.put('s', record, signal);
  store.close();
  await assert.rejects(writing, { code: 'closed' });
});

it('reports only the IDs that fit and clears the previous selection on an empty query', async () => {
  const store = new MemoryRecordStore();
  for (const [id, text] of [
    ['big', 'release '.repeat(20)],
    ['private-key', 'release guide'],
  ] as const) {
    await store.put('team', { id, text, kind: 'workflow' }, signal);
  }
  const selections: (readonly string[])[] = [];
  const context = new MemoryContext(store, {
    scope: 'team',
    maxChars: 80,
    onReferences(ids) {
      selections.push(ids);
      throw new Error('ignored');
    },
  });
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'release' }] }];
  const visible = await context.prepare(messages, signal);
  assert.deepEqual(selections, [['private-key']]);
  assert.ok(!JSON.stringify(visible).includes('private-key'));
  assert.match(visible[0]!.content[0]!.text, /release guide/);
  await context.prepare([], signal);
  await context.prepare([{ role: 'user', content: [] }], signal);
  await context.prepare([{ role: 'user', content: [{ type: 'text', text: 'absent' }] }], signal);
  assert.deepEqual(selections, [['private-key'], [], [], []]);
});

it('isolates observer mutations and rejected promises from the prepared context', async () => {
  const store = new MemoryRecordStore();
  await store.put('a', { id: 'release', kind: 'knowledge', text: 'Ship on Fridays.' }, signal);
  const context = new MemoryContext(store, {
    scope: 'a',
    async onReferences(ids) {
      Reflect.set(ids, 'length', 0);
      throw new Error('observer unavailable');
    },
  });
  const result = await context.prepare(
    [{ role: 'user', content: [{ type: 'text', text: 'Ship' }] }],
    signal,
  );
  assert.equal(result.length, 2);
  assert.match(result[0]!.content[0]!.text, /Ship on Fridays/);
});
