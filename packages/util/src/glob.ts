import { TokenfoldError } from './error.ts';

const MAX_PATTERN_LENGTH = 1024;

export interface GlobOptions {
  /** Match letters without regard to case. Defaults to false. */
  ignoreCase?: boolean;
}

/**
 * A compiled glob pattern. Supports `*` (any run of characters except `/`), `**` (any run of
 * characters including `/`) and `?` (one character except `/`). Every other character matches
 * itself. There are no character classes or braces, so a pattern never needs escaping.
 */
export class Glob {
  readonly pattern: string;
  readonly #regex: RegExp;

  constructor(pattern: string, options: GlobOptions = {}) {
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new TypeError('A glob pattern must be a non-empty string.');
    }
    if (pattern.length > MAX_PATTERN_LENGTH) {
      throw new RangeError(`A glob pattern must be at most ${MAX_PATTERN_LENGTH} characters.`);
    }
    this.pattern = pattern;
    this.#regex = new RegExp(`^${toRegexSource(pattern)}$`, options.ignoreCase ? 'iu' : 'u');
  }

  /** True when the whole value matches the pattern. */
  matches(value: string): boolean {
    return this.#regex.test(value);
  }

  /** True when the pattern has no wildcards, so it can only match itself. */
  get literal(): boolean {
    return !/[*?]/.test(this.pattern);
  }
}

/** Matches one value against one pattern. Compile a `Glob` instead when matching many values. */
export function globMatch(pattern: string, value: string, options?: GlobOptions): boolean {
  return new Glob(pattern, options).matches(value);
}

function toRegexSource(pattern: string): string {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        source += '.*';
        i++;
        while (pattern[i + 1] === '*') i++;
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    }
  }
  if (source.length > MAX_PATTERN_LENGTH * 6) {
    throw new TokenfoldError('invalid_glob', 'The glob pattern is too complex.');
  }
  return source;
}
