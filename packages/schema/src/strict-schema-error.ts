import { TokenfoldError } from '@tokenfold/util';

/** A schema that a provider's strict tool mode cannot express. */
export class StrictSchemaError extends TokenfoldError {
  constructor(message: string) {
    super('strict_unsupported', message);
  }
}
