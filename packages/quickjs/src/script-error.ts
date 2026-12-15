import { TokenfoldError } from '@tokenfold/util';

/** A script failure with a safe diagnostic. */
export class ScriptError extends TokenfoldError {
  constructor(message: string, options?: ErrorOptions) {
    super('script_failed', message, options);
  }
}
