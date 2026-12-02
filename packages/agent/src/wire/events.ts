import { isJsonObject, type JsonObject, TokenfoldError } from '@tokenfold/util';
import type { AgentEvent } from '../types.ts';

/** Wire format version. A client refuses frames of a version it does not know. */
export const WIRE_VERSION = 1;

/**
 * What a UI receives about a run. Agent events minus whole messages (a UI reads those from storage),
 * plus approval requests, errors, and `gap`, which says earlier frames were dropped.
 */
export type RunEvent =
  | Exclude<AgentEvent, { type: 'message' }>
  | {
      readonly type: 'approval_required';
      readonly callId: string;
      readonly name: string;
      readonly input: JsonObject;
      readonly prompt: string;
    }
  | { readonly type: 'error'; readonly code: string; readonly message: string }
  | { readonly type: 'gap' };

/** One event with its version and resumable position. */
export interface Frame {
  readonly v: typeof WIRE_VERSION;
  readonly pos: string;
  readonly event: RunEvent;
}

/** The wire form of an agent event; `undefined` for events that do not go on the wire. */
export function toRunEvent(event: AgentEvent): RunEvent | undefined {
  return event.type === 'message' ? undefined : event;
}

const STRING_FIELDS: Readonly<Record<string, readonly string[]>> = {
  turn_start: [],
  turn_end: [],
  text: ['text'],
  reasoning: ['text'],
  tool_call_delta: ['name', 'text'],
  usage: [],
  tool_start: ['callId', 'name'],
  tool_progress: ['callId', 'name', 'text'],
  tool_end: ['callId', 'name'],
  steer: [],
  context_overflow: [],
  limit: ['limit'],
  end: ['reason'],
  approval_required: ['callId', 'name', 'prompt'],
  error: ['code', 'message'],
  gap: [],
};

function invalid(reason: string): TokenfoldError {
  return new TokenfoldError('invalid_frame', `Invalid frame: ${reason}.`);
}

/** Validates a frame from the wire. Unknown versions and event types are refused, not guessed at. */
export function parseFrame(value: unknown): Frame {
  if (!isJsonObject(value)) throw invalid('not an object');
  if (value.v !== WIRE_VERSION) throw invalid(`unsupported version ${String(value.v)}`);
  if (typeof value.pos !== 'string' || value.pos === '' || value.pos.length > 64)
    throw invalid('bad position');
  const event = value.event;
  if (!isJsonObject(event) || typeof event.type !== 'string') throw invalid('event has no type');
  const fields = STRING_FIELDS[event.type];
  if (fields === undefined)
    throw invalid(`unknown event type ${JSON.stringify(event.type).slice(0, 40)}`);
  for (const field of fields) {
    if (typeof event[field] !== 'string') throw invalid(`${event.type}.${field} must be a string`);
  }
  for (const field of ['turn', 'index', 'count', 'durationMs']) {
    if (event[field] !== undefined && typeof event[field] !== 'number')
      throw invalid(`${event.type}.${field} must be a number`);
  }
  return { v: WIRE_VERSION, pos: value.pos, event: event as unknown as RunEvent };
}
