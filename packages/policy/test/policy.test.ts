import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  decisionSinkConformance,
  policyApproverConformance,
  policyEngineConformance,
} from '@tokenfold/policy/testing';
import { ManualClock } from '@tokenfold/util';
import {
  canonicalPath,
  DecisionLog,
  type DecisionRecord,
  type DecisionRequest,
  DenyAllApprover,
  Enforcer,
  EnforcerToolPolicy,
  GENESIS,
  MemoryDecisionSink,
  Policy,
  type PolicyApprover,
  type PolicyDocument,
  PolicyError,
  PolicyReplayer,
  RuleEngine,
} from '../src/index.ts';

const signal = (): AbortSignal => new AbortController().signal;

const doc = (
  rules: PolicyDocument['rules'],
  extra: Partial<PolicyDocument> = {},
): PolicyDocument => ({
  schema: 'tokenfold.policy.v1',
  version: '1',
  inputs: {
    'fs_*': { path: 'path' },
    http_get: { url: 'string' },
    pay: { amount: 'int', currency: 'string' },
  },
  rules,
  ...extra,
});

const req = (
  tool: string,
  inputs: DecisionRequest['inputs'] = {},
  extra: Partial<DecisionRequest> = {},
): DecisionRequest => ({
  agent: 'support-bot',
  tool,
  inputs,
  ...extra,
});

describe('Policy decisions', () => {
  it('denies by default and permits by tool glob, with a digest on every decision', async () => {
    const policy = await Policy.create(
      doc([{ id: 'read', effect: 'permit', tools: ['fs_read*'] }]),
    );
    const allowed = policy.decide(req('fs_read_file', { path: 'a.txt' }));
    assert.equal(allowed.outcome, 'allow');
    assert.equal(allowed.code, 'permitted');
    assert.deepEqual(allowed.ruleIds, ['read']);
    assert.match(allowed.digest, /^sha256:[0-9a-f]{64}$/);
    const denied = policy.decide(req('fs_write', { path: 'a.txt' }));
    assert.deepEqual([denied.outcome, denied.code], ['deny', 'no_matching_rule']);
    assert.notEqual(allowed.id, denied.id);
  });

  it('lets any forbid win and escalates over permit', async () => {
    const policy = await Policy.create(
      doc([
        { id: 'all', effect: 'permit', tools: ['*'] },
        {
          id: 'no-secrets',
          effect: 'forbid',
          tools: ['fs_*'],
          constraints: [{ id: 'c1', input: 'path', kind: 'prefix', values: ['secrets/'] }],
        },
        {
          id: 'pay-review',
          effect: 'escalate',
          tools: ['pay'],
          constraints: [{ id: 'big', input: 'amount', kind: 'min', value: 100 }],
        },
      ]),
    );
    const forbidden = policy.decide(req('fs_read', { path: 'secrets/key' }));
    assert.deepEqual(
      [forbidden.outcome, forbidden.code, forbidden.ruleIds],
      ['deny', 'forbidden', ['no-secrets']],
    );
    assert.equal(policy.decide(req('fs_read', { path: 'docs/a' })).outcome, 'allow');
    const big = policy.decide(req('pay', { amount: 500, currency: 'USD' }));
    assert.deepEqual(
      [big.outcome, big.code, big.ruleIds],
      ['escalate', 'approval_required', ['pay-review']],
    );
    assert.equal(policy.decide(req('pay', { amount: 5, currency: 'USD' })).outcome, 'allow');
  });

  it('evaluates each constraint kind', async () => {
    const policy = await Policy.create(
      doc([
        {
          id: 'web',
          effect: 'permit',
          tools: ['http_get'],
          constraints: [
            { id: 'https', input: 'url', kind: 'prefix', values: ['https://'] },
            {
              id: 'not-internal',
              input: 'url',
              kind: 'deny_glob',
              values: ['https://*.INTERNAL/**'],
              ignoreCase: true,
            },
          ],
        },
        {
          id: 'pay',
          effect: 'permit',
          tools: ['pay'],
          constraints: [
            { id: 'cur', input: 'currency', kind: 'one_of', values: ['USD', 'EUR'] },
            { id: 'lo', input: 'amount', kind: 'min', value: 1 },
            { id: 'hi', input: 'amount', kind: 'max', value: 50 },
          ],
        },
      ]),
    );
    assert.equal(policy.decide(req('http_get', { url: 'https://example.com/x' })).outcome, 'allow');
    assert.equal(policy.decide(req('http_get', { url: 'http://example.com' })).outcome, 'deny');
    assert.equal(
      policy.decide(req('http_get', { url: 'https://db.internal/admin' })).outcome,
      'deny',
    );
    assert.equal(policy.decide(req('pay', { amount: 50, currency: 'EUR' })).outcome, 'allow');
    assert.equal(policy.decide(req('pay', { amount: 51, currency: 'EUR' })).outcome, 'deny');
    assert.equal(policy.decide(req('pay', { amount: 0, currency: 'EUR' })).outcome, 'deny');
    assert.equal(policy.decide(req('pay', { amount: 5, currency: 'GBP' })).outcome, 'deny');
  });

  it('matches agents and the principal acted for', async () => {
    const policy = await Policy.create(
      doc([
        {
          id: 'staff',
          effect: 'permit',
          tools: ['pay'],
          agents: ['billing-*'],
          onBehalfOf: ['*@example.com'],
        },
      ]),
    );
    const base = { amount: 1, currency: 'USD' };
    assert.equal(
      policy.decide(req('pay', base, { agent: 'billing-bot', onBehalfOf: 'ada@example.com' }))
        .outcome,
      'allow',
    );
    assert.equal(
      policy.decide(req('pay', base, { agent: 'billing-bot', onBehalfOf: 'eve@evil.test' }))
        .outcome,
      'deny',
    );
    assert.equal(
      policy.decide(req('pay', base, { agent: 'billing-bot' })).outcome,
      'deny',
      'no principal',
    );
    assert.equal(
      policy.decide(req('pay', base, { agent: 'support-bot', onBehalfOf: 'ada@example.com' }))
        .outcome,
      'deny',
    );
  });

  it('denies revoked agents and tools even when permitted', async () => {
    const policy = await Policy.create(
      doc([{ id: 'all', effect: 'permit', tools: ['*'] }], {
        revoked: { agents: ['rogue-*'], tools: ['pay'] },
      }),
    );
    assert.equal(
      policy.decide(req('fs_read', { path: 'a' }, { agent: 'rogue-1' })).code,
      'agent_revoked',
    );
    assert.equal(policy.decide(req('pay', { amount: 1, currency: 'USD' })).code, 'tool_revoked');
  });

  it('treats a constraint it cannot evaluate as a denial, and an engine that throws too', async () => {
    const policy = await Policy.create(
      doc([
        {
          id: 'odd',
          effect: 'permit',
          tools: ['other'],
          constraints: [{ id: 'c', input: 'undeclared', kind: 'one_of', values: ['x'] }],
        },
      ]),
    );
    const missing = policy.decide(req('other', { undeclared: 'x' }));
    assert.deepEqual([missing.outcome, missing.code], ['deny', 'evaluation_error']);
    assert.match(missing.reasons[0] ?? '', /missing or not declared/);
    const broken = await Policy.create(doc([]), {
      engine: {
        evaluate() {
          throw new Error('engine down');
        },
      },
    });
    assert.deepEqual(
      [broken.decide(req('x')).outcome, broken.decide(req('x')).code],
      ['deny', 'engine_error'],
    );
    const bogus = await Policy.create(doc([]), {
      engine: { evaluate: () => ({ outcome: 'maybe' }) as never },
    });
    assert.equal(bogus.decide(req('x')).code, 'engine_error');
  });

  it('uses the engine outcome it validated and rejects malformed rule IDs', async () => {
    let reads = 0;
    const policy = await Policy.create(doc([]), {
      engine: {
        evaluate: () => ({
          get outcome() {
            return ++reads === 1 ? ('deny' as const) : ('allow' as const);
          },
          code: 'forbidden',
          ruleIds: ['x'],
          errors: [],
        }),
      },
    });
    assert.equal(policy.decide(req('pay')).outcome, 'deny');
    assert.equal(reads, 1);
    const malformed = await Policy.create(doc([]), {
      engine: {
        evaluate: () => ({
          outcome: 'allow',
          code: 'permitted',
          ruleIds: [null] as never,
          errors: [],
        }),
      },
    });
    assert.equal(malformed.decide(req('pay')).code, 'engine_error');
  });

  it('refuses invalid documents with a location', async () => {
    const cases: [unknown, RegExp][] = [
      [{ ...doc([]), schema: 'v0' }, /schema/],
      [doc([{ id: 'a', effect: 'maybe' as never, tools: ['x'] }]), /effect/],
      [doc([{ id: 'a', effect: 'permit', tools: [] }]), /rules\[0\]\.tools/],
      [
        doc([
          { id: 'a', effect: 'permit', tools: ['x'] },
          { id: 'a', effect: 'permit', tools: ['y'] },
        ]),
        /Duplicate rule id/,
      ],
      [
        doc([
          {
            id: 'a',
            effect: 'permit',
            tools: ['x'],
            constraints: [{ id: 'c', input: 'p', kind: 'min', value: Number.NaN }],
          },
        ]),
        /finite/,
      ],
      [
        doc([{ id: 'a', effect: 'permit', tools: ['x'], extra: 1 } as never]),
        /Unknown field "extra"/,
      ],
      [doc([], { inputs: { x: { p: 'float' as never } } }), /input type/],
      [doc([{ id: 'has space', effect: 'permit', tools: ['x'] }]), /id must be/],
    ];
    for (const [value, message] of cases) {
      await assert.rejects(
        Policy.create(value),
        (e: unknown) => e instanceof PolicyError && message.test(e.message),
      );
    }
  });

  it('gives equal documents the same digest regardless of key order', async () => {
    const a = await Policy.create({
      schema: 'tokenfold.policy.v1',
      version: '1',
      rules: [{ id: 'r', effect: 'permit', tools: ['x'] }],
    });
    const b = await Policy.create({
      rules: [{ tools: ['x'], effect: 'permit', id: 'r' }],
      version: '1',
      schema: 'tokenfold.policy.v1',
    });
    assert.equal(a.digest, b.digest);
    assert.ok(Object.isFrozen(a.document.rules[0]));
  });
});

describe('recordable inputs', () => {
  it('uses the validated tool and audit identifiers without reading them again', async () => {
    const policy = await Policy.create(doc([{ id: 'read', effect: 'permit', tools: ['fs_read'] }]));
    let tools = 0;
    let ids = 0;
    const result = policy.recordable({
      ...req('fs_read', { path: './docs/a' }),
      get tool() {
        return ++tools === 1 ? 'fs_read' : 'pay';
      },
      get callId() {
        return String(++ids);
      },
    });
    assert.deepEqual(result.request, req('fs_read', { path: 'docs/a' }, { callId: '1' }));
    assert.equal(tools, 1);
    assert.equal(ids, 1);
  });

  it('keeps only declared inputs, typed and canonical', async () => {
    const policy = await Policy.create(doc([]));
    const { request, problem } = policy.recordable(
      req('fs_read', { path: './docs//a/./b.md', token: 'secret' }, { callId: 'c1' }),
    );
    assert.equal(problem, undefined);
    assert.deepEqual(request, {
      agent: 'support-bot',
      tool: 'fs_read',
      inputs: { path: 'docs/a/b.md' },
      callId: 'c1',
    });
  });

  it('matches a slash-terminated prefix against the directory itself', async () => {
    const policy = await Policy.create(
      doc([
        { id: 'all', effect: 'permit', tools: ['*'] },
        {
          id: 'no-secrets',
          effect: 'forbid',
          tools: ['*'],
          constraints: [{ id: 's', input: 'path', kind: 'prefix', values: ['secrets/'] }],
        },
      ]),
    );
    for (const path of ['secrets', './secrets/', 'secrets/a.txt', 'secrets//']) {
      assert.equal(policy.decide(req('fs_read', { path })).code, 'forbidden', path);
    }
    for (const path of ['secrets-public.md', '.', 'docs/secrets']) {
      assert.equal(policy.decide(req('fs_read', { path })).outcome, 'allow', path);
    }
  });

  it('rejects traversal and wrong types', async () => {
    const policy = await Policy.create(doc([{ id: 'all', effect: 'permit', tools: ['*'] }]));
    for (const path of ['../etc/passwd', 'a/../../b', 'a\\..\\b', '%2e%2e/x', 'a\u0000b']) {
      const decision = policy.decide(req('fs_read', { path }));
      assert.deepEqual([decision.outcome, decision.code], ['deny', 'path_traversal'], path);
    }
    assert.equal(policy.decide(req('pay', { amount: 1.5, currency: 'USD' })).code, 'invalid_input');
    assert.equal(
      policy.decide(req('pay', { amount: '5' as never, currency: 'USD' })).code,
      'invalid_input',
    );
    assert.equal(policy.decide({ agent: '', tool: 'x', inputs: {} }).code, 'invalid_request');
    assert.equal(canonicalPath('/abs//x/'), '/abs/x');
    assert.equal(canonicalPath(''), '.');
    assert.equal(canonicalPath('./'), '.');
  });
});

describe('DecisionLog', () => {
  const body = (n: number) => ({
    schema: 'tokenfold.decision.v1' as const,
    ts: n,
    mode: 'enforce' as const,
    request: req('fs_read'),
    decision: {
      id: `d${n}`,
      outcome: 'allow' as const,
      code: 'permitted',
      reasons: [],
      ruleIds: [],
      digest: GENESIS,
    },
    final: 'allow' as const,
    finalCode: 'permitted',
  });

  it('releases in-memory audit records only on explicit sink disposal', async () => {
    const sink = new MemoryDecisionSink();
    const row = await new DecisionLog(sink).append(body(1));
    assert.equal(sink.records.length, 1);
    await sink[Symbol.asyncDispose]();
    assert.deepEqual(sink.records, []);
    await assert.rejects(sink.append(row), { code: 'closed' });
  });

  it('bounds verification and closes a pending reader on cancellation', async () => {
    const log = new DecisionLog(new MemoryDecisionSink());
    const rows = [await log.append(body(1)), await log.append(body(2))];
    await assert.rejects(DecisionLog.verify(rows, { maxRecords: 1 }), { code: 'log_limit' });
    const controller = new AbortController();
    const release = Promise.withResolvers<IteratorResult<DecisionRecord>>();
    let closed = false;
    const pending = DecisionLog.verify(
      {
        [Symbol.asyncIterator]() {
          return {
            next: () => release.promise,
            return: async () => {
              closed = true;
              return { done: true, value: undefined };
            },
          };
        },
      },
      { signal: controller.signal },
    );
    controller.abort();
    try {
      await assert.rejects(pending, (error) => error === controller.signal.reason);
      assert.equal(closed, true);
    } finally {
      release.resolve({ done: true, value: undefined });
    }
  });

  it('refuses malformed verification iterator results and sanitizes reader failures', async () => {
    const cause = new Error('private storage detail');
    for (const next of [
      () => ({ done: 'false' }),
      () => null,
      () => {
        throw cause;
      },
    ]) {
      let closed = false;
      const rows = {
        [Symbol.iterator]() {
          return {
            next,
            return() {
              closed = true;
              return { done: true };
            },
          };
        },
      };
      await assert.rejects(
        DecisionLog.verify(rows as never),
        (e) =>
          e instanceof Error &&
          'code' in e &&
          e.code === 'log_read_failed' &&
          !e.message.includes('private'),
      );
      assert.equal(closed, true);
    }
  });

  it('reports the expected position for unreadable or nonnumeric audit records', async () => {
    const log = new DecisionLog(new MemoryDecisionSink());
    const first = await log.append(body(1));
    for (const invalid of [
      null,
      { seq: 'private sequence' },
      {
        get seq() {
          throw new Error('private field');
        },
      },
    ]) {
      assert.deepEqual(await DecisionLog.verify([first, invalid as never]), {
        ok: false,
        count: 2,
        brokenAt: 2,
      });
    }
  });

  it('bounds queued appends and reuses the slot of a cancelled waiter', async () => {
    const release = Promise.withResolvers<void>();
    const log = new DecisionLog({ append: () => release.promise }, { maxWaiting: 1 });
    const first = log.append(body(1));
    const controller = new AbortController();
    const queued = log.append(body(2), controller.signal);
    const excess = log.append(body(3));
    controller.abort();
    const rejected = assert.rejects(queued, (error) => error === controller.signal.reason);
    const accepted = log.append(body(4));
    release.resolve();
    await rejected;
    await assert.rejects(excess, { code: 'queue_full' });
    assert.equal((await first).seq, 1);
    assert.equal((await accepted).seq, 2);
  });

  it('isolates committed decisions and the chain head from the sink’s working record', async () => {
    const persisted: DecisionRecord[] = [];
    const log = new DecisionLog({
      async append(record) {
        persisted.push(structuredClone(record));
        Object.assign(record, { hash: GENESIS });
      },
    });
    const first = await log.append(body(1));
    assert.deepEqual(first, persisted[0]);
    assert.equal(log.last?.hash, first.hash);
    await log.append(body(2));
    assert.deepEqual(await DecisionLog.verify(persisted), { ok: true, count: 2 });
  });

  it('stops before invoking the decision sink when cancelled during hashing', async () => {
    const records: DecisionRecord[] = [];
    const log = new DecisionLog({
      async append(record) {
        records.push(record);
      },
    });
    const controller = new AbortController();
    const pending = log.append(body(1), controller.signal);
    await Promise.resolve();
    controller.abort();
    await assert.rejects(pending, (e) => e === controller.signal.reason);
    assert.deepEqual(records, []);
    assert.equal(log.last, undefined);
    assert.equal((await log.append(body(2))).seq, 1);
  });

  it('enforces capacity and cancellation when copying a decision invokes user code', async () => {
    const record = await new DecisionLog(new MemoryDecisionSink()).append(body(1));
    const sink = new MemoryDecisionSink(1);
    const controller = new AbortController();
    await assert.rejects(
      sink.append(
        {
          ...record,
          get seq() {
            controller.abort();
            return 2;
          },
        },
        controller.signal,
      ),
      (e) => e === controller.signal.reason,
    );
    let nested: Promise<void> | undefined;
    await assert.rejects(
      sink.append({
        ...record,
        get seq() {
          nested = sink.append(record);
          return 2;
        },
      }),
      { code: 'log_full' },
    );
    await nested;
    assert.deepEqual(sink.records, [record]);
  });

  it('chains records and detects tampering, removal and reordering', async () => {
    const sink = new MemoryDecisionSink();
    const log = new DecisionLog(sink);
    const appended = await Promise.all([1, 2, 3, 4].map((n) => log.append(body(n))));
    assert.deepEqual(
      appended.map((r) => r.seq),
      [1, 2, 3, 4],
    );
    assert.equal(appended[0]!.prevHash, GENESIS);
    assert.deepEqual(await DecisionLog.verify(sink.records), { ok: true, count: 4 });
    const tampered = sink.records.map((r) => structuredClone(r)) as DecisionRecord[];
    (tampered[2] as { final: string }).final = 'deny';
    assert.deepEqual(await DecisionLog.verify(tampered), { ok: false, count: 3, brokenAt: 3 });
    const removed = [sink.records[0]!, sink.records[2]!];
    assert.equal((await DecisionLog.verify(removed)).ok, false);
    assert.equal((await DecisionLog.verify([sink.records[1]!, sink.records[0]!])).ok, false);
  });

  it('isolates queued decisions, stored records and the chain head from callers', async () => {
    const sink = new MemoryDecisionSink();
    const log = new DecisionLog(sink);
    const original = body(1);
    const pending = log.append(original);
    Reflect.set(original.request, 'tool', 'changed');
    assert.equal((await pending).request.tool, 'fs_read');
    Reflect.set(sink.records[0]!.request, 'tool', 'changed');
    Reflect.set(log.last!, 'seq', 99);
    assert.equal((await log.append(body(2))).seq, 2);
    assert.deepEqual(await DecisionLog.verify(sink.records), { ok: true, count: 2 });
  });

  it('requires genesis or a matching trusted checkpoint for the first record', async () => {
    const log = new DecisionLog(new MemoryDecisionSink());
    const first = await log.append(body(1));
    const second = await log.append(body(2));
    const suffix = [second];
    assert.deepEqual(await DecisionLog.verify(suffix), { ok: false, count: 1, brokenAt: 2 });
    assert.deepEqual(await DecisionLog.verify(suffix, { last: first }), { ok: true, count: 1 });
    assert.equal(
      (await DecisionLog.verify(suffix, { last: { ...first, hash: GENESIS } })).ok,
      false,
    );
    assert.equal((await DecisionLog.verify(suffix, { last: second })).ok, false);
  });

  it('checks a verified segment against an independent final checkpoint', async () => {
    const log = new DecisionLog(new MemoryDecisionSink());
    const first = await log.append(body(1));
    const end = await log.append(body(2));
    const extra = await log.append(body(3));
    const options = { last: first, expectedHead: { seq: end.seq, hash: end.hash } };
    assert.deepEqual(await DecisionLog.verify([], options), { ok: false, count: 0, brokenAt: 2 });
    assert.deepEqual(await DecisionLog.verify([end], options), { ok: true, count: 1 });
    assert.deepEqual(await DecisionLog.verify([end, extra], options), {
      ok: false,
      count: 2,
      brokenAt: 3,
    });
    assert.deepEqual(
      await DecisionLog.verify([end], { ...options, expectedHead: { seq: 2, hash: GENESIS } }),
      { ok: false, count: 1, brokenAt: 2 },
    );
    assert.deepEqual(await DecisionLog.verify([], { last: end, expectedHead: end }), {
      ok: true,
      count: 0,
    });
    await assert.rejects(DecisionLog.verify([], { last: end, expectedHead: first }), RangeError);
  });

  it('pins an empty log and snapshots the expected head before reading streamed rows', async () => {
    const genesis = { seq: 0, hash: GENESIS };
    assert.deepEqual(await DecisionLog.verify([], { expectedHead: genesis }), {
      ok: true,
      count: 0,
    });
    const log = new DecisionLog(new MemoryDecisionSink());
    const first = await log.append(body(1));
    await assert.rejects(
      DecisionLog.verify([], { expectedHead: { seq: 0, hash: first.hash } }),
      TypeError,
    );
    assert.deepEqual(await DecisionLog.verify([first], { expectedHead: genesis }), {
      ok: false,
      count: 1,
      brokenAt: 1,
    });
    const head = { seq: first.seq, hash: first.hash };
    async function* rows() {
      head.hash = GENESIS;
      yield first;
    }
    assert.deepEqual(await DecisionLog.verify(rows(), { expectedHead: head }), {
      ok: true,
      count: 1,
    });
  });

  it('validates recovered checkpoints and stops before sequence numbers lose precision', async () => {
    const sink = new MemoryDecisionSink();
    const last = { seq: 1, hash: 'invalid' as typeof GENESIS };
    assert.throws(() => new DecisionLog(sink, { last }), TypeError);
    await assert.rejects(DecisionLog.verify([], { last }), TypeError);
    const log = new DecisionLog(sink, {
      last: { seq: Number.MAX_SAFE_INTEGER - 1, hash: GENESIS },
    });
    const end = await log.append(body(1));
    await assert.rejects(log.append(body(2)), { code: 'log_full' });
    assert.equal(sink.records.length, 1);
    assert.deepEqual(log.last, { seq: Number.MAX_SAFE_INTEGER, hash: end.hash });
  });

  it('verifies streamed records when a reader reuses its row object', async () => {
    const log = new DecisionLog(new MemoryDecisionSink());
    const first = await log.append(body(1));
    const second = await log.append(body(2));
    async function* rows() {
      const row = { ...first };
      yield row;
      yield Object.assign(row, second);
    }
    assert.deepEqual(await DecisionLog.verify(rows()), { ok: true, count: 2 });
  });

  it('continues an existing chain and leaves the chain unchanged when the sink fails', async () => {
    const sink = new MemoryDecisionSink(2);
    const log = new DecisionLog(sink);
    await log.append(body(1));
    await log.append(body(2));
    await assert.rejects(log.append(body(3)), /at most 2/);
    assert.equal(log.last?.seq, 2);
    const next = new MemoryDecisionSink();
    const resumed = new DecisionLog(next, { last: log.last! });
    const r3 = await resumed.append(body(3));
    assert.equal(r3.seq, 3);
    assert.deepEqual(await DecisionLog.verify([...sink.records, r3]), { ok: true, count: 3 });
  });
});

describe('Enforcer', () => {
  const policyDoc = doc([
    { id: 'all', effect: 'permit', tools: ['*'] },
    { id: 'review', effect: 'escalate', tools: ['pay'] },
    { id: 'no-delete', effect: 'forbid', tools: ['delete_*'] },
  ]);
  const setup = async (options: Partial<ConstructorParameters<typeof Enforcer>[0]> = {}) => {
    const sink = new MemoryDecisionSink();
    const enforcer = new Enforcer({
      policy: await Policy.create(policyDoc),
      log: new DecisionLog(sink),
      ...options,
    });
    return { sink, enforcer };
  };
  const payment = req('pay', { amount: 10, currency: 'USD' });

  it('records a denial when a declared input cannot be read', async () => {
    const { enforcer, sink } = await setup();
    const result = await enforcer.enforce(
      req('fs_read', {
        get path(): string {
          throw new Error('private adapter detail');
        },
      }),
    );
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'invalid_request');
    assert.equal(sink.records[0]?.requestValid, false);
    assert.deepEqual(sink.records[0]?.request, req('fs_read'));
    assert.equal(JSON.stringify(sink.records).includes('private adapter detail'), false);
  });

  it('evaluates shadow-only inputs without writing them to the active policy record', async () => {
    const inputs = { pay: { review: 'int' as const } };
    const shadow = await Policy.create(
      doc(
        [
          {
            id: 'review',
            effect: 'escalate',
            tools: ['pay'],
            constraints: [{ id: 'flag', input: 'review', kind: 'min', value: 1 }],
          },
        ],
        { inputs },
      ),
    );
    const { enforcer, sink } = await setup({ shadow });
    await enforcer.enforce(req('pay', { amount: 10, review: 1 }));
    assert.equal(sink.records[0]?.shadow?.outcome, 'escalate');
    assert.deepEqual(sink.records[0]?.request.inputs, { amount: 10 });
  });

  it('logs the inputs evaluated even if the source changes during enforcement', async () => {
    const { enforcer, sink } = await setup();
    let reads = 0;
    const result = await enforcer.enforce(
      req('fs_read', {
        get path() {
          return ++reads === 1 ? './docs/a' : 123;
        },
        get undeclared(): string {
          throw new Error('unexpected input read');
        },
      }),
    );
    assert.equal(result.allowed, true);
    assert.equal(reads, 1);
    assert.equal(sink.records[0]?.requestValid, true);
    assert.deepEqual(sink.records[0]?.request.inputs, { path: 'docs/a' });
  });

  it('allows, denies and records every decision before returning', async () => {
    const { enforcer, sink } = await setup();
    assert.equal((await enforcer.enforce(req('fs_read', { path: 'a' }))).allowed, true);
    const denied = await enforcer.enforce(req('delete_all'));
    assert.deepEqual([denied.allowed, denied.code], [false, 'forbidden']);
    assert.equal(sink.records.length, 2);
    assert.equal(sink.records[1]!.final, 'deny');
  });

  it('escalates to the approver: approve with edits, decline, unavailable', async () => {
    let answer: Awaited<ReturnType<PolicyApprover['approve']>> = {
      approved: true,
      approver: 'ada',
      reason: 'ok',
      at: 1,
      args: { amount: 5 },
    };
    const { enforcer, sink } = await setup({ approver: { approve: async () => answer } });
    const approved = await enforcer.enforce(payment, { args: { amount: 10 } });
    assert.deepEqual(
      [approved.allowed, approved.code, approved.approval?.args],
      [true, 'approved', { amount: 5 }],
    );
    assert.equal('args' in (sink.records[0]!.approval ?? {}), false, 'edited args are not logged');
    answer = { approved: false, approver: 'ada', reason: 'too much', at: 2 };
    assert.deepEqual(
      [(await enforcer.enforce(payment)).allowed, (await enforcer.enforce(payment)).code],
      [false, 'approval_declined'],
    );
    const none = await setup();
    assert.equal((await none.enforcer.enforce(payment)).code, 'approval_unavailable');
    const denyAll = await setup({ approver: new DenyAllApprover() });
    assert.equal((await denyAll.enforcer.enforce(payment)).code, 'approval_declined');
  });

  it('denies on approval timeout, approver failure and cancellation', async () => {
    const slow = await setup({
      approver: { approve: () => new Promise(() => undefined) },
      approvalTimeoutMs: 20,
    });
    assert.equal((await slow.enforcer.enforce(payment)).code, 'approval_timeout');
    const failing = await setup({
      approver: {
        approve: async () => {
          throw new Error('approval service down');
        },
      },
    });
    assert.equal((await failing.enforcer.enforce(payment)).code, 'approval_error');
    const controller = new AbortController();
    const cancelled = await setup({ approver: { approve: () => new Promise(() => undefined) } });
    const pending = cancelled.enforcer.enforce(payment, { signal: controller.signal });
    controller.abort(new Error('user left'));
    const result = await pending;
    assert.deepEqual([result.allowed, result.code], [false, 'approval_cancelled']);
    assert.equal(cancelled.sink.records.length, 1, 'the cancellation is still recorded');
  });

  it('denies pre-cancelled calls before asking for or reusing an approval', async () => {
    let calls = 0;
    const { enforcer, sink } = await setup({
      approver: {
        approve: async () => {
          calls++;
          return { approved: true, approver: 'ada', reason: 'ok', at: 1, grant: { ttlMs: 60000 } };
        },
      },
    });
    const cancelled = { signal: AbortSignal.abort() };
    assert.equal((await enforcer.enforce(payment, cancelled)).allowed, false);
    assert.equal(calls, 0);
    await enforcer.enforce(payment);
    assert.equal((await enforcer.enforce(payment, cancelled)).allowed, false);
    assert.equal((await enforcer.enforce(req('fs_read'), cancelled)).allowed, false);
    assert.equal(calls, 1);
    assert.deepEqual(
      sink.records.map((r) => r.final),
      ['deny', 'allow', 'deny', 'deny'],
    );
  });

  it('denies malformed approval replies before recording or caching grants', async () => {
    for (const change of [
      { approver: null },
      { at: NaN },
      { reason: 4 },
      { args: [] },
      { args: { amount: 5 }, grant: { ttlMs: 100 } },
      { grant: { once: 'yes' } },
      { grant: new Map() },
      { grant: new Date() },
    ]) {
      const { enforcer, sink } = await setup({
        approver: {
          approve: async () =>
            ({
              approved: true,
              approver: 'ada',
              reason: 'ok',
              at: 1,
              ...change,
            }) as never,
        },
      });
      const result = await enforcer.enforce(payment);
      assert.deepEqual([result.allowed, result.code], [false, 'approval_error']);
      assert.equal(sink.records[0]?.approval, undefined);
    }
  });

  it('keeps approver mutations and private reply metadata out of audit records', async () => {
    const args = { amount: 10 };
    const { enforcer, sink } = await setup({
      approver: {
        approve: async (input) => {
          Reflect.set(input.request, 'tool', 'changed');
          Reflect.set(input.args as object, 'amount', 5);
          return { approved: true, approver: 'ada', at: 1, reason: 'ok', privateNote: 'draft' };
        },
      },
    });
    assert.equal((await enforcer.enforce(payment, { args })).allowed, true);
    assert.equal(args.amount, 10);
    assert.equal(sink.records[0]?.request.tool, 'pay');
    assert.deepEqual(sink.records[0]?.approval, {
      approved: true,
      approver: 'ada',
      at: 1,
      reason: 'ok',
    });
  });

  it('uses indexed revocations and refuses oversized lists before reading entries', async () => {
    const tools = ['fs_read'];
    Object.defineProperty(tools, Symbol.iterator, { value: function* () {} });
    const { enforcer } = await setup({ revoked: () => ({ tools }), maxRevocationPatterns: 1 });
    assert.equal((await enforcer.enforce(req('fs_read'))).code, 'tool_revoked');
    tools.push('pay');
    Object.defineProperty(tools, 0, {
      get() {
        assert.fail('oversized list was read');
      },
    });
    assert.equal((await enforcer.enforce(req('fs_read'))).code, 'revocation_check_failed');
    await assert.rejects(setup({ maxRevocationPatterns: -1 }), RangeError);
  });

  it('refuses late approvals before caching and releases the deadline timer', async () => {
    const clock = new ManualClock();
    let calls = 0;
    const { enforcer } = await setup({
      clock,
      approvalTimeoutMs: 5,
      approver: {
        approve: async () => {
          if (++calls === 1) clock.advance(6);
          return {
            approved: true,
            approver: 'reviewer',
            reason: 'ok',
            at: clock.now(),
            grant: { ttlMs: 100 },
          };
        },
      },
    });
    const late = await enforcer.enforce(payment);
    assert.deepEqual([late.allowed, late.code], [false, 'approval_timeout']);
    assert.equal((await enforcer.enforce(payment)).code, 'approved');
    assert.equal(calls, 2);
    assert.equal(clock.pending, 0);
  });

  it('rechecks revocations after an approval wait', async () => {
    const revoked: string[] = [];
    const { enforcer } = await setup({
      approver: {
        approve: async () => {
          revoked.push('pay');
          return { approved: true, approver: 'ada', reason: 'ok', at: 1 };
        },
      },
      revoked: () => ({ tools: revoked }),
    });
    const result = await enforcer.enforce(payment);
    assert.deepEqual([result.allowed, result.code], [false, 'tool_revoked_during_approval']);
    assert.equal((await enforcer.enforce(req('fs_read', { path: 'a' }))).allowed, true);
    assert.equal((await enforcer.enforce(payment)).code, 'tool_revoked');
  });

  it('binds the grant to the caller identity before revocation checks run', async () => {
    const principal = { subject: 'ada' };
    const { enforcer } = await setup({
      revoked: () => {
        principal.subject = 'ben';
        return {};
      },
      approver: {
        approve: async () => ({
          approved: true,
          approver: 'reviewer',
          at: 1,
          reason: 'ok',
          grant: { ttlMs: 60_000 },
        }),
      },
    });
    assert.equal((await enforcer.enforce(payment, { principal })).code, 'approved');
    assert.equal(
      (await enforcer.enforce(payment, { principal: { subject: 'ben' } })).code,
      'approved',
    );
    assert.equal(
      (await enforcer.enforce(payment, { principal: { subject: 'ada' } })).code,
      'approval_granted_earlier',
    );
  });

  it('sends the submitted arguments to the approver when a policy hook edits their source', async () => {
    const args = { amount: 5 };
    const { enforcer } = await setup({
      revoked: () => {
        args.amount = 1;
        return {};
      },
      approver: {
        approve: async (review) => ({
          approved: (review.args as typeof args).amount === 5,
          approver: 'reviewer',
          at: 1,
          reason: 'checked',
        }),
      },
    });
    assert.equal((await enforcer.enforce(payment, { args })).code, 'approved');
  });

  it('retains the configured audit log while an approval is pending', async () => {
    const sink = new MemoryDecisionSink();
    const replacement = new MemoryDecisionSink();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const options = {
      policy: await Policy.create(policyDoc),
      log: new DecisionLog(sink),
      approver: {
        approve: async () => {
          entered.resolve();
          await release.promise;
          return { approved: true, approver: 'reviewer', at: 1, reason: 'ok' };
        },
      },
    };
    const enforcer = new Enforcer(options);
    const pending = enforcer.enforce(payment);
    await entered.promise;
    options.log = new DecisionLog(replacement);
    release.resolve();
    await pending;
    assert.equal(sink.records.length, 1);
    assert.equal(replacement.records.length, 0);
  });

  it('refuses a cached grant when the revocation source returns an asynchronous result', async () => {
    let invalid = false;
    const { enforcer, sink } = await setup({
      revoked: () => (invalid ? (Promise.resolve({ tools: ['pay'] }) as never) : {}),
      approver: {
        approve: async () => ({
          approved: true,
          approver: 'reviewer',
          reason: 'ok',
          at: 1,
          grant: { ttlMs: 60_000 },
        }),
      },
    });
    assert.equal((await enforcer.enforce(payment)).code, 'approved');
    invalid = true;
    assert.equal((await enforcer.enforce(payment)).allowed, false);
    assert.equal(sink.records[1]?.finalCode, 'revocation_check_failed');
  });

  it('logs a denial if the revocation result becomes unreadable during approval', async () => {
    let checks = 0;
    const { enforcer, sink } = await setup({
      revoked: () => (++checks === 1 ? {} : { tools: [''] }),
      approver: {
        approve: async () => ({ approved: true, approver: 'reviewer', at: 1, reason: 'ok' }),
      },
    });
    const result = await enforcer.enforce(payment);
    assert.equal(result.allowed, false);
    assert.equal(sink.records[0]?.finalCode, 'revocation_check_failed_during_approval');
  });

  it('remembers time-limited grants, not one-shot ones', async () => {
    const clock = new ManualClock(1000);
    let calls = 0;
    let grant: { once?: boolean; ttlMs?: number } = { once: true };
    const { enforcer } = await setup({
      clock,
      approver: {
        approve: async () => {
          calls++;
          return { approved: true, approver: 'ada', reason: 'ok', at: 1, grant };
        },
      },
    });
    await enforcer.enforce(payment);
    await enforcer.enforce(payment);
    assert.equal(calls, 2);
    grant = { ttlMs: 500 };
    await enforcer.enforce(payment);
    const remembered = await enforcer.enforce(payment);
    assert.deepEqual([calls, remembered.code], [3, 'approval_granted_earlier']);
    clock.advance(501);
    await enforcer.enforce(payment);
    assert.equal(calls, 4);
  });

  for (const reading of [-Infinity, 99])
    it(`asks again when the grant clock reads ${reading} after issuance at 100`, async () => {
      let invalidReading = false;
      let approvals = 0;
      const { enforcer } = await setup({
        clock: {
          now: () => {
            if (!invalidReading) return 100;
            invalidReading = false;
            return reading;
          },
          sleep: async () => {},
        },
        approver: {
          approve: async () => ({
            approved: ++approvals === 1,
            approver: 'reviewer',
            reason: 'decision',
            at: 100,
            ...(approvals === 1 ? { grant: { ttlMs: 500 } } : {}),
          }),
        },
      });
      assert.equal((await enforcer.enforce(payment)).allowed, true);
      invalidReading = true;
      assert.equal((await enforcer.enforce(payment)).allowed, false);
      assert.equal(approvals, 2);
    });

  it('rejects an unavailable audit timestamp without exposing the clock diagnostic', async () => {
    const cause = new Error('private clock diagnostic');
    const { enforcer, sink } = await setup({
      clock: {
        now() {
          throw cause;
        },
        sleep: async () => {},
      },
    });
    await assert.rejects(
      enforcer.enforce(req('read')),
      (e) =>
        e instanceof Error &&
        'code' in e &&
        e.code === 'audit_clock_failed' &&
        e.cause === cause &&
        !e.message.includes('private'),
    );
    assert.equal(sink.records.length, 0);
  });

  it('skips caching when the clock fails after the approval is logged', async () => {
    const clock = new ManualClock(100);
    let fail = false;
    let approvals = 0;
    const sink = new MemoryDecisionSink();
    const { enforcer } = await setup({
      clock: {
        now() {
          if (fail) {
            fail = false;
            throw new Error('private storage clock');
          }
          return clock.now();
        },
        sleep: clock.sleep.bind(clock),
      },
      log: new DecisionLog({
        async append(record, signal) {
          await sink.append(record, signal);
          fail = true;
        },
      }),
      approver: {
        async approve() {
          approvals++;
          return {
            approved: true,
            approver: 'reviewer',
            reason: 'ok',
            at: 100,
            grant: { ttlMs: 300 },
          };
        },
      },
    });
    for (let i = 0; i < 2; i++) assert.equal((await enforcer.enforce(payment)).code, 'approved');
    assert.equal(approvals, 2);
    assert.equal(sink.records.length, 2);
  });

  it('asks again when the decision log rejects the original grant', async () => {
    let writes = 0;
    let approvals = 0;
    const { enforcer } = await setup({
      log: new DecisionLog({
        append: async () => {
          if (++writes === 1) throw new Error('write failed');
        },
      }),
      approver: {
        approve: async () => ({
          approved: ++approvals === 1,
          approver: 'ada',
          reason: 'reviewed',
          at: 1,
          grant: { ttlMs: 60_000 },
        }),
      },
    });
    await assert.rejects(enforcer.enforce(payment), /write failed/);
    assert.equal((await enforcer.enforce(payment)).code, 'approval_declined');
  });

  it('allows everything in shadow mode but records what would have happened, and compares a candidate', async () => {
    const candidate = await Policy.create(doc([{ id: 'none', effect: 'forbid', tools: ['*'] }]));
    const { enforcer, sink } = await setup({ mode: 'shadow', shadow: candidate });
    const result = await enforcer.enforce(req('delete_all'));
    assert.deepEqual([result.allowed, result.code], [true, 'shadow:forbidden']);
    const record = sink.records[0]!;
    assert.deepEqual(
      [record.mode, record.final, record.decision.outcome, record.shadow?.code],
      ['shadow', 'allow', 'deny', 'forbidden'],
    );
  });
  it('never asks the approver in shadow mode', async () => {
    let asked = 0;
    const { enforcer, sink } = await setup({
      mode: 'shadow',
      approver: {
        approve: async () => {
          asked++;
          return { approved: false, approver: 'ada', reason: 'no', at: 1 };
        },
      },
    });
    const result = await enforcer.enforce(payment);
    assert.equal(asked, 0);
    assert.deepEqual([result.allowed, result.code], [true, 'shadow:approval_required']);
    const record = sink.records[0]!;
    assert.deepEqual(
      [record.final, record.decision.outcome, record.approval],
      ['allow', 'escalate', undefined],
    );
  });
});

describe('PolicyReplayer', () => {
  it('stops replay at the record limit and closes the reader', async () => {
    const policy = await Policy.create(doc([]));
    const sink = new MemoryDecisionSink();
    await new Enforcer({ policy, log: new DecisionLog(sink) }).enforce(req('pay'));
    const replay = new PolicyReplayer(policy);
    assert.equal(replay.replay(sink.records, { maxRecords: 1 }).total, 1);
    let closed = false;
    function* rows() {
      try {
        yield* sink.records;
        yield* sink.records;
      } finally {
        closed = true;
      }
    }
    assert.throws(() => replay.replay(rows(), { maxRecords: 1 }), { code: 'log_limit' });
    assert.ok(closed);
    assert.throws(() => replay.replay([], { maxRecords: -1 }), RangeError);
  });

  it('reports discarded inputs separately for new and legacy decisions', async () => {
    const policy = await Policy.create(doc([{ id: 'pay', effect: 'permit', tools: ['pay'] }]));
    const sink = new MemoryDecisionSink();
    const enforcer = new Enforcer({ policy, log: new DecisionLog(sink) });
    await enforcer.enforce(req('pay', { amount: 'invalid' }));
    await enforcer.enforce(req('pay', { amount: 1 }));
    const replay = new PolicyReplayer(policy);
    const report = replay.replay(sink.records);
    assert.deepEqual(report.changed, []);
    assert.deepEqual(report.unreplayable, [1]);
    assert.equal(report.total, 2);
    const [invalid, valid] = sink.records;
    assert.equal(invalid?.requestValid, false);
    assert.equal(valid?.requestValid, true);
    const { requestValid: _marker, ...legacy } = invalid!;
    assert.deepEqual(replay.replay([legacy]).unreplayable, [1]);
    const customCode = { ...valid!, decision: { ...invalid!.decision } };
    assert.equal(replay.replay([customCode]).changed.length, 1);
  });

  it('lists the decisions a candidate policy would change', async () => {
    const sink = new MemoryDecisionSink();
    const enforcer = new Enforcer({
      policy: await Policy.create(doc([{ id: 'all', effect: 'permit', tools: ['*'] }])),
      log: new DecisionLog(sink),
    });
    await enforcer.enforce(req('fs_read', { path: 'a' }));
    await enforcer.enforce(req('delete_all'));
    const stricter = await Policy.create(
      doc([{ id: 'reads', effect: 'permit', tools: ['fs_read'] }]),
    );
    const report = new PolicyReplayer(stricter).replay(sink.records);
    assert.equal(report.total, 2);
    assert.deepEqual(
      report.changed.map((c) => [c.seq, c.tool, c.from, c.to, c.code]),
      [[2, 'delete_all', 'allow', 'deny', 'no_matching_rule']],
    );
  });
});

describe('EnforcerToolPolicy', () => {
  it('answers in the harness ToolPolicy shape', async () => {
    const sink = new MemoryDecisionSink();
    const enforcer = new Enforcer({
      policy: await Policy.create(
        doc([
          { id: 'all', effect: 'permit', tools: ['*'] },
          { id: 'review', effect: 'escalate', tools: ['pay'] },
          { id: 'no-delete', effect: 'forbid', tools: ['delete_*'] },
        ]),
      ),
      log: new DecisionLog(sink),
      approver: {
        approve: async (r) => ({
          approved: true,
          approver: 'ada',
          reason: 'ok',
          at: 1,
          args: { ...(r.args as object), amount: 1 },
        }),
      },
    });
    const tools = new EnforcerToolPolicy(enforcer, { agent: 'support-bot' });
    const allowed = await tools.decide(
      { callId: 'c1', name: 'fs_read', input: { path: 'a', nested: { x: 1 } } },
      { onBehalfOf: 'ada@example.com' },
      signal(),
    );
    assert.deepEqual(Object.keys(allowed).sort(), ['allow', 'decisionId']);
    assert.deepEqual(sink.records[0]!.request, {
      agent: 'support-bot',
      tool: 'fs_read',
      inputs: { path: 'a' },
      callId: 'c1',
      onBehalfOf: 'ada@example.com',
    });
    const denied = await tools.decide(
      { callId: 'c2', name: 'delete_all', input: {} },
      undefined,
      signal(),
    );
    assert.deepEqual(denied, {
      allow: false,
      reason: 'delete_all is forbidden by policy.',
      reasonCode: 'forbidden',
      decisionId: (denied as { decisionId: string }).decisionId,
    });
    const rewritten = await tools.decide(
      { callId: 'c3', name: 'pay', input: { amount: 99, currency: 'USD' } },
      undefined,
      signal(),
    );
    assert.deepEqual((rewritten as { rewrite: object }).rewrite, { amount: 1, currency: 'USD' });
  });

  it('keeps the submitted principal and approval arguments independent of a custom mapper', async () => {
    const seen: unknown[] = [];
    const policy = await Policy.create(doc([{ id: 'review', effect: 'escalate', tools: ['pay'] }]));
    const enforcer = new Enforcer({
      policy,
      log: new DecisionLog(new MemoryDecisionSink()),
      approver: {
        approve: async (review) => {
          seen.push(review.args);
          return {
            approved: true,
            approver: 'reviewer',
            at: 1,
            reason: 'ok',
            grant: { ttlMs: 60_000 },
          };
        },
      },
    });
    const tools = new EnforcerToolPolicy(enforcer, {
      agent: 'agent',
      map: (call, who) => {
        Reflect.set(who!, 'subject', 'mapped');
        call.input.amount = 1;
        return req('pay');
      },
    });
    const call = { callId: 'one', name: 'pay', input: { amount: 5 } };
    for (const subject of ['ada', 'ben', 'ada']) {
      const who = { subject };
      await tools.decide(call, who, signal());
      assert.equal(who.subject, subject);
      assert.equal(call.input.amount, 5);
    }
    assert.deepEqual(seen, [{ amount: 5 }, { amount: 5 }]);
  });

  for (const mapper of ['default', 'custom'] as const) {
    it(`scopes grants to the full principal with the ${mapper} request mapper`, async () => {
      const sink = new MemoryDecisionSink();
      const enforcer = new Enforcer({
        policy: await Policy.create(doc([{ id: 'review', effect: 'escalate', tools: ['pay'] }])),
        log: new DecisionLog(sink),
        approver: {
          approve: async () => ({
            approved: true,
            approver: 'ada',
            reason: 'reviewed',
            at: 1,
            grant: { ttlMs: 60_000 },
          }),
        },
      });
      const tools = new EnforcerToolPolicy(enforcer, {
        agent: 'support-bot',
        ...(mapper === 'custom' ? { map: () => req('pay', {}, { onBehalfOf: 'mapped' }) } : {}),
      });
      const principal = { subject: 'ada', tenant: 'west', onBehalfOf: 'client' };
      const call = { callId: 'c', name: 'pay', input: {} };
      for (const who of [
        principal,
        { ...principal, subject: 'tom' },
        { ...principal, tenant: 'east' },
        { ...principal, onBehalfOf: 'other' },
        undefined,
        principal,
      ]) {
        await tools.decide(call, who, signal());
      }
      assert.deepEqual(
        sink.records.map((r) => r.finalCode),
        ['approved', 'approved', 'approved', 'approved', 'approved', 'approval_granted_earlier'],
      );
      if (mapper === 'custom') assert.equal(sink.records[0]?.request.onBehalfOf, 'mapped');
    });
  }

  it('fails closed when the log cannot be written', async () => {
    const enforcer = new Enforcer({
      policy: await Policy.create(doc([{ id: 'all', effect: 'permit', tools: ['*'] }])),
      log: new DecisionLog({
        append: async () => {
          throw new Error('disk full');
        },
      }),
    });
    await assert.rejects(
      new EnforcerToolPolicy(enforcer, { agent: 'a' }).decide(
        { callId: 'c', name: 'x', input: {} },
        undefined,
        signal(),
      ),
      /disk full/,
    );
  });
});

it('honors cancellation during policy creation and direct default approval', async () => {
  const signal = AbortSignal.abort(new Error('cancel'));
  await assert.rejects(Policy.create(doc([]), { signal }), (e) => e === signal.reason);
  await assert.rejects(
    new DenyAllApprover().approve(undefined, signal),
    (e) => e === signal.reason,
  );
});

describe('MemoryDecisionSink conformance', () => {
  for (const probe of decisionSinkConformance(() => {
    const sink = new MemoryDecisionSink();
    return { sink, read: () => sink.records };
  }))
    it(probe.name, () => probe.run());
});

it('honors current revocations when the same document is evaluated again', () => {
  const revoked: string[] = [];
  const document = doc([{ id: 'allow', effect: 'permit', tools: ['lookup'] }], {
    revoked: { tools: revoked },
  });
  const engine = new RuleEngine();
  assert.equal(engine.evaluate(document, req('lookup')).outcome, 'allow');
  revoked.push('lookup');
  assert.equal(engine.evaluate(document, req('lookup')).code, 'tool_revoked');
});

it('validates the pattern cache limit and preserves decisions through eviction', () => {
  assert.throws(() => new RuleEngine({ maxPatterns: 0 }), RangeError);
  const engine = new RuleEngine({ maxPatterns: 1 });
  const document = doc([{ id: 'permit', effect: 'permit', tools: ['lookup', 'report'] }]);
  for (const tool of ['lookup', 'report', 'lookup']) {
    assert.equal(engine.evaluate(document, req(tool)).outcome, 'allow');
  }
});

describe('built-in policy engine and approver conformance', () => {
  for (const probe of [
    ...policyEngineConformance(() => new RuleEngine()),
    ...policyApproverConformance(() => new DenyAllApprover()),
  ])
    it(probe.name, () => probe.run());
});
