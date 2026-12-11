import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Agent, PendingCheckpointError } from '@tokenfold/agent';
import { type Message, messageText, userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
import { ManualClock, MemoryPromptLock } from '@tokenfold/util';
import { DurableAgent, MemoryStep } from '../src/index.ts';

for (const retries of [0, 1]) {
  for (const commits of [false, true]) {
    it(`reconciles a late ${commits ? 'commit' : 'failure'} with ${retries} step retries`, async () => {
      const clock = new ManualClock();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const model = new ScriptedModel([textReply('first'), textReply('second')]);
      const agent = new Agent({ model, clock, limits: { maxTurns: 2, deadlineMs: 10 } });
      const step = new MemoryStep({ clock });
      const messages: Message[] = [];
      let reads = 0;
      const promptLock = new MemoryPromptLock();
      const completed = Promise.withResolvers<void>();
      const complete = promptLock.complete.bind(promptLock);
      promptLock.complete = async (name, signal) => {
        assert.ok(step.snapshot()[`${name}:run`]);
        await complete(name, signal);
        completed.resolve();
      };
      const transcript = {
        promptLock,
        async appendOnce(_id: string, message: Message) {
          if (!messages.length) messages.push(message);
        },
        async read() {
          reads++;
          return [...messages];
        },
        async append(message: Message) {
          if (messageText(message) === 'first') {
            started.resolve();
            await release.promise;
          }
          messages.push(message);
        },
      };
      const durable = new DurableAgent({
        agent,
        step,
        transcript,
        stepOptions: { retries: { limit: retries, delayMs: 0 } },
      });
      const input = {
        name: 'prompt',
        message: userMessage('hello'),
        signal: new AbortController().signal,
      };
      const run = durable.run(input).catch((e: unknown) => e);
      await started.promise;
      clock.advance(10);
      try {
        const error = await Promise.race([
          run,
          new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 200)),
        ]);
        assert.ok(error instanceof PendingCheckpointError);
        await assert.rejects(
          new DurableAgent({ agent, step: new MemoryStep(), transcript }).run(input),
          { code: 'queue_full' },
        );
        assert.equal(reads, 1);
        const failure = new Error('late failure');
        if (commits) {
          release.resolve();
          await error.settled;
        } else {
          release.reject(failure);
          await assert.rejects(error.settled, (e) => e === failure);
        }
        if (retries > 0) await completed.promise;
        const result = await durable.run(input);
        assert.equal(result.end.reason, 'complete');
        assert.equal(reads, 2);
        assert.equal(step.runs('prompt:run'), 2);
        assert.deepEqual(messages.map(messageText), ['hello', commits ? 'first' : 'second']);
        assert.ok(step.snapshot()['prompt:run']);
        await promptLock.run('another', async () => {}, input.signal);
      } finally {
        release.resolve();
      }
    });
  }
}
