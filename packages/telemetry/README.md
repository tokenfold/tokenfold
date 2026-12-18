# @tokenfold/telemetry

Spans, metrics and sinks for tracing AI agents, with OTLP/HTTP JSON export and the OpenTelemetry
GenAI conventions, without the OpenTelemetry SDK. Runs unchanged on Node 24+, Deno, Bun,
Cloudflare Workers and browsers. No dependencies besides `@tokenfold/util`.

```sh
pnpm add @tokenfold/telemetry
```

```ts
import { Tracer } from '@tokenfold/telemetry';
import { otlpSinkFromEnv } from '@tokenfold/telemetry/otlp';

const tracer = new Tracer({ sinks: [otlpSinkFromEnv(env, 'my-agent')!] });

await tracer.startActiveSpan({ name: 'handle request', kind: 'server' }, async (span) => {
  span.setAttribute('route', '/chat');
  const child = tracer.startSpan({ name: 'load profile', parent: span });
  child.end();
});

ctx.waitUntil(tracer.flush()); // or await it
```

## Tracing

`Tracer.startSpan({ name, kind, attributes, links, parent })` starts a span. There is no implicit
"current span": pass `parent` (a span or a remote context) explicitly, which works the same on every
runtime. `startActiveSpan` runs a function inside a span, ends it when the function settles, and
marks it failed when it throws.

`span.recordError(error)` records the built-in error class, using `Error` for other Error instances and `typeof` for other thrown values, without reading instance-supplied names or messages.

`tracer.extract(headers)` reads W3C `traceparent` and `tracestate`. `tracer.inject(span)` writes
them, so traces cross services. Malformed headers are ignored rather than trusted.

## Metrics

```ts
const requests = tracer.meter.counter('http.requests', { unit: '{request}' });
const latency = tracer.meter.histogram('http.duration', { unit: 'ms', boundaries: [10, 50, 100, 500] });
requests.add(1, { route: '/chat' });
latency.record(42, { route: '/chat' });
```

Measurements are aggregated per attribute set between flushes and exported with delta temporality.
A measurement that would overflow the series sum counts toward `droppedMetrics` and leaves
the previous aggregate intact.
A meter retains up to `limits.maxMetricInstruments` distinct instrument names (default 1,000) across
flushes. Measurements for additional names count toward `droppedMetrics`. At registration,
histograms allow up to `limits.maxHistogramBoundaries` boundaries (default 128), and each unit and
description allows up to `limits.maxMetricMetadataChars` characters (default 4,096).
A counter refuses negative values.

## Safe by default

| Concern | What happens |
|---|---|
| Secrets | Values under `authorization`, `cookie`, `dsn`, and keys ending in `token`, `secret`, `password`, `api_key`, `secret_key`, `access_key`, `signing_key`, `connection_string` or `auth` become `[redacted]`. Usage counts such as `gen_ai.usage.input_tokens` are kept. Add keys with `new Redactor({ denyKeys })` |
| URLs and credentials | `url.full`, `http.url` and `http.target` lose their query string and fragment, and `url.query` is redacted. Every string, event name and status message loses `user:password@` in URLs and `Bearer` or `Basic` credentials |
| Content | Message and tool-argument attributes (`gen_ai.input.messages` and the like) are dropped unless `new Redactor({ content: true })` |
| Size | Strings are clipped (4,096 characters), arrays shortened (128), attributes per span (128), events (128) and links (32) capped, and the drop counts recorded |
| Memory | At most 10,000 finished spans wait for a flush; the oldest are dropped and counted. At most 1,000 metric series. A background flush starts at 512 waiting spans |
| Failures | Sink and sampler failures go to `onError`. If sampling throws, the span is unsampled and the application callback still runs. Each sink export is bounded by `exportTimeoutMs` (30 s, timed by the tracer's clock) |

## Sampling

`RatioSampler(0.1)` keeps a tenth of traces. It follows the parent's decision, so a trace is never
half recorded, and decides a root span from its trace id, so every service at the same ratio keeps
the same traces. Unsampled spans record nothing but still propagate their context. `NoopTracer`
records nothing at all.

## Sinks

If `flush(signal)` is cancelled before dispatch, spans, metrics and drop counts stay queued.
After dispatch, cancellation releases the caller and signals the sinks. Later batches wait for
those sinks to settle. An interrupted batch may already have reached a backend, so the tracer
does not replay it. `close(signal)` stops new recording. Call `flush()` again to send anything
still queued after a cancelled close.

| Sink | Sends to |
|---|---|
| `OtlpSink` (`/otlp`) | An OpenTelemetry collector or backend, as OTLP/HTTP JSON |
| `MemorySink` | Memory, for tests |
| `ConsoleSink` | A readable span tree, one line per span |
| `TeeSink` | Several sinks at once, such as two backends |

`OtlpSink` splits large batches by span count (`maxSpansPerRequest`, 512) and by size
(`maxRequestBytes`, 4 MiB), times out each request (10 s), and retries once after a network error,
429 or 5xx. It never follows a redirect, so credential headers stay with the configured host. A
span or metric too large for one request is dropped. Failures are thrown as `OtlpExportError`
with the status and a `reason` (`http`, `network`, `redirect` or `too_large`), never the response
body, after the rest of the batch is sent. Records whose times are not finite are left out. `otlpSinkFromEnv(env, service)` reads the standard `OTEL_EXPORTER_OTLP_*`,
`OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES` and `OTEL_*_EXPORTER=none` variables from the object
you pass, because this package never reads the environment itself.

## AI agents (`/genai`)

```ts
import { AgentTracer, TracedModel } from '@tokenfold/telemetry/genai';

const agentTracer = new AgentTracer(tracer, { agentName: 'coder', conversationId: threadId });
const model = new TracedModel(claude, tracer, { parent: () => agentTracer.span });
const agent = new Agent({ model, tools, limits, observers: [agentTracer] });
```

`TracedModel` wraps any model shaped like a `@tokenfold/ai` `Model`, and times calls with the
tracer's clock. Every call becomes a
`chat {model}` client span with GenAI attributes (provider, request model, finish reasons, input,
output, cached and reasoning tokens), plus the `gen_ai.client.token.usage` and
`gen_ai.client.operation.duration` metrics.

`AgentTracer` is an agent observer. It produces an `invoke_agent {name}` span per run, `turn {n}`
below it, and `execute_tool {tool}` below each turn, with blocked calls and policy decision ids on
the tool spans. Use one per run at a time; it resets after each run ends.

Neither imports `@tokenfold/ai` or `@tokenfold/agent`. They work on any object with the right shape.

## Testing

`@tokenfold/telemetry/testing` provides `sinkConformance(create)` (failures throw `TokenfoldError`
with code `conformance_failed`), the checks every `Sink`
should pass, plus `sampleBatch()` and `TraceRenderer`.

A tracer or tee accepts up to 64 sinks by default. Set `limits.maxSinks` on the tracer or pass `{ maxSinks }` as the second argument to `TeeSink` to change the limit.

Closing or disposing a `MemorySink` clears its saved batches. Later exports reject with code `closed`. `ConsoleSink` and `TeeSink` stop waiting for an export when its signal aborts.

`startActiveSpan(options, fn, signal?)` passes the signal to `fn(span, signal)`. Cancellation ends the span and rejects with the abort reason.

Conformance cases from `/testing` accept `run(signal?, timeoutMs?)` with a 5,000 ms default deadline per case.

`AgentTracer` sums cache reads across usage events. The run attribute `agent.cache_read_ratio`
is cached input tokens divided by all input tokens, omitted when total input is zero.
Providers without cache counts contribute zero reported reads.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/telemetry` | `Tracer`, metrics, samplers, `Redactor`, sinks |
| `@tokenfold/telemetry/otlp` | `OtlpSink`, `otlpSinkFromEnv` |
| `@tokenfold/telemetry/genai` | `AgentTracer`, `TracedModel` |
| `@tokenfold/telemetry/testing` | `TraceRenderer`, `sampleBatch`, `sinkConformance` |

## Related

- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
