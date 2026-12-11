// Strict tool schemas. A provider that samples tool arguments against the schema
// guarantees the structure, but its strict dialect wants every property required and no others
// allowed. So an optional property is sent as "its type, or null", and the model sends null to leave
// it out; `fromStrict` takes those nulls back out before the arguments are validated against the
// tool's own schema.
//
// Keywords the provider will not sample against (numeric bounds, `maxItems`, unknown formats) are left
// out of the strict copy; the tool's own schema still enforces them when the call is validated.
// Structures strict sampling cannot express at all (tuples, unions of objects or arrays, open objects,
// recursive references) make the schema unusable for strict, and `toStrict` throws.

import type { Json, JsonObject } from '@tokenfold/util';
import { SchemaError, StrictSchemaError } from './errors.ts';
import { Resolver, schemaDraft } from './resolver.ts';
import type { JsonSchema } from './types.ts';

/** Keywords dropped from a strict copy because providers do not sample against them. */
const DROPPED = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'maxItems',
  'uniqueItems',
  'minContains',
  'maxContains',
  'minProperties',
  'maxProperties',
  'contains',
  'propertyNames',
  'dependentRequired',
  'additionalItems',
  '$id',
  '$schema',
  '$comment',
  'deprecated',
  'readOnly',
  'writeOnly',
  '$defs',
  'definitions',
]);

/** Keywords that may sit beside a `$ref`: they describe and do not constrain. */
const DESCRIBING = new Set([
  'description',
  'title',
  'default',
  'examples',
  '$comment',
  '$schema',
  '$id',
  '$defs',
  'definitions',
]);

/** String formats providers sample against; any other format is dropped. */
const FORMATS = new Set([
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'uri',
  'ipv4',
  'ipv6',
  'uuid',
]);

/** Keywords that make a schema impossible to sample strictly. */
const IMPOSSIBLE = [
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'patternProperties',
  'prefixItems',
  'dependentSchemas',
  'dependencies',
  'unevaluatedProperties',
  'unevaluatedItems',
  '$dynamicRef',
];

function localResolver(schema: JsonSchema): Resolver {
  return new Resolver(schema, schemaDraft(schema, '2020-12'), {}, false);
}

type Node = JsonObject;

/** Converts tool schemas to and from the strict dialect providers sample against. Stateless. */
export class StrictSchemaTransform {
  /**
   * The strict copy of a tool's parameters: every property required (optional ones made nullable),
   * objects closed, local `$ref`s inlined, unsupported limits dropped. Throws `StrictSchemaError`
   * saying why when the schema cannot be expressed. The input is never modified.
   */
  toStrict(parameters: JsonSchema): JsonObject {
    const root = parameters as Json;
    const node = this.#node(root, 'parameters', localResolver(parameters), new Set());
    if (node.type !== 'object')
      throw new StrictSchemaError('parameters: the root is not an object');
    return node;
  }

  /**
   * Arguments sampled against a strict copy, with the nulls that stood for left-out optional
   * properties removed. A null is removed only where the tool's own schema does not allow null.
   */
  fromStrict(value: Json, original: JsonSchema): Json {
    return strip(value, original as Json, localResolver(original));
  }

  #node(value: Json, where: string, resolver: Resolver, seen: ReadonlySet<Node>): Node {
    if (!isNode(value)) throw new StrictSchemaError(`${where}: a boolean schema`);
    if (value.$ref !== undefined) {
      const references = new Set(seen);
      const annotations: Node = {};
      let node = value;
      while (node.$ref !== undefined) {
        if (typeof node.$ref !== 'string')
          throw new StrictSchemaError(`${where}: a $ref that is not a string`);
        if (references.has(node)) throw new StrictSchemaError(`${where}: a recursive $ref`);
        references.add(node);
        for (const [key, entry] of Object.entries(node)) {
          if (key === '$ref') continue;
          if (!DESCRIBING.has(key)) throw new StrictSchemaError(`${where}: a $ref beside ${key}`);
          if (!DROPPED.has(key) && !Object.hasOwn(annotations, key)) annotations[key] = entry;
        }
        const target = resolveLocal(resolver, node, node.$ref);
        if (target === undefined)
          throw new StrictSchemaError(`${where}: an unresolved $ref ${node.$ref}`);
        if (!isNode(target)) throw new StrictSchemaError(`${where}: a $ref to a boolean schema`);
        node = target;
      }
      return { ...this.#node(node, where, resolver, references), ...annotations };
    }
    for (const key of IMPOSSIBLE) {
      if (value[key] !== undefined)
        throw new StrictSchemaError(`${where}: ${key} is not supported`);
    }
    const node: Node = { ...value };
    for (const [key, entry] of Object.entries(value)) {
      if (
        DROPPED.has(key) ||
        (key === 'minItems' && entry !== 0 && entry !== 1) ||
        (key === 'format' && (typeof entry !== 'string' || !FORMATS.has(entry)))
      )
        delete node[key];
    }
    const literal = node.const;
    if (literal !== undefined && (literal === null || typeof literal !== 'object')) {
      if (node.enum !== undefined && (!Array.isArray(node.enum) || !node.enum.includes(literal)))
        throw new StrictSchemaError(`${where}: const is excluded by enum`);
      node.enum = [literal];
      delete node.const;
    }
    if (node.type === undefined && node.anyOf === undefined && node.enum === undefined) {
      throw new StrictSchemaError(`${where}: a schema without a type`);
    }
    if (node.anyOf !== undefined) {
      if (!Array.isArray(node.anyOf) || node.anyOf.length === 0) {
        throw new StrictSchemaError(`${where}: an empty anyOf`);
      }
      node.anyOf = node.anyOf.map((variant, i) => {
        const shape = this.#node(variant, `${where}.anyOf[${i}]`, resolver, seen);
        if (structured(shape))
          throw new StrictSchemaError(`${where}: a union of objects or arrays`);
        return shape;
      });
    }
    if (node.items !== undefined) {
      if (Array.isArray(node.items)) throw new StrictSchemaError(`${where}: a tuple`);
      node.items = this.#node(node.items, `${where}.items`, resolver, seen);
    }
    if (node.type !== 'object') {
      if (node.properties !== undefined) {
        throw new StrictSchemaError(`${where}: properties without type object`);
      }
      return node;
    }
    if (node.additionalProperties !== undefined && node.additionalProperties !== false) {
      throw new StrictSchemaError(`${where}: an object open to other properties`);
    }
    const properties = isNode(node.properties) ? node.properties : {};
    if (node.required !== undefined && !Array.isArray(node.required))
      throw new StrictSchemaError(`${where}: required must be an array`);
    const required = new Set(node.required ?? []);
    for (const key of required) {
      if (typeof key !== 'string' || !Object.hasOwn(properties, key))
        throw new StrictSchemaError(`${where}: required property has no declared schema`);
    }
    const strictProperties = Object.fromEntries(
      Object.entries(properties).map(([key, property]) => {
        const converted = this.#node(property, `${where}.${key}`, resolver, seen);
        const strictProperty =
          required.has(key) || allowsNull(converted, resolver)
            ? converted
            : { anyOf: [converted, { type: 'null' }] };
        return [key, strictProperty] as const;
      }),
    );
    node.properties = strictProperties;
    node.required = Object.keys(strictProperties);
    node.additionalProperties = false;
    return node;
  }
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function structured(node: Node): boolean {
  return (
    node.type === 'object' ||
    node.type === 'array' ||
    (Array.isArray(node.type) && (node.type.includes('object') || node.type.includes('array'))) ||
    node.properties !== undefined ||
    node.items !== undefined
  );
}

function allowsNull(schema: Json, resolver: Resolver, seen = new Set<Node>()): boolean {
  const node = follow(schema, resolver);
  if (!isNode(node)) return node === true;
  if (node.$ref !== undefined || seen.has(node)) return false;
  if (
    node.type !== undefined &&
    node.type !== 'null' &&
    !(Array.isArray(node.type) && node.type.includes('null'))
  )
    return false;
  if (Array.isArray(node.enum) && !node.enum.includes(null)) return false;
  if (Object.hasOwn(node, 'const') && node.const !== null) return false;
  if (!Array.isArray(node.anyOf)) return true;
  seen.add(node);
  const accepted = node.anyOf.some((variant) => allowsNull(variant, resolver, seen));
  seen.delete(node);
  return accepted;
}

function resolveLocal(resolver: Resolver, node: Node, ref: string): Json | undefined {
  if (!ref.startsWith('#')) return undefined;
  resolver.ensureIndexed();
  try {
    return resolver.resolve(ref, resolver.baseOf.get(node) ?? resolver.rootBase).node as Json;
  } catch (error) {
    if (error instanceof SchemaError) return undefined;
    throw error;
  }
}

function follow(schema: Json, resolver: Resolver): Json {
  let node = schema;
  if (!isNode(node) || typeof node.$ref !== 'string') return node;
  const seen = new Set<Node>();
  while (isNode(node) && typeof node.$ref === 'string' && !seen.has(node)) {
    seen.add(node);
    const target = resolveLocal(resolver, node, node.$ref);
    if (target === undefined) break;
    node = target;
  }
  return node;
}

function strip(value: Json, schema: Json, resolver: Resolver): Json {
  const node = follow(schema, resolver);
  if (Array.isArray(value)) {
    return isNode(node) && node.items !== undefined && !Array.isArray(node.items)
      ? value.map((item) => strip(item, node.items as Json, resolver))
      : value;
  }
  if (!isNode(value) || !isNode(node)) return value;
  const properties = isNode(node.properties) ? node.properties : undefined;
  if (!properties) return value;
  const required = new Set(Array.isArray(node.required) ? node.required : []);
  const out: [string, Json][] = [];
  for (const [key, entry] of Object.entries(value)) {
    const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (
      entry === null &&
      !required.has(key) &&
      property !== undefined &&
      !allowsNull(property, resolver)
    )
      continue;
    out.push([key, property === undefined ? entry : strip(entry, property, resolver)]);
  }
  return Object.fromEntries(out);
}
