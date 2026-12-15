import { clip, TokenfoldError } from '@tokenfold/util';

/** A schema that cannot be compiled: malformed, too deep, an unknown keyword, or a `$ref` to nothing. */
export class SchemaError extends TokenfoldError {
  /** Where in the schema the problem is, as a JSON Pointer (`""` for the root). */
  readonly at: string;

  /** The message quotes at most the first 500 characters of `at`. */
  constructor(message: string, at = '', options?: ErrorOptions) {
    super('invalid_schema', at === '' ? message : `${message} (at ${clip(at, 500)})`, options);
    this.at = at;
  }
}
