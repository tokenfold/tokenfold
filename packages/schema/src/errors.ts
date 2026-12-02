import { TokenfoldError } from '@tokenfold/util';
import type { ValidationIssue } from './types.ts';

/** A schema that cannot be compiled: malformed, too deep, an unknown keyword, or a `$ref` to nothing. */
export class SchemaError extends TokenfoldError {
  /** Where in the schema the problem is, as a JSON Pointer (`""` for the root). */
  readonly at: string;

  constructor(message: string, at = '', options?: ErrorOptions) {
    super('invalid_schema', at === '' ? message : `${message} (at ${at})`, options);
    this.at = at;
  }
}

/** A value that failed `Validator.assert`. */
export class ValidationError extends TokenfoldError {
  readonly issues: readonly ValidationIssue[];

  constructor(issues: readonly ValidationIssue[]) {
    const first = issues[0];
    const where = first === undefined || first.path === '' ? '' : ` at ${first.path}`;
    const more = issues.length > 1 ? ` (and ${issues.length - 1} more)` : '';
    super('invalid_value', `Invalid value${where}: ${first?.message ?? 'invalid'}${more}.`);
    this.issues = issues;
  }
}

/** A schema that a provider's strict tool mode cannot express. */
export class StrictSchemaError extends TokenfoldError {
  constructor(message: string) {
    super('strict_unsupported', message);
  }
}
