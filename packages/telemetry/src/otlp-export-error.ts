import { TokenfoldError } from '@tokenfold/util';

/**
 * Why an OTLP export failed: an HTTP error status, a network error, a redirect (never followed,
 * so credentials cannot leak to another host), or records too large to send.
 */
export type OtlpFailure = 'http' | 'network' | 'redirect' | 'too_large';

/** An OTLP export that failed after its retry. Carries the status, never the response body. */
export class OtlpExportError extends TokenfoldError {
  readonly status: number | undefined;
  readonly reason: OtlpFailure;
  /** Records left out of the export, when `reason` is `too_large`. */
  readonly dropped: number;

  constructor(
    signal: 'traces' | 'metrics',
    status: number | undefined,
    options: ErrorOptions & { reason?: OtlpFailure; dropped?: number } = {},
  ) {
    const reason = options.reason ?? (status === undefined ? 'network' : 'http');
    const dropped = options.dropped ?? 0;
    const detail =
      reason === 'too_large'
        ? `: ${dropped} record(s) exceed the request size limit`
        : reason === 'redirect'
          ? ` (redirect not followed${status === undefined || status === 0 ? '' : `, HTTP ${status}`})`
          : status === undefined
            ? ''
            : ` (HTTP ${status})`;
    super(
      'otlp_export_failed',
      `OTLP ${signal} export failed${detail}.`,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.status = status;
    this.reason = reason;
    this.dropped = dropped;
  }
}
