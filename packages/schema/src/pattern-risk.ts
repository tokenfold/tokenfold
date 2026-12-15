// A conservative screen for regular expressions that can backtrack exponentially. It parses the
// pattern into terms and refuses backreferences, and any repeated group whose branches can be split
// more than one way: a branch is safe only when it has a required literal character that nothing
// repeated inside the group can match, so each repetition is anchored by that separator.

interface Term {
  readonly kind: 'char' | 'class' | 'group' | 'assert' | 'backref';
  /** The term's source without its quantifier. */
  readonly text: string;
  /** For a `char`, the character it matches. */
  readonly char?: string;
  /** For a `group` or a lookaround `assert`, its branches. */
  readonly body?: Branches;
  min: number;
  max: number;
}

type Branches = Term[][];

/** Thrown inside the parser; the pattern is then left to the regular expression engine. */
const UNPARSED: unique symbol = Symbol('unparsed');

const CLASS_ESCAPES = 'dDwWsS';
const LETTER_ESCAPES = 'tnrfv0';

/**
 * Why a pattern is unsafe to run on untrusted input, or `undefined` when it passes the screen. The
 * screen is a heuristic: it refuses the shapes behind most catastrophic backtracking (nested
 * quantifiers without a separator, and backreferences), not every slow pattern.
 */
export function patternRisk(source: string, flags: string): string | undefined {
  let branches: Branches;
  try {
    branches = new Parser(source).parse();
  } catch (error) {
    if (error === UNPARSED) return 'it could not be analyzed';
    throw error;
  }
  return riskIn(branches, flags);
}

function riskIn(branches: Branches, flags: string): string | undefined {
  for (const terms of branches) {
    for (const term of terms) {
      if (term.kind === 'backref') return 'it uses a backreference';
      if (term.body === undefined) continue;
      const inner = riskIn(term.body, flags);
      if (inner !== undefined) return inner;
      if (term.kind === 'group' && term.max > 1 && ambiguous(term.body, flags))
        return 'it repeats a group that contains a quantifier without a separating literal';
    }
  }
  return undefined;
}

/** Whether a repeated group's body can match one input in more than one way per repetition. */
function ambiguous(body: Branches, flags: string): boolean {
  const leaves: string[] = [];
  collectVariable(body, false, leaves);
  if (leaves.length === 0) return false;
  const tests = leaves.map((text) => {
    try {
      return new RegExp(`^(?:${text})$`, flags);
    } catch {
      return undefined;
    }
  });
  const matchedByLeaf = (c: string): boolean => tests.some((re) => re === undefined || re.test(c));
  return !body.every((terms) =>
    terms.some(
      (t) =>
        t.kind === 'char' &&
        t.min >= 1 &&
        t.max === 1 &&
        t.char !== undefined &&
        !matchedByLeaf(t.char),
    ),
  );
}

/** Characters and classes that can match a varying number of times inside a body. */
function collectVariable(body: Branches, repeated: boolean, out: string[]): void {
  for (const terms of body) {
    for (const term of terms) {
      if (term.kind === 'assert' || term.kind === 'backref') continue;
      const variable = repeated || term.min !== term.max;
      if (term.kind === 'group') collectVariable(term.body ?? [], variable, out);
      else if (variable) out.push(term.text);
    }
  }
}

class Parser {
  readonly #s: string;
  #i = 0;

  constructor(source: string) {
    this.#s = source;
  }

  parse(): Branches {
    const branches = this.#branches();
    if (this.#i !== this.#s.length) throw UNPARSED;
    return branches;
  }

  #branches(): Branches {
    const branches: Branches = [[]];
    while (this.#i < this.#s.length) {
      const c = this.#s[this.#i]!;
      if (c === ')') break;
      if (c === '|') {
        this.#i++;
        branches.push([]);
        continue;
      }
      const term = this.#atom();
      this.#quantifier(term);
      branches.at(-1)!.push(term);
    }
    return branches;
  }

  #atom(): Term {
    const s = this.#s;
    const start = this.#i;
    const c = s[this.#i]!;
    const make = (kind: Term['kind'], extra: Partial<Term> = {}): Term => ({
      kind,
      text: s.slice(start, this.#i),
      min: 1,
      max: 1,
      ...extra,
    });
    if (c === '(') {
      this.#i++;
      let kind: Term['kind'] = 'group';
      if (s[this.#i] === '?') {
        const rest = s.slice(this.#i);
        const named = /^\?<(?![=!])[^>]*>/.exec(rest);
        if (/^\?(?:=|!|<=|<!)/.test(rest)) {
          kind = 'assert';
          this.#i += rest[1] === '<' ? 3 : 2;
        } else if (named) this.#i += named[0].length;
        else {
          const modifiers = /^\?[a-zA-Z-]*:/.exec(rest);
          if (!modifiers) throw UNPARSED;
          this.#i += modifiers[0].length;
        }
      }
      const body = this.#branches();
      if (s[this.#i] !== ')') throw UNPARSED;
      this.#i++;
      return make(kind, { body });
    }
    if (c === '[') {
      this.#i++;
      if (s[this.#i] === '^') this.#i++;
      while (this.#i < s.length && s[this.#i] !== ']') this.#i += s[this.#i] === '\\' ? 2 : 1;
      if (this.#i >= s.length) throw UNPARSED;
      this.#i++;
      return make('class');
    }
    if (c === '\\') {
      const e = s[this.#i + 1];
      if (e === undefined) throw UNPARSED;
      this.#i += 2;
      if (e >= '1' && e <= '9') {
        while (/\d/.test(s[this.#i] ?? '')) this.#i++;
        return make('backref');
      }
      if (e === 'k' && s[this.#i] === '<') {
        const end = s.indexOf('>', this.#i);
        if (end < 0) throw UNPARSED;
        this.#i = end + 1;
        return make('backref');
      }
      if (e === 'b' || e === 'B') return make('assert');
      if ((e === 'p' || e === 'P') && s[this.#i] === '{') {
        const end = s.indexOf('}', this.#i);
        if (end < 0) throw UNPARSED;
        this.#i = end + 1;
        return make('class');
      }
      if (e === 'x') this.#i += 2;
      else if (e === 'u') {
        const braced = /^\{[0-9A-Fa-f]+\}/.exec(s.slice(this.#i));
        this.#i += braced ? braced[0].length : 4;
      } else if (e === 'c') this.#i += 1;
      if (e === 'x' || e === 'u' || e === 'c' || CLASS_ESCAPES.includes(e)) return make('class');
      if (LETTER_ESCAPES.includes(e) || /[A-Za-z0-9]/.test(e)) return make('class');
      return make('char', { char: e });
    }
    if (c === '^' || c === '$') {
      this.#i++;
      return make('assert');
    }
    if (c === '.') {
      this.#i++;
      return make('class');
    }
    const char = String.fromCodePoint(s.codePointAt(this.#i)!);
    this.#i += char.length;
    if (char === '*' || char === '+' || char === '?') throw UNPARSED;
    return make('char', { char });
  }

  #quantifier(term: Term): void {
    const s = this.#s;
    const c = s[this.#i];
    let min: number;
    let max: number;
    if (c === '*') [min, max] = [0, Number.POSITIVE_INFINITY];
    else if (c === '+') [min, max] = [1, Number.POSITIVE_INFINITY];
    else if (c === '?') [min, max] = [0, 1];
    else if (c === '{') {
      const braces = /^\{(\d+)(?:(,)(\d*))?\}/.exec(s.slice(this.#i));
      if (!braces) return;
      min = Number(braces[1]);
      max =
        braces[2] === undefined
          ? min
          : braces[3] === ''
            ? Number.POSITIVE_INFINITY
            : Number(braces[3]);
      this.#i += braces[0].length - 1;
    } else return;
    this.#i++;
    if (s[this.#i] === '?') this.#i++;
    term.min = min;
    term.max = max;
  }
}
