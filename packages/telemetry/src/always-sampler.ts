import type { Sampler } from './types.ts';

/** Records every trace. */
export class AlwaysSampler implements Sampler {
  shouldSample(): boolean {
    return true;
  }
}
