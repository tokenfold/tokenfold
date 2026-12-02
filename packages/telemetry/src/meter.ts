import { type Clock, canonicalJson, type Json } from '@tokenfold/util';
import type { Redactor } from './redactor.ts';
import { storeAttributes } from './span.ts';
import type { Attributes, MetricRecord, StoredAttributes } from './types.ts';

export interface InstrumentOptions {
  readonly unit?: string;
  readonly description?: string;
}

export interface HistogramOptions extends InstrumentOptions {
  /** Upper bounds of the buckets, ascending. Defaults to OpenTelemetry's default bounds. */
  readonly boundaries?: readonly number[];
}

/** OpenTelemetry's default histogram bucket bounds. */
export const DEFAULT_BOUNDARIES: readonly number[] = [
  0, 5, 10, 25, 50, 75, 100, 250, 500, 750, 1000, 2500, 5000, 7500, 10000,
];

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
  readonly options: HistogramOptions;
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
  readonly #enabled: boolean;
  readonly #instruments = new Map<string, Instrument>();
  #series = new Map<string, Series>();
  #dropped = 0;

  /** @internal Use `Tracer.meter`. */
  constructor(init: {
    clock: Clock;
    redactor: Redactor;
    maxSeries: number;
    maxAttributes: number;
    enabled: boolean;
  }) {
    this.#clock = init.clock;
    this.#redactor = init.redactor;
    this.maxSeries = init.maxSeries;
    this.#maxAttributes = init.maxAttributes;
    this.#enabled = init.enabled;
  }

  counter(name: string, options: InstrumentOptions = {}): Counter {
    this.#register(name, 'counter', options);
    return {
      add: (value, attributes) => {
        if (!(value >= 0) || !Number.isFinite(value)) {
          this.#dropped++;
          return;
        }
        this.#record(name, value, attributes);
      },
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
        ...(instrument.options.unit === undefined ? {} : { unit: instrument.options.unit }),
        ...(instrument.options.description === undefined
          ? {}
          : { description: instrument.options.description }),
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
    const existing = this.#instruments.get(name);
    if (existing !== undefined) {
      if (existing.kind !== kind)
        throw new TypeError(`Metric ${name} is already a ${existing.kind}.`);
      return;
    }
    let boundaries: readonly number[] | undefined;
    if (kind === 'histogram') {
      boundaries = [...(options.boundaries ?? DEFAULT_BOUNDARIES)];
      for (let i = 0; i < boundaries.length; i++) {
        if (!Number.isFinite(boundaries[i]) || (i > 0 && boundaries[i]! <= boundaries[i - 1]!)) {
          throw new RangeError(`Histogram ${name} boundaries must be finite and ascending.`);
        }
      }
    }
    this.#instruments.set(name, { kind, options, boundaries });
  }

  #record(name: string, value: number, attributes: Attributes | undefined): void {
    if (!this.#enabled) return;
    if (!Number.isFinite(value)) {
      this.#dropped++;
      return;
    }
    const stored: StoredAttributes = {};
    storeAttributes(stored, attributes, this.#redactor, this.#maxAttributes);
    const key = `${name}\u0000${canonicalJson(stored as unknown as Json)}`;
    let series = this.#series.get(key);
    if (series === undefined) {
      if (this.#series.size >= this.maxSeries) {
        this.#dropped++;
        return;
      }
      const instrument = this.#instruments.get(name)!;
      series = {
        name,
        attributes: stored,
        startMs: this.#clock.now(),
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
    series.count++;
    series.sum += value;
    series.min = Math.min(series.min, value);
    series.max = Math.max(series.max, value);
    if (series.counts !== undefined) {
      const bounds = this.#instruments.get(name)!.boundaries!;
      // A value equal to a bound belongs to that bound's bucket (OpenTelemetry: upper bound inclusive).
      let bucket = bounds.findIndex((bound) => value <= bound);
      if (bucket < 0) bucket = bounds.length;
      series.counts[bucket]!++;
    }
  }
}
