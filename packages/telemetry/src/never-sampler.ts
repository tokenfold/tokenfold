import type { Sampler } from './types.ts';

/** Records no trace. */
export class NeverSampler implements Sampler {
  shouldSample(): boolean {
    return false;
  }
}
