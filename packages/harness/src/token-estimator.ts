import type { Message } from '@tokenfold/ai';
import { requireInteger, requireNumber } from '@tokenfold/util';

/** Estimates how many tokens messages take in a model's context. */
export interface TokenEstimator {
  estimate(messages: readonly Message[]): number;
}

/**
 * A character-count estimate. Code and JSON tokenize nearer 3.5 characters per token than prose's
 * 4, and an underestimate lets the context overflow before compaction starts, so 3.5 is the
 * default. Images count a flat 1,500 tokens each.
 */
export class CharTokenEstimator implements TokenEstimator {
  readonly charsPerToken: number;
  readonly imageTokens: number;

  constructor(options: { charsPerToken?: number; imageTokens?: number } = {}) {
    this.charsPerToken = requireNumber(options.charsPerToken ?? 3.5, 'charsPerToken', {
      min: Number.MIN_VALUE,
      max: Number.MAX_VALUE,
    });
    this.imageTokens = requireNumber(options.imageTokens ?? 1500, 'imageTokens', {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    });
  }

  estimate(messages: readonly Message[]): number {
    let total = 0;
    for (const message of messages) total += this.one(message);
    return requireInteger(total, 'token estimate');
  }

  /** One message's estimate, including a small per-message overhead. */
  one(message: Message): number {
    let chars = 0;
    let images = 0;
    for (const part of message.content) {
      if (part.type === 'text') chars += part.text.length;
      else if (part.type === 'image') images++;
      else if (part.type === 'reasoning') chars += part.text.length + (part.redacted?.length ?? 0);
      else chars += part.name.length + JSON.stringify(part.arguments).length;
    }
    return requireInteger(
      Math.ceil(chars / this.charsPerToken + images * this.imageTokens) + 4,
      'token estimate',
    );
  }
}
