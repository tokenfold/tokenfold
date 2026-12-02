import type { Json } from '@tokenfold/util';
import type { ToolCallRecord, Trial, UsageLike } from './types.ts';

/** A message as the eval package reads it. Structurally `@tokenfold/ai`'s `Message`. */
export type MessageLike =
  | { readonly role: 'user'; readonly content: readonly PartLike[] }
  | { readonly role: 'assistant'; readonly content: readonly PartLike[] }
  | {
      readonly role: 'tool';
      readonly callId: string;
      readonly content: readonly PartLike[];
      readonly isError?: boolean;
    };

export type PartLike =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool_call';
      readonly id: string;
      readonly name: string;
      readonly arguments: Json;
    }
  | { readonly type: string };

/**
 * A trial from a run's messages: the output is the last assistant reply's text; tool calls come
 * from assistant tool-call parts, marked `error` when their result was an error and `denied` when
 * their id is in `deniedCallIds` (from the agent's `tool_end` events with `blocked`).
 */
export function trialFromMessages(
  messages: readonly MessageLike[],
  options: {
    usage?: UsageLike;
    ms?: number;
    end?: string;
    deniedCallIds?: ReadonlySet<string>;
  } = {},
): Trial {
  const errors = new Set<string>();
  for (const m of messages) if (m.role === 'tool' && m.isError === true) errors.add(m.callId);
  const toolCalls: ToolCallRecord[] = [];
  let output = '';
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    let text = '';
    for (const part of m.content) {
      if (part.type === 'text' && 'text' in part) text += part.text;
      if (part.type === 'tool_call' && 'name' in part && 'id' in part) {
        toolCalls.push({
          name: part.name,
          args: part.arguments,
          ...(errors.has(part.id) ? { error: true } : {}),
          ...(options.deniedCallIds?.has(part.id) ? { denied: true } : {}),
        });
      }
    }
    if (text !== '') output = text;
  }
  return {
    output,
    toolCalls,
    ...(options.usage === undefined ? {} : { usage: options.usage }),
    ...(options.ms === undefined ? {} : { ms: options.ms }),
    ...(options.end === undefined ? {} : { end: options.end }),
  };
}
