// Serves agent tools over MCP, built on the official SDK (`@modelcontextprotocol/server`, an
// optional peer dependency installed only by apps that use this entry point).

import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import type { Tool, ToolContext } from '@tokenfold/agent';
import { type JsonObject, randomId, requireInteger, requireString } from '@tokenfold/util';

/** Who made a request, as an authorizer establishes it. */
export interface RequestPrincipal {
  readonly subject: string;
  readonly scopes?: readonly string[];
  /** The bearer token, when the authorizer wants tools to see it. Never logged. */
  readonly token?: string;
}

/** Decides whether a request may reach the server. Fails closed: throwing refuses it. */
export type RequestAuthorizer = (request: Request) => Promise<boolean | RequestPrincipal>;

export interface McpServerHandlerOptions {
  readonly name: string;
  readonly version: string;
  readonly tools: readonly Tool[];
  readonly instructions?: string;
  /**
   * Checks each request before it is served. Required: pass one, or `null` to serve every request on
   * purpose (an in-process or loopback server). A handler mounted on a public route without one
   * would expose its tools to anyone.
   */
  readonly authorizer: RequestAuthorizer | null;
  /** `stateless` (default) also serves the 2025 handshake; `reject` serves only the modern revision. */
  readonly legacy?: 'stateless' | 'reject';
  /** Largest request body. Defaults to 4 MiB. */
  readonly maxRequestBodySize?: number;
  /** How long a tool may run per call. Defaults to 5 minutes. */
  readonly toolTimeoutMs?: number;
}

interface ServerTool {
  readonly tool: Tool;
  readonly schema: ReturnType<typeof fromJsonSchema>;
}

/**
 * A fetch handler that serves agent tools over MCP's Streamable HTTP transport, for both protocol
 * eras. Input is validated by each tool's `parse` before it runs, and a tool that throws becomes an
 * error result. Mount `handler.fetch` on any Fetch-API server.
 */
export class McpServerHandler {
  readonly #o: McpServerHandlerOptions;
  readonly #tools: readonly ServerTool[];
  readonly #handler: ReturnType<typeof createMcpHandler>;
  readonly #toolTimeoutMs: number;

  constructor(options: McpServerHandlerOptions) {
    if (options.authorizer === undefined) {
      throw new TypeError(
        'authorizer is required: pass one, or null to serve every request on purpose.',
      );
    }
    if (options.authorizer !== null && typeof options.authorizer !== 'function') {
      throw new TypeError('authorizer must be a function or null.');
    }
    requireString(options.name, 'name');
    requireString(options.version, 'version');
    this.#toolTimeoutMs = requireInteger(options.toolTimeoutMs ?? 300_000, 'toolTimeoutMs', {
      min: 1,
    });
    const names = new Set<string>();
    for (const tool of options.tools) {
      if (names.has(tool.name)) throw new TypeError(`Duplicate tool name: ${tool.name}.`);
      names.add(tool.name);
    }
    this.#o = options;
    this.#tools = options.tools.map((tool) => ({ tool, schema: fromJsonSchema(tool.parameters) }));
    this.#handler = createMcpHandler(() => this.#server(), {
      legacy: options.legacy ?? 'stateless',
      ...(options.maxRequestBodySize === undefined
        ? {}
        : {
            maxRequestBodySize: requireInteger(options.maxRequestBodySize, 'maxRequestBodySize', {
              min: 1024,
            }),
          }),
    });
  }

  /** Serves one request. */
  readonly fetch = async (request: Request): Promise<Response> => {
    let authInfo: { token: string; clientId: string; scopes: string[] } | undefined;
    if (this.#o.authorizer !== null) {
      let allowed = false;
      try {
        const verdict = await this.#o.authorizer(request);
        if (verdict === true) {
          allowed = true;
        } else if (typeof verdict === 'object' && verdict !== null) {
          const { subject, scopes, token } = verdict;
          if (
            typeof subject === 'string' &&
            (token === undefined || typeof token === 'string') &&
            (scopes === undefined ||
              (Array.isArray(scopes) && scopes.every((scope) => typeof scope === 'string')))
          ) {
            authInfo = { token: token ?? '', clientId: subject, scopes: [...(scopes ?? [])] };
            allowed = true;
          }
        }
      } catch {
        allowed = false;
      }
      if (!allowed) {
        return Response.json(
          { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } },
          { status: 401, headers: { 'www-authenticate': 'Bearer' } },
        );
      }
    }
    return this.#handler.fetch(request, authInfo === undefined ? {} : { authInfo });
  };

  async close(): Promise<void> {
    await this.#handler.close();
  }

  #server(): McpServer {
    const server = new McpServer(
      { name: this.#o.name, version: this.#o.version },
      this.#o.instructions === undefined ? {} : { instructions: this.#o.instructions },
    );
    for (const { tool, schema } of this.#tools) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: schema,
          ...(tool.traits?.readOnly === true ? { annotations: { readOnlyHint: true } } : {}),
        },
        async (args: unknown, ctx: { mcpReq: { signal: AbortSignal } }) =>
          this.#call(tool, args, ctx.mcpReq.signal),
      );
    }
    return server;
  }

  async #call(tool: Tool, args: unknown, requestSignal: AbortSignal) {
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(this.#toolTimeoutMs)]);
    try {
      const raw = (args ?? {}) as JsonObject;
      const input = tool.parse === undefined ? raw : tool.parse(structuredClone(raw));
      const callId = `mcp_${randomId(8)}`;
      const context: ToolContext = {
        callId,
        operationId: callId,
        signal,
        progress: () => undefined,
        endRun: () => undefined,
        stopRun: () => undefined,
      };
      const output = await tool.execute(input, context);
      const result =
        typeof output === 'string'
          ? { content: [{ type: 'text' as const, text: output }] }
          : output;
      return {
        content: result.content.map((part) =>
          part.type === 'text'
            ? { type: 'text' as const, text: part.text }
            : { type: 'image' as const, data: part.data, mimeType: part.mimeType },
        ),
        ...(result.structured !== undefined &&
        typeof result.structured === 'object' &&
        result.structured !== null &&
        !Array.isArray(result.structured)
          ? { structuredContent: result.structured as Record<string, unknown> }
          : {}),
        ...(result.isError === true ? { isError: true } : {}),
      };
    } catch (error) {
      const message =
        error instanceof Error && error.message.trim() !== '' ? error.message : 'The tool failed.';
      return { content: [{ type: 'text' as const, text: message.slice(0, 2000) }], isError: true };
    }
  }
}
