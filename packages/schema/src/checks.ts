// Check factories (adapted from pi-schema; see NOTICE). Each returns a closure that captures only its
// arguments, never the compiler, so a compiled schema keeps no compile-time state alive. Leaf checks
// (a type, a const, an enum, bounds) are registered with a code and an argument, so object and array
// loops run them inline instead of calling them.

import type { BoundedPattern } from './bounded-pattern.ts';
import type { Check } from './types.ts';

export const ALWAYS: Check = () => true;
export const NEVER: Check = () => false;
const IS_STRING: Check = (v) => typeof v === 'string';
const IS_NUMBER: Check = (v) => Number.isFinite(v);
const IS_INTEGER: Check = (v) => Number.isInteger(v);
const IS_BOOLEAN: Check = (v) => typeof v === 'boolean';
const IS_NULL: Check = (v) => v === null;
export const IS_ARRAY: Check = (v) => Array.isArray(v);
export const IS_OBJECT: Check = (v) => isObject(v);

/** Whether `v` is a JSON object: not null and not an array. */
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The check of each `type` name. A `number` is finite: JSON has no NaN or Infinity. */
export const TYPE_CHECKS: ReadonlyMap<string, Check> = new Map([
  ['string', IS_STRING],
  ['number', IS_NUMBER],
  ['integer', IS_INTEGER],
  ['boolean', IS_BOOLEAN],
  ['null', IS_NULL],
  ['array', IS_ARRAY],
  ['object', IS_OBJECT],
]);

/** A leaf check as a code and its argument; loops run it through `leafOk` instead of calling it. */
export type Leaf = readonly [code: number, arg: unknown];

const leaves = new WeakMap<Check, Leaf>([
  [IS_STRING, [1, undefined]],
  [IS_NUMBER, [2, undefined]],
  [IS_INTEGER, [3, undefined]],
  [IS_BOOLEAN, [4, undefined]],
  [IS_NULL, [5, undefined]],
  [ALWAYS, [6, undefined]],
]);

export function leafOf(check: Check): Leaf | undefined {
  return leaves.get(check);
}

function leaf(code: number, arg: unknown, check: Check): Check {
  leaves.set(check, [code, arg]);
  return check;
}

class Bounds {
  readonly min: number;
  readonly max: number;
  readonly xmin: number;
  readonly xmax: number;

  constructor(min: number, max: number, xmin: number, xmax: number) {
    this.min = min;
    this.max = max;
    this.xmin = xmin;
    this.xmax = xmax;
  }
}

// Codes 1-6 are the bare types and `true`; the others read their argument.
function leafOk(code: number, x: unknown, arg: unknown): boolean {
  switch (code) {
    case 1:
      return typeof x === 'string';
    case 2:
      return Number.isFinite(x);
    case 3:
      return Number.isInteger(x);
    case 4:
      return typeof x === 'boolean';
    case 5:
      return x === null;
    case 7:
      return x === arg;
    case 8: {
      const list = arg as readonly unknown[];
      for (let i = 0; i < list.length; i++) if (list[i] === x) return true;
      return false;
    }
    case 9:
      return (typeBits(x) & (arg as number)) !== 0;
    case 10:
      return Number.isInteger(x) && inBounds(x as number, arg as Bounds);
    case 11:
      return Number.isFinite(x) && inBounds(x as number, arg as Bounds);
    case 12:
      return typeof x === 'string' && lengthOk(x, (arg as Bounds).min, (arg as Bounds).max);
    case 13:
      return typeof x === 'string' && (arg as BoundedPattern).test(x);
    default:
      return true;
  }
}

function inBounds(x: number, b: Bounds): boolean {
  return x >= b.min && x <= b.max && x > b.xmin && x < b.xmax;
}

/** Whether a combined object or array check also checks the type: not at all, strictly, or passing other types. */
export const GUARD_NONE = 0;
export const GUARD_STRICT = 1;
export const GUARD_LOOSE = 2;
export type Guard = typeof GUARD_NONE | typeof GUARD_STRICT | typeof GUARD_LOOSE;

/** Flags of a declared property in an object check's entries: its leaf code and two bits. */
export const CODE = 15;
export const REQUIRED = 16;
export const INHERITED = 32;

/** All of `parts`; two and three parts get closures without a loop. */
export function and(parts: readonly Check[]): Check {
  switch (parts.length) {
    case 0:
      return ALWAYS;
    case 1:
      return parts[0]!;
    case 2: {
      const a = parts[0]!;
      const b = parts[1]!;
      return (v) => a(v) && b(v);
    }
    case 3: {
      const a = parts[0]!;
      const b = parts[1]!;
      const c = parts[2]!;
      return (v) => a(v) && b(v) && c(v);
    }
    default:
      return (v) => {
        for (let i = 0; i < parts.length; i++) if (!parts[i]!(v)) return false;
        return true;
      };
  }
}

/** A check whose implementation is set later: the indirection a recursive reference goes through. */
export function indirect(slot: { check: Check | undefined }): Check {
  return (v) => (slot.check as Check)(v);
}

/** `check` with `uri` pushed onto the dynamic scope while it runs (only for schemas with `$dynamicRef`). */
export function scopedCheck(scope: string[], uri: string, check: Check): Check {
  return (v) => {
    scope.push(uri);
    try {
      return check(v);
    } finally {
      scope.pop();
    }
  };
}

/** Any of the named types. */
export function typeCheck(types: readonly unknown[]): Check {
  if (types.length === 1) {
    const only = types[0];
    return (typeof only === 'string' ? TYPE_CHECKS.get(only) : undefined) ?? NEVER;
  }
  return maskCheck(typeMask(types));
}

const TYPE_BITS: ReadonlyMap<string, number> = new Map([
  ['string', 1],
  ['number', 2],
  ['integer', 4],
  ['boolean', 8],
  ['null', 16],
  ['array', 32],
  ['object', 64],
]);

/** The bits of the named types; unknown names add none. */
export function typeMask(types: readonly unknown[]): number {
  let mask = 0;
  for (const t of types) if (typeof t === 'string') mask |= TYPE_BITS.get(t) ?? 0;
  return mask;
}

/** The type bits of `v`: an integer has the bits of `number` and `integer`; NaN and Infinity have neither. */
function typeBits(v: unknown): number {
  switch (typeof v) {
    case 'string':
      return 1;
    case 'number':
      return Number.isInteger(v) ? 6 : Number.isFinite(v) ? 2 : 0;
    case 'boolean':
      return 8;
    case 'object':
      return v === null ? 16 : Array.isArray(v) ? 32 : 64;
    default:
      return 0;
  }
}

function maskCheck(mask: number): Check {
  return leaf(9, mask, (v) => (typeBits(v) & mask) !== 0);
}

/** `anyOf` whose bare-type branches have the types of `mask`: those by one type test, the others by their checks. */
export function maskedAnyCheck(mask: number, checks: readonly Check[]): Check {
  if (checks.length === 0) return maskCheck(mask);
  const rest = checks.length === 1 ? checks[0]! : anyCheck(checks);
  return (v) => (typeBits(v) & mask) !== 0 || rest(v);
}

/** The number of Unicode code points in `s`: JSON Schema string lengths count code points, not UTF-16 units. */
export function codePoints(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++, n++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
  }
  return n;
}

// UTF-16 units bound code points from both sides (units / 2 <= points <= units), so most strings need no count.
function lengthOk(s: string, min: number, max: number): boolean {
  const units = s.length;
  if (units < min) return false;
  if (units < 2 * min && codePoints(s) < min) return false;
  return units <= max || codePoints(s) <= max;
}

/** The string keywords: length bounds, pattern and format. */
export function stringCheck(
  strict: boolean,
  min: number,
  max: number,
  re: BoundedPattern | undefined,
  format: ((value: string) => boolean) | undefined,
): Check {
  if (re !== undefined && min === 0 && max === Number.POSITIVE_INFINITY && format === undefined) {
    return strict
      ? leaf(13, re, (v) => typeof v === 'string' && re.test(v))
      : (v) => typeof v !== 'string' || re.test(v);
  }
  if (re === undefined && format === undefined) {
    return strict
      ? leaf(12, new Bounds(min, max, 0, 0), (v) => typeof v === 'string' && lengthOk(v, min, max))
      : (v) => typeof v !== 'string' || lengthOk(v, min, max);
  }
  return (v) => {
    if (typeof v !== 'string') return !strict;
    return (
      lengthOk(v, min, max) &&
      (re === undefined || re.test(v)) &&
      (format === undefined || format(v))
    );
  };
}

/** The number keywords. `mode`: 0 passes other types, 1 requires a number, 2 an integer. */
export function numberCheck(
  mode: 0 | 1 | 2,
  min: number,
  max: number,
  xmin: number,
  xmax: number,
  multipleOf: number | undefined,
): Check {
  const check: Check = (v) => {
    if (typeof v !== 'number') return mode === 0;
    if (!Number.isFinite(v)) return mode === 0;
    if (mode === 2 && !Number.isInteger(v)) return false;
    return (
      v >= min &&
      v <= max &&
      v > xmin &&
      v < xmax &&
      (multipleOf === undefined || isMultiple(v, multipleOf))
    );
  };
  if (mode === 0 || multipleOf !== undefined) return check;
  return leaf(mode === 2 ? 10 : 11, new Bounds(min, max, xmin, xmax), check);
}

export function isMultiple(v: number, d: number): boolean {
  if (!Number.isFinite(v) || !Number.isFinite(d) || d <= 0) return false;
  if (Number.isSafeInteger(v) && Number.isSafeInteger(d)) return v % d === 0;
  const [vc, ve] = decimal(v);
  const [dc, de] = decimal(d);
  return ve >= de
    ? (vc * 10n ** BigInt(ve - de)) % dc === 0n
    : vc % (dc * 10n ** BigInt(de - ve)) === 0n;
}

function decimal(x: number): [bigint, number] {
  const [mantissa = '0', exponent = '0'] = Math.abs(x).toString().split('e');
  const point = mantissa.indexOf('.');
  const fraction = point < 0 ? 0 : mantissa.length - point - 1;
  return [BigInt(mantissa.replace('.', '')), Number(exponent) - fraction];
}

/** `inner` for objects; other values pass unless `strict`. */
export function guardObject(inner: Check, strict: boolean): Check {
  return strict ? (v) => isObject(v) && inner(v) : (v) => !isObject(v) || inner(v);
}

/** `inner` for arrays; other values pass unless `strict`. */
export function guardArray(inner: Check, strict: boolean): Check {
  return strict ? (v) => Array.isArray(v) && inner(v) : (v) => !Array.isArray(v) || inner(v);
}

/**
 * An object with declared properties: `entries` is `[key, check, flags]` per property. The value's own
 * keys are walked with for...in, each found among the declared names; `closed` rejects any other key.
 * An optional property whose value is `undefined` counts as absent.
 */
export function declaredObject(
  entries: readonly unknown[],
  requiredCount: number,
  closed: boolean,
  guard: Guard,
): Check {
  const n = entries.length;
  return (v) => {
    if (guard !== GUARD_NONE && !isObject(v)) return guard === GUARD_LOOSE;
    const o = v as Record<string, unknown>;
    let required = 0;
    let next = 0;
    for (const k in o) {
      if (!Object.hasOwn(o, k)) continue;
      // Keys usually come in the declared order: try the entry after the last match before searching.
      let i = next;
      if (entries[i] !== k) {
        i = 0;
        while (i < n && entries[i] !== k) i += 3;
        if (i === n) {
          if (closed) return false;
          continue;
        }
      }
      next = i + 3;
      const x = o[k];
      const f = entries[i + 2] as number;
      if (x === undefined && !(f & REQUIRED)) continue;
      const c = f & CODE;
      if (c !== 0 ? !leafOk(c, x, entries[i + 1]) : !(entries[i + 1] as Check)(x)) return false;
      if (f & REQUIRED) required++;
    }
    return required === requiredCount;
  };
}

/** An object with declared properties, required keys not declared, pattern properties and additional properties. */
export function openObject(
  entries: readonly unknown[],
  keys: readonly string[],
  extraRequired: readonly string[],
  patterns: readonly (readonly [BoundedPattern, Check])[],
  additional: Check | undefined,
  guard: Guard,
): Check {
  const known = patterns.length > 0 || additional !== undefined ? new Set(keys) : undefined;
  return (v) => {
    if (guard !== GUARD_NONE && !isObject(v)) return guard === GUARD_LOOSE;
    const o = v as Record<string, unknown>;
    for (let i = 0; i < entries.length; i += 3) {
      const k = entries[i] as string;
      const own = Object.hasOwn(o, k);
      const x = own ? o[k] : undefined;
      const f = entries[i + 2] as number;
      if (!own || (x === undefined && !(f & REQUIRED))) {
        if (f & REQUIRED) return false;
        continue;
      }
      const c = f & CODE;
      if (c !== 0 ? !leafOk(c, x, entries[i + 1]) : !(entries[i + 1] as Check)(x)) return false;
    }
    for (const k of extraRequired) if (!Object.hasOwn(o, k)) return false;
    if (known === undefined) return true;
    for (const k of Object.keys(o)) {
      let matched = known.has(k);
      for (const [re, check] of patterns) {
        if (re.test(k)) {
          matched = true;
          if (!check(o[k])) return false;
        }
      }
      if (!matched && additional !== undefined && !additional(o[k])) return false;
    }
    return true;
  };
}

/** Every property name passes `check` (`v` is an object). */
export function propertyNamesCheck(check: Check): Check {
  return (v) => {
    for (const k of Object.keys(v as object)) if (!check(k)) return false;
    return true;
  };
}

/** `minProperties` and `maxProperties` (`v` is an object). */
export function propertyCountCheck(min: number, max: number): Check {
  return (v) => {
    const n = Object.keys(v as object).length;
    return n >= min && n <= max;
  };
}

/** `dependentRequired` (`v` is an object). */
export function dependentRequiredCheck(
  entries: readonly (readonly [string, readonly unknown[]])[],
): Check {
  return (v) => {
    const o = v as object;
    for (const [k, list] of entries) {
      if (!Object.hasOwn(o, k)) continue;
      for (const r of list) if (typeof r === 'string' && !Object.hasOwn(o, r)) return false;
    }
    return true;
  };
}

/** `dependentSchemas` (`v` is an object). */
export function dependentSchemasCheck(entries: readonly (readonly [string, Check])[]): Check {
  return (v) => {
    for (const [k, check] of entries) if (Object.hasOwn(v as object, k) && !check(v)) return false;
    return true;
  };
}

const NO_LEAF: Leaf = [0, undefined];

/** The common array: guard, length bounds, prefix items and the items after them, in one closure. */
export function listCheck(
  guard: Guard,
  min: number,
  max: number,
  prefix: readonly Check[],
  rest: Check | undefined,
): Check {
  const n = prefix.length;
  const [code, arg] = (rest === undefined ? undefined : leafOf(rest)) ?? NO_LEAF;
  return (v) => {
    if (!Array.isArray(v)) return guard === GUARD_LOOSE;
    const length = v.length;
    if (length < min || length > max) return false;
    const m = Math.min(length, n);
    for (let i = 0; i < m; i++) if (!prefix[i]!(v[i])) return false;
    if (rest === undefined) return true;
    if (code !== 0) {
      for (let i = n; i < length; i++) if (!leafOk(code, v[i], arg)) return false;
      return true;
    }
    for (let i = n; i < length; i++) if (!rest(v[i])) return false;
    return true;
  };
}

/** Prefix items and the items after them (`v` is an array). */
export function itemsCheck(prefix: readonly Check[], rest: Check | undefined): Check {
  return listCheck(GUARD_NONE, 0, Number.POSITIVE_INFINITY, prefix, rest);
}

/** `minItems` and `maxItems` (`v` is an array). */
export function lengthCheck(min: number, max: number): Check {
  return (v) => (v as unknown[]).length >= min && (v as unknown[]).length <= max;
}

/** `contains` with its bounds (`v` is an array). */
export function containsCheck(check: Check, min: number, max: number): Check {
  return (v) => {
    let n = 0;
    const list = v as unknown[];
    const unbounded = max === Number.POSITIVE_INFINITY;
    if (unbounded && min === 0) return true;
    for (let i = 0; i < list.length; i++) {
      if (!check(list[i])) continue;
      if (++n > max) return false;
      if (unbounded && n >= min) return true;
    }
    return n >= min;
  };
}

/**
 * `uniqueItems` (`v` is an array). Objects and arrays are bucketed by a canonical encoding that
 * equal values always share, so the check is linear in the array's size; `deepEqual` settles the
 * rare encodings that values which are not equal share.
 */
export function uniqueCheck(v: unknown): boolean {
  const list = v as unknown[];
  if (list.length < 2) return true;
  const primitives = new Set<unknown>();
  const objects = new Map<string, object[]>();
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (typeof item === 'object' && item !== null) {
      const key = canonicalKey(item);
      const bucket = objects.get(key);
      if (bucket === undefined) objects.set(key, [item]);
      else if (bucket.some((prior) => deepEqual(prior, item))) return false;
      else bucket.push(item);
    } else if (!Number.isNaN(item)) {
      if (primitives.has(item)) return false;
      primitives.add(item);
    }
  }
  return true;
}

/**
 * An encoding of a JSON value under which `deepEqual` values are always equal: object keys are
 * sorted, and primitives are tagged by type. Values `deepEqual` tells apart can still collide
 * (`NaN`, values JSON cannot hold), so callers confirm a collision with `deepEqual`.
 */
function canonicalKey(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value !== 'object' || value === null) return `${typeof value}:${String(value)}`;
  if (Array.isArray(value)) {
    let out = '[';
    for (let i = 0; i < value.length; i++) out += `${i === 0 ? '' : ','}${canonicalKey(value[i])}`;
    return `${out}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  let out = '{';
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    out += `${i === 0 ? '' : ','}${JSON.stringify(k)}:${canonicalKey(record[k])}`;
  }
  return `${out}}`;
}

/** `enum`: up to 8 primitives by a scan, more by a Set, objects and arrays by deep equality. */
export function enumCheck(values: readonly unknown[]): Check {
  const primitives = values.filter((x) => typeof x !== 'object' || x === null);
  if (primitives.length === values.length && primitives.length <= 8) {
    return leaf(8, primitives, (v) => {
      for (let i = 0; i < primitives.length; i++) if (primitives[i] === v) return true;
      return false;
    });
  }
  const set = new Set(primitives);
  const objects = values.filter((x) => typeof x === 'object' && x !== null);
  return (v) => set.has(v) || (typeof v === 'object' && objects.some((o) => deepEqual(v, o)));
}

/** `const`. */
export function constCheck(value: unknown): Check {
  if (typeof value !== 'object' || value === null) return leaf(7, value, (v) => v === value);
  return (v) => deepEqual(v, value);
}

/** `anyOf`. */
export function anyCheck(checks: readonly Check[]): Check {
  return (v) => {
    for (let i = 0; i < checks.length; i++) if (checks[i]!(v)) return true;
    return false;
  };
}

/** `oneOf`. */
export function oneCheck(checks: readonly Check[]): Check {
  return (v) => {
    let n = 0;
    for (let i = 0; i < checks.length; i++) if (checks[i]!(v) && ++n > 1) return false;
    return n === 1;
  };
}

/** `not`. */
export function notCheck(check: Check): Check {
  return (v) => !check(v);
}

/** `if`, `then` and `else`. */
export function ifCheck(cond: Check, then: Check, otherwise: Check): Check {
  return (v) => (cond(v) ? then(v) : otherwise(v));
}

/** A union of objects tagged by a const on `key`: the tag selects the one branch that can match. */
export function taggedCheck(
  key: string,
  tags: readonly unknown[],
  checks: readonly Check[],
): Check {
  return (v) => {
    if (!isObject(v)) return false;
    const tag = v[key];
    for (let i = 0; i < tags.length; i++) if (tags[i] === tag) return checks[i]!(v);
    return false;
  };
}

/**
 * JSON equality, as `const`, `enum` and `uniqueItems` compare: the same primitives, arrays with equal
 * items in order, objects with the same keys and equal values (key order does not matter).
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const array = Array.isArray(a);
  if (array !== Array.isArray(b)) return false;
  if (array) {
    const x = a as unknown[];
    const y = b as unknown[];
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (!deepEqual(x[i], y[i])) return false;
    return true;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const keys = Object.keys(x);
  if (keys.length !== Object.keys(y).length) return false;
  for (const k of keys) if (!Object.hasOwn(y, k) || !deepEqual(x[k], y[k])) return false;
  return true;
}
