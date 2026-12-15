import { requireInteger } from '@tokenfold/util';
import type { Diagnostic, Frontmatter, FrontmatterValue } from './types.ts';
import { YamlProblem } from './yaml-problem.ts';

export interface FrontmatterLimits {
  /** Largest frontmatter block, in characters. Defaults to 64 KiB. */
  readonly maxChars?: number;
  /** Most keys. Defaults to 128. */
  readonly maxKeys?: number;
  /** Most items in one list or map. Defaults to 256. */
  readonly maxItems?: number;
}

export interface ParsedSkillMarkdown {
  readonly fields: Frontmatter;
  /** The text after the frontmatter, trimmed. */
  readonly body: string;
  readonly diagnostics: readonly Diagnostic[];
  /** Whether the text had a frontmatter block at all. */
  readonly hasFrontmatter: boolean;
}

const KEY = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** Keys that would reach or shadow `Object.prototype` machinery. Refused everywhere. */
const RESERVED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const BOOLEANS: Readonly<Record<string, boolean>> = {
  true: true,
  True: true,
  TRUE: true,
  false: false,
  False: false,
  FALSE: false,
};

interface Line {
  readonly number: number;
  readonly indent: number;
  readonly text: string;
}

/**
 * Reads and writes SKILL.md frontmatter: the small YAML subset skills use. Values are plain or
 * quoted strings, `true`/`false`, `|`/`>` block strings, flow (`[a, b]`) or block (`- a`) string
 * lists, and a one-level map of strings (`metadata:`). Anchors, aliases, tags, merge keys, flow maps,
 * deeper nesting and multiple documents are refused with a diagnostic rather than half-understood,
 * so a hostile file cannot expand or construct anything. Numbers and dates read as their text.
 */
export class FrontmatterParser {
  readonly maxChars: number;
  readonly maxKeys: number;
  readonly maxItems: number;

  constructor(limits: FrontmatterLimits = {}) {
    this.maxChars = requireInteger(limits.maxChars ?? 64 * 1024, 'maxChars', { min: 1 });
    this.maxKeys = requireInteger(limits.maxKeys ?? 128, 'maxKeys', { min: 1 });
    this.maxItems = requireInteger(limits.maxItems ?? 256, 'maxItems', { min: 1 });
  }

  parse(text: string): ParsedSkillMarkdown {
    const source = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const diagnostics: Diagnostic[] = [];
    if (!source.startsWith('---\n') && source.trimEnd() !== '---') {
      return { fields: {}, body: source.trim(), diagnostics, hasFrontmatter: false };
    }
    const lines = source.split('\n');
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!.trimEnd();
      if (line === '---') {
        end = i;
        break;
      }
      if (line === '...') {
        diagnostics.push(
          error('unsupported_yaml', 'A YAML document end marker is not supported.', i + 1),
        );
        end = i;
        break;
      }
    }
    if (end < 0) {
      diagnostics.push(error('unclosed_frontmatter', 'The frontmatter has no closing ---.', 1));
      return { fields: {}, body: '', diagnostics, hasFrontmatter: true };
    }
    const block = lines.slice(1, end);
    const body = lines
      .slice(end + 1)
      .join('\n')
      .trim();
    if (block.join('\n').length > this.maxChars) {
      diagnostics.push(
        error('frontmatter_too_large', `The frontmatter exceeds ${this.maxChars} characters.`, 1),
      );
      return { fields: {}, body, diagnostics, hasFrontmatter: true };
    }
    const fields = this.#fields(
      block.map((t, i) => ({ number: i + 2, indent: t.length - t.trimStart().length, text: t })),
      diagnostics,
    );
    return { fields, body, diagnostics, hasFrontmatter: true };
  }

  /**
   * SKILL.md text from fields and a body. Strings are written as JSON-escaped double-quoted
   * scalars (valid YAML), so `parse` reads back exactly the same fields.
   */
  compose(
    fields: { readonly name: string; readonly description: string } & Frontmatter,
    body: string,
  ): string {
    const out: string[] = ['---'];
    for (const [key, value] of Object.entries(fields)) {
      if (!validKey(key)) throw new TypeError(`Invalid frontmatter key: ${JSON.stringify(key)}.`);
      if (typeof value === 'string') out.push(`${key}: ${JSON.stringify(value)}`);
      else if (typeof value === 'boolean') out.push(`${key}: ${value}`);
      else if (Array.isArray(value)) {
        if (value.length === 0) continue;
        out.push(`${key}:`);
        for (const item of value as readonly string[]) out.push(`  - ${JSON.stringify(item)}`);
      } else {
        const entries = Object.entries(value);
        if (entries.length === 0) continue;
        out.push(`${key}:`);
        for (const [name, item] of entries) {
          if (!validKey(name))
            throw new TypeError(`Invalid frontmatter key: ${JSON.stringify(name)}.`);
          out.push(`  ${name}: ${JSON.stringify(item)}`);
        }
      }
    }
    out.push('---', '', body.trim(), '');
    return out.join('\n');
  }

  #fields(lines: readonly Line[], diagnostics: Diagnostic[]): Frontmatter {
    const fields: Record<string, FrontmatterValue> = {};
    let i = 0;
    const skipNested = (): void => {
      while (i < lines.length && (isBlank(lines[i]!) || lines[i]!.indent > 0)) i++;
    };
    while (i < lines.length) {
      const line = lines[i]!;
      i++;
      if (isBlank(line)) continue;
      if (line.indent > 0) {
        diagnostics.push(
          warning(
            'unexpected_indent',
            'An indented line outside a list or map was ignored.',
            line.number,
          ),
        );
        continue;
      }
      const colon = keyEnd(line.text);
      const key = colon < 0 ? '' : line.text.slice(0, colon).trim();
      if (colon < 0 || !KEY.test(key)) {
        diagnostics.push(error('invalid_line', 'Expected `key: value`.', line.number));
        skipNested();
        continue;
      }
      if (RESERVED_KEYS.has(key)) {
        diagnostics.push(error('reserved_key', `The key ${key} is reserved.`, line.number));
        skipNested();
        continue;
      }
      if (Object.hasOwn(fields, key)) {
        diagnostics.push(
          error('duplicate_key', `Duplicate key ${key}; the first value is kept.`, line.number),
        );
        skipNested();
        continue;
      }
      if (Object.keys(fields).length >= this.maxKeys) {
        diagnostics.push(
          error(
            'too_many_keys',
            `The frontmatter has more than ${this.maxKeys} keys.`,
            line.number,
          ),
        );
        break;
      }
      const raw = stripComment(line.text.slice(colon + 1)).trim();
      try {
        if (raw === '') {
          const nested: Line[] = [];
          while (i < lines.length && (isBlank(lines[i]!) || lines[i]!.indent > 0))
            nested.push(lines[i++]!);
          const value = this.#nested(nested, line.number);
          if (value !== undefined) setOwn(fields, key, value);
        } else if (/^[|>][+-]?\d?$/.test(raw)) {
          // A block string keeps `#` lines as text; it ends at the next unindented line.
          const nested: Line[] = [];
          while (i < lines.length && (lines[i]!.text.trim() === '' || lines[i]!.indent > 0))
            nested.push(lines[i++]!);
          setOwn(fields, key, blockScalar(raw, nested));
        } else {
          const value = this.#inline(raw, line.number);
          if (value !== undefined) setOwn(fields, key, value);
        }
      } catch (problem) {
        if (!(problem instanceof YamlProblem)) throw problem;
        diagnostics.push(error(problem.code, problem.message, problem.line));
        skipNested();
      }
    }
    return fields;
  }

  #inline(raw: string, line: number): FrontmatterValue | undefined {
    refuseSpecial(raw, line);
    if (raw.startsWith('[')) {
      if (!raw.endsWith(']'))
        throw new YamlProblem('invalid_value', 'An unclosed flow list.', line);
      const items = splitFlow(raw.slice(1, -1), line).map((item) => scalarText(item, line));
      if (items.length > this.maxItems)
        throw new YamlProblem(
          'too_many_items',
          `A list has more than ${this.maxItems} items.`,
          line,
        );
      return items;
    }
    if (raw.startsWith('{'))
      throw new YamlProblem(
        'unsupported_yaml',
        'Flow maps are not supported; use an indented map.',
        line,
      );
    const value = scalarText(raw, line);
    const plain = !raw.startsWith('"') && !raw.startsWith("'");
    return plain && Object.hasOwn(BOOLEANS, value) ? BOOLEANS[value]! : value;
  }

  /** The value under a key with nothing after its colon: a block list, a map, or nothing. */
  #nested(lines: readonly Line[], keyLine: number): FrontmatterValue | undefined {
    const content = lines.filter((l) => !isBlank(l));
    if (content.length === 0) return undefined;
    const indent = content[0]!.indent;
    if (content.length > this.maxItems)
      throw new YamlProblem(
        'too_many_items',
        `A list or map has more than ${this.maxItems} items.`,
        keyLine,
      );
    for (const l of content) {
      if (l.indent !== indent)
        throw new YamlProblem(
          'unsupported_yaml',
          'Nesting deeper than one level is not supported.',
          l.number,
        );
    }
    const first = content[0]!.text.trim();
    if (first === '-' || first.startsWith('- ')) {
      return content.map((l) => {
        const item = l.text.trim();
        if (item !== '-' && !item.startsWith('- '))
          throw new YamlProblem('invalid_value', 'A list mixes items and keys.', l.number);
        const raw = stripComment(item.slice(1)).trim();
        refuseSpecial(raw, l.number);
        if (raw.startsWith('[') || raw.startsWith('{') || raw === '' || keyEnd(raw) >= 0) {
          throw new YamlProblem('unsupported_yaml', 'List items must be strings.', l.number);
        }
        return scalarText(raw, l.number);
      });
    }
    const map: Record<string, string> = {};
    for (const l of content) {
      const text = l.text.trim();
      const colon = keyEnd(text);
      const name = colon < 0 ? '' : text.slice(0, colon).trim();
      if (colon < 0 || !KEY.test(name))
        throw new YamlProblem('invalid_value', 'Expected `key: value` in a map.', l.number);
      if (RESERVED_KEYS.has(name))
        throw new YamlProblem('reserved_key', `The key ${name} is reserved.`, l.number);
      const raw = stripComment(text.slice(colon + 1)).trim();
      refuseSpecial(raw, l.number);
      if (raw === '' || raw.startsWith('[') || raw.startsWith('{') || /^[|>]/.test(raw)) {
        throw new YamlProblem(
          'unsupported_yaml',
          'Map values must be single-line strings.',
          l.number,
        );
      }
      if (Object.hasOwn(map, name))
        throw new YamlProblem('duplicate_key', `Duplicate key ${name}.`, l.number);
      setOwn(map, name, scalarText(raw, l.number));
    }
    return map;
  }
}

function validKey(key: string): boolean {
  return KEY.test(key) && !RESERVED_KEYS.has(key);
}

/** Defines an own property, so no key can reach a prototype setter such as `__proto__`. */
function setOwn<V>(target: Record<string, V>, key: string, value: V): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function error(code: string, message: string, line: number): Diagnostic {
  return { level: 'error', code, message, line };
}

function warning(code: string, message: string, line: number): Diagnostic {
  return { level: 'warning', code, message, line };
}

function isBlank(line: Line): boolean {
  const t = line.text.trim();
  return t === '' || t.startsWith('#');
}

/** Index of the colon that ends a key (followed by a space or the end), outside quotes. */
function keyEnd(text: string): number {
  if (text.startsWith('"') || text.startsWith("'")) return -1;
  return text.search(/:(?=[ \t]|$)/);
}

/** Drops a ` # comment` after a value, outside quotes. */
function stripComment(text: string): string {
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote !== undefined) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]!))) return text.slice(0, i);
  }
  return text;
}

function refuseSpecial(raw: string, line: number): void {
  if (/^[&*!]/.test(raw))
    throw new YamlProblem('unsupported_yaml', 'Anchors, aliases and tags are not supported.', line);
  if (raw === '---' || raw === '...')
    throw new YamlProblem('unsupported_yaml', 'Multiple YAML documents are not supported.', line);
}

/** A scalar's text: double-quoted (JSON escapes), single-quoted (`''` escape), or plain. */
function scalarText(raw: string, line: number): string {
  if (raw.startsWith('"')) {
    if (raw.length < 2 || !raw.endsWith('"'))
      throw new YamlProblem('invalid_value', 'An unclosed double-quoted string.', line);
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value === 'string') return value;
    } catch {
      // Fall through to the error below.
    }
    throw new YamlProblem(
      'invalid_value',
      'A double-quoted string has an escape this parser does not support.',
      line,
    );
  }
  if (raw.startsWith("'")) {
    if (raw.length < 2 || !raw.endsWith("'"))
      throw new YamlProblem('invalid_value', 'An unclosed single-quoted string.', line);
    const inner = raw.slice(1, -1);
    if (/'(?!')/.test(inner.replaceAll("''", '')))
      throw new YamlProblem('invalid_value', 'A stray quote in a single-quoted string.', line);
    return inner.replaceAll("''", "'");
  }
  refuseSpecial(raw, line);
  return raw;
}

/** Splits a flow list's inside on commas outside quotes. */
function splitFlow(inner: string, line: number): string[] {
  const items: string[] = [];
  let current = '';
  let quote: string | undefined;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (quote !== undefined) {
      current += c;
      if (c === '\\' && quote === '"' && i + 1 < inner.length) current += inner[++i];
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === '[' || c === '{') {
      throw new YamlProblem('unsupported_yaml', 'Nested flow collections are not supported.', line);
    } else if (c === ',') {
      items.push(current.trim());
      current = '';
    } else current += c;
  }
  if (quote !== undefined)
    throw new YamlProblem('invalid_value', 'An unclosed quote in a flow list.', line);
  if (items.length || current.trim()) items.push(current.trim());
  if (items.some((item) => item === ''))
    throw new YamlProblem('invalid_value', 'An empty item in a flow list.', line);
  return items;
}

/** A `|` (literal) or `>` (folded) block string, with `-` (strip) or `+` (keep) chomping. */
function blockScalar(header: string, lines: readonly Line[]): string {
  const content = lines.filter((l) => l.text.trim() !== '');
  if (content.length === 0) return '';
  const indent = Math.min(...content.map((l) => l.indent));
  const texts = lines.map((l) => (l.text.trim() === '' ? '' : l.text.slice(indent)));
  while (texts.length > 0 && texts.at(-1) === '') texts.pop();
  let value: string;
  if (header.startsWith('|')) value = texts.join('\n');
  else {
    value = '';
    for (const text of texts) {
      if (text === '') value += '\n';
      else value += value === '' || value.endsWith('\n') ? text : ` ${text}`;
    }
  }
  if (header.includes('-')) return value;
  return `${value}\n`;
}
