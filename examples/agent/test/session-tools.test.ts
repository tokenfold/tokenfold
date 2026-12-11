import assert from 'node:assert/strict';
import { it } from 'node:test';
import { messageText } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { MemorySessionStore } from '@tokenfold/harness';
import { MemoryWorkspace } from '@tokenfold/runtime';
import { createAssistant } from '../src/index.ts';

const tasks = [{ text: 'Review changes', status: 'pending' }];
const state = () => new MemoryWorkspace({ maxFiles: 2, maxBytes: 128 * 1024 });

it('resumes with the same task list and notes while keeping another session empty', async () => {
  const store = new MemorySessionStore();
  const sessionWorkspace = state();
  const first = await createAssistant({
    store,
    sessionWorkspace,
    model: new ScriptedModel([
      toolCallReply('todo', { value: tasks }, 't1'),
      toolCallReply('context_notes', { value: 'For developers.' }, 'n1'),
      { error: new Error('model offline') },
    ]),
  });
  await assert.rejects(first.harness.prompt('Plan the release.'), /model offline/);
  assert.equal((await store.read()).filter((m) => m.role === 'tool' && !m.isError).length, 2);
  assert.equal(await first.workspace.stat('todo.json'), null);
  await first.harness.close();
  for (const shared of [true, false]) {
    const assistant = await createAssistant({
      store: shared ? store : new MemorySessionStore(),
      sessionWorkspace: shared ? sessionWorkspace : state(),
      model: new ScriptedModel([
        toolCallReply('todo', {}, 't2'),
        toolCallReply('context_notes', {}, 'n2'),
        textReply('Ready.'),
      ]),
    });
    const run = shared
      ? await assistant.harness.resume()
      : await assistant.harness.prompt('Start.');
    const results = run.added
      .filter((m) => m.role === 'tool')
      .map((m) => JSON.parse(messageText(m)));
    assert.deepEqual(results[0].value, shared ? tasks : []);
    assert.equal(results[1].value, shared ? 'For developers.' : '');
    await assistant.harness.close();
  }
});

it('refuses stale replacements and oversized notes', async () => {
  const sessionWorkspace = state();
  const assistant = await createAssistant({
    sessionWorkspace,
    model: new ScriptedModel([
      toolCallReply('context_notes', { value: 'original' }, 'a'),
      toolCallReply('context_notes', { value: 'conflict' }, 'b'),
      toolCallReply('context_notes', { value: 'too long'.repeat(2000) }, 'c'),
      toolCallReply('context_notes', {}, 'd'),
      textReply('Done.'),
    ]),
  });
  const run = await assistant.harness.prompt('Take notes.');
  const replies = run.added.filter((m) => m.role === 'tool');
  assert.ok(replies[1]?.isError);
  assert.ok(replies[2]?.isError);
  const { version, value } = JSON.parse(messageText(replies[3]!));
  assert.equal(value, 'original');
  const writer = await createAssistant({
    sessionWorkspace,
    model: new ScriptedModel([
      toolCallReply('context_notes', { version, value: '' }, 'e'),
      textReply('Cleared.'),
    ]),
  });
  const cleared = await writer.harness.prompt('Clear notes.');
  assert.equal(JSON.parse(messageText(cleared.added.find((m) => m.role === 'tool')!)).value, '');
});
