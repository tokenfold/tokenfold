import type { Message } from '@tokenfold/ai';
import { requireInteger } from '@tokenfold/util';
import { TOOL_NAME } from './tool-name.ts';
import type { Tool, ToolSelector } from './types.ts';

function terms(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}
export class LexicalToolSelector implements ToolSelector {
  readonly #always: ReadonlySet<string>;
  readonly #limit: number;
  readonly #maxChars: number;
  readonly #maxTools: number;
  constructor(
    options: {
      alwaysInclude?: readonly string[];
      limit?: number;
      maxChars?: number;
      maxTools?: number;
    } = {},
  ) {
    this.#limit = requireInteger(options.limit ?? 8, 'limit', { min: 1 });
    const names = options.alwaysInclude ?? [];
    if (
      !Array.isArray(names) ||
      names.length > this.#limit ||
      names.some((name) => typeof name !== 'string' || !TOOL_NAME.test(name))
    )
      throw new TypeError(
        'alwaysInclude must contain valid tool names within the selection limit.',
      );
    this.#always = new Set(names);
    this.#maxChars = requireInteger(options.maxChars ?? 4096, 'maxChars', { min: 1 });
    this.#maxTools = requireInteger(options.maxTools ?? 10000, 'maxTools', { min: 1 });
  }
  active(
    messages: readonly Message[],
    tools: readonly Tool[],
    signal: AbortSignal,
  ): ReadonlySet<string> {
    signal.throwIfAborted();
    if (tools.length > this.#maxTools) throw new RangeError('Too many tools.');
    const user = messages.findLast((m) => m.role === 'user');
    let text = '';
    for (const part of user?.content ?? []) {
      if (part.type === 'text') text += part.text.slice(0, this.#maxChars - text.length);
      if (text.length >= this.#maxChars) break;
    }
    const query = terms(text);
    const ranked = tools.map((tool) => {
      if (this.#always.has(tool.name)) return { name: tool.name, score: Number.MAX_SAFE_INTEGER };
      const names = terms(tool.name);
      const description = terms(tool.description.slice(0, this.#maxChars));
      let score = 0;
      for (const term of query) score += names.has(term) ? 3 : description.has(term) ? 1 : 0;
      return { name: tool.name, score };
    });
    return new Set(
      ranked
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, this.#limit)
        .map((x) => x.name),
    );
  }
}
