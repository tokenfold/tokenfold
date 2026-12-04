import {
  type Clock,
  isJsonObject,
  type JsonObject,
  requireInteger,
  requireOneOf,
  requireString,
  SystemClock,
  safeCall,
  TokenfoldError,
} from '@tokenfold/util';
import { McpError, McpHttpError, McpProtocolError, McpTimeoutError } from './errors.ts';
import {
  parsePrompt,
  parsePromptResult,
  parseResource,
  parseResourceContents,
  parseResourceTemplate,
  parseTool,
} from './parse.ts';
import type { McpTransport } from './transport.ts';
import {
  type CallToolResult,
  type ClientInfo,
  type GetPromptResult,
  type JsonRpcMessage,
  type JsonRpcRequest,
  LEGACY_VERSIONS,
  type McpContent,
  type McpPrompt,
  type McpResource,
  type McpResourceContents,
  type McpResourceTemplate,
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
  /** Most resources, or resource templates, a listing accepts. Defaults to 1,000. */
  readonly maxResources?: number;
  /** Most prompts `listPrompts` accepts, and most messages in one prompt. Defaults to 1,000. */
  readonly maxPrompts?: number;
  /** Most bytes `readResource` accepts in one read. Defaults to 8 MiB. */
  readonly maxResourceBytes?: number;
  /** Most pages in one listing. Defaults to 100. */
  readonly maxPages?: number;
  /**
   * `auto` (default) asks `server/discover` and falls back to the `initialize` handshake when the
   * server does not know the modern revision; `modern` or `legacy` forces one.
   */
  readonly era?: 'auto' | 'modern' | 'legacy';
  /** Waits between reconnects of `listen`. Defaults to the system clock. */
  readonly clock?: Clock;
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

export interface ReadOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ListenOptions {
  /** Resource URIs to watch for `onResourceUpdated`. At most 100. */
  readonly resources?: readonly string[];
  /** Ends listening when it aborts. */
  readonly signal?: AbortSignal;
  /**
   * Called each time the stream opens, including after a reconnect. Changes are delivered from then
   * on, so read anything the listeners keep current here, not before calling `listen`.
   */
  readonly onOpen?: () => void;
  readonly reconnect?: {
    /** First wait after a drop, doubled after each failure. Defaults to 1 s. */
    readonly initialDelayMs?: number;
    /** Longest wait between attempts. Defaults to 30 s. */
    readonly maxDelayMs?: number;
    /** Consecutive failures before `listen` gives up and rejects. Defaults to 10. */
    readonly maxAttempts?: number;
  };
}

/**
 * Why `listen` ended: `closed` (the client closed), `aborted` (its signal), `unsupported` (the server
 * offers no notification stream) or `ended` (the server ended the subscription).
 */
export type ListenEnd = 'closed' | 'aborted' | 'unsupported' | 'ended';

interface RequestOptions extends CallOptions {
  /** `Mcp-Name` for the modern revision (a tool name or a resource URI). */
  readonly name?: string;
}

type ListKind = 'tools' | 'resources' | 'prompts';

/** What one stream did before it stopped. `dropped`: it closed without the server ending it. */
type StreamOutcome = 'unsupported' | 'ended' | 'dropped';

/** One attempt at a stream, shared with the code that opens it. */
interface StreamAttempt {
  readonly watched: readonly string[];
  readonly signal: AbortSignal;
  /** Called once the stream is open. */
  readonly opened: () => void;
  /** Called for every message the stream delivers. */
  readonly delivered: (eventId: string | undefined) => void;
  readonly lastEventId: string | undefined;
}

const MAX_LISTENERS = 64;
const MAX_WATCHED = 100;
const LIST_CHANGED: ReadonlyMap<string, ListKind> = new Map([
  ['notifications/tools/list_changed', 'tools'],
  ['notifications/resources/list_changed', 'resources'],
  ['notifications/prompts/list_changed', 'prompts'],
]);

/**
 * A Model Context Protocol client over any `McpTransport`. Speaks both protocol eras: the modern
 * per-request envelope (`server/discover`, no session) and the `initialize` handshake with an
 * optional session. A session the server expires is re-established once, transparently, since the
 * server did not run a request it rejected for an unknown session.
 */
export class McpClient {
  readonly requestTimeoutMs: number;
  readonly maxTools: number;
  readonly maxResources: number;
  readonly maxPrompts: number;
  readonly maxResourceBytes: number;
  readonly maxPages: number;
  readonly #transport: McpTransport;
  readonly #clientInfo: ClientInfo;
  readonly #era: 'auto' | 'modern' | 'legacy';
  readonly #clock: Clock;
  readonly #lists: Record<ListKind, Set<() => void>> = {
    tools: new Set(),
    resources: new Set(),
    prompts: new Set(),
  };
  readonly #updated = new Set<(uri: string) => void>();
  #hello: ServerHello | undefined;
  #connecting: Promise<ServerHello> | undefined;
  #listening: AbortController | undefined;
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
    this.maxResources = requireInteger(options.maxResources ?? 1000, 'maxResources', { min: 1 });
    this.maxPrompts = requireInteger(options.maxPrompts ?? 1000, 'maxPrompts', { min: 1 });
    this.maxResourceBytes = requireInteger(
      options.maxResourceBytes ?? 8 * 1024 * 1024,
      'maxResourceBytes',
      { min: 1 },
    );
    this.maxPages = requireInteger(options.maxPages ?? 100, 'maxPages', { min: 1 });
    this.#era = requireOneOf(options.era ?? 'auto', 'era', ['auto', 'modern', 'legacy']);
    this.#clock = options.clock ?? new SystemClock();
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
  listTools(signal?: AbortSignal): Promise<McpTool[]> {
    return this.#list('tools/list', 'tools', this.maxTools, parseTool, signal);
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

  /** Every resource the server lists, across pages. */
  listResources(signal?: AbortSignal): Promise<McpResource[]> {
    return this.#list('resources/list', 'resources', this.maxResources, parseResource, signal);
  }

  /** Every resource template the server lists, across pages. */
  listResourceTemplates(signal?: AbortSignal): Promise<McpResourceTemplate[]> {
    return this.#list(
      'resources/templates/list',
      'resourceTemplates',
      this.maxResources,
      parseResourceTemplate,
      signal,
    );
  }

  /** Reads a resource. Refuses contents larger than `maxResourceBytes` in all. */
  async readResource(uri: string, options: ReadOptions = {}): Promise<McpResourceContents[]> {
    requireString(uri, 'uri', { maxLength: 8192 });
    const result = await this.#request('resources/read', { uri }, { ...options, name: uri });
    return parseResourceContents(result.contents, this.maxResourceBytes);
  }

  /** Every prompt the server lists, across pages. */
  listPrompts(signal?: AbortSignal): Promise<McpPrompt[]> {
    return this.#list('prompts/list', 'prompts', this.maxPrompts, parsePrompt, signal);
  }

  /** Fills in a prompt with its arguments. */
  async getPrompt(
    name: string,
    args: Readonly<Record<string, string>> = {},
    options: ReadOptions = {},
  ): Promise<GetPromptResult> {
    requireString(name, 'name', { maxLength: 256 });
    for (const value of Object.values(args))
      if (typeof value !== 'string') throw new TypeError('Prompt arguments must be strings.');
    const result = await this.#request(
      'prompts/get',
      { name, arguments: { ...args } },
      { ...options, name },
    );
    return parsePromptResult(result, this.maxPrompts);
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
   * Keeps a stream of the server's notifications open and feeds them to the listeners, until the
   * client closes, `signal` aborts or the server ends the subscription. A stream that drops is
   * opened again after a doubling delay; when it cannot resume where it left off, every list and
   * watched resource is reported as changed, since changes may have been missed. Rejects after
   * `maxAttempts` consecutive failures, or at once on an error that retrying cannot fix. One
   * `listen` at a time.
   */
  async listen(options: ListenOptions = {}): Promise<ListenEnd> {
    if (this.#closed) throw new McpProtocolError('the client is closed.');
    if (this.#listening !== undefined)
      throw new TokenfoldError('already_listening', 'This client is already listening.');
    const watched = [...(options.resources ?? [])];
    if (watched.length > MAX_WATCHED)
      throw new RangeError(`listen watches at most ${MAX_WATCHED} resources.`);
    for (const uri of watched) requireString(uri, 'resources[]', { maxLength: 8192 });
    const reconnect = options.reconnect ?? {};
    const initialDelay = requireInteger(reconnect.initialDelayMs ?? 1000, 'initialDelayMs', {
      min: 1,
    });
    const maxDelay = requireInteger(reconnect.maxDelayMs ?? 30_000, 'maxDelayMs', {
      min: initialDelay,
    });
    const maxAttempts = requireInteger(reconnect.maxAttempts ?? 10, 'maxAttempts', { min: 1 });
    const stop = new AbortController();
    this.#listening = stop;
    const signal =
      options.signal === undefined ? stop.signal : AbortSignal.any([options.signal, stop.signal]);
    let lastEventId: string | undefined;
    let everOpened = false;
    let failures = 0;
    try {
      while (!signal.aborted) {
        let outcome: StreamOutcome = 'dropped';
        let failure: unknown;
        let delivered = false;
        let opened = false;
        const started = this.#clock.now();
        try {
          const hello = await this.connect(signal);
          const attempt: StreamAttempt = {
            watched,
            signal,
            lastEventId,
            opened: () => {
              opened = true;
              // A stream that cannot resume may have missed changes while it was down.
              if (everOpened && (hello.era === 'modern' || lastEventId === undefined))
                this.#reportMissed(watched);
              everOpened = true;
              if (options.onOpen !== undefined) safeCall(options.onOpen, []);
            },
            delivered: (id) => {
              delivered = true;
              if (id !== undefined) lastEventId = id;
            },
          };
          outcome =
            hello.era === 'modern'
              ? await this.#listenModern(hello, attempt)
              : await this.#listenLegacy(hello, attempt);
        } catch (error) {
          if (signal.aborted) break;
          if (error instanceof McpHttpError && error.code === 'session_expired') {
            this.#hello = undefined;
            lastEventId = undefined;
          } else if (!(error instanceof McpHttpError && error.retryable)) throw error;
          failure = error;
        }
        if (outcome !== 'dropped') return outcome;
        if (signal.aborted) break;
        // A stream that opened and then delivered something, or stayed up a while, was healthy:
        // start counting again. A failed attempt never counts, however long it took.
        const healthy = opened && (delivered || this.#clock.now() - started >= maxDelay);
        failures = healthy ? 0 : failures + 1;
        if (failures >= maxAttempts)
          throw failure ?? new McpProtocolError('the notification stream kept closing.');
        try {
          await this.#clock.sleep(
            Math.min(initialDelay * 2 ** Math.max(0, failures - 1), maxDelay),
            signal,
          );
        } catch {
          break;
        }
      }
      return stop.signal.aborted ? 'closed' : 'aborted';
    } finally {
      if (this.#listening === stop) this.#listening = undefined;
    }
  }

  /**
   * Called when the server says its tool list changed (`notifications/tools/list_changed`, seen on
   * any reply stream or on `listen`). Returns a function that stops listening.
   */
  onToolsChanged(listener: () => void): () => void {
    return add(this.#lists.tools, listener);
  }

  /** Called when the server says its resource list changed. Returns a function that stops listening. */
  onResourcesChanged(listener: () => void): () => void {
    return add(this.#lists.resources, listener);
  }

  /** Called when the server says its prompt list changed. Returns a function that stops listening. */
  onPromptsChanged(listener: () => void): () => void {
    return add(this.#lists.prompts, listener);
  }

  /**
   * Called with the URI of a watched resource that changed (`notifications/resources/updated`).
   * Resources are watched through `listen`. Returns a function that stops listening.
   */
  onResourceUpdated(listener: (uri: string) => void): () => void {
    return add(this.#updated, listener);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#hello = undefined;
    this.#listening?.abort(new McpProtocolError('the client is closed.'));
    for (const set of [...Object.values(this.#lists), this.#updated]) set.clear();
    await this.#transport.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  async #list<T>(
    method: string,
    key: string,
    max: number,
    parse: (value: unknown) => T,
    signal: AbortSignal | undefined,
  ): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < this.maxPages; page++) {
      const result = await this.#request(
        method,
        cursor === undefined ? {} : { cursor },
        signal === undefined ? {} : { signal },
      );
      const listed = result[key];
      for (const raw of Array.isArray(listed) ? listed : []) {
        items.push(parse(raw));
        if (items.length > max)
          throw new McpProtocolError(`the server lists more than ${max} ${key}.`);
      }
      const next = result.nextCursor;
      if (typeof next !== 'string' || next === '') return items;
      if (seen.has(next)) throw new McpProtocolError(`the server repeated a ${method} cursor.`);
      seen.add(next);
      cursor = next;
    }
    throw new McpProtocolError(`${method} ran past ${this.maxPages} pages.`);
  }

  /** One `subscriptions/listen` request, kept open until the server ends it or the stream drops. */
  async #listenModern(hello: ServerHello, attempt: StreamAttempt): Promise<StreamOutcome> {
    const id = this.#nextId++;
    const done = new AbortController();
    const signal = AbortSignal.any([attempt.signal, done.signal]);
    const notifications: JsonObject = {
      toolsListChanged: true,
      promptsListChanged: true,
      resourcesListChanged: true,
    };
    if (attempt.watched.length > 0) notifications.resourceSubscriptions = [...attempt.watched];
    try {
      const replies = await this.#transport.send(
        this.#envelope(id, 'subscriptions/listen', { notifications }, hello),
        { signal, headers: this.#headers(hello, 'subscriptions/listen', undefined) },
      );
      let open = false;
      try {
        for await (const message of replies) {
          if ('id' in message && message.id === id && !('method' in message)) {
            if (!('error' in message)) return 'ended';
            if (message.error.code === -32601) return 'unsupported';
            throw new McpError(message.error.code, message.error.message, message.error.data);
          }
          if (!open) {
            open = true;
            attempt.opened();
          }
          attempt.delivered(undefined);
          this.#handle(message, undefined, {}, signal);
        }
      } catch (error) {
        if (dropped(error, attempt.signal)) return 'dropped';
        throw error;
      }
      return 'dropped';
    } catch (error) {
      if (error instanceof McpHttpError && error.status === 405) return 'unsupported';
      throw error;
    } finally {
      done.abort();
    }
  }

  /** The session's GET stream, resumed after the last event id seen. */
  async #listenLegacy(hello: ServerHello, attempt: StreamAttempt): Promise<StreamOutcome> {
    if (this.#transport.openStream === undefined) return 'unsupported';
    const done = new AbortController();
    const signal = AbortSignal.any([attempt.signal, done.signal]);
    try {
      const stream = await this.#transport.openStream({
        signal,
        headers: this.#headers(hello, 'GET', undefined),
        ...(attempt.lastEventId === undefined ? {} : { lastEventId: attempt.lastEventId }),
      });
      if (stream === undefined) return 'unsupported';
      // Subscriptions belong to the session, so they are made again on every stream.
      for (const uri of attempt.watched)
        await this.#request('resources/subscribe', { uri }, { signal: attempt.signal });
      attempt.opened();
      try {
        for await (const event of stream) {
          attempt.delivered(event.id);
          this.#handle(event.message, undefined, {}, signal);
        }
      } catch (error) {
        if (dropped(error, attempt.signal)) return 'dropped';
        throw error;
      }
      return 'dropped';
    } finally {
      // Also cancels a stream that was never read (when a subscribe failed, for example).
      done.abort();
    }
  }

  /** After a reconnect that could not resume: report everything watched as changed. */
  #reportMissed(watched: readonly string[]): void {
    for (const set of Object.values(this.#lists)) for (const fn of set) safeCall(fn, []);
    for (const uri of watched) for (const fn of this.#updated) safeCall(fn, [uri]);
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
      { era: 'modern', protocolVersion: version },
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
      { era: 'legacy', protocolVersion: undefined },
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
      return await this.#exchange(method, params, options, hello);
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
      return this.#exchange(method, params, options, hello);
    }
  }

  async #notify(method: string, signal?: AbortSignal): Promise<void> {
    const hello = this.#hello;
    const headers = hello === undefined ? {} : this.#headers(hello, method, undefined);
    const replies = await this.#transport.send(
      { jsonrpc: '2.0', method },
      { signal: signal ?? AbortSignal.timeout(this.requestTimeoutMs), headers },
    );
    for await (const _ of replies) {
      // A notification has no reply; anything sent is ignored.
    }
  }

  /** A request, with the modern revision's `_meta` envelope when that is the era. */
  #envelope(
    id: RequestId,
    method: string,
    params: JsonObject,
    era: Pick<ServerHello, 'era'> & { protocolVersion: string | undefined },
    progress = false,
  ): JsonRpcRequest {
    const meta: JsonObject = {};
    if (progress) meta.progressToken = id;
    if (era.era === 'modern' && era.protocolVersion !== undefined) {
      meta[META_KEYS.protocolVersion] = era.protocolVersion;
      meta[META_KEYS.clientCapabilities] = {};
      meta[META_KEYS.clientInfo] = { ...this.#clientInfo };
    }
    return {
      jsonrpc: '2.0',
      id,
      method,
      params: Object.keys(meta).length > 0 ? { ...params, _meta: meta } : params,
    };
  }

  async #exchange(
    method: string,
    params: JsonObject,
    options: RequestOptions,
    era: Pick<ServerHello, 'era'> & { protocolVersion: string | undefined },
  ): Promise<JsonObject> {
    const id: RequestId = this.#nextId++;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    const request = this.#envelope(id, method, params, era, options.onProgress !== undefined);
    try {
      const replies = await this.#transport.send(request, {
        signal,
        headers: this.#headers(era, method, options.name),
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
    id: RequestId | undefined,
    options: RequestOptions,
    signal: AbortSignal,
  ): void {
    if (!('method' in message)) return;
    const params = message.params ?? {};
    const changed = LIST_CHANGED.get(message.method);
    if (
      message.method === 'notifications/progress' &&
      id !== undefined &&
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
    } else if (changed !== undefined && !('id' in message)) {
      for (const listener of this.#lists[changed]) safeCall(listener, []);
    } else if (message.method === 'notifications/resources/updated' && !('id' in message)) {
      const uri = params.uri;
      if (typeof uri !== 'string' || uri === '' || uri.length > 8192) return;
      for (const listener of this.#updated) safeCall(listener, [uri]);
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
    era: Pick<ServerHello, 'era'> & { protocolVersion: string | undefined },
    method: string,
    name: string | undefined,
  ): Record<string, string> {
    const version = era.protocolVersion;
    if (version === undefined) return {};
    if (era.era === 'legacy') return { 'mcp-protocol-version': version };
    return {
      'mcp-protocol-version': version,
      'mcp-method': method,
      ...(name === undefined ? {} : { 'mcp-name': headerValue(name) }),
    };
  }
}

/** Whether an error while reading a stream is a drop to reconnect from, not a failure to report. */
function dropped(error: unknown, signal: AbortSignal): boolean {
  return !signal.aborted && !(error instanceof McpError) && !(error instanceof McpProtocolError);
}

function add<F>(set: Set<F>, listener: F): () => void {
  if (typeof listener !== 'function') throw new TypeError('listener must be a function.');
  if (set.size >= MAX_LISTENERS) throw new RangeError(`At most ${MAX_LISTENERS} listeners.`);
  set.add(listener);
  return () => set.delete(listener);
}

/**
 * A header value as the modern revision carries it: printable ASCII as is, anything else as
 * `=?base64?<UTF-8 in base64>?=`.
 */
function headerValue(value: string): string {
  if (/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value) && !value.startsWith('=?'))
    return value;
  let binary = '';
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return `=?base64?${btoa(binary)}?=`;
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
