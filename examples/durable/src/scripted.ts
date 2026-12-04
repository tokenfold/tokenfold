// A scripted model that plays the part of a real one, so the example runs offline and in tests.
// It looks up the order, refunds it, and, after the crash, checks the order again before answering.

import type { AssistantMessage } from '@tokenfold/ai';
import { ScriptedModel, type ScriptedReply, textReply } from '@tokenfold/ai/testing';

function call(id: string, name: string, args: Record<string, unknown>): ScriptedReply {
  const message: AssistantMessage = {
    role: 'assistant',
    stopReason: 'tool_calls',
    content: [{ type: 'tool_call', id, name, arguments: args as never }],
  };
  return { events: [{ type: 'done', message, usage: { inputTokens: 300, outputTokens: 30 } }] };
}

export const ANSWER =
  'The $40 refund on A-1001 went through before the interruption, so I did not issue it again.';

export function scriptedModel(): ScriptedModel {
  return new ScriptedModel(
    [
      call('c1', 'look_up_order', { order: 'A-1001' }),
      call('c2', 'issue_refund', { order: 'A-1001', amount: 40 }),
      // The process crashes here. After the restart, the refund's outcome is unknown.
      call('c3', 'look_up_order', { order: 'A-1001' }),
      textReply(ANSWER),
    ],
    { id: 'scripted-refunds' },
  );
}
