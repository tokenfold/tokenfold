import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canonicalJson, type Json, sha256 } from '@tokenfold/util';
import {
  canonicalPath,
  DecisionLog,
  type DecisionRequest,
  Enforcer,
  EnforcerToolPolicy,
  MemoryDecisionSink,
  Policy,
  type PolicyApprover,
  type PolicyDocument,
  PolicyError,
  PolicyReplayer,
  parsePolicyDocument,
} from '../src/index.ts';
import { decisionSinkConformance } from '../src/testing.ts';

const signal = (): AbortSignal => new AbortController().signal;

const payDoc = (extra: PolicyDocument['rules'] = []): PolicyDocument => ({
  schema: 'tokenfold.policy.v1',
  version: '1',
  inputs: { pay: { amount: 'int', currency: 'string' } },
  rules: [
    {
      id: 'small',
      effect: 'permit',
      tools: ['pay'],
      constraints: [{ id: 'hi', input: 'amount', kind: 'max', value: 100 }],
    },
    {
      id: 'review',
      effect: 'escalate',
      tools: ['pay'],
      constraints: [{ id: 'lo', input: 'amount', kind: 'min', value: 50 }],
    },
    {
      id: 'no-gbp',
      effect: 'forbid',
      tools: ['pay'],
      constraints: [{ id: 'cur', input: 'currency', kind: 'one_of', values: ['GBP'] }],
    },
    ...extra,
  ],
});

const editing = (args: Record<string, Json>): PolicyApprover => ({
  approve: async () => ({ approved: true, approver: 'ada', reason: 'edited', at: 1, args }),
});

async function enforcerWith(approver: PolicyApprover, extra: PolicyDocument['rules'] = []) {
  const sink = new MemoryDecisionSink();
  const enforcer = new Enforcer({
    policy: await Policy.create(payDoc(extra)),
    log: new DecisionLog(sink),
    approver,
  });
  return { sink, enforcer };
}

const pay = (amount: number, currency = 'USD'): DecisionRequest => ({
  agent: 'bot',
  tool: 'pay',
  inputs: { amount, currency },
});

describe('approver edits are re-evaluated', () => {
  it('denies edited arguments that the policy forbids', async () => {
    const { enforcer, sink } = await enforcerWith(editing({ amount: 60, currency: 'GBP' }));
    const result = await enforcer.enforce(pay(60), { args: { amount: 60, currency: 'USD' } });
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'approval_edit_denied');
    assert.equal(sink.records[0]?.final, 'deny');
    assert.equal(sink.records[0]?.edit?.outcome, 'deny');
  });

  it('denies edited arguments that escalate under a different rule', async () => {
    const { enforcer } = await enforcerWith(editing({ amount: 5000, currency: 'USD' }), [
      {
        id: 'huge',
        effect: 'escalate',
        tools: ['pay'],
        constraints: [{ id: 'big', input: 'amount', kind: 'min', value: 1000 }],
      },
    ]);
    const result = await enforcer.enforce(pay(60), { args: { amount: 60, currency: 'USD' } });
    assert.deepEqual([result.allowed, result.code], [false, 'approval_edit_denied']);
  });

  it('allows edits that the policy allows or that need the same approval', async () => {
    for (const amount of [10, 70]) {
      const { enforcer, sink } = await enforcerWith(editing({ amount, currency: 'USD' }));
      const result = await enforcer.enforce(pay(60), { args: { amount: 60, currency: 'USD' } });
      assert.deepEqual([result.allowed, result.code], [true, 'approved']);
      assert.equal(result.edit?.outcome, amount === 10 ? 'allow' : 'escalate');
      assert.ok(sink.records[0]?.edit);
    }
  });

  it('records a digest of the edited arguments and keeps the chain verifiable', async () => {
    const args = { amount: 10, currency: 'USD' };
    const { enforcer, sink } = await enforcerWith(editing(args));
    await enforcer.enforce(pay(60), { args: { amount: 60, currency: 'USD' } });
    const record = sink.records[0]!;
    assert.equal('args' in (record.approval ?? {}), false);
    assert.equal(record.approval?.argsDigest, await sha256(canonicalJson(args)));
    assert.deepEqual(await DecisionLog.verify(sink.records), { ok: true, count: 1 });
    const replay = new PolicyReplayer(await Policy.create(payDoc())).replay(sink.records);
    assert.equal(replay.total, 1);
  });

  it('fails closed when the edited request cannot be built', async () => {
    const { enforcer } = await enforcerWith(editing({ amount: 10 }));
    const result = await enforcer.enforce(pay(60), {
      args: { amount: 60 },
      mapArgs: () => {
        throw new Error('mapper failed');
      },
    });
    assert.deepEqual([result.allowed, result.code], [false, 'approval_edit_denied']);
    const renamed = await enforcer.enforce(pay(60), {
      args: { amount: 60 },
      mapArgs: () => ({ agent: 'bot', tool: 'other', inputs: {} }),
    });
    assert.deepEqual([renamed.allowed, renamed.code], [false, 'approval_edit_denied']);
  });

  it('returns no rewrite from EnforcerToolPolicy when the edit is not allowed', async () => {
    const { enforcer } = await enforcerWith(editing({ amount: 60, currency: 'GBP' }));
    const tools = new EnforcerToolPolicy(enforcer, { agent: 'bot' });
    const decision = await tools.decide(
      { callId: 'c', name: 'pay', input: { amount: 60, currency: 'USD' } },
      undefined,
      signal(),
    );
    assert.equal('rewrite' in decision, false);
    assert.equal((decision as { reasonCode: string }).reasonCode, 'approval_edit_denied');
    const ok = await enforcerWith(editing({ amount: 10, currency: 'USD' }));
    const rewritten = await new EnforcerToolPolicy(ok.enforcer, { agent: 'bot' }).decide(
      { callId: 'c', name: 'pay', input: { amount: 60, currency: 'USD' } },
      undefined,
      signal(),
    );
    assert.deepEqual((rewritten as { rewrite: object }).rewrite, { amount: 10, currency: 'USD' });
  });
});

describe('prefix constraints and Unicode', () => {
  it('normalizes paths to NFC', () => {
    assert.equal(canonicalPath('café/menu'), 'café/menu');
  });

  it('matches a prefix against a decomposed path', async () => {
    const policy = await Policy.create({
      schema: 'tokenfold.policy.v1',
      version: '1',
      inputs: { fs_read: { path: 'path' } },
      rules: [
        { id: 'all', effect: 'permit', tools: ['fs_read'] },
        {
          id: 'secret',
          effect: 'forbid',
          tools: ['fs_read'],
          constraints: [{ id: 'p', input: 'path', kind: 'prefix', values: ['café/'] }],
        },
      ],
    });
    const decide = (path: string) =>
      policy.decide({ agent: 'a', tool: 'fs_read', inputs: { path } }).outcome;
    assert.equal(decide('café/menu'), 'deny');
  });

  it('matches a prefix without regard to case when ignoreCase is set', async () => {
    const policy = await Policy.create({
      schema: 'tokenfold.policy.v1',
      version: '1',
      inputs: { fs_read: { path: 'path' } },
      rules: [
        { id: 'all', effect: 'permit', tools: ['fs_read'] },
        {
          id: 'secret',
          effect: 'forbid',
          tools: ['fs_read'],
          constraints: [
            { id: 'p', input: 'path', kind: 'prefix', values: ['Secrets/'], ignoreCase: true },
          ],
        },
      ],
    });
    const decide = (path: string) =>
      policy.decide({ agent: 'a', tool: 'fs_read', inputs: { path } }).outcome;
    assert.equal(decide('SECRETS/key'), 'deny');
    assert.equal(decide('secrets'), 'deny');
    assert.equal(decide('secretsx'), 'allow');
    assert.equal(decide('public/a'), 'allow');
    assert.throws(
      () =>
        parsePolicyDocument({
          schema: 'tokenfold.policy.v1',
          version: '1',
          rules: [
            {
              id: 'r',
              effect: 'permit',
              tools: ['x'],
              constraints: [{ id: 'p', input: 'p', kind: 'prefix', values: ['a'], ignoreCase: 1 }],
            },
          ],
        }),
      (e: unknown) => e instanceof PolicyError && /ignoreCase/.test(e.message),
    );
  });

  it('denies root-level files with deny_glob "**/" patterns', async () => {
    const policy = await Policy.create({
      schema: 'tokenfold.policy.v1',
      version: '1',
      inputs: { fs_read: { path: 'path' } },
      rules: [
        {
          id: 'read',
          effect: 'permit',
          tools: ['fs_read'],
          constraints: [
            { id: 'g', input: 'path', kind: 'deny_glob', values: ['**/.env', '**/*.pem'] },
          ],
        },
      ],
    });
    const decide = (path: string) =>
      policy.decide({ agent: 'a', tool: 'fs_read', inputs: { path } }).outcome;
    assert.equal(decide('.env'), 'deny');
    assert.equal(decide('key.pem'), 'deny');
    assert.equal(decide('app/.env'), 'deny');
    assert.equal(decide('readme.md'), 'allow');
  });
});

describe('reserved keys in policy documents', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    it(`rejects ${key} as a tool or input name`, () => {
      const base = { schema: 'tokenfold.policy.v1', version: '1', rules: [] };
      const tool = JSON.parse(`{"${key}": {"path": "path"}}`);
      const input = JSON.parse(`{"fs_read": {"${key}": "path"}}`);
      for (const inputs of [tool, input]) {
        assert.throws(
          () => parsePolicyDocument({ ...base, inputs }),
          (e: unknown) => e instanceof PolicyError && e.message.includes(key),
        );
      }
      assert.throws(
        () =>
          parsePolicyDocument({
            ...base,
            rules: [
              {
                id: 'r',
                effect: 'permit',
                tools: ['x'],
                constraints: [{ id: 'c', input: key, kind: 'one_of', values: ['a'] }],
              },
            ],
          }),
        (e: unknown) => e instanceof PolicyError && /input/.test(e.message),
      );
    });
  }
});

describe('limits', () => {
  it('rejects zero record and pattern limits', async () => {
    const policy = await Policy.create(payDoc());
    assert.throws(
      () =>
        new Enforcer({
          policy,
          log: new DecisionLog(new MemoryDecisionSink()),
          maxRevocationPatterns: 0,
        }),
      RangeError,
    );
    assert.throws(() => new PolicyReplayer(policy).replay([], { maxRecords: 0 }), RangeError);
    await assert.rejects(DecisionLog.verify([], { maxRecords: 0 }), RangeError);
  });
});

it('stops waiting for a policy conformance fixture on cancellation', async () => {
  const opening = Promise.withResolvers<never>();
  const controller = new AbortController();
  const pending = decisionSinkConformance(() => opening.promise)[0]!.run(controller.signal);
  controller.abort();
  opening.reject(new Error('late fixture failure'));
  await assert.rejects(pending, (error) => error === controller.signal.reason);
});
