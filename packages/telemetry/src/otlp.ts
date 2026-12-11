// OTLP/HTTP JSON export without the OpenTelemetry SDK.

import {
  type Clock,
  type JsonObject,
  raceAbort,
  requireInteger,
  SystemClock,
  TokenfoldError,
} from '@tokenfold/util';
import type {
  AttributeValue,
  Batch,
  MetricRecord,
  Sink,
  SpanRecord,
  StoredAttributes,
} from './types.ts';

type OtlpValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: OtlpValue[] } };

function anyValue(value: AttributeValue): OtlpValue {
  if (Array.isArray(value))
    return { arrayValue: { values: (value as (string | number | boolean)[]).map(primitive) } };
  return primitive(value as string | number | boolean);
}

function primitive(value: string | number | boolean): OtlpValue {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  // OTLP JSON writes 64-bit integers as strings.
  return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
}

function attributes(values: StoredAttributes): { key: string; value: OtlpValue }[] {
  return Object.entries(values).map(([key, value]) => ({ key, value: anyValue(value) }));
}

/** Epoch milliseconds as OTLP's string nanoseconds. */
function nanos(ms: number): string {
  return (BigInt(Math.round(ms * 1000)) * 1000n).toString();
}

const SPAN_KIND = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 } as const;
const STATUS = { unset: 0, ok: 1, error: 2 } as const;
/** AggregationTemporality DELTA: each point covers only its own interval. */
const DELTA = 1;

/** Builds OTLP/HTTP JSON request bodies. Pure: nothing is sent. */
export class OtlpEncoder {
  readonly #resource: StoredAttributes;
  readonly #scope: { name: string; version?: string };

  constructor(
    resource: StoredAttributes,
    scope: { name: string; version?: string } = { name: '@tokenfold/telemetry' },
  ) {
    this.#resource = { ...resource };
    this.#scope = { ...scope };
  }

  /** A trace export request (`POST …/v1/traces`). */
  traces(spans: readonly SpanRecord[]): JsonObject {
    return {
      resourceSpans: [
        {
          resource: { attributes: attributes(this.#resource) },
          scopeSpans: [
            {
              scope: this.#scope,
              spans: spans.map((span) => ({
                traceId: span.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
                name: span.name,
                kind: SPAN_KIND[span.kind],
                startTimeUnixNano: nanos(span.startMs),
                endTimeUnixNano: nanos(span.endMs),
                attributes: attributes(span.attributes),
                ...(span.dropped.attributes > 0
                  ? { droppedAttributesCount: span.dropped.attributes }
                  : {}),
                events: span.events.map((event) => ({
                  timeUnixNano: nanos(event.timeMs),
                  name: event.name,
                  attributes: attributes(event.attributes),
                })),
                ...(span.dropped.events > 0 ? { droppedEventsCount: span.dropped.events } : {}),
                links: span.links.map((link) => ({
                  traceId: link.traceId,
                  spanId: link.spanId,
                  attributes: attributes(link.attributes),
                })),
                ...(span.dropped.links > 0 ? { droppedLinksCount: span.dropped.links } : {}),
                status: {
                  code: STATUS[span.status.code],
                  ...(span.status.code === 'error' && span.status.message !== undefined
                    ? { message: span.status.message }
                    : {}),
                },
              })),
            },
          ],
        },
      ],
    } as unknown as JsonObject;
  }

  /** A metrics export request (`POST …/v1/metrics`), with delta temporality. */
  metrics(records: readonly MetricRecord[]): JsonObject {
    const byName = new Map<string, MetricRecord[]>();
    for (const record of records) {
      const list = byName.get(record.name) ?? [];
      list.push(record);
      byName.set(record.name, list);
    }
    const metrics = [...byName].map(([name, list]) => {
      const first = list[0]!;
      const head = {
        name,
        ...(first.unit === undefined ? {} : { unit: first.unit }),
        ...(first.description === undefined ? {} : { description: first.description }),
      };
      const point = (record: MetricRecord) => ({
        attributes: attributes(record.attributes),
        startTimeUnixNano: nanos(record.startMs),
        timeUnixNano: nanos(record.endMs),
      });
      if (first.kind === 'histogram') {
        return {
          ...head,
          histogram: {
            aggregationTemporality: DELTA,
            dataPoints: list.map((record) => ({
              ...point(record),
              count: String(record.count),
              sum: record.sum,
              min: record.min,
              max: record.max,
              bucketCounts: (record.buckets?.counts ?? [record.count]).map(String),
              explicitBounds: record.buckets?.bounds ?? [],
            })),
          },
        };
      }
      return {
        ...head,
        sum: {
          aggregationTemporality: DELTA,
          isMonotonic: first.kind === 'counter',
          dataPoints: list.map((record) => ({
            ...point(record),
            ...(Number.isSafeInteger(record.sum)
              ? { asInt: String(record.sum) }
              : { asDouble: record.sum }),
          })),
        },
      };
    });
    return {
      resourceMetrics: [
        {
          resource: { attributes: attributes(this.#resource) },
          scopeMetrics: [{ scope: this.#scope, metrics }],
        },
      ],
    } as unknown as JsonObject;
  }
}

/** An OTLP export that failed after its retry. Carries the status, never the response body. */
export class OtlpExportError extends TokenfoldError {
  readonly status: number | undefined;

  constructor(signal: 'traces' | 'metrics', status: number | undefined, options?: ErrorOptions) {
    super(
      'otlp_export_failed',
      `OTLP ${signal} export failed${status === undefined ? '' : ` (HTTP ${status})`}.`,
      options,
    );
    this.status = status;
  }
}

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
 * Sends batches to an OpenTelemetry collector or backend as OTLP/HTTP JSON. Large span batches are
 * split; each request has a timeout and one retry after a network error, 429 or 5xx. A failure is
 * thrown as `OtlpExportError` (the tracer reports it to `onError` and carries on).
 */
export class OtlpSink implements Sink {
  readonly tracesUrl: string | undefined;
  readonly metricsUrl: string | undefined;
  readonly #encoder: OtlpEncoder;
  readonly #headers: Readonly<Record<'traces' | 'metrics', Headers>>;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #perRequest: number;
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
      for (let i = 0; i < batch.spans.length; i += this.#perRequest) {
        signal?.throwIfAborted();
        const body = this.#encoder.traces(batch.spans.slice(i, i + this.#perRequest));
        await this.#post('traces', this.tracesUrl, body, signal).catch(report);
      }
    }
    signal?.throwIfAborted();
    if (this.metricsUrl !== undefined && batch.metrics.length > 0) {
      await this.#post(
        'metrics',
        this.metricsUrl,
        this.#encoder.metrics(batch.metrics),
        signal,
      ).catch(report);
    }
    signal?.throwIfAborted();
    if (firstFailure !== undefined) throw firstFailure.error;
  }

  async #post(
    kind: 'traces' | 'metrics',
    url: string,
    body: JsonObject,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const text = JSON.stringify(body);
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
          body: text,
          signal: requestSignal,
        }).then((response) => {
          void response.body?.cancel().catch(() => undefined);
          return response;
        });
        const response = await raceAbort(request, requestSignal);
        if (response.ok) return;
        status = response.status;
      } catch (error) {
        signal?.throwIfAborted();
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
