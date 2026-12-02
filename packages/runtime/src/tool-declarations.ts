import type { Tool } from '@tokenfold/agent';
import { isJsonObject } from '@tokenfold/util';

const MAX_DEPTH = 6;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * TypeScript declarations for tools, so a model writing code-mode scripts knows each tool's input.
 * A `tools` object type with one method per tool, each with its description as a doc comment.
 * Scripts call `await tools.read_file({ path })`, or `await call(name, input)` for any tool.
 */
export function renderToolDeclarations(tools: readonly Tool[]): string {
  const methods = tools.map((tool) => {
    const doc = tool.description
      .replaceAll('*/', '*\\/')
      .split('\n')
      .map((line) => `   * ${line}`)
      .join('\n');
    const name = IDENTIFIER.test(tool.name) ? tool.name : JSON.stringify(tool.name);
    return `  /**\n${doc}\n   */\n  ${name}(input: ${schemaToTypeScript(tool.parameters)}): Promise<unknown>;`;
  });
  return [
    'declare const tools: {',
    ...methods,
    '};',
    'declare function call(tool: string, input: object): Promise<unknown>;',
    'declare function print(value: unknown): void;',
  ].join('\n');
}

/** The TypeScript type for a JSON Schema, as far as it can be told; `unknown` otherwise. */
export function schemaToTypeScript(schema: unknown, depth = 0): string {
  if (depth > MAX_DEPTH || !isJsonObject(schema)) return 'unknown';
  if (Array.isArray(schema.enum))
    return schema.enum.map((v) => JSON.stringify(v)).join(' | ') || 'never';
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  const union = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (union !== undefined)
    return union.map((s) => schemaToTypeScript(s, depth + 1)).join(' | ') || 'unknown';
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const rendered = types.map((type) => {
    switch (type) {
      case 'string':
        return 'string';
      case 'number':
      case 'integer':
        return 'number';
      case 'boolean':
        return 'boolean';
      case 'null':
        return 'null';
      case 'array':
        return `Array<${schemaToTypeScript(schema.items, depth + 1)}>`;
      case 'object':
        return objectType(schema, depth);
      default:
        return isJsonObject(schema.properties) ? objectType(schema, depth) : 'unknown';
    }
  });
  return rendered.join(' | ');
}

function objectType(schema: Record<string, unknown>, depth: number): string {
  const properties = isJsonObject(schema.properties) ? schema.properties : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const fields = Object.entries(properties).map(([key, value]) => {
    const name = IDENTIFIER.test(key) ? key : JSON.stringify(key);
    const description =
      isJsonObject(value) && typeof value.description === 'string'
        ? ` /** ${value.description.replaceAll('*/', '*\\/')} */`
        : '';
    return `${description}${description ? ' ' : ''}${name}${required.has(key) ? '' : '?'}: ${schemaToTypeScript(value, depth + 1)}`;
  });
  if (
    schema.additionalProperties !== undefined &&
    schema.additionalProperties !== false &&
    fields.length === 0
  ) {
    return `Record<string, ${schemaToTypeScript(schema.additionalProperties, depth + 1)}>`;
  }
  return fields.length === 0 ? 'Record<string, never>' : `{ ${fields.join('; ')} }`;
}
