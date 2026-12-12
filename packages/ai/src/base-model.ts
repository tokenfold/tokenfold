import {
  type JsonObject,
  raceAbort,
  readChunks,
  requireInteger,
  requireString,
} from '@tokenfold/util';
import {
  AuthenticationError,
  ContextOverflowError,
  ProviderError,
  RateLimitError,
} from './errors.ts';
import { SseDecoder } from './sse.ts';
import type { StrictToolTransform } from './strict-tools.ts';
import type { Model, ModelEvent, ModelInfo, ModelRequest } from './types.ts';

export interface BaseModelOptions {
  /** The model id as the provider names it. */
  model: string;
  /** What the application knows about the model (context window, pricing, vision). */
  info?: ModelInfo;
  /** The `fetch` to use. Defaults to the global one. */
  fetch?: typeof fetch;
  /** Extra request headers. Credentials are set by the provider class and may not appear here. */
  headers?: Readonly<Record<string, string>>;
  /** Sees each request body just before it is sent; return a body to send that instead. */
  onPayload?: (
    payload: JsonObject,
    signal: AbortSignal,
  ) => JsonObject | undefined | Promise<JsonObject | undefined>;
  /** Largest streamed event accepted. Defaults to 4 MiB. */
  maxEventBytes?: number;
  /** Largest successful response consumed, in bytes. Defaults to 64 MiB. */
  maxResponseBytes?: number;
  /** Largest HTTP error prefix inspected, in bytes. Defaults to 16 KiB. */
  maxErrorBodyBytes?: number;
  /**
   * Converts tool schemas for providers' strict sampling (`ToolSpec.strict`). Pass
   * `new StrictSchemaTransform()` from `@tokenfold/schema`. Without it, `strict: 'prefer'` tools go
   * as ordinary tools and `strict: 'require'` tools fail the request.
   */
  strictTools?: StrictToolTransform;
}

/** What a provider sends: where, with which headers, and the JSON body. */
export interface ProviderRequest {
  readonly url: string;
  readonly headers: Headers;
  readonly body: JsonObject;
}

const FORBIDDEN_HEADERS =
  /^(authorization|cookie|proxy-authorization|x-api-key|x-goog-api-key|x-amz-security-token)$/i;
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const EXHAUSTED =
  /insufficient_quota|quota (exceeded|exhausted)|credit balance|billing|out of credits/i;
const OVERFLOW =
  /context.{0,20}(length|window|limit)|too many (input )?tokens|maximum context|prompt is too long|input is too long|exceeds? .{0,30}(context|token limit)/i;

/**
 * Shared provider machinery: option checks, request building, abort, bounded streaming and HTTP
 * error mapping. A provider supplies `request` (what to send) and `parse` (how to read the stream).
 */
export abstract class BaseModel implements Model {
  readonly id: string;
  readonly info: ModelInfo;
  abstract readonly provider: string;
  protected readonly sse: SseDecoder;
  protected readonly strictTools: StrictToolTransform | undefined;
  readonly #maxResponseBytes: number;
  readonly #maxErrorBodyBytes: number;
  readonly #fetch: typeof fetch;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #onPayload: BaseModelOptions['onPayload'];

  protected constructor(options: BaseModelOptions) {
    this.id = requireString(options.model?.trim(), 'model', { maxLength: 256 });
    this.#maxResponseBytes = requireInteger(
      options.maxResponseBytes ?? 64 * 1024 * 1024,
      'maxResponseBytes',
      { min: 1 },
    );
    this.#maxErrorBodyBytes = requireInteger(
      options.maxErrorBodyBytes ?? 16 * 1024,
      'maxErrorBodyBytes',
    );
    this.info = options.info ?? {};
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#headers = { ...options.headers };
    for (const name of Object.keys(this.#headers)) {
      if (FORBIDDEN_HEADERS.test(name)) {
        throw new TypeError(`headers may not set ${name}; credentials are passed as options.`);
      }
    }
    this.#onPayload = options.onPayload;
    this.strictTools = options.strictTools;
    this.sse = new SseDecoder(
      options.maxEventBytes === undefined ? {} : { maxEventBytes: options.maxEventBytes },
    );
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    if (!(request.signal instanceof AbortSignal))
      throw new TypeError('request.signal is required.');
    const { signal } = request;
    signal.throwIfAborted();
    const built = await raceAbort(Promise.resolve(this.request(request)), signal);
    signal.throwIfAborted();
    for (const [name, value] of Object.entries(this.#headers)) {
      if (!built.headers.has(name)) built.headers.set(name, value);
    }
    let payload: JsonObject | undefined;
    if (this.#onPayload) {
      try {
        payload = await raceAbort(Promise.resolve(this.#onPayload(built.body, signal)), signal);
      } catch (cause) {
        signal.throwIfAborted();
        throw new ProviderError(
          this.provider,
          'payload_error',
          'The request payload hook failed.',
          { cause },
        );
      }
    }
    signal.throwIfAborted();
    const body = JSON.stringify(payload ?? built.body);
    const headers = await raceAbort(
      Promise.resolve(this.finalize(built.url, built.headers, body, signal)),
      signal,
    );
    request.signal.throwIfAborted();
    let response: Response;
    let pending: Promise<Response> | undefined;
    try {
      pending = this.#fetch(built.url, {
        method: 'POST',
        headers,
        body,
        signal,
      });
      response = await raceAbort(pending, signal);
      signal.throwIfAborted();
    } catch (cause) {
      if (signal.aborted) {
        void pending?.then((late) => late.body?.cancel(signal.reason)).catch(() => undefined);
        throw signal.reason;
      }
      // Transport failures are retryable; their details stay in `cause`, out of the message.
      throw this.#networkError(cause);
    }
    if (!response.ok) {
      const error = await this.mapError(response, request.signal);
      request.signal.throwIfAborted();
      throw error;
    }
    if (response.body === null) {
      throw new ProviderError(
        this.provider,
        'invalid_response',
        `${this.provider}: no response body.`,
      );
    }
    let remaining = this.#maxResponseBytes;
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        remaining -= chunk.byteLength;
        if (remaining < 0)
          throw new ProviderError(
            this.provider,
            'response_too_large',
            'The model response exceeded its byte limit.',
          );
        controller.enqueue(chunk);
      },
    });
    // Report transport failures at the source boundary, before they reach a provider parser.
    void response.body
      .pipeTo(limiter.writable, { signal, preventAbort: true })
      .catch((cause: unknown) =>
        limiter.writable.abort(signal.aborted ? signal.reason : this.#networkError(cause)),
      )
      .catch(() => undefined);
    const limited = limiter.readable;
    try {
      for await (const event of this.parse(limited, request)) {
        signal.throwIfAborted();
        yield event;
        signal.throwIfAborted();
      }
    } finally {
      if (!limited.locked) void limited.cancel().catch(() => undefined);
    }
  }

  #networkError(cause: unknown): ProviderError {
    return new ProviderError(this.provider, 'network', `${this.provider}: the request failed.`, {
      retryable: true,
      cause,
    });
  }

  /** What to send for a request. */
  protected abstract request(request: ModelRequest): ProviderRequest | Promise<ProviderRequest>;

  /**
   * The headers to send with the exact body that will be sent. The default returns them as they
   * are; a provider that signs requests (SigV4) overrides this.
   */
  protected finalize(
    _url: string,
    headers: Headers,
    _body: string,
    _signal?: AbortSignal,
  ): Headers | Promise<Headers> {
    return headers;
  }

  /** Reads the response stream into events, ending with exactly one `done`. */
  protected abstract parse(
    body: ReadableStream<Uint8Array>,
    request: ModelRequest,
  ): AsyncIterable<ModelEvent>;

  /** The error for a failed HTTP response. Reads a bounded prefix of the body, only to classify it. */
  protected async mapError(response: Response, signal?: AbortSignal): Promise<ProviderError> {
    const status = response.status;
    const text = await readBounded(response, this.#maxErrorBodyBytes, signal);
    const retryAfterMs = parseRetryAfter(response.headers);
    const options = { status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
    if (status === 401 || status === 403) return new AuthenticationError(this.provider, options);
    if (EXHAUSTED.test(text)) {
      // A spent quota or credit balance does not recover by retrying.
      return new ProviderError(
        this.provider,
        'quota_exhausted',
        `${this.provider}: quota or credits exhausted (HTTP ${status}).`,
        options,
      );
    }
    if (status === 429) return new RateLimitError(this.provider, options);
    if (status === 410) {
      // A retired model: retrying never helps, but FallbackModel can move to another one.
      return new ProviderError(
        this.provider,
        'model_gone',
        `${this.provider}: the model is no longer available (HTTP 410).`,
        options,
      );
    }
    if ((status === 400 || status === 413 || status === 422) && OVERFLOW.test(text)) {
      return new ContextOverflowError(this.provider, options);
    }
    const retryable = status === 408 || status === 409 || status >= 500;
    return new ProviderError(
      this.provider,
      retryable ? 'unavailable' : 'request_rejected',
      `${this.provider}: HTTP ${status}.`,
      { ...options, retryable },
    );
  }
}

/** A base URL without a trailing slash. HTTPS, except a server on this machine; no credentials. */
export function checkBaseUrl(value: string, name = 'baseUrl'): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${name} is not a URL.`);
  }
  if (url.username || url.password) throw new TypeError(`${name} may not carry credentials.`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
    throw new TypeError(`${name} must use HTTPS (plain HTTP only for localhost).`);
  }
  if (url.search || url.hash) throw new TypeError(`${name} may not have a query or fragment.`);
  return url.href.replace(/\/+$/, '');
}

/** Milliseconds from `retry-after-ms` or `retry-after` (seconds or an HTTP date), capped at 10 minutes. */
export function parseRetryAfter(headers: Headers, now: number = Date.now()): number | undefined {
  const cap = (ms: number): number | undefined =>
    Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 600_000) : undefined;
  const ms = headers.get('retry-after-ms');
  if (ms !== null && /^\d+(\.\d+)?$/.test(ms.trim())) return cap(Number(ms));
  const value = headers.get('retry-after')?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return cap(Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : cap(date - now);
}

async function readBounded(response: Response, max: number, signal?: AbortSignal): Promise<string> {
  if (response.body === null) return '';
  if (max === 0) {
    void response.body.cancel().catch(() => undefined);
    return '';
  }
  const decoder = new TextDecoder();
  let text = '';
  let remaining = max;
  try {
    for await (const chunk of readChunks(response.body, signal)) {
      const bytes = chunk.subarray(0, remaining);
      remaining -= bytes.length;
      text += decoder.decode(bytes, { stream: true });
      if (remaining === 0) break;
    }
  } catch {
    signal?.throwIfAborted();
    // An unreadable error body still yields an error from its status.
  }
  return text + decoder.decode();
}
