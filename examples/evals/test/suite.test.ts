import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
import { scriptedModel } from '@tokenfold-examples/agent';
import { runSuite } from '../src/index.ts';

describe('example eval suite', () => {
  it('passes every trial with the scripted assistant', async () => {
    const report = await runSuite(scriptedModel, { repeat: 2 });
    assert.equal(report.passRate, 1);
    assert.equal(report.trials, 2);
  });

  it('fails a model that answers without doing the work', async () => {
    const lazy = () => new ScriptedModel(() => textReply('Done! I wrote RELEASE_NOTES.md.'));
    const report = await runSuite(lazy, { repeat: 1 });
    assert.equal(report.passRate, 0);
    const failed = report.results[0]!.scores.filter((s) => !s.passed).map((s) => s.name);
    assert.ok(failed.includes('release-notes-written'), `failed: ${failed.join(', ')}`);
  });
});
