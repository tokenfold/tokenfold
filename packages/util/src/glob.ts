const MAX_PATTERN_LENGTH = 1024;

export interface GlobOptions {
  /** Match letters without regard to case. Defaults to false. */
  ignoreCase?: boolean;
}

/** `**` followed by `/` at the start of a segment: zero or more whole directories. */
const DIRS = Symbol('dirs');

type Token = string | RegExp | typeof DIRS;

/**
 * A compiled glob pattern. Supports `*` (any run of characters except `/`), `**` (any run of
 * characters including `/`) and `?` (one character except `/`). A `**` that is a whole path
 * segment followed by `/` matches zero or more whole directories: `**` then `/.env` matches `.env`
 * and `a/b/.env`. Every other character matches itself. There are no character classes or
 * braces, so a pattern never needs escaping. Matching takes time linear in the value's length.
 */
export class Glob {
  readonly pattern: string;
  readonly #tokens: Token[];

  constructor(pattern: string, options: GlobOptions = {}) {
    if (typeof pattern !== 'string' || pattern.length === 0) {
      throw new TypeError('A glob pattern must be a non-empty string.');
    }
    if (pattern.length > MAX_PATTERN_LENGTH) {
      throw new RangeError(`A glob pattern must be at most ${MAX_PATTERN_LENGTH} characters.`);
    }
    this.pattern = pattern;
    const tokens: Token[] = [];
    for (const match of pattern.matchAll(/(?<=^|\/)\*{2,}\/|\*+|[\s\S]/gu)) {
      const char = match[0];
      if (char.endsWith('/') && char.length > 2) tokens.push(DIRS);
      else if (char.startsWith('*')) tokens.push(char.length > 1 ? '**' : '*');
      else if (!options.ignoreCase || char === '?') tokens.push(char);
      else tokens.push(new RegExp(`\\u{${char.codePointAt(0)!.toString(16)}}`, 'iu'));
    }
    this.#tokens = tokens;
  }

  /** True when the whole value matches the pattern. */
  matches(value: string): boolean {
    const tokens = this.#tokens;
    const n = tokens.length;
    // An NFA simulation: at[i] means the first i tokens match the input read so far; inner[i]
    // means a `**/` token at i has consumed part of a directory name and still needs its `/`.
    let at = new Uint8Array(n + 1);
    let next = new Uint8Array(n + 1);
    let inner = new Uint8Array(n);
    let nextInner = new Uint8Array(n);
    at[0] = 1;
    skipEmpty(tokens, at);
    for (const char of value) {
      next.fill(0);
      nextInner.fill(0);
      let alive = false;
      for (let i = 0; i < n; i++) {
        const token = tokens[i]!;
        if (token === DIRS) {
          if (at[i] || inner[i]) {
            nextInner[i] = 1;
            alive = true;
            if (char === '/') next[i + 1] = 1;
          }
        } else if (!at[i]) {
          // Nothing to advance from this state.
        } else if (token === '**' || (token === '*' && char !== '/')) {
          next[i] = 1;
          alive = true;
        } else if (
          token instanceof RegExp
            ? token.test(char)
            : token === char || (token === '?' && char !== '/')
        ) {
          next[i + 1] = 1;
          alive = true;
        }
      }
      if (!alive) return false;
      skipEmpty(tokens, next);
      [at, next] = [next, at];
      [inner, nextInner] = [nextInner, inner];
    }
    return at[n] === 1;
  }

  /** True when the pattern has no wildcards, so it can only match itself. */
  get literal(): boolean {
    return !/[*?]/.test(this.pattern);
  }
}

/** Follows the tokens that can match nothing: `*`, `**` and a directory `**` segment. */
function skipEmpty(tokens: readonly Token[], states: Uint8Array): void {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (states[i] && (token === '*' || token === '**' || token === DIRS)) states[i + 1] = 1;
  }
}

/** Matches one value against one pattern. Compile a `Glob` instead when matching many values. */
export function globMatch(pattern: string, value: string, options?: GlobOptions): boolean {
  return new Glob(pattern, options).matches(value);
}
