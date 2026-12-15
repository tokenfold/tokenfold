import type { Compiler } from './compiler.ts';
import { ValidationError } from './errors.ts';
import { Explainer } from './explainer.ts';
import type { Check, JsonSchema, Result, StandardSchemaV1, ValidationIssue } from './types.ts';

/**
 * A compiled schema whose valid values have type `T` (`unknown` unless the schema was built with the
 * builders). Create one with `SchemaCompiler.compile`. Validating never throws for any value: a value
 * nested deeply enough to exhaust the stack fails with a `depth` issue instead.
 */
export class Validator<T = unknown> implements StandardSchemaV1<unknown, T> {
  /** A copy of the schema used to compile the validator. */
  declare readonly schema: JsonSchema;
  readonly #schema: JsonSchema;
  readonly '~standard': StandardSchemaV1<unknown, T>['~standard'];
  readonly #check: Check;
  readonly #compiler: Compiler;
  readonly #maxIssues: number;
  #explainer: Explainer | undefined;

  /** @internal Use `SchemaCompiler.compile`. */
  constructor(schema: JsonSchema, compiler: Compiler, maxIssues: number) {
    this.#schema = schema;
    Object.defineProperty(this, 'schema', {
      enumerable: true,
      configurable: true,
      get: () => structuredClone(this.#schema),
    });
    this.#compiler = compiler;
    this.#check = compiler.root();
    this.#maxIssues = maxIssues;
    this['~standard'] = {
      version: 1,
      vendor: 'tokenfold',
      validate: (value) => {
        const result = this.validate(value);
        return result.ok
          ? { value: result.value }
          : {
              issues: result.issues.map((issue) => ({
                message: issue.message,
                path: segments(issue.path),
              })),
            };
      },
    };
  }

  /** Whether `value` is valid. The fast path: no issues are built. */
  is(value: unknown): value is T {
    try {
      return this.#check(value);
    } catch {
      return false;
    }
  }

  /** `value` itself when valid, else why it is not (at most `maxIssues` issues). */
  validate(value: unknown): Result<T> {
    try {
      if (this.#check(value)) return { ok: true, value: value as T };
      this.#explainer ??= new Explainer(this.#compiler, this.#schema, this.#maxIssues);
      return { ok: false, issues: this.#explainer.issues(value) };
    } catch (error) {
      const issue =
        error instanceof RangeError
          ? { path: '', keyword: 'depth', message: 'the value is nested too deeply to check' }
          : { path: '', keyword: 'schema', message: 'the value could not be checked' };
      return { ok: false, issues: [issue] };
    }
  }

  /** `value` typed as `T`, or a thrown `ValidationError` carrying the issues. */
  assert(value: unknown): T {
    const result = this.validate(value);
    if (!result.ok) throw new ValidationError(result.issues);
    return result.value;
  }

  /** Why `value` is invalid; `[]` when it is valid. The explainer is built on the first failure. */
  issues(value: unknown): readonly ValidationIssue[] {
    const result = this.validate(value);
    return result.ok ? [] : result.issues;
  }
}

/** A JSON Pointer as path segments, for Standard Schema issues. */
function segments(pointer: string): PropertyKey[] {
  if (pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}
