import { SchemaError } from './errors.ts';
import { isSchemaObject, subschemaEntries } from './resolver.ts';
import type { JsonSchema } from './types.ts';

/** Every keyword of drafts 2020-12 and 7 that tokenfold knows, whether it asserts or annotates. */
const KNOWN_KEYWORDS: ReadonlySet<string> = new Set([
  // Core
  '$schema',
  '$id',
  '$ref',
  '$anchor',
  '$dynamicRef',
  '$dynamicAnchor',
  '$vocabulary',
  '$comment',
  '$defs',
  'definitions',
  // Applicators
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'dependencies',
  'prefixItems',
  'items',
  'additionalItems',
  'contains',
  'properties',
  'patternProperties',
  'additionalProperties',
  'propertyNames',
  'unevaluatedItems',
  'unevaluatedProperties',
  // Validation
  'type',
  'enum',
  'const',
  'multipleOf',
  'maximum',
  'exclusiveMaximum',
  'minimum',
  'exclusiveMinimum',
  'maxLength',
  'minLength',
  'pattern',
  'maxItems',
  'minItems',
  'uniqueItems',
  'maxContains',
  'minContains',
  'maxProperties',
  'minProperties',
  'required',
  'dependentRequired',
  // Format, content and annotations
  'format',
  'contentEncoding',
  'contentMediaType',
  'contentSchema',
  'title',
  'description',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
  'examples',
]);

export interface InspectOptions {
  readonly maxDepth: number;
  readonly unknownKeywords: 'ignore' | 'reject';
}

/**
 * Checks a schema before it compiles: nesting no deeper than `maxDepth` (so a hostile schema cannot
 * exhaust the stack), and, with `unknownKeywords: 'reject'`, no keyword the compiler would silently
 * ignore. A misspelled `maxLenght` is then an error instead of a limit that is never checked.
 */
export function inspectSchema(schema: JsonSchema, options: InspectOptions): void {
  const seen = new Set<object>();
  const visit = (node: unknown, at: string, depth: number): void => {
    if (!isSchemaObject(node) || seen.has(node)) return;
    if (depth > options.maxDepth) {
      throw new SchemaError(`The schema is nested deeper than ${options.maxDepth} levels`, at);
    }
    seen.add(node);
    if (options.unknownKeywords === 'reject') {
      for (const key of Object.keys(node)) {
        if (!KNOWN_KEYWORDS.has(key)) {
          throw new SchemaError(`Unknown schema keyword ${JSON.stringify(key)}`, at);
        }
      }
    }
    for (const [segment, child] of subschemaEntries(node))
      visit(child, `${at}/${segment}`, depth + 1);
  };
  if (typeof schema !== 'boolean' && !isSchemaObject(schema)) {
    throw new SchemaError('A schema must be an object or a boolean');
  }
  visit(schema, '', 0);
}
