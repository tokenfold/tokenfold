import { TokenfoldError } from '@tokenfold/util';

/**
 * The server answered with an HTTP failure. The message carries the status only, never the body.
 * `code` is `unauthorized` (401), `forbidden` (403), `session_expired` (404 on a session),
 * `rate_limited` (429), `network` (status 0: unreachable) or `http_error`.
 */
export class McpHttpError extends TokenfoldError {
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(
    status: number,
    code: string,
    options: { retryAfterMs?: number | undefined; cause?: unknown } = {},
  ) {
    super(
      code,
      status === 0 ? 'The MCP server could not be reached.' : `MCP server answered HTTP ${status}.`,
      {
        cause: options.cause,
      },
    );
    this.status = status;
    this.retryAfterMs = options.retryAfterMs;
  }

  /** Whether sending the same request again may succeed. */
  get retryable(): boolean {
    return (
      this.status === 0 ||
      this.status === 408 ||
      this.status === 429 ||
      (this.status >= 500 && this.status !== 501)
    );
  }
}
