import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Clock, type JsonObject, ManualClock } from '@tokenfold/util';
import {
  type AssistantMessage,
  AuthenticationError,
  ContextOverflowError,
  complete,
  cost,
  FallbackModel,
  forModel,
  type Message,
  type Model,
  type ModelEvent,
  ModelTimeoutError,
  ProviderError,
  parseMessage,
  parseRetryAfter,
  parseToolArguments,
  RateLimitError,
  REASONING_LEVELS,
  RetryingModel,
  TimeoutModel,
  userMessage,
} from '../src/index.ts';
import { CloudflareAiModel, gatewayHeaders } from '../src/providers/cloudflare.ts';
import { ChatCompletionsModel, OpenAIChatModel } from '../src/providers/openai.ts';
import { SseDecoder } from '../src/sse.ts';
import { modelConformance, ScriptedModel, textReply, toolCallReply } from '../src/testing.ts';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const encoder = new TextEncoder();

/** A ReadableStream that delivers `chunks` as separate reads. */
function bodyOf(chunks: readonly string[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[i++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(encoder.encode(chunk));
    },
  });
}

/** SSE data lines for each JSON chunk, then `[DONE]`. */
function sse(chunks: readonly unknown[], done = true): string {
  return (
    chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '')
  );
}

/** Splits text into pieces of `size` characters, to cross every boundary. */
function pieces(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

interface Sent {
  url: string;
  headers: Headers;
  body: JsonObject;
}

function fakeFetch(respond: (sent: Sent) => Response): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const request: Sent = {
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as JsonObject,
    };
    sent.push(request);
    return respond(request);
  }) as typeof fetch;
  return { fetch: fn, sent };
}

function streamResponse(text: string, chunkSize = 7): Response {
  return new Response(bodyOf(pieces(text, chunkSize)), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function collect(stream: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const signal = (): AbortSignal => new AbortController().signal;

const helloStream = sse([
  { choices: [{ delta: { content: 'Hel' } }] },
  { choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
]);

describe('SseDecoder', () => {
  it('decodes events across chunk, UTF-8 and CRLF boundaries', async () => {
    const text =
      ': keep-alive\r\nevent: delta\r\nid: 7\r\ndata: héllo\r\ndata: wörld\r\n\r\ndata: second\n\n';
    const bytes = encoder.encode(text);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 3) chunks.push(bytes.slice(i, i + 3));
    let n = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        const chunk = chunks[n++];
        if (chunk === undefined) c.close();
        else c.enqueue(chunk);
      },
    });
    let keepAlives = 0;
    const decoder = new SseDecoder({ onActivity: (a) => void (a.keepAlive && keepAlives++) });
    const events = [];
    for await (const event of decoder.decode(body)) events.push(event);
    assert.deepEqual(events, [
      { data: 'héllo\nwörld', event: 'delta', id: '7' },
      { data: 'second', id: '7' },
    ]);
    assert.equal(keepAlives, 1);
  });

  it('accepts multiple bounded events in one chunk and across split CRLF', async () => {
    const decoder = new SseDecoder({ maxEventBytes: 8 });
    const events = [];
    for await (const event of decoder.decode(
      bodyOf(['data: 界界\r', '\n\r\ndata: a\n\ndata: b\n\n']),
    )) {
      events.push(event.data);
    }
    assert.deepEqual(events, ['界界', 'a', 'b']);
  });

  it('counts separators between empty data lines toward the event limit', async () => {
    const decoder = new SseDecoder({ maxEventBytes: 8 });
    const lines = Array<string>(10).fill('data\n');
    await assert.rejects(decoder.decode(bodyOf([...lines, '\n'])).next(), /exceeded 8/);
  });

  it('continues after activity callbacks throw', async () => {
    const seen: boolean[] = [];
    const decoder = new SseDecoder({
      onActivity: ({ keepAlive }) => {
        seen.push(keepAlive);
        throw new Error('observer failed');
      },
    });
    const events = [];
    for await (const event of decoder.decode(bodyOf([': ping\ndata: yes\n\n'])))
      events.push(event.data);
    assert.deepEqual(events, ['yes']);
    assert.deepEqual(seen, [false, true]);
  });

  it('drops an unterminated final event and refuses oversized events', async () => {
    const events = [];
    for await (const e of new SseDecoder().decode(bodyOf(['data: a\n\ndata: partial'])))
      events.push(e);
    assert.deepEqual(events, [{ data: 'a' }]);
    const big = new SseDecoder({ maxEventBytes: 10 });
    await assert.rejects(async () => {
      for await (const _ of big.decode(bodyOf([`data: ${'x'.repeat(20)}\n\n`]))) {
        // drain
      }
    }, /exceeded 10/);
  });

  it('stops a read that stalls when the signal aborts', async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: first\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const controller = new AbortController();
    const seen: string[] = [];
    const reading = (async () => {
      for await (const event of new SseDecoder().decode(stalled, controller.signal)) {
        seen.push(event.data);
        setTimeout(() => controller.abort(new Error('give up')), 10);
      }
    })();
    await assert.rejects(reading, /give up/);
    assert.deepEqual(seen, ['first']);
    assert.equal(cancelled, true);
  });

  it('unlocks a paused reader on abort and skips buffered heartbeats', async () => {
    const controller = new AbortController();
    const seen: boolean[] = [];
    const decoder = new SseDecoder({ onActivity: ({ keepAlive }) => seen.push(keepAlive) });
    const body = bodyOf(['data: a\n\n: ping\n\ndata: b\n\n']);
    const events = decoder.decode(body, controller.signal);
    assert.deepEqual((await events.next()).value, { data: 'a' });
    const reason = new Error('stop');
    controller.abort(reason);
    const locked = body.locked;
    await assert.rejects(events.next(), (error) => error === reason);
    assert.equal(locked, false);
    assert.deepEqual(seen, [false]);
  });

  it('preserves multibyte text and CRLF across decoding windows in one transport chunk', async () => {
    const value = `${'x'.repeat(16_384 - 7)}界`;
    const padding = `:${'x'.repeat(16_384 - 6)}`;
    const events = [];
    for await (const event of new SseDecoder().decode(
      bodyOf([`data: ${value}\r\n${padding}\r\n\r\ndata: tail\n\n`]),
    ))
      events.push(event.data);
    assert.deepEqual(events, [value, 'tail']);
  });

  it('releases the reader on early return even while source cancellation is pending', async () => {
    const cleanup = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: a\n\n'));
      },
      cancel() {
        return cleanup.promise;
      },
    });
    const events = new SseDecoder().decode(body);
    await events.next();
    const stopped = events.return(undefined);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(body.locked, false);
    } finally {
      cleanup.resolve();
      await stopped;
    }
  });

  it('cancels the body when the consumer stops early', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(encoder.encode('data: x\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const _ of new SseDecoder().decode(body)) break;
    assert.equal(cancelled, true);
  });
});

describe('messages', () => {
  it('parses valid messages and rejects invalid ones', () => {
    const message = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'think', signature: 's' },
        { type: 'text', text: 'hi' },
        { type: 'tool_call', id: 'c1', name: 'read', arguments: { path: 'a' } },
      ],
      stopReason: 'tool_calls',
      model: 'm',
    };
    assert.deepEqual(parseMessage(message), message);
    assert.throws(() => parseMessage({ role: 'system', content: [] }), /role/);
    assert.throws(
      () => parseMessage({ role: 'user', content: [{ type: 'video' }] }),
      /content\[0\]/,
    );
    assert.throws(() => parseMessage({ role: 'tool', content: [] }), /callId/);
    assert.throws(
      () => parseMessage({ role: 'assistant', content: [], stopReason: 'bored' }),
      /stopReason/,
    );
  });

  it('keeps reasoning only for the model that produced it', () => {
    const reply: AssistantMessage = {
      role: 'assistant',
      model: 'a',
      content: [
        { type: 'reasoning', text: 'secret' },
        { type: 'text', text: 'answer' },
      ],
      replay: { provider: 'x', data: 1 },
    };
    assert.deepEqual(forModel([reply], 'a'), [reply]);
    assert.deepEqual(forModel([reply], 'b'), [
      { role: 'assistant', model: 'a', content: [{ type: 'text', text: 'answer' }] },
    ]);
  });

  it('parses tool arguments without throwing', () => {
    assert.deepEqual(parseToolArguments('{"a":1}'), { arguments: { a: 1 } });
    assert.deepEqual(parseToolArguments(''), { arguments: {} });
    assert.match(parseToolArguments('{bad').argumentsError ?? '', /not valid JSON/);
    assert.match(parseToolArguments('[1]').argumentsError ?? '', /JSON object/);
  });
});

describe('ChatCompletionsModel', () => {
  const create = (respond: (sent: Sent) => Response, extra: Record<string, unknown> = {}) => {
    const fake = fakeFetch(respond);
    const model = new ChatCompletionsModel({
      baseUrl: 'https://llm.example/v1',
      apiKey: 'sk-test',
      model: 'test-model',
      fetch: fake.fetch,
      ...extra,
    });
    return { model, sent: fake.sent };
  };

  it('streams text, reasoning and tool calls and completes with ordered parts', async () => {
    const stream = sse([
      { choices: [{ delta: { reasoning_content: 'Let me ' } }] },
      { choices: [{ delta: { reasoning_content: 'look.' } }] },
      { choices: [{ delta: { content: 'Reading.' } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'call_a', function: { name: 'read', arguments: '{"pa' } },
              ],
            },
          },
        ],
      },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"x"}' } }] } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 1, id: 'call_b', function: { name: 'list', arguments: '{}' } }],
            },
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 60 },
          completion_tokens_details: { reasoning_tokens: 5 },
        },
      },
    ]);
    const { model } = create(() => streamResponse(stream, 5));
    const events = await collect(model.stream({ messages: [userMessage('hi')], signal: signal() }));
    assert.deepEqual(
      events
        .filter((e) => e.type === 'reasoning' || e.type === 'text')
        .map((e) => [e.type, e.index]),
      [
        ['reasoning', 0],
        ['reasoning', 0],
        ['text', 1],
      ],
    );
    const done = events.at(-1);
    assert.equal(done?.type, 'done');
    if (done?.type !== 'done') return;
    assert.deepEqual(done.message, {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Let me look.' },
        { type: 'text', text: 'Reading.' },
        { type: 'tool_call', id: 'call_a', name: 'read', arguments: { path: 'x' } },
        { type: 'tool_call', id: 'call_b', name: 'list', arguments: {} },
      ],
      stopReason: 'tool_calls',
      model: 'test-model',
    });
    assert.deepEqual(done.usage, {
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 60,
      reasoningTokens: 5,
    });
  });

  it('sends the conversation in Chat Completions form', async () => {
    const { model, sent } = create(() => streamResponse(helloStream), {
      info: { maxOutputTokens: 500, vision: true },
    });
    const history: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        ],
      },
      {
        role: 'assistant',
        model: 'test-model',
        content: [
          { type: 'reasoning', text: 'hmm' },
          { type: 'tool_call', id: 'weird id/with:chars', name: 'read', arguments: { a: 1 } },
        ],
      },
      {
        role: 'tool',
        callId: 'weird id/with:chars',
        content: [{ type: 'image', mimeType: 'image/png', data: 'BBBB' }],
      },
      { role: 'assistant', content: [] },
    ];
    await collect(
      model.stream({
        system: 'Be brief.',
        messages: history,
        tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }],
        toolChoice: { name: 'read' },
        reasoning: 'high',
        temperature: 0.2,
        signal: signal(),
      }),
    );
    const request = sent[0]!;
    assert.equal(request.url, 'https://llm.example/v1/chat/completions');
    assert.equal(request.headers.get('authorization'), 'Bearer sk-test');
    const body = request.body;
    assert.equal(body.max_completion_tokens, 500);
    assert.equal(body.reasoning_effort, 'high');
    assert.equal(body.temperature, 0.2);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'read' } });
    const messages = body.messages as JsonObject[];
    assert.deepEqual(messages[0], { role: 'system', content: 'Be brief.' });
    assert.deepEqual(messages[1]?.content, [
      { type: 'text', text: 'Look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);
    const assistant = messages[2]!;
    assert.equal(assistant.reasoning_content, 'hmm');
    const callId = ((assistant.tool_calls as JsonObject[])[0] as JsonObject).id as string;
    assert.match(callId, /^[A-Za-z0-9_-]{1,40}$/);
    assert.deepEqual(messages[3], {
      role: 'tool',
      tool_call_id: callId,
      content: '[1 image(s) follow]',
    });
    assert.equal(messages[4]?.role, 'user');
    assert.equal(messages.length, 5, 'the empty assistant reply is left out');
  });

  it('replaces images with a note for a model without vision', async () => {
    const { model, sent } = create(() => streamResponse(helloStream), { info: { vision: false } });
    await collect(
      model.stream({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look' },
              { type: 'image', mimeType: 'image/png', data: 'A' },
            ],
          },
        ],
        signal: signal(),
      }),
    );
    const messages = sent[0]!.body.messages as JsonObject[];
    assert.match(String(messages[0]?.content), /1 image\(s\) omitted/);
  });

  it('marks calls cut off by the output limit instead of running them', async () => {
    const stream = sse([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'c', function: { name: 'write', arguments: '{"text":"abc' } },
              ],
            },
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'length' }] },
    ]);
    const { model } = create(() => streamResponse(stream));
    const { message } = await complete(model, { messages: [userMessage('go')], signal: signal() });
    assert.equal(message.stopReason, 'length');
    const call = message.content[0];
    assert.equal(call?.type, 'tool_call');
    assert.match(call?.type === 'tool_call' ? (call.argumentsError ?? '') : '', /cut off/);
  });

  it('reports a malformed tool call to the model rather than throwing', async () => {
    const stream = sse([
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'c', function: { name: 'x', arguments: '{nope' } }],
            },
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ]);
    const { model } = create(() => streamResponse(stream));
    const { message } = await complete(model, { messages: [userMessage('go')], signal: signal() });
    const call = message.content[0];
    assert.match(call?.type === 'tool_call' ? (call.argumentsError ?? '') : '', /not valid JSON/);
  });

  it('checks cancellation between events decoded from a single provider chunk', async () => {
    const { model } = create(() =>
      streamResponse(
        sse([
          {
            choices: [
              {
                delta: { reasoning_content: 'thinking', content: 'answer' },
                finish_reason: 'stop',
              },
            ],
          },
        ]),
      ),
    );
    const controller = new AbortController();
    const iterator = model.stream({ messages: [], signal: controller.signal });
    assert.equal((await iterator.next()).value?.type, 'reasoning');
    const reason = new Error('stop between events');
    controller.abort(reason);
    try {
      await assert.rejects(iterator.next(), (e) => e === reason);
    } finally {
      await iterator.return(undefined);
    }
  });

  it('keeps failed payload hook diagnostics out of public messages and skips fetch', async () => {
    const cause = new Error('private prompt diagnostic');
    for (const onPayload of [
      () => {
        throw cause;
      },
      async () => {
        throw cause;
      },
    ]) {
      const { model, sent } = create(() => streamResponse(helloStream), { onPayload });
      await assert.rejects(
        complete(model, { messages: [], signal: signal() }),
        (e) =>
          e instanceof ProviderError &&
          e.code === 'payload_error' &&
          e.cause === cause &&
          !e.message.includes('private'),
      );
      assert.equal(sent.length, 0);
    }
  });

  it('abandons a pending payload hook or fetch and cancels a late response body', async () => {
    for (const phase of ['payload', 'fetch']) {
      const started = Promise.withResolvers<void>();
      const payload = Promise.withResolvers<undefined>();
      const response = Promise.withResolvers<Response>();
      let fetches = 0;
      let cancelled = false;
      const model = new ChatCompletionsModel({
        model: 'm',
        baseUrl: 'https://example.com',
        apiKey: 'test',
        onPayload: () => {
          if (phase === 'payload') {
            started.resolve();
            return payload.promise;
          }
          return undefined;
        },
        fetch: async () => {
          fetches++;
          started.resolve();
          return response.promise;
        },
      });
      const controller = new AbortController();
      const pending = collect(model.stream({ messages: [], signal: controller.signal }));
      await started.promise;
      const reason = new Error('stop request');
      controller.abort(reason);
      try {
        assert.equal(
          await Promise.race([pending.catch((e) => e), new Promise((r) => setTimeout(r, 0))]),
          reason,
        );
      } finally {
        payload.resolve(undefined);
        response.resolve(
          new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
          ),
        );
        await pending.catch(() => undefined);
      }
      assert.equal(fetches, phase === 'fetch' ? 1 : 0);
      assert.equal(cancelled, phase === 'fetch');
    }
  });

  it('cancels a stalled HTTP error body when the request aborts', async () => {
    const reading = Promise.withResolvers<void>();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          reading.resolve();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const { model } = create(() => new Response(body, { status: 429 }));
    const controller = new AbortController();
    const pending = collect(model.stream({ messages: [], signal: controller.signal }));
    const reason = new Error('stop');
    const rejection = assert.rejects(pending, reason);
    await reading.promise;
    controller.abort(reason);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(cancelled);
    await rejection;
    assert.equal(body.locked, false);
  });

  it('enforces the total byte budget across streamed events', async () => {
    const stream = `: 界\n\n${helloStream}`;
    const length = encoder.encode(stream).length;
    const run = (maxResponseBytes: number) =>
      collect(
        create(() => streamResponse(stream, 5), { maxResponseBytes }).model.stream({
          messages: [],
          signal: signal(),
        }),
      );
    assert.equal((await run(length)).at(-1)?.type, 'done');
    await assert.rejects(
      run(length - 1),
      (error) =>
        error instanceof ProviderError && error.code === 'response_too_large' && !error.retryable,
    );
    assert.throws(() => create(() => streamResponse(stream), { maxResponseBytes: 0 }), RangeError);
  });

  it('honors the configured error-body classification budget, including zero', async () => {
    const run = (maxErrorBodyBytes: number) =>
      collect(
        create(() => new Response('quota exhausted', { status: 429 }), {
          maxErrorBodyBytes,
        }).model.stream({ messages: [], signal: signal() }),
      );
    await assert.rejects(run(0), RateLimitError);
    await assert.rejects(run(14), RateLimitError);
    await assert.rejects(
      run(15),
      (error) => error instanceof ProviderError && error.code === 'quota_exhausted',
    );
    assert.throws(() => create(() => new Response(), { maxErrorBodyBytes: -1 }), RangeError);
  });

  it('maps HTTP failures to typed errors without leaking the body', async () => {
    const respond = (status: number, body: string, headers: Record<string, string> = {}) =>
      create(() => new Response(body, { status, headers })).model;
    const run = (m: ChatCompletionsModel) =>
      collect(m.stream({ messages: [userMessage('x')], signal: signal() }));

    await assert.rejects(run(respond(429, `${'é'.repeat(8192)}quota exhausted`)), RateLimitError);
    await assert.rejects(run(respond(401, 'bad key sk-secret')), (e: unknown) => {
      assert.ok(e instanceof AuthenticationError);
      assert.doesNotMatch(e.message, /sk-secret/);
      return true;
    });
    await assert.rejects(run(respond(429, '', { 'retry-after': '3' })), (e: unknown) => {
      assert.ok(e instanceof RateLimitError);
      assert.equal(e.retryAfterMs, 3000);
      assert.equal(e.retryable, true);
      return true;
    });
    await assert.rejects(
      run(
        respond(400, '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}'),
      ),
      ContextOverflowError,
    );
    await assert.rejects(
      run(respond(503, 'down')),
      (e: unknown) => e instanceof ProviderError && e.retryable,
    );
    await assert.rejects(
      run(respond(400, 'bad request')),
      (e: unknown) => e instanceof ProviderError && !e.retryable,
    );
    await assert.rejects(
      run(respond(410, '{"errors":[{"message":"Model has been deprecated"}]}')),
      (e: unknown) =>
        e instanceof ProviderError &&
        e.code === 'model_gone' &&
        !e.retryable &&
        !/deprecated/.test(e.message),
    );
  });

  it('sanitizes response-body transport failures after fetch resolves', async () => {
    const cause = new ProviderError('upstream', 'private', 'private transport diagnostic');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(cause);
      },
    });
    const { model } = create(() => new Response(body));
    await assert.rejects(
      complete(model, { messages: [], signal: signal() }),
      (error) =>
        error instanceof ProviderError &&
        error.code === 'network' &&
        error.retryable &&
        error.cause === cause &&
        !error.message.includes('private'),
    );
  });

  it('treats network failures and early stream ends as retryable', async () => {
    const network = new ChatCompletionsModel({
      baseUrl: 'https://llm.example/v1',
      model: 'm',
      fetch: (async () => {
        throw new TypeError('connection reset');
      }) as typeof fetch,
    });
    await assert.rejects(
      collect(network.stream({ messages: [userMessage('x')], signal: signal() })),
      (e: unknown) => e instanceof ProviderError && e.code === 'network' && e.retryable,
    );
    const { model } = create(() =>
      streamResponse(sse([{ choices: [{ delta: { content: 'a' } }] }], false)),
    );
    await assert.rejects(
      collect(model.stream({ messages: [userMessage('x')], signal: signal() })),
      (e: unknown) => e instanceof ProviderError && e.code === 'incomplete' && e.retryable,
    );
  });

  it('maps stream error chunks and empty length stops', async () => {
    const errorStream = sse([{ error: { code: 'server_error', message: 'oops' } }]);
    await assert.rejects(
      collect(
        create(() => streamResponse(errorStream)).model.stream({
          messages: [userMessage('x')],
          signal: signal(),
        }),
      ),
      (e: unknown) => e instanceof ProviderError && e.retryable,
    );
    const empty = sse([
      { choices: [{ delta: {}, finish_reason: 'length' }] },
      { choices: [], usage: { prompt_tokens: 9000, completion_tokens: 0 } },
    ]);
    await assert.rejects(
      collect(
        create(() => streamResponse(empty)).model.stream({
          messages: [userMessage('x')],
          signal: signal(),
        }),
      ),
      ContextOverflowError,
    );
  });

  it('validates its options', () => {
    assert.throws(
      () => new ChatCompletionsModel({ baseUrl: 'http://llm.example', model: 'm' }),
      /HTTPS/,
    );
    assert.doesNotThrow(
      () => new ChatCompletionsModel({ baseUrl: 'http://localhost:11434/v1', model: 'm' }),
    );
    assert.throws(
      () => new ChatCompletionsModel({ baseUrl: 'https://u:p@llm.example', model: 'm' }),
      /credentials/,
    );
    assert.throws(
      () => new ChatCompletionsModel({ baseUrl: 'https://llm.example', model: ' ' }),
      /model/,
    );
    assert.throws(
      () =>
        new ChatCompletionsModel({
          baseUrl: 'https://llm.example',
          model: 'm',
          headers: { Authorization: 'x' },
        }),
      /may not set Authorization/,
    );
  });

  it('OpenAIChatModel turns storage off and sends prompt cache keys', async () => {
    const fake = fakeFetch(() => streamResponse(helloStream));
    const model = new OpenAIChatModel({ apiKey: 'sk', model: 'gpt-x', fetch: fake.fetch });
    await collect(
      model.stream({ messages: [userMessage('x')], cacheKey: 'conv-1', signal: signal() }),
    );
    assert.equal(fake.sent[0]!.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(fake.sent[0]!.body.store, false);
    assert.equal(fake.sent[0]!.body.prompt_cache_key, 'conv-1');
  });
});

describe('CloudflareAiModel', () => {
  it('calls the AI REST API for a Workers AI model with session affinity', async () => {
    const fake = fakeFetch(() => streamResponse(helloStream));
    const model = new CloudflareAiModel({
      accountId: ACCOUNT,
      apiToken: 'cf-token',
      model: '@cf/moonshotai/kimi-k2.6',
      info: { maxOutputTokens: 1000 },
      fetch: fake.fetch,
    });
    const { message, usage } = await complete(model, {
      messages: [userMessage('hi')],
      cacheKey: 'thread-42',
      reasoning: 'high',
      signal: signal(),
    });
    assert.equal(message.content[0]?.type === 'text' ? message.content[0].text : '', 'Hello');
    assert.deepEqual(usage, { inputTokens: 10, outputTokens: 2 });
    const sent = fake.sent[0]!;
    assert.equal(
      sent.url,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/v1/chat/completions`,
    );
    assert.equal(sent.headers.get('authorization'), 'Bearer cf-token');
    assert.equal(sent.headers.get('x-session-affinity'), 'thread-42');
    assert.equal(sent.body.model, '@cf/moonshotai/kimi-k2.6');
    assert.equal(sent.body.max_tokens, 1000);
    assert.equal(sent.body.reasoning_effort, undefined, 'Workers AI models use their own switches');
    assert.equal(model.provider, 'cloudflare');
  });

  it('routes a third-party model through a named gateway with cf-aig headers', async () => {
    const fake = fakeFetch(() => streamResponse(helloStream));
    const model = new CloudflareAiModel({
      accountId: ACCOUNT,
      apiToken: 'cf-token',
      model: 'anthropic/claude-sonnet-4-5',
      gateway: {
        id: 'prod-gateway',
        cacheTtl: 3600,
        skipCache: false,
        collectLog: true,
        metadata: { user: 'u-1', tier: 2 },
        requestTimeoutMs: 30_000,
        maxAttempts: 3,
        retryDelayMs: 500,
        backoff: 'exponential',
      },
      fetch: fake.fetch,
    });
    await complete(model, {
      messages: [userMessage('hi')],
      reasoning: 'low',
      maxOutputTokens: 50,
      signal: signal(),
    });
    const { headers, body } = fake.sent[0]!;
    assert.equal(headers.get('cf-aig-gateway-id'), 'prod-gateway');
    assert.equal(headers.get('cf-aig-cache-ttl'), '3600');
    assert.equal(headers.get('cf-aig-skip-cache'), 'false');
    assert.equal(headers.get('cf-aig-collect-log'), 'true');
    assert.equal(headers.get('cf-aig-metadata'), '{"user":"u-1","tier":2}');
    assert.equal(headers.get('cf-aig-request-timeout'), '30000');
    assert.equal(headers.get('cf-aig-max-attempts'), '3');
    assert.equal(headers.get('cf-aig-retry-delay'), '500');
    assert.equal(headers.get('cf-aig-backoff'), 'exponential');
    assert.equal(body.max_completion_tokens, 50);
    assert.equal(body.reasoning_effort, 'low');
  });

  it('skips session affinity for one-off requests and when turned off', async () => {
    const fake = fakeFetch(() => streamResponse(helloStream));
    const model = new CloudflareAiModel({
      accountId: ACCOUNT,
      apiToken: 't',
      model: '@cf/x',
      fetch: fake.fetch,
    });
    await complete(model, {
      messages: [userMessage('x')],
      cacheKey: 'k',
      cache: false,
      signal: signal(),
    });
    assert.equal(fake.sent[0]!.headers.get('x-session-affinity'), null);
    const off = new CloudflareAiModel({
      accountId: ACCOUNT,
      apiToken: 't',
      model: '@cf/x',
      sessionAffinity: false,
      fetch: fake.fetch,
    });
    await complete(off, { messages: [userMessage('x')], cacheKey: 'k', signal: signal() });
    assert.equal(fake.sent[1]!.headers.get('x-session-affinity'), null);
  });

  it('validates its options', () => {
    const base = { accountId: ACCOUNT, apiToken: 't', model: '@cf/x' };
    assert.throws(() => new CloudflareAiModel({ ...base, accountId: 'nope' }), /accountId/);
    assert.throws(() => new CloudflareAiModel({ ...base, apiToken: '' }), /apiToken/);
    assert.throws(() => gatewayHeaders({ id: 'bad id!' }), /gateway.id/);
    assert.throws(() => gatewayHeaders({ maxAttempts: 9 }), /maxAttempts/);
    assert.throws(() => gatewayHeaders({ retryDelayMs: 70_000 }), /retryDelayMs/);
    assert.throws(() => gatewayHeaders({ backoff: 'random' as never }), /backoff/);
    assert.throws(() => gatewayHeaders({ cacheKey: 'a\nb' }), /cacheKey/);
    assert.throws(() => gatewayHeaders({ metadata: { a: {} as never } }), /metadata.a/);
  });
});

/** A clock whose sleeps resolve at once and are recorded. */
class InstantClock implements Clock {
  readonly sleeps: number[] = [];
  now(): number {
    return 0;
  }
  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
  }
}

describe('decorators', () => {
  const retryable = new ProviderError('p', 'unavailable', 'down', { retryable: true });

  it('recovers when the first provider attempt ends without any events', async () => {
    const reply = textReply('ok');
    const retry = new RetryingModel(new ScriptedModel([{}, reply]), { clock: new InstantClock() });
    const fallback = new FallbackModel([new ScriptedModel([{}]), new ScriptedModel([reply])]);
    for (const model of [retry, fallback]) {
      const { message } = await complete(model, { messages: [], signal: signal() });
      assert.deepEqual(message.content, [{ type: 'text', text: 'ok' }]);
    }
  });

  it('stops at the terminal reply without reading the provider again', async () => {
    for (const wrap of [
      (m: Model) => new RetryingModel(m),
      (m: Model) => new FallbackModel([m, m]),
      (m: Model) => new TimeoutModel(m, { idleMs: 1000 }),
    ]) {
      let readsAfterReply = 0;
      let closed = 0;
      const inner: Model = {
        id: 'm',
        provider: 'p',
        info: {},
        async *stream(request) {
          try {
            yield { type: 'done', message: { role: 'assistant', content: [] } };
            readsAfterReply++;
            throw retryable;
          } finally {
            assert.equal(request.signal.aborted, true);
            closed++;
          }
        },
      };
      const events = await collect(wrap(inner).stream({ messages: [], signal: signal() }));
      assert.deepEqual(
        events.map((event) => event.type),
        ['done'],
      );
      assert.equal(readsAfterReply, 0);
      assert.equal(closed, 1);
    }
  });

  it('reports a truncated committed stream without starting another attempt', async () => {
    for (const wrap of [
      (m: Model) => new RetryingModel(m),
      (m: Model) => new FallbackModel([m, m]),
      (m: Model) => new TimeoutModel(m, { firstEventMs: 1000 }),
    ]) {
      const inner = new ScriptedModel([
        { events: [{ type: 'text', index: 0, text: 'partial' }] },
        textReply('duplicate'),
      ]);
      const seen: ModelEvent[] = [];
      await assert.rejects(
        async () => {
          for await (const event of wrap(inner).stream({ messages: [], signal: signal() }))
            seen.push(event);
        },
        { code: 'incomplete' },
      );
      assert.equal(seen.length, 1);
      assert.equal(inner.requests.length, 1);
    }
  });

  it('signals early consumer exit to the selected retry and fallback provider', async () => {
    for (const wrap of [(m: Model) => new RetryingModel(m), (m: Model) => new FallbackModel([m])]) {
      let stoppedAtCleanup = false;
      const inner: Model = {
        id: 'm',
        provider: 'p',
        info: {},
        async *stream(request) {
          try {
            yield { type: 'text', index: 0, text: 'one' };
          } finally {
            stoppedAtCleanup = request.signal.aborted;
          }
        },
      };
      const outer = signal();
      const stream = wrap(inner).stream({ messages: [], signal: outer });
      await stream.next();
      await stream.return(undefined);
      assert.equal(stoppedAtCleanup, true);
      assert.equal(outer.aborted, false);
    }
  });

  it('honors caller cancellation while the retry clock is still sleeping', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inner = new ScriptedModel([{ error: retryable }, textReply('late')]);
    const model = new RetryingModel(inner, {
      clock: {
        now: () => 0,
        sleep: () => {
          entered.resolve();
          return release.promise;
        },
      },
    });
    const controller = new AbortController();
    const read = model.stream({ messages: [], signal: controller.signal }).next();
    await entered.promise;
    const reason = new Error('stop');
    controller.abort(reason);
    try {
      assert.equal(
        await Promise.race([read.catch((e) => e), new Promise((r) => setTimeout(r, 0))]),
        reason,
      );
    } finally {
      release.resolve();
      await read.catch(() => undefined);
    }
    assert.equal(inner.requests.length, 1);
  });

  it('charges synchronous provider stream setup to the first-event deadline', async () => {
    const clock = new ManualClock();
    const inner = new ScriptedModel([textReply('late')]);
    const model: Model = {
      id: 'm',
      provider: 'p',
      info: {},
      stream(request) {
        clock.advance(10);
        return inner.stream(request);
      },
    };
    const stream = new TimeoutModel(model, { clock, firstEventMs: 5 }).stream({
      messages: [],
      signal: signal(),
    });
    try {
      await assert.rejects(stream.next(), ModelTimeoutError);
    } finally {
      await stream.return(undefined);
    }
    assert.equal(clock.pending, 0);
  });

  it('RetryingModel retries retryable errors before the first event, with backoff', async () => {
    const inner = new ScriptedModel([{ error: retryable }, { error: retryable }, textReply('ok')]);
    const clock = new InstantClock();
    const model = new RetryingModel(inner, { clock, baseDelayMs: 100, random: () => 0.999 });
    const { message } = await complete(model, { messages: [userMessage('x')], signal: signal() });
    assert.equal(message.content[0]?.type === 'text' ? message.content[0].text : '', 'ok');
    assert.equal(inner.requests.length, 3);
    assert.deepEqual(clock.sleeps, [100, 200]);
  });

  it('keeps retry delays bounded when an injected jitter callback fails', async () => {
    for (const random of [
      () => {
        throw new Error('rng unavailable');
      },
      () => NaN,
      () => -10,
      () => Infinity,
      () => 8,
    ]) {
      const clock = new InstantClock();
      const inner = new ScriptedModel([{ error: retryable }, textReply('ok')]);
      await complete(
        new RetryingModel(inner, { random, clock, baseDelayMs: 100, maxDelayMs: 75 }),
        { messages: [], signal: signal() },
      );
      assert.deepEqual(clock.sleeps, [75]);
    }
  });

  it('RetryingModel honors Retry-After and gives up on non-retryable errors', async () => {
    const limited = new RateLimitError('p', { retryAfterMs: 1234 });
    const clock = new InstantClock();
    const model = new RetryingModel(new ScriptedModel([{ error: limited }, textReply('ok')]), {
      clock,
    });
    await complete(model, { messages: [userMessage('x')], signal: signal() });
    assert.deepEqual(clock.sleeps, [1234]);
    const fatal = new ProviderError('p', 'request_rejected', 'no');
    const once = new ScriptedModel([{ error: fatal }, textReply('never')]);
    await assert.rejects(
      complete(new RetryingModel(once, { clock }), { messages: [], signal: signal() }),
      fatal,
    );
    assert.equal(once.requests.length, 1);
  });

  it('RetryingModel never retries after output has streamed', async () => {
    const partial = {
      events: [{ type: 'text', index: 0, text: 'half' } as const],
      error: retryable,
    };
    const inner = new ScriptedModel([partial, textReply('again')]);
    await assert.rejects(
      collect(
        new RetryingModel(inner, { clock: new InstantClock() }).stream({
          messages: [],
          signal: signal(),
        }),
      ),
      retryable,
    );
    assert.equal(inner.requests.length, 1);
  });

  it('RetryingModel stops after maxRetries', async () => {
    const inner = new ScriptedModel(() => ({ error: retryable }));
    const model = new RetryingModel(inner, { maxRetries: 2, clock: new InstantClock() });
    await assert.rejects(complete(model, { messages: [], signal: signal() }), retryable);
    assert.equal(inner.requests.length, 3);
  });

  it('closes the selected provider when a consumer stops a retry or fallback stream', async () => {
    let closed = 0;
    const inner = {
      id: 'tracked',
      provider: 'test',
      info: {},
      async *stream(): AsyncGenerator<ModelEvent> {
        try {
          yield { type: 'text', index: 0, text: 'first' };
        } finally {
          closed++;
        }
      },
    };
    for (const model of [new RetryingModel(inner), new FallbackModel([inner])]) {
      const stream = model.stream({ messages: [], signal: signal() });
      await stream.next();
      await stream.return(undefined);
    }
    assert.equal(closed, 2);
  });

  it('cancels retry and fallback streams while a provider read is pending', async () => {
    for (const wrap of [(m: Model) => new RetryingModel(m), (m: Model) => new FallbackModel([m])]) {
      for (const afterFirst of [false, true]) {
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const controller = new AbortController();
        const model = wrap({
          id: 'pending',
          provider: 'test',
          info: {},
          async *stream(): AsyncGenerator<ModelEvent> {
            if (afterFirst) yield { type: 'text', index: 0, text: 'first' };
            started.resolve();
            await release.promise;
          },
        });
        const stream = model
          .stream({ messages: [], signal: controller.signal })
          [Symbol.asyncIterator]();
        if (afterFirst) await stream.next();
        const pending = stream.next();
        await started.promise;
        const reason = new Error('user stop');
        controller.abort(reason);
        try {
          const outcome = await Promise.race([
            pending.then(
              () => undefined,
              (error) => error,
            ),
            new Promise((resolve) => setTimeout(resolve, 0)),
          ]);
          assert.equal(outcome, reason);
        } finally {
          release.resolve();
          await pending.catch(() => undefined);
        }
      }
    }
  });

  it('reports a timeout while an uncooperative provider is still cleaning up', async () => {
    const stalled = Promise.withResolvers<void>();
    const inner = {
      id: 'tracked',
      provider: 'test',
      info: {},
      async *stream(): AsyncGenerator<ModelEvent> {
        await stalled.promise;
        yield* [];
      },
    };
    const clock = new ManualClock();
    const stream = new TimeoutModel(inner, { firstEventMs: 5, clock }).stream({
      messages: [],
      signal: signal(),
    });
    const timedOut = assert.rejects(stream.next(), ModelTimeoutError);
    clock.advance(5);
    try {
      const beforeCleanup = await Promise.race([
        timedOut.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 0)),
      ]);
      assert.equal(beforeCleanup, true);
    } finally {
      stalled.resolve();
      await timedOut;
    }
  });

  it('cancels the provider when the timed stream consumer stops early', async () => {
    let providerSignal: AbortSignal | undefined;
    const inner = {
      id: 'tracked',
      provider: 'test',
      info: {},
      async *stream(request: { signal: AbortSignal }): AsyncGenerator<ModelEvent> {
        providerSignal = request.signal;
        yield { type: 'text', index: 0, text: 'first' };
      },
    };
    const stream = new TimeoutModel(inner, { firstEventMs: 500 }).stream({
      messages: [],
      signal: signal(),
    });
    await stream.next();
    await stream.return(undefined);
    assert.equal(providerSignal?.aborted, true);
  });

  it('only charges the idle timeout while waiting for the next provider event', async () => {
    const clock = new ManualClock();
    const inner = new ScriptedModel([textReply('ready')]);
    const stream = new TimeoutModel(inner, { clock, idleMs: 10 }).stream({
      messages: [],
      signal: signal(),
    });
    try {
      assert.equal((await stream.next()).done, false);
      assert.equal(clock.pending, 0);
      clock.advance(100);
      await Promise.resolve();
      assert.equal((await stream.next()).done, false);
    } finally {
      await stream.return(undefined);
    }
    assert.equal(clock.pending, 0);
  });

  it('TimeoutModel gives up on a reply that never starts or goes quiet', async () => {
    const silent = {
      id: 's',
      provider: 'slow',
      info: {},
      async *stream(request: { signal: AbortSignal }) {
        await new Promise((_, reject) =>
          request.signal.addEventListener('abort', () => reject(request.signal.reason)),
        );
        yield* [];
      },
    };
    await assert.rejects(
      collect(
        new TimeoutModel(silent, { firstEventMs: 20 }).stream({ messages: [], signal: signal() }),
      ),
      (e: unknown) => e instanceof ModelTimeoutError && e.retryable,
    );
    const stalls = {
      id: 's',
      provider: 'stalls',
      info: {},
      async *stream(request: { signal: AbortSignal }): AsyncGenerator<ModelEvent> {
        yield { type: 'text', index: 0, text: 'a' };
        await new Promise((_, reject) =>
          request.signal.addEventListener('abort', () => reject(request.signal.reason)),
        );
      },
    };
    await assert.rejects(
      collect(new TimeoutModel(stalls, { idleMs: 20 }).stream({ messages: [], signal: signal() })),
      /went quiet/,
    );
  });

  it('TimeoutModel passes the caller abort through as itself', async () => {
    const controller = new AbortController();
    const reason = new Error('user stop');
    const model = new TimeoutModel(new ScriptedModel([textReply('x')]), { firstEventMs: 1000 });
    controller.abort(reason);
    await assert.rejects(
      collect(model.stream({ messages: [], signal: controller.signal })),
      reason,
    );
  });

  it('FallbackModel moves to the next model only before output starts', async () => {
    const first = new ScriptedModel([{ error: new AuthenticationError('a') }], { id: 'first' });
    const second = new ScriptedModel([textReply('from second')], { id: 'second' });
    const { message } = await complete(new FallbackModel([first, second]), {
      messages: [],
      signal: signal(),
    });
    assert.equal(message.model, 'second');
    const last = new Error('all failed');
    await assert.rejects(
      complete(
        new FallbackModel([
          new ScriptedModel([{ error: new Error('x') }]),
          new ScriptedModel([{ error: last }]),
        ]),
        {
          messages: [],
          signal: signal(),
        },
      ),
      last,
    );
    assert.throws(() => new FallbackModel([]), /at least one/);
  });
});

describe('complete and cost', () => {
  it('ends the provider request before cleaning up the terminal reply', async () => {
    const caller = signal();
    let stopped = false;
    const model: Model = {
      id: 'm',
      provider: 'p',
      info: {},
      async *stream(request) {
        try {
          yield* textReply('ok').events!;
        } finally {
          stopped = request.signal.aborted;
        }
      },
    };
    const { message } = await complete(model, { messages: [], signal: caller });
    assert.deepEqual(message.content, [{ type: 'text', text: 'ok' }]);
    assert.equal(stopped, true);
    assert.equal(caller.aborted, false);
  });

  it('complete preserves separately reported usage and isolates observer changes', async () => {
    const usage = { inputTokens: 9, outputTokens: 2 };
    const reply = textReply('original').events!.at(-1)!;
    const model = new ScriptedModel([{ events: [{ type: 'usage', usage }, reply] }]);
    const result = await complete(model, { messages: [], signal: signal() }, (event) => {
      if (event.type === 'usage') Object.assign(event.usage, { inputTokens: 100 });
      if (event.type === 'done') Object.assign(event.message, { content: [] });
    });
    assert.deepEqual(result.usage, { inputTokens: 9, outputTokens: 2 });
    assert.deepEqual(result.message.content, [{ type: 'text', text: 'original' }]);
  });

  it('complete abandons a stalled read and its cleanup on caller cancellation', async () => {
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const controller = new AbortController();
    const reason = new Error('stopped');
    const pending = complete(
      {
        id: 'm',
        provider: 'p',
        info: {},
        async *stream() {
          started.resolve();
          await released.promise;
          yield { type: 'text', index: 0, text: 'late' };
        },
      },
      { messages: [], signal: controller.signal },
    );
    await started.promise;
    controller.abort(reason);
    try {
      const result = await Promise.race([
        pending.catch((error) => error),
        new Promise((resolve) => setTimeout(resolve, 0)),
      ]);
      assert.equal(result, reason);
    } finally {
      released.resolve();
      await pending.catch(() => undefined);
    }
  });

  it('complete returns the reply and lets an observer watch safely', async () => {
    const seen: string[] = [];
    const { message } = await complete(
      new ScriptedModel([toolCallReply('read', { path: 'a' })]),
      { messages: [], signal: signal() },
      (event) => {
        seen.push(event.type);
        throw new Error('observer bug');
      },
    );
    assert.equal(message.stopReason, 'tool_calls');
    assert.deepEqual(seen, ['tool_call_delta', 'done']);
  });

  it('cost applies cache prices and tiers', () => {
    const pricing = {
      input: 3,
      output: 15,
      cachedInput: 0.3,
      cacheWrite: 3.75,
      tiers: [{ inputTokensAbove: 200_000, input: 6, output: 22.5, cachedInput: 0.6 }],
    };
    const small = cost(
      { inputTokens: 100_000, outputTokens: 100_000, cachedInputTokens: 50_000 },
      pricing,
    );
    assert.equal(small.toFixed(4), (50_000 * 3e-6 + 50_000 * 0.3e-6 + 100_000 * 15e-6).toFixed(4));
    const big = cost({ inputTokens: 300_000, outputTokens: 0 }, pricing);
    assert.equal(big.toFixed(4), (300_000 * 6e-6).toFixed(4));
  });

  it('parseRetryAfter reads seconds, milliseconds and dates, capped', () => {
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '2' })), 2000);
    assert.equal(parseRetryAfter(new Headers({ 'retry-after-ms': '150' })), 150);
    assert.equal(
      parseRetryAfter(new Headers({ 'retry-after': new Date(10_000).toUTCString() }), 4000),
      6000,
    );
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '99999' })), 600_000);
    assert.equal(parseRetryAfter(new Headers()), undefined);
  });
});

describe('Model conformance', () => {
  const suites = {
    ScriptedModel: () => new ScriptedModel(() => textReply('hello')),
    ChatCompletionsModel: () =>
      new ChatCompletionsModel({
        model: 'm',
        baseUrl: 'https://example.test',
        fetch: fakeFetch(() => streamResponse(helloStream)).fetch,
      }),
    OpenAIChatModel: () =>
      new OpenAIChatModel({
        apiKey: 'k',
        model: 'gpt-x',
        fetch: fakeFetch(() => streamResponse(helloStream)).fetch,
      }),
    RetryingModel: () =>
      new RetryingModel(
        new ScriptedModel([
          { error: new ProviderError('scripted', 'unavailable', 'down', { retryable: true }) },
          textReply('hello'),
        ]),
        { baseDelayMs: 0 },
      ),
    TimeoutModel: () =>
      new TimeoutModel(new ScriptedModel(() => textReply('hello')), {
        firstEventMs: 60_000,
        idleMs: 60_000,
      }),
    FallbackModel: () =>
      new FallbackModel([
        new ScriptedModel([{ error: new ProviderError('scripted', 'down', 'down') }]),
        new ScriptedModel(() => textReply('hello')),
      ]),
    CloudflareAiModel: () =>
      new CloudflareAiModel({
        accountId: ACCOUNT,
        apiToken: 't',
        model: '@cf/x',
        fetch: fakeFetch(() => streamResponse(helloStream)).fetch,
      }),
  };
  for (const [name, create] of Object.entries(suites)) {
    for (const check of modelConformance(create)) {
      it(`${name}: ${check.name}`, () => check.run());
    }
  }
});

it('keeps the list of supported reasoning levels immutable', () => {
  assert.equal(Reflect.set(REASONING_LEVELS, '0', REASONING_LEVELS[0]), false);
});

it('reads configured model headers once when validating and saving them', () => {
  let reads = 0;
  new ChatCompletionsModel({
    model: 'test',
    baseUrl: 'https://example.test',
    get headers() {
      reads++;
      return { 'x-trace': 'request' };
    },
  });
  assert.equal(reads, 1);
});
