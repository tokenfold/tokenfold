import { requireInteger } from '@tokenfold/util';

/** One piece of a glob segment. */
type Token =
  | { readonly t: 'char'; readonly c: string }
  | { readonly t: 'any' }
  | { readonly t: 'star' }
  | { readonly t: 'class'; readonly negated: boolean; readonly items: readonly [string, string][] };

/** A path segment as a list of tokens, or `**` (any number of segments). */
type Segment = readonly Token[] | 'globstar';

interface Rule {
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly segments: readonly Segment[];
}

export interface GitignoreOptions {
  /** Most patterns. Defaults to 500. */
  readonly maxPatterns?: number;
  /** Longest pattern, in characters. Defaults to 1,024. */
  readonly maxPatternChars?: number;
}

/**
 * The common subset of `.gitignore`: comments, blank lines, `!` negation, a trailing `/` for
 * directories, anchoring by a leading or middle `/`, `*`, `?`, `**` and character classes. As in
 * git, the last matching pattern wins, and a file inside an ignored directory stays ignored.
 * Escaped trailing spaces are not supported. Matching uses no regular expressions, so its time is
 * bounded by the pattern and path lengths. Too many or too long patterns throw `RangeError`.
 */
export class GitignoreMatcher {
  readonly #rules: readonly Rule[];

  constructor(text: string, options: GitignoreOptions = {}) {
    if (typeof text !== 'string') throw new TypeError('text must be a string.');
    const maxPatterns = requireInteger(options.maxPatterns ?? 500, 'maxPatterns', { min: 1 });
    const maxChars = requireInteger(options.maxPatternChars ?? 1024, 'maxPatternChars', {
      min: 1,
    });
    const rules: Rule[] = [];
    for (const raw of text.split('\n')) {
      let line = (raw.endsWith('\r') ? raw.slice(0, -1) : raw).replace(/ +$/, '');
      if (line === '' || line.startsWith('#')) continue;
      if (line.length > maxChars)
        throw new RangeError(`A .gitignore pattern is longer than ${maxChars} characters.`);
      if (rules.length >= maxPatterns)
        throw new RangeError(`A .gitignore has more than ${maxPatterns} patterns.`);
      const negated = line.startsWith('!');
      if (negated) line = line.slice(1);
      else if (line.startsWith('\\!') || line.startsWith('\\#')) line = line.slice(1);
      const dirOnly = line.endsWith('/');
      if (dirOnly) line = line.slice(0, -1);
      const anchored = line.includes('/');
      const segments: Segment[] = line
        .split('/')
        .filter((part) => part !== '')
        .map((part) => (part === '**' ? 'globstar' : tokenize(part)));
      if (segments.length === 0) continue;
      if (!anchored) segments.unshift('globstar');
      // A trailing `**` matches what is inside a directory, not the directory itself.
      if (segments.length > 1 && segments.at(-1) === 'globstar')
        segments.splice(-1, 1, [{ t: 'star' }], 'globstar');
      rules.push({ negated, dirOnly, segments });
    }
    this.#rules = rules;
  }

  /** Whether a `/`-separated file path, relative to the `.gitignore`, is ignored. */
  ignores(path: string): boolean {
    const parts = path.split('/').filter((p) => p !== '');
    for (let i = 1; i < parts.length; i++) {
      if (this.#decide(parts.slice(0, i), true)) return true;
    }
    return this.#decide(parts, false);
  }

  /** Last match wins; a rule is only tried when it would change the answer. */
  #decide(parts: readonly string[], isDir: boolean): boolean {
    let ignored = false;
    for (const rule of this.#rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.negated === ignored && matchPath(rule.segments, parts)) ignored = !rule.negated;
    }
    return ignored;
  }
}

function tokenize(glob: string): Token[] {
  const tokens: Token[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '\\' && i + 1 < glob.length) tokens.push({ t: 'char', c: glob[++i]! });
    else if (c === '*') {
      if (tokens.at(-1)?.t !== 'star') tokens.push({ t: 'star' });
    } else if (c === '?') tokens.push({ t: 'any' });
    else if (c === '[') {
      const parsed = parseClass(glob, i);
      if (parsed === undefined) tokens.push({ t: 'char', c });
      else {
        tokens.push(parsed.token);
        i = parsed.end;
      }
    } else tokens.push({ t: 'char', c });
  }
  return tokens;
}

/** A `[...]` class starting at `start`, or `undefined` when it is never closed. */
function parseClass(glob: string, start: number): { token: Token; end: number } | undefined {
  let i = start + 1;
  const negated = glob[i] === '!' || glob[i] === '^';
  if (negated) i++;
  const items: [string, string][] = [];
  for (let first = true; i < glob.length; first = false, i++) {
    let c = glob[i]!;
    if (c === ']' && !first) return { token: { t: 'class', negated, items }, end: i };
    if (c === '\\' && i + 1 < glob.length) c = glob[++i]!;
    if (glob[i + 1] === '-' && i + 2 < glob.length && glob[i + 2] !== ']') {
      i += 2;
      let hi = glob[i]!;
      if (hi === '\\' && i + 1 < glob.length) hi = glob[++i]!;
      items.push([c, hi]);
    } else items.push([c, c]);
  }
  return undefined;
}

function matchToken(token: Token, c: string): boolean {
  if (token.t === 'any') return true;
  if (token.t === 'char') return token.c === c;
  if (token.t === 'class')
    return token.items.some(([lo, hi]) => c >= lo && c <= hi) !== token.negated;
  return false;
}

/**
 * Wildcard matching that backtracks only to the last `*` (or, for `matchPath`, the last `**`),
 * so it takes at most pattern length × text length steps.
 */
function matchSegment(tokens: readonly Token[], text: string): boolean {
  let t = 0;
  let s = 0;
  let star = -1;
  let mark = 0;
  while (s < text.length) {
    const token = tokens[t];
    if (token !== undefined && token.t !== 'star' && matchToken(token, text[s]!)) {
      t++;
      s++;
    } else if (token?.t === 'star') {
      star = t++;
      mark = s;
    } else if (star >= 0) {
      t = star + 1;
      s = ++mark;
    } else return false;
  }
  while (tokens[t]?.t === 'star') t++;
  return t === tokens.length;
}

function matchPath(segments: readonly Segment[], parts: readonly string[]): boolean {
  let g = 0;
  let p = 0;
  let star = -1;
  let mark = 0;
  while (p < parts.length) {
    const segment = segments[g];
    if (segment !== undefined && segment !== 'globstar' && matchSegment(segment, parts[p]!)) {
      g++;
      p++;
    } else if (segment === 'globstar') {
      star = g++;
      mark = p;
    } else if (star >= 0) {
      g = star + 1;
      p = ++mark;
    } else return false;
  }
  while (segments[g] === 'globstar') g++;
  return g === segments.length;
}
