import { type AssistantMessage, type Message, type ToolCallPart, toolCalls } from '@tokenfold/ai';
import { TokenfoldError } from '@tokenfold/util';

/** Only trailing tool results answer the final assistant. A new user turn resets recovery. */
export function inspectTurn(messages: readonly Message[]): {
  readonly open: ToolCallPart[];
  readonly incomplete?: 'length' | 'refusal';
} {
  const answered = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role === 'user') break;
    if (message.role === 'tool') {
      answered.add(message.callId);
      continue;
    }
    const open = checkedCalls(message).filter((call) => !answered.has(call.id));
    const stop = message.stopReason;
    return stop === 'length' || stop === 'refusal' ? { open, incomplete: stop } : { open };
  }
  return { open: [] };
}
export function checkedCalls(message: AssistantMessage): ToolCallPart[] {
  const calls = toolCalls(message);
  if (calls.length > 1 && new Set(calls.map((call) => call.id)).size !== calls.length)
    throw new TokenfoldError('invalid_message', 'Duplicate tool call ID in batch.');
  return calls;
}
