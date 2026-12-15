import { TokenfoldError } from '@tokenfold/util';

/** The server broke the protocol: a malformed message, a missing reply, a message too large. */
export class McpProtocolError extends TokenfoldError {
  constructor(message: string, options?: ErrorOptions) {
    super('protocol_error', `MCP protocol error: ${message}`, options);
  }
}
