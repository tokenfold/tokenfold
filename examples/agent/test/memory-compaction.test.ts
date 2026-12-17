import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ContextOverflowError, type Message, messageText, userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
import { Compactor, Harness, MemorySessionStore } from '@tokenfold/harness';
import { MemoryContext, MemoryRecordStore } from '@tokenfold/memory';

const signal = new AbortController().signal;
const question = 'Who reads the release?';
const record = { id: 'audience', kind: 'entity', text: 'Developers read the release.' } as const;

for (const overflow of [true, false])
  it(`queries the original question after ${overflow ? 'overflow recovery' : 'automatic compaction'} on resume`, async () => {
    const history: Message[] = [
      userMessage('Earlier work. '.repeat(1800)),
      { role: 'assistant', content: [{ type: 'text', text: 'Reviewed.' }] },
      userMessage(question),
      {
        role: 'assistant',
        content: [{ type: 'tool_call', name: 'read_file', id: 'a', arguments: {} }],
      },
      { role: 'tool', callId: 'a', content: [{ type: 'text', text: 'done '.repeat(100) }] },
    ];
    const store = new MemorySessionStore({ messages: history });
    const memory = new MemoryRecordStore();
    await memory.put('team', record, signal);
    const queries: string[] = [];
    const context = new MemoryContext(
      {
        async search(scope, query, s) {
          queries.push(query.text);
          return memory.search(scope, query, s);
        },
      },
      { scope: 'team' },
    );
    const model = new ScriptedModel([
      ...(overflow ? [{ error: new ContextOverflowError('scripted') }] : []),
      textReply('Ready'),
    ]);
    const compactor = new Compactor({
      store,
      contextWindow: overflow ? 100000 : 4096,
      keepRecentTokens: 1,
      summarizer: new ScriptedModel([textReply('Earlier work complete.')]),
    });
    const harness = new Harness({
      store,
      context,
      compactor,
      agent: { model, limits: { maxTurns: 1 } },
    });
    try {
      await harness.resume(signal);
      assert.equal(compactor.compaction?.firstKept, 3);
      assert.deepEqual(queries, overflow ? [question, question] : [question]);
      const visible = model.requests.at(-1)!.messages;
      assert.deepEqual(
        visible.map((m) => m.role),
        ['user', 'user', 'assistant', 'tool'],
      );
      assert.match(messageText(visible[0]!), /Earlier work complete/);
      assert.match(messageText(visible[1]!), /Developers read the release/);
      assert.ok(!visible.map(messageText).includes(question));
      assert.deepEqual((await store.read(signal)).slice(0, -1), history);
    } finally {
      await harness.close();
    }
  });

it('honors revoked memory access before an overflow retry', async () => {
  let reads = 0;
  const memory = new MemoryRecordStore({
    policy: {
      async allow(_, op) {
        return op !== 'read' || ++reads === 1;
      },
    },
  });
  await memory.put('team', record, signal);
  const store = new MemorySessionStore({ messages: [userMessage('Earlier question')] });
  const model = new ScriptedModel([
    { error: new ContextOverflowError('scripted') },
    textReply('unexpected'),
  ]);
  const compactor = new Compactor({
    store,
    contextWindow: 4096,
    keepRecentTokens: 1,
    summarizer: new ScriptedModel([textReply('Earlier work')]),
  });
  const harness = new Harness({
    store,
    context: new MemoryContext(memory, { scope: 'team' }),
    compactor,
    agent: { model, limits: { maxTurns: 1 } },
  });
  try {
    await assert.rejects(harness.prompt(question, signal), { code: 'denied' });
    assert.equal(model.requests.length, 1);
    assert.equal(reads, 2);
  } finally {
    await harness.close();
  }
});

it('does not prepare context again when there is nothing to compact', async () => {
  let preparations = 0;
  const context = new MemoryContext(new MemoryRecordStore(), {
    scope: 'team',
    onReferences() {
      preparations++;
    },
  });
  const store = new MemorySessionStore();
  const model = new ScriptedModel([{ error: new ContextOverflowError('scripted') }]);
  const compactor = new Compactor({
    store,
    contextWindow: 4096,
    summarizer: new ScriptedModel([]),
  });
  const harness = new Harness({
    store,
    context,
    compactor,
    agent: { model, limits: { maxTurns: 1 } },
  });
  try {
    await assert.rejects(harness.prompt(question, signal), ContextOverflowError);
    assert.equal(preparations, 1);
    assert.equal(model.requests.length, 1);
  } finally {
    await harness.close();
  }
});

it('does not query a synthetic user message when a restored transcript has no user input', async () => {
  const context = new MemoryContext(
    {
      async search() {
        throw new Error('unexpected query');
      },
    },
    { scope: 'team' },
  );
  const store = new MemorySessionStore({
    messages: [
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier work. '.repeat(1800) }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_call', name: 'read_file', id: 'a', arguments: {} }],
      },
      { role: 'tool', callId: 'a', content: [{ type: 'text', text: 'done' }] },
    ],
  });
  const model = new ScriptedModel([textReply('Ready')]);
  const compactor = new Compactor({
    store,
    contextWindow: 4096,
    keepRecentTokens: 1,
    summarizer: new ScriptedModel([textReply('Earlier work')]),
  });
  const harness = new Harness({
    store,
    context,
    compactor,
    agent: { model, limits: { maxTurns: 1 } },
  });
  try {
    await harness.resume(signal);
    assert.ok(compactor.compaction);
    assert.equal(model.requests.length, 1);
  } finally {
    await harness.close();
  }
});
