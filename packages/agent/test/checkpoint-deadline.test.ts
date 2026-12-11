import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Message } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { ManualClock } from '@tokenfold/util';
import { Agent, type Checkpointer, PendingCheckpointError } from '../src/index.ts';

for (const outcome of ['commit', 'reject'] as const) {
  it(`exposes a pending checkpoint on deadline and reconciles a late ${outcome}`, async () => {
    const clock = new ManualClock();
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const saved: Message[] = [];
    const model = new ScriptedModel([toolCallReply('read', {}), textReply('finished')]);
    const agent = new Agent({
      model,
      clock,
      limits: { maxTurns: 2, deadlineMs: 10 },
      tools: [
        {
          name: 'read',
          description: 'Read',
          parameters: {},
          execute: async () => ({ content: [] }),
        },
      ],
    });
    const checkpointer: Checkpointer = {
      async save(message) {
        if (message.role === 'tool') {
          writing.resolve();
          await release.promise;
        }
        saved.push(message);
      },
    };
    const input = { messages: [], signal: new AbortController().signal, checkpointer };
    const run = agent.run(input);
    await writing.promise;
    // The application reuses the request object for a different session.
    input.checkpointer = { save: async () => {} };
    clock.advance(10);
    const error = await Promise.race([
      run.catch((error: unknown) => error),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100)),
    ]);
    try {
      assert.ok(error instanceof PendingCheckpointError);
      assert.equal(error.code, 'checkpoint_pending');
      await assert.rejects(agent.run({ ...input, checkpointer }), (e) => e === error);
      assert.deepEqual(
        saved.map((m) => m.role),
        ['assistant'],
      );
      if (outcome === 'commit') {
        release.resolve();
        await error.settled;
        assert.deepEqual(
          saved.map((m) => m.role),
          ['assistant', 'tool'],
        );
      } else {
        const failure = new Error('write failed');
        release.reject(failure);
        await assert.rejects(error.settled, (e) => e === failure);
        assert.deepEqual(
          saved.map((m) => m.role),
          ['assistant'],
        );
      }
      assert.equal(model.requests.length, 1);
      if (outcome === 'commit') {
        const resumed = await agent.run({ ...input, checkpointer, messages: saved });
        assert.equal(resumed.end.reason, 'complete');
        assert.deepEqual(
          saved.map((m) => m.role),
          ['assistant', 'tool', 'assistant'],
        );
      }
    } finally {
      release.resolve();
      await run.catch(() => undefined);
    }
  });
}

it('keeps submitted system text and message content when the caller reuses its input', async () => {
  const model = new ScriptedModel([textReply('ok')]);
  const agent = new Agent({ model, limits: { maxTurns: 1 } });
  const part = { type: 'text' as const, text: 'first' };
  const input = {
    system: 'first system',
    messages: [{ role: 'user' as const, content: [part] }],
    signal: new AbortController().signal,
    checkpointer: { save: async () => {} },
  };
  const run = agent.run(Object.create(input) as typeof input);
  input.system = 'next system';
  part.text = 'next';
  const result = await run;
  assert.equal(model.requests[0]?.system, 'first system');
  assert.deepEqual(result.messages[0]?.content, [{ type: 'text', text: 'first' }]);
});
