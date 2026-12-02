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
import { StrictSchemaError } from './errors.ts';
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

const MAX_REF_HOPS = 32;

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
    const node = this.#node(root, 'parameters', root, new Set());
    if (node.type !== 'object')
      throw new StrictSchemaError('parameters: the root is not an object');
    return node;
  }

  /**
   * Arguments sampled against a strict copy, with the nulls that stood for left-out optional
   * properties removed. A null is removed only where the tool's own schema does not allow null.
   */
  fromStrict(value: Json, original: JsonSchema): Json {
    return strip(value, original as Json, original as Json);
  }

  #node(value: Json, where: string, root: Json, seen: ReadonlySet<string>): Node {
    if (!isNode(value)) throw new StrictSchemaError(`${where}: a boolean schema`);
    const inlined = inline(value, root, where, seen);
    if (inlined) return this.#node(inlined.node, where, root, inlined.seen);
    for (const key of IMPOSSIBLE) {
      if (value[key] !== undefined)
        throw new StrictSchemaError(`${where}: ${key} is not supported`);
    }
    const node: Node = {};
    for (const [key, entry] of Object.entries(value)) {
      if (DROPPED.has(key)) continue;
      if (key === 'minItems' && entry !== 0 && entry !== 1) continue;
      if (key === 'format' && (typeof entry !== 'string' || !FORMATS.has(entry))) continue;
      node[key] = entry;
    }
    if (node.type === undefined && node.anyOf === undefined && node.enum === undefined) {
      throw new StrictSchemaError(`${where}: a schema without a type`);
    }
    if (node.anyOf !== undefined) {
      if (!Array.isArray(node.anyOf) || node.anyOf.length === 0) {
        throw new StrictSchemaError(`${where}: an empty anyOf`);
      }
      node.anyOf = node.anyOf.map((variant, i) => {
        const shape = isNode(variant)
          ? (inline(variant, root, where, seen)?.node ?? variant)
          : variant;
        if (isNode(shape) && structured(shape)) {
          throw new StrictSchemaError(`${where}: a union of objects or arrays`);
        }
        return this.#node(variant, `${where}.anyOf[${i}]`, root, seen);
      });
    }
    if (node.items !== undefined) {
      if (Array.isArray(node.items)) throw new StrictSchemaError(`${where}: a tuple`);
      node.items = this.#node(node.items, `${where}.items`, root, seen);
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
    const required = new Set(
      Array.isArray(node.required) ? node.required.filter((k) => typeof k === 'string') : [],
    );
    const strictProperties: Node = {};
    for (const [key, property] of Object.entries(properties)) {
      const converted = this.#node(property, `${where}.${key}`, root, seen);
      strictProperties[key] =
        required.has(key) || allowsNull(converted)
          ? converted
          : { anyOf: [converted, { type: 'null' }] };
    }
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

function allowsNull(node: Json): boolean {
  return (
    isNode(node) &&
    (node.type === 'null' ||
      (Array.isArray(node.type) && node.type.includes('null')) ||
      (Array.isArray(node.enum) && node.enum.includes(null)) ||
      (Array.isArray(node.anyOf) && node.anyOf.some(allowsNull)))
  );
}

/** A `$ref` node replaced by its target, keeping its own description; undefined for other nodes. */
function inline(
  value: Node,
  root: Json,
  where: string,
  seen: ReadonlySet<string>,
): { node: Node; seen: ReadonlySet<string> } | undefined {
  const ref = value.$ref;
  if (ref === undefined) return undefined;
  if (typeof ref !== 'string') throw new StrictSchemaError(`${where}: a $ref that is not a string`);
  if (seen.has(ref)) throw new StrictSchemaError(`${where}: a recursive $ref`);
  for (const key of Object.keys(value)) {
    if (key !== '$ref' && !DESCRIBING.has(key)) {
      throw new StrictSchemaError(`${where}: a $ref beside ${key}`);
    }
  }
  const target = resolveLocal(root, ref);
  if (target === undefined) throw new StrictSchemaError(`${where}: an unresolved $ref ${ref}`);
  if (!isNode(target)) throw new StrictSchemaError(`${where}: a $ref to a boolean schema`);
  const { $ref: _ref, ...described } = value;
  return { node: { ...target, ...described }, seen: new Set([...seen, ref]) };
}

/** A local `$ref` (`#` or `#/json/pointer`) within `root`; undefined for anything else. */
function resolveLocal(root: Json, ref: string): Json | undefined {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  let node: Json | undefined = root;
  for (const raw of ref.slice(2).split('/')) {
    let key: string;
    try {
      key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    } catch {
      return undefined;
    }
    if (!isNode(node) || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

function follow(schema: Json, root: Json): Json {
  let node = schema;
  for (let hops = 0; hops < MAX_REF_HOPS && isNode(node) && typeof node.$ref === 'string'; hops++) {
    const target = resolveLocal(root, node.$ref);
    if (target === undefined) return node;
    node = target;
  }
  return node;
}

function strip(value: Json, schema: Json, root: Json): Json {
  const node = follow(schema, root);
  if (Array.isArray(value)) {
    return isNode(node) && node.items !== undefined && !Array.isArray(node.items)
      ? value.map((item) => strip(item, node.items as Json, root))
      : value;
  }
  if (!isNode(value) || !isNode(node)) return value;
  const properties = isNode(node.properties) ? node.properties : undefined;
  if (!properties) return value;
  const required = new Set(Array.isArray(node.required) ? node.required : []);
  const out: Node = {};
  for (const [key, entry] of Object.entries(value)) {
    const declared = properties[key];
    const property = declared === undefined ? undefined : follow(declared, root);
    const nullable =
      property !== undefined &&
      (allowsNull(property) ||
        (isNode(property) &&
          Array.isArray(property.anyOf) &&
          property.anyOf.some((variant) => allowsNull(follow(variant, root)))));
    if (entry === null && !required.has(key) && property !== undefined && !nullable) continue;
    out[key] = property === undefined ? entry : strip(entry, property, root);
  }
  return out;
}
