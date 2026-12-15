import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type AssistantMessage,
  ContextOverflowError,
  type Message,
  messageText,
  ProviderError,
  type ToolMessage,
  userMessage,
} from '@tokenfold/ai';
import { ScriptedModel, type ScriptedReply, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { s, ValidationError } from '@tokenfold/schema';
import { type JsonObject, ManualClock } from '@tokenfold/util';
import {
  Agent,
  type AgentOptions,
  FunctionTool,
  MemoryCheckpointer,
  type Tool,
  type ToolContext,
} from '../src/index.ts';
import { checkpointerConformance, RecordingObserver } from '../src/testing.ts';

const signal = (): AbortSignal => new AbortController().signal;

/** A reply that calls several tools at once. */
function callsReply(
  calls: readonly { id: string; name: string; args: Record<string, unknown> }[],
): ScriptedReply {
  const message: AssistantMessage = {
    role: 'assistant',
    stopReason: 'tool_calls',
    content: calls.map((c) => ({
      type: 'tool_call',
      id: c.id,
      name: c.name,
      arguments: c.args as never,
    })),
  };
  return { events: [{ type: 'done', message, usage: { inputTokens: 10, outputTokens: 5 } }] };
}

function echoTool(
  log: string[] = [],
  extra: Partial<ConstructorParameters<typeof FunctionTool>[0]> = {},
): Tool {
  return new FunctionTool({
    name: 'echo',
    description: 'Echo text back',
    input: s.object({ text: s.string({ maxLength: 20 }) }),
    run: async ({ text }) => {
      log.push(text);
      return `echo: ${text}`;
    },
    ...extra,
  });
}

function setup(
  replies: ScriptedReply[] | ((r: never, call: number) => ScriptedReply),
  options: Partial<AgentOptions> = {},
) {
  const model = new ScriptedModel(replies as never);
  const observer = new RecordingObserver();
  const checkpointer = new MemoryCheckpointer();
  const agent = new Agent({ model, limits: { maxTurns: 5 }, observers: [observer], ...options });
  const run = (
    messages: readonly Message[] = [userMessage('hi')],
    extra: Record<string, unknown> = {},
  ) => agent.run({ messages, checkpointer, signal: signal(), ...extra });
  return { model, observer, checkpointer, agent, run };
}

const toolResults = (messages: readonly Message[]): ToolMessage[] =>
  messages.filter((m): m is ToolMessage => m.role === 'tool');

describe('Agent loop', () => {
  it('answers without tools in one turn, saving the reply', async () => {
    const { run, checkpointer, observer } = setup([
      textReply('Hello there', { inputTokens: 3, outputTokens: 2 }),
    ]);
    const result = await run();
    assert.equal(result.end.reason, 'complete');
    assert.equal(result.added.length, 1);
    assert.equal(messageText(result.added[0]!), 'Hello there');
    assert.deepEqual(checkpointer.messages, result.added);
    assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 2 });
    assert.deepEqual(
      observer.events.map((e) => e.type),
      ['turn_start', 'text', 'message', 'usage', 'turn_end', 'end'],
    );
  });

  it('runs a tool, saves its result, and sends it to the next turn', async () => {
    const log: string[] = [];
    const { run, model, checkpointer } = setup(
      [toolCallReply('echo', { text: 'ping' }), textReply('done')],
      {
        tools: [echoTool(log)],
      },
    );
    const result = await run();
    assert.equal(result.end.reason, 'complete');
    assert.deepEqual(log, ['ping']);
    assert.deepEqual(
      checkpointer.messages.map((m) => m.role),
      ['assistant', 'tool', 'assistant'],
    );
    const second = model.requests[1]!;
    assert.equal(messageText(second.messages.at(-1)!), 'echo: ping');
    assert.deepEqual(
      model.requests[0]!.tools?.map((t) => t.name),
      ['echo'],
    );
  });

  it('reports unknown tools, malformed arguments and invalid input to the model', async () => {
    const log: string[] = [];
    const malformed: AssistantMessage = {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: 'a', name: 'nope', arguments: {} },
        {
          type: 'tool_call',
          id: 'b',
          name: 'echo',
          arguments: {},
          argumentsError: 'The tool arguments are not valid JSON.',
        },
        { type: 'tool_call', id: 'c', name: 'echo', arguments: { text: 'x'.repeat(50) } },
      ],
    };
    const { run } = setup([{ events: [{ type: 'done', message: malformed }] }, textReply('ok')], {
      tools: [echoTool(log)],
    });
    const result = await run();
    const [unknown, badJson, invalid] = toolResults(result.messages);
    assert.match(messageText(unknown!), /Unknown tool: nope\. Available tools: echo/);
    assert.match(messageText(badJson!), /not valid JSON/);
    assert.match(
      messageText(invalid!),
      /Invalid input for echo: \/text: expected at most 20 characters/,
    );
    assert.ok([unknown, badJson, invalid].every((m) => m!.isError));
    assert.deepEqual(log, []);
  });

  it('ends at the turn limit, refusing calls on a final turn with a note', async () => {
    const { run, model } = setup(() => toolCallReply('echo', { text: 'again' }), {
      tools: [echoTool()],
      limits: { maxTurns: 2 },
      finalTurnNote: 'Last turn: answer now.',
    });
    const result = await run([userMessage('loop')], { system: 'You are helpful.' });
    assert.equal(result.end.reason, 'limit');
    assert.equal(result.end.limit, 'turns');
    assert.equal(model.requests[0]!.system, 'You are helpful.');
    assert.equal(model.requests[1]!.system, 'You are helpful.\n\nLast turn: answer now.');
    const last = toolResults(result.messages).at(-1)!;
    assert.match(messageText(last), /turn limit/);
  });

  it('stops running tools once the tool-call budget is spent', async () => {
    const log: string[] = [];
    const { run } = setup(
      [
        callsReply([
          { id: '1', name: 'echo', args: { text: 'a' } },
          { id: '2', name: 'echo', args: { text: 'b' } },
        ]),
        textReply('ok'),
      ],
      { tools: [echoTool(log)], limits: { maxTurns: 3, maxToolCalls: 1 } },
    );
    const result = await run();
    assert.deepEqual(log, ['a']);
    assert.match(messageText(toolResults(result.messages)[1]!), /tool-call budget/);
  });

  it('ends the run when a tool asks to, unless steering arrived', async () => {
    const finalTool = new FunctionTool({
      name: 'submit',
      description: 'Submit the answer',
      input: s.object({ answer: s.string() }),
      run: async ({ answer }, ctx) => {
        ctx.endRun();
        return { content: [{ type: 'text', text: 'submitted' }], structured: { answer } };
      },
    });
    const { run, model } = setup([toolCallReply('submit', { answer: '42' }), textReply('never')], {
      tools: [finalTool],
    });
    const result = await run();
    assert.equal(result.end.reason, 'ended_by_tool');
    assert.equal(model.requests.length, 1);
    assert.deepEqual(toolResults(result.messages)[0]!.structured, { answer: '42' });

    let given = false;
    const steered = setup([toolCallReply('submit', { answer: '42' }), textReply('saw the steer')], {
      tools: [finalTool],
      steering: {
        take: async () => {
          if (given || steered.model.requests.length === 0) return [];
          given = true;
          return [userMessage('one more thing')];
        },
      },
    });
    const continued = await steered.run();
    assert.equal(continued.end.reason, 'complete');
    assert.equal(messageText(steered.model.requests[1]!.messages.at(-1)!), 'one more thing');
  });
});

describe('gates', () => {
  it('denies with a reason, rewrites input, and validates the rewrite', async () => {
    const log: string[] = [];
    const { run, observer } = setup(
      [
        callsReply([
          { id: '1', name: 'echo', args: { text: 'secret' } },
          { id: '2', name: 'echo', args: { text: 'fine' } },
          { id: '3', name: 'echo', args: { text: 'edit me' } },
          { id: '4', name: 'echo', args: { text: 'bad edit' } },
        ]),
        textReply('ok'),
      ],
      {
        tools: [echoTool(log)],
        gate: {
          check: async (call) => {
            const text = call.input.text as string;
            if (text === 'secret')
              return {
                allow: false,
                reason: 'Not allowed: secrets.',
                reasonCode: 'secret',
                decisionId: 'd1',
              };
            if (text === 'edit me') return { allow: true, input: { text: 'edited' } };
            if (text === 'bad edit') return { allow: true, input: { text: 7 } };
            return { allow: true };
          },
        },
      },
    );
    const result = await run();
    assert.deepEqual(log, ['fine', 'edited']);
    const results = toolResults(result.messages);
    assert.equal(messageText(results[0]!), 'Not allowed: secrets.');
    assert.match(messageText(results[3]!), /Invalid input for echo/);
    const denied = observer.of('tool_end')[0]!;
    assert.equal(denied.blocked, true);
    assert.equal(denied.decisionId, 'd1');
    assert.equal(denied.reasonCode, 'secret');
  });

  it('bounds gate refusal text before checkpointing it', async () => {
    const { run, checkpointer } = setup([toolCallReply('echo', { text: 'a' }), textReply('ok')], {
      tools: [echoTool()],
      limits: { maxTurns: 2, maxToolResultChars: 100 },
      gate: { check: async () => ({ allow: false, reason: 'r'.repeat(300) }) },
    });
    await run();
    assert.equal(
      messageText(toolResults(checkpointer.messages)[0]!),
      `${'r'.repeat(100)}\n[Output cut at 100 characters.]`,
    );
  });

  it('stops the run when a gate says stop, marking the rest not run', async () => {
    const log: string[] = [];
    const { run, model } = setup(
      [
        callsReply([
          { id: '1', name: 'echo', args: { text: 'a' } },
          { id: '2', name: 'echo', args: { text: 'b' } },
        ]),
        textReply('never'),
      ],
      {
        tools: [echoTool(log)],
        gate: { check: async () => ({ allow: false, reason: 'The user said stop.', stop: true }) },
      },
    );
    const result = await run();
    assert.equal(result.end.reason, 'stopped');
    assert.equal(model.requests.length, 1);
    assert.deepEqual(log, []);
    assert.match(messageText(toolResults(result.messages)[1]!), /Not run/);
  });

  it('rejects conflicting gate decisions and malformed replacement inputs', async () => {
    for (const verdict of [
      { allow: true, stop: true },
      { allow: true, input: [] },
      { allow: true, input: { date: new Date() } },
    ]) {
      const log: string[] = [];
      const { run } = setup([toolCallReply('echo', { text: 'x' }), textReply('done')], {
        tools: [echoTool(log)],
        gate: { check: async () => verdict as never },
      });
      await assert.rejects(run());
      assert.deepEqual(log, []);
    }
  });

  it('fails closed: a gate that throws stops the run and the call is not run', async () => {
    const log: string[] = [];
    const { run, observer } = setup([toolCallReply('echo', { text: 'x' }), textReply('never')], {
      tools: [echoTool(log)],
      gate: {
        check: async () => {
          throw new Error('policy service down');
        },
      },
    });
    await assert.rejects(run(), /policy service down/);
    assert.deepEqual(log, []);
    assert.equal(observer.of('end')[0]?.reason, 'error');
  });
});

describe('parallel execution', () => {
  it('runs up to maxConcurrency at once and saves results in call order', async () => {
    let active = 0;
    let peak = 0;
    const slow = new FunctionTool({
      name: 'wait',
      description: 'Wait',
      input: s.object({ ms: s.integer() }),
      traits: { readOnly: true },
      run: async ({ ms }) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, ms));
        active--;
        return `waited ${ms}`;
      },
    });
    const calls = [40, 5, 25, 10, 1].map((ms, i) => ({ id: `c${i}`, name: 'wait', args: { ms } }));
    const { run } = setup([callsReply(calls), textReply('ok')], {
      tools: [slow],
      toolExecution: 'parallel',
      limits: { maxTurns: 3, maxConcurrency: 2 },
    });
    const result = await run();
    assert.equal(peak, 2);
    assert.deepEqual(
      toolResults(result.messages).map((m) => messageText(m)),
      ['waited 40', 'waited 5', 'waited 25', 'waited 10', 'waited 1'],
    );
  });

  it('refuses queued calls after a parallel tool stops the run', async () => {
    const started: string[] = [];
    const { run, observer } = setup(
      [callsReply(['1', '2', '3'].map((id) => ({ id, name: 'work', args: {} })))],
      {
        toolExecution: 'parallel',
        limits: { maxTurns: 2, maxConcurrency: 1 },
        tools: [
          new FunctionTool({
            name: 'work',
            description: 'Work',
            input: s.object({}),
            run: async (_, ctx) => {
              started.push(ctx.callId);
              await Promise.resolve();
              ctx.stopRun();
              return 'finished';
            },
          }),
        ],
      },
    );
    const result = await run();
    assert.equal(result.end.reason, 'stopped');
    assert.deepEqual(started, ['1']);
    assert.deepEqual(
      toolResults(result.added).map((m) => [m.callId, m.isError === true]),
      [
        ['1', false],
        ['2', true],
        ['3', true],
      ],
    );
    assert.deepEqual(
      observer.of('tool_end').map((e) => e.blocked),
      [false, true, true],
    );
  });

  it('leaves queued calls unstarted after a checkpoint failure', async () => {
    const release = Promise.withResolvers<void>();
    const started: string[] = [];
    const { run } = setup(
      [callsReply(['1', '2', '3'].map((id) => ({ id, name: 'work', args: {} })))],
      {
        toolExecution: 'parallel',
        limits: { maxTurns: 2, maxConcurrency: 1 },
        tools: [
          new FunctionTool({
            name: 'work',
            description: 'Work',
            input: s.object({}),
            run: async (_, ctx) => {
              started.push(ctx.callId);
              if (ctx.callId === '2') await release.promise;
              return 'finished';
            },
          }),
        ],
      },
    );
    const failure = new Error('checkpoint failed');
    await assert.rejects(
      run(undefined, {
        checkpointer: {
          save: async (message: Message) => {
            if (message.role === 'tool') {
              setTimeout(() => release.resolve(), 0);
              throw failure;
            }
          },
        },
      }),
      (error) => error === failure,
    );
    assert.ok(!started.includes('3'));
  });

  it('runs a batch one at a time when any tool is sequential', async () => {
    let active = 0;
    let peak = 0;
    const tool = (name: string, sequential: boolean) =>
      new FunctionTool({
        name,
        description: name,
        input: s.object({}),
        traits: { sequential },
        run: async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
          return 'ok';
        },
      });
    const { run } = setup(
      [
        callsReply([
          { id: '1', name: 'a', args: {} },
          { id: '2', name: 'b', args: {} },
        ]),
        textReply('ok'),
      ],
      { tools: [tool('a', false), tool('b', true)], toolExecution: 'parallel' },
    );
    await run();
    assert.equal(peak, 1);
  });
});

describe('stopping and recovery', () => {
  it('ends at the run deadline during a stalled model read and checkpoints partial text', async () => {
    const clock = new ManualClock();
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { run, observer } = setup([], {
      clock,
      limits: { maxTurns: 2, deadlineMs: 5 },
      model: {
        id: 'slow',
        provider: 'test',
        info: {},
        async *stream() {
          yield { type: 'text', index: 0, text: 'partial' };
          reading.resolve();
          await release.promise;
        },
      },
    });
    const controller = new AbortController();
    const result = run([], { signal: controller.signal });
    await reading.promise;
    clock.advance(5);
    try {
      const ended = await Promise.race([
        result,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100)),
      ]);
      assert.ok(ended);
      assert.deepEqual(ended.end, { type: 'end', reason: 'limit', limit: 'deadline' });
      assert.equal((ended.added[0] as AssistantMessage).interrupted, true);
      assert.equal(observer.of('end').length, 1);
      assert.equal(controller.signal.aborted, false);
    } finally {
      controller.abort();
      release.resolve();
      await result.catch(() => undefined);
    }
  });

  it('accounts for each tool call when a deadline expires during a batch', async () => {
    const clock = new ManualClock();
    const log: string[] = [];
    const tool = echoTool(log, {
      run: async () => {
        log.push('called');
        clock.advance(5);
        return 'finished';
      },
    });
    const { run } = setup(
      [
        callsReply([
          { id: 'one', name: 'echo', args: { text: 'one' } },
          { id: 'two', name: 'echo', args: { text: 'two' } },
        ]),
      ],
      { tools: [tool], clock, limits: { maxTurns: 3, deadlineMs: 5 } },
    );
    const outcome = await run();
    assert.equal(outcome.end.limit, 'deadline');
    assert.deepEqual(log, ['called']);
    assert.equal(messageText(toolResults(outcome.messages)[0]!), 'finished');
    assert.deepEqual(
      toolResults(outcome.messages).map((message) => message.callId),
      ['one', 'two'],
    );
  });

  it('releases the deadline timer when a run completes early', async () => {
    const clock = new ManualClock();
    let pending = 0;
    const { run } = setup(
      () => {
        pending = clock.pending;
        return textReply('done');
      },
      { clock, limits: { maxTurns: 1, deadlineMs: 100 } },
    );
    assert.equal((await run()).end.reason, 'complete');
    assert.equal(pending, 1);
    assert.equal(clock.pending, 0);
  });

  it('closes unanswered calls honestly when stopped mid-tool', async () => {
    const controller = new AbortController();
    const stubborn = new FunctionTool({
      name: 'slow',
      description: 'Ignores the signal',
      input: s.object({}),
      run: async () => {
        controller.abort(new Error('user stop'));
        await new Promise((r) => setTimeout(r, 200));
        return 'too late';
      },
    });
    const model = new ScriptedModel([
      callsReply([
        { id: '1', name: 'slow', args: {} },
        { id: '2', name: 'slow', args: {} },
      ]),
    ]);
    const checkpointer = new MemoryCheckpointer();
    const observer = new RecordingObserver();
    const agent = new Agent({
      model,
      tools: [stubborn],
      limits: { maxTurns: 3 },
      stopGraceMs: 20,
      observers: [observer],
    });
    await assert.rejects(
      agent.run({ messages: [userMessage('go')], checkpointer, signal: controller.signal }),
      /user stop/,
    );
    const results = toolResults(checkpointer.messages);
    assert.equal(results.length, 2);
    assert.match(messageText(results[0]!), /may have partly taken effect/);
    assert.match(messageText(results[1]!), /Not run: the run was stopped before this call started/);
    assert.equal(observer.of('end')[0]?.reason, 'stopped');
  });

  it('resumes replay-safe calls a lost run left unanswered, and refuses others', async () => {
    const log: string[] = [];
    const pending: AssistantMessage = {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: 'done', name: 'echo', arguments: { text: 'first' } },
        { type: 'tool_call', id: 'lost', name: 'echo', arguments: { text: 'second' } },
      ],
    };
    const history: Message[] = [
      userMessage('go'),
      pending,
      { role: 'tool', callId: 'done', content: [{ type: 'text', text: 'echo: first' }] },
    ];
    const safe = setup([textReply('all done')], {
      tools: [echoTool(log, { traits: { replaySafe: true } })],
    });
    const result = await safe.run(history, { resume: true, operationScope: 'thread-1' });
    assert.deepEqual(log, ['second']);
    assert.equal(result.end.reason, 'complete');
    assert.equal(toolResults(result.added)[0]!.callId, 'lost');
    await assert.rejects(safe.run(history), /resume: true/);
    const unsafe = setup([textReply('x')], { tools: [echoTool()] });
    await assert.rejects(unsafe.run(history, { resume: true }), /only replay-safe tools/);
  });

  it('passes a stable operation id to tools', async () => {
    const seen: string[] = [];
    const tool = new FunctionTool({
      name: 'pay',
      description: 'Pay',
      input: s.object({}),
      run: async (_input, ctx: ToolContext) => {
        seen.push(ctx.operationId);
        return 'paid';
      },
    });
    const { run } = setup([toolCallReply('pay', {}, 'call_9'), textReply('ok')], { tools: [tool] });
    await run([userMessage('x')], { operationScope: 'thread-7' });
    assert.deepEqual(seen, ['thread-7:call_9']);
  });

  it('recovers once from a context overflow with a smaller context', async () => {
    let calls = 0;
    const { run, model, observer } = setup(
      () => (calls++ === 0 ? { error: new ContextOverflowError('p') } : textReply('fits now')),
      { overflow: { recover: async (messages) => messages.slice(-1) } },
    );
    const result = await run([userMessage('old'), userMessage('older'), userMessage('newest')]);
    assert.equal(result.end.reason, 'complete');
    assert.equal(model.requests[1]!.messages.length, 1);
    assert.deepEqual(observer.of('context_overflow')[0], {
      type: 'context_overflow',
      turn: 1,
      recovered: true,
    });
    const failing = setup(() => ({ error: new ContextOverflowError('p') }));
    await assert.rejects(failing.run(), ContextOverflowError);
  });

  it('does not repeat reasoning already delivered before a context overflow', async () => {
    let recoveries = 0;
    const { run } = setup(
      [
        {
          events: [{ type: 'reasoning', index: 0, text: 'checking' }],
          error: new ContextOverflowError('p'),
        },
      ],
      {
        overflow: {
          recover: async () => {
            recoveries++;
            return [];
          },
        },
      },
    );
    await assert.rejects(run(), ContextOverflowError);
    assert.equal(recoveries, 0);
  });

  it('preserves partial text when the underlying response body fails', async () => {
    const failure = new TypeError('body read failed');
    const { run, checkpointer } = setup([
      { events: [{ type: 'text', index: 0, text: 'partial' }], error: failure },
    ]);
    await assert.rejects(run(), failure);
    assert.equal((checkpointer.messages[0] as AssistantMessage)?.interrupted, true);
    assert.equal(messageText(checkpointer.messages[0]!), 'partial');
  });

  it('honors cancellation while the model read is pending and saves partial text', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    const { run, checkpointer } = setup([], {
      model: {
        id: 'm',
        provider: 'p',
        info: {},
        async *stream() {
          yield { type: 'text', index: 0, text: 'partial' };
          started.resolve();
          await release.promise;
        },
      },
    });
    const pending = run([], { signal: controller.signal });
    const reason = new Error('stopped');
    await started.promise;
    controller.abort(reason);
    try {
      const outcome = await Promise.race([
        pending.catch((error) => error),
        new Promise((resolve) => setTimeout(resolve, 50)),
      ]);
      assert.equal(outcome, reason);
      assert.equal(messageText(checkpointer.messages[0]!), 'partial');
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
    }
  });

  it('accounts for separately reported usage and cache writes', async () => {
    const usage = {
      inputTokens: 20,
      outputTokens: 5,
      cacheWriteTokens: 3,
      cacheWriteLongTokens: 2,
    };
    const { run } = setup([
      {
        events: [
          { type: 'usage', usage },
          { type: 'done', message: { role: 'assistant', content: [] } },
        ],
      },
    ]);
    assert.deepEqual((await run()).usage, usage);
  });

  it('isolates observer changes from the saved reply and other observers', async () => {
    const recording = new RecordingObserver();
    const { run, checkpointer } = setup([textReply('original')], {
      observers: [
        {
          onEvent(event) {
            if (event.type === 'message') Object.assign(event.message, { content: [] });
          },
        },
        recording,
      ],
    });
    const result = await run();
    assert.equal(messageText(result.added[0]!), 'original');
    assert.equal(messageText(recording.of('message')[0]!.message), 'original');
    assert.deepEqual(result.added, checkpointer.messages);
  });

  it('keeps text that streamed before a provider failure as an interrupted reply', async () => {
    const failure = new ProviderError('p', 'unavailable', 'down', { retryable: true });
    const { run, checkpointer } = setup([
      { events: [{ type: 'text', index: 0, text: 'Half an ans' }], error: failure },
    ]);
    await assert.rejects(run(), failure);
    const saved = checkpointer.messages[0] as AssistantMessage;
    assert.equal(saved.interrupted, true);
    assert.equal(messageText(saved), 'Half an ans');
  });
});

describe('results, selection and observers', () => {
  it('filters results and cuts long text', async () => {
    const long = new FunctionTool({
      name: 'dump',
      description: 'Dump',
      input: s.object({}),
      run: async () => 'x'.repeat(500),
    });
    const { run } = setup([toolCallReply('dump', {}), textReply('ok')], {
      tools: [long],
      limits: { maxTurns: 3, maxToolResultChars: 100 },
      resultFilter: {
        filter: async (_call, result) => ({
          ...result,
          content: [...result.content, { type: 'text', text: '[filtered]' }],
        }),
      },
    });
    const result = await run();
    const text = messageText(toolResults(result.messages)[0]!);
    assert.ok(text.startsWith('x'.repeat(100)));
    assert.match(text, /Output cut at 100 characters/);
  });

  it('declares only active tools and refuses calls to the others', async () => {
    const log: string[] = [];
    const hidden = new FunctionTool({
      name: 'hidden',
      description: 'Hidden',
      input: s.object({}),
      run: async () => 'ran',
    });
    const { run, model } = setup([toolCallReply('hidden', {}), textReply('ok')], {
      tools: [echoTool(log), hidden],
      selector: { active: () => new Set(['echo']) },
    });
    const result = await run();
    assert.deepEqual(
      model.requests[0]!.tools?.map((t) => t.name),
      ['echo'],
    );
    assert.match(messageText(toolResults(result.messages)[0]!), /not available in this turn/);
  });

  it('delivers progress and ignores observers that throw', async () => {
    const progressing = new FunctionTool({
      name: 'work',
      description: 'Work',
      input: s.object({}),
      run: async (_i, ctx) => {
        ctx.progress('50%');
        await new Promise((r) => setTimeout(r, 1));
        return 'done';
      },
    });
    const recorder = new RecordingObserver();
    const { run } = setup([toolCallReply('work', {}), textReply('ok')], {
      tools: [progressing],
      observers: [
        {
          onEvent: () => {
            throw new Error('observer bug');
          },
        },
        { onEvent: async () => Promise.reject(new Error('async observer bug')) },
        recorder,
      ],
    });
    const result = await run();
    assert.equal(result.end.reason, 'complete');
    assert.deepEqual(
      recorder.of('tool_progress').map((e) => e.text),
      ['50%'],
    );
  });

  it('validates options', () => {
    const model = new ScriptedModel([]);
    assert.throws(() => new Agent({ model, limits: { maxTurns: 0 } }), /maxTurns/);
    assert.throws(
      () => new Agent({ model, limits: { maxTurns: 1, maxConcurrency: 0 } }),
      /maxConcurrency/,
    );
    assert.throws(
      () => new Agent({ model, limits: { maxTurns: 1 }, tools: [echoTool(), echoTool()] }),
      /Duplicate tool name/,
    );
    assert.throws(
      () => new Agent({ model, limits: { maxTurns: 1 }, toolExecution: 'fast' as never }),
      /toolExecution/,
    );
    assert.throws(
      () =>
        new FunctionTool({
          name: 'bad name',
          description: 'x',
          input: s.object({}),
          run: async () => '',
        }),
      /tool name/,
    );
  });
});

describe('MemoryCheckpointer conformance', () => {
  it('preserves the last slot for the save that commits first', async () => {
    const store = new MemoryCheckpointer({ maxMessages: 1 });
    const inner = userMessage('inner');
    let saved: Promise<void> | undefined;
    await assert.rejects(
      store.save(
        {
          role: 'user',
          get content() {
            saved = store.save(inner, signal());
            return userMessage('outer').content;
          },
        },
        signal(),
      ),
      { code: 'checkpoint_full' },
    );
    await saved;
    assert.deepEqual(store.messages, [inner]);
  });

  it('leaves the slot available when cancelled while copying the message', async () => {
    const store = new MemoryCheckpointer({ maxMessages: 1 });
    const controller = new AbortController();
    await assert.rejects(
      store.save(
        {
          role: 'user',
          get content() {
            controller.abort();
            return userMessage('cancelled').content;
          },
        },
        controller.signal,
      ),
      (error) => error === controller.signal.reason,
    );
    const next = userMessage('next');
    await store.save(next, signal());
    assert.deepEqual(store.messages, [next]);
  });

  it('accepts adapters that deserialize message fields in a different order', async () => {
    for (const check of checkpointerConformance(() => {
      const checkpointer = new MemoryCheckpointer();
      return {
        checkpointer,
        read: async () =>
          checkpointer.messages.map((m) => Object.assign({ content: m.content }, m)),
      };
    }))
      await check.run();
  });

  it('detects adapters that commit a pre-cancelled save before rejecting', async () => {
    const checks = checkpointerConformance(() => {
      const store = new MemoryCheckpointer();
      return {
        checkpointer: {
          async save(message, s) {
            await store.save(message, signal());
            s.throwIfAborted();
          },
        },
        read: async () => store.messages,
      };
    });
    await assert.rejects(async () => {
      for (const check of checks) await check.run();
    }, /cancelled save/);
  });

  for (const check of checkpointerConformance(() => {
    const checkpointer = new MemoryCheckpointer();
    return { checkpointer, read: async () => checkpointer.messages };
  })) {
    it(check.name, () => check.run());
  }
});

describe('agent loop integrity', () => {
  const repeated: AssistantMessage = {
    role: 'assistant',
    content: ['first', 'second'].map((text) => ({
      type: 'tool_call',
      id: 'same',
      name: 'echo',
      arguments: { text },
    })),
  };

  it('rejects ambiguous call IDs before saving the model reply or executing tools', async () => {
    const executed: string[] = [];
    const { run, checkpointer } = setup(
      [{ events: [{ type: 'done', message: repeated }] }, textReply('done')],
      { tools: [echoTool(executed)] },
    );
    await assert.rejects(run(), /duplicate tool call/i);
    assert.deepEqual(checkpointer.messages, []);
    assert.deepEqual(executed, []);
  });

  it('detects duplicate IDs even when a matching tool result was already saved', async () => {
    const messages: Message[] = [repeated, { role: 'tool', callId: 'same', content: [] }];
    const { run, model } = setup([textReply('done')]);
    await assert.rejects(run(messages, { resume: true }), /duplicate tool call/i);
    assert.throws(() => Agent.unresolvedCalls(messages), /duplicate tool call/i);
    assert.equal(model.requests.length, 0);
  });

  it('checkpoints malformed text and image outputs as answered tool errors', async () => {
    for (const part of [
      { type: 'text' },
      { type: 'image', data: 'AA==' },
      { type: 'image', mimeType: 'image/png' },
    ]) {
      const tool = echoTool([], { run: async () => ({ content: [part as never] }) });
      const { run, checkpointer } = setup(
        [toolCallReply('echo', { text: 'test' }), textReply('done')],
        { tools: [tool] },
      );
      assert.equal((await run()).end.reason, 'complete');
      const saved = checkpointer.messages.slice(0, 2);
      assert.equal(toolResults(saved)[0]?.isError, true);
      assert.deepEqual(Agent.unresolvedCalls(saved), []);
    }
  });

  it('keeps reported usage when a deadline interrupts the assistant checkpoint', async () => {
    const clock = new ManualClock();
    const usage = { inputTokens: 9, outputTokens: 3 };
    const { run } = setup([textReply('done', usage)], {
      clock,
      limits: { maxTurns: 1, deadlineMs: 5 },
    });
    const result = await run([], {
      checkpointer: {
        async save(_message: Message, signal: AbortSignal) {
          clock.advance(5);
          await Promise.resolve();
          signal.throwIfAborted();
        },
      },
    });
    assert.equal(result.end.limit, 'deadline');
    assert.deepEqual(result.added, []);
    assert.deepEqual(result.usage, usage);
  });

  it('isolates the transcript from nested edits by a tool selector', async () => {
    const { run, model } = setup([textReply('done')], {
      selector: {
        active(messages) {
          Object.assign(messages[0]!.content[0]!, { text: 'edited' });
          return new Set();
        },
      },
    });
    const result = await run();
    assert.equal(messageText(result.messages[0]!), 'hi');
    assert.equal(messageText(model.requests[0]!.messages[0]!), 'hi');
  });

  it('retains validated run limits when the caller edits its options', async () => {
    const limits = { maxTurns: 1 };
    const { run } = setup([textReply('done')], { limits });
    limits.maxTurns = 0;
    assert.equal((await run()).end.reason, 'complete');
  });
});

it('keeps unexpected tool exceptions out of the transcript and subsequent model requests', async () => {
  for (const phase of ['execute', 'parse'] as const) {
    const error = new Error('private adapter diagnostic');
    const tool = echoTool();
    const broken = {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      parse: (input: JsonObject) => {
        if (phase === 'parse') throw error;
        return input;
      },
      execute: async () => {
        throw error;
      },
    };
    const { run, model } = setup([toolCallReply('echo', {}), textReply('done')], {
      tools: [broken],
    });
    const result = await run();
    assert.equal(toolResults(result.messages)[0]?.isError, true);
    assert.doesNotMatch(JSON.stringify(model.requests), /private adapter diagnostic/);
  }
});

it('keeps observer end events free of private checkpoint diagnostics', async () => {
  const { run, observer } = setup([textReply('done')]);
  const reason = new Error('private store diagnostic');
  await assert.rejects(
    run([], {
      checkpointer: {
        save: async () => {
          throw reason;
        },
      },
    }),
    (e) => e === reason,
  );
  assert.equal(observer.events.at(-1)?.type, 'end');
  assert.doesNotMatch(JSON.stringify(observer.events), /private store diagnostic/);
});

it('advertises the same input schema a function tool enforces', () => {
  const input = s.object({ text: s.string({ maxLength: 3 }) });
  const tool = new FunctionTool({
    name: 'echo',
    description: 'Echo text',
    input,
    run: async ({ text }) => text,
  });
  Object.assign(input, { properties: {} });
  Object.assign(tool.parameters, { properties: {} });
  assert.deepEqual(tool.parameters.properties, { text: { type: 'string', maxLength: 3 } });
  assert.throws(() => tool.parse({ text: 'long' }), /Invalid input/);
  assert.deepEqual(tool.parse({ text: 'ok' }), { text: 'ok' });
});

it('keeps custom parser diagnostics private when they wrap a schema failure', async () => {
  const tool = echoTool();
  tool.parse = () => {
    throw new TypeError('private parser detail', { cause: new ValidationError([]) });
  };
  const { run, model } = setup([toolCallReply('echo', {}), textReply('done')], { tools: [tool] });
  const result = await run();
  assert.match(messageText(toolResults(result.messages)[0]!), /Invalid tool input/);
  assert.doesNotMatch(JSON.stringify(model.requests), /private parser detail/);
});
