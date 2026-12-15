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
