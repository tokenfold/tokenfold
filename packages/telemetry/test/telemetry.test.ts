import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Clock, ManualClock } from '@tokenfold/util';
import {
  AgentTracer,
  DURATION_BOUNDARIES,
  GenAI,
  type ModelEventLike,
  TOKEN_BOUNDARIES,
  TracedModel,
  usageAttributes,
} from '../src/genai.ts';
import {
  ConsoleSink,
  DEFAULT_BOUNDARIES,
  formatTraceparent,
  MemorySink,
  Meter,
  NeverSampler,
  NoopTracer,
  newSpanId,
  newTraceId,
  parseTraceparent,
  RatioSampler,
  REDACTED,
  Redactor,
  type Sink,
  type SpanRecord,
  TeeSink,
  Tracer,
} from '../src/index.ts';
import {
  OtlpEncoder,
  OtlpExportError,
  OtlpSink,
  otlpResource,
  otlpSinkFromEnv,
} from '../src/otlp.ts';
import { sampleBatch, sinkConformance, TraceRenderer } from '../src/testing.ts';

const T0 = 1_700_000_000_000;

function setup(options: ConstructorParameters<typeof Tracer>[0] = {}) {
  const clock = new ManualClock(T0);
  const sink = new MemorySink();
  const tracer = new Tracer({ sinks: [sink], clock, ...options });
  return { clock, sink, tracer };
}

/** A clock whose sleeps resolve at once. */
class InstantClock implements Clock {
  readonly sleeps: number[] = [];
  now(): number {
    return T0;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
  }
}

describe('ids and traceparent', () => {
  it('makes valid random ids', () => {
    assert.match(newTraceId(), /^[0-9a-f]{32}$/);
    assert.match(newSpanId(), /^[0-9a-f]{16}$/);
    assert.notEqual(newTraceId(), newTraceId());
  });

  it('round-trips a traceparent and keeps tracestate', () => {
    const header = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const context = parseTraceparent(header, 'vendor=abc');
    assert.deepEqual(context, {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      sampled: true,
      remote: true,
      traceState: 'vendor=abc',
    });
    assert.equal(formatTraceparent(context!), header);
  });

  it('refuses malformed headers', () => {
    for (const bad of [
      undefined,
      '',
      'garbage',
      'ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      '00-00000000000000000000000000000000-b7ad6b7169203331-01',
      '00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01',
      '00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01',
      '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01-extra',
    ]) {
      assert.equal(parseTraceparent(bad), undefined, String(bad));
    }
    assert.equal(
      parseTraceparent('01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00-future')?.sampled,
      false,
    );
  });
});

describe('Tracer and Span', () => {
  it('records spans with parents, events, links and status, and flushes them', async () => {
    const { tracer, sink, clock } = setup();
    const root = tracer.startSpan({
      name: 'request',
      kind: 'server',
      attributes: { route: '/x', skipped: undefined },
    });
    clock.advance(5);
    const child = tracer.startSpan({ name: 'db', kind: 'client', parent: root });
    child.addEvent('retry', { attempt: 2 });
    child.addLink({ traceId: newTraceId(), spanId: newSpanId(), attributes: { why: 'batch' } });
    clock.advance(10);
    child.setStatus({ code: 'ok' }).end();
    child.end();
    root.recordError(new TypeError('secret detail'));
    root.end();
    await tracer.flush();
    const [db, request] = sink.spans as SpanRecord[];
    assert.equal(sink.spans.length, 2, 'ending twice records once');
    assert.equal(db!.traceId, request!.traceId);
    assert.equal(db!.parentSpanId, request!.spanId);
    assert.equal(db!.endMs - db!.startMs, 10);
    assert.deepEqual(db!.events[0], { name: 'retry', timeMs: T0 + 5, attributes: { attempt: 2 } });
    assert.equal(db!.links.length, 1);
    assert.deepEqual(request!.attributes, { route: '/x', 'error.type': 'TypeError' });
    assert.deepEqual(request!.status, { code: 'error' });
    assert.doesNotMatch(JSON.stringify(request), /secret detail/);
  });

  it('records only the status fields supplied at setStatus time', () => {
    const { tracer } = setup();
    const span = tracer.startSpan({ name: 'saved' });
    const status = { code: 'error' as const, diagnostic: 'local only' };
    span.setStatus(status).end();
    Object.assign(status, { message: 'late addition' });
    assert.deepEqual(tracer.take().spans[0]?.status, { code: 'error' });
  });

  it('preserves the callback outcome when ending its span fails', async () => {
    const errors: unknown[] = [];
    const clock = new ManualClock();
    const { tracer } = setup({ clock, onError: (error) => errors.push(error) });
    const clockError = new Error('unavailable');
    clock.now = () => {
      throw clockError;
    };
    const options = { name: 'operation', startMs: T0 };
    assert.equal(await tracer.startActiveSpan(options, () => 42), 42);
    const failure = new Error('application failure');
    await assert.rejects(
      tracer.startActiveSpan(options, () => {
        throw failure;
      }),
      (e) => e === failure,
    );
    assert.deepEqual(errors, [clockError, clockError, clockError]);
  });

  it('runs a function inside a span, ending it either way', async () => {
    const { tracer, sink } = setup();
    assert.equal(
      await tracer.startActiveSpan({ name: 'ok' }, async (span) => span.context.traceId.length),
      32,
    );
    await assert.rejects(
      tracer.startActiveSpan({ name: 'fails' }, () => {
        throw new RangeError('x');
      }),
      RangeError,
    );
    await tracer.flush();
    assert.deepEqual(
      sink.spans.map((s) => [s.name, s.status.code]),
      [
        ['ok', 'unset'],
        ['fails', 'error'],
      ],
    );
  });

  it('continues a remote trace and injects headers', () => {
    const { tracer } = setup();
    const remote = tracer.extract(
      new Headers({ traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' }),
    );
    const span = tracer.startSpan({ name: 'handler', parent: remote! });
    assert.equal(span.context.traceId, '0af7651916cd43dd8448eb211c80319c');
    assert.equal(span.parentSpanId, 'b7ad6b7169203331');
    assert.match(
      tracer.inject(span).traceparent,
      /^00-0af7651916cd43dd8448eb211c80319c-[0-9a-f]{16}-01$/,
    );
    assert.equal(tracer.extract({ TraceParent: 'nonsense' }), undefined);
  });

  it('bounds attributes, events, links and the queue, counting what it drops', async () => {
    const { tracer, sink } = setup({
      limits: {
        maxAttributesPerSpan: 2,
        maxEventsPerSpan: 1,
        maxLinksPerSpan: 1,
        maxQueuedSpans: 3,
        flushAt: 1000,
      },
    });
    const span = tracer.startSpan({ name: 's', attributes: { a: 1, b: 2, c: 3 } });
    span.addEvent('e1').addEvent('e2');
    span
      .addLink({ traceId: newTraceId(), spanId: newSpanId() })
      .addLink({ traceId: newTraceId(), spanId: newSpanId() });
    span.end();
    for (let i = 0; i < 4; i++) tracer.startSpan({ name: `extra${i}` }).end();
    await tracer.flush();
    const batch = sink.batches[0]!;
    assert.equal(batch.spans.length, 3);
    assert.equal(batch.droppedSpans, 2);
    const first = sink.spans.find((s) => s.name === 's');
    assert.equal(first, undefined, 'the oldest span was dropped');
    const kept = new Tracer({
      sinks: [sink],
      limits: { maxAttributesPerSpan: 2, maxEventsPerSpan: 1, maxLinksPerSpan: 1 },
    });
    const bounded = kept.startSpan({ name: 'b', attributes: { a: 1, b: 2, c: 3 } });
    bounded.addEvent('e1').addEvent('e2').end();
    sink.clear();
    await kept.flush();
    assert.deepEqual(sink.spans[0]!.dropped, { attributes: 1, events: 1, links: 0 });
  });

  it('flushes in the background once flushAt spans wait, and guards failing sinks', async () => {
    const errors: unknown[] = [];
    const failing: Sink = { export: async () => Promise.reject(new Error('backend down')) };
    const memory = new MemorySink();
    const tracer = new Tracer({
      sinks: [failing, memory],
      limits: { flushAt: 2 },
      onError: (e) => errors.push(e),
    });
    tracer.startSpan({ name: 'a' }).end();
    tracer.startSpan({ name: 'b' }).end();
    await tracer.flush();
    assert.equal(memory.spans.length, 2);
    assert.match(String(errors[0]), /backend down/);
  });

  it('recovers from a clock failure while collecting a batch without losing its spans', async () => {
    let failed = false;
    const errors: unknown[] = [];
    const sink = new MemorySink();
    const clock = {
      now() {
        if (failed) throw new Error('clock unavailable');
        return T0;
      },
      sleep: async () => {},
    };
    const tracer = new Tracer({ clock, sinks: [sink], onError: (e) => errors.push(e) });
    tracer.startSpan({ name: 'keep' }).end();
    failed = true;
    await tracer.flush();
    assert.equal(errors.length, 1);
    failed = false;
    await tracer.flush();
    assert.deepEqual(
      sink.spans.map((s) => s.name),
      ['keep'],
    );
  });

  it('keeps a cancelled close batch available for a later flush', async () => {
    const { tracer, sink } = setup({ limits: { maxQueuedSpans: 1 } });
    tracer.startSpan({ name: 'old' }).end();
    tracer.startSpan({ name: 'kept' }).end();
    tracer.meter.counter('requests').add(3);
    await tracer.close(AbortSignal.abort());
    assert.equal(sink.batches.length, 0);
    assert.equal(tracer.queued, 1);
    await tracer.flush();
    assert.equal(sink.spans[0]?.name, 'kept');
    assert.equal(sink.metrics[0]?.sum, 3);
    assert.equal(sink.batches[0]?.droppedSpans, 1);
  });

  it('lets a cancelled flush stop waiting and keeps subsequent exports serialized', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const memory = new MemorySink();
    const tracer = new Tracer({
      sinks: [
        {
          async export(batch) {
            entered.resolve();
            await release.promise;
            await memory.export(batch);
          },
        },
      ],
    });
    const active = new AbortController();
    tracer.startSpan({ name: 'first' }).end();
    const first = tracer.flush(active.signal);
    await entered.promise;
    tracer.startSpan({ name: 'second' }).end();
    const waiting = new AbortController();
    const second = tracer.flush(waiting.signal);
    waiting.abort();
    active.abort();
    try {
      const done = Promise.all([first, second]).then(() => true);
      assert.equal(await Promise.race([done, new Promise((r) => setTimeout(r, 0))]), true);
      assert.equal(tracer.queued, 1);
      assert.equal(memory.batches.length, 0);
    } finally {
      release.resolve();
      await tracer.flush();
    }
    assert.deepEqual(
      memory.spans.map((s) => s.name),
      ['first', 'second'],
    );
  });

  it('coalesces background flushes while a sink is busy', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const memory = new MemorySink();
    const tracer = new Tracer({
      sinks: [
        memory,
        {
          export: () => {
            started.resolve();
            return release.promise;
          },
        },
      ],
      limits: { flushAt: 1, maxQueuedSpans: 3 },
    });
    let drains = 0;
    const take = tracer.take.bind(tracer);
    tracer.take = () => {
      drains++;
      return take();
    };
    tracer.startSpan({ name: 'first' }).end();
    await started.promise;
    for (let i = 0; i < 100; i++) tracer.startSpan({ name: String(i) }).end();
    release.resolve();
    await tracer.close();
    assert.deepEqual(
      memory.spans.map((s) => s.name),
      ['first', '97', '98', '99'],
    );
    assert.equal(memory.batches[1]?.droppedSpans, 97);
    assert.ok(drains <= 3, `drained ${drains} times for two batches and close`);
  });

  it('runs application work when the sampler and its error observer throw', async () => {
    const failure = new Error('sampler');
    const errors: unknown[] = [];
    const { tracer, sink } = setup({
      sampler: {
        shouldSample() {
          throw failure;
        },
      },
      onError(error) {
        errors.push(error);
        throw new Error('observer');
      },
    });
    assert.equal(
      await tracer.startActiveSpan({ name: 'work' }, (span) => {
        assert.equal(span.isRecording, false);
        return 42;
      }),
      42,
    );
    await tracer.flush();
    assert.deepEqual(errors, [failure]);
    assert.equal(sink.batches.length, 0);
  });

  it('records nothing for unsampled spans but keeps their context', async () => {
    const { tracer, sink } = setup({ sampler: new NeverSampler() });
    const span = tracer.startSpan({ name: 'x', attributes: { a: 1 } });
    assert.equal(span.isRecording, false);
    assert.match(tracer.inject(span).traceparent, /-00$/);
    span.end();
    await tracer.flush();
    assert.equal(sink.batches.length, 0);
    const noop = new NoopTracer();
    noop.meter.counter('c').add(1);
    noop.meter.counter('c').add(-1);
    assert.deepEqual(noop.take(), { spans: [], metrics: [], droppedSpans: 0, droppedMetrics: 0 });
  });

  it('stops recording after close', async () => {
    const { tracer, sink } = setup();
    tracer.startSpan({ name: 'before' }).end();
    const requests = tracer.meter.counter('requests');
    requests.add(2);
    const closing = tracer[Symbol.asyncDispose]();
    requests.add(3);
    await closing;
    const span = tracer.startSpan({ name: 'after' });
    assert.equal(span.isRecording, false);
    span.end();
    requests.add(5);
    requests.add(-1);
    tracer.meter.histogram('latency').record(10);
    await tracer.flush();
    assert.deepEqual(
      sink.spans.map((s) => s.name),
      ['before'],
    );
    assert.equal(sink.batches.length, 1);
    assert.deepEqual(
      sink.batches[0]?.metrics.map((m) => m.sum),
      [2],
    );
  });
});

describe('RatioSampler', () => {
  it('follows the parent and decides roots deterministically by trace id', () => {
    const sampler = new RatioSampler(0.5);
    assert.equal(sampler.shouldSample(newTraceId(), true), true);
    assert.equal(sampler.shouldSample(newTraceId(), false), false);
    const id = newTraceId();
    assert.equal(
      sampler.shouldSample(id, undefined),
      new RatioSampler(0.5).shouldSample(id, undefined),
    );
    let kept = 0;
    for (let i = 0; i < 4000; i++) if (sampler.shouldSample(newTraceId(), undefined)) kept++;
    assert.ok(kept > 1700 && kept < 2300, `kept ${kept} of 4000`);
    assert.equal(new RatioSampler(0).shouldSample(id, undefined), false);
    assert.equal(new RatioSampler(1).shouldSample(id, undefined), true);
    assert.throws(() => new RatioSampler(1.5), RangeError);
  });
});

describe('Redactor', () => {
  const redactor = new Redactor({ maxChars: 20, denyKeys: ['user.ssn'] });

  it('redacts secret-looking keys but not token counts', () => {
    for (const key of [
      'authorization',
      'http.request.header.cookie',
      'auth_token',
      'client.secret',
      'x-api-key',
      'db.password',
      'USER.SSN',
    ]) {
      assert.equal(redactor.redact(key, 'value'), REDACTED, key);
    }
    for (const key of [
      'gen_ai.usage.input_tokens',
      'gen_ai.request.max_tokens',
      'tokens',
      'route',
    ]) {
      assert.equal(redactor.redact(key, 5), 5, key);
    }
  });

  it('rejects non-boolean settings before they can enable telemetry or content capture', () => {
    for (const setting of ['false', 1, null]) {
      assert.throws(() => new Redactor({ content: setting as never }), TypeError);
      assert.throws(() => new Tracer({ enabled: setting as never }), TypeError);
      assert.throws(
        () =>
          new Meter({
            clock: new ManualClock(),
            redactor,
            maxAttributes: 1,
            maxSeries: 1,
            enabled: setting as never,
          }),
        TypeError,
      );
    }
  });

  it('drops content unless allowed, clips strings, and refuses invalid values', () => {
    assert.equal(redactor.redact('gen_ai.input.messages', '[...]'), undefined);
    assert.equal(new Redactor({ content: true }).redact('gen_ai.input.messages', '[...]'), '[...]');
    assert.equal((redactor.redact('note', 'x'.repeat(100)) as string).length, 20);
    assert.equal(redactor.redact('n', Number.NaN), undefined);
    assert.equal(redactor.redact('mixed', ['a', 1] as never), undefined);
    assert.deepEqual(redactor.redact('list', ['a'.repeat(30)]), [`${'a'.repeat(19)}…`]);
  });
});

describe('Meter', () => {
  it('validates limits when constructing a meter directly', () => {
    const init = {
      clock: new ManualClock(),
      redactor: new Redactor(),
      enabled: true,
      maxSeries: 1,
      maxAttributes: 1,
    };
    assert.throws(() => new Meter({ ...init, maxSeries: NaN }), RangeError);
    assert.throws(() => new Meter({ ...init, maxAttributes: Infinity }), RangeError);
  });

  it('keeps the shared default histogram bounds immutable', () => {
    assert.ok(Object.isFrozen(DEFAULT_BOUNDARIES));
  });

  it('counts own attribute names consistently when grouping measurements', () => {
    const { tracer } = setup({ limits: { maxAttributesPerSpan: 1 } });
    const counter = tracer.meter.counter('requests');
    counter.add(1, { route: 'home', constructor: 'extra' });
    counter.add(2, { route: 'home' });
    counter.add(4, { ['__proto__']: 'label' });
    counter.add(8);
    const metrics = tracer.take().metrics;
    assert.deepEqual(
      metrics.map(({ attributes, sum }) => [attributes, sum]),
      [
        [{ route: 'home' }, 3],
        [{ ['__proto__']: 'label' }, 4],
        [{}, 8],
      ],
    );
  });

  it('drops malformed array attributes while retaining the measurement', () => {
    const { tracer } = setup();
    const counter = tracer.meter.counter('requests');
    counter.add(1, { tags: new Array<string>(2) });
    counter.add(2, { tags: [{ detail: 'invalid' }] as never });
    counter.add(4, { tags: [] });
    const metrics = tracer.take().metrics;
    assert.deepEqual(
      metrics.map(({ attributes, sum }) => [attributes, sum]),
      [
        [{}, 3],
        [{ tags: [] }, 4],
      ],
    );
  });

  it('drops overflowing measurements without changing the existing delta or histogram buckets', () => {
    const { tracer } = setup();
    const histogram = tracer.meter.histogram('sizes', { boundaries: [0] });
    const counter = tracer.meter.counter('count');
    histogram.record(-Number.MAX_VALUE);
    histogram.record(-Number.MAX_VALUE);
    histogram.record(Number.MAX_VALUE);
    counter.add(Number.MAX_VALUE);
    counter.add(Number.MAX_VALUE);
    const batch = tracer.take();
    assert.equal(batch.droppedMetrics, 2);
    const [sizes, count] = batch.metrics;
    assert.equal(sizes?.sum, 0);
    assert.equal(sizes?.count, 2);
    assert.deepEqual(sizes?.buckets?.counts, [1, 1]);
    assert.equal(count?.sum, Number.MAX_VALUE);
    assert.equal(count?.count, 1);
    assert.equal(tracer.take().droppedMetrics, 0);
  });

  it('aggregates counters, up-down counters and histograms per attribute set', () => {
    const { tracer, clock } = setup();
    const requests = tracer.meter.counter('http.requests', { unit: '{request}' });
    const queue = tracer.meter.upDownCounter('queue.size');
    const latency = tracer.meter.histogram('latency', { unit: 'ms', boundaries: [10, 100] });
    requests.add(1, { route: '/a' });
    requests.add(2, { route: '/a' });
    requests.add(1, { route: '/b' });
    requests.add(-1, { route: '/a' });
    queue.add(5);
    queue.add(-3);
    for (const value of [5, 10, 50, 500]) latency.record(value);
    clock.advance(1000);
    const batch = tracer.take();
    const a = batch.metrics.find((m) => m.name === 'http.requests' && m.attributes.route === '/a')!;
    assert.deepEqual([a.count, a.sum, a.unit, a.endMs - a.startMs], [2, 3, '{request}', 1000]);
    assert.equal(batch.metrics.find((m) => m.name === 'queue.size')!.sum, 2);
    const h = batch.metrics.find((m) => m.name === 'latency')!;
    assert.deepEqual(h.buckets, { bounds: [10, 100], counts: [2, 1, 1] });
    assert.deepEqual([h.min, h.max, h.sum], [5, 500, 565]);
    assert.equal(batch.droppedMetrics, 1, 'the negative counter value');
    assert.equal(tracer.take().metrics.length, 0, 'take resets');
  });

  it('bounds instrument registrations across flushes and counts overflow measurements', () => {
    const { tracer } = setup({ limits: { maxMetricInstruments: 1 } });
    tracer.meter.counter('first').add(1);
    tracer.take();
    tracer.meter.histogram('overflow').record(2);
    tracer.meter.upDownCounter('another').add(-1);
    tracer.meter.counter('first').add(3);
    const batch = tracer.take();
    assert.deepEqual(
      batch.metrics.map((metric) => [metric.name, metric.sum]),
      [['first', 3]],
    );
    assert.equal(batch.droppedMetrics, 2);
  });

  it('keeps the first registered instrument when reading options registers another', () => {
    const { tracer } = setup({ limits: { maxMetricInstruments: 1 } });
    const { meter } = tracer;
    meter
      .histogram('latency', {
        get boundaries() {
          meter.counter('requests').add(2);
          return [1];
        },
      })
      .record(1);
    const batch = tracer.take();
    assert.deepEqual(
      batch.metrics.map(({ name, sum }) => [name, sum]),
      [['requests', 2]],
    );
    assert.equal(batch.droppedMetrics, 1);
  });

  it('preserves the instrument kind when an option getter registers the same name', () => {
    const { tracer } = setup();
    const { meter } = tracer;
    assert.throws(
      () =>
        meter.histogram('requests', {
          get unit() {
            meter.counter('requests').add(2);
            return 'ms';
          },
        }),
      /already a counter/,
    );
    assert.equal(tracer.take().metrics[0]?.kind, 'counter');
  });

  it('retains measurements recorded by the clock while a series is being created', () => {
    for (const innerRoute of ['home', 'away']) {
      const clock = new ManualClock();
      const { tracer } = setup({ clock, limits: { maxMetricSeries: 1 } });
      const requests = tracer.meter.counter('requests');
      clock.now = () => {
        clock.now = () => T0;
        requests.add(2, { route: innerRoute });
        return T0;
      };
      requests.add(3, { route: 'home' });
      const batch = tracer.take();
      assert.deepEqual(
        batch.metrics.map(({ attributes, sum }) => [attributes.route, sum]),
        [[innerRoute, innerRoute === 'home' ? 5 : 2]],
      );
      assert.equal(batch.droppedMetrics, innerRoute === 'home' ? 0 : 1);
    }
  });

  it('validates and snapshots bounded instrument options at registration', () => {
    const { tracer } = setup({ limits: { maxHistogramBoundaries: 2, maxMetricMetadataChars: 4 } });
    assert.throws(() => tracer.meter.histogram('time', { boundaries: [1, 2, 3] }), RangeError);
    assert.throws(() => tracer.meter.counter('large', { unit: '12345' }), RangeError);
    assert.throws(() => tracer.meter.upDownCounter('large', { description: '12345' }), RangeError);
    const options = { unit: 'ms', description: 'time', boundaries: [1, 2] };
    const histogram = tracer.meter.histogram('time', options);
    options.unit = 'changed';
    options.description = 'changed';
    options.boundaries.push(3);
    histogram.record(2);
    const record = tracer.take().metrics[0]!;
    assert.deepEqual(
      [record.unit, record.description, record.buckets?.bounds],
      ['ms', 'time', [1, 2]],
    );
  });

  it('bounds series and validates instruments', () => {
    const { tracer } = setup({ limits: { maxMetricSeries: 2 } });
    const c = tracer.meter.counter('c');
    for (const id of ['1', '2', '3']) c.add(1, { id });
    assert.equal(tracer.take().droppedMetrics, 1);
    assert.throws(() => tracer.meter.histogram('c'), /already a counter/);
    assert.throws(() => tracer.meter.counter('bad name!'), /Invalid metric name/);
    assert.throws(() => tracer.meter.histogram('h', { boundaries: [5, 1] }), /ascending/);
  });
});

describe('OTLP', () => {
  it('encodes traces as OTLP/HTTP JSON', () => {
    const encoder = new OtlpEncoder({ 'service.name': 'api' }, { name: 'test', version: '1' });
    const body = encoder.traces(sampleBatch().spans) as never as {
      resourceSpans: {
        resource: { attributes: unknown[] };
        scopeSpans: { scope: unknown; spans: Record<string, unknown>[] }[];
      }[];
    };
    const [resource] = body.resourceSpans;
    assert.deepEqual(resource!.resource.attributes, [
      { key: 'service.name', value: { stringValue: 'api' } },
    ]);
    assert.deepEqual(resource!.scopeSpans[0]!.scope, { name: 'test', version: '1' });
    const [parent, child] = resource!.scopeSpans[0]!.spans;
    assert.equal(parent!.traceId, '0af7651916cd43dd8448eb211c80319c');
    assert.equal(parent!.kind, 1);
    assert.equal(child!.kind, 3);
    assert.equal(parent!.startTimeUnixNano, '1700000000000000000');
    assert.deepEqual(parent!.attributes, [
      { key: 'service.part', value: { stringValue: 'api' } },
      { key: 'retries', value: { intValue: '2' } },
      { key: 'cached', value: { boolValue: true } },
      {
        key: 'tags',
        value: { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } },
      },
    ]);
    assert.deepEqual(parent!.status, { code: 1 });
    assert.deepEqual(child!.status, { code: 2, message: 'failed' });
    assert.equal(child!.parentSpanId, 'b7ad6b7169203331');
  });

  it('encodes metrics with delta temporality and histogram buckets', () => {
    const { tracer } = setup();
    tracer.meter.counter('c').add(2.5);
    tracer.meter.histogram('h', { boundaries: [1] }).record(3);
    const body = new OtlpEncoder({ 'service.name': 'api' }).metrics(
      tracer.take().metrics,
    ) as never as {
      resourceMetrics: { scopeMetrics: { metrics: Record<string, Record<string, unknown>>[] }[] }[];
    };
    const [counter, histogram] = body.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
    assert.equal(counter!.sum!.aggregationTemporality, 1);
    assert.equal(counter!.sum!.isMonotonic, true);
    assert.deepEqual((counter!.sum!.dataPoints as Record<string, unknown>[])[0]!.asDouble, 2.5);
    const point = (histogram!.histogram!.dataPoints as Record<string, unknown>[])[0]!;
    assert.deepEqual(
      [point.count, point.bucketCounts, point.explicitBounds, point.sum],
      ['1', ['0', '1'], [1], 3],
    );
  });

  it('finishes an accepted export while response body cancellation is pending', async () => {
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const sink = new OtlpSink({
      endpoint: 'https://c.example',
      resource: { 'service.name': 'test' },
      metrics: false,
      fetch: async () =>
        new Response(
          new ReadableStream({
            cancel() {
              entered.resolve();
              return release.promise;
            },
          }),
        ),
    });
    const exported = sink.export(sampleBatch());
    await entered.promise;
    try {
      assert.equal(
        await Promise.race([exported.then(() => true), new Promise((r) => setTimeout(r, 0))]),
        true,
      );
    } finally {
      release.resolve();
      await exported;
    }
  });

  it('honors cancellation while a fetch is pending and discards the late response', async () => {
    const response = Promise.withResolvers<Response>();
    const controller = new AbortController();
    const sink = new OtlpSink({
      endpoint: 'https://c.example',
      resource: { 'service.name': 'test' },
      fetch: () => response.promise,
    });
    const outcome = sink.export(sampleBatch(), controller.signal).catch((e) => e);
    const reason = new Error('cancel');
    controller.abort(reason);
    let discarded = false;
    try {
      assert.equal(await Promise.race([outcome, new Promise((r) => setTimeout(r, 0))]), reason);
    } finally {
      response.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              discarded = true;
            },
          }),
        ),
      );
      await outcome;
    }
    assert.equal(discarded, true);
  });

  it('posts to the collector, splitting spans and retrying once', async () => {
    const posts: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
    let fail = 1;
    const sink = new OtlpSink({
      endpoint: 'https://collector.example',
      headers: { 'x-honeycomb-team': 'key' },
      resource: { 'service.name': 'api' },
      maxSpansPerRequest: 1,
      clock: new InstantClock(),
      fetch: (async (url: string, init: RequestInit) => {
        posts.push({
          url,
          body: JSON.parse(String(init.body)),
          headers: new Headers(init.headers),
        });
        return new Response(null, { status: fail-- > 0 ? 503 : 200 });
      }) as typeof fetch,
    });
    await sink.export(sampleBatch());
    assert.deepEqual(
      posts.map((p) => p.url),
      [
        'https://collector.example/v1/traces',
        'https://collector.example/v1/traces',
        'https://collector.example/v1/traces',
        'https://collector.example/v1/metrics',
      ],
    );
    assert.equal(posts[0]!.headers.get('x-honeycomb-team'), 'key');
    assert.equal(posts[0]!.headers.get('content-type'), 'application/json');
  });

  it('throws OtlpExportError without the body, and the tracer guards it', async () => {
    const sink = new OtlpSink({
      tracesEndpoint: 'https://collector.example/t',
      resource: { 'service.name': 'api' },
      retry: false,
      fetch: (async () => new Response('secret echo', { status: 400 })) as unknown as typeof fetch,
    });
    await assert.rejects(sink.export(sampleBatch()), (e: unknown) => {
      assert.ok(e instanceof OtlpExportError);
      assert.equal(e.status, 400);
      assert.doesNotMatch(e.message, /secret echo/);
      return true;
    });
    const network = new OtlpSink({
      tracesEndpoint: 'https://collector.example/t',
      resource: { 'service.name': 'api' },
      clock: new InstantClock(),
      fetch: (async () => {
        throw new TypeError('offline');
      }) as typeof fetch,
    });
    await assert.rejects(
      network.export(sampleBatch()),
      (e: unknown) => e instanceof OtlpExportError && e.status === undefined,
    );
    const errors: unknown[] = [];
    const tracer = new Tracer({ sinks: [network], onError: (e) => errors.push(e) });
    tracer.startSpan({ name: 'x' }).end();
    await tracer.flush();
    assert.equal(errors.length, 1);
  });

  it('validates its options', () => {
    assert.throws(
      () =>
        new OtlpSink({ endpoint: 'http://collector.example', resource: { 'service.name': 'a' } }),
      /HTTPS/,
    );
    assert.doesNotThrow(
      () => new OtlpSink({ endpoint: 'http://localhost:4318', resource: { 'service.name': 'a' } }),
    );
    assert.throws(() => new OtlpSink({ resource: { 'service.name': 'a' } }), /needs an endpoint/);
    assert.throws(
      () => new OtlpSink({ endpoint: 'https://c.example', resource: {} }),
      /service.name/,
    );
    assert.throws(
      () =>
        new OtlpSink({
          endpoint: 'https://c.example',
          resource: { 'service.name': 'a' },
          headers: { x: 'a\nb' },
        }),
      /Invalid header/,
    );
  });

  it('scopes OTLP credentials and appends signal paths before query parameters', async () => {
    const requests: { url: string; headers: Headers }[] = [];
    const sink = otlpSinkFromEnv(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://traces.example/collector/?tenant=one',
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'https://metrics.example/custom',
        OTEL_EXPORTER_OTLP_HEADERS: 'X-Tenant=default,shared=yes',
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-tenant=tracing,trace-key=one',
        OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'metric-key=two',
      },
      'service',
      {
        fetch: async (url, init) => {
          requests.push({ url: String(url), headers: new Headers(init?.headers) });
          return new Response(null);
        },
      },
    )!;
    await sink.export(sampleBatch());
    const [traces, metrics] = requests;
    assert.equal(traces?.url, 'https://traces.example/collector/v1/traces?tenant=one');
    assert.equal(metrics?.url, 'https://metrics.example/custom');
    assert.deepEqual(Object.fromEntries(traces.headers), {
      'content-type': 'application/json',
      shared: 'yes',
      'trace-key': 'one',
      'x-tenant': 'tracing',
    });
    assert.deepEqual(Object.fromEntries(metrics.headers), {
      'content-type': 'application/json',
      shared: 'yes',
      'metric-key': 'two',
      'x-tenant': 'default',
    });
  });

  it('reads configuration from a passed environment object', () => {
    const env = {
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example/',
      OTEL_EXPORTER_OTLP_HEADERS: 'api-key=abc%20def,bad',
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'https://metrics.example/m',
      OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=prod,service.name=ignored',
      OTEL_SERVICE_NAME: 'checkout',
    };
    const sink = otlpSinkFromEnv(env, 'fallback')!;
    assert.equal(sink.tracesUrl, 'https://otel.example/v1/traces');
    assert.equal(sink.metricsUrl, 'https://metrics.example/m');
    assert.deepEqual(otlpResource(env, 'fallback'), {
      'service.name': 'checkout',
      'deployment.environment': 'prod',
    });
    assert.equal(otlpSinkFromEnv({}, 'svc'), undefined);
    assert.equal(
      otlpSinkFromEnv({ ...env, OTEL_TRACES_EXPORTER: 'none' }, 'svc')!.tracesUrl,
      undefined,
    );
    assert.equal(
      otlpSinkFromEnv(
        {
          OTEL_EXPORTER_OTLP_ENDPOINT: 'https://x.example',
          OTEL_TRACES_EXPORTER: 'none',
          OTEL_METRICS_EXPORTER: 'none',
        },
        's',
      ),
      undefined,
    );
  });
});

describe('GenAI', () => {
  async function* events(list: ModelEventLike[], error?: Error): AsyncGenerator<ModelEventLike> {
    for (const e of list) yield e;
    if (error !== undefined) throw error;
  }

  it('traces model calls as chat client spans with usage', async () => {
    const { tracer, sink } = setup();
    const model = {
      id: 'claude-x',
      provider: 'anthropic',
      info: { contextWindow: 1000 },
      stream: (_request: { signal: AbortSignal; maxOutputTokens?: number }) =>
        events([
          { type: 'text' },
          {
            type: 'done',
            message: { stopReason: 'stop', model: 'claude-x-2026' },
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              cachedInputTokens: 80,
              reasoningTokens: 5,
            },
          },
        ]),
    };
    const traced = new TracedModel(model, tracer, { conversationId: 'thread-1' });
    assert.deepEqual(traced.info, { contextWindow: 1000 });
    const seen: string[] = [];
    for await (const e of traced.stream({
      signal: new AbortController().signal,
      maxOutputTokens: 50,
    }))
      seen.push(e.type);
    assert.deepEqual(seen, ['text', 'done']);
    await tracer.flush();
    const span = sink.spans[0]!;
    assert.equal(span.name, 'chat claude-x');
    assert.equal(span.kind, 'client');
    assert.equal(span.attributes[GenAI.REQUEST_MAX_TOKENS], 50);
    assert.equal(span.attributes[GenAI.CONVERSATION_ID], 'thread-1');
    assert.deepEqual(span.attributes[GenAI.RESPONSE_FINISH_REASONS], ['stop']);
    assert.equal(span.attributes[GenAI.CACHE_READ_INPUT_TOKENS], 80);
    assert.equal(span.attributes[GenAI.REASONING_OUTPUT_TOKENS], 5);
    const tokens = sink.metrics.filter((m) => m.name === GenAI.METRIC_TOKEN_USAGE);
    assert.deepEqual(tokens.map((m) => [m.attributes[GenAI.TOKEN_TYPE], m.sum]).sort(), [
      ['input', 100],
      ['output', 20],
    ]);
  });

  async function collect(stream: AsyncIterable<ModelEventLike>): Promise<ModelEventLike[]> {
    const seen: ModelEventLike[] = [];
    for await (const event of stream) seen.push(event);
    return seen;
  }

  it('runs the model under a root span when the parent callback throws', async () => {
    const { tracer, sink } = setup();
    const model = { id: 'm', provider: 'p', stream: () => events([{ type: 'done' }]) };
    const traced = new TracedModel(model, tracer, {
      parent: () => {
        throw new Error('context unavailable');
      },
    });
    assert.deepEqual(await collect(traced.stream(undefined as never)), [{ type: 'done' }]);
    await tracer.flush();
    assert.equal(sink.spans.length, 1);
    assert.equal(sink.spans[0]!.parentSpanId, undefined);
  });

  it('records the latest reported usage once, preferring final usage', async () => {
    for (const final of [undefined, { inputTokens: 17, outputTokens: 4 }]) {
      const { tracer, sink } = setup();
      const latest = { inputTokens: 11, outputTokens: 3 };
      const stream = [
        { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } },
        { type: 'usage', usage: latest },
        { type: 'done', ...(final ? { usage: final } : {}) },
      ];
      const traced = new TracedModel(
        { id: 'm', provider: 'p', stream: () => events(stream) },
        tracer,
      );
      assert.deepEqual(await collect(traced.stream(undefined as never)), stream);
      await tracer.flush();
      const expected = final ?? latest;
      const attrs = sink.spans[0]!.attributes;
      assert.deepEqual(
        [attrs[GenAI.INPUT_TOKENS], attrs[GenAI.OUTPUT_TOKENS]],
        [expected.inputTokens, expected.outputTokens],
      );
      const tokens = sink.metrics.filter((m) => m.name === GenAI.METRIC_TOKEN_USAGE);
      assert.deepEqual(tokens.map((m) => [m.attributes[GenAI.TOKEN_TYPE], m.count, m.sum]).sort(), [
        ['input', 1, expected.inputTokens],
        ['output', 1, expected.outputTokens],
      ]);
    }
  });

  it('validates the open tool span limit and accepts zero', () => {
    const { tracer } = setup();
    for (const limit of [NaN, Infinity, -1, 1.5])
      assert.throws(() => new AgentTracer(tracer, { maxOpenTools: limit }), RangeError);
    const agent = new AgentTracer(tracer, { maxOpenTools: 0 });
    agent.onEvent({ type: 'tool_start', name: 'lookup', callId: 'a' });
    agent.onEvent({ type: 'end', reason: 'complete' });
    assert.deepEqual(
      tracer.take().spans.map((span) => span.name),
      ['invoke_agent agent'],
    );
  });

  it('preserves an original failure whose error name cannot be read', async () => {
    const { tracer, sink } = setup();
    const failure = Object.defineProperty(new Error(), 'name', {
      get() {
        throw new Error('unavailable');
      },
    });
    const traced = new TracedModel(
      { id: 'm', provider: 'p', stream: () => events([], failure) },
      tracer,
    );
    await assert.rejects(traced.stream(undefined as never).next(), (e) => e === failure);
    await tracer.flush();
    assert.equal(sink.spans[0]?.attributes['error.type'], 'Error');
    assert.equal(sink.spans[0]?.status.code, 'error');
  });

  for (const phase of ['start', 'event', 'end'] as const) {
    it(`delivers model output when telemetry fails at ${phase}`, async () => {
      let unavailable = false;
      const clock = new ManualClock();
      const { tracer } = setup({
        clock: {
          now: () => {
            if (unavailable) throw new Error('clock unavailable');
            return clock.now();
          },
          sleep: (ms, signal) => clock.sleep(ms, signal),
        },
      });
      const event: ModelEventLike = {
        type: 'done',
        get usage() {
          if (phase === 'event') throw new Error('usage unavailable');
          return { inputTokens: 5, outputTokens: 1 };
        },
      };
      const traced = new TracedModel(
        {
          id: 'm',
          provider: 'p',
          async *stream() {
            yield event;
            unavailable = phase === 'end';
          },
        },
        tracer,
      );
      unavailable = phase === 'start';
      const stream = traced.stream(undefined as never);
      assert.equal((await stream.next()).value, event);
      assert.equal((await stream.next()).done, true);
    });
  }

  it('keeps instance-supplied error names out of spans and metrics', async () => {
    const { tracer, sink } = setup();
    const failure = new TypeError();
    failure.name = 'private-fixture-label';
    const traced = new TracedModel(
      { id: 'm', provider: 'p', stream: () => events([], failure) },
      tracer,
    );
    await assert.rejects(traced.stream(undefined as never).next(), (error) => error === failure);
    await tracer.flush();
    assert.equal(sink.spans[0]?.attributes['error.type'], 'TypeError');
    assert.doesNotMatch(JSON.stringify([sink.spans, sink.metrics]), /private-fixture-label/);
  });

  it('marks failed model calls by error type and rethrows', async () => {
    const { tracer, sink } = setup();
    const model = {
      id: 'm',
      provider: 'p',
      stream: () => events([], new RangeError('provider said something secret')),
    };
    await assert.rejects(async () => {
      for await (const _ of new TracedModel(model, tracer).stream(undefined as never)) {
        // nothing
      }
    }, RangeError);
    await tracer.flush();
    assert.equal(sink.spans[0]!.status.code, 'error');
    assert.equal(sink.spans[0]!.attributes['error.type'], 'RangeError');
    const duration = sink.metrics.find((m) => m.name === GenAI.METRIC_OPERATION_DURATION)!;
    assert.equal(duration.attributes['error.type'], 'RangeError');
  });

  it('turns agent events into run, turn and tool spans', async () => {
    const { tracer, sink } = setup();
    const agent = new AgentTracer(tracer, { agentName: 'coder', conversationId: 't-1' });
    agent.onEvent({ type: 'turn_start', turn: 1 });
    agent.onEvent({ type: 'tool_start', callId: 'c1', name: 'read', input: { path: 'a' } });
    agent.onEvent({ type: 'tool_start', callId: 'c2', name: 'write', input: {} });
    agent.onEvent({ type: 'tool_end', callId: 'c1', name: 'read', isError: false, blocked: false });
    agent.onEvent({
      type: 'tool_end',
      callId: 'c2',
      name: 'write',
      isError: true,
      blocked: true,
      decisionId: 'd-9',
    });
    agent.onEvent({
      type: 'usage',
      turn: 1,
      usage: { inputTokens: 10, cachedInputTokens: 6, outputTokens: 4 },
    });
    agent.onEvent({ type: 'turn_end', turn: 1 });
    agent.onEvent({ type: 'text' });
    agent.onEvent({ type: 'end', reason: 'complete' });
    await tracer.flush();
    const byName = new Map(sink.spans.map((s) => [s.name, s]));
    const run = byName.get('invoke_agent coder')!;
    const turn = byName.get('turn 1')!;
    const write = byName.get('execute_tool write')!;
    assert.equal(turn.parentSpanId, run.spanId);
    assert.equal(byName.get('execute_tool read')!.parentSpanId, turn.spanId);
    assert.equal(write.status.code, 'error');
    assert.equal(write.attributes['policy.decision_id'], 'd-9');
    assert.equal(
      write.attributes[GenAI.TOOL_CALL_ARGUMENTS],
      undefined,
      'content is off by default',
    );
    assert.equal(turn.attributes[GenAI.INPUT_TOKENS], 10);
    assert.equal(run.attributes['agent.cache_read_ratio'], 0.6);
    assert.deepEqual(
      [run.status.code, run.attributes['agent.end_reason'], run.attributes[GenAI.OUTPUT_TOKENS]],
      ['ok', 'complete', 4],
    );
    assert.equal(agent.span, undefined, 'reset after end');
  });

  it('closes open tool spans when a run stops', async () => {
    const { tracer, sink } = setup();
    const agent = new AgentTracer(tracer);
    agent.onEvent({ type: 'turn_start', turn: 1 });
    agent.onEvent({ type: 'tool_start', callId: 'c', name: 'slow' });
    agent.onEvent({ type: 'end', reason: 'stopped' });
    await tracer.flush();
    assert.equal(sink.spans.find((s) => s.name === 'execute_tool slow')!.status.code, 'error');
    assert.equal(sink.spans.find((s) => s.name === 'invoke_agent agent')!.status.code, 'error');
  });

  it('maps usage field names to GenAI attributes', () => {
    assert.deepEqual(
      usageAttributes({
        inputTokens: 1,
        outputTokens: 2,
        cacheWriteTokens: 3,
        cacheWriteLongTokens: 4,
      }),
      {
        [GenAI.INPUT_TOKENS]: 1,
        [GenAI.OUTPUT_TOKENS]: 2,
        [GenAI.CACHE_CREATION_INPUT_TOKENS]: 7,
      },
    );
  });
});

describe('sinks', () => {
  it('ConsoleSink prints a span tree, and TeeSink reaches every sink before rethrowing', async () => {
    const lines: string[] = [];
    await new ConsoleSink((line) => lines.push(line)).export(sampleBatch());
    assert.match(
      lines[0]!,
      /^parent 250ms .*\n {2}child 190ms ERROR\nmetric requests count=3 sum=3 route=\//,
    );
    const memory = new MemorySink();
    const tee = new TeeSink([
      { export: async () => Promise.reject(new Error('one failed')) },
      memory,
    ]);
    await assert.rejects(tee.export(sampleBatch()), /one failed/);
    assert.equal(memory.batches.length, 1);
  });

  it('delivers to sibling sinks when an exporter throws before returning a promise', async () => {
    const memory = new MemorySink();
    const failure = new Error('offline');
    const tee = new TeeSink([
      {
        export() {
          throw failure;
        },
      },
      memory,
    ]);
    await assert.rejects(tee.export(sampleBatch()), (e) => e === failure);
    assert.equal(memory.batches.length, 1);
  });

  it('isolates sibling exports and caller-owned records when a sink edits a batch then fails', async () => {
    const failure = new Error('offline');
    const editingSink: Sink = {
      async export(batch) {
        batch.spans[0]!.attributes.route = 'changed';
        throw failure;
      },
    };
    const memory = new MemorySink();
    const tee = new TeeSink([editingSink, memory]);
    const batch = sampleBatch();
    const original = structuredClone(batch);
    await assert.rejects(tee.export(batch), (error) => error === failure);
    assert.deepEqual(batch, original);
    assert.deepEqual(memory.batches[0], original);

    memory.clear();
    const tracer = new Tracer({ sinks: [editingSink, memory] });
    tracer.startSpan({ name: 'read', attributes: { route: 'original' } }).end();
    await tracer.flush();
    assert.equal(memory.spans[0]?.attributes.route, 'original');
  });

  it('waits for an asynchronous console writer before finishing export', async () => {
    const written = Promise.withResolvers<void>();
    const sink = new ConsoleSink(() => written.promise);
    const outcome = sink.export(sampleBatch());
    const failure = new Error('write failed');
    void written.promise.catch(() => {});
    written.reject(failure);
    await assert.rejects(outcome, (error) => error === failure);
  });

  it('keeps memory sink history independent of caller-owned batches and returned records', async () => {
    const sink = new MemorySink();
    const batch = sampleBatch();
    await sink.export(batch);
    Object.assign(batch.spans[0]!.attributes, { retries: 9 });
    assert.equal(sink.spans[0]?.attributes.retries, 2);
    Object.assign(sink.spans[0]!.attributes, { retries: 8 });
    Object.assign(sink.metrics[0]!, { sum: 10 });
    Object.assign(sink.batches, { length: 0 });
    assert.equal(sink.spans[0]?.attributes.retries, 2);
    assert.equal(sink.metrics[0]?.sum, 3);
  });

  it('renders each span under its parent in the same trace when span IDs coincide', () => {
    const batch = sampleBatch();
    const [parent, child] = batch.spans;
    const other = { ...parent!, name: 'other', traceId: 'a'.repeat(32) };
    const rendered = new TraceRenderer().render({
      ...batch,
      spans: [parent!, child!, other],
      metrics: [],
    });
    assert.deepEqual(
      rendered.split('\n').map((line) => line.trim().split(' ')[0]),
      ['parent', 'child', 'other'],
    );
  });

  it('renders spans beyond the indentation cap', () => {
    const batch = sampleBatch();
    const spans = Array.from({ length: 70 }, (_, i) => ({
      ...batch.spans[0]!,
      name: `depth-${i}`,
      spanId: (i + 1).toString(16).padStart(16, '0'),
      ...(i === 0 ? {} : { parentSpanId: i.toString(16).padStart(16, '0') }),
    }));
    const lines = new TraceRenderer().render({ ...batch, spans, metrics: [] }).split('\n');
    assert.equal(lines.length, spans.length);
    assert.ok(lines.at(-1)?.startsWith(`${' '.repeat(128)}depth-69 `));
  });

  it('TraceRenderer reports drops', () => {
    assert.equal(
      new TraceRenderer().render({ spans: [], metrics: [], droppedSpans: 2, droppedMetrics: 1 }),
      'dropped 2 span(s)\ndropped 1 measurement(s)',
    );
  });
});

describe('sink conformance', () => {
  const suites: Record<string, () => Sink> = {
    MemorySink: () => new MemorySink(),
    ConsoleSink: () => new ConsoleSink(() => undefined),
    TeeSink: () => new TeeSink([new MemorySink()]),
    OtlpSink: () =>
      new OtlpSink({
        endpoint: 'https://c.example',
        resource: { 'service.name': 'a' },
        fetch: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
      }),
  };
  for (const [name, create] of Object.entries(suites)) {
    for (const check of sinkConformance(create)) it(`${name}: ${check.name}`, () => check.run());
  }
});

it('keeps the shared attribute name used for tool argument redaction immutable', () => {
  assert.equal(Reflect.set(GenAI, 'TOOL_CALL_ARGUMENTS', GenAI.TOOL_CALL_ARGUMENTS), false);
});

it('keeps the GenAI histogram boundaries immutable across tracers', () => {
  for (const boundaries of [TOKEN_BOUNDARIES, DURATION_BOUNDARIES])
    assert.equal(Reflect.set(boundaries, '0', boundaries[0]), false);
});
