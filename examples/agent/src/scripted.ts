// A scripted model that plays the part of a real one, so the example runs offline and in tests.
// It loads the skill, reads the changelog, looks up an issue on the MCP tracker, tries to read a
// secret (which policy refuses), writes
// the release notes (which policy sends for approval), and answers.

import type { AssistantMessage } from '@tokenfold/ai';
import { ScriptedModel, type ScriptedReply, textReply } from '@tokenfold/ai/testing';

function call(id: string, name: string, args: Record<string, unknown>): ScriptedReply {
  const message: AssistantMessage = {
    role: 'assistant',
    stopReason: 'tool_calls',
    content: [{ type: 'tool_call', id, name, arguments: args as never }],
  };
  return { events: [{ type: 'done', message, usage: { inputTokens: 400, outputTokens: 40 } }] };
}

export const RELEASE_NOTES =
  '## Added\n- Export reports as CSV\n\n## Fixed\n- Retry uploads after a dropped connection\n\n## Changed\n- Rename the settings page\n';

export function scriptedModel(): ScriptedModel {
  return new ScriptedModel(
    [
      call('c1', 'skill', { name: 'release-notes' }),
      call('c2', 'read_file', { path: 'CHANGES.md' }),
      call('c2b', 'tracker__lookup_issue', { id: 'ISSUE-12' }),
      call('c3', 'read_file', { path: 'secrets/api-key.txt' }),
      call('c4', 'write_file', { path: 'RELEASE_NOTES.md', content: RELEASE_NOTES }),
      textReply('I wrote RELEASE_NOTES.md with one added, one fixed and one changed entry.', {
        inputTokens: 900,
        outputTokens: 30,
      }),
    ],
    { id: 'scripted-release-writer' },
  );
}
