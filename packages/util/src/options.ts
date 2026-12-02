/**
 * Checks used by constructors to validate their options. Each throws `TypeError` or `RangeError`
 * with a message that names the option, and returns the value so it can be assigned in one line.
 */

export function requireString(
  value: unknown,
  name: string,
  options: { maxLength?: number } = {},
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string.`);
  }
  if (options.maxLength !== undefined && value.length > options.maxLength) {
    throw new RangeError(`${name} must be at most ${options.maxLength} characters.`);
  }
  return value;
}

export function requireInteger(
  value: unknown,
  name: string,
  range: { min?: number; max?: number } = {},
): number {
  const { min = 0, max = Number.MAX_SAFE_INTEGER } = range;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

export function requireNumber(
  value: unknown,
  name: string,
  range: { min?: number; max?: number } = {},
): number {
  const { min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = range;
  if (typeof value !== 'number' || Number.isNaN(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a number from ${min} to ${max}.`);
  }
  return value;
}

export function requireFunction<F extends (...args: never[]) => unknown>(
  value: unknown,
  name: string,
): F {
  if (typeof value !== 'function') throw new TypeError(`${name} must be a function.`);
  return value as F;
}

export function requireOneOf<const V extends string>(
  value: unknown,
  name: string,
  allowed: readonly V[],
): V {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new TypeError(`${name} must be one of: ${allowed.join(', ')}.`);
  }
  return value as V;
}
