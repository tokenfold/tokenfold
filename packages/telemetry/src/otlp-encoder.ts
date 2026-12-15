import type { JsonObject } from '@tokenfold/util';
import type { AttributeValue, MetricRecord, SpanRecord, StoredAttributes } from './types.ts';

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

/** Whether `ms` can be written as OTLP's unsigned nanoseconds. */
function validTime(ms: number): boolean {
  return typeof ms === 'number' && Number.isFinite(ms * 1_000_000) && ms >= 0;
}

/** Epoch milliseconds as OTLP's string nanoseconds. */
function nanos(ms: number): string {
  return (BigInt(Math.round(ms * 1000)) * 1000n).toString();
}

const SPAN_KIND = { internal: 1, server: 2, client: 3, producer: 4, consumer: 5 } as const;
const STATUS = { unset: 0, ok: 1, error: 2 } as const;
/** AggregationTemporality DELTA: each point covers only its own interval. */
const DELTA = 1;

/**
 * Builds OTLP/HTTP JSON request bodies. Pure: nothing is sent. Records whose times cannot be
 * encoded (not finite, or negative) are left out, as are such span events, so one bad record
 * cannot spoil a batch.
 */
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
              spans: spans
                .filter((span) => validTime(span.startMs) && validTime(span.endMs))
                .map((span) => {
                  const events = span.events.filter((event) => validTime(event.timeMs));
                  const droppedEvents = span.dropped.events + span.events.length - events.length;
                  return {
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
                    events: events.map((event) => ({
                      timeUnixNano: nanos(event.timeMs),
                      name: event.name,
                      attributes: attributes(event.attributes),
                    })),
                    ...(droppedEvents > 0 ? { droppedEventsCount: droppedEvents } : {}),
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
                  };
                }),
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
      if (!validTime(record.startMs) || !validTime(record.endMs)) continue;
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
