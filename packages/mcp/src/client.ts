import {
  type Clock,
  canonicalJson,
  isJsonObject,
  type Json,
  type JsonObject,
  raceAbort,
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
  parseToolResult,
  requiredList,
} from './parse.ts';
import {
  type McpTransport,
  type Replies,
  type SendOptions,
  StreamableHttpTransport,
  toMessage,
} from './transport.ts';
import {
  type CallToolResult,
  type ClientInfo,
  type GetPromptResult,
  type JsonRpcError,
  type JsonRpcMessage,
  type JsonRpcResult,
  LEGACY_VERSIONS,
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
  /** Most messages consumed for one finite request. Defaults to 10,000. */
  readonly maxReplyMessages?: number;
  /** Largest incoming message or outgoing tool/prompt arguments in UTF-8 bytes of canonical JSON. Defaults to the HTTP transport limit or 16 MiB. */
  readonly maxMessageBytes?: number;
  /** Most pages in one listing. Defaults to 100. */
  readonly maxPages?: number;
  /** Most resource URIs to subscribe to at once. Defaults to 100. */
  readonly maxWatchedResources?: number;
  /** Most callbacks registered per notification kind. Defaults to 64. */
  readonly maxListeners?: number;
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
  /** Resource URIs to watch for `onResourceUpdated`. Bounded by the client’s maxWatchedResources. */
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

interface RequestOptions extends Omit<CallOptions, 'signal'> {
  readonly signal?: AbortSignal | undefined;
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

const LIST_CHANGED = /^notifications\/(tools|resources|prompts)\/list_changed$/;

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
  readonly maxReplyMessages: number;
  readonly maxMessageBytes: number;
  readonly maxWatchedResources: number;
  readonly maxListeners: number;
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
  #connecting: Promise<ServerHello | undefined> | undefined;
  #listening = false;
  #nextId = 1;
  readonly #lifetime = new AbortController();

  constructor(options: McpClientOptions) {
    if (typeof options?.transport?.send !== 'function')
      throw new TypeError('transport must be an McpTransport.');
    this.#transport = options.transport;
    this.#clientInfo = options.clientInfo ?? { name: 'tokenfold', version: '0.1.0' };
    const limit = (
      name:
        | 'requestTimeoutMs'
        | 'maxTools'
        | 'maxResources'
        | 'maxPrompts'
        | 'maxResourceBytes'
        | 'maxReplyMessages'
        | 'maxMessageBytes'
        | 'maxPages',
      fallback: number,
    ): number => requireInteger(options[name] ?? fallback, name, { min: 1 });
    this.requestTimeoutMs = limit('requestTimeoutMs', 60_000);
    this.maxTools = limit('maxTools', 1000);
    this.maxResources = limit('maxResources', 1000);
    this.maxPrompts = limit('maxPrompts', 1000);
    this.maxResourceBytes = limit('maxResourceBytes', 8 * 1024 * 1024);
    this.maxPages = limit('maxPages', 100);
    this.maxReplyMessages = limit('maxReplyMessages', 10_000);
    this.maxMessageBytes = limit(
      'maxMessageBytes',
      options.transport instanceof StreamableHttpTransport
        ? options.transport.maxMessageBytes
        : 16 * 1024 * 1024,
    );
    this.maxWatchedResources = requireInteger(
      options.maxWatchedResources ?? 100,
      'maxWatchedResources',
    );
    this.maxListeners = requireInteger(options.maxListeners ?? 64, 'maxListeners');
    this.#era = requireOneOf(options.era ?? 'auto', 'era', ['auto', 'modern', 'legacy']);
    this.#clock = options.clock ?? new SystemClock();
  }

  /** What `connect` established, once it has. */
  get hello(): ServerHello | undefined {
    return this.#hello;
  }

  /** Connects, or returns the existing connection. Other methods connect on first use. */
  async connect(signal?: AbortSignal): Promise<ServerHello> {
    const caller = this.#openSignal(signal);
    while (true) {
      caller.throwIfAborted();
      if (this.#hello !== undefined) return this.#hello;
      this.#connecting ??= this.#timed('connect', { signal: caller }, (signal) =>
        this.#handshake(signal),
      )
        .catch((error: unknown) => {
          if (!caller.aborted) throw error;
          // A caller still waiting can retry a handshake cancelled by its initiator.
          return undefined;
        })
        .finally(() => {
          this.#connecting = undefined;
        });
      const hello = await raceAbort(this.#connecting, caller);
      if (hello !== undefined) return hello;
    }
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
    const { signal, timeoutMs } = options;
    signal?.throwIfAborted();
    requireString(name, 'name', { maxLength: 256 });
    let onProgress: CallOptions['onProgress'];
    try {
      onProgress = options.onProgress;
    } catch {
      // A progress observer can be unavailable without affecting the call.
    }
    const snapshot = this.#snapshot(args);
    if (!isJsonObject(snapshot)) throw new TypeError('Tool arguments must be an object.');
    const result = await this.#request(
      'tools/call',
      { name, arguments: snapshot },
      {
        signal,
        name,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(typeof onProgress === 'function' ? { onProgress } : {}),
      },
    );
    return parseToolResult(result);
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
    options.signal?.throwIfAborted();
    const snapshot = this.#snapshot(args);
    if (!isJsonObject(snapshot)) throw new TypeError('Prompt arguments must be an object.');
    for (const value of Object.values(snapshot))
      if (typeof value !== 'string') throw new TypeError('Prompt arguments must be strings.');
    const result = await this.#request(
      'prompts/get',
      { name, arguments: snapshot },
      { ...options, name },
    );
    return parsePromptResult(result, this.maxPrompts);
  }

  /** Checks the server is answering: `ping`, or `server/discover` in the modern revision, which has no ping. */
  async ping(signal?: AbortSignal): Promise<void> {
    const hello = await this.connect(signal);
    await this.#request(hello.era === 'modern' ? 'server/discover' : 'ping', {}, { signal });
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
    this.#lifetime.signal.throwIfAborted();
    if (this.#listening)
      throw new TokenfoldError('already_listening', 'This client is already listening.');
    const resources = options.resources ?? [];
    if (!Array.isArray(resources)) throw new TypeError('resources must be an array.');
    const count = resources.length;
    if (!Number.isSafeInteger(count) || count < 0 || count > this.maxWatchedResources)
      throw new RangeError(`listen watches at most ${this.maxWatchedResources} resources.`);
    const watched = Array.from({ length: count }, (_, index) =>
      requireString(resources[index], 'resources[]', { maxLength: 8192 }),
    );
    const reconnect = options.reconnect ?? {};
    const initialDelay = requireInteger(reconnect.initialDelayMs ?? 1000, 'initialDelayMs', {
      min: 1,
    });
    const maxDelay = requireInteger(reconnect.maxDelayMs ?? 30_000, 'maxDelayMs', {
      min: initialDelay,
    });
    const maxAttempts = requireInteger(reconnect.maxAttempts ?? 10, 'maxAttempts', { min: 1 });
    this.#listening = true;
    let lastEventId: string | undefined;
    let everOpened = false;
    let failures = 0;
    try {
      const signal = this.#openSignal(options.signal);
      while (!signal.aborted) {
        let outcome: StreamOutcome = 'dropped';
        let failure: unknown;
        let delivered = false;
        let opened = false;
        const started = this.#clock.now();
        const done = new AbortController();
        let hello: ServerHello | undefined;
        try {
          hello = await this.connect(signal);
          const attempt: StreamAttempt = {
            watched,
            signal: AbortSignal.any([signal, done.signal]),
            lastEventId,
            opened: () => {
              if (opened) return;
              opened = true;
              // A stream that cannot resume may have missed changes while it was down.
              if (everOpened && (hello?.era === 'modern' || lastEventId === undefined))
                this.#reportMissed(watched);
              everOpened = true;
              safeCall(() => options.onOpen?.(), []);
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
          if (hello?.era === 'modern' && error instanceof McpHttpError && error.status === 405)
            return 'unsupported';
          if (this.#expired(hello, error)) {
            lastEventId = undefined;
          } else if (!(error instanceof McpHttpError && error.retryable)) throw error;
          failure = error;
        } finally {
          done.abort();
        }
        if (outcome !== 'dropped') return outcome;
        if (signal.aborted) break;
        // A stream that opened and then delivered something, or stayed up a while, was healthy:
        // start counting again. A failed attempt never counts, however long it took.
        const healthy = opened && (delivered || this.#clock.now() - started >= maxDelay);
        failures = healthy ? 0 : failures + 1;
        if (failures >= maxAttempts)
          throw failure ?? new McpProtocolError('notification stream closed repeatedly.');
        try {
          await raceAbort(
            this.#clock.sleep(
              Math.min(initialDelay * 2 ** Math.max(0, failures - 1), maxDelay),
              signal,
            ),
            signal,
          );
        } catch (error) {
          if (!signal.aborted) throw error;
          break;
        }
      }
      return this.#lifetime.signal.aborted ? 'closed' : 'aborted';
    } finally {
      this.#listening = false;
    }
  }

  /**
   * Called when the server says its tool list changed (`notifications/tools/list_changed`, seen on
   * any reply stream or on `listen`). Returns a function that stops listening.
   */
  onToolsChanged(listener: () => void): () => void {
    return add(this.#lists.tools, listener, this.maxListeners);
  }

  /** Called when the server says its resource list changed. Returns a function that stops listening. */
  onResourcesChanged(listener: () => void): () => void {
    return add(this.#lists.resources, listener, this.maxListeners);
  }

  /** Called when the server says its prompt list changed. Returns a function that stops listening. */
  onPromptsChanged(listener: () => void): () => void {
    return add(this.#lists.prompts, listener, this.maxListeners);
  }

  /**
   * Called with the URI of a watched resource that changed (`notifications/resources/updated`).
   * Resources are watched through `listen`. Returns a function that stops listening.
   */
  onResourceUpdated(listener: (uri: string) => void): () => void {
    return add(this.#updated, listener, this.maxListeners);
  }

  async close(signal?: AbortSignal): Promise<void> {
    this.#lifetime.abort(new McpProtocolError('the client is closed.'));
    this.#hello = undefined;
    for (const set of [...Object.values(this.#lists), this.#updated]) set.clear();
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const cleanup = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      await raceAbort(this.#transport.close(cleanup), cleanup);
    } catch (error) {
      if (timeout.aborted && cleanup.reason === timeout.reason)
        throw new McpTimeoutError('close', this.requestTimeoutMs);
      cleanup.throwIfAborted();
      throw error;
    }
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
      const result = await this.#request(method, cursor === undefined ? {} : { cursor }, {
        signal,
      });
      for (const raw of requiredList(result[key], key)) {
        items.push(parse(raw));
        if (items.length > max) throw new McpProtocolError(`more than ${max} ${key}.`);
      }
      const next = result.nextCursor;
      if (next === undefined) return items;
      if (typeof next !== 'string' || next === '')
        throw new McpProtocolError('invalid pagination cursor.');
      if (seen.has(next)) throw new McpProtocolError(`the server repeated a ${method} cursor.`);
      seen.add(next);
      cursor = next;
    }
    throw new McpProtocolError(`${method} ran past ${this.maxPages} pages.`);
  }

  /** One `subscriptions/listen` request, kept open until the server ends it or the stream drops. */
  async #listenModern(hello: ServerHello, attempt: StreamAttempt): Promise<StreamOutcome> {
    const id = this.#nextId++;
    const { signal } = attempt;
    const notifications: JsonObject = {
      toolsListChanged: true,
      promptsListChanged: true,
      resourcesListChanged: true,
    };
    if (attempt.watched.length > 0) notifications.resourceSubscriptions = [...attempt.watched];
    const pending = this.#sendRequest(id, 'subscriptions/listen', { notifications }, hello, signal);
    const replies = await openIterator(pending, signal);
    try {
      for await (const value of readIterator(replies, signal)) {
        const message = this.#message(value);
        signal.throwIfAborted();
        if (isReply(message, id)) {
          if (!('error' in message)) return 'ended';
          if (message.error.code === -32601) return 'unsupported';
          throw new McpError(message.error.code);
        }
        attempt.opened();
        signal.throwIfAborted();
        attempt.delivered(undefined);
        this.#handle(message, undefined, {}, signal);
      }
    } catch (error) {
      if (!dropped(error, signal)) throw error;
    }
    return 'dropped';
  }

  /** The session's GET stream, resumed after the last event id seen. */
  async #listenLegacy(hello: ServerHello, attempt: StreamAttempt): Promise<StreamOutcome> {
    if (this.#transport.openStream === undefined) return 'unsupported';
    const { signal } = attempt;
    const stream = await openIterator(
      this.#transport.openStream({
        signal,
        headers: { 'mcp-protocol-version': hello.protocolVersion },
        ...(attempt.lastEventId === undefined ? {} : { lastEventId: attempt.lastEventId }),
      }),
      signal,
    );
    if (stream === undefined) {
      signal.throwIfAborted();
      return 'unsupported';
    }
    // Subscriptions belong to the session, so they are made again on every stream.
    try {
      signal.throwIfAborted();
      for (const uri of attempt.watched)
        await this.#request('resources/subscribe', { uri }, { signal });
      attempt.opened();
    } catch (error) {
      safeCall(() => stream.return?.(), []);
      throw error;
    }
    try {
      for await (const event of readIterator(stream, signal)) {
        if (!isJsonObject(event as unknown)) throw new McpProtocolError('invalid stream event.');
        const { id, message } = readTransportValue(() => ({
          id: event.id,
          message: event.message,
        }));
        if (id !== undefined && (typeof id !== 'string' || id.length > 256 || /[\r\n\0]/.test(id)))
          throw new McpProtocolError('invalid stream event id.');
        const checked = this.#message(message);
        signal.throwIfAborted();
        attempt.delivered(id);
        this.#handle(checked, undefined, {}, signal);
      }
    } catch (error) {
      if (!dropped(error, signal)) throw error;
    }
    return 'dropped';
  }

  /** After a reconnect that could not resume: report everything watched as changed. */
  #reportMissed(watched: readonly string[]): void {
    for (const set of Object.values(this.#lists)) notify(set, []);
    for (const uri of watched) notify(this.#updated, [uri]);
  }

  #openSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([this.#lifetime.signal, signal]) : this.#lifetime.signal;
  }

  async #handshake(signal: AbortSignal): Promise<ServerHello> {
    let hello: ServerHello | undefined;
    if (this.#era !== 'legacy') {
      try {
        hello = await this.#discover(signal);
      } catch (error) {
        if (this.#era === 'modern' || !fallsBack(error)) throw error;
      }
    }
    hello ??= await this.#initialize(signal);
    signal.throwIfAborted();
    this.#hello = hello;
    return hello;
  }

  async #discover(signal: AbortSignal): Promise<ServerHello> {
    const version = MODERN_VERSIONS[0]!;
    const result = await this.#exchange(
      'server/discover',
      {},
      { signal },
      { era: 'modern', protocolVersion: version },
    );
    const { supportedVersions } = result;
    const chosen = Array.isArray(supportedVersions)
      ? MODERN_VERSIONS.find((v) => supportedVersions.includes(v))
      : undefined;
    if (chosen === undefined) throw new McpError(-32602);
    const meta = isJsonObject(result._meta) ? result._meta : {};
    return serverHello(result, 'modern', chosen, meta[META_KEYS.serverInfo]);
  }

  async #initialize(signal: AbortSignal): Promise<ServerHello> {
    this.#transport.resetSession();
    const result = await this.#exchange(
      'initialize',
      {
        protocolVersion: LEGACY_VERSIONS[0]!,
        capabilities: {},
        clientInfo: { ...this.#clientInfo },
      },
      { signal },
      { era: 'legacy', protocolVersion: undefined },
    );
    const version = result.protocolVersion;
    if (typeof version !== 'string' || !LEGACY_VERSIONS.includes(version)) {
      throw new McpProtocolError(`unsupported legacy protocol revision.`);
    }
    const hello = serverHello(result, 'legacy', version, result.serverInfo);
    const method = 'notifications/initialized';
    await this.#sendWithoutReply(
      { jsonrpc: '2.0', method },
      {
        signal,
        headers: { 'mcp-protocol-version': hello.protocolVersion },
      },
    );
    return hello;
  }

  async #request(method: string, params: JsonObject, options: RequestOptions): Promise<JsonObject> {
    return this.#timed(method, options, async (signal) => {
      for (let attempt = 0; ; attempt++) {
        const hello = await this.connect(signal);
        try {
          return await this.#exchange(method, params, { ...options, signal }, hello);
        } catch (error) {
          if (!this.#expired(hello, error) || attempt > 0) throw error;
        }
      }
    });
  }

  async #timed<T>(
    method: string,
    options: RequestOptions,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const ms = options.timeoutMs ?? this.requestTimeoutMs;
    const timeout = AbortSignal.timeout(ms);
    const signal = AbortSignal.any([this.#openSignal(options.signal), timeout]);
    try {
      signal.throwIfAborted();
      return await work(signal);
    } catch (error) {
      if (timeout.aborted && signal.reason === timeout.reason)
        throw new McpTimeoutError(method, ms);
      signal.throwIfAborted();
      throw error;
    }
  }

  #expired(hello: ServerHello | undefined, error: unknown): boolean {
    if (
      hello?.era !== 'legacy' ||
      !(error instanceof McpHttpError) ||
      error.code !== 'session_expired'
    )
      return false;
    if (this.#hello === hello) this.#hello = undefined;
    return true;
  }

  async #sendWithoutReply(message: JsonRpcMessage, options: SendOptions): Promise<void> {
    const replies = this.#transport.send(message, options);
    for await (const value of receive(replies, options.signal, this.maxReplyMessages)) {
      this.#message(value);
      // A notification has no reply; anything sent is ignored.
    }
  }

  /** A request, with the modern revision's `_meta` envelope when that is the era. */
  #sendRequest(
    id: RequestId,
    method: string,
    params: JsonObject,
    era: Pick<ServerHello, 'era'> & { protocolVersion: string | undefined },
    signal: AbortSignal,
    options: RequestOptions = {},
  ): Promise<Replies> {
    const headers: Record<string, string> = {};
    const version = era.protocolVersion;
    if (version !== undefined) headers['mcp-protocol-version'] = version;
    const meta: JsonObject = {};
    if (options.onProgress !== undefined) meta.progressToken = id;
    if (era.era === 'modern' && version !== undefined) {
      headers['mcp-method'] = method;
      if (options.name !== undefined) headers['mcp-name'] = headerValue(options.name);
      meta[META_KEYS.protocolVersion] = version;
      meta[META_KEYS.clientCapabilities] = {};
      meta[META_KEYS.clientInfo] = { ...this.#clientInfo };
    }
    return this.#transport.send(
      {
        jsonrpc: '2.0',
        id,
        method,
        params: Object.keys(meta).length > 0 ? { ...params, _meta: meta } : params,
      },
      { signal, headers },
    );
  }

  async #exchange(
    method: string,
    params: JsonObject,
    options: RequestOptions & { signal: AbortSignal },
    era: Pick<ServerHello, 'era'> & { protocolVersion: string | undefined },
  ): Promise<JsonObject> {
    const id: RequestId = this.#nextId++;
    const { signal } = options;
    signal.throwIfAborted();
    const replies = this.#sendRequest(id, method, params, era, signal, options);
    for await (const value of receive(replies, signal, this.maxReplyMessages)) {
      const message = this.#message(value);
      signal.throwIfAborted();
      if (isReply(message, id)) {
        if ('error' in message) throw new McpError(message.error.code);
        return message.result;
      }
      this.#handle(message, id, options, signal);
    }
    throw new McpProtocolError(`${method} ended without a reply.`);
  }

  #snapshot(value: unknown): Json {
    try {
      return JSON.parse(canonicalJson(value as Json, { maxBytes: this.maxMessageBytes })) as Json;
    } catch (cause) {
      throw new McpProtocolError('unreadable or oversized JSON payload.', { cause });
    }
  }

  #message(value: unknown): JsonRpcMessage {
    return toMessage(this.#snapshot(value));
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
    const changed = LIST_CHANGED.exec(message.method)?.[1] as ListKind | undefined;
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
      notify(this.#lists[changed], []);
    } else if (message.method === 'notifications/resources/updated' && !('id' in message)) {
      const uri = params.uri;
      if (typeof uri !== 'string' || uri === '' || uri.length > 8192) return;
      notify(this.#updated, [uri]);
    } else if ('id' in message) {
      // A request from the server (sampling, elicitation): this client offers none, except ping.
      const answer =
        message.method === 'ping'
          ? { result: {} }
          : { error: { code: -32601, message: 'Method not found' } };
      void this.#sendWithoutReply({ jsonrpc: '2.0', id: message.id, ...answer }, { signal }).catch(
        () => undefined,
      );
    }
  }
}

type Source<T> = AsyncIterable<T> | Iterable<T>;
type SourceIterator<T> = AsyncIterator<T> | Iterator<T>;

/** Release late streams even if the caller stopped waiting during transport setup. */
function openIterator<T>(
  pending: Promise<Source<T>>,
  signal: AbortSignal,
): Promise<SourceIterator<T>>;
function openIterator<T>(
  pending: Promise<Source<T> | undefined>,
  signal: AbortSignal,
): Promise<SourceIterator<T> | undefined>;
async function openIterator<T>(
  pending: Promise<Source<T> | undefined>,
  signal: AbortSignal,
): Promise<SourceIterator<T> | undefined> {
  const opening = pending.then((source) =>
    source === undefined
      ? undefined
      : readTransportValue(() =>
          Symbol.asyncIterator in source
            ? source[Symbol.asyncIterator]()
            : source[Symbol.iterator](),
        ),
  );
  try {
    return await raceAbort(opening, signal);
  } catch (error) {
    if (signal.aborted)
      void opening.then((iterator) => iterator?.return?.()).catch(() => undefined);
    throw error;
  }
}

async function* receive(
  pending: Promise<Replies>,
  signal: AbortSignal,
  maxMessages: number,
): AsyncGenerator<JsonRpcMessage> {
  yield* readIterator(await openIterator(pending, signal), signal, maxMessages);
}

async function* readIterator<T>(
  iterator: SourceIterator<T>,
  signal: AbortSignal,
  maxMessages?: number,
): AsyncGenerator<T> {
  let count = 0;
  let finished = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await raceAbort(Promise.resolve(iterator.next()), signal);
      signal.throwIfAborted();
      if (next === null || typeof next !== 'object')
        throw new McpProtocolError('invalid iterator result.');
      const done = readTransportValue(() => next.done);
      if (done !== undefined && typeof done !== 'boolean')
        throw new McpProtocolError('invalid iterator result.');
      if (done) {
        finished = true;
        return;
      }
      if (maxMessages !== undefined && ++count > maxMessages)
        throw new McpProtocolError(
          `the request exceeded its limit of ${maxMessages} reply messages.`,
        );
      yield readTransportValue(() => next.value);
    }
  } finally {
    if (!finished) safeCall(() => iterator.return?.(), []);
  }
}

function readTransportValue<T>(read: () => T): T {
  try {
    return read();
  } catch (cause) {
    throw new McpProtocolError('the transport returned an unreadable stream value.', { cause });
  }
}

function isReply(message: JsonRpcMessage, id: RequestId): message is JsonRpcResult | JsonRpcError {
  return 'id' in message && message.id === id && !('method' in message);
}

/** Whether an error while reading a stream is a drop to reconnect from, not a failure to report. */
function dropped(error: unknown, signal: AbortSignal): boolean {
  return !signal.aborted && !(error instanceof McpError) && !(error instanceof McpProtocolError);
}

function notify<A extends unknown[]>(listeners: Set<(...args: A) => void>, args: A): void {
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) safeCall(listener, args);
  }
}

function add<F>(set: Set<F>, listener: F, max: number): () => void {
  if (typeof listener !== 'function') throw new TypeError('listener must be a function.');
  if (set.size >= max) throw new RangeError(`At most ${max} listeners.`);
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
  if (error instanceof McpHttpError) return [400, 404, 405].includes(error.status);
  return false;
}

function serverHello(
  result: JsonObject,
  era: ServerHello['era'],
  protocolVersion: string,
  info: unknown,
): ServerHello {
  const row = isJsonObject(info) ? info : {};
  const capabilities = structuredClone(
    isJsonObject(result.capabilities) ? result.capabilities : {},
  );
  return Object.freeze({
    era,
    protocolVersion,
    serverInfo: Object.freeze({
      name: typeof row.name === 'string' ? row.name.slice(0, 200) : 'unknown',
      version: typeof row.version === 'string' ? row.version.slice(0, 100) : 'unknown',
    }),
    get capabilities(): JsonObject {
      return structuredClone(capabilities);
    },
    ...(typeof result.instructions === 'string' ? { instructions: result.instructions } : {}),
  });
}
