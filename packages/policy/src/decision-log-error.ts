import { TokenfoldError } from '@tokenfold/util';

/** The decision log could not be written or is not a valid chain. */
export class DecisionLogError extends TokenfoldError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(code, message, options);
  }
}
