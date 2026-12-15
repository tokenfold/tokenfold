import { ProviderError } from './provider-error.ts';

/** No reply event arrived in time, or the stream went quiet. Retryable. */
export class ModelTimeoutError extends ProviderError {
  constructor(provider: string, which: 'first_event' | 'idle', ms: number) {
    const what = which === 'first_event' ? 'no response' : 'the stream went quiet';
    super(provider, 'timeout', `${provider}: ${what} for ${ms} ms.`, { retryable: true });
  }
}
