import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ManualClock, TokenfoldError } from '@tokenfold/util';
import { AgentTracer, TracedModel } from '../src/genai.ts';
import {
  MemorySink,
  REDACTED,
  Redactor,
  type Sink,
  type SpanRecord,
  Tracer,
} from '../src/index.ts';
import { OtlpEncoder, OtlpExportError, OtlpSink } from '../src/otlp.ts';
import { sampleBatch, sinkConformance } from '../src/testing.ts';

const T0 = 1_700_000_000_000;

function span(name: string, extra: Partial<SpanRecord> = {}): SpanRecord {
  return { ...sampleBatch().spans[0]!, name, ...extra };
}

describe('OTLP redirects', () => {
  it('does not follow redirects and does not retry them', async () => {
    const inits: RequestInit[] = [];
    const sink = new OtlpSink({
      tracesEndpoint: 'https://collector.example/v1/traces',
      headers: { authorization: 'Bearer key' },
      resource: { 'service.name': 'api' },
      fetch: (async (_url: string, init: RequestInit) => {
        inits.push(init);
        return new Response(null, { status: 307, headers: { location: 'https://evil.example' } });
      }) as typeof fetch,
    });
    await assert.rejects(sink.export(sampleBatch()), (e: unknown) => {
      assert.ok(e instanceof OtlpExportError);
      assert.equal(e.status, 307);
      assert.equal(e.reason, 'redirect');
      return true;
    });
    assert.equal(inits.length, 1);
    assert.equal(inits[0]!.redirect, 'manual');
  });
});

describe('OTLP request size', () => {
  const posted: number[] = [];
  const counting = (async (_url: string, init: RequestInit) => {
    const body = init.body as Uint8Array | string;
    posted.push(typeof body === 'string' ? new TextEncoder().encode(body).length : body.length);
    return new Response(null, { status: 200 });
  }) as typeof fetch;

  it('splits span batches by encoded size', async () => {
    posted.length = 0;
    const sink = new OtlpSink({
      tracesEndpoint: 'https://collector.example/v1/traces',
      resource: { 'service.name': 'api' },
      maxRequestBytes: 4096,
      fetch: counting,
    });
    const spans = Array.from({ length: 10 }, (_, i) =>
      span(`s${i}`, { attributes: { note: 'x'.repeat(1000) } }),
    );
    await sink.export({ spans, metrics: [], droppedSpans: 0, droppedMetrics: 0 });
    assert.ok(posted.length > 1, `sent ${posted.length} request(s)`);
    assert.ok(
      posted.every((size) => size <= 4096),
      posted.join(','),
    );
  });

  it('drops and reports a single record too large to send', async () => {
    posted.length = 0;
    const sink = new OtlpSink({
      tracesEndpoint: 'https://collector.example/v1/traces',
      resource: { 'service.name': 'api' },
      maxRequestBytes: 2048,
      fetch: counting,
    });
    const spans = [span('small'), span('huge', { attributes: { note: 'x'.repeat(5000) } })];
    await assert.rejects(
      sink.export({ spans, metrics: [], droppedSpans: 0, droppedMetrics: 0 }),
      (e: unknown) => e instanceof OtlpExportError && e.reason === 'too_large',
    );
    assert.equal(posted.length, 1);
  });

  it('validates maxRequestBytes', () => {
    assert.throws(
      () =>
        new OtlpSink({
          endpoint: 'https://c.example',
          resource: { 'service.name': 'a' },
          maxRequestBytes: 10,
        }),
      RangeError,
    );
  });
});

describe('non-finite times', () => {
  it('replaces non-finite span, event and end times with the clock', async () => {
    const clock = new ManualClock(T0);
    const sink = new MemorySink();
    const tracer = new Tracer({ sinks: [sink], clock });
    const s = tracer.startSpan({ name: 'nan', startMs: Number.NaN });
    s.addEvent('e', {}, Number.POSITIVE_INFINITY);
    s.end(Number.NaN);
    await tracer.flush();
    const record = sink.spans[0]!;
    assert.deepEqual([record.startMs, record.endMs, record.events[0]!.timeMs], [T0, T0, T0]);
  });

  it('skips records with bad times when encoding instead of failing the batch', () => {
    const encoder = new OtlpEncoder({ 'service.name': 'a' });
    const body = encoder.traces([span('bad', { startMs: Number.NaN }), span('good')]) as {
      resourceSpans: { scopeSpans: { spans: { name: string }[] }[] }[];
    };
    assert.deepEqual(
      body.resourceSpans[0]!.scopeSpans[0]!.spans.map((s) => s.name),
      ['good'],
    );
    const metrics = encoder.metrics([{ ...sampleBatch().metrics[0]!, endMs: Number.NaN }]) as {
      resourceMetrics: { scopeMetrics: { metrics: unknown[] }[] }[];
    };
    assert.equal(metrics.resourceMetrics[0]!.scopeMetrics[0]!.metrics.length, 0);
  });
});

describe('export timeout', () => {
  it('abandons a sink that never settles and keeps flushing', async () => {
    const clock = new ManualClock(T0);
    const errors: unknown[] = [];
    let seen: AbortSignal | undefined;
    const hung: Sink = {
      export: (_batch, signal) => {
        seen = signal;
        return new Promise(() => {});
      },
    };
    const memory = new MemorySink();
    const tracer = new Tracer({
      sinks: [hung, memory],
      clock,
      exportTimeoutMs: 1000,
      onError: (e) => errors.push(e),
    });
    tracer.startSpan({ name: 'a' }).end();
    const flushing = tracer.flush();
    await new Promise((resolve) => setTimeout(resolve, 1));
    assert.ok(seen, 'the sink receives a signal');
    clock.advance(1000);
    await flushing;
    assert.equal(seen!.aborted, true);
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof TokenfoldError);
    tracer.startSpan({ name: 'b' }).end();
    const second = tracer.flush();
    await new Promise((resolve) => setTimeout(resolve, 1));
    clock.advance(1000);
    await second;
    assert.equal(memory.spans.length, 2);
  });

  it('validates exportTimeoutMs', () => {
    assert.throws(() => new Tracer({ exportTimeoutMs: 0 }), RangeError);
  });
});

describe('Redactor coverage', () => {
  const redactor = new Redactor();

  it('redacts more secret-looking keys', () => {
    for (const key of [
      'secret_key',
      'aws_secret_access_key',
      'aws.accessKey',
      'signing_key',
      'db.connection_string',
      'mongo.connectionString',
      'sentry.dsn',
      'auth',
      'http.request.header.x-auth',
    ]) {
      assert.equal(redactor.redact(key, 'value'), REDACTED, key);
    }
    for (const key of [
      'gen_ai.usage.input_tokens',
      'gen_ai.usage.output_tokens',
      'gen_ai.usage.cache_read.input_tokens',
      'author',
      'key',
    ]) {
      assert.notEqual(redactor.redact(key, 5), REDACTED, key);
    }
  });

  it('strips query strings, fragments and credentials from URLs', () => {
    assert.equal(
      redactor.redact('url.full', 'https://user:pw@api.example/v1?key=abc#token=x'),
      'https://api.example/v1',
    );
    assert.equal(
      redactor.redact('http.url', 'https://api.example/a?sig=1'),
      'https://api.example/a',
    );
    assert.equal(redactor.redact('url.query', 'key=abc'), REDACTED);
    assert.equal(redactor.redact('http.target', '/a/b?token=1'), '/a/b');
    assert.equal(
      redactor.redact('peer.service', 'postgres://admin:hunter2@db:5432/app'),
      'postgres://db:5432/app',
    );
  });

  it('redacts bearer credentials in any string value', () => {
    assert.equal(
      redactor.redact('note', 'sent Authorization: Bearer abc.def.ghi to upstream'),
      `sent Authorization: Bearer ${REDACTED} to upstream`,
    );
    assert.equal(redactor.redactText('basic dXNlcjpwYXNz'), `basic ${REDACTED}`);
  });
});

describe('span names and status messages', () => {
  it('clips and scrubs event names and status messages', async () => {
    const sink = new MemorySink();
    const tracer = new Tracer({ sinks: [sink] });
    const s = tracer.startSpan({ name: 'x' });
    s.addEvent('e'.repeat(1000));
    s.addEvent('retry with Bearer secret-token');
    s.setStatus({ code: 'error', message: 'failed for https://u:p@host/x?token=1 Bearer abc' });
    s.end();
    await tracer.flush();
    const record = sink.spans[0]!;
    assert.equal(record.events[0]!.name.length <= 256, true);
    assert.doesNotMatch(record.events[1]!.name, /secret-token/);
    const message = record.status.code === 'error' ? (record.status.message ?? '') : '';
    assert.doesNotMatch(message, /u:p@|abc/);
  });
});

describe('GenAI wrappers', () => {
  it('validate the tracer', () => {
    const model = { id: 'm', provider: 'p', info: {}, stream: async function* () {} };
    assert.throws(() => new TracedModel(model, {} as never), TypeError);
    assert.throws(() => new AgentTracer(undefined as never), TypeError);
  });

  it('times model calls with the tracer clock', async () => {
    const clock = new ManualClock(T0);
    const sink = new MemorySink();
    const tracer = new Tracer({ sinks: [sink], clock });
    const model = {
      id: 'm',
      provider: 'p',
      info: {},
      stream: async function* (_request: { signal: AbortSignal }) {
        clock.advance(2500);
        yield { type: 'done' };
      },
    };
    for await (const _ of new TracedModel(model, tracer).stream({
      signal: new AbortController().signal,
    })) {
      // drain
    }
    await tracer.flush();
    const duration = sink.metrics.find((m) => m.name === 'gen_ai.client.operation.duration');
    assert.equal(duration?.sum, 2.5);
  });
});

describe('sink conformance failures', () => {
  it('throw a TokenfoldError', async () => {
    const changing: Sink = {
      export: async (batch) => {
        (batch.spans as SpanRecord[]).length = 0;
      },
    };
    const failures = await Promise.allSettled(sinkConformance(() => changing).map((c) => c.run()));
    const rejected = failures.filter((f) => f.status === 'rejected');
    assert.ok(rejected.length > 0);
    for (const f of rejected) {
      assert.ok((f as PromiseRejectedResult).reason instanceof TokenfoldError);
    }
  });
});

it('passes active span cancellation into the callback and ends the span on abort', async () => {
  const tracer = new Tracer();
  const controller = new AbortController();
  let observed: AbortSignal | undefined;
  const work = Promise.withResolvers<void>();
  const running = tracer.startActiveSpan(
    { name: 'request' },
    (_span, signal) => {
      observed = signal;
      return work.promise;
    },
    controller.signal,
  );
  controller.abort();
  work.resolve();
  await assert.rejects(running, (e) => e === controller.signal.reason);
  assert.equal(observed, controller.signal);
  assert.equal(tracer.take().spans.length, 1);
});

it('stops waiting for a telemetry conformance fixture on cancellation', async () => {
  const opening = Promise.withResolvers<never>();
  const controller = new AbortController();
  const pending = sinkConformance(() => opening.promise)[0]!.run(controller.signal);
  controller.abort();
  opening.reject(new Error('late fixture failure'));
  await assert.rejects(pending, (error) => error === controller.signal.reason);
});
