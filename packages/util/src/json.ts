import { TokenfoldError } from './error.ts';

/** Any value that survives a JSON round trip unchanged. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A JSON object. */
export type JsonObject = { [key: string]: Json };

const MAX_DEPTH = 256;

/**
 * Serializes a JSON value in canonical form (RFC 8785, the JSON Canonicalization Scheme): object
 * keys sorted by UTF-16 code units, no whitespace, numbers and strings in ECMAScript form. Two
 * equal values always produce the same string, so the output is safe to hash or sign.
 *
 * Throws `TokenfoldError` (`invalid_json`) for values JSON cannot represent: non-finite numbers,
 * `undefined`, functions, symbols, bigints, cycles, and nesting deeper than 256 levels.
 */
export function canonicalJson(value: Json): string {
  return write(value, 0, new Set());
}

function write(value: unknown, depth: number, seen: Set<object>): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw invalid('a non-finite number');
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw invalid(`a ${typeof value}`);
  }
  if (depth >= MAX_DEPTH) throw invalid(`nesting deeper than ${MAX_DEPTH} levels`);
  const object = value as object;
  if (seen.has(object)) throw invalid('a cycle');
  seen.add(object);
  try {
    const parts: string[] = [];
    if (Array.isArray(object)) {
      const length = object.length;
      for (let i = 0; i < length; i++) {
        const item: unknown = Object.hasOwn(object, i) ? object[i] : undefined;
        parts.push(write(item, depth + 1, seen));
      }
      return `[${parts.join(',')}]`;
    }
    const prototype = Object.getPrototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) {
      throw invalid('an object that is not a plain object');
    }
    const record = object as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      parts.push(`${JSON.stringify(key)}:${write(record[key], depth + 1, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(object);
  }
}

function invalid(what: string): TokenfoldError {
  return new TokenfoldError('invalid_json', `Value is not valid JSON: it contains ${what}.`);
}

/** Narrows `unknown` to a plain JSON object (not an array, not null). */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
