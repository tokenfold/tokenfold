import { TokenfoldError } from './error.ts';
import { requireInteger } from './options.ts';

/** Any value that survives a JSON round trip unchanged. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A JSON object. */
export type JsonObject = { [key: string]: Json };

/**
 * Serializes a JSON value in canonical form (RFC 8785, the JSON Canonicalization Scheme): object
 * keys sorted by UTF-16 code units, no whitespace, numbers and strings in ECMAScript form. Two
 * equal values always produce the same string, so the output is safe to hash or sign.
 *
 * Throws `invalid_json` for unsupported values, cycles, excessive depth, or unreadable
 * properties. The byte budget counts the UTF-8 encoding, including JSON punctuation.
 */
export function canonicalJson(
  value: Json,
  options: { maxBytes?: number; maxDepth?: number } = {},
): string {
  return serialize(value, options, true);
}

/** Makes a detached copy while applying the canonical JSON byte and depth budgets. */
export function copyJson<T extends Json>(
  value: T,
  options: { maxBytes?: number; maxDepth?: number } = {},
): T {
  return JSON.parse(serialize(value, options, false)) as T;
}

function serialize(
  value: Json,
  options: { maxBytes?: number; maxDepth?: number },
  canonical: boolean,
): string {
  const maxDepth = requireInteger(options.maxDepth ?? 256, 'maxDepth');
  let remaining = requireInteger(options.maxBytes ?? 16 * 1024 * 1024, 'maxBytes');
  const seen = new Set<object>();
  const tooLarge = (): never => {
    throw new TokenfoldError('json_too_large', 'The canonical JSON exceeds its byte limit.');
  };
  const spend = (bytes: number): void => {
    if (bytes > remaining) tooLarge();
    remaining -= bytes;
  };
  const quote = (text: string): string => {
    spend(2);
    if (text.length > remaining) tooLarge();
    for (const char of text) spend(quotedCharBytes(char));
    return JSON.stringify(text);
  };
  const write = (item: unknown, depth: number): string => {
    if (typeof item === 'string') return quote(item);
    if (item === null || typeof item === 'boolean' || typeof item === 'number') {
      if (typeof item === 'number' && !Number.isFinite(item)) throw invalid('a non-finite number');
      const text = JSON.stringify(item);
      spend(text.length);
      return !canonical && Object.is(item, -0) ? '-0' : text;
    }
    if (typeof item !== 'object') throw invalid(`a ${typeof item}`);
    if (depth >= maxDepth) throw invalid(`nesting deeper than ${maxDepth} levels`);
    if (seen.has(item)) throw invalid('a cycle');
    seen.add(item);
    spend(2);
    const parts: string[] = [];
    if (read(() => Array.isArray(item))) {
      const array = item as unknown[];
      const length = read(() => array.length);
      if (!Number.isSafeInteger(length) || length < 0) throw invalid('an invalid array length');
      if (length * 2 - 1 > remaining) tooLarge();
      spend(Math.max(0, length - 1));
      for (let i = 0; i < length; i++) {
        parts.push(
          write(
            read(() => (Object.hasOwn(array, i) ? array[i] : undefined)),
            depth + 1,
          ),
        );
      }
      seen.delete(item);
      return `[${parts.join(',')}]`;
    }
    const prototype = read(() => Object.getPrototypeOf(item));
    if (prototype !== Object.prototype && prototype !== null)
      throw invalid('an object that is not a plain object');
    const record = item as Record<string, unknown>;
    const keys = read(() => {
      const result: string[] = [];
      let minimum = 0;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        minimum += key.length + 4 + (result.length === 0 ? 0 : 1);
        if (minimum > remaining) return undefined;
        result.push(key);
      }
      return result;
    });
    if (keys === undefined) return tooLarge();
    spend(keys.length + Math.max(0, keys.length - 1));
    if (canonical) keys.sort();
    for (const key of keys) {
      parts.push(
        `${quote(key)}:${write(
          read(() => record[key]),
          depth + 1,
        )}`,
      );
    }
    seen.delete(item);
    return `{${parts.join(',')}}`;
  };
  return write(value, 0);
}

/** UTF-8 bytes after JSON string escaping, for a single Unicode code point. */
function quotedCharBytes(char: string): number {
  const code = char.codePointAt(0)!;
  if (code < 32) return '\b\t\n\f\r'.includes(char) ? 2 : 6;
  if (char === '"' || char === '\\') return 2;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code >= 0xd800 && code <= 0xdfff) return 6;
  return code <= 0xffff ? 3 : 4;
}

function read<T>(operation: () => T): T {
  try {
    return operation();
  } catch (cause) {
    throw new TokenfoldError('invalid_json', 'The JSON value could not be read.', { cause });
  }
}

function invalid(what: string): TokenfoldError {
  return new TokenfoldError('invalid_json', `Value is not valid JSON: it contains ${what}.`);
}

/** Narrows `unknown` to a plain JSON object (not an array, not null). */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
