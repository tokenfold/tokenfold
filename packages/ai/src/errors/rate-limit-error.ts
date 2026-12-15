import { ProviderError, type ProviderErrorOptions } from './provider-error.ts';

/** The provider is limiting requests. Retryable, often with a delay the provider asked for. */
export class RateLimitError extends ProviderError {
  constructor(provider: string, options: ProviderErrorOptions = {}) {
    super(provider, 'rate_limited', `${provider}: rate limited (HTTP ${options.status ?? 429}).`, {
      ...options,
      retryable: true,
    });
  }
}
