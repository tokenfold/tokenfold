// Issues of a failed value (adapted from pi-schema; see NOTICE): a walk over the schema that reports
// each failing keyword at the value it failed on. It runs only for values that failed the check,
// using the compiler's checks for subschemas.

import { clip } from '@tokenfold/util';
import { type AnnotatingCheck, newAnnotations } from './annotations.ts';
import {
  codePoints,
  constCheck,
  containsCheck,
  enumCheck,
  isMultiple,
  isObject,
  NEVER,
  TYPE_CHECKS,
  uniqueCheck,
} from './checks.ts';
import type { Compiler } from './compiler.ts';
import { isSchemaObject } from './resolver.ts';
import type { SchemaObject, ValidationIssue } from './types.ts';

type Push = (keyword: string, message: string, at?: string) => void;

/** Stops the walk once enough issues are collected. */
const ISSUES_FULL: unique symbol = Symbol('issues_full');

/** Explains failures of one compiled schema. */
export class Explainer {
  readonly #c: Compiler;
  readonly #schema: unknown;
  readonly #maxIssues: number;
  readonly #evaluated = new WeakMap<SchemaObject, AnnotatingCheck>();
  #memo: Map<object, Map<object, { path: string; issues: ValidationIssue[] }>> | undefined;

  constructor(compiler: Compiler, schema: unknown, maxIssues: number) {
    this.#c = compiler;
    this.#schema = schema;
    this.#maxIssues = maxIssues;
  }

  /** The issues of `value`, at least one (`value` failed the check), at most `maxIssues`. */
  issues(value: unknown): ValidationIssue[] {
    const out: ValidationIssue[] = [];
    try {
      this.#walk(this.#schema, this.#c.r.rootBase, value, '', out);
    } catch (error) {
      if (error !== ISSUES_FULL) throw error;
    } finally {
      this.#memo = undefined;
    }
    if (out.length === 0) out.push({ path: '', keyword: 'schema', message: 'invalid' });
    return out.slice(0, this.#maxIssues);
  }

  #ok(node: unknown, base: string, v: unknown): boolean {
    return this.#c.check(node, base)(v);
  }

  #add(out: ValidationIssue[], issue: ValidationIssue): void {
    out.push(issue);
    if (out.length >= this.#maxIssues) throw ISSUES_FULL;
  }

  // For $dynamicRef schemas this check runs outside the original dynamic scope, so their issues are approximate.
  #walk(node: unknown, base: string, v: unknown, path: string, out: ValidationIssue[]): void {
    if (node === true) return;
    if (node === false) {
      this.#add(out, { path, keyword: 'false', message: 'no value is allowed here' });
      return;
    }
    if (!isSchemaObject(node)) return;
    const b = this.#c.r.baseFor(node, base);
    if (this.#ok(node, b, v)) return;
    const start = out.length;
    const push: Push = (keyword, message, at = path) =>
      this.#add(out, { path: at, keyword, message });
    if (this.#c.draft === '7' && typeof node.$ref === 'string') {
      this.#walkRef(node.$ref, b, v, path, out);
      return;
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      const checks = types.map(
        (t) => (typeof t === 'string' ? TYPE_CHECKS.get(t) : undefined) ?? NEVER,
      );
      if (!checks.some((check) => check(v))) {
        push('type', `expected ${types.join(' or ')}, got ${typeName(v)}`);
        return;
      }
    }
    if (Array.isArray(node.enum) && !enumCheck(node.enum)(v)) {
      push('enum', `expected one of ${listValues(node.enum)}`);
    }
    if (Object.hasOwn(node, 'const') && !constCheck(node.const)(v)) {
      push('const', `expected ${quote(node.const)}`);
    }
    if (typeof v === 'string') this.#walkString(node, v, push);
    if (typeof v === 'number') walkNumber(node, v, push);
    if (isObject(v)) this.#walkObject(node, b, v, path, out, push);
    if (Array.isArray(v)) this.#walkArray(node, b, v, path, out, push);
    if (Array.isArray(node.allOf)) for (const s of node.allOf) this.#walk(s, b, v, path, out);
    if (Array.isArray(node.anyOf)) this.#walkUnion(node.anyOf, b, v, path, out, false);
    if (Array.isArray(node.oneOf)) this.#walkUnion(node.oneOf, b, v, path, out, true);
    if (node.not !== undefined && this.#ok(node.not, b, v)) {
      push('not', 'must not match the schema in not');
    }
    if (node.if !== undefined) {
      const branch = this.#ok(node.if, b, v) ? node.then : node.else;
      if (branch !== undefined) this.#walk(branch, b, v, path, out);
    }
    if (typeof node.$ref === 'string') this.#walkRef(node.$ref, b, v, path, out);
    if (
      out.length === start &&
      (node.unevaluatedProperties !== undefined || node.unevaluatedItems !== undefined)
    ) {
      this.#walkUnevaluated(node, b, v, path, out);
    }
    if (out.length === start && typeof node.$dynamicRef === 'string') {
      push('$dynamicRef', 'does not match the dynamically referenced schema');
    }
  }

  #walkRef(ref: string, base: string, v: unknown, path: string, out: ValidationIssue[]): void {
    const target = this.#c.r.resolve(ref, base);
    if (target.node === false && this.#c.r.isUnresolved(ref, base)) {
      this.#add(out, { path, keyword: '$ref', message: 'unresolved schema reference' });
      return;
    }
    if (!isSchemaObject(target.node) || typeof v !== 'object' || v === null) {
      this.#walk(target.node, target.base, v, path, out);
      return;
    }
    // A recursive union explains each branch to pick the one to blame; memoizing per target and value
    // keeps that from repeating the same subtrees exponentially.
    this.#memo ??= new Map();
    let values = this.#memo.get(target.node);
    const known = values?.get(v);
    if (known !== undefined && known.path === path) {
      for (const issue of known.issues) this.#add(out, issue);
      return;
    }
    const issues: ValidationIssue[] = [];
    try {
      this.#walk(target.node, target.base, v, path, issues);
    } catch (error) {
      if (error !== ISSUES_FULL) throw error;
    }
    if (values === undefined) {
      values = new Map();
      this.#memo.set(target.node, values);
    }
    values.set(v, { path, issues });
    for (const issue of issues) this.#add(out, issue);
  }

  #walkString(node: SchemaObject, v: string, push: Push): void {
    const n = codePoints(v);
    if (typeof node.minLength === 'number' && n < node.minLength) {
      push('minLength', `expected at least ${node.minLength} characters`);
    }
    if (typeof node.maxLength === 'number' && n > node.maxLength) {
      push('maxLength', `expected at most ${node.maxLength} characters`);
    }
    if (typeof node.pattern === 'string') {
      const pattern = this.#c.regexes.get(node.pattern);
      if (!pattern.fits(v)) {
        push('pattern', `is too long to test against the pattern (over ${pattern.maxInputLength})`);
      } else if (!pattern.test(v)) {
        push('pattern', `expected to match ${clip(node.pattern, QUOTED_CHARS)}`);
      }
    }
    const formats = this.#c.formats;
    const format =
      formats !== undefined &&
      typeof node.format === 'string' &&
      Object.hasOwn(formats, node.format)
        ? formats[node.format]
        : undefined;
    if (format !== undefined && !format(v)) push('format', `expected format ${node.format}`);
  }

  #walkObject(
    node: SchemaObject,
    b: string,
    v: Record<string, unknown>,
    path: string,
    out: ValidationIssue[],
    push: Push,
  ): void {
    const properties = isSchemaObject(node.properties) ? node.properties : {};
    const required = Array.isArray(node.required) ? node.required : [];
    for (const k of required) {
      if (typeof k !== 'string') continue;
      if (!Object.hasOwn(v, k) || v[k] === undefined) push('required', 'missing', pointer(path, k));
    }
    for (const k of Object.keys(properties)) {
      if (Object.hasOwn(v, k) && v[k] !== undefined) {
        this.#walk(properties[k], b, v[k], pointer(path, k), out);
      }
    }
    const patterns = isSchemaObject(node.patternProperties)
      ? Object.entries(node.patternProperties)
      : [];
    for (const k of Object.keys(v)) {
      let matched = Object.hasOwn(properties, k);
      for (const [p, s] of patterns) {
        if (this.#c.regexes.get(p).test(k)) {
          matched = true;
          this.#walk(s, b, v[k], pointer(path, k), out);
        }
      }
      if (!matched && node.additionalProperties !== undefined) {
        if (node.additionalProperties === false) {
          push('additionalProperties', 'unknown field', pointer(path, k));
        } else this.#walk(node.additionalProperties, b, v[k], pointer(path, k), out);
      }
      if (node.propertyNames !== undefined && !this.#ok(node.propertyNames, b, k)) {
        push('propertyNames', 'invalid property name', pointer(path, k));
      }
    }
    const count = Object.keys(v).length;
    if (typeof node.minProperties === 'number' && count < node.minProperties) {
      push('minProperties', `expected at least ${node.minProperties} properties`);
    }
    if (typeof node.maxProperties === 'number' && count > node.maxProperties) {
      push('maxProperties', `expected at most ${node.maxProperties} properties`);
    }
    const dependencies: Record<string, unknown> = {
      ...(this.#c.draft === '7' || !isSchemaObject(node.dependentRequired)
        ? {}
        : node.dependentRequired),
      ...(isSchemaObject(node.dependencies) ? node.dependencies : {}),
    };
    for (const [k, d] of Object.entries(dependencies)) {
      if (!Object.hasOwn(v, k)) continue;
      if (!Array.isArray(d)) this.#walk(d, b, v, path, out);
      else {
        for (const r of d) {
          if (typeof r === 'string' && !Object.hasOwn(v, r)) {
            push(
              'dependentRequired',
              `required when ${clip(k, QUOTED_CHARS)} is present`,
              pointer(path, r),
            );
          }
        }
      }
    }
    if (this.#c.draft !== '7' && isSchemaObject(node.dependentSchemas)) {
      for (const [k, s] of Object.entries(node.dependentSchemas)) {
        if (Object.hasOwn(v, k)) this.#walk(s, b, v, path, out);
      }
    }
  }

  #walkArray(
    node: SchemaObject,
    b: string,
    v: unknown[],
    path: string,
    out: ValidationIssue[],
    push: Push,
  ): void {
    let prefix: readonly unknown[] = [];
    let rest: unknown;
    if (Array.isArray(node.items)) {
      prefix = node.items;
      rest = node.additionalItems;
    } else {
      if (this.#c.draft !== '7' && Array.isArray(node.prefixItems)) prefix = node.prefixItems;
      rest = node.items;
    }
    const checked =
      rest === undefined || rest === true ? Math.min(prefix.length, v.length) : v.length;
    for (let i = 0; i < checked; i++) {
      const s = i < prefix.length ? prefix[i] : rest;
      if (s !== undefined) this.#walk(s, b, v[i], `${path}/${i}`, out);
    }
    if (typeof node.minItems === 'number' && v.length < node.minItems) {
      push('minItems', `expected at least ${node.minItems} items`);
    }
    if (typeof node.maxItems === 'number' && v.length > node.maxItems) {
      push('maxItems', `expected at most ${node.maxItems} items`);
    }
    if (node.uniqueItems === true && !uniqueCheck(v)) push('uniqueItems', 'expected unique items');
    if (node.contains !== undefined) {
      const draft7 = this.#c.draft === '7';
      const min = draft7 || typeof node.minContains !== 'number' ? 1 : node.minContains;
      const max =
        draft7 || typeof node.maxContains !== 'number'
          ? Number.POSITIVE_INFINITY
          : node.maxContains;
      if (!containsCheck(this.#c.check(node.contains, b), min, max)(v)) {
        push('contains', containsMessage(min, max));
      }
    }
  }

  #walkUnion(
    branches: readonly unknown[],
    b: string,
    v: unknown,
    path: string,
    out: ValidationIssue[],
    exactlyOne: boolean,
  ): void {
    const matches = branches.filter((s) => this.#ok(s, b, v)).length;
    if (matches === 1 || (!exactlyOne && matches > 0)) return;
    const keyword = exactlyOne ? 'oneOf' : 'anyOf';
    if (matches > 1) {
      this.#add(out, { path, keyword, message: 'matches more than one alternative' });
      return;
    }
    // A tagged union reports the branch its tag selects.
    const tag = this.#tagOf(branches, b);
    if (tag !== undefined && isObject(v)) {
      const i = tag.values.indexOf(v[tag.key]);
      if (i < 0) {
        this.#add(out, {
          path: pointer(path, tag.key),
          keyword,
          message: `expected one of ${listValues(tag.values)}`,
        });
      } else this.#walk(branches[i], b, v, path, out);
      return;
    }
    // Otherwise blame the branch that declares most of the object's properties, then the one whose
    // first issue is deepest.
    let best: { issues: ValidationIssue[]; declared: number } | undefined;
    for (const s of branches) {
      const issues: ValidationIssue[] = [];
      try {
        this.#walk(s, b, v, path, issues);
      } catch (error) {
        if (error !== ISSUES_FULL) throw error;
      }
      const first = issues[0];
      if (first === undefined) continue;
      const declared = isObject(v) ? this.#declaredKeys(s, b, v) : 0;
      const better =
        best === undefined ||
        declared > best.declared ||
        (declared === best.declared && first.path.length > (best.issues[0]?.path.length ?? 0));
      if (better) best = { issues, declared };
    }
    const chosen = best?.issues ?? [{ path, keyword, message: 'matches no alternative' }];
    for (const issue of chosen) this.#add(out, issue);
  }

  #declaredKeys(s: unknown, b: string, v: Record<string, unknown>): number {
    const node =
      isSchemaObject(s) && typeof s.$ref === 'string'
        ? this.#c.r.resolve(s.$ref, this.#c.r.baseFor(s, b)).node
        : s;
    const properties =
      isSchemaObject(node) && isSchemaObject(node.properties) ? node.properties : {};
    return Object.keys(v).filter((k) => Object.hasOwn(properties, k)).length;
  }

  #tagOf(branches: readonly unknown[], b: string): { key: string; values: unknown[] } | undefined {
    const resolved = branches.map((s) =>
      isSchemaObject(s) && typeof s.$ref === 'string'
        ? this.#c.r.resolve(s.$ref, this.#c.r.baseFor(s, b)).node
        : s,
    );
    const first = resolved[0];
    if (!isSchemaObject(first) || !isSchemaObject(first.properties)) return undefined;
    for (const key of Object.keys(first.properties)) {
      const values = resolved.map((s) => {
        const tag =
          isSchemaObject(s) && isSchemaObject(s.properties) ? s.properties[key] : undefined;
        return isSchemaObject(tag) ? tag.const : undefined;
      });
      const primitive = values.every(
        (x) => x !== undefined && (typeof x !== 'object' || x === null),
      );
      if (primitive && new Set(values).size === values.length) return { key, values };
    }
    return undefined;
  }

  #walkUnevaluated(
    node: SchemaObject,
    b: string,
    v: unknown,
    path: string,
    out: ValidationIssue[],
  ): void {
    const { unevaluatedProperties, unevaluatedItems } = node;
    let evaluated = this.#evaluated.get(node);
    if (evaluated === undefined) {
      // `b` already applies the node's `$id`; the copy must not apply it again.
      const { unevaluatedProperties: _props, unevaluatedItems: _items, $id: _id, ...rest } = node;
      evaluated = this.#c.annotating(rest, b);
      this.#evaluated.set(node, evaluated);
    }
    const a = newAnnotations();
    evaluated(v, a);
    if (isObject(v) && unevaluatedProperties !== undefined && !a.allProps) {
      for (const k of Object.keys(v)) {
        if (a.props?.has(k)) continue;
        if (unevaluatedProperties === false) {
          this.#add(out, {
            path: pointer(path, k),
            keyword: 'unevaluatedProperties',
            message: 'unknown field',
          });
        } else this.#walk(unevaluatedProperties, b, v[k], pointer(path, k), out);
      }
    }
    if (Array.isArray(v) && unevaluatedItems !== undefined && !a.allItems) {
      for (let i = a.items; i < v.length; i++) {
        if (a.indexes?.has(i)) continue;
        if (unevaluatedItems === false) {
          this.#add(out, {
            path: `${path}/${i}`,
            keyword: 'unevaluatedItems',
            message: 'unexpected item',
          });
        } else this.#walk(unevaluatedItems, b, v[i], `${path}/${i}`, out);
      }
    }
  }
}

function walkNumber(node: SchemaObject, v: number, push: Push): void {
  const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf } = node;
  if (typeof minimum === 'number' && v < minimum) push('minimum', `expected >= ${minimum}`);
  if (typeof maximum === 'number' && v > maximum) push('maximum', `expected <= ${maximum}`);
  if (typeof exclusiveMinimum === 'number' && v <= exclusiveMinimum) {
    push('exclusiveMinimum', `expected > ${exclusiveMinimum}`);
  }
  if (typeof exclusiveMaximum === 'number' && v >= exclusiveMaximum) {
    push('exclusiveMaximum', `expected < ${exclusiveMaximum}`);
  }
  if (typeof multipleOf === 'number' && !isMultiple(v, multipleOf)) {
    push('multipleOf', `expected a multiple of ${multipleOf}`);
  }
}

// Enum issues name the allowed values; a long list is cut so the message stays readable.
const LISTED_VALUES = 20;

// Values, patterns and path segments in issues are clipped, so a huge schema or value cannot make
// an issue huge.
const QUOTED_CHARS = 200;
const LISTED_CHARS = 500;

function quote(value: unknown): string {
  return clip(JSON.stringify(value) ?? String(value), QUOTED_CHARS);
}

function listValues(values: readonly unknown[]): string {
  const more =
    values.length > LISTED_VALUES ? `, ... and ${values.length - LISTED_VALUES} more` : '';
  const listed = values
    .slice(0, LISTED_VALUES)
    .map((v) => clip(JSON.stringify(v) ?? String(v), 100))
    .join(',');
  return `[${clip(listed, LISTED_CHARS)}${more}]`;
}

function containsMessage(min: number, max: number): string {
  if (max === Number.POSITIVE_INFINITY) {
    return `expected at least ${min} matching ${min === 1 ? 'item' : 'items'}`;
  }
  if (min === 0) return `expected at most ${max} matching ${max === 1 ? 'item' : 'items'}`;
  return `expected between ${min} and ${max} matching items`;
}

/** `path` extended by one segment, escaped as JSON Pointer; a segment is clipped to 200 characters. */
function pointer(path: string, key: string | number): string {
  return `${path}/${clip(String(key), QUOTED_CHARS).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number' && Number.isInteger(v)) return 'integer';
  if (typeof v === 'number' && !Number.isFinite(v)) return String(v);
  return typeof v;
}
