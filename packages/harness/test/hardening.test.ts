import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FunctionTool, type ToolGate } from '@tokenfold/agent';
import { type Message, messageText, type UserMessage, userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { durableTranscriptConformance, promptLockConformance } from '@tokenfold/runtime/testing';
import { s } from '@tokenfold/schema';
import { ManualClock } from '@tokenfold/util';
import * as harnessIndex from '../src/index.ts';
import {
  AllowAllPolicy,
  type ApprovalAnswer,
  Compactor,
  GateChain,
  GrantCache,
  Harness,
  MemorySessionStore,
  type PolicyDecision,
  PolicyGate,
  type SessionStore,
  SteerQueue,
  Summarizer,
  SystemPromptBuilder,
  ToolRulesPolicy,
  untrustedWith,
} from '../src/index.ts';
import {
  ScriptedApprover,
  sessionStoreConformance,
  toolPolicyConformance,
} from '../src/testing.ts';

const call = { callId: 'c', name: 'write', input: { path: 'a' } };
const limits = { maxTurns: 5 };
const signal = (): AbortSignal => new AbortController().signal;
const askPolicy = { decide: async () => ({ ask: { prompt: 'Write?' } }) as PolicyDecision };

function store(overrides: Partial<SessionStore> = {}): SessionStore {
  const memory = new MemorySessionStore();
  return {
    read: (s) => memory.read(s),
    append: (m, s) => memory.append(m, s),
    readCompaction: (s) => memory.readCompaction(s),
    writeCompaction: (c, s) => memory.writeCompaction(c, s),
    ...overrides,
  };
}

describe('approvals', () => {
  it('refuses an approval that edits input and grants the tool for a while', async () => {
    const grants = new GrantCache();
    const gate = new PolicyGate({
      policy: askPolicy,
      grants,
      approver: {
        approve: async () => ({ approved: true, input: { path: 'b' }, grant: { ttlMs: 60_000 } }),
      },
    });
    await assert.rejects(gate.check(call, signal()), TypeError);
    assert.equal(grants.has('write'), false);
  });

  it('denies with approval_timeout when the approver does not answer in time', async () => {
    const clock = new ManualClock();
    let seen: AbortSignal | undefined;
    const gate = new PolicyGate({
      policy: askPolicy,
      clock,
      approvalTimeoutMs: 1000,
      approver: {
        approve: (_call, _prompt, s) => {
          seen = s;
          return new Promise<ApprovalAnswer>(() => {});
        },
      },
    });
    const pending = gate.check(call, signal());
    await Promise.resolve();
    await new Promise((r) => setImmediate(r));
    clock.advance(1000);
    const decision = await pending;
    assert.equal(decision.allow, false);
    assert.equal(!decision.allow && decision.reasonCode, 'approval_timeout');
    assert.equal(seen?.aborted, true);
  });

  it('passes the caller signal through to the approver', async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const gate = new PolicyGate({
      policy: askPolicy,
      approver: {
        approve: (_c, _p, s) => {
          seen = s;
          return new Promise<ApprovalAnswer>(() => {});
        },
      },
    });
    const pending = gate.check(call, controller.signal);
    await new Promise((r) => setImmediate(r));
    controller.abort(new Error('stop'));
    await assert.rejects(pending, /stop/);
    assert.equal(seen?.aborted, true);
  });

  it('defaults the approval timeout to the policy enforcer default', () => {
    const gate = new PolicyGate({ policy: askPolicy });
    assert.equal(gate.approvalTimeoutMs, 600_000);
    assert.throws(() => new PolicyGate({ policy: askPolicy, approvalTimeoutMs: 0 }), RangeError);
  });

  it('clamps grants to maxTtlMs', () => {
    const clock = new ManualClock();
    const grants = new GrantCache({ clock, maxTtlMs: 1000 });
    assert.equal(new GrantCache().maxTtlMs, 3_600_000);
    grants.grant('write', Number.MAX_SAFE_INTEGER);
    clock.advance(999);
    assert.equal(grants.has('write'), true);
    clock.advance(1);
    assert.equal(grants.has('write'), false);
    assert.throws(() => new GrantCache({ maxTtlMs: 0 }), RangeError);
  });
});

describe('constructor validation', () => {
  it('refuses empty or malformed gate chains', () => {
    assert.throws(() => new GateChain([]), RangeError);
    assert.throws(() => new GateChain([{} as ToolGate]), TypeError);
  });

  it('bounds gate chains by default and accepts a larger configured capacity', () => {
    const gate: ToolGate = { check: async () => ({ allow: true }) };
    const gates = Array<ToolGate>(1024).fill(gate);
    assert.doesNotThrow(() => new GateChain(gates));
    gates.push(gate);
    assert.throws(() => new GateChain(gates), RangeError);
    assert.doesNotThrow(() => new GateChain(gates, { maxGates: 1025 }));
    assert.throws(() => new GateChain([gate, gate], { maxGates: 1 }), RangeError);
    for (const maxGates of [0, 1.5, Infinity])
      assert.throws(() => new GateChain([gate], { maxGates }), RangeError);
  });

  it('reads prompt sections once within the original count', () => {
    const first = { key: 'first', render: () => 'one' };
    const sections = [first];
    let reads = 0;
    Object.defineProperty(sections, 0, {
      get() {
        reads++;
        sections.push({ key: 'extra', render: () => 'extra' });
        return first;
      },
    });
    const builder = new SystemPromptBuilder(sections, { maxSections: 1 });
    assert.deepEqual(builder.keys, ['first']);
    assert.equal(reads, 1);
  });

  it('refuses a malformed approver, grant cache or clock', () => {
    assert.throws(() => new PolicyGate({ policy: askPolicy, approver: {} as never }), TypeError);
    assert.throws(() => new PolicyGate({ policy: askPolicy, grants: {} as never }), TypeError);
    assert.throws(() => new GrantCache({ clock: {} as never }), TypeError);
    const model = new ScriptedModel([]);
    const base = { agent: { model, limits }, store: new MemorySessionStore(), policy: askPolicy };
    assert.throws(() => new Harness({ ...base, approver: {} as never }), TypeError);
    assert.throws(() => new Harness({ ...base, grants: {} as never }), TypeError);
  });

  it('refuses zero for limits where zero makes no sense', () => {
    const model = new ScriptedModel([]);
    const base = { agent: { model, limits }, store: new MemorySessionStore() };
    assert.throws(() => new Harness({ ...base, maxRestoredMessages: 0 }), RangeError);
    assert.throws(() => new Harness({ ...base, maxPromptChars: 0 }), RangeError);
    assert.throws(() => new Harness({ ...base, maxPromptImageBytes: 0 }), RangeError);
    assert.throws(() => new SteerQueue({ maxQueued: 0 }), RangeError);
    assert.throws(() => new SystemPromptBuilder([], { maxChars: 0 }), RangeError);
    assert.throws(() => new SystemPromptBuilder([], { maxSections: 0 }), RangeError);
    assert.throws(() => new Summarizer(model, { maxMessageChars: 0 }), RangeError);
    assert.throws(() => new Summarizer(model, { maxFocusChars: 0 }), RangeError);
    assert.throws(() => new Summarizer(model, { maxSummaryChars: 0 }), RangeError);
    assert.throws(() => new MemorySessionStore({ maxSummaryChars: 0 }), RangeError);
    assert.throws(
      () =>
        new Compactor({
          store: new MemorySessionStore(),
          contextWindow: 8192,
          summarizer: model,
          maxRestoredMessages: 0,
        }),
      RangeError,
    );
  });
});

describe('harness inputs', () => {
  it('rejects instead of throwing for invalid prompts, follow-ups and steering', async () => {
    const model = new ScriptedModel([]);
    const h = new Harness({ agent: { model, limits }, store: new MemorySessionStore() });
    const bad = { role: 'user', content: [{ type: 'nope' }] } as unknown as UserMessage;
    let p: Promise<unknown> | undefined;
    assert.doesNotThrow(() => {
      p = h.prompt('');
    });
    await assert.rejects(p!, TypeError);
    assert.doesNotThrow(() => {
      p = h.followUp(bad);
    });
    await assert.rejects(p!);
    assert.doesNotThrow(() => {
      p = h.steer('');
    });
    await assert.rejects(p!, TypeError);
    assert.doesNotThrow(() => {
      p = h.steer(bad);
    });
    await assert.rejects(p!);
  });

  it('limits text and images in message prompts', async () => {
    const model = new ScriptedModel([textReply('ok')]);
    const h = new Harness({
      agent: { model, limits },
      store: new MemorySessionStore(),
      maxPromptChars: 10,
      maxPromptImageBytes: 3,
    });
    await assert.rejects(h.prompt('x'.repeat(11)), RangeError);
    const text = {
      role: 'user',
      content: [
        { type: 'text', text: 'x'.repeat(6) },
        { type: 'text', text: 'x'.repeat(6) },
      ],
    } as const;
    await assert.rejects(h.prompt(text), RangeError);
    const image = {
      role: 'user',
      content: [{ type: 'image', mimeType: 'image/png', data: 'AAAAAAAA' }],
    } as const;
    await assert.rejects(h.followUp(image), RangeError);
    await assert.rejects(h.steer(text), RangeError);
    assert.equal((await h.prompt('x'.repeat(10))).end.reason, 'complete');
  });

  it('limits steering messages pushed directly', async () => {
    const queue = new SteerQueue({ maxQueued: 2, maxPromptChars: 3 });
    queue.open();
    await assert.rejects(queue.push(userMessage('long')), RangeError);
  });

  it('does not export SystemPromptBuilder from the harness module twice', async () => {
    const mod = (await import('../src/harness.ts')) as Record<string, unknown>;
    assert.equal('SystemPromptBuilder' in mod, false);
    assert.equal(typeof harnessIndex.SystemPromptBuilder, 'function');
  });
});

describe('disposal', () => {
  it('waits for a pending checkpoint write when disposed', async () => {
    const memory = new MemorySessionStore();
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let written = false;
    const h = new Harness({
      agent: { model: new ScriptedModel([textReply('ok')]), limits },
      store: store({
        read: (s) => memory.read(s),
        append: async (m) => {
          started.resolve();
          await release.promise;
          await memory.append(m);
          written = true;
        },
      }),
    });
    const run = h.prompt('hi');
    run.catch(() => {});
    await started.promise;
    let disposed = false;
    const disposing = h[Symbol.asyncDispose]().then(() => {
      disposed = true;
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(disposed, false);
    release.resolve();
    await disposing;
    assert.equal(written, true);
  });

  it('bounds the wait by the stop grace', async () => {
    const clock = new ManualClock();
    const started = Promise.withResolvers<void>();
    const h = new Harness({
      clock,
      agent: { model: new ScriptedModel([textReply('ok')]), limits, stopGraceMs: 100 },
      store: store({
        append: async () => {
          started.resolve();
          await new Promise(() => {});
        },
      }),
    });
    h.prompt('hi').catch(() => {});
    await started.promise;
    let disposed = false;
    const disposing = h[Symbol.asyncDispose]().then(() => {
      disposed = true;
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(disposed, false);
    clock.advance(100);
    await disposing;
  });

  it('makes a disposed steering queue terminal', async () => {
    const queue = new SteerQueue({ maxQueued: 1 });
    await queue[Symbol.asyncDispose]();
    assert.throws(() => queue.open(), { code: 'closed' });
    await assert.rejects(queue.push(userMessage('hi')), { code: 'closed' });
  });
});

describe('restoring transcripts', () => {
  it('fails a run with invalid_session when the store returns a non-array', async () => {
    const h = new Harness({
      agent: { model: new ScriptedModel([]), limits },
      store: store({ read: async () => ({ length: 0 }) as unknown as Message[] }),
    });
    await assert.rejects(h.prompt('hi'), { code: 'invalid_session' });
  });

  it('validates and bounds the transcript read by compactNow', async () => {
    const model = new ScriptedModel([textReply('summary')]);
    const make = (read: SessionStore['read'], maxRestoredMessages?: number) =>
      new Compactor({
        store: store({ read }),
        contextWindow: 8192,
        summarizer: model,
        ...(maxRestoredMessages === undefined ? {} : { maxRestoredMessages }),
      });
    await assert.rejects(make(async () => 'nope' as unknown as Message[]).compactNow(signal()), {
      code: 'invalid_session',
    });
    await assert.rejects(
      make(async () => [userMessage('a'), userMessage('b')], 1).compactNow(signal()),
      { code: 'session_full' },
    );
    await assert.rejects(
      make(async () => [{ role: 'user', content: 'x' } as unknown as Message]).compactNow(signal()),
      { code: 'invalid_message' },
    );
  });
});

describe('configurable limits', () => {
  it('lets the summarizer limits be set', async () => {
    const model = new ScriptedModel([textReply('y'.repeat(50))]);
    const summarizer = new Summarizer(model, {
      maxMessageChars: 100,
      maxFocusChars: 5,
      maxSummaryChars: 10,
    });
    await assert.rejects(
      summarizer.summarize([userMessage('a')], undefined, signal(), '123456'),
      RangeError,
    );
    const summary = await summarizer.summarize([userMessage('z'.repeat(500))], undefined, signal());
    assert.equal(summary.length, 10);
    const request = messageText(model.requests[0]!.messages[0]!);
    assert.ok(!request.includes('z'.repeat(101)));
    assert.equal(new Summarizer(model).maxMessageChars, 4000);
    assert.equal(new Summarizer(model).maxFocusChars, 2000);
  });

  it('lets the stored summary limit be set', async () => {
    const memory = new MemorySessionStore({ maxSummaryChars: 5 });
    await memory.append(userMessage('a'));
    await memory.append(userMessage('b'));
    await assert.rejects(
      memory.writeCompaction({ summary: '123456', firstKept: 1, tokensBefore: 1, madeAt: 2 }),
      { code: 'invalid_compaction' },
    );
  });

  it('lets the untrusted value limit be set', () => {
    const tag = untrustedWith({ maxValueChars: 5 });
    const out = tag`name ${'abcdefghij'}`;
    assert.ok(!out.includes('abcdefghij'));
    assert.throws(() => untrustedWith({ maxValueChars: 0 }), RangeError);
  });
});

describe('conformance', () => {
  for (const c of durableTranscriptConformance(() => new MemorySessionStore()))
    it(`MemorySessionStore durable transcript: ${c.name}`, () => c.run());
  for (const c of promptLockConformance(() => new MemorySessionStore().promptLock))
    it(`MemorySessionStore prompt lock: ${c.name}`, () => c.run());
  for (const [label, create] of [
    ['AllowAllPolicy', () => new AllowAllPolicy()],
    ['ToolRulesPolicy', () => new ToolRulesPolicy({ allow: ['read'], deny: ['delete'] })],
  ] as const)
    for (const c of toolPolicyConformance(create))
      it(`${label} tool policy: ${c.name}`, () => c.run());

  it('catches a policy that returns input outside rewrite', async () => {
    const bad = { decide: async () => ({ allow: true, input: {} }) as unknown as PolicyDecision };
    const results = await Promise.allSettled(toolPolicyConformance(() => bad).map((c) => c.run()));
    assert.ok(results.some((r) => r.status === 'rejected'));
  });

  it('scripts approvals in order', async () => {
    const approver = new ScriptedApprover([{ approved: true }, { approved: false }]);
    const gate = new PolicyGate({ policy: askPolicy, approver });
    assert.equal((await gate.check(call, signal())).allow, true);
    assert.equal((await gate.check(call, signal())).allow, false);
    await assert.rejects(gate.check(call, signal()), { code: 'script_exhausted' });
    assert.equal(approver.requests.length, 3);
    assert.equal(approver.requests[0]?.call.name, 'write');
  });
});

describe('harness approval timeout', () => {
  it('passes approvalTimeoutMs through to the policy gate', async () => {
    const clock = new ManualClock();
    const tool = new FunctionTool({
      name: 'write',
      description: 'Write',
      input: s.object({}),
      run: async () => 'written',
    });
    const model = new ScriptedModel([toolCallReply('write', {}), textReply('done')]);
    const h = new Harness({
      clock,
      agent: { model, limits, tools: [tool] },
      store: new MemorySessionStore(),
      policy: askPolicy,
      approvalTimeoutMs: 50,
      approver: { approve: () => new Promise<ApprovalAnswer>(() => {}) },
    });
    const run = h.prompt('go');
    for (let i = 0; i < 20 && clock.pending === 0; i++) await new Promise((r) => setImmediate(r));
    clock.advance(50);
    const result = await run;
    assert.equal(result.end.reason, 'complete');
    const tool_result = result.messages.find((m) => m.role === 'tool');
    assert.match(messageText(tool_result!), /approv/i);
  });
});

it('accepts padded images at the decoded byte limit', async () => {
  const h = new Harness({
    agent: { model: new ScriptedModel([textReply('ok')]), limits },
    store: new MemorySessionStore(),
    maxPromptImageBytes: 3,
  });
  const result = await h.prompt({
    role: 'user',
    content: [
      { type: 'image', mimeType: 'image/png', data: 'AA==' },
      { type: 'image', mimeType: 'image/png', data: 'AAA=' },
    ],
  });
  assert.equal(result.end.reason, 'complete');
});

it('requires a clock that can time disposal', () => {
  assert.throws(
    () =>
      new Harness({
        agent: { model: new ScriptedModel([]), limits },
        store: new MemorySessionStore(),
        clock: { now: () => 0 } as never,
      }),
    TypeError,
  );
});

it('closes the session store prompt lock with the store', async () => {
  const session = new MemorySessionStore();
  session.close();
  await assert.rejects(
    session.promptLock.run('prompt', async () => {}, signal()),
    { code: 'closed' },
  );
});

it('bounds recorded approvals including exhausted requests and isolates snapshots', async () => {
  const approver = new ScriptedApprover([], { maxRequests: 2 });
  for (const name of ['a', 'b', 'c']) {
    await assert.rejects(approver.approve({ ...call, name }, { prompt: name }, signal()), {
      code: 'script_exhausted',
    });
  }
  assert.deepEqual(
    approver.requests.map((r) => r.call.name),
    ['b', 'c'],
  );
  Reflect.set(approver.requests[0]!.call, 'name', 'edited');
  assert.equal(approver.requests[0]!.call.name, 'b');
});

it('denies a late approval before its delayed timer fires', async () => {
  let now = 10;
  const grants = new GrantCache();
  const gate = new PolicyGate({
    policy: askPolicy,
    grants,
    approvalTimeoutMs: 50,
    clock: { now: () => now, sleep: () => new Promise<void>(() => {}) },
    approver: {
      approve: async () => {
        now += 50;
        return { approved: true, grant: { ttlMs: 100 } };
      },
    },
  });
  const decision = await gate.check(call, signal());
  assert.equal(decision.allow, false);
  assert.equal(!decision.allow && decision.reasonCode, 'approval_timeout');
  assert.equal(grants.has(call.name), false);
});

it('revokes cached grants on disposal and refuses new grants', async () => {
  const grants = new GrantCache();
  grants.grant('write', 60_000);
  await grants[Symbol.asyncDispose]();
  assert.equal(grants.has('write'), false);
  assert.throws(() => grants.grant('write', 60_000), { code: 'closed' });
});

it('releases scripted approval answers and history on close', async () => {
  const approver = new ScriptedApprover([{ approved: true }, { approved: true }]);
  await approver.approve(call, { prompt: 'approve?' }, signal());
  await approver[Symbol.asyncDispose]();
  assert.equal(approver.remaining, 0);
  assert.deepEqual(approver.requests, []);
  await assert.rejects(approver.approve(call, { prompt: 'approve?' }, signal()), {
    code: 'closed',
  });
});

it('honors grant revocation while reading the injected clock', () => {
  let revoke = false;
  const cache = new GrantCache({
    clock: {
      now() {
        if (revoke) cache.clear();
        return 10;
      },
      sleep: async () => {},
    },
  });
  cache.grant('write', 10);
  revoke = true;
  assert.equal(cache.has('write'), false);
});

it('limits all rule patterns together before compiling any of them', () => {
  const allow = Array<string>(10_000).fill('read');
  assert.doesNotThrow(() => new ToolRulesPolicy({ allow }));
  assert.throws(() => new ToolRulesPolicy({ allow, ask: ['write'] }), RangeError);
  assert.doesNotThrow(() => new ToolRulesPolicy({ allow, deny: ['remove'], maxPatterns: 10_001 }));
  assert.throws(() => new ToolRulesPolicy({ maxPatterns: -1 }), RangeError);
  const deny = ['remove'];
  Object.defineProperty(deny, 0, { get: () => assert.fail('read beyond capacity') });
  assert.throws(() => new ToolRulesPolicy({ deny, ask: ['write'], maxPatterns: 1 }), RangeError);
});

it('limits scripted answers independently of request history before copying them', () => {
  const answers = Array<ApprovalAnswer>(10_000).fill({ approved: true });
  assert.equal(new ScriptedApprover(answers).remaining, 10_000);
  answers.push({ approved: false });
  assert.throws(() => new ScriptedApprover(answers), RangeError);
  assert.equal(
    new ScriptedApprover(answers, { maxAnswers: 10_001, maxRequests: 1 }).remaining,
    10_001,
  );
  assert.throws(() => new ScriptedApprover([], { maxAnswers: -1 }), RangeError);
  Object.defineProperty(answers, 0, { get: () => assert.fail('read beyond capacity') });
  assert.throws(() => new ScriptedApprover(answers, { maxAnswers: 1 }), RangeError);
});

it('retries a compaction load cancelled while reading its summary', async () => {
  const controller = new AbortController();
  let reads = 0;
  const transcript = [userMessage('one'), userMessage('two')];
  const compactor = new Compactor({
    contextWindow: 4096,
    summarizer: new ScriptedModel([]),
    store: store({
      readCompaction: async () => {
        reads++;
        return {
          firstKept: 1,
          madeAt: 2,
          tokensBefore: 2,
          get summary() {
            if (reads === 1) controller.abort();
            return 'summary';
          },
        };
      },
    }),
  });
  await assert.rejects(
    compactor.prepare(transcript, controller.signal),
    (e) => e === controller.signal.reason,
  );
  assert.equal(compactor.compaction, undefined);
  await compactor.prepare(transcript, signal());
  assert.equal(reads, 2);
});

it('rejects prepared context when the token estimator cancels', async () => {
  const controller = new AbortController();
  const compactor = new Compactor({
    contextWindow: 4096,
    summarizer: new ScriptedModel([]),
    store: new MemorySessionStore(),
    estimator: {
      estimate() {
        controller.abort();
        return 1;
      },
    },
  });
  await assert.rejects(
    compactor.prepare([userMessage('one')], controller.signal),
    (e) => e === controller.signal.reason,
  );
});

it('isolates the cached summary from the store write argument', async () => {
  const memory = new MemorySessionStore({ messages: [userMessage('one'), userMessage('two')] });
  const write = memory.writeCompaction.bind(memory);
  memory.writeCompaction = async (value, signal) => {
    await write(value, signal);
    Object.assign(value, { summary: 'changed by adapter' });
  };
  const compactor = new Compactor({
    contextWindow: 4096,
    keepRecentTokens: 1,
    summarizer: new ScriptedModel([textReply('summary')]),
    store: memory,
  });
  assert.equal(await compactor.compactNow(signal()), true);
  assert.deepEqual(compactor.compaction, await memory.readCompaction());
});

it('bounds a supplied previous summary in the first model request', async () => {
  const model = new ScriptedModel([textReply('result')]);
  const summarizer = new Summarizer(model, { maxSummaryChars: 5 });
  const summary = await summarizer.summarize([userMessage('next')], 'abcde-overflow', signal());
  assert.equal(summary, 'resul');
  const request = messageText(model.requests[0]!.messages[0]!);
  assert.match(request, /<previous-summary>\nabcde\n<\/previous-summary>/);
});

it('bounds each escaped message including its tool calls', async () => {
  const model = new ScriptedModel([textReply('summary')]);
  await new Summarizer(model, { maxMessageChars: 100 }).summarize(
    [
      {
        role: 'assistant',
        content: Array.from({ length: 8 }, (_, i) => ({
          type: 'tool_call',
          id: String(i),
          name: 'read',
          arguments: { path: '<focus>'.repeat(6) },
        })),
      },
    ],
    undefined,
    signal(),
  );
  const request = messageText(model.requests[0]!.messages[0]!);
  const transcript = request.split('<transcript>\n')[1]!.split('\n</transcript>')[0]!;
  assert.ok(transcript.length <= 100);
  assert.ok(transcript.startsWith('[assistant]'));
  assert.ok(transcript.endsWith('[focus tag]"}'));
});

it('honors cancellation from the harness conformance runner', async () => {
  const cases = toolPolicyConformance(() => new AllowAllPolicy());
  const signal = AbortSignal.abort(new Error('stop probes'));
  await assert.rejects(cases[0]!.run(signal), (error) => error === signal.reason);
});

it('bounds policy conformance samples before reading them', () => {
  const samples = [call, call];
  Object.defineProperty(samples, 0, {
    get() {
      throw new Error('sample was read');
    },
  });
  assert.throws(
    () => toolPolicyConformance(() => new AllowAllPolicy(), samples, { maxCalls: 1 }),
    RangeError,
  );
});

it('isolates policy conformance samples from callers and policy callbacks', async () => {
  const example = { ...call, input: { path: 'initial' } };
  const seen: unknown[] = [];
  const probes = toolPolicyConformance(
    () => ({
      async decide(request) {
        seen.push(request.input.path);
        request.input.path = 'edited by policy';
        return { allow: true };
      },
    }),
    [example],
  );
  example.input.path = 'edited by caller';
  await probes[0]!.run();
  assert.deepEqual(seen, ['initial', 'initial']);
  assert.equal(example.input.path, 'edited by caller');
});

it('skips policy checks when the conformance fixture opens after cancellation', async () => {
  const opening = Promise.withResolvers<AllowAllPolicy>();
  let calls = 0;
  const [probe] = toolPolicyConformance(() => opening.promise);
  const controller = new AbortController();
  const running = probe!.run(controller.signal);
  controller.abort();
  await assert.rejects(running, (error) => error === controller.signal.reason);
  opening.resolve({
    async decide() {
      calls++;
      return { allow: true };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 0);
});

it('omits untrusted decision keys from conformance errors', async () => {
  const [probe] = toolPolicyConformance(() => ({
    async decide() {
      return { allow: true, 'private-adapter-field': 1 };
    },
  }));
  await assert.rejects(
    probe!.run(),
    (error) => error instanceof Error && !error.message.includes('private-adapter-field'),
  );
});

it('gives each policy sample a fresh principal', async () => {
  const subjects: string[] = [];
  const [probe] = toolPolicyConformance(
    () => ({
      async decide(_call, principal) {
        if (principal) {
          subjects.push(principal.subject ?? '');
          Reflect.set(principal, 'subject', 'changed');
        }
        return { allow: true };
      },
    }),
    [call, call],
  );
  await probe!.run();
  assert.deepEqual(subjects, ['user', 'user']);
});

it('detects transcript corruption when append edits its input before saving it', async () => {
  const [probe] = sessionStoreConformance(() => {
    const memory = new MemorySessionStore();
    return store({
      read: (signal) => memory.read(signal),
      async append(message, signal) {
        Reflect.set(message, 'content', [{ type: 'text', text: 'changed' }]);
        await memory.append(message, signal);
      },
    });
  });
  await assert.rejects(probe!.run(), { code: 'conformance_failed' });
});

it('sanitizes unreadable transcript boundaries when validating compactions', () => {
  const cause = new Error('private transcript text');
  const transcript = [userMessage('a'), userMessage('b')];
  Object.defineProperty(transcript, 1, {
    get() {
      throw cause;
    },
  });
  assert.throws(
    () =>
      harnessIndex.parseCompaction(
        { summary: 's', madeAt: 2, firstKept: 1, tokensBefore: 2 },
        transcript,
      ),
    (err) =>
      err instanceof Error &&
      'code' in err &&
      err.code === 'invalid_compaction' &&
      err.cause === cause &&
      !err.message.includes('private'),
  );
});
