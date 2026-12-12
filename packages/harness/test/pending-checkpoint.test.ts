import assert from 'node:assert/strict';
import { it } from 'node:test';
import { PendingCheckpointError } from '@tokenfold/agent';
import { type Message, messageText } from '@tokenfold/ai';
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
import { ManualClock } from '@tokenfold/util';
import { Harness, MemorySessionStore } from '../src/index.ts';

for (const outcome of ['commit', 'reject'] as const) {
  it(`holds retries until a checkpoint settles with a late ${outcome}`, async () => {
    const store = new MemorySessionStore();
    const append = store.append.bind(store);
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let firstReply = true;
    store.append = async (message, signal) => {
      if (message.role === 'assistant' && firstReply) {
        firstReply = false;
        writing.resolve();
        await release.promise;
        return append(message);
      }
      return append(message, signal);
    };
    const clock = new ManualClock();
    const model = new ScriptedModel([textReply('first answer'), textReply('retried answer')]);
    const harness = new Harness({
      agent: { model, clock, limits: { maxTurns: 1, deadlineMs: 10 } },
      store,
    });

    const run = harness.prompt('question');
    await writing.promise;
    const queued = harness.followUp('queued');
    clock.advance(10);
    try {
      await Promise.all([
        assert.rejects(run, PendingCheckpointError),
        assert.rejects(queued, PendingCheckpointError),
      ]);
      await assert.rejects(harness.prompt('premature'), { code: 'busy' });
      const resume = harness.resume();
      assert.equal(harness.pending, 1);
      assert.equal(model.requests.length, 1);
      if (outcome === 'commit') {
        release.resolve();
        await assert.rejects(resume, { code: 'nothing_to_resume' });
        assert.deepEqual((await store.read()).map(messageText), ['question', 'first answer']);
        assert.equal(model.requests.length, 1);
      } else {
        release.reject(new Error('write failed'));
        assert.equal((await resume).end.reason, 'complete');
        assert.deepEqual((await store.read()).map(messageText), ['question', 'retried answer']);
        assert.equal(model.requests.length, 2);
      }
    } finally {
      release.resolve();
      harness.close();
    }
  });
}

for (const phase of ['prompt', 'recovery'] as const) {
  it(`reports a pending ${phase} append and holds queued work until it commits`, async () => {
    const messages: Message[] =
      phase === 'prompt'
        ? []
        : [
            {
              role: 'assistant',
              content: [{ type: 'tool_call', id: 'c', name: 'write', arguments: {} }],
            },
          ];
    const store = new MemorySessionStore({ messages });
    const append = store.append.bind(store);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    store.append = async (message) => {
      started.resolve();
      await release.promise;
      await append(message);
    };
    const model = new ScriptedModel([textReply('answer')]);
    const harness = new Harness({ store, agent: { model, limits: { maxTurns: 1 } } });
    const run = harness.prompt('question');
    await started.promise;
    harness.stop();
    try {
      await assert.rejects(run, PendingCheckpointError);
      const retry = harness.resume();
      assert.equal(harness.pending, 1);
      assert.equal(model.requests.length, 0);
      release.resolve();
      await retry;
      assert.deepEqual(
        (await store.read()).map((m) => m.role),
        phase === 'prompt' ? ['user', 'assistant'] : ['assistant', 'tool', 'assistant'],
      );
    } finally {
      release.resolve();
      harness.close();
    }
  });
}
