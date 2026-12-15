import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type AssistantMessage,
  ContextOverflowError,
  type Message,
  type ToolMessage,
  userMessage,
} from '@tokenfold/ai';
import { ScriptedModel, type ScriptedReply, textReply, toolCallReply } from '@tokenfold/ai/testing';
import {
  Agent,
  type AgentEvent,
  type AgentOptions,
  MemoryCheckpointer,
  type Tool,
  type ToolResult,
} from '../src/index.ts';
import { checkpointerConformance, RecordingObserver } from '../src/testing.ts';

const signal = (): AbortSignal => new AbortController().signal;

function callsReply(ids: readonly string[], name: string): ScriptedReply {
  const message: AssistantMessage = {
    role: 'assistant',
    stopReason: 'tool_calls',
    content: ids.map((id) => ({ type: 'tool_call', id, name, arguments: {} })),
  };
  return { events: [{ type: 'done', message }] };
}

function tool(name: string, run: Tool['execute']): Tool {
  return {
    name,
    description: name,
    parameters: { type: 'object' },
    execute: run,
  };
}

/** Rejects when `work` has not settled within `ms`, so a hang fails instead of stalling the suite. */
async function within<T>(work: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

function agentWith(
  replies: ScriptedReply[],
  options: Partial<AgentOptions> = {},
): { agent: Agent; observer: RecordingObserver; checkpointer: MemoryCheckpointer } {
  const observer = new RecordingObserver();
  const checkpointer = new MemoryCheckpointer();
  const agent = new Agent({
    model: new ScriptedModel(replies),
    limits: { maxTurns: 3 },
    observers: [observer],
    ...options,
  });
  return { agent, observer, checkpointer };
}

const results = (messages: readonly Message[]): ToolMessage[] =>
  messages.filter((m): m is ToolMessage => m.role === 'tool');

describe('parallel batch failure', () => {
  it('aborts running calls when another call fails to save, and bounds the drain', async () => {
    const seen: AbortSignal[] = [];
    const failure = new Error('checkpoint failed');
    const { agent } = agentWith([callsReply(['1', '2'], 'work')], {
      toolExecution: 'parallel',
      stopGraceMs: 20,
      limits: { maxTurns: 2, maxConcurrency: 2 },
      tools: [
        tool('work', async (_input, ctx) => {
          if (ctx.callId === '1') return 'quick';
          seen.push(ctx.signal);
          // Ignores cancellation entirely; only the grace bound can release the batch.
          return new Promise<string>(() => undefined);
        }),
      ],
    });
    await within(
      assert.rejects(
        agent.run({
          messages: [userMessage('go')],
          signal: signal(),
          checkpointer: {
            save: async (message) => {
              if (message.role === 'tool') throw failure;
            },
          },
        }),
        (error) => error === failure,
      ),
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.aborted, true);
  });
});

describe('tool result limits', () => {
  const image = (n: number) => ({
    type: 'image' as const,
    mimeType: 'image/png',
    data: 'A'.repeat(n),
  });

  async function runWith(result: ToolResult, limits: Partial<AgentOptions['limits']>) {
    const { agent, checkpointer } = agentWith([toolCallReply('make', {}), textReply('ok')], {
      limits: { maxTurns: 3, ...limits },
      tools: [tool('make', async () => result)],
    });
    const run = await agent.run({ messages: [userMessage('go')], checkpointer, signal: signal() });
    return results(run.messages)[0]!;
  }

  it('drops images past the byte limit with a note', async () => {
    const saved = await runWith(
      { content: [image(1000), image(1000), image(1000)] },
      { maxToolResultImageBytes: 1500 },
    );
    assert.equal(saved.content.filter((p) => p.type === 'image').length, 1);
    assert.match(JSON.stringify(saved.content), /image byte limit/);
  });

  it('keeps at most maxToolResultParts parts', async () => {
    const saved = await runWith(
      { content: Array.from({ length: 6 }, (_, i) => ({ type: 'text' as const, text: `p${i}` })) },
      { maxToolResultParts: 2 },
    );
    const texts = saved.content.map((p) => (p.type === 'text' ? p.text : ''));
    assert.deepEqual(texts.slice(0, 2), ['p0', 'p1']);
    assert.equal(saved.content.length, 3);
    assert.match(texts[2]!, /4 more parts/);
  });

  it('drops structured output that is too large or not JSON', async () => {
    const big = await runWith(
      { content: [{ type: 'text', text: 'x' }], structured: { blob: 'z'.repeat(500) } },
      { maxToolResultStructuredBytes: 100 },
    );
    assert.equal(big.structured, undefined);
    assert.match(JSON.stringify(big.content), /Structured output omitted/);
    const odd = await runWith(
      {
        content: [{ type: 'text', text: 'x' }],
        structured: { when: new Date(0) } as never,
      },
      {},
    );
    assert.equal(odd.structured, undefined);
    const fine = await runWith(
      { content: [{ type: 'text', text: 'x' }], structured: { ok: [1, 'two', null] } },
      {},
    );
    assert.deepEqual(fine.structured, { ok: [1, 'two', null] });
  });

  it('clips progress text at maxProgressChars', async () => {
    const { agent, observer, checkpointer } = agentWith(
      [toolCallReply('work', {}), textReply('ok')],
      {
        limits: { maxTurns: 3, maxProgressChars: 10 },
        tools: [
          tool('work', async (_i, ctx) => {
            ctx.progress('x'.repeat(100));
            return 'done';
          }),
        ],
      },
    );
    await agent.run({ messages: [userMessage('go')], checkpointer, signal: signal() });
    const [event] = observer.of('tool_progress');
    assert.ok(event !== undefined && event.text.length <= 10);
  });

  it('validates the new limits and windows', () => {
    const model = new ScriptedModel([]);
    for (const key of [
      'maxToolResultImageBytes',
      'maxToolResultParts',
      'maxToolResultStructuredBytes',
      'maxProgressChars',
    ]) {
      assert.throws(() => new Agent({ model, limits: { maxTurns: 1, [key]: 0 } }), new RegExp(key));
    }
    assert.throws(
      () => new Agent({ model, limits: { maxTurns: 1 }, observerTimeoutMs: -1 }),
      /observerTimeoutMs/,
    );
    assert.throws(() => new Agent({ model, limits: { maxTurns: 1 }, stopSaveMs: 0 }), /stopSaveMs/);
  });
});

describe('observers', () => {
  it('moves on from an observer that never settles after observerTimeoutMs', async () => {
    const { agent, checkpointer } = agentWith([textReply('hello')], {
      observerTimeoutMs: 10,
      observers: [{ onEvent: () => new Promise<void>(() => undefined) }],
    });
    const run = await within(
      agent.run({ messages: [userMessage('hi')], checkpointer, signal: signal() }),
    );
    assert.equal(run.end.reason, 'complete');
  });

  it('keeps one progress emission in flight per call and delivers it before tool_end', async () => {
    const order: AgentEvent['type'][] = [];
    const texts: string[] = [];
    let inFlight = 0;
    let most = 0;
    const slow = {
      onEvent: async (event: AgentEvent) => {
        order.push(event.type);
        if (event.type !== 'tool_progress') return;
        texts.push(event.text);
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
      },
    };
    const { agent, checkpointer } = agentWith([toolCallReply('work', {}), textReply('ok')], {
      observers: [slow],
      tools: [
        tool('work', async (_i, ctx) => {
          for (let i = 0; i < 50; i++) ctx.progress(`${i}`);
          await new Promise((r) => setTimeout(r, 1));
          return 'done';
        }),
      ],
    });
    await agent.run({ messages: [userMessage('go')], checkpointer, signal: signal() });
    assert.equal(most, 1);
    assert.ok(texts.length <= 3, `expected coalescing, got ${texts.length}`);
    assert.equal(texts.at(-1), '49');
    assert.ok(order.lastIndexOf('tool_progress') < order.indexOf('tool_end'));
  });
});

describe('port return values', () => {
  const run = (options: Partial<AgentOptions>, replies: ScriptedReply[] = [textReply('ok')]) => {
    const { agent, checkpointer } = agentWith(replies, options);
    return agent.run({ messages: [userMessage('hi')], checkpointer, signal: signal() });
  };

  it('rejects a ToolSelector that does not return a set', async () => {
    await assert.rejects(
      run({ selector: { active: () => 'all' as never } }),
      (e) => e instanceof TypeError && /ToolSelector\.active/.test(e.message),
    );
  });

  it('rejects a ContextPreparer that does not return messages', async () => {
    await assert.rejects(
      run({ context: { prepare: async () => ({}) as never } }),
      (e) => e instanceof TypeError && /ContextPreparer\.prepare/.test(e.message),
    );
    await assert.rejects(
      run({ context: { prepare: async () => [{ role: 'robot' }] as never } }),
      (e) => e instanceof TypeError && /ContextPreparer\.prepare/.test(e.message),
    );
  });

  it('rejects an OverflowRecovery that returns something other than messages', async () => {
    await assert.rejects(
      run({ overflow: { recover: async () => 'smaller' as never } }, [
        { error: new ContextOverflowError('scripted') },
        textReply('ok'),
      ]),
      (e) => e instanceof TypeError && /OverflowRecovery\.recover/.test(e.message),
    );
  });
});

it('releases saved checkpoints on disposal and refuses future saves', async () => {
  const checkpointer = new MemoryCheckpointer();
  await checkpointer.save(userMessage('first'), signal());
  await checkpointer[Symbol.asyncDispose]();
  checkpointer.close();
  assert.deepEqual(checkpointer.messages, []);
  await assert.rejects(checkpointer.save(userMessage('next'), signal()), { code: 'closed' });
});

it('retains bounded, detached event snapshots until disposal', async () => {
  const observer = new RecordingObserver({ maxEvents: 2 });
  const input = { index: 1 };
  const event = { type: 'tool_start', name: 'lookup', callId: 'a', input } as const;
  observer.onEvent(event);
  const first = observer.events;
  input.index = 2;
  observer.onEvent({ type: 'turn_start', turn: 1 });
  observer.onEvent({ ...event, callId: 'b' });
  assert.equal(first.length, 1);
  assert.equal(first[0]?.type === 'tool_start' && first[0].input.index, 1);
  observer.of('tool_start')[0]!.input.index = 3;
  assert.equal(observer.of('tool_start')[0]!.input.index, 2);
  assert.deepEqual(
    observer.events.map((e) => e.type),
    ['turn_start', 'tool_start'],
  );
  await observer[Symbol.asyncDispose]();
  assert.deepEqual(observer.events, []);
  assert.throws(() => observer.onEvent(event), { code: 'closed' });
  assert.throws(() => new RecordingObserver({ maxEvents: 0 }), RangeError);
});

it('bounds both initial and later tool registration through Agent', () => {
  const first = tool('first', async () => 'ok');
  const second = tool('second', async () => 'ok');
  const options = { model: new ScriptedModel([]), limits: { maxTurns: 1 }, maxTools: 1 };
  assert.throws(() => new Agent({ ...options, tools: [first, second] }), { code: 'registry_full' });
  const agent = new Agent({ ...options, tools: [first] });
  assert.throws(() => agent.tools.add(second), { code: 'registry_full' });
  assert.deepEqual(agent.tools.names, ['first']);
  assert.equal(new Agent({ ...options, maxTools: 2, tools: [first, second] }).tools.maxTools, 2);
});

it('bounds observer registration at construction', () => {
  const observers = [new RecordingObserver(), new RecordingObserver()];
  assert.throws(() => agentWith([], { observers, maxObservers: 1 }), RangeError);
});

it('delivers to the observers registered at construction', async () => {
  const observer = new RecordingObserver();
  const observers = [observer];
  const { agent, checkpointer } = agentWith([textReply('done')], { observers });
  observers.pop();
  await agent.run({ messages: [userMessage('hello')], checkpointer, signal: signal() });
  assert.ok(observer.events.length > 0);
});

it('honors cancellation from the agent conformance runner', async () => {
  const cases = checkpointerConformance(() => ({
    checkpointer: new MemoryCheckpointer(),
    read: async () => [],
  }));
  const signal = AbortSignal.abort(new Error('stop probes'));
  await assert.rejects(cases[0]!.run(signal), (error) => error === signal.reason);
});
