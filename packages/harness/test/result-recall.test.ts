import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  Agent,
  LexicalToolSelector,
  MemoryCheckpointer,
  TaskBudget,
  WindowProgressDetector,
} from '@tokenfold/agent';
import { messageText, userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { ManualClock } from '@tokenfold/util';
import {
  Compactor,
  Harness,
  MemorySessionStore,
  MemoryToolResultStore,
  OffloadingResultFilter,
  ReadToolResultTool,
} from '../src/index.ts';
import { toolResultStoreConformance } from '../src/testing.ts';

const signal = new AbortController().signal;
const ctx = { callId: 'a', operationId: 'a', signal, progress() {}, endRun() {}, stopRun() {} };
for (const c of toolResultStoreConformance(() => new MemoryToolResultStore()))
  it(c.name, () => c.run());
it('recalls scoped pages without leaking structured data, re-offloading or repeating the action', async () => {
  const clock = new ManualClock();
  const store = new MemoryToolResultStore({ clock, ttlMs: 5, maxItems: 1 });
  const filter = new OffloadingResultFilter({ store, scope: 'a', thresholdChars: 3 });
  const tool = new ReadToolResultTool({ store, scope: 'a', maxChars: 4 });
  const call = { name: 'issue_refund', callId: 'x', input: {} };
  const filtered = await filter.filter(
    call,
    { content: [{ type: 'text', text: '0123456789' }], structured: { secret: true } },
    signal,
  );
  const reference = /reference=(\w+)/.exec(JSON.stringify(filtered))![1]!;
  const page = await tool.execute({ reference, offset: 3, limit: 3 }, ctx);
  assert.deepEqual(page.content[1], { type: 'text', text: '345' });
  assert.ok(!JSON.stringify(page).includes('secret'));
  assert.equal(await filter.filter({ ...call, name: tool.name }, page, signal), page);
  assert.equal(
    (await new ReadToolResultTool({ store, scope: 'b' }).execute({ reference }, ctx)).isError,
    true,
  );
  await assert.rejects(tool.execute({ reference, limit: 5 }, ctx), RangeError);
  await assert.rejects(store.put('a', page, signal), { code: 'store_full' });
  clock.advance(5);
  assert.equal((await tool.execute({ reference }, ctx)).isError, true);
  store.close();
  await assert.rejects(store.get('a', reference, signal), { code: 'closed' });
});
it('charges summary tokens and blocks inference when the shared request budget runs out', async () => {
  const summary = new ScriptedModel([textReply('short', { inputTokens: 500, outputTokens: 4 })]);
  const store = new MemorySessionStore();
  const messages = [userMessage('test '.repeat(5000)), userMessage('latest')];
  for (const m of messages) await store.append(m, signal);
  const context = new Compactor({
    store,
    contextWindow: 4096,
    keepRecentTokens: 1,
    summarizer: summary,
  });
  const model = new ScriptedModel([]);
  const agent = new Agent({ model, context, limits: { maxTurns: 2 } });
  const run = await agent.run({
    messages,
    taskBudget: new TaskBudget({ maxRequests: 1 }),
    checkpointer: new MemoryCheckpointer(),
    signal,
  });
  assert.deepEqual(run.usage, { inputTokens: 500, outputTokens: 4 });
  assert.equal(run.taskUsage?.requests, 1);
  assert.equal(run.end.limit, 'task');
  assert.equal(model.requests.length, 0);
});
it('uses the gated reader to recover a receipt after one write', async () => {
  const access = { store: new MemoryToolResultStore(), scope: 'request' };
  const calls: string[] = [];
  let writes = 0;
  const model = new ScriptedModel((request, i) => {
    if (i === 0) return toolCallReply('refund', {}, 'a');
    const last = messageText(request.messages.at(-1)!);
    if (i === 1) {
      const reference = /reference=(\w+)/.exec(last)?.[1];
      assert.ok(reference);
      return toolCallReply('read_tool_result', { reference, offset: 5000 }, 'b');
    }
    assert.match(last, /paid/);
    return textReply('confirmed');
  });
  const agent = new Agent({
    model,
    limits: { maxTurns: 3 },
    selector: new LexicalToolSelector({ limit: 2, alwaysInclude: ['read_tool_result'] }),
    tools: [
      {
        name: 'refund',
        description: 'Issue a refund',
        parameters: { type: 'object' },
        async execute() {
          writes++;
          return `${'x'.repeat(5000)}paid`;
        },
      },
      new ReadToolResultTool(access),
    ],
    resultFilter: new OffloadingResultFilter(access),
    gate: {
      async check(call) {
        calls.push(call.name);
        return { allow: true };
      },
    },
  });
  const r = await agent.run({
    messages: [userMessage('refund')],
    checkpointer: new MemoryCheckpointer(),
    signal,
  });
  assert.equal(r.end.reason, 'complete');
  assert.equal(writes, 1);
  assert.deepEqual(calls, ['refund', 'read_tool_result']);
});
it('keeps only recent saved references through clearing, summary and restoration', async () => {
  const store = new MemorySessionStore();
  for (const id of ['old', 'recent']) {
    await store.append(userMessage('question '.repeat(1200)), signal);
    await store.append(
      { role: 'assistant', content: [{ type: 'tool_call', name: 'refund', arguments: {}, id }] },
      signal,
    );
    await store.append(
      {
        role: 'tool',
        callId: id,
        content: [{ type: 'text', text: `[read_tool_result reference=${id}]` }],
      },
      signal,
    );
  }
  await store.append(userMessage('latest'), signal);
  const messages = await store.read(signal);
  const options = {
    store,
    contextWindow: 4096,
    keepRecentTokens: 1,
    maxResultReferences: 1,
    clearToolResults: { minChars: 0 },
    summarizer: new ScriptedModel([textReply('No reference in this summary.')]),
  };
  for (const maxResultReferences of [1, 1, 0]) {
    const context = new Compactor({ ...options, maxResultReferences });
    const visible = await context.prepare(messages, signal);
    const text = visible.map(messageText).join(' ');
    assert.equal(text.includes('reference=recent'), maxResultReferences === 1);
    assert.ok(!text.includes('reference=old'));
    assert.equal(messageText(visible.at(-1)!), 'latest');
  }
});

it('recognizes unchanged offloaded observations without consuming additional slots', async () => {
  const store = new MemoryToolResultStore({ maxItems: 1 });
  const model = new ScriptedModel((_, i) => toolCallReply('status', {}, String(i)));
  const agent = new Agent({
    model,
    limits: { maxTurns: 6 },
    tools: [
      {
        name: 'status',
        description: 'Read status',
        parameters: { type: 'object' },
        async execute() {
          return 'pending'.repeat(1000);
        },
      },
    ],
    progress: new WindowProgressDetector(),
    resultFilter: new OffloadingResultFilter({ scope: 's', store }),
  });
  const result = await agent.run({
    messages: [userMessage('status')],
    checkpointer: new MemoryCheckpointer(),
    signal,
  });
  assert.equal(result.end.reason, 'stalled');
  assert.equal(model.requests.length, 3);
});
it('never shares equal results between scopes or reuses expired references', async () => {
  const clock = new ManualClock();
  const store = new MemoryToolResultStore({ ttlMs: 10, clock });
  const result = { content: [{ type: 'text', text: 'saved' }] } as const;
  const first = await store.put('a', result, signal);
  assert.notEqual(await store.put('b', result, signal), first);
  clock.advance(5);
  assert.equal(await store.put('a', result, signal), first);
  clock.advance(5);
  assert.equal(await store.get('a', first, signal), undefined);
  assert.notEqual(await store.put('a', result, signal), first);
});
it('recovers a partially recorded truncation and allows a new user turn', async () => {
  const store = new MemorySessionStore();
  await store.append(
    {
      role: 'assistant',
      stopReason: 'length',
      content: [{ type: 'tool_call', name: 'refund', id: 'x', arguments: {} }],
    },
    signal,
  );
  const model = new ScriptedModel([textReply('new answer')]);
  const harness = new Harness({ store, agent: { model, limits: { maxTurns: 2 } } });
  assert.equal((await harness.resume(signal)).end.reason, 'length');
  assert.equal((await harness.resume(signal)).end.reason, 'length');
  assert.equal(model.requests.length, 0);
  assert.equal((await harness.prompt('new question', signal)).end.reason, 'complete');
  assert.equal(model.requests.length, 1);
});
