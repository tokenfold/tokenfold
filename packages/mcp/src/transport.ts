import { parseRetryAfter } from '@tokenfold/ai';
import { SseDecoder } from '@tokenfold/ai/sse';
import {
  isJsonObject,
  raceAbort,
  readChunks,
  requireInteger,
  TokenfoldError,
} from '@tokenfold/util';
import { type AuthProvider, validBearerToken } from './auth.ts';
import { stringifyBounded } from './bounded-json.ts';
import { McpHttpError } from './errors/mcp-http-error.ts';
import { McpProtocolError } from './errors/mcp-protocol-error.ts';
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
  close(signal?: AbortSignal): Promise<void>;
}

export interface StreamableHttpOptions {
  readonly url: string | URL;
  /** Extra headers on every request. Credentials go through `auth`, not here. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly auth?: AuthProvider;
  readonly fetch?: typeof fetch;
  /** Maximum UTF-8 bytes in a JSON request, JSON response, or SSE data payload. Defaults to 16 MiB. */
  readonly maxMessageBytes?: number;
  /** Longest wait for best-effort session deletion. Defaults to 5 seconds. */
  readonly closeTimeoutMs?: number;
}

const SESSION_HEADER = 'mcp-session-id';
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
  readonly #endpoint: string;
  readonly maxMessageBytes: number;
  readonly #closeTimeoutMs: number;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #auth: AuthProvider | undefined;
  readonly #fetch: typeof fetch;
  readonly #sse: SseDecoder;
  #sessionId: string | undefined;
  #sessionGeneration = 0;
  #closed = false;

  constructor(options: StreamableHttpOptions) {
    this.#closeTimeoutMs = requireInteger(options.closeTimeoutMs ?? 5000, 'closeTimeoutMs', {
      min: 1,
    });
    this.#endpoint = checkEndpoint(options.url).href;
    this.maxMessageBytes = requireInteger(
      options.maxMessageBytes ?? 16 * 1024 * 1024,
      'maxMessageBytes',
      {
        min: 1024,
      },
    );
    this.#headers = { ...options.headers };
    checkHeaders(this.#headers);
    this.#auth = options.auth;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    // A one-line SSE payload also has room for its `data: ` prefix.
    this.#sse = new SseDecoder({ maxEventBytes: this.maxMessageBytes + 6 });
  }

  get url(): URL {
    return new URL(this.#endpoint);
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  resetSession(): void {
    this.#sessionGeneration++;
    this.#sessionId = undefined;
  }

  async send(message: JsonRpcMessage, options: SendOptions): Promise<Replies> {
    options.signal.throwIfAborted();
    this.#checkOpen();
    const body = stringifyBounded(message, this.maxMessageBytes);
    const response = await this.#request(options, body);
    const type = contentType(response);
    if (!response.ok) {
      // The modern revision sends JSON-RPC errors with a matching HTTP status: read those as replies.
      if (response.status !== 401 && type === 'application/json' && response.body !== null) {
        const replies = await this.#json(response.body, options.signal).catch(() => {
          options.signal.throwIfAborted();
          return [];
        });
        if (replies.length > 0 && replies.every((m) => 'error' in m)) return replies;
      } else {
        cancelBody(response.body);
      }
      throw httpError(response);
    }
    if (response.status === 202 || response.status === 204 || response.body === null) {
      cancelBody(response.body);
      return [];
    }
    if (type === 'text/event-stream')
      return this.#events(response.body, options.signal, (message) => message);
    if (type === 'application/json') return this.#json(response.body, options.signal);
    cancelBody(response.body);
    throw new McpProtocolError('the server answered with an unexpected content type.');
  }

  /** Opens the GET stream. A 405 means the server offers none. */
  async openStream(options: StreamOptions): Promise<AsyncIterable<StreamEvent> | undefined> {
    options.signal.throwIfAborted();
    this.#checkOpen();
    const response = await this.#request(options);
    const type = contentType(response);
    if (response.ok && response.body !== null && type === 'text/event-stream') {
      return this.#events(response.body, options.signal, (message, id) =>
        id === undefined ? { message } : { message, id },
      );
    }
    cancelBody(response.body);
    if (response.status === 405) return undefined;
    if (!response.ok) throw httpError(response);
    if (response.body === null) return undefined;
    throw new McpProtocolError('the server answered with an unexpected content type.');
  }

  /**
   * Ends the session on the server, best effort, and refuses later sends. Exchanges already in
   * flight finish. Safe to call more than once.
   */
  async close(caller?: AbortSignal): Promise<void> {
    this.#closed = true;
    const session = this.#sessionId;
    this.resetSession();
    caller?.throwIfAborted();
    if (session === undefined) return;
    try {
      const timeout = AbortSignal.timeout(this.#closeTimeoutMs);
      const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
      const headers = await this.#requestHeaders({}, signal);
      headers.set(SESSION_HEADER, session);
      const response = await this.#fetchChecked({ method: 'DELETE', headers, signal });
      cancelBody(response.body);
    } catch {
      caller?.throwIfAborted();
      // The server forgets idle sessions on its own.
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #checkOpen(): void {
    if (this.#closed) throw new McpProtocolError('the transport is closed.');
  }

  /** Sends a request; on 401 the `auth` provider gets one chance to refresh before it is sent again. */
  async #request(options: StreamOptions, body?: string): Promise<Response> {
    const { signal } = options;
    signal.throwIfAborted();
    const generation = this.#sessionGeneration;
    for (let attempt = 0; ; attempt++) {
      const headers = await this.#requestHeaders(options.headers ?? {}, signal);
      headers.set(
        'accept',
        body === undefined ? 'text/event-stream' : 'application/json, text/event-stream',
      );
      if (body !== undefined) headers.set('content-type', 'application/json');
      else if (options.lastEventId !== undefined) headers.set('last-event-id', options.lastEventId);
      const response = await this.#fetchChecked({
        method: body === undefined ? 'GET' : 'POST',
        headers,
        signal,
        body: body ?? null,
      });
      const sentSession = headers.get(SESSION_HEADER) ?? undefined;
      const current = generation === this.#sessionGeneration && sentSession === this.#sessionId;
      if (response.status === 404 && sentSession !== undefined) {
        cancelBody(response.body);
        if (current) this.resetSession();
        throw new McpHttpError(404, 'session_expired');
      }
      if (body !== undefined && response.ok && current) {
        const session = response.headers.get(SESSION_HEADER);
        if (session !== null && /^[\x21-\x7e]{1,256}$/.test(session)) this.#sessionId = session;
      }
      if (attempt > 0 || response.status !== 401 || !current || !this.#auth) return response;
      try {
        const refreshed = await raceAbort(
          Promise.resolve(this.#auth.onUnauthorized?.(response, signal)),
          signal,
        );
        signal.throwIfAborted();
        if (
          refreshed !== true ||
          generation !== this.#sessionGeneration ||
          sentSession !== this.#sessionId
        )
          return response;
      } finally {
        cancelBody(response.body);
      }
    }
  }

  #fetchChecked(init: RequestInit & { signal: AbortSignal }): Promise<Response> {
    init.signal.throwIfAborted();
    return raceAbort(this.#fetchResponse(init), init.signal);
  }

  async #fetchResponse(init: RequestInit & { signal: AbortSignal }): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(new URL(this.#endpoint), { ...init, redirect: 'manual' });
    } catch (cause) {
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
    const headers = new Headers(this.#headers);
    const protocolHeaders = { ...extra };
    checkHeaders(protocolHeaders);
    for (const [name, value] of Object.entries(protocolHeaders)) headers.set(name, value);
    if (this.#sessionId !== undefined) headers.set(SESSION_HEADER, this.#sessionId);
    if (!this.#auth) return headers;
    const token = await raceAbort(Promise.resolve(this.#auth.token(signal)), signal);
    if (token !== undefined) {
      if (!validBearerToken(token))
        throw new McpProtocolError('the auth provider returned an invalid bearer token.');
      headers.set('authorization', `Bearer ${token}`);
    }
    return headers;
  }

  async #json(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<JsonRpcMessage[]> {
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    for await (const chunk of readChunks(checkedBody(body, signal), signal)) {
      bytes += chunk.byteLength;
      checkMessageSize(bytes, this.maxMessageBytes);
      text += decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    return [...messages(text)];
  }

  #events<T>(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    project: (message: JsonRpcMessage, id?: string) => T,
  ): AsyncIterable<T> {
    // An unopened reply still belongs to the request. Once reading starts, the decoder owns cancellation.
    const lifetime = new AbortController();
    const active = AbortSignal.any([signal, lifetime.signal]);
    const cancel = (): void => cancelBody(body);
    if (active.aborted) cancel();
    else active.addEventListener('abort', cancel, { once: true });
    const decoder = this.#sse;
    const max = this.maxMessageBytes;
    const events = (async function* () {
      active.removeEventListener('abort', cancel);
      active.throwIfAborted();
      try {
        for await (const event of decoder.decode(checkedBody(body, active), active)) {
          checkMessageSize(event.data, max);
          const id = event.id !== undefined && event.id.length <= 256 ? event.id : undefined;
          for (const message of messages(event.data)) {
            active.throwIfAborted();
            yield project(message, id);
          }
        }
      } catch (cause) {
        // An event over the decoder's limit is the server's fault, as for an oversized JSON reply.
        if (cause instanceof TokenfoldError && cause.code === 'sse_event_too_large')
          throw new McpProtocolError('the message is too large.', { cause });
        if (!lifetime.signal.aborted || cause !== lifetime.signal.reason || signal.aborted)
          throw cause;
      }
    })();
    const iterator: AsyncGenerator<T, void> = {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: () => events.next(),
      return(value) {
        lifetime.abort();
        return events.return(value);
      },
      throw(error) {
        lifetime.abort();
        return events.throw(error);
      },
      async [Symbol.asyncDispose]() {
        await this.return();
      },
    };
    return iterator;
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

function checkMessageSize(value: string | number, max: number): void {
  if (
    typeof value === 'number'
      ? value > max
      : value.length > max ||
        (value.length * 3 > max && new TextEncoder().encode(value).byteLength > max)
  ) {
    throw new McpProtocolError('the message is too large.');
  }
}

function httpError(response: Response): McpHttpError {
  const status = response.status;
  const retryAfterMs = parseRetryAfter(response.headers);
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

/** Translate only upstream read failures, before the JSON or SSE parser receives any bytes. */
function checkedBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  void body
    .pipeTo(writable, { signal, preventAbort: true })
    .catch((cause: unknown) =>
      writable.abort(signal.aborted ? signal.reason : new McpHttpError(0, 'network', { cause })),
    )
    .catch(() => undefined);
  return readable;
}

function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  void body?.cancel().catch(() => undefined);
}

function contentType(response: Response): string {
  return response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function* messages(text: string): Generator<JsonRpcMessage> {
  if (text.trim() === '') return;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new McpProtocolError('the server sent a message that is not JSON.', { cause });
  }
  for (const item of Array.isArray(value) ? value : [value]) yield toMessage(item);
}

/** Checks the JSON-RPC shape of a message from the server. */
export function toMessage(value: unknown): JsonRpcMessage {
  if (!isJsonObject(value) || value.jsonrpc !== '2.0')
    throw new McpProtocolError('a message is not JSON-RPC 2.0.');
  const hasId = typeof value.id === 'string' || Number.isFinite(value.id);
  if ('method' in value) {
    if (
      typeof value.method !== 'string' ||
      ('id' in value && !hasId) ||
      'result' in value ||
      'error' in value
    )
      throw new McpProtocolError('invalid JSON-RPC request shape.');
    if (value.params !== undefined && !isJsonObject(value.params))
      throw new McpProtocolError('params must be an object.');
    return value as unknown as JsonRpcMessage;
  }
  if (hasId && isJsonObject(value.result) && !('error' in value))
    return value as unknown as JsonRpcMessage;
  if (
    (hasId || value.id === null) &&
    !('result' in value) &&
    isJsonObject(value.error) &&
    Number.isInteger(value.error.code) &&
    typeof value.error.message === 'string'
  ) {
    return value as unknown as JsonRpcMessage;
  }
  throw new McpProtocolError('invalid JSON-RPC message shape.');
}

function checkHeaders(headers: Readonly<Record<string, string>>): void {
  for (const name of Object.keys(headers)) {
    if (FORBIDDEN_HEADERS.test(name)) throw new TypeError(`headers may not set ${name}.`);
  }
}
