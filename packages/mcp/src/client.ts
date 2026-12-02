import {
  isJsonObject,
  type JsonObject,
  requireInteger,
  requireOneOf,
  safeCall,
} from '@tokenfold/util';
import { McpError, McpHttpError, McpProtocolError, McpTimeoutError } from './errors.ts';
import type { McpTransport } from './transport.ts';
import {
  type CallToolResult,
  type ClientInfo,
  type JsonRpcMessage,
  type JsonRpcRequest,
  LEGACY_VERSIONS,
  type McpContent,
  type McpTool,
  META_KEYS,
  MODERN_VERSIONS,
  type RequestId,
  type ServerHello,
} from './types.ts';

export interface McpClientOptions {
  readonly transport: McpTransport;
  readonly clientInfo?: ClientInfo;
  /** Longest wait for a reply. Defaults to 60 s. Progress from the server does not extend it. */
  readonly requestTimeoutMs?: number;
  /** Most tools `listTools` accepts. Defaults to 1,000. */
  readonly maxTools?: number;
  /** Most `tools/list` pages. Defaults to 100. */
  readonly maxPages?: number;
  /**
   * `auto` (default) asks `server/discover` and falls back to the `initialize` handshake when the
   * server does not know the modern revision; `modern` or `legacy` forces one.
   */
  readonly era?: 'auto' | 'modern' | 'legacy';
}

export interface Progress {
  readonly progress: number;
  readonly total?: number;
  readonly message?: string;
}

export interface CallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onProgress?: (progress: Progress) => void;
}

interface RequestOptions extends CallOptions {
  /** `Mcp-Name` for the modern revision (a tool name, for example). */
  readonly name?: string;
}

const MAX_LISTENERS = 64;

/**
 * A Model Context Protocol client over any `McpTransport`. Speaks both protocol eras: the modern
 * per-request envelope (`server/discover`, no session) and the `initialize` handshake with an
 * optional session. A session the server expires is re-established once, transparently, since the
 * server did not run a request it rejected for an unknown session.
 */
export class McpClient {
  readonly requestTimeoutMs: number;
  readonly maxTools: number;
  readonly maxPages: number;
  readonly #transport: McpTransport;
  readonly #clientInfo: ClientInfo;
  readonly #era: 'auto' | 'modern' | 'legacy';
  readonly #listeners = new Set<() => void>();
  #hello: ServerHello | undefined;
  #connecting: Promise<ServerHello> | undefined;
  #nextId = 1;
  #closed = false;

  constructor(options: McpClientOptions) {
    if (typeof options?.transport?.send !== 'function')
      throw new TypeError('transport must be an McpTransport.');
    this.#transport = options.transport;
    this.#clientInfo = options.clientInfo ?? { name: 'tokenfold', version: '0.1.0' };
    this.requestTimeoutMs = requireInteger(options.requestTimeoutMs ?? 60_000, 'requestTimeoutMs', {
      min: 1,
    });
    this.maxTools = requireInteger(options.maxTools ?? 1000, 'maxTools', { min: 1 });
    this.maxPages = requireInteger(options.maxPages ?? 100, 'maxPages', { min: 1 });
    this.#era = requireOneOf(options.era ?? 'auto', 'era', ['auto', 'modern', 'legacy']);
  }

  /** What `connect` established, once it has. */
  get hello(): ServerHello | undefined {
    return this.#hello;
  }

  /** Connects, or returns the existing connection. Other methods connect on first use. */
  connect(signal?: AbortSignal): Promise<ServerHello> {
    if (this.#closed) return Promise.reject(new McpProtocolError('the client is closed.'));
    if (this.#hello !== undefined) return Promise.resolve(this.#hello);
    this.#connecting ??= this.#handshake(signal).finally(() => {
      this.#connecting = undefined;
    });
    return this.#connecting;
  }

  /** Every tool the server lists, across pages. Refuses repeated cursors and runaway listings. */
  async listTools(signal?: AbortSignal): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < this.maxPages; page++) {
      const result = await this.#request(
        'tools/list',
        cursor === undefined ? {} : { cursor },
        signal === undefined ? {} : { signal },
      );
      const listed = Array.isArray(result.tools) ? result.tools : [];
      for (const raw of listed) {
        tools.push(parseTool(raw));
        if (tools.length > this.maxTools)
          throw new McpProtocolError(`the server lists more than ${this.maxTools} tools.`);
      }
      const next = result.nextCursor;
      if (typeof next !== 'string' || next === '') return tools;
      if (seen.has(next)) throw new McpProtocolError('the server repeated a tools/list cursor.');
      seen.add(next);
      cursor = next;
    }
    throw new McpProtocolError(`tools/list ran past ${this.maxPages} pages.`);
  }

  async callTool(
    name: string,
    args: JsonObject,
    options: CallOptions = {},
  ): Promise<CallToolResult> {
    const result = await this.#request(
      'tools/call',
      { name, arguments: args },
      { ...options, name },
    );
    const content = Array.isArray(result.content) ? result.content.filter(isJsonObject) : [];
    return {
      content: content as unknown as McpContent[],
      ...(isJsonObject(result.structuredContent)
        ? { structuredContent: result.structuredContent }
        : {}),
      ...(result.isError === true ? { isError: true } : {}),
    };
  }

  /** Checks the server is answering: `ping`, or `server/discover` in the modern revision, which has no ping. */
  async ping(signal?: AbortSignal): Promise<void> {
    const hello = await this.connect(signal);
    await this.#request(
      hello.era === 'modern' ? 'server/discover' : 'ping',
      {},
      signal === undefined ? {} : { signal },
    );
  }

  /**
   * Called when the server says its tool list changed (`notifications/tools/list_changed`, seen on
   * any reply stream). Returns a function that stops listening.
   */
  onToolsChanged(listener: () => void): () => void {
    if (this.#listeners.size >= MAX_LISTENERS)
      throw new RangeError(`At most ${MAX_LISTENERS} listeners.`);
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#hello = undefined;
    this.#listeners.clear();
    await this.#transport.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  async #handshake(signal?: AbortSignal): Promise<ServerHello> {
    if (this.#era !== 'legacy') {
      try {
        return await this.#discover(signal);
      } catch (error) {
        if (this.#era === 'modern' || !fallsBack(error)) throw error;
      }
    }
    return this.#initialize(signal);
  }

  async #discover(signal?: AbortSignal): Promise<ServerHello> {
    const version = MODERN_VERSIONS[0]!;
    const result = await this.#exchange(
      'server/discover',
      {},
      { ...(signal ? { signal } : {}) },
      { era: 'modern', version },
    );
    const supported = Array.isArray(result.supportedVersions)
      ? result.supportedVersions.filter((v) => typeof v === 'string')
      : [];
    const chosen = MODERN_VERSIONS.find((v) => supported.includes(v));
    if (chosen === undefined)
      throw new McpError(-32602, 'the server supports no modern revision this client knows');
    const meta = isJsonObject(result._meta) ? result._meta : {};
    this.#hello = {
      protocolVersion: chosen,
      era: 'modern',
      serverInfo: implementation(meta[META_KEYS.serverInfo]),
      capabilities: isJsonObject(result.capabilities) ? result.capabilities : {},
      ...(typeof result.instructions === 'string' ? { instructions: result.instructions } : {}),
    };
    return this.#hello;
  }

  async #initialize(signal?: AbortSignal): Promise<ServerHello> {
    this.#transport.resetSession();
    const result = await this.#exchange(
      'initialize',
      {
        protocolVersion: LEGACY_VERSIONS[0]!,
        capabilities: {},
        clientInfo: { ...this.#clientInfo },
      },
      { ...(signal ? { signal } : {}) },
      { era: 'legacy', version: undefined },
    );
    const version = result.protocolVersion;
    if (typeof version !== 'string' || !LEGACY_VERSIONS.includes(version)) {
      throw new McpProtocolError(
        `the server chose a protocol revision this client does not speak.`,
      );
    }
    this.#hello = {
      protocolVersion: version,
      era: 'legacy',
      serverInfo: implementation(result.serverInfo),
      capabilities: isJsonObject(result.capabilities) ? result.capabilities : {},
      ...(typeof result.instructions === 'string' ? { instructions: result.instructions } : {}),
    };
    await this.#notify('notifications/initialized', signal);
    return this.#hello;
  }

  async #request(method: string, params: JsonObject, options: RequestOptions): Promise<JsonObject> {
    let hello = await this.connect(options.signal);
    try {
      return await this.#exchange(method, params, options, {
        era: hello.era,
        version: hello.protocolVersion,
      });
    } catch (error) {
      // The server forgot the session (a restart): it did not run the request, so it is safe to send again.
      if (
        !(error instanceof McpHttpError) ||
        error.code !== 'session_expired' ||
        hello.era !== 'legacy'
      )
        throw error;
      this.#hello = undefined;
      hello = await this.connect(options.signal);
      return this.#exchange(method, params, options, {
        era: hello.era,
        version: hello.protocolVersion,
      });
    }
  }

  async #notify(method: string, signal?: AbortSignal): Promise<void> {
    const hello = this.#hello;
    const headers =
      hello === undefined ? {} : this.#headers(hello.era, hello.protocolVersion, method, undefined);
    const replies = await this.#transport.send(
      { jsonrpc: '2.0', method },
      { signal: signal ?? AbortSignal.timeout(this.requestTimeoutMs), headers },
    );
    for await (const _ of replies) {
      // A notification has no reply; anything sent is ignored.
    }
  }

  async #exchange(
    method: string,
    params: JsonObject,
    options: RequestOptions,
    era: { era: 'modern' | 'legacy'; version: string | undefined },
  ): Promise<JsonObject> {
    const id: RequestId = this.#nextId++;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    const meta: JsonObject = {};
    if (options.onProgress !== undefined) meta.progressToken = id;
    if (era.era === 'modern' && era.version !== undefined) {
      meta[META_KEYS.protocolVersion] = era.version;
      meta[META_KEYS.clientCapabilities] = {};
      meta[META_KEYS.clientInfo] = { ...this.#clientInfo };
    }
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params: Object.keys(meta).length > 0 ? { ...params, _meta: meta } : params,
    };
    try {
      const replies = await this.#transport.send(request, {
        signal,
        headers: this.#headers(era.era, era.version, method, options.name),
      });
      for await (const message of replies) {
        if ('id' in message && message.id === id && !('method' in message)) {
          if ('error' in message)
            throw new McpError(message.error.code, message.error.message, message.error.data);
          return message.result;
        }
        this.#handle(message, id, options, signal);
      }
    } catch (error) {
      if (timeout.aborted && !(options.signal?.aborted ?? false))
        throw new McpTimeoutError(method, timeoutMs);
      throw error;
    }
    signal.throwIfAborted();
    throw new McpProtocolError(`the server ended the reply to ${method} without answering it.`);
  }

  /** Handles a message that is not the awaited reply: progress, list changes, server requests. */
  #handle(
    message: JsonRpcMessage,
    id: RequestId,
    options: RequestOptions,
    signal: AbortSignal,
  ): void {
    if (!('method' in message)) return;
    const params = message.params ?? {};
    if (
      message.method === 'notifications/progress' &&
      params.progressToken === id &&
      options.onProgress !== undefined
    ) {
      if (typeof params.progress !== 'number') return;
      safeCall(options.onProgress, [
        {
          progress: params.progress,
          ...(typeof params.total === 'number' ? { total: params.total } : {}),
          ...(typeof params.message === 'string' ? { message: params.message.slice(0, 1000) } : {}),
        },
      ]);
    } else if (message.method === 'notifications/tools/list_changed') {
      for (const listener of this.#listeners) safeCall(listener, []);
    } else if ('id' in message) {
      // A request from the server (sampling, elicitation): this client offers none, except ping.
      const reply =
        message.method === 'ping'
          ? { jsonrpc: '2.0' as const, id: message.id, result: {} }
          : {
              jsonrpc: '2.0' as const,
              id: message.id,
              error: { code: -32601, message: 'Method not found' },
            };
      void this.#transport.send(reply, { signal }).then(
        async (replies) => {
          for await (const _ of replies) {
            // Nothing is expected back.
          }
        },
        () => undefined,
      );
    }
  }

  #headers(
    era: 'modern' | 'legacy',
    version: string | undefined,
    method: string,
    name: string | undefined,
  ): Record<string, string> {
    if (version === undefined) return {};
    if (era === 'legacy') return { 'mcp-protocol-version': version };
    return {
      'mcp-protocol-version': version,
      'mcp-method': method,
      ...(name === undefined ? {} : { 'mcp-name': name }),
    };
  }
}

/** Whether a failed `server/discover` means the server only speaks the `initialize` handshake. */
function fallsBack(error: unknown): boolean {
  if (error instanceof McpError) return true;
  if (error instanceof McpHttpError)
    return error.status === 400 || error.status === 404 || error.status === 405;
  return false;
}

function implementation(value: unknown): { name: string; version: string } {
  const row = isJsonObject(value) ? value : {};
  return {
    name: typeof row.name === 'string' ? row.name.slice(0, 200) : 'unknown',
    version: typeof row.version === 'string' ? row.version.slice(0, 100) : 'unknown',
  };
}

function parseTool(value: unknown): McpTool {
  if (
    !isJsonObject(value) ||
    typeof value.name !== 'string' ||
    value.name === '' ||
    value.name.length > 256
  ) {
    throw new McpProtocolError('the server listed a tool without a valid name.');
  }
  const schema = isJsonObject(value.inputSchema) ? value.inputSchema : {};
  const annotations = isJsonObject(value.annotations) ? value.annotations : undefined;
  return {
    name: value.name,
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    inputSchema: {
      ...schema,
      type: 'object',
      ...(schema.properties === undefined ? { properties: {} } : {}),
    },
    ...(isJsonObject(value.outputSchema) ? { outputSchema: value.outputSchema } : {}),
    ...(annotations === undefined
      ? {}
      : {
          annotations: Object.fromEntries(
            Object.entries(annotations).filter(([k, v]) =>
              k === 'title' ? typeof v === 'string' : typeof v === 'boolean',
            ),
          ),
        }),
  };
}
