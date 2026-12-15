import { ProviderError, type ProviderErrorOptions } from './provider-error.ts';

/** The credentials were refused. Not retryable. */
export class AuthenticationError extends ProviderError {
  constructor(provider: string, options: ProviderErrorOptions = {}) {
    super(
      provider,
      'unauthorized',
      `${provider}: credentials refused (HTTP ${options.status ?? 401}).`,
      {
        ...options,
        retryable: false,
      },
    );
  }
}
