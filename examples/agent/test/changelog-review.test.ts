import assert from 'node:assert/strict';
import { it } from 'node:test';
import { messageText } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { createAssistant } from '../src/assistant.ts';

it('returns a changelog review to the parent and asks for approval before writing', async () => {
  const candidate =
    '## Fixed\n- Retry uploads after a dropped connection.\n\n## Added\n- Export reports as CSV.';
  const reviewModel = new ScriptedModel([
    toolCallReply('read_changelog', {}),
    textReply(candidate),
  ]);
  const model = new ScriptedModel([
    toolCallReply('review_changelog', {}, 'review'),
    toolCallReply('write_file', { path: 'RELEASE_NOTES.md', content: candidate }, 'write'),
    textReply('Draft ready.'),
  ]);
  const assistant = await createAssistant({
    model,
    reviewModel,
    approver: {
      approve: async () => ({ approved: false, approver: 'editor', reason: 'Hold.', at: 0 }),
    },
  });
  const result = await assistant.harness.prompt('Parent-only request to prepare release notes.');
  const review = result.added.find((m) => m.role === 'tool' && m.callId === 'review');
  assert.ok(review?.role === 'tool' && !review.isError);
  assert.deepEqual(JSON.parse(messageText(review)), { candidateEntries: candidate });
  assert.deepEqual(
    reviewModel.requests[0]?.tools?.map((tool) => tool.name),
    ['read_changelog'],
  );
  assert.doesNotMatch(JSON.stringify(reviewModel.requests[0]?.messages), /Parent-only/);
  assert.match(JSON.stringify(reviewModel.requests[1]?.messages), /retry uploads/);
  assert.deepEqual(
    assistant.records().map((record) => record.finalCode),
    ['permitted', 'approval_declined'],
  );
  await assert.rejects(assistant.workspace.read('RELEASE_NOTES.md'));
});

it('refuses to pass along a review when the child has only attempted a write', async () => {
  const reviewModel = new ScriptedModel([
    toolCallReply('write_file', { path: 'RELEASE_NOTES.md', content: 'unapproved' }),
    textReply('invented candidate'),
  ]);
  const model = new ScriptedModel([toolCallReply('review_changelog', {}), textReply('Stopped.')]);
  const assistant = await createAssistant({ model, reviewModel });
  const result = await assistant.harness.prompt('Review changes.');
  const review = result.added.find((m) => m.role === 'tool');
  assert.ok(review?.isError);
  assert.doesNotMatch(messageText(review), /invented candidate/);
  await assert.rejects(assistant.workspace.read('RELEASE_NOTES.md'));
});

it('keeps model failures and unfinished reviews out of the parent conversation', async () => {
  for (const secondTurn of [
    { error: new Error('private provider detail') },
    toolCallReply('read_changelog', {}, 'again'),
    textReply('x'.repeat(4_001)),
  ]) {
    const reviewModel = new ScriptedModel([toolCallReply('read_changelog', {}), secondTurn]);
    const model = new ScriptedModel([toolCallReply('review_changelog', {}), textReply('Stopped.')]);
    const assistant = await createAssistant({ model, reviewModel });
    const result = await assistant.harness.prompt('Review changes.');
    const review = result.added.find((m) => m.role === 'tool');
    assert.ok(review?.isError);
    assert.equal(reviewModel.requests.length, 2);
    assert.doesNotMatch(messageText(review), /private provider detail|xxx/);
  }
});

it('cancels an active reviewer when the parent is cancelled', async () => {
  const controller = new AbortController();
  const reason = new Error('Editor cancelled.');
  const reviewModel = new ScriptedModel(() => {
    controller.abort(reason);
    return textReply('Unpublished draft.');
  });
  const model = new ScriptedModel([toolCallReply('review_changelog', {})]);
  const assistant = await createAssistant({ model, reviewModel });
  await assert.rejects(assistant.harness.prompt('Review changes.', controller.signal), reason);
  assert.equal(reviewModel.requests[0]?.signal.reason, reason);
});
