import { parseRetryAfter } from '@tokenfold/ai';
import { SseDecoder } from '@tokenfold/ai/sse';
import { isJsonObject, requireInteger } from '@tokenfold/util';
import type { AuthProvider } from './auth.ts';
import { McpHttpError, McpProtocolError } from './errors.ts';
import type { JsonRpcMessage } from './types.ts';

/** The messages a server sends back for one message, in order. */
export type Replies = AsyncIterable<JsonRpcMessage> | Iterable<JsonRpcMessage>;

/** How one message is sent. */
export interface SendOptions {
  readonly signal: AbortSignal;
  /** Protocol headers the client sets for this message (`MCP-Protocol-Version`, `Mcp-Method`). */
  readonly headers?: Readonly<Record<string, string>>;
}

/** How the session's stream of server messages is opened. */
export interface StreamOptions extends SendOptions {
  /** The id of the last event received, so the server can resume after it. */
  readonly lastEventId?: string;
}

/** A message on the session's stream, with the event id the server gave it. */
export interface StreamEvent {
  readonly id?: string;
  readonly message: JsonRpcMessage;
}

/**
 * Carries JSON-RPC messages to a server and the messages that answer them. `StreamableHttpTransport`
 * is the one this package ships; a Node app can supply a stdio transport of its own.
 */
export interface McpTransport {
  /** Sends one message and returns what the server sends back for it (empty for a notification). */
  send(message: JsonRpcMessage, options: SendOptions): Promise<Replies>;
  /**
   * Opens the session's stream of messages the server sends on its own (the 2025 revisions' GET
   * stream). Resolves to `undefined` when the server offers none. Optional: without it, the
   * 2025 revisions get no notifications outside replies.
   */
  openStream?(options: StreamOptions): Promise<AsyncIterable<StreamEvent> | undefined>;
  /** The session the server assigned, if any. */
  readonly sessionId: string | undefined;
  /** Forgets the session, so the next exchange starts a new one. */
  resetSession(): void;
  close(): Promise<void>;
}

export interface StreamableHttpOptions {
  readonly url: string | URL;
  /** Extra headers on every request. Credentials go through `auth`, not here. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly auth?: AuthProvider;
  readonly fetch?: typeof fetch;
  /** Largest message accepted from the server. Defaults to 16 MiB. */
  readonly maxMessageBytes?: number;
}

const LOOPBACK: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const FORBIDDEN_HEADERS = /^(authorization|cookie|proxy-authorization|mcp-session-id)$/i;

/** Checks an MCP or OAuth endpoint: HTTPS, except a server on this machine; no credentials in it. */
export function checkEndpoint(value: string | URL, name = 'url'): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${name} is not a URL.`);
  }
  if (url.username !== '' || url.password !== '')
    throw new TypeError(`${name} may not carry credentials.`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new TypeError(`${name} must use HTTPS (plain HTTP only for localhost).`);
  }
  return url;
}

/**
 * MCP's Streamable HTTP transport over `fetch`. Each message is a POST; the server answers with
 * one JSON message, a stream of server-sent events, or nothing (202 for a notification). A session
 * id the server assigns is sent back on later requests. On 401 the `auth` provider gets one chance
 * to refresh before the request fails.
 */
export class StreamableHttpTransport implements McpTransport {
  readonly url: URL;
  readonly maxMessageBytes: number;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #auth: AuthProvider | undefined;
  readonly #fetch: typeof fetch;
  readonly #sse: SseDecoder;
  #sessionId: string | undefined;

  constructor(options: StreamableHttpOptions) {
    this.url = checkEndpoint(options.url);
    this.maxMessageBytes = requireInteger(
      options.maxMessageBytes ?? 16 * 1024 * 1024,
      'maxMessageBytes',
      {
        min: 1024,
      },
    );
    for (const name of Object.keys(options.headers ?? {})) {
      if (FORBIDDEN_HEADERS.test(name)) throw new TypeError(`headers may not set ${name}.`);
    }
    this.#headers = { ...options.headers };
    this.#auth = options.auth;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#sse = new SseDecoder({ maxEventBytes: this.maxMessageBytes });
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  resetSession(): void {
    this.#sessionId = undefined;
  }

  async send(message: JsonRpcMessage, options: SendOptions): Promise<Replies> {
    const body = JSON.stringify(message);
    if (body.length > this.maxMessageBytes)
      throw new McpProtocolError('the outgoing message is too large.');
    const response = await this.#authorized(() => this.#post(body, options), options.signal);
    const type = contentType(response);
    if (!response.ok) {
      // The modern revision sends JSON-RPC errors with a matching HTTP status: read those as replies.
      const sessionLost = response.status === 404 && this.#sessionId !== undefined;
      if (
        !sessionLost &&
        response.status !== 401 &&
        type.startsWith('application/json') &&
        response.body !== null
      ) {
        const replies = await this.#json(abortable(response.body, options.signal)).catch(() => {
          options.signal.throwIfAborted();
          return [];
        });
        if (replies.length > 0 && replies.every((m) => 'error' in m)) return replies;
      } else {
        cancelBody(response.body);
      }
      throw this.#httpError(response);
    }
    const session = response.headers.get('mcp-session-id');
    if (session !== null && /^[\x21-\x7e]{1,256}$/.test(session)) this.#sessionId = session;
    if (response.status === 202 || response.status === 204 || response.body === null) {
      cancelBody(response.body);
      return [];
    }
    // Piped through the signal, so a stalled stream is cancelled when the request is.
    const stream = abortable(response.body, options.signal);
    if (type.startsWith('text/event-stream')) return this.#events(stream, options.signal);
    if (type.startsWith('application/json')) return this.#json(stream);
    cancelBody(stream);
    throw new McpProtocolError('the server answered with an unexpected content type.');
  }

  /** Opens the GET stream. A 405 means the server offers none. */
  async openStream(options: StreamOptions): Promise<AsyncIterable<StreamEvent> | undefined> {
    const response = await this.#authorized(async () => {
      const headers = await this.#requestHeaders(options.headers ?? {}, options.signal);
      headers.set('accept', 'text/event-stream');
      if (options.lastEventId !== undefined) headers.set('last-event-id', options.lastEventId);
      return this.#fetchChecked({ method: 'GET', headers, signal: options.signal });
    }, options.signal);
    const type = contentType(response);
    if (response.ok && response.body !== null && type.startsWith('text/event-stream')) {
      return this.#streamEvents(abortable(response.body, options.signal), options.signal);
    }
    cancelBody(response.body);
    if (response.status === 405) return undefined;
    if (!response.ok) throw this.#httpError(response);
    if (response.body === null) return undefined;
    throw new McpProtocolError('the server answered with an unexpected content type.');
  }

  /** Ends the session on the server, best effort. */
  async close(): Promise<void> {
    const session = this.#sessionId;
    this.#sessionId = undefined;
    if (session === undefined) return;
    try {
      const signal = AbortSignal.timeout(5000);
      const headers = await this.#requestHeaders({}, signal);
      headers.set('mcp-session-id', session);
      const response = await this.#fetchChecked({ method: 'DELETE', headers, signal });
      cancelBody(response.body);
    } catch {
      // The server forgets idle sessions on its own.
    }
  }

  /** Sends a request; on 401 the `auth` provider gets one chance to refresh before it is sent again. */
  async #authorized(send: () => Promise<Response>, signal: AbortSignal): Promise<Response> {
    signal.throwIfAborted();
    const response = await send();
    if (response.status !== 401 || this.#auth?.onUnauthorized === undefined) return response;
    try {
      const refreshed = await this.#auth.onUnauthorized(response, signal);
      signal.throwIfAborted();
      return refreshed ? send() : response;
    } finally {
      cancelBody(response.body);
    }
  }

  async #post(body: string, options: SendOptions): Promise<Response> {
    const headers = await this.#requestHeaders(options.headers ?? {}, options.signal);
    headers.set('content-type', 'application/json');
    headers.set('accept', 'application/json, text/event-stream');
    return this.#fetchChecked({ method: 'POST', headers, body, signal: options.signal });
  }

  async #fetchChecked(init: RequestInit & { signal: AbortSignal }): Promise<Response> {
    let response: Response;
    try {
      // Redirects are refused: an MCP endpoint has no reason to move a request, and following one
      // could carry the bearer token to another origin on a runtime that does not strip it.
      // `manual` rather than `error`, which Cloudflare Workers does not accept.
      response = await this.#fetch(this.url, { ...init, redirect: 'manual' });
    } catch (cause) {
      init.signal.throwIfAborted();
      throw new McpHttpError(0, 'network', { cause });
    }
    if (init.signal.aborted || isRedirect(response)) {
      cancelBody(response.body);
      init.signal.throwIfAborted();
      throw new McpHttpError(response.status, 'redirect');
    }
    return response;
  }

  async #requestHeaders(
    extra: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<Headers> {
    const headers = new Headers({ ...this.#headers, ...extra });
    if (this.#sessionId !== undefined) headers.set('mcp-session-id', this.#sessionId);
    const token = await this.#auth?.token(signal);
    signal.throwIfAborted();
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    return headers;
  }

  #httpError(response: Response): McpHttpError {
    const status = response.status;
    const retryAfterMs = parseRetryAfter(response.headers);
    if (status === 404 && this.#sessionId !== undefined) {
      this.#sessionId = undefined;
      return new McpHttpError(404, 'session_expired');
    }
    const code =
      status === 401
        ? 'unauthorized'
        : status === 403
          ? 'forbidden'
          : status === 429
            ? 'rate_limited'
            : 'http_error';
    return new McpHttpError(status, code, { retryAfterMs });
  }

  async #json(body: ReadableStream<Uint8Array>): Promise<JsonRpcMessage[]> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
        if (text.length > this.maxMessageBytes)
          throw new McpProtocolError('the server message is too large.');
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    text += decoder.decode();
    if (text.trim() === '') return [];
    const value = parseJson(text);
    return Array.isArray(value) ? value.map(toMessage) : [toMessage(value)];
  }

  async *#events(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ): AsyncGenerator<JsonRpcMessage> {
    for await (const event of this.#streamEvents(body, signal)) yield event.message;
  }

  async *#streamEvents(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ): AsyncGenerator<StreamEvent> {
    for await (const event of this.#sse.decode(body, signal)) {
      if (event.data.trim() === '') continue;
      const value = parseJson(event.data);
      const id = event.id !== undefined && event.id.length <= 256 ? { id: event.id } : {};
      for (const item of Array.isArray(value) ? value : [value]) {
        signal.throwIfAborted();
        yield { ...id, message: toMessage(item) };
      }
    }
  }
}

/** A redirect answered with `redirect: 'manual'`: a 3xx, or the opaque response browsers give. */
export function isRedirect(response: Response): boolean {
  // Workers' Response type has no 'opaqueredirect', so compare as a string.
  return (
    (response.type as string) === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  );
}

/**
 * `body`, erroring as soon as `signal` aborts and cancelling the source, so a stream that stalls
 * without closing cannot outlive its request. Works the same on every runtime.
 */
function abortable(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let onAbort: () => void;
  const cancel = (reason: unknown): void => {
    signal.removeEventListener('abort', onAbort);
    void reader.cancel(reason).catch(() => undefined);
    reader.releaseLock();
  };
  return new ReadableStream({
    start(controller) {
      onAbort = () => {
        controller.error(signal.reason);
        cancel(signal.reason);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (!chunk.done) {
          controller.enqueue(chunk.value);
          return;
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
      signal.removeEventListener('abort', onAbort);
      reader.releaseLock();
    },
    cancel,
  });
}

function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  void body?.cancel().catch(() => undefined);
}

function contentType(response: Response): string {
  return response.headers.get('content-type')?.toLowerCase() ?? '';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new McpProtocolError('the server sent a message that is not JSON.', { cause });
  }
}

/** Checks the JSON-RPC shape of a message from the server. */
export function toMessage(value: unknown): JsonRpcMessage {
  if (!isJsonObject(value) || value.jsonrpc !== '2.0')
    throw new McpProtocolError('a message is not JSON-RPC 2.0.');
  const hasId = typeof value.id === 'string' || typeof value.id === 'number';
  if (typeof value.method === 'string') {
    if (value.params !== undefined && !isJsonObject(value.params))
      throw new McpProtocolError('params must be an object.');
    return value as unknown as JsonRpcMessage;
  }
  if (hasId && isJsonObject(value.result)) return value as unknown as JsonRpcMessage;
  if (
    (hasId || value.id === null) &&
    isJsonObject(value.error) &&
    typeof value.error.code === 'number'
  ) {
    return value as unknown as JsonRpcMessage;
  }
  throw new McpProtocolError('invalid JSON-RPC message shape.');
}
