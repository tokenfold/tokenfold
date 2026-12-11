import { requireInteger } from '@tokenfold/util';

export function requireMethods<T>(port: T, ...methods: readonly (keyof T & string)[]): T {
  for (const method of methods) {
    if (typeof port?.[method] !== 'function')
      throw new TypeError(`Adapter must implement ${method}().`);
  }
  return port;
}

type NumericKey<T> = { [K in keyof T]-?: T[K] extends number | undefined ? K : never }[keyof T] &
  string;

export function integerOptions<T extends object>(
  options: T,
): (key: NumericKey<T>, fallback?: number, min?: number, max?: number) => number {
  return (key, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) =>
    requireInteger(options[key] ?? fallback, key, { min, max });
}
