import type { Tool } from '@tokenfold/agent';
import { clip, type Json } from '@tokenfold/util';
import type { Principal } from './policy.ts';

/** What a prompt section can read when it renders. */
export interface PromptContext {
  /** Milliseconds since the epoch, when the prompt is built. */
  readonly now: number;
  readonly principal?: Principal | undefined;
  readonly tools: readonly Tool[];
  /** Application data for sections, such as the user's name or workspace. */
  readonly data: Readonly<Record<string, Json>>;
}

/** One keyed part of the system prompt. Returning `undefined` or empty text leaves it out. */
export interface PromptSection {
  readonly key: string;
  render(context: PromptContext): string | undefined | Promise<string | undefined>;
}

/** A section with fixed text. */
export class StaticSection implements PromptSection {
  readonly key: string;
  readonly #text: string;

  constructor(key: string, text: string) {
    this.key = key;
    this.#text = text;
  }

  render(): string {
    return this.#text;
  }
}

/**
 * Builds a system prompt from keyed sections, in order, separated by blank lines. Keys are unique;
 * `with` returns a new builder with a section added or replaced, so a builder can be shared.
 */
export class SystemPromptBuilder {
  readonly #sections: readonly PromptSection[];

  constructor(sections: readonly PromptSection[] = []) {
    const keys = new Set<string>();
    for (const section of sections) {
      if (typeof section?.key !== 'string' || section.key === '')
        throw new TypeError('Every section needs a key.');
      if (keys.has(section.key)) throw new TypeError(`Duplicate prompt section: ${section.key}.`);
      keys.add(section.key);
    }
    this.#sections = [...sections];
  }

  /** A builder with `section` added, or replacing the section with its key. */
  with(section: PromptSection): SystemPromptBuilder {
    const index = this.#sections.findIndex((s) => s.key === section.key);
    const next = [...this.#sections];
    if (index >= 0) next[index] = section;
    else next.push(section);
    return new SystemPromptBuilder(next);
  }

  get keys(): readonly string[] {
    return this.#sections.map((s) => s.key);
  }

  async build(context: PromptContext): Promise<string> {
    const parts: string[] = [];
    for (const section of this.#sections) {
      const text = await section.render(context);
      if (typeof text === 'string' && text.trim() !== '') parts.push(text.trim());
    }
    return parts.join('\n\n');
  }
}

const MAX_VALUE_CHARS = 2000;

/** Drops control characters (C0 and C1) except tab and newline, so a value cannot hide text or forge layout. */
function withoutControls(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const control =
      (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);
    if (!control) out += char;
  }
  return out;
}

/**
 * A tagged template for putting untrusted values (a user's name, a file name, a page title) into a
 * prompt. Each value is clipped, stripped of control characters, made single-line, and fenced as
 * data, and anything that looks like the fence is neutralized, so a value cannot pose as an
 * instruction or close its fence early.
 *
 *   untrusted`The user's workspace is named ${name}.`
 */
export function untrusted(strings: TemplateStringsArray, ...values: unknown[]): string {
  let out = strings[0] ?? '';
  for (let i = 0; i < values.length; i++) {
    const raw =
      typeof values[i] === 'string'
        ? (values[i] as string)
        : (JSON.stringify(values[i]) ?? String(values[i]));
    const clean = clip(
      withoutControls(raw)
        .replace(/\s*\n+\s*/g, ' ')
        .replaceAll(/<\/?untrusted>/gi, '[untrusted tag]'),
      MAX_VALUE_CHARS,
    );
    out += `<untrusted>${clean}</untrusted>${strings[i + 1] ?? ''}`;
  }
  return out;
}
