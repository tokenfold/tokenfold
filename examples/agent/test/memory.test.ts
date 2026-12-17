import assert from 'node:assert/strict';
import { it } from 'node:test';
import { messageText } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { MemorySessionStore } from '@tokenfold/harness';
import { MemoryRecordStore, type MemoryReference } from '@tokenfold/memory';
import { createAssistant } from '../src/index.ts';

it('uses feedback in a fresh session without copying references into either transcript', async () => {
  const signal = new AbortController().signal;
  const retriever = new MemoryRecordStore();
  await retriever.put(
    'team',
    { id: 'old', kind: 'workflow', text: 'Release notes for administrators.' },
    signal,
  );
  await retriever.put(
    'team',
    { id: 'new', kind: 'workflow', text: 'Release notes for developers.' },
    signal,
  );
  for (const [scope, expected] of [
    ['team', 'administrators'],
    ['team', 'developers'],
    ['other', undefined],
  ] as const) {
    const store = new MemorySessionStore();
    const model = new ScriptedModel([textReply('Ready.')]);
    let selected: readonly MemoryReference[] = [];
    const assistant = await createAssistant({
      model,
      store,
      memory: {
        retriever,
        scope,
        limit: 1,
        onReferences(_ids, references) {
          selected = references;
        },
      },
    });
    try {
      await assistant.harness.prompt('Release notes', signal);
      const visible = model.requests[0]!.messages.map(messageText);
      if (expected) {
        assert.equal(visible.length, 2);
        assert.ok(visible[0]!.includes(expected));
        assert.deepEqual(
          selected.map((r) => r.id),
          [expected === 'administrators' ? 'old' : 'new'],
        );
        // The reviewer wants developer-facing notes. Rate the reference actually shown.
        assert.ok(
          await retriever.rateIfCurrent(scope, selected[0]!, expected === 'developers', signal),
        );
      } else {
        assert.deepEqual(visible, ['Release notes']);
        assert.deepEqual(selected, []);
      }
      assert.deepEqual((await store.read(signal)).map(messageText), ['Release notes', 'Ready.']);
    } finally {
      await assistant.harness.close();
    }
  }
});

it('reloads corrected memory when resuming a saved tool turn', async () => {
  const retriever = new MemoryRecordStore();
  const signal = new AbortController().signal;
  const store = new MemorySessionStore();
  const memory = { scope: 'team', retriever };
  await retriever.put(
    'team',
    { kind: 'knowledge', id: 'audience', text: 'Release audience is internal.' },
    signal,
  );
  const model = new ScriptedModel([
    toolCallReply('read_file', { path: 'CHANGES.md' }),
    { error: new Error('offline') },
  ]);
  const first = await createAssistant({ model, store, memory });
  await assert.rejects(first.harness.prompt('Release audience', signal), /offline/);
  await first.harness.close();
  await retriever.put(
    'team',
    { kind: 'knowledge', id: 'audience', text: 'Release audience is external.' },
    signal,
  );
  const next = new ScriptedModel([textReply('Ready.')]);
  const resumed = await createAssistant({ model: next, store, memory });
  try {
    const result = await resumed.harness.resume(signal);
    assert.equal(result.end.reason, 'complete');
    const visible = next.requests[0]!.messages.map(messageText).join('\n');
    assert.match(visible, /audience is external/);
    assert.doesNotMatch(visible, /audience is internal/);
    assert.doesNotMatch(result.messages.map(messageText).join('\n'), /audience is/);
  } finally {
    await resumed.harness.close();
  }
});
