import { SchemaError } from './errors.ts';

/**
 * Compiled `pattern` and `patternProperties` regular expressions, shared by source within one
 * `SchemaCompiler`: tool schemas repeat a few patterns many times. Bounded: past `maxEntries` the
 * oldest entry is evicted (schemas compiled earlier keep their own reference).
 */
export class RegexCache {
  readonly maxEntries: number;
  readonly #entries = new Map<string, RegExp>();

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries;
  }

  /**
   * The regular expression for a pattern source. Patterns are ECMAScript expressions with the `u`
   * flag; a source that is invalid with it (older schemas escape characters `u` rejects) compiles
   * without it. Throws `SchemaError` when neither works.
   */
  get(source: string): RegExp {
    const hit = this.#entries.get(source);
    if (hit !== undefined) return hit;
    let re: RegExp;
    try {
      re = new RegExp(source, 'u');
    } catch {
      try {
        re = new RegExp(source);
      } catch (cause) {
        throw new SchemaError(`Invalid pattern ${JSON.stringify(source)}`, '', { cause });
      }
    }
    if (this.#entries.size >= this.maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(source, re);
    return re;
  }

  get size(): number {
    return this.#entries.size;
  }
}
