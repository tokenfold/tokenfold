import { TokenfoldError } from '@tokenfold/util';

/** A policy document that cannot be used. `at` names where, as a dotted path. */
export class PolicyError extends TokenfoldError {
  readonly at: string;

  constructor(message: string, at = '', options?: ErrorOptions) {
    super('invalid_policy', at === '' ? message : `${message} (at ${at})`, options);
    this.at = at;
  }
}
