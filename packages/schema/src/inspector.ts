import { clip } from '@tokenfold/util';
import { TYPE_CHECKS } from './checks.ts';
import { SchemaError } from './errors.ts';
import { isSchemaObject, schemaDraft, subschemaEntries } from './resolver.ts';
import type { Draft, JsonSchema } from './types.ts';

const IGNORED_IN_DRAFT_7 = new Set([
  '$dynamicRef',
  '$dynamicAnchor',
  '$anchor',
  '$vocabulary',
  'deprecated',
  'contentSchema',
  'prefixItems',
  'unevaluatedItems',
  'unevaluatedProperties',
  'dependentRequired',
  'dependentSchemas',
  'minContains',
  'maxContains',
]);

function names(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    Array.from(value).every((name) => typeof name === 'string') &&
    new Set(value).size === value.length
  );
}

function count(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function keywordShape(key: string, value: unknown, draft: Draft): boolean | undefined {
  switch (key) {
    case 'type':
      return typeof value === 'string'
        ? TYPE_CHECKS.has(value)
        : names(value) && value.length > 0 && value.every((name) => TYPE_CHECKS.has(name));
    case 'required':
      return names(value);
    case 'dependentRequired':
      return isSchemaObject(value) && Object.values(value).every(names);
    case 'minimum':
    case 'maximum':
    case 'exclusiveMinimum':
    case 'exclusiveMaximum':
      return Number.isFinite(value);
    case 'multipleOf':
      return typeof value === 'number' && Number.isFinite(value) && value > 0;
    case 'minContains':
    case 'maxContains':
    case 'minLength':
    case 'maxLength':
    case 'minItems':
    case 'maxItems':
    case 'minProperties':
    case 'maxProperties':
      return count(value);
    case 'readOnly':
    case 'writeOnly':
    case 'deprecated':
    case 'uniqueItems':
      return typeof value === 'boolean';
    case 'pattern':
    case 'format':
    case '$schema':
    case '$id':
    case '$comment':
    case '$anchor':
    case '$dynamicAnchor':
    case '$dynamicRef':
    case 'title':
    case 'description':
    case 'contentEncoding':
    case 'contentMediaType':
    case '$ref':
      return typeof value === 'string';
    case 'properties':
    case 'patternProperties':
    case 'definitions':
    case '$defs':
      return isSchemaObject(value);
    case 'dependentSchemas':
      return isSchemaObject(value);
    case 'dependencies':
      return (
        isSchemaObject(value) &&
        Object.values(value).every((entry) => !Array.isArray(entry) || names(entry))
      );
    case 'examples':
    case 'enum':
      return Array.isArray(value);
    case 'allOf':
    case 'oneOf':
    case 'anyOf':
      return Array.isArray(value) && value.length > 0;
    case 'prefixItems':
      return Array.isArray(value) && value.length > 0;
    case 'items':
      return Array.isArray(value)
        ? draft === '7' && value.length > 0
        : typeof value === 'boolean' || isSchemaObject(value);
    case 'additionalItems':
    case 'contentSchema':
    case 'unevaluatedItems':
    case 'unevaluatedProperties':
    case 'additionalProperties':
    case 'not':
    case 'if':
    case 'then':
    case 'else':
    case 'contains':
    case 'propertyNames':
      return typeof value === 'boolean' || isSchemaObject(value);
    case '$vocabulary':
      return (
        isSchemaObject(value) && Object.values(value).every((entry) => typeof entry === 'boolean')
      );
    case 'const':
    case 'default':
      return true;
    default:
      return undefined;
  }
}

export interface InspectOptions {
  readonly draft: Draft;
  readonly maxDepth: number;
  readonly unknownKeywords: 'ignore' | 'reject';
}

/**
 * Checks a schema before it compiles: nesting no deeper than `maxDepth` (so a hostile schema cannot
 * exhaust the stack), and, with `unknownKeywords: 'reject'`, no keyword the compiler would silently
 * ignore. A misspelled `maxLenght` is then an error instead of a limit that is never checked.
 */
export function inspectSchema(schema: JsonSchema, options: InspectOptions): void {
  const draft = schemaDraft(schema, options.draft);
  const ignored = (key: string): boolean =>
    draft === '7' ? IGNORED_IN_DRAFT_7.has(key) : key === 'additionalItems';
  const seen = new Set<object>();
  const visit = (node: unknown, at: string, depth: number): void => {
    if (typeof node === 'boolean') return;
    if (!isSchemaObject(node)) throw new SchemaError('Expected a schema object or boolean', at);
    if (seen.has(node)) return;
    if (depth > options.maxDepth) {
      throw new SchemaError(`The schema is nested deeper than ${options.maxDepth} levels`, at);
    }
    seen.add(node);
    for (const [key, value] of Object.entries(node)) {
      if (ignored(key)) continue;
      const valid = keywordShape(key, value, draft);
      if (valid === undefined && options.unknownKeywords === 'reject')
        throw new SchemaError(`Unknown schema keyword ${JSON.stringify(clip(key, 200))}`, at);
      if (valid === false)
        throw new SchemaError(`Invalid value for schema keyword ${key}`, `${at}/${key}`);
    }
    for (const [segment, child] of subschemaEntries(node)) {
      const slash = segment.indexOf('/');
      if (!ignored(slash < 0 ? segment : segment.slice(0, slash)))
        visit(child, `${at}/${segment}`, depth + 1);
    }
  };
  visit(schema, '', 0);
}
