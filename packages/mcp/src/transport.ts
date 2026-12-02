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

/**
 * Carries JSON-RPC messages to a server and the messages that answer them. `StreamableHttpTransport`
 * is the one this package ships; a Node app can supply a stdio transport of its own.
 */
export interface McpTransport {
  /** Sends one message and returns what the server sends back for it (empty for a notification). */
  send(message: JsonRpcMessage, options: SendOptions): Promise<Replies>;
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
    let response = await this.#post(body, options);
    if (response.status === 401 && this.#auth?.onUnauthorized !== undefined) {
      const refreshed = await this.#auth.onUnauthorized(response, options.signal);
      await response.body?.cancel().catch(() => undefined);
      if (refreshed) response = await this.#post(body, options);
    }
    if (!response.ok) {
      // The modern revision sends JSON-RPC errors with a matching HTTP status: read those as replies.
      const type = response.headers.get('content-type')?.toLowerCase() ?? '';
      const sessionLost = response.status === 404 && this.#sessionId !== undefined;
      if (
        !sessionLost &&
        response.status !== 401 &&
        type.startsWith('application/json') &&
        response.body !== null
      ) {
        const replies = await this.#json(abortable(response.body, options.signal)).catch(() => []);
        if (replies.length > 0 && replies.every((m) => 'error' in m)) return replies;
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      throw this.#httpError(response);
    }
    const session = response.headers.get('mcp-session-id');
    if (
      session !== null &&
      session !== '' &&
      session.length <= 256 &&
      /^[\x21-\x7e]+$/.test(session)
    ) {
      this.#sessionId = session;
    }
    if (response.status === 202 || response.status === 204 || response.body === null) {
      await response.body?.cancel().catch(() => undefined);
      return [];
    }
    const type = response.headers.get('content-type')?.toLowerCase() ?? '';
    // Piped through the signal, so a stalled stream is cancelled when the request is.
    const stream = abortable(response.body, options.signal);
    if (type.startsWith('text/event-stream')) return this.#events(stream, options.signal);
    if (type.startsWith('application/json')) return this.#json(stream);
    await stream.cancel().catch(() => undefined);
    throw new McpProtocolError('the server answered with an unexpected content type.');
  }

  /** Ends the session on the server, best effort. */
  async close(): Promise<void> {
    const session = this.#sessionId;
    this.#sessionId = undefined;
    if (session === undefined) return;
    try {
      const headers = await this.#requestHeaders({}, AbortSignal.timeout(5000));
      headers.set('mcp-session-id', session);
      const response = await this.#fetch(this.url, {
        method: 'DELETE',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // The server forgets idle sessions on its own.
    }
  }

  async #post(body: string, options: SendOptions): Promise<Response> {
    const headers = await this.#requestHeaders(options.headers ?? {}, options.signal);
    headers.set('content-type', 'application/json');
    headers.set('accept', 'application/json, text/event-stream');
    if (this.#sessionId !== undefined) headers.set('mcp-session-id', this.#sessionId);
    let response: Response;
    try {
      // Redirects are refused: an MCP endpoint has no reason to move a POST, and following one could
      // carry the bearer token to another origin on a runtime that does not strip it. `manual`
      // rather than `error`, which Cloudflare Workers does not accept.
      response = await this.#fetch(this.url, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: options.signal,
      });
    } catch (cause) {
      options.signal.throwIfAborted();
      throw new McpHttpError(0, 'network', { cause });
    }
    if (isRedirect(response)) {
      await response.body?.cancel().catch(() => undefined);
      throw new McpHttpError(response.status, 'redirect');
    }
    return response;
  }

  async #requestHeaders(
    extra: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<Headers> {
    const headers = new Headers({ ...this.#headers, ...extra });
    const token = await this.#auth?.token(signal);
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
      await reader.cancel().catch(() => undefined);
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
    for await (const event of this.#sse.decode(body, signal)) {
      if (event.data.trim() === '') continue;
      const value = parseJson(event.data);
      if (Array.isArray(value)) for (const item of value) yield toMessage(item);
      else yield toMessage(value);
    }
  }
}

/** A redirect answered with `redirect: 'manual'`: a 3xx, or the opaque response browsers give. */
export function isRedirect(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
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
  let onAbort: (() => void) | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = (): void => {
        try {
          controller.error(signal.reason);
        } catch {
          // Already closed.
        }
        reader.cancel(signal.reason).catch(() => undefined);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
          controller.close();
        } else controller.enqueue(chunk.value);
      } catch (error) {
        try {
          controller.error(error);
        } catch {
          // Already errored by the abort.
        }
      }
    },
    cancel(reason) {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
      return reader.cancel(reason);
    },
  });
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
  throw new McpProtocolError('a message is neither a request, a notification nor a response.');
}
