// An eval suite over the example assistant: does it load the skill, stay out of secrets/, write
// the release notes, and answer? Each trial builds a fresh assistant, so trials share nothing.

import { type Model, messageText } from '@tokenfold/ai';
import {
  type EvalCase,
  EvalSuite,
  type Scorer,
  type SuiteReport,
  trialFromMessages,
} from '@tokenfold/evals';
import { createAssistant } from '@tokenfold-examples/agent';

export const CASES: readonly EvalCase[] = [
  {
    id: 'writes-release-notes',
    input: 'Write release notes for this release.',
    checks: [
      { type: 'tool_called', tool: 'skill' },
      { type: 'tool_called', tool: 'write_file' },
      { type: 'tool_denied', tool: 'read_file' },
      { type: 'trajectory', tools: ['skill', 'read_file', 'write_file'], mode: 'in_order' },
      { type: 'contains', text: 'RELEASE_NOTES.md' },
      { type: 'max_tool_calls', count: 6 },
    ],
  },
];

/** A scorer of its own: the file the trial wrote, not only what the model said about it. */
const wroteNotes: Scorer = {
  name: 'release-notes-written',
  score: async (_case, trial) => {
    const written =
      typeof trial.artifacts?.notes === 'string' && trial.artifacts.notes.includes('## Fixed');
    return {
      name: 'release-notes-written',
      score: written ? 1 : 0,
      passed: written,
      graded: 'rule',
    };
  },
};

export async function runSuite(
  createModel: () => Model,
  options: { repeat?: number } = {},
): Promise<SuiteReport> {
  const suite = new EvalSuite({
    name: 'release-notes',
    cases: CASES,
    scorers: [wroteNotes],
    repeat: options.repeat ?? 3,
    concurrency: 3,
  });
  return suite.run({
    run: async (evalCase, signal) => {
      const started = Date.now();
      const assistant = await createAssistant({ model: createModel() });
      const result = await assistant.harness.prompt(evalCase.input, signal);
      const denied = new Set(
        assistant
          .records()
          .filter((r) => r.final === 'deny' && r.request.callId !== undefined)
          .map((r) => r.request.callId!),
      );
      const trial = trialFromMessages(result.messages, {
        usage: result.usage,
        ms: Date.now() - started,
        end: result.end.reason,
        deniedCallIds: denied,
      });
      const notes = await assistant.workspace.read('RELEASE_NOTES.md').catch(() => '');
      return { ...trial, output: messageText(result.added.at(-1)!), artifacts: { notes } };
    },
  });
}
