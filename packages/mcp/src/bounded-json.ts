import { McpProtocolError } from './errors/mcp-protocol-error.ts';

/** Stop serialization on oversized leaves or collections before building the complete string. */
export function stringifyBounded(value: object, maxBytes: number): string {
  let minimum = 0;
  const oversized = Symbol();
  let text: string;
  try {
    text = JSON.stringify(value, function (this: unknown, key: string, item: unknown) {
      if (!Array.isArray(this)) minimum += key.length;
      minimum += typeof item === 'string' ? item.length + 2 : 1;
      if (minimum > maxBytes || (Array.isArray(item) && item.length > maxBytes)) throw oversized;
      return item;
    });
  } catch (cause) {
    if (cause === oversized) throw new McpProtocolError('the message is too large.');
    throw new McpProtocolError('the message could not be serialized.', { cause });
  }
  if (typeof text !== 'string') throw new McpProtocolError('the message could not be serialized.');
  if (
    text.length > maxBytes ||
    (text.length * 3 > maxBytes && new TextEncoder().encode(text).byteLength > maxBytes)
  )
    throw new McpProtocolError('the message is too large.');
  return text;
}
