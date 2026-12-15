import { ProviderError, type ProviderErrorOptions } from './provider-error.ts';

/** The request does not fit the model's context window. Compact the conversation and try again. */
export class ContextOverflowError extends ProviderError {
  constructor(provider: string, options: ProviderErrorOptions = {}) {
    super(
      provider,
      'context_overflow',
      `${provider}: the request exceeds the model context window.`,
      {
        ...options,
        retryable: false,
      },
    );
  }
}
