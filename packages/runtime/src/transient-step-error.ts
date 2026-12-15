import { TokenfoldError } from '@tokenfold/util';

/** A durable step failed in a way worth retrying. `retryAfterMs` asks for a delay before the next attempt. */
export class TransientStepError extends TokenfoldError {
  readonly retryAfterMs: number | undefined;

  constructor(message: string, retryAfterMs?: number, options?: ErrorOptions) {
    super('transient_step', message, options);
    if (retryAfterMs !== undefined && (!Number.isFinite(retryAfterMs) || retryAfterMs < 0))
      throw new RangeError('retryAfterMs must be finite and non-negative.');
    this.retryAfterMs = retryAfterMs;
  }
}
