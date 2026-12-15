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
