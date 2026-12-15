import { requireInteger } from '@tokenfold/util';
import type { Sink } from './types.ts';

export function snapshotSinks(sinks: readonly Sink[], maxSinks = 64): readonly Sink[] {
  requireInteger(maxSinks, 'maxSinks', { min: 0 });
  if (!Array.isArray(sinks)) throw new TypeError('sinks must be an array.');
  const count = sinks.length;
  if (count > maxSinks) throw new RangeError('Too many telemetry sinks.');
  const snapshot: Sink[] = [];
  for (let i = 0; i < count; i++) {
    const sink: Sink | undefined = sinks[i];
    if (typeof sink?.export !== 'function')
      throw new TypeError('Every sink needs an export method.');
    snapshot.push(sink);
  }
  return snapshot;
}
