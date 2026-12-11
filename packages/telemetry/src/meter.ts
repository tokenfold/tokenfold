import { type Clock, canonicalJson, type Json, requireInteger } from '@tokenfold/util';
import type { Redactor } from './redactor.ts';
import { storeAttributes } from './span.ts';
import type { Attributes, MetricRecord, StoredAttributes, TelemetryLimits } from './types.ts';

export interface InstrumentOptions {
  readonly unit?: string;
  readonly description?: string;
}

export interface HistogramOptions extends InstrumentOptions {
  /** Upper bounds of the buckets, ascending. Defaults to OpenTelemetry's default bounds. */
  readonly boundaries?: readonly number[];
}

/** OpenTelemetry's default histogram bucket bounds. */
export const DEFAULT_BOUNDARIES: readonly number[] = Object.freeze([
  0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000,
]);

/** A monotonic sum. Negative values are refused (counted as dropped). */
export interface Counter {
  add(value: number, attributes?: Attributes): void;
}

/** A distribution of values. */
export interface Histogram {
  record(value: number, attributes?: Attributes): void;
}

type Kind = MetricRecord['kind'];

interface Instrument {
  readonly kind: Kind;
  readonly unit: string | undefined;
  readonly description: string | undefined;
  readonly boundaries: readonly number[] | undefined;
}

interface Series {
  readonly name: string;
  readonly attributes: StoredAttributes;
  readonly startMs: number;
  count: number;
  sum: number;
  min: number;
  max: number;
  counts: number[] | undefined;
}

/**
 * Aggregates measurements per instrument and attribute set, between flushes. Bounded: past
 * `maxSeries` distinct series, new series are dropped and counted.
 */
export class Meter {
  readonly maxSeries: number;
  readonly #clock: Clock;
  readonly #redactor: Redactor;
  readonly #maxAttributes: number;
  readonly #maxInstruments: number;
  readonly #maxBoundaries: number;
  readonly #maxMetadataChars: number;
  readonly #enabled: boolean;
  readonly #signal: AbortSignal | undefined;
  readonly #instruments = new Map<string, Instrument>();
  #series = new Map<string, Series>();
  #dropped = 0;

  /** @internal Use `Tracer.meter`. */
  constructor(init: {
    clock: Clock;
    redactor: Redactor;
    maxSeries: number;
    limits?: Pick<
      TelemetryLimits,
      'maxMetricInstruments' | 'maxHistogramBoundaries' | 'maxMetricMetadataChars'
    >;
    maxAttributes: number;
    enabled: boolean;
    signal?: AbortSignal;
  }) {
    this.#clock = init.clock;
    this.#redactor = init.redactor;
    this.maxSeries = requireInteger(init.maxSeries, 'limits.maxMetricSeries', { min: 1 });
    const limits = init.limits ?? {};
    this.#maxInstruments = requireInteger(
      limits.maxMetricInstruments ?? 1000,
      'limits.maxMetricInstruments',
      { min: 1 },
    );
    this.#maxBoundaries = requireInteger(
      limits.maxHistogramBoundaries ?? 128,
      'limits.maxHistogramBoundaries',
    );
    this.#maxMetadataChars = requireInteger(
      limits.maxMetricMetadataChars ?? 4096,
      'limits.maxMetricMetadataChars',
    );
    this.#maxAttributes = requireInteger(init.maxAttributes, 'limits.maxAttributesPerSpan', {
      min: 1,
    });
    const { enabled } = init;
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean.');
    this.#enabled = enabled;
    this.#signal = init.signal;
  }

  counter(name: string, options: InstrumentOptions = {}): Counter {
    this.#register(name, 'counter', options);
    return {
      add: (value, attributes) => this.#record(name, value, attributes),
    };
  }

  /** A sum that may go down, such as items in a queue. */
  upDownCounter(name: string, options: InstrumentOptions = {}): Counter {
    this.#register(name, 'upDownCounter', options);
    return { add: (value, attributes) => this.#record(name, value, attributes) };
  }

  histogram(name: string, options: HistogramOptions = {}): Histogram {
    this.#register(name, 'histogram', options);
    return { record: (value, attributes) => this.#record(name, value, attributes) };
  }

  /** Measurements dropped since the last `take`. */
  get dropped(): number {
    return this.#dropped;
  }

  /** Every series aggregated since the last call, and the dropped count; resets both. */
  take(): { metrics: MetricRecord[]; dropped: number } {
    const now = this.#clock.now();
    const metrics: MetricRecord[] = [];
    for (const series of this.#series.values()) {
      const instrument = this.#instruments.get(series.name)!;
      metrics.push({
        name: series.name,
        kind: instrument.kind,
        ...(instrument.unit === undefined ? {} : { unit: instrument.unit }),
        ...(instrument.description === undefined ? {} : { description: instrument.description }),
        startMs: series.startMs,
        endMs: Math.max(series.startMs, now),
        attributes: series.attributes,
        count: series.count,
        sum: series.sum,
        min: series.min,
        max: series.max,
        ...(series.counts === undefined
          ? {}
          : { buckets: { bounds: instrument.boundaries!, counts: series.counts } }),
      });
    }
    const dropped = this.#dropped;
    this.#series = new Map();
    this.#dropped = 0;
    return { metrics, dropped };
  }

  #register(name: string, kind: Kind, options: HistogramOptions): void {
    if (typeof name !== 'string' || !/^[A-Za-z][\w./-]{0,254}$/.test(name)) {
      throw new TypeError(`Invalid metric name: ${String(name).slice(0, 64)}.`);
    }
    if (!this.#canRegister(name, kind)) return;
    const { unit, description } = options;
    for (const value of [unit, description]) {
      if (value === undefined) continue;
      if (typeof value !== 'string')
        throw new TypeError('Metric units and descriptions must be strings.');
      if (value.length > this.#maxMetadataChars)
        throw new RangeError('Metric unit or description exceeds limits.maxMetricMetadataChars.');
    }
    let boundaries: readonly number[] | undefined;
    if (kind === 'histogram') {
      const bounds = options.boundaries ?? DEFAULT_BOUNDARIES;
      if (!Array.isArray(bounds)) throw new TypeError('Histogram boundaries must be an array.');
      const count = bounds.length;
      if (count > this.#maxBoundaries)
        throw new RangeError('Histogram boundaries exceed limits.maxHistogramBoundaries.');
      const copy: number[] = [];
      for (let i = 0; i < count; i++) {
        const bound: number = bounds[i];
        if (!Number.isFinite(bound) || (i > 0 && bound <= copy[i - 1]!)) {
          throw new RangeError(`Histogram ${name} boundaries must be finite and ascending.`);
        }
        copy.push(bound);
      }
      boundaries = Object.freeze(copy);
    }
    if (this.#canRegister(name, kind))
      this.#instruments.set(name, { kind, unit, description, boundaries });
  }

  #canRegister(name: string, kind: Kind): boolean {
    const existing = this.#instruments.get(name);
    if (existing !== undefined) {
      if (existing.kind !== kind)
        throw new TypeError(`Metric ${name} is already a ${existing.kind}.`);
      return false;
    }
    return this.#instruments.size < this.#maxInstruments;
  }

  #record(name: string, value: number, attributes: Attributes | undefined): void {
    if (!this.#enabled || this.#signal?.aborted) return;
    const instrument = this.#instruments.get(name);
    if (
      instrument === undefined ||
      !Number.isFinite(value) ||
      (value < 0 && instrument.kind === 'counter')
    ) {
      this.#dropped++;
      return;
    }
    const stored: StoredAttributes = {};
    storeAttributes(stored, attributes, this.#redactor, this.#maxAttributes);
    const key = `${name}\u0000${canonicalJson(stored as unknown as Json)}`;
    const startMs =
      !this.#series.has(key) && this.#series.size < this.maxSeries ? this.#clock.now() : undefined;
    if (this.#signal?.aborted) return;
    let series = this.#series.get(key);
    if (series === undefined) {
      if (startMs === undefined || this.#series.size >= this.maxSeries) {
        this.#dropped++;
        return;
      }
      series = {
        name,
        attributes: stored,
        startMs,
        count: 0,
        sum: 0,
        min: Number.POSITIVE_INFINITY,
        max: Number.NEGATIVE_INFINITY,
        counts:
          instrument.boundaries === undefined
            ? undefined
            : new Array<number>(instrument.boundaries.length + 1).fill(0),
      };
      this.#series.set(key, series);
    }
    const sum = series.sum + value;
    if (!Number.isFinite(sum)) {
      this.#dropped++;
      return;
    }
    series.count++;
    series.sum = sum;
    series.min = Math.min(series.min, value);
    series.max = Math.max(series.max, value);
    if (series.counts !== undefined) {
      const bounds = instrument.boundaries!;
      // A value equal to a bound belongs to that bound's bucket (OpenTelemetry: upper bound inclusive).
      let bucket = bounds.findIndex((bound) => value <= bound);
      if (bucket < 0) bucket = bounds.length;
      series.counts[bucket]!++;
    }
  }
}
