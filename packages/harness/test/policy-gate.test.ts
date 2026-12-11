import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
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
