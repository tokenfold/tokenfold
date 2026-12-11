import assert from 'node:assert/strict';
import { it } from 'node:test';
import { messageText } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { MemoryWorkspace } from '@tokenfold/runtime';
import {
  createAssistant,
  RELEASE_NOTES,
  releaseNotesSelector,
  scriptedModel,
} from '../src/index.ts';

it('compares declared schema bytes and outcomes on identical offline cases', async (t) => {
  for (const scenario of ['approved write', 'declined write', 'saved notes'] as const) {
    const totals: number[] = [];
    const turns: number[] = [];
    for (const selected of [false, true]) {
      const model =
        scenario === 'saved notes'
          ? new ScriptedModel([
              toolCallReply('context_notes', {}, 'n'),
              textReply('Read the saved notes.'),
            ])
          : scriptedModel();
      const allowed = scenario === 'approved write';
      let approvals = 0;
      const assistant = await createAssistant({
        model,
        ...(selected && { selector: releaseNotesSelector }),
        sessionWorkspace: new MemoryWorkspace({
          maxFiles: 2,
          maxBytes: 1024,
          files: { 'context_notes.json': JSON.stringify('Audience: developers') },
        }),
        ask: async () => 'Developers',
        approver: {
          approve: async () => {
            approvals++;
            return { approved: allowed, approver: 'editor', at: 0, reason: 'Comparison fixture.' };
          },
        },
      });
      try {
        const result = await assistant.harness.prompt(
          scenario === 'saved notes'
            ? 'Read my saved notes.'
            : 'Write release notes for this release.',
        );
        assert.equal(result.end.reason, 'complete');
        assert.equal(approvals, scenario === 'saved notes' ? 0 : 1);
        if (scenario === 'saved notes') {
          const reply = result.added.find((m) => m.role === 'tool' && m.callId === 'n');
          assert.ok(reply?.role === 'tool' && !reply.isError);
          assert.equal(JSON.parse(messageText(reply)).value, 'Audience: developers');
        } else {
          const write = assistant.records().find((r) => r.request.tool === 'write_file');
          assert.equal(write?.finalCode, allowed ? 'approved' : 'approval_declined');
          if (allowed)
            assert.equal(await assistant.workspace.read('RELEASE_NOTES.md'), RELEASE_NOTES);
          else assert.equal(await assistant.workspace.stat('RELEASE_NOTES.md'), null);
        }
        for (const req of model.requests) {
          const names = req.tools?.map((tool) => tool.name) ?? [];
          assert.equal(names.includes('todo'), !selected);
          assert.equal(names.includes('context_notes'), !selected || scenario === 'saved notes');
          assert.ok(names.includes('ask'));
        }
        totals.push(
          model.requests.reduce(
            (sum, req) =>
              sum + new TextEncoder().encode(JSON.stringify(req.tools ?? [])).byteLength,
            0,
          ),
        );
        turns.push(model.requests.length);
      } finally {
        await assistant.harness.close();
      }
    }
    assert.equal(turns[0], turns[1]);
    assert.ok(totals[1]! < totals[0]!);
    t.diagnostic(
      `${scenario}: ${turns[0]} requests, all ${totals[0]} bytes, selected ${totals[1]} bytes`,
    );
  }
});

it('updates optional declarations when the user changes tasks in the same session', async () => {
  const model = new ScriptedModel([
    toolCallReply('todo', {}, 'list'),
    textReply('The checklist is empty.'),
    toolCallReply('context_notes', {}, 'notes'),
    textReply('The notes are empty.'),
  ]);
  const assistant = await createAssistant({
    model,
    selector: releaseNotesSelector,
    sessionWorkspace: new MemoryWorkspace({ maxFiles: 2, maxBytes: 1024 }),
  });
  try {
    await assistant.harness.prompt('Show my checklist.');
    await assistant.harness.prompt('Show my working notes.');
    assert.deepEqual(
      model.requests.map((req) =>
        req.tools
          ?.map((tool) => tool.name)
          .filter((name) => name === 'todo' || name === 'context_notes'),
      ),
      [['todo'], ['todo'], ['context_notes'], ['context_notes']],
    );
  } finally {
    await assistant.harness.close();
  }
});
