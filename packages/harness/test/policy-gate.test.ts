import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  AllowAllPolicy,
  type ApprovalAnswer,
  GateChain,
  GrantCache,
  type PolicyDecision,
  PolicyGate,
  SteerQueue,
  ToolRulesPolicy,
} from '../src/index.ts';

const call = { callId: 'c', name: 'read', input: {} };
const signal = new AbortController().signal;

it('evicts the oldest grant and excludes oversized identities from caching', () => {
  const grants = new GrantCache({ maxGrants: 2 });
  const principal = { subject: 'x'.repeat(257) };
  grants.grant('invalid', 60_000, principal);
  assert.equal(grants.has('invalid', principal), false);
  for (const tool of ['first', 'second', 'third']) grants.grant(tool, 60_000);
  assert.equal(grants.has('first'), false);
  assert.equal(grants.has('second'), true);
  assert.equal(grants.has('third'), true);
});

it('refuses malformed policy decisions and declined approvals carrying edits', async () => {
  for (const decision of [null, { allow: true, input: {} }]) {
    const gate = new PolicyGate({
      policy: { decide: async () => decision as unknown as PolicyDecision },
    });
    await assert.rejects(gate.check(call, signal), TypeError);
  }
  const policy = { decide: async () => ({ ask: { prompt: 'Read?', decisionId: 'decision' } }) };
  const gate = (answer: unknown) =>
    new PolicyGate({ policy, approver: { approve: async () => answer as ApprovalAnswer } });
  await assert.rejects(gate({ approved: false, input: {} }).check(call, signal), TypeError);
  assert.deepEqual(await gate({ approved: false, stop: true }).check(call, signal), {
    allow: false,
    reason: 'Not run: the person declined read.',
    reasonCode: 'approval_declined',
    decisionId: 'decision',
    stop: true,
  });
});

it('stops a gate chain on denial and preserves unmodified calls on allowance', async () => {
  const deny = new PolicyGate({ policy: new ToolRulesPolicy({ otherwise: 'deny' }) });
  const chain = new GateChain([
    deny,
    {
      check: () => {
        throw new Error('unreachable');
      },
    },
  ]);
  assert.deepEqual(await chain.check(call, signal), await deny.check(call, signal));
  const allow = new PolicyGate({ policy: new ToolRulesPolicy({ otherwise: 'allow' }) });
  assert.deepEqual(await new GateChain([allow]).check(call, signal), { allow: true });
  assert.throws(() => new ToolRulesPolicy({ otherwise: 'unknown' as 'allow' }), TypeError);
});

it('preserves the last supplied allow decision ID through rewrites and later gates', async () => {
  const chain = new GateChain([
    { check: async () => ({ allow: true, decisionId: 'first' }) },
    { check: async () => ({ allow: true, decisionId: 'last', input: { edited: true } }) },
    { check: async () => ({ allow: true }) },
  ]);
  assert.deepEqual(await chain.check(call, signal), {
    allow: true,
    decisionId: 'last',
    input: { edited: true },
  });
});

it('applies steering backpressure, acknowledges a batch and rejects undelivered messages on close', async () => {
  const queue = new SteerQueue({ maxQueued: 2, mode: 'all' });
  const message = { role: 'user', content: [{ type: 'text', text: 'hello' }] } as const;
  queue.open();
  const pending = [queue.push(message), queue.push(message)];
  await assert.rejects(queue.push(message), { code: 'queue_full' });
  assert.deepEqual(await queue.take(), [message, message]);
  await Promise.all(pending);
  const undelivered = queue.push(message);
  queue.close();
  await assert.rejects(undelivered, { code: 'steer_not_delivered' });
});

it('honors cancellation while reading a policy verdict or approval answer', async () => {
  for (const stage of ['policy', 'approval'] as const) {
    const controller = new AbortController();
    const reason = new Error('approval cancelled');
    const grants = new GrantCache();
    let approvals = 0;
    const gate = new PolicyGate({
      grants,
      policy: {
        decide: async () => ({
          get ask() {
            if (stage === 'policy') controller.abort(reason);
            return { prompt: 'Read?' };
          },
        }),
      },
      approver: {
        approve: async () => {
          approvals++;
          return {
            approved: true,
            get grant() {
              controller.abort(reason);
              return { ttlMs: 60_000 };
            },
          };
        },
      },
    });
    await assert.rejects(gate.check(call, controller.signal), (e) => e === reason);
    assert.equal(approvals, stage === 'policy' ? 0 : 1);
    assert.equal(grants.has(call.name), false);
  }
});

it('stops the chain when reading a gate decision cancels the run', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  let calls = 0;
  const chain = new GateChain([
    {
      check: async () => ({
        get allow(): true {
          controller.abort(reason);
          return true;
        },
      }),
    },
    {
      check: async () => {
        calls++;
        return { allow: true };
      },
    },
  ]);
  await assert.rejects(chain.check(call, controller.signal), (error) => error === reason);
  assert.equal(calls, 0);
});

it('honors cancellation for direct users of the built-in policies', async () => {
  const reason = new Error('cancel decision');
  const aborted = AbortSignal.abort(reason);
  for (const policy of [new AllowAllPolicy(), new ToolRulesPolicy({ otherwise: 'allow' })])
    await assert.rejects(policy.decide(call, undefined, aborted), (error) => error === reason);
});

it('keeps existing grants when the clock cannot supply a finite expiry', () => {
  let now = 100;
  const grants = new GrantCache({
    maxGrants: 1,
    clock: {
      now: () => now,
      sleep: async () => {},
    },
  });
  grants.grant('one', 1000);
  now = Infinity;
  assert.throws(() => grants.grant('two', 1000), RangeError);
  now = 100;
  assert.equal(grants.has('one'), true);
  assert.equal(grants.has('two'), false);
  now = -Infinity;
  assert.equal(grants.has('one'), false);
});

it('honors cancellation from the grant clock on lookup and insertion', async () => {
  for (const existing of [true, false]) {
    const controller = new AbortController();
    let cancel = false;
    const grants = new GrantCache({
      clock: {
        now() {
          if (cancel) controller.abort(new Error('grant cancelled'));
          return 0;
        },
        sleep: async () => {},
      },
    });
    if (existing) grants.grant(call.name, 100);
    cancel = true;
    const gate = new PolicyGate({
      grants,
      policy: { decide: async () => ({ ask: { prompt: 'Allow?' } }) },
      approver: { approve: async () => ({ approved: true, grant: { ttlMs: 100 } }) },
    });
    await assert.rejects(
      gate.check(call, controller.signal),
      (e) => e === controller.signal.reason,
    );
    assert.equal(grants.has(call.name), existing);
  }
});

it('skips the approver if scheduling its deadline cancels the run', async () => {
  const controller = new AbortController();
  let calls = 0;
  const gate = new PolicyGate({
    policy: { decide: async () => ({ ask: { prompt: 'Allow?' } }) },
    clock: {
      now: () => 0,
      sleep: async () => {
        controller.abort();
      },
    },
    approver: {
      approve: async () => {
        calls++;
        return { approved: true };
      },
    },
  });
  await assert.rejects(gate.check(call, controller.signal), (e) => e === controller.signal.reason);
  assert.equal(calls, 0);
});

it('revokes a timed grant when the clock moves before issuance', () => {
  let now = 100;
  const grants = new GrantCache({ clock: { now: () => now, sleep: async () => {} } });
  grants.grant('read', 10);
  now = 99;
  assert.equal(grants.has('read'), false);
  now = 105;
  assert.equal(grants.has('read'), false);
});
