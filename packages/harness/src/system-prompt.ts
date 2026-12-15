import type { Tool } from '@tokenfold/agent';
import { clip, type Json, raceAbort, requireInteger, TokenfoldError } from '@tokenfold/util';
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
  render(
    context: PromptContext,
    signal?: AbortSignal,
  ): string | undefined | Promise<string | undefined>;
}
/**
 * Builds a system prompt from keyed sections, in order, separated by blank lines. Keys are unique;
 * `with` returns a new builder with a section added or replaced, so a builder can be shared.
 */
export class SystemPromptBuilder {
  readonly #sections: readonly PromptSection[];

  readonly #maxSections: number;
  readonly #maxChars: number;

  constructor(
    sections: readonly PromptSection[] = [],
    options: { maxSections?: number; maxChars?: number } = {},
  ) {
    this.#maxSections = requireInteger(options.maxSections ?? 256, 'maxSections', { min: 1 });
    this.#maxChars = requireInteger(options.maxChars ?? 1_000_000, 'maxChars', { min: 1 });
    if (!Array.isArray(sections)) throw new TypeError('sections must be an array.');
    const count = sections.length;
    if (count > this.#maxSections) throw new RangeError('Too many system prompt sections.');
    const keys = new Set<string>();
    const snapshot: PromptSection[] = [];
    for (let i = 0; i < count; i++) {
      const section: PromptSection | undefined = sections[i];
      if (typeof section?.key !== 'string' || section.key === '')
        throw new TypeError('Every section needs a key.');
      if (typeof section.render !== 'function')
        throw new TypeError('Every section needs a render method.');
      if (keys.has(section.key)) throw new TypeError(`Duplicate prompt section: ${section.key}.`);
      keys.add(section.key);
      snapshot.push(section);
    }
    this.#sections = snapshot;
  }

  /** A builder with `section` added, or replacing the section with its key. */
  with(section: PromptSection): SystemPromptBuilder {
    const index = this.#sections.findIndex((s) => s.key === section.key);
    const next = [...this.#sections];
    if (index >= 0) next[index] = section;
    else next.push(section);
    return new SystemPromptBuilder(next, {
      maxSections: this.#maxSections,
      maxChars: this.#maxChars,
    });
  }

  get keys(): readonly string[] {
    return this.#sections.map((s) => s.key);
  }

  async build(context: PromptContext, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const parts: string[] = [];
    let chars = 0;
    for (const section of this.#sections) {
      const rendered = section.render(context, signal);
      const text = await (signal ? raceAbort(Promise.resolve(rendered), signal) : rendered);
      signal?.throwIfAborted();
      if (text === undefined) continue;
      if (typeof text !== 'string')
        throw new TokenfoldError(
          'invalid_prompt_section',
          'A prompt section must return text or undefined.',
        );
      if (text.length > this.#maxChars) throw this.#tooLarge();
      const part = text.trim();
      if (!part) continue;
      chars += (parts.length ? 2 : 0) + part.length;
      if (chars > this.#maxChars) throw this.#tooLarge();
      parts.push(part);
    }
    return parts.join('\n\n');
  }

  #tooLarge(): TokenfoldError {
    return new TokenfoldError(
      'system_prompt_too_large',
      `The system prompt exceeds ${this.#maxChars} characters.`,
    );
  }
}

const MAX_VALUE_CHARS = 2000;

function normalizeControls(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if ((code >= 0x0a && code <= 0x0d) || code === 0x85 || code === 0x2028 || code === 0x2029) {
      out += '\n';
      continue;
    }
    const control = (code < 0x20 && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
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
  return fence(strings, values, MAX_VALUE_CHARS);
}

/** An `untrusted` tag that clips each value to `maxValueChars` (default 2,000) instead. */
export function untrustedWith(
  options: { readonly maxValueChars?: number } = {},
): (strings: TemplateStringsArray, ...values: unknown[]) => string {
  const limit = requireInteger(options.maxValueChars ?? MAX_VALUE_CHARS, 'maxValueChars', {
    min: 1,
  });
  return (strings, ...values) => fence(strings, values, limit);
}

function fence(strings: TemplateStringsArray, values: unknown[], limit: number): string {
  let out = strings[0] ?? '';
  for (let i = 0; i < values.length; i++) {
    const raw =
      typeof values[i] === 'string'
        ? (values[i] as string)
        : (JSON.stringify(values[i]) ?? String(values[i]));
    const clean = clip(
      normalizeControls(raw)
        .replace(/\s+/g, (space) => (space.includes('\n') ? ' ' : space))
        .replaceAll(/<\/?untrusted>/gi, '[untrusted tag]'),
      limit,
    );
    out += `<untrusted>${clean}</untrusted>${strings[i + 1] ?? ''}`;
  }
  return out;
}

export { StaticSection } from './static-section.ts';
