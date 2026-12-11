import type { ToolMessage } from '@tokenfold/ai';

/** The result recorded for a call a lost run left unanswered: its outcome is unknown. */
export function interruptedResult(callId: string, replaySafe: boolean): ToolMessage {
  const text = [
    "Interrupted: the previous run stopped before this call's result was recorded.",
    'Its outcome is unknown; it may or may not have taken effect.',
    replaySafe
      ? 'Repeating it is safe if the result is still needed.'
      : 'Check its effects before repeating it.',
  ].join(' ');
  return { role: 'tool', callId, isError: true, content: [{ type: 'text', text }] };
}
