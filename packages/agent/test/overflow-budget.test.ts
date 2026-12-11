import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ContextOverflowError, userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
import { ManualClock } from '@tokenfold/util';
import { Agent, MemoryCheckpointer } from '../src/index.ts';
import { RecordingObserver } from '../src/testing.ts';

for (const [limit, limits] of [
  ['inputTokens', { maxInputTokens: 4 }],
  ['outputTokens', { maxOutputTokens: 2 }],
  ['deadline', { deadlineMs: 10 }],
] as const) {
  it(`stops before overflow recovery when the failed request exhausts ${limit}`, async () => {
    const usage = { inputTokens: 4, outputTokens: 2 };
    const timer = new ManualClock();
    let now = 0;
    const model = new ScriptedModel((_, call) => {
      if (call > 0) return textReply('retry');
      now = 10;
      return { events: [{ type: 'usage', usage }], error: new ContextOverflowError('scripted') };
    });
    const observer = new RecordingObserver();
    let recoveries = 0;
    const agent = new Agent({
      model,
      clock: { now: () => now, sleep: timer.sleep.bind(timer) },
      limits: { maxTurns: 1, ...limits },
      observers: [observer],
      overflow: {
        async recover() {
          recoveries++;
          return [];
        },
      },
    });

    const result = await agent.run({
      messages: [userMessage('hello')],
      checkpointer: new MemoryCheckpointer(),
      signal: new AbortController().signal,
    });
    assert.equal(recoveries, 0);
    assert.equal(model.requests.length, 1);
    assert.deepEqual(result.usage, usage);
    assert.deepEqual(result.end, { type: 'end', reason: 'limit', limit });
    assert.deepEqual(observer.of('limit'), [{ type: 'limit', limit }]);
    assert.deepEqual(result.added, []);
  });
}
