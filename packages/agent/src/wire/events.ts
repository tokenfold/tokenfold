import type { Usage } from '@tokenfold/ai';
import { isJsonObject, type JsonObject, TokenfoldError } from '@tokenfold/util';
import type { AgentEvent, EndReason, LimitKind } from '../types.ts';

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

function plainObject(value: unknown): value is JsonObject {
  if (!isJsonObject(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function jsonValue(value: unknown, seen: Map<object, boolean>, depth: number): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value !== 'object') return Number.isFinite(value);
  if (depth >= 256) return false;
  const previous = seen.get(value);
  if (previous !== undefined) return previous;
  seen.set(value, false);
  if (Array.isArray(value)) {
    for (const item of value) if (!jsonValue(item, seen, depth + 1)) return false;
  } else {
    if (!plainObject(value)) return false;
    for (const key of Object.keys(value)) if (!jsonValue(value[key], seen, depth + 1)) return false;
  }
  seen.set(value, true);
  return true;
}

type Check = (value: unknown) => boolean;
type Fields = Readonly<Record<string, Check>>;

const string: Check = (value) => typeof value === 'string';
const boolean: Check = (value) => typeof value === 'boolean';
const count: Check = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const duration: Check = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const optionalString: Check = (value) => value === undefined || string(value);
const optionalCount: Check = (value) => value === undefined || count(value);
const input: Check = (value) => plainObject(value) && jsonValue(value, new Map(), 0);

const LIMITS = {
  task: true,
  turns: true,
  toolCalls: true,
  inputTokens: true,
  outputTokens: true,
  deadline: true,
} satisfies Record<LimitKind, true>;
const END_REASONS = {
  complete: true,
  length: true,
  refusal: true,
  stalled: true,
  needs_input: true,
  limit: true,
  stopped: true,
  ended_by_tool: true,
  error: true,
} satisfies Record<EndReason, true>;
const limit: Check = (value) => typeof value === 'string' && Object.hasOwn(LIMITS, value);

const USAGE_FIELDS = {
  inputTokens: count,
  outputTokens: count,
  cachedInputTokens: optionalCount,
  cacheWriteTokens: optionalCount,
  cacheWriteLongTokens: optionalCount,
  reasoningTokens: optionalCount,
} satisfies Record<keyof Usage, Check>;

function validateFields(object: JsonObject, fields: Fields, path: string): void {
  for (const [key, check] of Object.entries(fields)) {
    if (!check(Object.hasOwn(object, key) ? object[key] : undefined)) {
      throw invalid(check === string ? `${path}.${key} must be a string` : `bad ${path}.${key}`);
    }
  }
}

function usage(value: unknown): boolean {
  if (!plainObject(value)) return false;
  validateFields(value, USAGE_FIELDS, 'usage');
  return true;
}

const EVENT_FIELDS = {
  turn_start: { turn: count },
  turn_end: { turn: count },
  text: { text: string, turn: count },
  reasoning: { text: string, turn: count },
  tool_call_delta: {
    name: string,
    text: string,
    turn: count,
    index: count,
    callId: optionalString,
  },
  usage: { turn: count, usage },
  tool_start: { callId: string, name: string, input },
  tool_progress: { callId: string, name: string, text: string },
  tool_end: {
    callId: string,
    name: string,
    blocked: boolean,
    isError: boolean,
    durationMs: (value) => value === undefined || duration(value),
    decisionId: optionalString,
    reasonCode: optionalString,
  },
  steer: { count },
  context_overflow: { turn: count, recovered: boolean },
  limit: { limit },
  end: {
    reason: (value) => typeof value === 'string' && Object.hasOwn(END_REASONS, value),
    limit: (value) => value === undefined || limit(value),
    error: optionalString,
  },
  approval_required: { callId: string, name: string, prompt: string, input },
  error: { code: string, message: string },
  gap: {},
} satisfies { [E in RunEvent as E['type']]: Record<Exclude<keyof E, 'type'>, Check> };

function invalid(reason: string): TokenfoldError {
  return new TokenfoldError('invalid_frame', `Invalid frame: ${reason}.`);
}

/** Validates a frame from the wire. Unknown versions and event types are refused, not guessed at. */
export function parseFrame(value: unknown): Frame {
  if (!plainObject(value)) throw invalid('not an object');
  if (value.v !== WIRE_VERSION) throw invalid('unsupported version');
  if (
    typeof value.pos !== 'string' ||
    value.pos === '' ||
    value.pos.length > 64 ||
    value.pos.includes('\0') ||
    /[\r\n]/.test(value.pos) ||
    !value.pos.isWellFormed()
  )
    throw invalid('bad position');
  const event = value.event;
  if (!plainObject(event) || typeof event.type !== 'string') throw invalid('event has no type');
  if (!Object.hasOwn(EVENT_FIELDS, event.type)) throw invalid('unknown event type');
  validateFields(event, EVENT_FIELDS[event.type as RunEvent['type']], event.type);
  return { v: WIRE_VERSION, pos: value.pos, event: event as unknown as RunEvent };
}
