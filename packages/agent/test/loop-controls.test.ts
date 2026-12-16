import assert from 'node:assert/strict';
import { it } from 'node:test';
import { messageText, userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import {
  Agent,
  LexicalToolSelector,
  MemoryCheckpointer,
  MemoryTaskBudgetStore,
  TaskBudget,
  type Tool,
  WindowProgressDetector,
} from '../src/index.ts';
import { taskBudgetStoreConformance } from '../src/testing.ts';
import { parseFrame } from '../src/wire/index.ts';

const signal = new AbortController().signal;
const input = () => ({
  signal,
  messages: [userMessage('read files')],
  checkpointer: new MemoryCheckpointer(),
});
const tool: Tool = {
  name: 'read_files',
  description: 'Read documents',
  parameters: {},
  async execute() {
    return 'unchanged';
  },
};
for (const c of taskBudgetStoreConformance(() => new MemoryTaskBudgetStore()))
  it(c.name, () => c.run());

for (const stopReason of ['refusal', 'length'] as const)
  it(`keeps ${stopReason} distinct on the wire and on recovery`, async () => {
    const model = new ScriptedModel([
      { events: [{ type: 'done', message: { role: 'assistant', content: [], stopReason } }] },
    ]);
    const agent = new Agent({
      model,
      limits: { maxTurns: 1 },
      completion: {
        async check() {
          throw new Error('unexpected');
        },
      },
    });
    const r = await agent.run(input());
    assert.equal(r.end.reason, stopReason);
    assert.deepEqual(parseFrame({ v: 1, pos: '1', event: r.end }).event, r.end);
    assert.deepEqual(
      (await agent.run({ ...input(), messages: r.messages, recoverAnswer: true })).end,
      r.end,
    );
  });
it('rechecks a rejected answer with persisted feedback inside the turn budget', async () => {
  const model = new ScriptedModel([textReply('partial'), textReply('done')]);
  const agent = new Agent({
    model,
    limits: { maxTurns: 2 },
    completion: {
      async check(messages) {
        return messageText(messages.at(-1)!) === 'done'
          ? { action: 'accept' }
          : { action: 'continue', feedback: 'finish' };
      },
    },
  });
  const r = await agent.run(input());
  assert.equal(r.end.reason, 'complete');
  assert.deepEqual(r.added.map(messageText), ['partial', 'finish', 'done']);
  assert.equal(messageText(model.requests[1]!.messages.at(-1)!), 'finish');
});
it('returns needs_input and bounds repeated feedback', async () => {
  for (const action of ['needs_input', 'continue'] as const) {
    const model = new ScriptedModel(() => textReply('partial'));
    const r = await new Agent({
      model,
      limits: { maxTurns: 2 },
      completion: {
        async check() {
          return { action, feedback: 'finish' };
        },
      },
    }).run(input());
    assert.equal(r.end.reason, action === 'continue' ? 'limit' : 'needs_input');
    assert.equal(model.requests.length, action === 'continue' ? 2 : 1);
  }
});
it('stops repeated and alternating batches, ignoring call IDs and varying errors', async () => {
  for (const period of [1, 2]) {
    const model = new ScriptedModel((_, i) =>
      toolCallReply(tool.name, { i: i % period }, String(i)),
    );
    const r = await new Agent({
      model,
      tools: [tool],
      limits: { maxTurns: 9 },
      progress: new WindowProgressDetector(),
    }).run(input());
    assert.equal(r.end.reason, 'stalled');
    assert.equal(model.requests.length, 3 * period);
  }
  const model = new ScriptedModel((_, i) => toolCallReply('missing', {}, String(i)));
  const r = await new Agent({
    model,
    limits: { maxTurns: 5 },
    progress: new WindowProgressDetector(),
  }).run(input());
  assert.equal(r.end.reason, 'stalled');
});
it('respects polling exemptions and changes in observations', async () => {
  for (const changing of [true, false]) {
    const model = new ScriptedModel((_, i) => toolCallReply(tool.name, {}, String(i)));
    const r = await new Agent({
      model,
      tools: [
        changing
          ? {
              ...tool,
              async execute(_, ctx) {
                return ctx.callId;
              },
            }
          : tool,
      ],
      limits: { maxTurns: 5 },
      progress: new WindowProgressDetector({ ignore: changing ? [] : [tool.name] }),
    }).run(input());
    assert.equal(r.end.limit, 'turns');
  }
});
it('awaits lexical selection and still gates matching tools', async () => {
  const model = new ScriptedModel([toolCallReply(tool.name, {}), textReply('done')]);
  const selector = new LexicalToolSelector({ limit: 1 });
  let gated = 0;
  const r = await new Agent({
    model,
    tools: [{ ...tool, name: 'other' }, tool],
    limits: { maxTurns: 2 },
    selector: {
      async active(...args) {
        return selector.active(...args);
      },
    },
    gate: {
      async check() {
        gated++;
        return { allow: false, reason: 'denied' };
      },
    },
  }).run(input());
  assert.deepEqual(
    model.requests[0]!.tools?.map((t) => t.name),
    [tool.name],
  );
  assert.equal(gated, 1);
  assert.equal(r.end.reason, 'complete');
});
it('aborts a pending selector without calling the model', async () => {
  const model = new ScriptedModel([]);
  const ctl = new AbortController();
  const agent = new Agent({
    model,
    limits: { maxTurns: 1 },
    selector: {
      active() {
        ctl.abort();
        return new Promise(() => {});
      },
    },
  });
  await assert.rejects(agent.run({ ...input(), signal: ctl.signal }), { name: 'AbortError' });
  assert.equal(model.requests.length, 0);
});
it('restores a task budget across runs and checks it before further inference', async () => {
  const model = new ScriptedModel([textReply('first', { inputTokens: 10, outputTokens: 3 })]);
  const agent = new Agent({ model, limits: { maxTurns: 1 } });
  const taskBudget = new TaskBudget({ maxInputTokens: 10 });
  const r = await agent.run({ ...input(), taskBudget });
  assert.deepEqual(r.taskUsage, { requests: 1, inputTokens: 10, outputTokens: 3 });
  const restored = new TaskBudget({ maxInputTokens: 10 }, new MemoryTaskBudgetStore(r.taskUsage));
  const stopped = await agent.run({ ...input(), taskBudget: restored });
  assert.equal(stopped.end.limit, 'task');
  assert.equal(model.requests.length, 1);
});
it('appends a temporary final note without changing the system prefix', async () => {
  const model = new ScriptedModel([toolCallReply(tool.name, {}), textReply('done')]);
  const r = await new Agent({
    model,
    tools: [tool],
    limits: { maxTurns: 2 },
    finalTurnNote: 'wrap up',
    finalTurnNotePlacement: 'append',
  }).run({ ...input(), system: 'stable' });
  assert.equal(model.requests[1]!.system, 'stable');
  assert.equal(messageText(model.requests[1]!.messages.at(-1)!), 'wrap up');
  assert.ok(!r.messages.map(messageText).includes('wrap up'));
});
it('refuses tool calls attached to truncated answers on fresh and recovered runs', async () => {
  let executions = 0;
  const message = {
    role: 'assistant',
    stopReason: 'length',
    content: [{ type: 'tool_call', name: tool.name, id: 'a', arguments: {} }],
  } as const;
  const model = new ScriptedModel([{ events: [{ type: 'done', message }] }]);
  const agent = new Agent({
    model,
    limits: { maxTurns: 2 },
    tools: [
      {
        ...tool,
        traits: { replaySafe: true },
        async execute() {
          executions++;
          return 'bad';
        },
      },
    ],
  });
  for (const r of [
    await agent.run(input()),
    await agent.run({ ...input(), messages: [message], resume: true }),
  ]) {
    assert.equal(r.end.reason, 'length');
    assert.equal(Agent.unresolvedCalls(r.messages).length, 0);
  }
  assert.equal(executions, 0);
});
it('prevents new and resumed tool effects when the task token limit is spent', async () => {
  const message = {
    role: 'assistant',
    stopReason: 'tool_calls',
    content: [{ type: 'tool_call', name: tool.name, id: 'a', arguments: {} }],
  } as const;
  const model = new ScriptedModel([
    { events: [{ type: 'done', message, usage: { inputTokens: 10, outputTokens: 1 } }] },
  ]);
  let effects = 0;
  const agent = new Agent({
    model,
    limits: { maxTurns: 2 },
    tools: [
      {
        ...tool,
        traits: { replaySafe: true },
        async execute() {
          effects++;
          return 'effect';
        },
      },
    ],
  });
  const taskBudget = new TaskBudget({ maxInputTokens: 10 });
  for (const run of [
    await agent.run({ ...input(), taskBudget }),
    await agent.run({ ...input(), taskBudget, messages: [message], resume: true }),
  ]) {
    assert.equal(run.end.limit, 'task');
    assert.deepEqual(Agent.unresolvedCalls(run.messages), []);
  }
  assert.equal(effects, 0);
});
