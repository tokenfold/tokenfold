import { requireString } from '@tokenfold/util';
import type { PromptSection } from './system-prompt.ts';

/** A section with fixed text. */
export class StaticSection implements PromptSection {
  readonly key: string;
  readonly #text: string;

  constructor(key: string, text: string) {
    this.key = requireString(key, 'key');
    if (typeof text !== 'string') throw new TypeError('text must be a string.');
    this.#text = text;
  }

  render(): string {
    return this.#text;
  }
}
