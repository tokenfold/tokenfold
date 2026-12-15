import {
  type Clock,
  type JsonObject,
  raceAbort,
  requireInteger,
  SystemClock,
} from '@tokenfold/util';
import { OtlpEncoder } from './otlp-encoder.ts';
import { OtlpExportError } from './otlp-export-error.ts';
import type { Batch, Sink, StoredAttributes } from './types.ts';

export interface OtlpSinkOptions {
  /** The collector's base URL; `/v1/traces` and `/v1/metrics` are appended. */
  readonly endpoint?: string;
  /** Full URL for traces, overriding `endpoint`. */
  readonly tracesEndpoint?: string;
  /** Full URL for metrics, overriding `endpoint`. */
  readonly metricsEndpoint?: string;
  /** Request headers, such as an API key for a hosted backend. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly tracesHeaders?: Readonly<Record<string, string>>;
  readonly metricsHeaders?: Readonly<Record<string, string>>;
  /** Resource attributes on every export, at least `service.name`. */
  readonly resource: StoredAttributes;
  readonly scope?: { name: string; version?: string };
  /** Send traces. Defaults to true when a traces URL is known. */
  readonly traces?: boolean;
  /** Send metrics. Defaults to true when a metrics URL is known. */
  readonly metrics?: boolean;
  readonly fetch?: typeof fetch;
  /** Per request. Defaults to 10,000 ms. */
  readonly timeoutMs?: number;
  /** Spans per request; larger batches are split. Defaults to 512. */
  readonly maxSpansPerRequest?: number;
  /**
   * Largest request body in bytes; larger batches are split, and a single record larger than
   * this is dropped and reported as `OtlpExportError` (`too_large`). Defaults to 4 MiB.
   */
  readonly maxRequestBytes?: number;
  /** Retry a request once after a network error, 429 or 5xx. Defaults to true. */
  readonly retry?: boolean;
  /** Wait before the retry. Defaults to 1,000 ms. */
  readonly retryDelayMs?: number;
  readonly clock?: Clock;
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

function checkUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${name} is not a URL.`);
  }
  if (url.username || url.password) throw new TypeError(`${name} may not carry credentials.`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL.has(url.hostname))) {
    throw new TypeError(`${name} must use HTTPS (plain HTTP only for localhost).`);
  }
  return url.href;
}

function signalUrl(base: string, path: string): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path}`;
  return url.href;
}

function requestHeaders(
  shared?: Readonly<Record<string, string>>,
  overrides?: Readonly<Record<string, string>>,
): Headers {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const group of [shared, overrides]) {
    for (const [name, value] of Object.entries(group ?? {})) {
      try {
        if (typeof value !== 'string' || /[\r\n]/.test(value)) throw new TypeError();
        headers.set(name, value);
      } catch {
        throw new TypeError('Invalid header in OTLP configuration.');
      }
    }
  }
  return headers;
}

/**
 * Sends batches to an OpenTelemetry collector or backend as OTLP/HTTP JSON. Batches are split by
 * span count and by encoded size; each request has a timeout and one retry after a network error,
 * 429 or 5xx. Redirects are never followed. A failure is thrown as `OtlpExportError` (the tracer
 * reports it to `onError` and carries on) after the rest of the batch is sent.
 */
export class OtlpSink implements Sink {
  readonly tracesUrl: string | undefined;
  readonly metricsUrl: string | undefined;
  readonly #encoder: OtlpEncoder;
  readonly #headers: Readonly<Record<'traces' | 'metrics', Headers>>;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #perRequest: number;
  readonly #maxBytes: number;
  readonly #retry: boolean;
  readonly #retryDelayMs: number;
  readonly #clock: Clock;

  constructor(options: OtlpSinkOptions) {
    const base =
      options.endpoint === undefined ? undefined : checkUrl(options.endpoint, 'endpoint');
    const traces =
      options.tracesEndpoint ?? (base === undefined ? undefined : signalUrl(base, 'v1/traces'));
    const metrics =
      options.metricsEndpoint ?? (base === undefined ? undefined : signalUrl(base, 'v1/metrics'));
    this.tracesUrl =
      options.traces === false || traces === undefined
        ? undefined
        : checkUrl(traces, 'tracesEndpoint');
    this.metricsUrl =
      options.metrics === false || metrics === undefined
        ? undefined
        : checkUrl(metrics, 'metricsEndpoint');
    if (this.tracesUrl === undefined && this.metricsUrl === undefined) {
      throw new TypeError('OtlpSink needs an endpoint for traces or metrics.');
    }
    if (typeof options.resource?.['service.name'] !== 'string')
      throw new TypeError("resource needs a 'service.name'.");
    this.#encoder = new OtlpEncoder(options.resource, options.scope);
    this.#headers = {
      traces: requestHeaders(options.headers, options.tracesHeaders),
      metrics: requestHeaders(options.headers, options.metricsHeaders),
    };
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = requireInteger(options.timeoutMs ?? 10_000, 'timeoutMs', { min: 1 });
    this.#perRequest = requireInteger(options.maxSpansPerRequest ?? 512, 'maxSpansPerRequest', {
      min: 1,
    });
    this.#maxBytes = requireInteger(options.maxRequestBytes ?? 4 * 1024 * 1024, 'maxRequestBytes', {
      min: 1024,
    });
    this.#retry = options.retry ?? true;
    this.#retryDelayMs = requireInteger(options.retryDelayMs ?? 1000, 'retryDelayMs');
    this.#clock = options.clock ?? new SystemClock();
  }

  async export(batch: Batch, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    let firstFailure: { error: unknown } | undefined;
    const report = (error: unknown): void => {
      signal?.throwIfAborted();
      firstFailure ??= { error };
    };
    if (this.tracesUrl !== undefined) {
      const bodies = this.#bodies(
        'traces',
        batch.spans,
        (spans) => this.#encoder.traces(spans),
        this.#perRequest,
        report,
      );
      for (const body of bodies) {
        signal?.throwIfAborted();
        await this.#post('traces', this.tracesUrl, body, signal).catch(report);
      }
    }
    signal?.throwIfAborted();
    if (this.metricsUrl !== undefined && batch.metrics.length > 0) {
      const bodies = this.#bodies(
        'metrics',
        batch.metrics,
        (metrics) => this.#encoder.metrics(metrics),
        Number.POSITIVE_INFINITY,
        report,
      );
      for (const body of bodies) {
        signal?.throwIfAborted();
        await this.#post('metrics', this.metricsUrl, body, signal).catch(report);
      }
    }
    signal?.throwIfAborted();
    if (firstFailure !== undefined) throw firstFailure.error;
  }

  /**
   * Request bodies for `items`, each at most `maxItems` records and `maxRequestBytes` bytes. A
   * record too large to send alone is left out and reported.
   */
  #bodies<T>(
    kind: 'traces' | 'metrics',
    items: readonly T[],
    encode: (items: readonly T[]) => JsonObject,
    maxItems: number,
    report: (error: unknown) => void,
  ): string[] {
    const max = this.#maxBytes;
    const envelope = byteLength(JSON.stringify(encode([])));
    const bodies: string[] = [];
    let dropped = 0;
    const emit = (chunk: readonly T[]): void => {
      if (chunk.length === 0) return;
      const body = JSON.stringify(encode(chunk));
      if (byteLength(body) <= max) {
        bodies.push(body);
      } else if (chunk.length > 1) {
        // The estimate was short: split and measure again.
        const half = Math.ceil(chunk.length / 2);
        emit(chunk.slice(0, half));
        emit(chunk.slice(half));
      } else dropped++;
    };
    let chunk: T[] = [];
    let bytes = envelope;
    for (const item of items) {
      // One record's share of a request, plus a separating comma.
      const cost = byteLength(JSON.stringify(encode([item]))) - envelope + 1;
      if (envelope + cost - 1 > max) {
        dropped++;
        continue;
      }
      if (chunk.length >= maxItems || (chunk.length > 0 && bytes + cost > max)) {
        emit(chunk);
        chunk = [];
        bytes = envelope;
      }
      chunk.push(item);
      bytes += cost;
    }
    emit(chunk);
    if (dropped > 0) report(new OtlpExportError(kind, undefined, { reason: 'too_large', dropped }));
    return bodies;
  }

  async #post(
    kind: 'traces' | 'metrics',
    url: string,
    body: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(this.#timeoutMs);
      let status: number | undefined;
      let cause: unknown;
      try {
        const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
        const request = this.#fetch(url, {
          method: 'POST',
          headers: new Headers(this.#headers[kind]),
          body,
          signal: requestSignal,
          // A redirect would resend the credential headers to wherever it points.
          redirect: 'manual',
        }).then((response) => {
          void response.body?.cancel().catch(() => undefined);
          return response;
        });
        const response = await raceAbort(request, requestSignal);
        if (response.ok) return;
        status = response.status;
        if (response.type === 'opaqueredirect' || (status >= 300 && status < 400))
          throw new OtlpExportError(kind, status, { reason: 'redirect' });
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof OtlpExportError) throw error;
        cause = error;
      }
      const retryable = status === undefined || status === 429 || status >= 500;
      if (!this.#retry || !retryable || attempt >= 1) {
        throw new OtlpExportError(kind, status, cause === undefined ? undefined : { cause });
      }
      await this.#clock.sleep(this.#retryDelayMs, signal);
    }
  }
}

/** UTF-8 length of `text`, without allocating its bytes. */
function byteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

type Env = Readonly<Record<string, string | undefined>>;

function parsePairs(text: string | undefined, into: Record<string, string>): void {
  for (const pair of (text ?? '').split(',')) {
    const at = pair.indexOf('=');
    if (at <= 0) continue;
    try {
      const key = decodeURIComponent(pair.slice(0, at).trim());
      const value = decodeURIComponent(pair.slice(at + 1).trim());
      if (key !== '') into[key] = value;
    } catch {
      // A pair that does not decode is skipped.
    }
  }
}

/**
 * The resource from `OTEL_RESOURCE_ATTRIBUTES` (`key=value,…`, URL-encoded) and
 * `OTEL_SERVICE_NAME`, which wins for `service.name`; `service` where neither names one.
 */
export function otlpResource(env: Env, service: string): Record<string, string> {
  const resource: Record<string, string> = { 'service.name': service };
  parsePairs(env.OTEL_RESOURCE_ATTRIBUTES, resource);
  const named = env.OTEL_SERVICE_NAME?.trim();
  if (named) resource['service.name'] = named;
  return resource;
}

/**
 * An `OtlpSink` from the standard OpenTelemetry variables: `OTEL_EXPORTER_OTLP_ENDPOINT`,
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`,
 * `OTEL_EXPORTER_OTLP_HEADERS` (plus `…_TRACES_HEADERS` and `…_METRICS_HEADERS`, applied per signal),
 * `OTEL_TRACES_EXPORTER=none` and `OTEL_METRICS_EXPORTER=none`. `undefined` when nothing is
 * configured. Pass the environment in (`process.env`, a Worker's `env`): this package never reads
 * it itself.
 */
export function otlpSinkFromEnv(
  env: Env,
  service: string,
  options: Pick<OtlpSinkOptions, 'fetch' | 'timeoutMs' | 'clock'> = {},
): OtlpSink | undefined {
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const pick = (signal: 'TRACES' | 'METRICS', path: string): string | undefined => {
    if (env[`OTEL_${signal}_EXPORTER`]?.trim() === 'none') return undefined;
    return (
      env[`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`]?.trim() ||
      (base ? signalUrl(checkUrl(base, 'endpoint'), path) : undefined)
    );
  };
  const traces = pick('TRACES', 'v1/traces');
  const metrics = pick('METRICS', 'v1/metrics');
  if (traces === undefined && metrics === undefined) return undefined;
  const readHeaders = (text: string | undefined): Record<string, string> => {
    const headers: Record<string, string> = Object.create(null);
    parsePairs(text, headers);
    return headers;
  };
  return new OtlpSink({
    ...options,
    ...(traces === undefined ? { traces: false } : { tracesEndpoint: traces }),
    ...(metrics === undefined ? { metrics: false } : { metricsEndpoint: metrics }),
    headers: readHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    ...(traces === undefined
      ? {}
      : { tracesHeaders: readHeaders(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS) }),
    ...(metrics === undefined
      ? {}
      : { metricsHeaders: readHeaders(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS) }),
    resource: otlpResource(env, service),
  });
}
export { OtlpEncoder } from './otlp-encoder.ts';
export { OtlpExportError, type OtlpFailure } from './otlp-export-error.ts';
