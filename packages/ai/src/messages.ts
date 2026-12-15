import { isJsonObject, type Json, type JsonObject, TokenfoldError } from '@tokenfold/util';
import type {
  AssistantMessage,
  Message,
  Part,
  StopReason,
  ToolCallPart,
  UserMessage,
} from './types.ts';

const STOP_REASONS: ReadonlySet<string> = new Set(['stop', 'tool_calls', 'length', 'refusal']);
const DEFAULT_MAX_ARGUMENT_CHARS = 1_000_000;

/**
 * Validates a message read from storage or another untrusted place, returning it typed. Throws
 * `TokenfoldError` (`invalid_message`) naming the first problem.
 */
export function parseMessage(value: unknown): Message {
  if (!isJsonObject(value)) throw invalid('a message must be an object');
  const content = parseContent(value.content);
  switch (value.role) {
    case 'user':
      return { role: 'user', content };
    case 'assistant': {
      const stop = value.stopReason;
      if (stop !== undefined && (typeof stop !== 'string' || !STOP_REASONS.has(stop))) {
        throw invalid('stopReason is not a known stop reason');
      }
      if (value.model !== undefined && typeof value.model !== 'string') {
        throw invalid('model must be a string');
      }
      const replay = value.replay;
      if (replay !== undefined && !(isJsonObject(replay) && typeof replay.provider === 'string')) {
        throw invalid('replay must be { provider, data }');
      }
      return {
        role: 'assistant',
        content,
        ...(stop === undefined ? {} : { stopReason: stop as StopReason }),
        ...(typeof value.model === 'string' ? { model: value.model } : {}),
        ...(replay === undefined
          ? {}
          : { replay: { provider: replay.provider as string, data: replay.data ?? null } }),
        ...(value.interrupted === true ? { interrupted: true } : {}),
      };
    }
    case 'tool': {
      if (typeof value.callId !== 'string' || value.callId === '') {
        throw invalid('a tool message needs a callId');
      }
      if (value.isError !== undefined && typeof value.isError !== 'boolean') {
        throw invalid('isError must be a boolean');
      }
      return {
        role: 'tool',
        callId: value.callId,
        content,
        ...(value.isError === true ? { isError: true } : {}),
        ...(value.structured === undefined ? {} : { structured: value.structured }),
      };
    }
    default:
      throw invalid('role must be user, assistant or tool');
  }
}

/** A user message with plain text. */
export function userMessage(text: string): UserMessage {
  return { role: 'user', content: [{ type: 'text', text }] };
}

/** All text parts of a message, joined. */
export function messageText(message: Message): string {
  let out = '';
  for (const part of message.content) if (part.type === 'text') out += part.text;
  return out;
}

/** The tool calls of an assistant message, in order. */
export function toolCalls(message: AssistantMessage): ToolCallPart[] {
  return message.content.filter((part): part is ToolCallPart => part.type === 'tool_call');
}

/**
 * The conversation as `model` should see it: reasoning parts and replay data are kept only on
 * replies that model produced, since another model cannot use (and may reject) them.
 */
export function forModel(messages: readonly Message[], model: string): Message[] {
  return messages.map((message) => {
    if (message.role !== 'assistant' || message.model === model) return message;
    if (message.replay === undefined && !message.content.some((p) => p.type === 'reasoning')) {
      return message;
    }
    const { replay: _replay, ...rest } = message;
    return { ...rest, content: message.content.filter((p) => p.type !== 'reasoning') };
  });
}

/**
 * Turns a tool call's raw argument text into arguments, or an `argumentsError` when it is not a
 * JSON object or is longer than `maxChars` (one million by default). Never throws: a malformed call
 * is reported to the model, not to the caller.
 */
export function parseToolArguments(
  raw: string,
  maxChars: number = DEFAULT_MAX_ARGUMENT_CHARS,
): {
  arguments: JsonObject;
  argumentsError?: string;
} {
  if (raw.trim() === '') return { arguments: {} };
  if (raw.length > maxChars) {
    return { arguments: {}, argumentsError: 'The tool arguments are too large.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { arguments: {}, argumentsError: 'The tool arguments are not valid JSON.' };
  }
  if (!isJsonObject(parsed)) {
    return { arguments: {}, argumentsError: 'The tool arguments must be a JSON object.' };
  }
  return { arguments: parsed };
}

/** Replaces unpaired UTF-16 surrogates, which make providers reject the request JSON. */
export function sanitizeText(text: string): string {
  return text.toWellFormed();
}

function parseContent(value: unknown): Part[] {
  if (!Array.isArray(value)) throw invalid('content must be an array of parts');
  return value.map((part, i) => parsePart(part, i));
}

function parsePart(value: unknown, i: number): Part {
  if (!isJsonObject(value)) throw invalid(`content[${i}] must be an object`);
  const where = `content[${i}]`;
  switch (value.type) {
    case 'text':
      if (typeof value.text !== 'string') throw invalid(`${where}.text must be a string`);
      return { type: 'text', text: value.text };
    case 'image':
      if (typeof value.mimeType !== 'string' || typeof value.data !== 'string') {
        throw invalid(`${where} must have string mimeType and data`);
      }
      return { type: 'image', mimeType: value.mimeType, data: value.data };
    case 'reasoning':
      if (typeof value.text !== 'string') throw invalid(`${where}.text must be a string`);
      return {
        type: 'reasoning',
        text: value.text,
        ...(typeof value.signature === 'string' ? { signature: value.signature } : {}),
        ...(typeof value.redacted === 'string' ? { redacted: value.redacted } : {}),
      };
    case 'tool_call': {
      if (typeof value.id !== 'string' || typeof value.name !== 'string') {
        throw invalid(`${where} must have string id and name`);
      }
      const args: Json = value.arguments ?? {};
      if (!isJsonObject(args)) throw invalid(`${where}.arguments must be an object`);
      return {
        type: 'tool_call',
        id: value.id,
        name: value.name,
        arguments: args,
        ...(typeof value.argumentsError === 'string'
          ? { argumentsError: value.argumentsError }
          : {}),
      };
    }
    default:
      throw invalid(`${where}.type is not a known part type`);
  }
}

function invalid(reason: string): TokenfoldError {
  return new TokenfoldError('invalid_message', `Invalid message: ${reason}.`);
}
