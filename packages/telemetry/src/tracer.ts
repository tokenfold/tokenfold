import {
  BoundedQueue,
  type Clock,
  raceAbort,
  requireInteger,
  SystemClock,
  safeCall,
} from '@tokenfold/util';
import { Meter } from './meter.ts';
import { Redactor } from './redactor.ts';
import { AlwaysSampler, NeverSampler } from './samplers.ts';
import { Span, type SpanHost } from './span.ts';
import {
  formatTraceparent,
  isSpanId,
  isTraceId,
  newSpanId,
  newTraceId,
  parseTraceparent,
} from './trace-context.ts';
import type {
  Batch,
  Sampler,
  Sink,
  SpanContext,
  SpanOptions,
  SpanRecord,
  TelemetryLimits,
} from './types.ts';

export interface TracerOptions {
  readonly sinks?: readonly Sink[];
  /** Defaults to `AlwaysSampler`. */
  readonly sampler?: Sampler;
  /** Cleans attribute values. Defaults to `new Redactor()`, which redacts secrets and drops content. */
  readonly redactor?: Redactor;
  readonly limits?: TelemetryLimits;
  readonly clock?: Clock;
  /** Receives batch collection, sink and sampler failures. A sampler that throws leaves the span unsampled. */
  readonly onError?: (error: unknown) => void;
  /** Turn recording off entirely. `NoopTracer` sets this. */
  readonly enabled?: boolean;
}

/**
 * Records spans and metrics and hands them to sinks. Bounded: finished spans wait in a queue of
 * `maxQueuedSpans`, oldest dropped first and counted. A background flush starts once `flushAt`
 * spans are waiting; call `flush` (for example in `waitUntil`) to send the rest.
 *
 * There is no implicit "current span": pass the parent explicitly, which works the same on every
 * runtime.
 */
export class Tracer {
  readonly meter: Meter;
  readonly sampler: Sampler;
  readonly #sinks: readonly Sink[];
  readonly #clock: Clock;
  readonly #queue: BoundedQueue<SpanRecord>;
  readonly #host: SpanHost;
  readonly #flushAt: number;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #enabled: boolean;
  #reportedDrops = 0;
  #flushing: Promise<void> = Promise.resolve();
  #autoFlushQueued = false;
  readonly #lifetime = new AbortController();

  constructor(options: TracerOptions = {}) {
    const limits = options.limits ?? {};
    const { enabled = true } = options;
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean.');
    this.#enabled = enabled;
    this.sampler = this.#enabled ? (options.sampler ?? new AlwaysSampler()) : new NeverSampler();
    this.#sinks = [...(options.sinks ?? [])];
    for (const sink of this.#sinks) {
      if (typeof sink?.export !== 'function')
        throw new TypeError('Every sink needs an export method.');
    }
    this.#clock = options.clock ?? new SystemClock();
    this.#onError = options.onError;
    const maxQueued = requireInteger(limits.maxQueuedSpans ?? 10_000, 'limits.maxQueuedSpans', {
      min: 1,
    });
    this.#flushAt = requireInteger(limits.flushAt ?? 512, 'limits.flushAt', { min: 1 });
    this.#queue = new BoundedQueue<SpanRecord>({ maxItems: maxQueued });
    const maxAttributes = requireInteger(
      limits.maxAttributesPerSpan ?? 128,
      'limits.maxAttributesPerSpan',
      { min: 1 },
    );
    const redactor =
      options.redactor ??
      new Redactor({
        maxChars: requireInteger(limits.maxAttributeChars ?? 4096, 'limits.maxAttributeChars', {
          min: 16,
        }),
        maxArrayItems: requireInteger(limits.maxArrayItems ?? 128, 'limits.maxArrayItems', {
          min: 1,
        }),
      });
    this.#host = {
      clock: this.#clock,
      redactor,
      maxAttributes,
      maxEvents: requireInteger(limits.maxEventsPerSpan ?? 128, 'limits.maxEventsPerSpan'),
      maxLinks: requireInteger(limits.maxLinksPerSpan ?? 32, 'limits.maxLinksPerSpan'),
      finish: (record) => this.#finish(record),
    };
    this.meter = new Meter({
      clock: this.#clock,
      redactor,
      maxSeries: limits.maxMetricSeries ?? 1000,
      limits,
      maxAttributes,
      enabled: this.#enabled,
      signal: this.#lifetime.signal,
    });
  }

  /** Starts a span. Pass `parent` for a child span, or a remote context from `extract`. */
  startSpan(options: SpanOptions): Span {
    if (typeof options?.name !== 'string' || options.name === '')
      throw new TypeError('A span needs a name.');
    const parent =
      options.parent === undefined
        ? undefined
        : 'context' in options.parent
          ? options.parent.context
          : options.parent;
    const validParent =
      parent !== undefined && isTraceId(parent.traceId) && isSpanId(parent.spanId)
        ? parent
        : undefined;
    const traceId = validParent?.traceId ?? newTraceId();
    let sampled = false;
    if (this.#enabled && !this.#lifetime.signal.aborted) {
      try {
        sampled = this.sampler.shouldSample(traceId, validParent?.sampled, options.name);
      } catch (error) {
        safeCall(this.#onError, [error]);
      }
    }
    const context: SpanContext = {
      traceId,
      spanId: newSpanId(),
      sampled,
      ...(validParent?.traceState === undefined ? {} : { traceState: validParent.traceState }),
    };
    return new Span({
      context,
      name: options.name.slice(0, 256),
      kind: options.kind ?? 'internal',
      parentSpanId: validParent?.spanId,
      startMs: options.startMs ?? this.#clock.now(),
      host: this.#host,
      attributes: options.attributes,
      links: options.links,
    });
  }

  /**
   * Runs `fn` inside a new span: the span ends when `fn` settles, and a thrown error marks it
   * failed (by type only) before it is rethrown.
   */
  async startActiveSpan<T>(options: SpanOptions, fn: (span: Span) => T | Promise<T>): Promise<T> {
    const span = this.startSpan(options);
    try {
      return await fn(span);
    } catch (error) {
      safeCall(
        () => {
          span.recordError(error);
        },
        [],
        this.#onError,
      );
      throw error;
    } finally {
      safeCall(() => span.end(), [], this.#onError);
    }
  }

  /** W3C trace context headers for a span, to send to another service. */
  inject(span: Span | SpanContext): { traceparent: string; tracestate?: string } {
    const context = span instanceof Span ? span.context : span;
    return {
      traceparent: formatTraceparent(context),
      ...(context.traceState === undefined ? {} : { tracestate: context.traceState }),
    };
  }

  /** The remote context in W3C headers, or `undefined` when they are missing or malformed. */
  extract(
    carrier: Headers | Readonly<Record<string, string | undefined>>,
  ): SpanContext | undefined {
    const get = (name: string): string | undefined =>
      carrier instanceof Headers
        ? (carrier.get(name) ?? undefined)
        : (Object.entries(carrier).find(([key]) => key.toLowerCase() === name)?.[1] ?? undefined);
    return parseTraceparent(get('traceparent'), get('tracestate'));
  }

  /** Spans waiting to be flushed. */
  get queued(): number {
    return this.#queue.length;
  }

  /** Everything recorded since the last take, without sending it. */
  take(): Batch {
    const { metrics, dropped } = this.meter.take();
    const spans = this.#queue.drain();
    const droppedTotal = this.#queue.dropped;
    const droppedSpans = droppedTotal - this.#reportedDrops;
    this.#reportedDrops = droppedTotal;
    return { spans, metrics, droppedSpans, droppedMetrics: dropped };
  }

  /**
   * Sends everything recorded so far to every sink. Never rejects: a sink failure goes to
   * `onError`. Flushes run one at a time, in order.
   */
  flush(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    const run = this.#flushing.then(() => this.#send(signal));
    this.#flushing = run;
    return signal === undefined ? run : raceAbort(run, signal).catch(() => undefined);
  }

  /** Flushes and stops recording. */
  async close(signal?: AbortSignal): Promise<void> {
    this.#lifetime.abort();
    await this.flush(signal);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  async #send(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) return;
    let batch: Batch;
    try {
      batch = this.take();
    } catch (error) {
      safeCall(this.#onError, [error]);
      return;
    }
    if (
      batch.spans.length === 0 &&
      batch.metrics.length === 0 &&
      batch.droppedSpans === 0 &&
      batch.droppedMetrics === 0
    )
      return;
    await Promise.all(
      this.#sinks.map(async (sink) => {
        try {
          await sink.export(this.#sinks.length === 1 ? batch : structuredClone(batch), signal);
        } catch (error) {
          safeCall(this.#onError, [error]);
        }
      }),
    );
  }

  #finish(record: SpanRecord): void {
    if (this.#lifetime.signal.aborted) return;
    this.#queue.push(record);
    if (this.#queue.length < this.#flushAt || this.#sinks.length === 0 || this.#autoFlushQueued)
      return;
    this.#autoFlushQueued = true;
    this.#flushing = this.#flushing.then(() => {
      this.#autoFlushQueued = false;
      return this.#send(undefined);
    });
  }
}

/** A tracer that records nothing. Spans still carry contexts, so propagation keeps working. */
export class NoopTracer extends Tracer {
  constructor() {
    super({ enabled: false });
  }
}
