import { type Json, TokenfoldError } from '@tokenfold/util';

/** A JSON-RPC error the server returned. `rpcCode` is the JSON-RPC error code. */
export class McpError extends TokenfoldError {
  readonly rpcCode: number;
  /** Remote error data is discarded. */
  readonly data: Json | undefined = undefined;

  constructor(rpcCode: number, _message?: string, _data?: Json) {
    super('rpc_error', `MCP request failed with RPC code ${rpcCode}.`);
    this.rpcCode = rpcCode;
  }
}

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

/** The server broke the protocol: a malformed message, a missing reply, a message too large. */
export class McpProtocolError extends TokenfoldError {
  constructor(message: string, options?: ErrorOptions) {
    super('protocol_error', `MCP protocol error: ${message}`, options);
  }
}

/** A request got no reply in time. */
export class McpTimeoutError extends TokenfoldError {
  constructor(method: string, ms: number) {
    super('timeout', `MCP request ${method} got no reply within ${ms} ms.`);
  }
}
