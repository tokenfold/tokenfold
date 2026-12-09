// Checks of what a server lists or returns. Each narrows `unknown` at the trust boundary and
// throws `McpProtocolError` for an entry it cannot use.

import { isJsonObject, type JsonObject } from '@tokenfold/util';
import { McpProtocolError } from './errors.ts';
import type {
  GetPromptResult,
  McpContent,
  McpPrompt,
  McpPromptArgument,
  McpResource,
  McpResourceContents,
  McpResourceTemplate,
  McpTool,
} from './types.ts';

const MAX_NAME = 256;
const MAX_URI = 8192;
const BASE64 = /^([A-Za-z0-9+/]*)={0,2}$/;

function object(value: unknown, what: string): JsonObject {
  if (!isJsonObject(value))
    throw new McpProtocolError(`the server sent ${what} that is not an object.`);
  return value;
}

function required(row: JsonObject, key: string, max: number, what: string): string {
  const value = row[key];
  if (typeof value !== 'string' || value === '' || value.length > max)
    throw new McpProtocolError(`the server sent ${what} without a valid ${key}.`);
  return value;
}

/** The string fields among `keys`; others are dropped. */
function strings(row: JsonObject, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

export function parseTool(value: unknown): McpTool {
  const row = object(value, 'a tool');
  const name = required(row, 'name', MAX_NAME, 'a tool');
  const schema = isJsonObject(row.inputSchema) ? row.inputSchema : {};
  const annotations = isJsonObject(row.annotations) ? row.annotations : undefined;
  return {
    name,
    ...strings(row, ['title', 'description']),
    inputSchema: {
      ...schema,
      type: 'object',
      ...(schema.properties === undefined ? { properties: {} } : {}),
    },
    ...(isJsonObject(row.outputSchema) ? { outputSchema: row.outputSchema } : {}),
    ...(annotations === undefined
      ? {}
      : {
          annotations: Object.fromEntries(
            Object.entries(annotations).filter(([k, v]) =>
              k === 'title' ? typeof v === 'string' : typeof v === 'boolean',
            ),
          ),
        }),
  };
}

export function parseResource(value: unknown): McpResource {
  const row = object(value, 'a resource');
  const size = row.size;
  return {
    uri: required(row, 'uri', MAX_URI, 'a resource'),
    name: required(row, 'name', MAX_NAME, 'a resource'),
    ...strings(row, ['title', 'description', 'mimeType']),
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
  };
}

export function parseResourceTemplate(value: unknown): McpResourceTemplate {
  const row = object(value, 'a resource template');
  return {
    uriTemplate: required(row, 'uriTemplate', MAX_URI, 'a resource template'),
    name: required(row, 'name', MAX_NAME, 'a resource template'),
    ...strings(row, ['title', 'description', 'mimeType']),
  };
}

/** The contents of a read resource. Refuses more than `maxBytes` in all. */
export function parseResourceContents(value: unknown, maxBytes: number): McpResourceContents[] {
  const encoder = new TextEncoder();
  const out: McpResourceContents[] = [];
  let bytes = 0;
  for (const item of Array.isArray(value) ? value : []) {
    const row = object(item, 'resource contents');
    const uri = required(row, 'uri', MAX_URI, 'resource contents');
    const mime = strings(row, ['mimeType']);
    if (typeof row.text === 'string') {
      bytes += encoder.encode(row.text).length;
      out.push({ type: 'text', uri, ...mime, text: row.text });
    } else {
      const blob = row.blob;
      const digits = typeof blob === 'string' ? BASE64.exec(blob)?.[1]?.length : undefined;
      if (
        typeof blob !== 'string' ||
        digits === undefined ||
        digits % 4 === 1 ||
        (digits !== blob.length && blob.length % 4 !== 0)
      ) {
        throw new McpProtocolError(
          'the server sent resource contents without text or base64 data.',
        );
      }
      bytes += Math.floor((digits * 3) / 4);
      out.push({ type: 'blob', uri, ...mime, blob });
    }
    if (bytes > maxBytes)
      throw new McpProtocolError(`the resource is larger than ${maxBytes} bytes.`);
  }
  return out;
}

export function parsePrompt(value: unknown): McpPrompt {
  const row = object(value, 'a prompt');
  const args = Array.isArray(row.arguments) ? row.arguments : undefined;
  return {
    name: required(row, 'name', MAX_NAME, 'a prompt'),
    ...strings(row, ['title', 'description']),
    ...(args === undefined
      ? {}
      : {
          arguments: args.map((arg): McpPromptArgument => {
            const a = object(arg, 'a prompt argument');
            return {
              name: required(a, 'name', MAX_NAME, 'a prompt argument'),
              ...strings(a, ['description']),
              ...(typeof a.required === 'boolean' ? { required: a.required } : {}),
            };
          }),
        }),
  };
}

/** A filled-in prompt. Refuses more than `maxMessages` messages. */
export function parsePromptResult(value: JsonObject, maxMessages: number): GetPromptResult {
  const list = Array.isArray(value.messages) ? value.messages : [];
  if (list.length > maxMessages)
    throw new McpProtocolError(`the prompt has more than ${maxMessages} messages.`);
  return {
    ...strings(value, ['description']),
    messages: list.map((item) => {
      const row = object(item, 'a prompt message');
      if (row.role !== 'user' && row.role !== 'assistant')
        throw new McpProtocolError('the server sent a prompt message with an unknown role.');
      const content = object(row.content, 'prompt message content');
      if (typeof content.type !== 'string')
        throw new McpProtocolError('the server sent prompt message content without a type.');
      return { role: row.role, content: content as unknown as McpContent };
    }),
  };
}
