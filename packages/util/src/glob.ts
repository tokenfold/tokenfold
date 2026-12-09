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
  readonly #tokens: (string | RegExp)[];

  constructor(pattern: string, options: GlobOptions = {}) {
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new TypeError('A glob pattern must be a non-empty string.');
    }
    if (pattern.length > MAX_PATTERN_LENGTH) {
      throw new RangeError(`A glob pattern must be at most ${MAX_PATTERN_LENGTH} characters.`);
    }
    this.pattern = pattern;
    this.#tokens = Array.from(pattern.matchAll(/\*+|[\s\S]/gu), ([char]) => {
      if (char.startsWith('*')) return char.length > 1 ? '**' : '*';
      if (!options.ignoreCase || char === '?') return char;
      return new RegExp(`\\u{${char.codePointAt(0)!.toString(16)}}`, 'iu');
    });
  }

  /** True when the whole value matches the pattern. */
  matches(value: string): boolean {
    const tokens = this.#tokens;
    // matched[i] records whether the first i tokens match the input consumed so far.
    // Carry the previous row's diagonal so every input character needs only one row.
    const matched = new Uint8Array(tokens.length + 1);
    matched[0] = 1;
    if (tokens[0] === '*' || tokens[0] === '**') matched[1] = 1;
    for (const char of value) {
      let previous = matched[0]!;
      matched[0] = 0;
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!;
        const before = matched[i + 1]!;
        if (token === '*' || token === '**') {
          matched[i + 1] = matched[i]! || (token === '**' || char !== '/' ? before : 0);
        } else if (previous) {
          const accepts =
            token instanceof RegExp
              ? token.test(char)
              : token === char || (token === '?' && char !== '/');
          matched[i + 1] = accepts ? 1 : 0;
        } else matched[i + 1] = 0;
        previous = before;
      }
      if (!matched.includes(1)) return false;
    }
    return matched[tokens.length] === 1;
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
