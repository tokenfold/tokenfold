import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { messageText } from '@tokenfold/ai';
import { durableTranscriptConformance } from '@tokenfold/runtime/testing';
import { ANSWER, Crash, Payments, RefundProcess, Storage, scriptedModel } from '../src/index.ts';

const signal = (): AbortSignal => new AbortController().signal;

describe('durable refund example', () => {
  for (const test of durableTranscriptConformance(() => new Storage())) it(test.name, test.run);

  it('survives a crash after the refund without refunding twice', async () => {
    const model = scriptedModel();
    const payments = new Payments([{ id: 'A-1001', total: 120 }]);
    const storage = new Storage();
    storage.crashOnceBefore((m) => m.role === 'tool' && m.callId === 'c2');

    await assert.rejects(
      new RefundProcess({ model, payments, storage }).prompt('req-1', 'Refund $40.', signal()),
      Crash,
    );
    assert.equal(payments.executed, 1, 'the refund went through before the crash');
    assert.deepEqual(Object.keys(storage.steps), []);

    const before = structuredClone(storage.messages);
    await assert.rejects(
      new RefundProcess({ model, payments, storage }).prompt('req-2', 'Another request.', signal()),
      { code: 'prompt_pending' },
    );
    assert.deepEqual(storage.messages, before);

    const summary = await new RefundProcess({ model, payments, storage }).prompt(
      'req-1',
      'Refund $40.',
      signal(),
    );
    assert.equal(summary.end.reason, 'complete');
    assert.equal(payments.executed, 1, 'the refund did not run again');
    assert.equal(storage.messages.filter((m) => m.role === 'user').length, 1);

    const unknown = storage.messages.find((m) => m.role === 'tool' && m.callId === 'c2');
    assert.ok(unknown?.role === 'tool' && unknown.isError === true);
    assert.match(messageText(unknown), /outcome is unknown/);
    assert.equal(messageText(storage.messages.at(-1)!), ANSWER);
  });

  it('returns the recorded summary when a completed request is retried', async () => {
    const model = scriptedModel();
    const payments = new Payments([{ id: 'A-1001', total: 120 }]);
    const storage = new Storage();
    const first = await new RefundProcess({ model, payments, storage }).prompt(
      'req-2',
      'Refund $40.',
      signal(),
    );
    const asked = model.requests.length;
    const again = await new RefundProcess({ model, payments, storage }).prompt(
      'req-2',
      'Refund $40.',
      signal(),
    );
    assert.deepEqual(again, first);
    assert.equal(model.requests.length, asked);
    assert.equal(payments.executed, 1);
  });

  it('sends the same idempotency key when a refund is repeated', async () => {
    const payments = new Payments([{ id: 'A-1001', total: 120 }]);
    payments.refund('A-1001', 40, 'op-1');
    payments.refund('A-1001', 40, 'op-1');
    assert.equal(payments.executed, 1);
    assert.equal(payments.order('A-1001')?.refunds.length, 1);
  });
});
