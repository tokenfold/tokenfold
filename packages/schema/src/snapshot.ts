import { SchemaError } from './errors.ts';

/** Copies JSON data while charging keys, values and punctuation against a single budget. */
export function snapshot<T>(input: T, limit: number): T {
  let remaining = limit;
  const ancestors = new Set<object>();
  const encoder = new TextEncoder();
  function spend(bytes: number): void {
    remaining -= bytes;
    if (remaining < 0) throw new SchemaError('The schema exceeds maxSchemaBytes');
  }
  function string(value: string): void {
    // Each UTF-16 code unit costs at least one byte, even before escaping.
    spend(value.length + 2);
    spend(encoder.encode(JSON.stringify(value)).length - value.length - 2);
  }
  function copy(value: unknown): unknown {
    if (typeof value === 'string') {
      string(value);
      return value;
    }
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) {
      spend(JSON.stringify(value).length);
      return value;
    }
    if (typeof value !== 'object' || ancestors.has(value))
      throw new SchemaError('The schema must contain JSON data');
    ancestors.add(value);
    spend(2);
    if (Array.isArray(value)) {
      const length = value.length;
      spend(Math.max(0, length - 1));
      const array: unknown[] = [];
      for (let index = 0; index < length; index++) array.push(copy(value[index]));
      ancestors.delete(value);
      return array;
    }
    if (Object.prototype.toString.call(value) !== '[object Object]')
      throw new SchemaError('The schema must contain JSON data');
    const record = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    let first = true;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      spend(first ? 1 : 2);
      first = false;
      string(key);
      Object.defineProperty(result, key, {
        value: copy(record[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    ancestors.delete(value);
    return result;
  }

  try {
    return copy(input) as T;
  } catch (cause) {
    if (cause instanceof SchemaError) throw cause;
    throw new SchemaError('The schema could not be copied', '', { cause });
  }
}
