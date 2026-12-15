// Checks of what a server lists or returns. Each narrows `unknown` at the trust boundary and
// throws `McpProtocolError` for an entry it cannot use.

import { isJsonObject, type JsonObject } from '@tokenfold/util';
import { McpProtocolError } from './errors/mcp-protocol-error.ts';
import type {
  CallToolResult,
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

function object(value: unknown): JsonObject {
  if (!isJsonObject(value)) throw new McpProtocolError('the server sent a non-object entry.');
  return value;
}

function invalidField(field: string): never {
  throw new McpProtocolError(`the server sent an entry without a valid ${field}.`);
}

export function requiredList(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) return invalidField(field);
  return value;
}

function required(row: JsonObject, key: string, max: number): string {
  const value = row[key];
  if (typeof value !== 'string' || value === '' || value.length > max) return invalidField(key);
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
  const row = object(value);
  const name = required(row, 'name', MAX_NAME);
  const schema = row.inputSchema;
  if (
    !isJsonObject(schema) ||
    (schema.type !== undefined && schema.type !== 'object') ||
    (schema.properties !== undefined && !isJsonObject(schema.properties))
  )
    return invalidField('inputSchema');
  if (row.outputSchema !== undefined && !isJsonObject(row.outputSchema))
    return invalidField('outputSchema');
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

function resourceFields(row: JsonObject): {
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
} {
  return {
    name: required(row, 'name', MAX_NAME),
    ...strings(row, ['title', 'description', 'mimeType']),
  };
}

export function parseResource(value: unknown): McpResource {
  const row = object(value);
  const size = row.size;
  return {
    uri: required(row, 'uri', MAX_URI),
    ...resourceFields(row),
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
  };
}

export function parseResourceTemplate(value: unknown): McpResourceTemplate {
  const row = object(value);
  return {
    uriTemplate: required(row, 'uriTemplate', MAX_URI),
    ...resourceFields(row),
  };
}

/** The contents of a read resource. Refuses more than `maxBytes` in all. */
export function parseResourceContents(value: unknown, maxBytes: number): McpResourceContents[] {
  const encoder = new TextEncoder();
  let bytes = 0;
  const count = (size: number): void => {
    bytes += size;
    if (bytes > maxBytes)
      throw new McpProtocolError(`the resource is larger than ${maxBytes} bytes.`);
  };
  return requiredList(value, 'contents').map((item): McpResourceContents => {
    const row = object(item);
    const uri = required(row, 'uri', MAX_URI);
    const mime = strings(row, ['mimeType']);
    if (typeof row.text === 'string') {
      count(row.text.length > maxBytes - bytes ? row.text.length : encoder.encode(row.text).length);
      return { type: 'text', uri, ...mime, text: row.text };
    }

    const blob = row.blob;
    const digits = typeof blob === 'string' ? BASE64.exec(blob)?.[1]?.length : undefined;
    if (
      typeof blob !== 'string' ||
      digits === undefined ||
      digits % 4 === 1 ||
      (digits !== blob.length && blob.length % 4 !== 0)
    ) {
      throw new McpProtocolError('the server sent resource contents without text or base64 data.');
    }
    count(Math.floor((digits * 3) / 4));
    return { type: 'blob', uri, ...mime, blob };
  });
}

export function parsePrompt(value: unknown): McpPrompt {
  const row = object(value);
  const args = Array.isArray(row.arguments) ? row.arguments : undefined;
  return {
    name: required(row, 'name', MAX_NAME),
    ...strings(row, ['title', 'description']),
    ...(args === undefined
      ? {}
      : {
          arguments: args.map((arg): McpPromptArgument => {
            const a = object(arg);
            return {
              name: required(a, 'name', MAX_NAME),
              ...strings(a, ['description']),
              ...(typeof a.required === 'boolean' ? { required: a.required } : {}),
            };
          }),
        }),
  };
}

/** A filled-in prompt. Refuses more than `maxMessages` messages. */
export function parsePromptResult(value: JsonObject, maxMessages: number): GetPromptResult {
  const list = requiredList(value.messages, 'messages');
  if (list.length > maxMessages)
    throw new McpProtocolError(`the prompt has more than ${maxMessages} messages.`);
  return {
    ...strings(value, ['description']),
    messages: list.map((item) => {
      const row = object(item);
      if (row.role !== 'user' && row.role !== 'assistant')
        throw new McpProtocolError('the server sent a prompt message with an unknown role.');
      return { role: row.role, content: parseContent(row.content) };
    }),
  };
}

function parseContent(item: unknown): McpContent {
  const block = object(item);
  const type = block.type;
  if (typeof type !== 'string' || !type) return invalidField('content.type');
  if (type === 'text' && typeof block.text !== 'string') return invalidField('content.text');
  if (
    (type === 'image' || type === 'audio') &&
    (typeof block.data !== 'string' || typeof block.mimeType !== 'string')
  )
    return invalidField('media content');
  if (type === 'resource' && !isJsonObject(block.resource)) return invalidField('content.resource');
  if (type === 'resource_link' && typeof block.uri !== 'string') return invalidField('content.uri');
  return { ...block, type };
}

export function parseToolResult(result: JsonObject): CallToolResult {
  const content = requiredList(result.content, 'content').map(parseContent);
  const { isError, structuredContent } = result;
  if (isError !== undefined && typeof isError !== 'boolean') return invalidField('isError');
  if (structuredContent !== undefined && !isJsonObject(structuredContent))
    return invalidField('structuredContent');
  return {
    content,
    ...(isError === true ? { isError } : {}),
    ...(structuredContent === undefined ? {} : { structuredContent }),
  };
}
