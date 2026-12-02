import { requireNumber } from '@tokenfold/util';
import type { Sampler } from './types.ts';

/** Records every trace. */
export class AlwaysSampler implements Sampler {
  shouldSample(): boolean {
    return true;
  }
}

/** Records no trace. */
export class NeverSampler implements Sampler {
  shouldSample(): boolean {
    return false;
  }
}

/**
 * Records a fraction of traces. Parent-based: a span with a parent follows the parent's decision,
 * so a trace is never half recorded. A root span's decision comes from its trace id alone, so every
 * process sampling at the same ratio keeps the same traces.
 */
export class RatioSampler implements Sampler {
  readonly ratio: number;
  readonly #threshold: number;

  constructor(ratio: number) {
    this.ratio = requireNumber(ratio, 'ratio', { min: 0, max: 1 });
    this.#threshold = Math.floor(ratio * 2 ** 52);
  }

  shouldSample(traceId: string, parentSampled: boolean | undefined): boolean {
    if (parentSampled !== undefined) return parentSampled;
    if (this.ratio >= 1) return true;
    if (this.ratio <= 0) return false;
    // The last 13 hex digits are 52 random bits, exact in a double.
    const value = Number.parseInt(traceId.slice(-13), 16);
    return Number.isFinite(value) && value < this.#threshold;
  }
}
