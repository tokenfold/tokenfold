import { TokenfoldError } from '@tokenfold/util';

/**
 * A workspace operation failed. `code` says why: `invalid_path`, `not_found`, `not_a_file`,
 * `conflict` (the expected version did not match), `too_large`, `full` or `exists`.
 */
export class WorkspaceError extends TokenfoldError {
  readonly path: string;

  constructor(code: string, path: string, message: string) {
    super(code, message);
    this.path = path;
  }
}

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
