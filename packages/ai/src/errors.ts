import { TokenfoldError } from '@tokenfold/util';

export interface ProviderErrorOptions extends ErrorOptions {
  readonly status?: number;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
}

/**
 * A provider failed. `retryable` says whether the same request may succeed if sent again (a rate
 * limit, an overloaded or unreachable server). Messages carry the provider and status only, never
 * a response body, which may echo the prompt or a key.
 */
export class ProviderError extends TokenfoldError {
  readonly provider: string;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(provider: string, code: string, message: string, options: ProviderErrorOptions = {}) {
    super(code, message, options);
    this.provider = provider;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs;
  }
}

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

/** The provider is limiting requests. Retryable, often with a delay the provider asked for. */
export class RateLimitError extends ProviderError {
  constructor(provider: string, options: ProviderErrorOptions = {}) {
    super(provider, 'rate_limited', `${provider}: rate limited (HTTP ${options.status ?? 429}).`, {
      ...options,
      retryable: true,
    });
  }
}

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

/** The provider answered with something that is not a valid reply. */
export class InvalidResponseError extends ProviderError {
  constructor(provider: string, message: string, options: ProviderErrorOptions = {}) {
    super(provider, 'invalid_response', `${provider}: ${message}`, options);
  }
}

/** No reply event arrived in time, or the stream went quiet. Retryable. */
export class ModelTimeoutError extends ProviderError {
  constructor(provider: string, which: 'first_event' | 'idle', ms: number) {
    const what = which === 'first_event' ? 'no response' : 'the stream went quiet';
    super(provider, 'timeout', `${provider}: ${what} for ${ms} ms.`, { retryable: true });
  }
}
