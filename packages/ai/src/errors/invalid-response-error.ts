import { ProviderError, type ProviderErrorOptions } from './provider-error.ts';

/** The provider answered with something that is not a valid reply. */
export class InvalidResponseError extends ProviderError {
  constructor(provider: string, message: string, options: ProviderErrorOptions = {}) {
    super(provider, 'invalid_response', `${provider}: ${message}`, options);
  }
}
