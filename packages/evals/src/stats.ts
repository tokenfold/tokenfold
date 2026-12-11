const Z95 = 1.959963984540054;

/**
 * The Wilson score interval for `passes` out of `trials` at 95% confidence. Unlike the normal
 * approximation, it stays within [0, 1] and is sensible for small samples and rates near 0 or 1.
 * No trials gives [0, 1].
 */
export function wilsonInterval(passes: number, trials: number, z: number = Z95): [number, number] {
  if (
    !Number.isInteger(trials) ||
    trials < 0 ||
    !Number.isInteger(passes) ||
    passes < 0 ||
    passes > trials
  ) {
    throw new RangeError('passes and trials must be integers with 0 <= passes <= trials.');
  }
  if (!Number.isFinite(z) || z < 0) throw new RangeError('z must be finite and non-negative.');
  if (trials === 0) return [0, 1];
  const p = passes / trials;
  if (z === 0) return [p, p];
  const rootN = Math.sqrt(trials);
  const norm = Math.hypot(rootN, z);
  const sampleWeight = rootN / norm;
  const zWeight = z / norm;
  const centre = p * sampleWeight ** 2 + zWeight ** 2 / 2;
  const half = zWeight * Math.hypot(sampleWeight * Math.sqrt(p * (1 - p)), zWeight / 2);
  const upper = Math.min(1, Math.max(p, centre + half));
  // The Wilson roots multiply to (p * sampleWeight)^2. Dividing avoids cancellation near zero.
  const scaledRate = p * sampleWeight;
  const lower = p === 0 ? 0 : (scaledRate / upper) * scaledRate;
  return [Math.min(p, lower), upper];
}
