import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
