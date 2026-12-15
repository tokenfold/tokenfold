import { TokenfoldError } from '@tokenfold/util';

/** A request got no reply in time. */
export class McpTimeoutError extends TokenfoldError {
  constructor(method: string, ms: number) {
    super('timeout', `MCP request ${method} got no reply within ${ms} ms.`);
  }
}
