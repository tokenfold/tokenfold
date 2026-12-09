// Reference resolution for one compile (adapted from pi-schema; see NOTICE): schema resources, anchors
// and JSON Pointers over the root schema and the registered documents.

import { SchemaError } from './errors.ts';
import type { Draft, JsonSchema, SchemaObject } from './types.ts';

const DRAFT_7 = /^https?:\/\/json-schema\.org\/draft-07\/schema#?$/;
const DRAFT_2020 = /^https?:\/\/json-schema\.org\/draft\/2020-12\/schema#?$/;

export function schemaDraft(schema: JsonSchema, fallback: Draft): Draft {
  if (!isSchemaObject(schema) || typeof schema.$schema !== 'string') return fallback;
  if (DRAFT_7.test(schema.$schema)) return '7';
  if (DRAFT_2020.test(schema.$schema)) return '2020-12';
  return fallback;
}

/** A schema and the base URI its references resolve against. */
export interface Resolved {
  readonly node: unknown;
  readonly base: string;
}

/** The base URI of a root schema without `$id`; relative references resolve against it. */
export const DEFAULT_BASE = 'https://json-schema.invalid/root.json';

/**
 * Resolves references in the root schema and the registered documents. The schema is indexed on the
 * first reference or the first `$id` a walker meets, so a schema with neither is never walked.
 */
export class Resolver {
  readonly draft: Draft;
  readonly rootBase: string = DEFAULT_BASE;
  /** Schema object to the base URI it was indexed under. */
  readonly baseOf: Map<object, string> = new Map();
  /** URI (with a `#name` fragment) of every `$dynamicAnchor`, to its schema. */
  readonly dynamicAnchors: Map<string, SchemaObject> = new Map();
  readonly #root: JsonSchema;
  readonly #documents: Readonly<Record<string, JsonSchema>>;
  readonly #rejectUnresolved: boolean;
  readonly #registry = new Map<string, JsonSchema>();
  readonly #unresolved = new Set<string>();
  readonly #resources = new Map<string, unknown>();
  readonly #anchors = new Map<string, SchemaObject>();
  #indexed = false;

  constructor(
    root: JsonSchema,
    draft: Draft,
    documents: Readonly<Record<string, JsonSchema>>,
    rejectUnresolved: boolean,
  ) {
    this.draft = draft;
    this.#root = root;
    this.#documents = documents;
    this.#rejectUnresolved = rejectUnresolved;
  }

  /** The base URI of `node`, whose parent has `base`: its `$id` changes it, unless draft 7 makes the `$id` inert. */
  baseFor(node: SchemaObject, base: string): string {
    let indexed = this.baseOf.get(node);
    if (indexed !== undefined) return indexed;
    const id = node.$id;
    if (typeof id !== 'string') return base;
    if (!this.#indexed) {
      this.ensureIndexed();
      indexed = this.baseOf.get(node);
      if (indexed !== undefined) return indexed;
    }
    if (this.draft === '7' && (typeof node.$ref === 'string' || id.startsWith('#'))) return base;
    return documentOf(resolveUri(id, base));
  }

  ensureIndexed(): void {
    if (this.#indexed) return;
    this.#indexed = true;
    for (const [uri, schema] of Object.entries(this.#documents)) {
      this.#registry.set(documentOf(resolveUri(uri, DEFAULT_BASE)), schema);
    }
    this.#resources.set(DEFAULT_BASE, this.#root);
    this.#index(this.#root, DEFAULT_BASE);
  }

  /**
   * The schema a reference names, with the base URI it compiles under. Throws `SchemaError` if it
   * names nothing, unless unresolved references are set to reject (then it resolves to `false`).
   */
  resolve(ref: string, base: string): Resolved {
    this.ensureIndexed();
    if (!this.#rejectUnresolved) return this.#find(ref, base);
    try {
      return this.#find(ref, base);
    } catch {
      this.#unresolved.add(resolveUri(ref, base));
      return { node: false, base };
    }
  }

  isUnresolved(ref: string, base: string): boolean {
    return this.#unresolved.has(resolveUri(ref, base));
  }

  isResource(node: object, base: string): boolean {
    this.ensureIndexed();
    return this.#resources.get(base) === node;
  }

  #find(ref: string, base: string): Resolved {
    const uri = resolveUri(ref, base);
    const doc = documentOf(uri);
    let fragment = '';
    if (uri.length > doc.length) {
      try {
        fragment = decodeURIComponent(uri.slice(doc.length + 1));
      } catch (cause) {
        throw new SchemaError(`Invalid $ref ${ref}`, '', { cause });
      }
    }
    const root = this.#resources.has(doc) ? this.#resources.get(doc) : this.#load(doc);
    if (root === undefined) {
      throw new SchemaError(`Unresolved $ref ${ref}: no schema is registered for ${doc}`);
    }
    if (fragment === '') return { node: root, base: doc };
    if (fragment.startsWith('/')) return this.#pointer(root, doc, fragment, ref);
    const target = this.#anchors.get(`${doc}#${fragment}`);
    if (target === undefined)
      throw new SchemaError(`Unresolved $ref ${ref}: no anchor ${fragment}`);
    return { node: target, base: this.baseOf.get(target) ?? doc };
  }

  // Walks only keywords that hold subschemas: an `$id` inside `enum`, `const` or an unknown keyword names nothing.
  #index(node: unknown, base: string): void {
    if (!isSchemaObject(node) || this.baseOf.has(node)) return;
    let b = base;
    // In draft 7 a `$ref` makes every sibling keyword, `$id` included, inert.
    const refOnly = this.draft === '7' && typeof node.$ref === 'string';
    if (!refOnly && typeof node.$id === 'string') {
      if (this.draft === '7' && node.$id.startsWith('#')) {
        this.#anchors.set(documentOf(b) + node.$id, node);
      } else {
        const uri = resolveUri(node.$id, b);
        b = documentOf(uri);
        this.#resources.set(b, node);
        if (uri.length > b.length + 1) this.#anchors.set(uri, node);
      }
    }
    this.baseOf.set(node, b);
    if (refOnly) return;
    if (this.draft !== '7') {
      if (typeof node.$anchor === 'string') this.#anchors.set(`${b}#${node.$anchor}`, node);
      if (typeof node.$dynamicAnchor === 'string') {
        this.#anchors.set(`${b}#${node.$dynamicAnchor}`, node);
        this.dynamicAnchors.set(`${b}#${node.$dynamicAnchor}`, node);
      }
    }
    for (const child of subschemas(node)) this.#index(child, b);
  }

  #load(doc: string): JsonSchema | undefined {
    const schema = this.#registry.get(doc);
    if (schema === undefined) return undefined;
    this.#resources.set(doc, schema);
    this.#index(schema, doc);
    return schema;
  }

  #pointer(root: unknown, base: string, fragment: string, ref: string): Resolved {
    let node = root;
    let b = base;
    for (const raw of fragment.split('/').slice(1)) {
      const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
      node =
        typeof node === 'object' && node !== null && Object.hasOwn(node, key)
          ? (node as SchemaObject)[key]
          : undefined;
      if (node === undefined) throw new SchemaError(`Unresolved $ref ${ref}`);
      if (typeof node === 'object' && node !== null) b = this.baseOf.get(node) ?? b;
    }
    return { node, base: b };
  }
}

/** Keywords whose value is one subschema. */
export const SCHEMA_KEYWORDS: readonly string[] = [
  'additionalProperties',
  'propertyNames',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'unevaluatedProperties',
  'unevaluatedItems',
  'additionalItems',
  'contentSchema',
  'items',
];

/** Keywords whose value maps names to subschemas. */
export const MAP_KEYWORDS: readonly string[] = [
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
];

/** Keywords whose value is a list of subschemas. */
export const ARRAY_KEYWORDS: readonly string[] = [
  'allOf',
  'anyOf',
  'oneOf',
  'prefixItems',
  'items',
];

/** Every direct subschema of `node`, with the JSON Pointer segment that reaches it. */
export function* subschemas(node: SchemaObject): Generator<unknown> {
  for (const [, child] of subschemaEntries(node)) yield child;
}

/** Every direct subschema of `node` and the pointer segments that reach it. */
export function* subschemaEntries(node: SchemaObject): Generator<[string, unknown]> {
  for (const key of SCHEMA_KEYWORDS) {
    const child = node[key];
    if (child !== undefined && !Array.isArray(child)) yield [escapeSegment(key), child];
  }
  for (const key of MAP_KEYWORDS) {
    const map = node[key];
    if (!isSchemaObject(map)) continue;
    for (const k of Object.keys(map)) {
      // A draft-7 `dependencies` entry may be a list of names rather than a schema.
      if (key === 'dependencies' && Array.isArray(map[k])) continue;
      yield [`${escapeSegment(key)}/${escapeSegment(k)}`, map[k]];
    }
  }
  for (const key of ARRAY_KEYWORDS) {
    const list = node[key];
    if (Array.isArray(list)) for (const [i, s] of list.entries()) yield [`${key}/${i}`, s];
  }
}

function escapeSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** Whether `value` is a schema object (not `true`/`false`, an array or a primitive). */
export function isSchemaObject(value: unknown): value is SchemaObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `ref` resolved against `base`. URNs and other bases the URL parser rejects take fragment-only references. */
export function resolveUri(ref: string, base: string): string {
  try {
    return new URL(ref, base).href;
  } catch {
    return ref.startsWith('#') ? documentOf(base) + ref : ref;
  }
}

/** `uri` without its fragment. */
export function documentOf(uri: string): string {
  const hash = uri.indexOf('#');
  return hash < 0 ? uri : uri.slice(0, hash);
}
