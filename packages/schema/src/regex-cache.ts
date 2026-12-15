import { BoundedPattern } from './bounded-pattern.ts';
import { SchemaError } from './errors.ts';
import { patternRisk } from './pattern-risk.ts';

export interface RegexCacheOptions {
  /** Most entries kept. */
  readonly maxEntries: number;
  /** Longest pattern source accepted, in code units. */
  readonly maxPatternLength: number;
  /** Longest string a pattern is run on, in code units; longer strings do not match. */
  readonly maxInputLength: number;
  /** Refuse patterns with nested quantifiers or backreferences. */
  readonly untrusted: boolean;
}

/**
 * Compiled `pattern` and `patternProperties` regular expressions, shared by source within one
 * `SchemaCompiler`: tool schemas repeat a few patterns many times. Bounded: past `maxEntries` the
 * oldest entry is evicted (schemas compiled earlier keep their own reference).
 */
export class RegexCache {
  readonly maxEntries: number;
  readonly #options: RegexCacheOptions;
  readonly #entries = new Map<string, BoundedPattern>();

  constructor(options: RegexCacheOptions) {
    this.maxEntries = options.maxEntries;
    this.#options = options;
  }

  /**
   * The pattern for a source. Patterns are ECMAScript expressions with the `u` flag; a source that
   * is invalid with it (older schemas escape characters `u` rejects) compiles without it. Throws
   * `SchemaError` when neither works, when the source is too long, or, for untrusted patterns,
   * when it fails the backtracking screen.
   */
  get(source: string): BoundedPattern {
    const hit = this.#entries.get(source);
    if (hit !== undefined) return hit;
    if (source.length > this.#options.maxPatternLength) {
      throw new SchemaError(
        `The pattern is longer than ${this.#options.maxPatternLength} characters`,
      );
    }
    let re: RegExp;
    try {
      re = new RegExp(source, 'u');
    } catch {
      try {
        re = new RegExp(source);
      } catch {
        // Native regexp diagnostics include the pattern. Keep only the failure category.
        throw new SchemaError('Invalid pattern', '', { cause: 'invalid_regexp' });
      }
    }
    if (this.#options.untrusted) {
      const risk = patternRisk(source, re.flags);
      if (risk !== undefined) {
        throw new SchemaError(
          `The pattern is refused because ${risk}; set untrustedPatterns: false to allow it`,
        );
      }
    }
    const pattern = new BoundedPattern(re, this.#options.maxInputLength);
    if (this.#entries.size >= this.maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(source, pattern);
    return pattern;
  }

  get size(): number {
    return this.#entries.size;
  }
}
