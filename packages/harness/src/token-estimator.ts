import type { Message } from '@tokenfold/ai';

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
    this.charsPerToken = options.charsPerToken ?? 3.5;
    this.imageTokens = options.imageTokens ?? 1500;
    if (!(this.charsPerToken > 0)) throw new RangeError('charsPerToken must be positive.');
  }

  estimate(messages: readonly Message[]): number {
    let total = 0;
    for (const message of messages) total += this.one(message);
    return total;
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
    return Math.ceil(chars / this.charsPerToken) + 4 + images * this.imageTokens;
  }
}
