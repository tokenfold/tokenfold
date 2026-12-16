import { type Message, type ToolMessage, toolCalls } from '@tokenfold/ai';
import { canonicalJson, type Json, requireInteger } from '@tokenfold/util';
import type { ProgressDetector } from './types.ts';

/** Compare complete batches, ignoring provider call IDs. User input resets the window. */
export class WindowProgressDetector implements ProgressDetector {
  readonly #threshold: number;
  readonly #maxBytes: number;
  readonly #maxMessages: number;
  readonly #ignore: Set<string>;
  constructor(
    options: {
      threshold?: number;
      maxBytes?: number;
      maxMessages?: number;
      ignore?: readonly string[];
      maxIgnored?: number;
    } = {},
  ) {
    this.#threshold = requireInteger(options.threshold ?? 3, 'threshold', { min: 2, max: 1000 });
    this.#maxBytes = requireInteger(options.maxBytes ?? 262144, 'maxBytes', { min: 1 });
    this.#maxMessages = requireInteger(options.maxMessages ?? 128, 'maxMessages', { min: 1 });
    if ((options.ignore?.length ?? 0) > requireInteger(options.maxIgnored ?? 256, 'maxIgnored'))
      throw new RangeError('Too many ignored tools.');
    this.#ignore = new Set(options.ignore);
  }
  stalled(messages: readonly Message[]): boolean {
    const batches: string[] = [];
    let results = new Map<string, ToolMessage>();
    let remaining = this.#maxBytes;
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - this.#maxMessages); i--) {
      const message = messages[i]!;
      if (message.role === 'user') break;
      if (message.role === 'tool') {
        results.set(message.callId, message);
        continue;
      }
      const calls = toolCalls(message);
      if (!calls.length || calls.some((c) => this.#ignore.has(c.name) || !results.has(c.id))) break;
      try {
        const key = canonicalJson(
          calls.map((c) => {
            const r = results.get(c.id)!;
            return [c.name, c.arguments, r.isError ? 'error' : [r.content, r.structured ?? null]];
          }) as unknown as Json,
          { maxBytes: remaining },
        );
        remaining -= new TextEncoder().encode(key).length;
        batches.push(key);
      } catch {
        break;
      }
      results = new Map();
      for (const period of [1, 2]) {
        if (
          batches.length === period * this.#threshold &&
          batches.every((v, j) => v === batches[j % period])
        )
          return true;
      }
      if (batches.length >= 2 * this.#threshold) break;
    }
    return false;
  }
}
