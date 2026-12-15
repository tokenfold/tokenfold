// Serves agent tools over MCP, built on the official SDK (`@modelcontextprotocol/server`, an
// optional peer dependency installed only by apps that use this entry point).

import { createMcpHandler, fromJsonSchema, McpServer } from '@modelcontextprotocol/server';
import type { Tool, ToolContext } from '@tokenfold/agent';
import {
  isJsonObject,
  raceAbort,
  randomId,
  requireInteger,
  requireOneOf,
  requireString,
} from '@tokenfold/util';

import { stringifyBounded } from './bounded-json.ts';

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
  /** Maximum registered tools. Defaults to 1,000. */
  readonly maxTools?: number;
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
  /** Maximum UTF-8 bytes in one serialized tool result. Defaults to 16 MiB. */
  readonly maxResultBytes?: number;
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
  readonly #authorizer: RequestAuthorizer | null;
  readonly #name: string;
  readonly #version: string;
  readonly #instructions: string | undefined;
  readonly #tools: readonly ServerTool[];
  readonly #handler: ReturnType<typeof createMcpHandler>;
  readonly #maxResultBytes: number;
  readonly #toolTimeoutMs: number;

  constructor(options: McpServerHandlerOptions) {
    const { authorizer } = options;
    if (authorizer === undefined) {
      throw new TypeError(
        'authorizer is required: pass one, or null to serve every request on purpose.',
      );
    }
    if (authorizer !== null && typeof authorizer !== 'function') {
      throw new TypeError('authorizer must be a function or null.');
    }
    this.#authorizer = authorizer;
    this.#name = requireString(options.name, 'name');
    this.#version = requireString(options.version, 'version');
    this.#instructions =
      options.instructions === undefined
        ? undefined
        : requireString(options.instructions, 'instructions');
    const legacy = requireOneOf(options.legacy ?? 'stateless', 'legacy', ['stateless', 'reject']);
    const tools = options.tools;
    if (!Array.isArray(tools)) throw new TypeError('tools must be an array of tools.');
    this.#maxResultBytes = requireInteger(
      options.maxResultBytes ?? 16 * 1024 * 1024,
      'maxResultBytes',
      { min: 1024 },
    );
    this.#toolTimeoutMs = requireInteger(options.toolTimeoutMs ?? 300_000, 'toolTimeoutMs', {
      min: 1,
    });
    const names = new Set<string>();
    const registered: ServerTool[] = [];
    const count = tools.length;
    const maxTools = requireInteger(options.maxTools ?? 1000, 'maxTools');
    if (count > maxTools) throw new RangeError(`The server accepts at most ${maxTools} tools.`);
    for (let i = 0; i < count; i++) {
      const tool: Tool | undefined = tools[i];
      if (typeof tool !== 'object' || tool === null)
        throw new TypeError('tools must be an array of tools.');
      requireString(tool.name, 'tool name');
      if (names.has(tool.name)) throw new TypeError(`Duplicate tool name: ${tool.name}.`);
      names.add(tool.name);
      registered.push({ tool, schema: fromJsonSchema(tool.parameters) });
    }
    this.#tools = registered;
    this.#handler = createMcpHandler(() => this.#server(), {
      legacy,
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
    request.signal.throwIfAborted();
    let authInfo: { token: string; clientId: string; scopes: string[] } | undefined;
    if (this.#authorizer !== null) {
      let allowed = false;
      try {
        const verdict = await raceAbort(Promise.resolve(this.#authorizer(request)), request.signal);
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
      request.signal.throwIfAborted();
      if (!allowed) {
        return Response.json(
          { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } },
          { status: 401, headers: { 'www-authenticate': 'Bearer' } },
        );
      }
    }
    return this.#handler.fetch(request, authInfo === undefined ? {} : { authInfo });
  };

  async close(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const closing = this.#handler.close();
    await (signal ? raceAbort(closing, signal) : closing);
    signal?.throwIfAborted();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #server(): McpServer {
    const server = new McpServer(
      { name: this.#name, version: this.#version },
      this.#instructions === undefined ? {} : { instructions: this.#instructions },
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
    const deadline = AbortSignal.timeout(this.#toolTimeoutMs);
    const signal = AbortSignal.any([requestSignal, deadline]);
    try {
      signal.throwIfAborted();
      const raw = args ?? {};
      if (!isJsonObject(raw)) throw new TypeError('Tool arguments must be an object.');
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
      signal.throwIfAborted();
      const output = await raceAbort(Promise.resolve(tool.execute(input, context)), signal);
      signal.throwIfAborted();
      const result =
        typeof output === 'string'
          ? { content: [{ type: 'text' as const, text: output }] }
          : output;
      if (result.content.length > this.#maxResultBytes / 16)
        throw new RangeError('Too many tool result parts.');
      const reply = {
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
      // Return the checked snapshot, including any structured result owned by the tool.
      return JSON.parse(stringifyBounded(reply, this.#maxResultBytes)) as typeof reply;
    } catch {
      const message = deadline.aborted ? 'The tool call timed out.' : 'The tool failed.';
      return { content: [{ type: 'text' as const, text: message }], isError: true };
    }
  }
}
