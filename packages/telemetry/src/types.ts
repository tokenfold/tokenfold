/** An attribute value: a primitive, or a list of one kind of primitive. */
export type AttributeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

/** Attributes as callers pass them. `undefined` values are skipped. */
export type Attributes = Readonly<Record<string, AttributeValue | undefined>>;

/** What a span describes, as OpenTelemetry names it. */
export type SpanKind = 'internal' | 'client' | 'server' | 'producer' | 'consumer';

/** A span's outcome. `unset` until something sets it. */
export type SpanStatus =
  | { readonly code: 'unset' }
  | { readonly code: 'ok' }
  | { readonly code: 'error'; readonly message?: string };

/** Identifies a span across processes (W3C Trace Context). */
export interface SpanContext {
  /** 32 lowercase hex digits, not all zero. */
  readonly traceId: string;
  /** 16 lowercase hex digits, not all zero. */
  readonly spanId: string;
  readonly sampled: boolean;
  /** Set when the context came from another process. */
  readonly remote?: boolean;
  /** The `tracestate` header, passed through unchanged. */
  readonly traceState?: string;
}

/** A link from one span to another, possibly in another trace. */
export interface SpanLink {
  readonly traceId: string;
  readonly spanId: string;
  readonly attributes?: Attributes;
}

export interface SpanOptions {
  readonly name: string;
  readonly kind?: SpanKind;
  readonly attributes?: Attributes;
  readonly links?: readonly SpanLink[];
  /** The parent span or a remote context. Omit for a root span. */
  readonly parent?: { readonly context: SpanContext } | SpanContext;
  /** Start time in epoch milliseconds. Defaults to now. */
  readonly startMs?: number;
}

/** Stored attribute values: the same as `AttributeValue`, never undefined. */
export type StoredAttributes = Record<string, AttributeValue>;

/** A finished span, as sinks receive it. */
export interface SpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: SpanKind;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: StoredAttributes;
  readonly events: readonly {
    readonly name: string;
    readonly timeMs: number;
    readonly attributes: StoredAttributes;
  }[];
  readonly links: readonly {
    readonly traceId: string;
    readonly spanId: string;
    readonly attributes: StoredAttributes;
  }[];
  readonly status: SpanStatus;
  /** Attributes, events and links dropped for exceeding the limits. */
  readonly dropped: {
    readonly attributes: number;
    readonly events: number;
    readonly links: number;
  };
}

/** One metric series aggregated over an interval (delta temporality). */
export interface MetricRecord {
  readonly name: string;
  readonly kind: 'counter' | 'upDownCounter' | 'histogram';
  readonly unit?: string;
  readonly description?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly attributes: StoredAttributes;
  readonly count: number;
  readonly sum: number;
  readonly min: number;
  readonly max: number;
  /** Histogram buckets: `counts` has one more entry than `bounds`. */
  readonly buckets?: { readonly bounds: readonly number[]; readonly counts: readonly number[] };
}

/** What a tracer hands its sinks on each flush. */
export interface Batch {
  readonly spans: readonly SpanRecord[];
  readonly metrics: readonly MetricRecord[];
  /** Spans dropped since the previous batch because the queue was full. */
  readonly droppedSpans: number;
  /** Metric measurements dropped since the previous batch (too many series, or invalid values). */
  readonly droppedMetrics: number;
}

/** Where batches go. A sink that throws or rejects is reported, never allowed to break the caller. */
export interface Sink {
  export(batch: Batch, signal?: AbortSignal): Promise<void>;
}

/** Decides whether a new trace is recorded. Must be deterministic for a trace id. */
export interface Sampler {
  shouldSample(traceId: string, parentSampled: boolean | undefined, name: string): boolean;
}

/** Bounds on what a tracer holds. */
export interface TelemetryLimits {
  readonly maxSinks?: number;
  /** Finished spans held before the oldest are dropped. Default 10,000. */
  readonly maxQueuedSpans?: number;
  /** Attributes per span (and per event or link). Default 128. */
  readonly maxAttributesPerSpan?: number;
  /** Events per span. Default 128. */
  readonly maxEventsPerSpan?: number;
  /** Links per span. Default 32. */
  readonly maxLinksPerSpan?: number;
  /** Characters per string attribute value. Default 4,096. */
  readonly maxAttributeChars?: number;
  /** Items per array attribute value. Default 128. */
  readonly maxArrayItems?: number;
  /** Distinct metric series held between flushes. Default 1,000. */
  readonly maxMetricSeries?: number;
  /** Distinct registered instruments over the lifetime of the meter. Default 1,000. */
  readonly maxMetricInstruments?: number;
  /** Bucket boundaries per registered histogram. Default 128. */
  readonly maxHistogramBoundaries?: number;
  /** Characters per instrument unit or description. Default 4,096. */
  readonly maxMetricMetadataChars?: number;
  /** Queued spans that trigger a background flush. Default 512. */
  readonly flushAt?: number;
}
