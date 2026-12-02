/**
 * A JSON Schema: `true`, `false` or a schema object. Schemas often come from untrusted sources (tool
 * definitions, MCP servers), so the compiler reads every keyword defensively instead of trusting a
 * static shape.
 */
export type JsonSchema = boolean | { readonly [keyword: string]: unknown };

/** A schema object as the compiler reads it: any keyword, of any value, checked where it is used. */
export type SchemaObject = { readonly [keyword: string]: unknown };

/** Whether a string has a format, for the `format` keyword. */
export type FormatCheck = (value: string) => boolean;

/** One reason a value failed: where (a JSON Pointer, `""` for the value itself), which keyword, and why. */
export interface ValidationIssue {
  readonly path: string;
  readonly keyword: string;
  readonly message: string;
}

/** The outcome of `Validator.validate`. */
export type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

/** A compiled boolean check. Internal. */
export type Check = (value: unknown) => boolean;

/** The JSON Schema draft whose rules apply. */
export type Draft = '2020-12' | '7';

/** Options resolved once by `SchemaCompiler` and shared by every schema it compiles. Internal. */
export interface CompilerSettings {
  readonly draft: Draft | undefined;
  readonly formats: Readonly<Record<string, FormatCheck>> | undefined;
  readonly documents: Readonly<Record<string, JsonSchema>>;
  readonly unresolvedRefs: 'throw' | 'reject';
  readonly maxIssues: number;
}

/**
 * The Standard Schema v1 interface (https://standardschema.dev), declared here so the package needs
 * no dependency. Any library that accepts a Standard Schema accepts a `Validator`.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) =>
      | { readonly value: Output; readonly issues?: undefined }
      | {
          readonly issues: readonly {
            readonly message: string;
            readonly path?: readonly PropertyKey[];
          }[];
        };
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}
