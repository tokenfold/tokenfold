import { TokenfoldError } from '@tokenfold/util';
import type { ValidationIssue } from './types.ts';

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
