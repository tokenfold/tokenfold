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
  if (trials === 0) return [0, 1];
  const p = passes / trials;
  const z2 = z * z;
  const denominator = 1 + z2 / trials;
  const centre = (p + z2 / (2 * trials)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denominator;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}
