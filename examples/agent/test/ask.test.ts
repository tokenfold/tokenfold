import assert from 'node:assert/strict';
import { it } from 'node:test';
import { messageText } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { createAssistant } from '../src/index.ts';

const question = 'Who will read these notes?';
const choices = ['Developers', 'Customers'];
const model = () =>
  new ScriptedModel([toolCallReply('ask', { question, choices }, 'question'), textReply('Ready.')]);

it('delivers the question to the host and the answer to the model', async () => {
  const assistant = await createAssistant({
    model: model(),
    ask: async (prompt, signal) => {
      assert.deepEqual(prompt, { question, choices });
      assert.equal(signal.aborted, false);
      return 'Customers';
    },
  });
  const result = await assistant.harness.prompt('Draft these notes.');
  const reply = result.added.find((m) => m.role === 'tool');
  assert.ok(reply);
  assert.equal(messageText(reply), 'Customers');
  assert.equal(assistant.records()[0]?.finalCode, 'permitted');
});

it('expires the prompt even if the host never answers', async () => {
  let promptSignal: AbortSignal | undefined;
  const assistant = await createAssistant({
    model: model(),
    askTimeoutMs: 10,
    ask: async (_, signal) => {
      promptSignal = signal;
      return new Promise(() => {});
    },
  });
  const result = await assistant.harness.prompt('Draft these notes.');
  const reply = result.added.find((m) => m.role === 'tool');
  assert.ok(reply?.isError);
  assert.equal(promptSignal?.aborted, true);
});
