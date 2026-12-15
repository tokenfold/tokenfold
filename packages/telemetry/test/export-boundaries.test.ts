import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  type AttributeValue,
  ConsoleSink,
  MemorySink,
  Redactor,
  type Sink,
  TeeSink,
  Tracer,
} from '../src/index.ts';
import { OtlpEncoder, OtlpSink, otlpResource, otlpSinkFromEnv } from '../src/otlp.ts';
import { sampleBatch, TraceRenderer } from '../src/testing.ts';

it('exports attribute, event and link limits and ignores edits after a span ends', () => {
  const tracer = new Tracer({
    limits: { maxAttributesPerSpan: 1, maxEventsPerSpan: 1, maxLinksPerSpan: 1 },
  });
  const link = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) };
  const span = tracer.startSpan({
    name: 'work',
    startMs: 1,
    links: [link, link],
    attributes: { ratio: 0.5, extra: true },
  });
  span.addEvent('first', {}, 1).addEvent('second').end(2);
  span.addEvent('late').addLink(link).setStatus({ code: 'error' });
  assert.equal(span.isRecording, false);
  const encoder = new OtlpEncoder({});
  const traces = encoder.traces(tracer.take().spans);
  assert.deepEqual(traces, {
    resourceSpans: [
      {
        resource: { attributes: [] },
        scopeSpans: [
          {
            scope: { name: '@tokenfold/telemetry' },
            spans: [
              {
                traceId: span.context.traceId,
                spanId: span.context.spanId,
                name: 'work',
                kind: 1,
                startTimeUnixNano: '1000000',
                endTimeUnixNano: '2000000',
                attributes: [{ key: 'ratio', value: { doubleValue: 0.5 } }],
                droppedAttributesCount: 1,
                events: [{ timeUnixNano: '1000000', name: 'first', attributes: [] }],
                droppedEventsCount: 1,
                links: [{ ...link, attributes: [] }],
                droppedLinksCount: 1,
                status: { code: 0 },
              },
            ],
          },
        ],
      },
    ],
  });
});

it('exports histogram metadata and a single unbounded bucket for an aggregate without bounds', () => {
  const encoder = new OtlpEncoder({}, { name: 'test' });
  const metric = {
    name: 'duration',
    kind: 'histogram',
    description: 'Elapsed time',
    unit: 'ms',
    startMs: 0,
    endMs: 1,
    count: 2,
    sum: 3,
    min: 1,
    max: 2,
    attributes: {},
  } as const;
  assert.deepEqual(encoder.metrics([metric]), {
    resourceMetrics: [
      {
        resource: { attributes: [] },
        scopeMetrics: [
          {
            scope: { name: 'test' },
            metrics: [
              {
                name: 'duration',
                unit: 'ms',
                description: 'Elapsed time',
                histogram: {
                  aggregationTemporality: 1,
                  dataPoints: [
                    {
                      attributes: [],
                      startTimeUnixNano: '0',
                      timeUnixNano: '1000000',
                      count: '2',
                      sum: 3,
                      min: 1,
                      max: 2,
                      bucketCounts: ['2'],
                      explicitBounds: [],
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  });
});

it('validates collector URLs and respects trace-only environment settings', () => {
  for (const endpoint of ['broken', 'https://user@collector.test']) {
    assert.throws(
      () => new OtlpSink({ endpoint, resource: { 'service.name': 'test' } }),
      TypeError,
    );
  }
  const sink = otlpSinkFromEnv(
    { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.test', OTEL_METRICS_EXPORTER: 'none' },
    'test',
  );
  assert.equal(sink?.tracesUrl, 'https://collector.test/v1/traces');
  assert.equal(sink?.metricsUrl, undefined);
  const resource = otlpResource({ OTEL_RESOURCE_ATTRIBUTES: 'bad=%zz,env=local' }, 'test');
  assert.equal(resource.env, 'local');
  assert.equal(resource.bad, undefined);
});

it('drops invalid attribute values and keeps empty arrays', () => {
  const redactor = new Redactor();
  for (const value of [undefined, {}, Infinity, [null], [1, NaN]]) {
    assert.equal(redactor.redact('measurement', value as AttributeValue), undefined);
  }
  assert.deepEqual(redactor.redact('measurement', []), []);
});

it('keeps an active span’s remote tracestate and records the type of a non-Error rejection', async () => {
  const tracer = new Tracer();
  const parent = {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    sampled: true,
    traceState: 'vendor=1',
  };
  assert.equal(tracer.inject(parent).tracestate, 'vendor=1');
  await assert.rejects(
    tracer.startActiveSpan({ name: 'child', parent }, (span) => {
      assert.equal(tracer.inject(span).tracestate, 'vendor=1');
      return Promise.reject('sensitive detail');
    }),
    (reason: unknown) => reason === 'sensitive detail',
  );
  const [record] = tracer.take().spans;
  assert.deepEqual(record?.status, { code: 'error' });
  assert.equal(record?.attributes['error.type'], 'string');
  assert.equal(JSON.stringify(record).includes('sensitive detail'), false);
});

it('keeps the newest batch and renders a cycle once per span', async () => {
  const sink = new MemorySink(1);
  const first = sampleBatch();
  const parent = first.spans[0]!;
  const child = first.spans[1]!;
  const second = {
    ...first,
    spans: [{ ...parent, parentSpanId: child.spanId }, child],
    droppedMetrics: 2,
  };
  await sink.export(first);
  await sink.export(second);
  assert.deepEqual(sink.batches, [second]);
  const lines = new TraceRenderer().render(second).split('\n');
  assert.equal(lines.filter((line) => line.includes('parent')).length, 1);
  assert.equal(lines.filter((line) => line.includes('child')).length, 1);
  assert.ok(lines.includes('dropped 2 measurement(s)'));
});

it('rejects sinks without an export method and spans without a name', () => {
  const sinks = [{} as Sink];
  assert.throws(() => new TeeSink(sinks), TypeError);
  assert.throws(() => new Tracer({ sinks }), TypeError);
  assert.throws(() => new Tracer().startSpan({ name: '' }), TypeError);
});

it('keeps the previous batch when cancellation occurs during the memory copy', async () => {
  const sink = new MemorySink(1);
  const batch = sampleBatch();
  await sink.export(batch);
  const controller = new AbortController();
  const replacement = {
    ...batch,
    get droppedSpans() {
      controller.abort();
      return 10;
    },
  };
  await assert.rejects(
    sink.export(replacement, controller.signal),
    (e) => e === controller.signal.reason,
  );
  assert.deepEqual(sink.batches, [batch]);
});

it('delivers the same submitted data when a sink edits the source through another reference', async () => {
  const batch = sampleBatch();
  const expected = structuredClone(batch);
  const memory = new MemorySink();
  const tee = new TeeSink([
    {
      async export() {
        batch.spans[0]!.attributes.changed = true;
      },
    },
    memory,
  ]);
  await tee.export(batch);
  assert.deepEqual(memory.batches, [expected]);
});

it('stops before invoking exporters if the signal aborts while preparing output', async () => {
  for (const create of [
    (write: () => void) => new ConsoleSink(write),
    (write: () => void) =>
      new TeeSink([
        {
          async export() {
            write();
          },
        },
      ]),
  ]) {
    const controller = new AbortController();
    let writes = 0;
    const batch = {
      ...sampleBatch(),
      get droppedMetrics() {
        controller.abort();
        return 1;
      },
    };
    await assert.rejects(
      create(() => writes++).export(batch, controller.signal),
      (e) => e === controller.signal.reason,
    );
    assert.equal(writes, 0);
  }
});

it('validates the same sink list that it retains', async () => {
  const sink = new MemorySink();
  let reads = 0;
  const sources = [sink as Sink];
  Object.defineProperty(sources, 0, { get: () => (++reads === 1 ? sink : {}) });
  await new TeeSink(sources).export(sampleBatch());
  assert.equal(sink.batches.length, 1);
});

it('closes a memory sink and releases its batches', async () => {
  const sink = new MemorySink();
  await sink.export(sampleBatch());
  await sink[Symbol.asyncDispose]();
  sink.close();
  assert.deepEqual(sink.batches, []);
  await assert.rejects(sink.export(sampleBatch()), { code: 'closed' });
});

for (const kind of ['console', 'tee']) {
  it(`cancels a pending ${kind} export`, async () => {
    const stop = new AbortController();
    const pending = Promise.withResolvers<void>();
    const sink =
      kind === 'console'
        ? new ConsoleSink(() => pending.promise)
        : new TeeSink([{ export: () => pending.promise }]);
    const output = sink.export(sampleBatch(), stop.signal);
    stop.abort();
    pending.resolve();
    await assert.rejects(output, (e) => e === stop.signal.reason);
  });
}

it('bounds the sinks retained by a tracer or tee', () => {
  const sinks = [new MemorySink(), new MemorySink()];
  assert.throws(() => new Tracer({ sinks, limits: { maxSinks: 1 } }), RangeError);
  assert.throws(() => new TeeSink(sinks, { maxSinks: 1 }), RangeError);
  assert.doesNotThrow(() => new Tracer({ sinks, limits: { maxSinks: 2 } }));
  assert.doesNotThrow(() => new TeeSink(sinks, { maxSinks: 2 }));
});
