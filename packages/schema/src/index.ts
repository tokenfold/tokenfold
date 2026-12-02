export {
  type Annotations,
  type ArrayOptions,
  type NumberOptions,
  type ObjectOptions,
  Optional,
  type Schema,
  type SchemaBuilders,
  type Shape,
  type Static,
  type StaticObject,
  type StringOptions,
  s,
} from './builders.ts';
export { deepEqual as jsonEqual } from './checks.ts';
export { SchemaError, StrictSchemaError, ValidationError } from './errors.ts';
export { SchemaCompiler, type SchemaCompilerOptions } from './schema-compiler.ts';
export { StrictSchemaTransform } from './strict.ts';
export type {
  Draft,
  FormatCheck,
  JsonSchema,
  Result,
  StandardSchemaV1,
  ValidationIssue,
} from './types.ts';
export { Validator } from './validator.ts';
