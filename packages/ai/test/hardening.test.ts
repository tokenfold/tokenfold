import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { JsonObject } from '@tokenfold/util';
import {
  BaseModel,
  FallbackModel,
  type ModelEvent,
  type ModelRequest,
  ProviderError,
  parseRetryAfter,
  RateLimitError,
  userMessage,
} from '../src/index.ts';
import { AnthropicModel } from '../src/providers/anthropic.ts';
import { BedrockModel, encodeEventStreamMessage } from '../src/providers/bedrock.ts';
import { CloudflareAiModel } from '../src/providers/cloudflare.ts';
import { GeminiModel } from '../src/providers/google.ts';
import { ChatCompletionsModel, OpenAIChatModel } from '../src/providers/openai.ts';

import { modelConformance, ScriptedModel, textReply } from '../src/testing.ts';

const encoder = new TextEncoder();
const signal = (): AbortSignal => new AbortController().signal;
const ACCOUNT = '0123456789abcdef0123456789abcdef';

function fakeFetch(respond: () => Response): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return respond();
  }) as typeof fetch;
}

function sseResponse(events: readonly unknown[], done = false): Response {
  const text =
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '');
  return new Response(encoder.encode(text), { headers: { 'content-type': 'text/event-stream' } });
}

function eventFrame(type: string, payload: unknown): Uint8Array {
  return encodeEventStreamMessage(
    { ':message-type': 'event', ':event-type': type, ':content-type': 'application/json' },
    encoder.encode(JSON.stringify(payload)),
  );
}

function frames(list: readonly Uint8Array[]): Response {
  const all = new Uint8Array(list.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const f of list) {
    all.set(f, at);
    at += f.length;
  }
  return new Response(all, { headers: { 'content-type': 'application/vnd.amazon.eventstream' } });
}

async function collect(stream: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

function done(events: readonly ModelEvent[]): Extract<ModelEvent, { type: 'done' }> {
  const last = events.at(-1);
  assert.equal(last?.type, 'done');
  return last as Extract<ModelEvent, { type: 'done' }>;
}

const invalidResponse = (e: unknown): boolean =>
  e instanceof ProviderError && e.code === 'invalid_response';

const BAD_KEYS = ['sk-secret\r\nx-evil: 1', 'sk-secret\n', 'sk secret', 'sk-secret\0', 'sk-sécret'];

describe('credential checks', () => {
  const builders: Record<string, (key: string) => unknown> = {
    AnthropicModel: (apiKey) => new AnthropicModel({ apiKey, model: 'claude-x' }),
    GeminiModel: (apiKey) => new GeminiModel({ apiKey, model: 'gemini-3-pro' }),
    ChatCompletionsModel: (apiKey) =>
      new ChatCompletionsModel({ apiKey, model: 'm', baseUrl: 'https://example.test' }),
    OpenAIChatModel: (apiKey) => new OpenAIChatModel({ apiKey, model: 'gpt-x' }),
    BedrockModel: (apiKey) => new BedrockModel({ apiKey, model: 'm', region: 'us-east-1' }),
    CloudflareAiModel: (apiToken) =>
      new CloudflareAiModel({ apiToken, accountId: ACCOUNT, model: '@cf/x' }),
  };
  for (const [name, build] of Object.entries(builders)) {
    it(`${name} rejects keys with characters a header cannot carry, without echoing them`, () => {
      for (const key of BAD_KEYS) {
        assert.throws(
          () => build(key),
          (e: unknown) =>
            e instanceof TypeError && !e.message.includes('secret') && !e.message.includes('sk'),
        );
      }
      build('sk-ok_KEY.123~');
    });
  }

  it('rejects invalid HTTP header names at construction', () => {
    assert.throws(
      () =>
        new ChatCompletionsModel({
          model: 'm',
          baseUrl: 'https://example.test',
          headers: { 'bad:name': 'value' },
        }),
      TypeError,
    );
  });

  it('rejects extra header values a request cannot carry, without echoing them', () => {
    assert.throws(
      () =>
        new ChatCompletionsModel({
          model: 'm',
          baseUrl: 'https://example.test',
          headers: { 'x-trace': 'secret\r\nx-evil: 1' },
        }),
      (e: unknown) => e instanceof TypeError && !e.message.includes('secret'),
    );
  });
});

class LeakyModel extends ChatCompletionsModel {
  readonly #where: 'request' | 'finalize';
  constructor(where: 'request' | 'finalize') {
    super({ model: 'm', baseUrl: 'https://example.test', fetch: fakeFetch(() => new Response()) });
    this.#where = where;
  }
  protected override headers(request: ModelRequest): Headers {
    if (this.#where === 'request')
      throw Object.assign(new TypeError('invalid value'), { name: 'secret-header-value' });
    return super.headers(request);
  }
  protected override finalize(): Headers {
    throw new TypeError('"secret-header-value" is invalid');
  }
}

describe('BaseModel request building', () => {
  for (const where of ['request', 'finalize'] as const) {
    it(`wraps a failure in ${where}() without the header value`, async () => {
      await assert.rejects(
        collect(new LeakyModel(where).stream({ messages: [userMessage('hi')], signal: signal() })),
        (e: unknown) =>
          e instanceof ProviderError &&
          e.code === 'request_failed' &&
          !e.retryable &&
          !JSON.stringify([e.message, String(e.cause)]).includes('secret'),
      );
    });
  }

  it('passes provider errors from request building through unchanged', async () => {
    const model = new ChatCompletionsModel({
      model: 'm',
      baseUrl: 'https://example.test',
      fetch: fakeFetch(() => new Response()),
    });
    await assert.rejects(
      collect(
        model.stream({
          messages: [userMessage('hi')],
          tools: [
            { name: 't', description: 'd', parameters: { type: 'object' }, strict: 'require' },
          ],
          signal: signal(),
        }),
      ),
      (e: unknown) => e instanceof ProviderError && e.code !== 'request_failed',
    );
  });

  it('caps Retry-After at a configurable limit', async () => {
    const limited = (maxRetryAfterMs?: number) =>
      collect(
        new ChatCompletionsModel({
          model: 'm',
          baseUrl: 'https://example.test',
          ...(maxRetryAfterMs === undefined ? {} : { maxRetryAfterMs }),
          fetch: fakeFetch(
            () => new Response('slow', { status: 429, headers: { 'retry-after': '3600' } }),
          ),
        }).stream({ messages: [userMessage('hi')], signal: signal() }),
      );
    await assert.rejects(limited(), (e: unknown) => (e as RateLimitError).retryAfterMs === 600_000);
    await assert.rejects(
      limited(2000),
      (e: unknown) => (e as RateLimitError).retryAfterMs === 2000,
    );
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '60' }), Date.now(), 1000), 1000);
    assert.throws(
      () =>
        new ChatCompletionsModel({ model: 'm', baseUrl: 'https://x.test', maxRetryAfterMs: -1 }),
      RangeError,
    );
  });

  it('validates the reply limits', () => {
    for (const key of ['maxToolCallChars', 'maxToolCalls', 'maxContentBlocks']) {
      assert.throws(
        () => new ChatCompletionsModel({ model: 'm', baseUrl: 'https://x.test', [key]: 0 }),
        RangeError,
      );
    }
    assert.ok(BaseModel);
  });
});

const anthropicStart = { type: 'message_start', message: { usage: { input_tokens: 1 } } };
const anthropicTool = (index: number, extra: JsonObject = {}) => [
  {
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', name: 'read', input: {}, ...extra },
  },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{}' } },
  { type: 'content_block_stop', index },
];
const anthropicEnd = [
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
];

describe('AnthropicModel reply limits and ids', () => {
  const run = (events: readonly unknown[], options: JsonObject = {}) =>
    collect(
      new AnthropicModel({
        apiKey: 'k',
        model: 'claude-x',
        ...options,
        fetch: fakeFetch(() => sseResponse(events)),
      }).stream({ messages: [userMessage('hi')], signal: signal() }),
    );

  it('makes an id for a tool call that has none, the same in deltas and the reply', async () => {
    const events = await run([anthropicStart, ...anthropicTool(0), ...anthropicEnd]);
    const call = done(events).message.content[0];
    assert.ok(call?.type === 'tool_call');
    assert.match(call.id, /^call_\w+$/);
    for (const e of events) if (e.type === 'tool_call_delta') assert.equal(e.id, call.id);
  });

  it('applies configured call, block and argument limits', async () => {
    const two = [anthropicStart, ...anthropicTool(0), ...anthropicTool(1), ...anthropicEnd];
    await run(two);
    await assert.rejects(run(two, { maxToolCalls: 1 }), invalidResponse);
    await assert.rejects(run(two, { maxContentBlocks: 1 }), invalidResponse);
    await assert.rejects(run(two, { maxToolCallChars: 1 }), invalidResponse);
  });
});

describe('BedrockModel reply checks', () => {
  const run = (list: readonly Uint8Array[], options: JsonObject = {}) =>
    collect(
      new BedrockModel({
        apiKey: 'k',
        model: 'us.anthropic.claude-sonnet-4-5-v1:0',
        region: 'us-east-1',
        ...options,
        fetch: fakeFetch(() => frames(list)),
      }).stream({ messages: [userMessage('hi')], signal: signal() }),
    );
  const stop = eventFrame('messageStop', { stopReason: 'tool_use' });
  const tool = (index: unknown, id?: string) => [
    eventFrame('contentBlockStart', {
      contentBlockIndex: index,
      start: { toolUse: { name: 'read', ...(id === undefined ? {} : { toolUseId: id }) } },
    }),
    eventFrame('contentBlockDelta', {
      contentBlockIndex: index,
      delta: { toolUse: { input: '{}' } },
    }),
  ];

  it('makes an id for a tool call that has none', async () => {
    const events = await run([...tool(0), stop]);
    const call = done(events).message.content[0];
    assert.ok(call?.type === 'tool_call');
    assert.match(call.id, /^call_\w+$/);
    for (const e of events) if (e.type === 'tool_call_delta') assert.equal(e.id, call.id);
  });

  it('maps error frames like exception frames, without their message', async () => {
    const error = (code: string) =>
      encodeEventStreamMessage(
        { ':message-type': 'error', ':error-code': code, ':error-message': 'private detail' },
        new Uint8Array(),
      );
    await assert.rejects(run([error('ThrottlingException')]), RateLimitError);
    for (const [code, retryable] of [
      ['InternalServerException', true],
      ['ServiceUnavailableException', true],
      ['AccessDeniedException', false],
      ['', false],
    ] as const) {
      await assert.rejects(
        run([error(code)]),
        (e: unknown) =>
          e instanceof ProviderError &&
          e.retryable === retryable &&
          !e.message.includes('private detail'),
      );
    }
  });

  it('rejects invalid block indexes', async () => {
    for (const index of [-1, 1.5, '0', undefined]) {
      await assert.rejects(run([...tool(index, 'a'), stop]), invalidResponse);
    }
    await assert.rejects(
      run([eventFrame('contentBlockDelta', { contentBlockIndex: -2, delta: { text: 'x' } }), stop]),
      invalidResponse,
    );
  });

  it('applies configured call, block and argument limits', async () => {
    const two = [...tool(0, 'a'), ...tool(1, 'b'), stop];
    await run(two);
    await assert.rejects(run(two, { maxToolCalls: 1 }), invalidResponse);
    await assert.rejects(run(two, { maxContentBlocks: 1 }), invalidResponse);
    await assert.rejects(run(two, { maxToolCallChars: 1 }), invalidResponse);
  });

  it('checks the endpoint like every other base URL', () => {
    const build = (endpoint: string) =>
      new BedrockModel({ apiKey: 'k', model: 'm', region: 'us-east-1', endpoint });
    for (const bad of ['http://bedrock.test', 'https://u:p@bedrock.test', 'https://x.test/?a=1']) {
      assert.throws(() => build(bad), TypeError);
    }
    build('http://localhost:4566');
  });
});

describe('GeminiModel reply limits', () => {
  const call = (name: string) => ({ functionCall: { name, args: {} } });
  const run = (parts: readonly JsonObject[], options: JsonObject = {}) =>
    collect(
      new GeminiModel({
        apiKey: 'k',
        model: 'gemini-3-pro',
        ...options,
        fetch: fakeFetch(() =>
          sseResponse([
            { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] },
          ]),
        ),
      }).stream({ messages: [userMessage('hi')], signal: signal() }),
    );

  it('applies configured call, part and argument limits', async () => {
    const parts = [call('a'), { text: 'x' }, call('b')];
    await run(parts);
    await assert.rejects(run(parts, { maxToolCalls: 1 }), invalidResponse);
    await assert.rejects(run(parts, { maxContentBlocks: 2 }), invalidResponse);
    await assert.rejects(run(parts, { maxToolCallChars: 1 }), invalidResponse);
  });
});

describe('ChatCompletionsModel reply limits', () => {
  const run = (options: JsonObject) =>
    collect(
      new ChatCompletionsModel({
        model: 'm',
        baseUrl: 'https://example.test',
        ...options,
        fetch: fakeFetch(() =>
          sseResponse(
            [
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        { index: 0, id: 'a', function: { name: 'x', arguments: '{}' } },
                        { index: 1, id: 'b', function: { name: 'y', arguments: '{}' } },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              },
            ],
            true,
          ),
        ),
      }).stream({ messages: [userMessage('hi')], signal: signal() }),
    );

  it('applies configured call and argument limits', async () => {
    await run({});
    await assert.rejects(run({ maxToolCalls: 1 }), invalidResponse);
    await assert.rejects(run({ maxToolCallChars: 1 }), invalidResponse);
  });
});

describe('parseToolArguments', () => {
  it('takes a size limit, defaulting to one million characters', async () => {
    const { parseToolArguments } = await import('../src/messages.ts');
    assert.deepEqual(parseToolArguments('{"a":1}', 7), { arguments: { a: 1 } });
    assert.match(parseToolArguments('{"a":1}', 6).argumentsError ?? '', /too large/);
    const big = `{"a":"${'x'.repeat(1_000_000)}"}`;
    assert.match(parseToolArguments(big).argumentsError ?? '', /too large/);
    assert.deepEqual(Object.keys(parseToolArguments(big, 2_000_000).arguments), ['a']);
  });

  it('lets a provider accept calls larger than the default when configured', async () => {
    const args = `{"a":"${'x'.repeat(1_000_001)}"}`;
    const events = await collect(
      new ChatCompletionsModel({
        model: 'm',
        baseUrl: 'https://example.test',
        maxToolCallChars: 2_000_000,
        fetch: fakeFetch(() =>
          sseResponse(
            [
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [{ index: 0, id: 'a', function: { name: 'x', arguments: args } }],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              },
            ],
            true,
          ),
        ),
      }).stream({ messages: [userMessage('hi')], signal: signal() }),
    );
    const call = done(events).message.content[0];
    assert.ok(call?.type === 'tool_call' && call.argumentsError === undefined);
  });
});

describe('maxOutputTokens validation', () => {
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    it(`refuses maxOutputTokens ${bad} on Bedrock and Gemini`, () => {
      assert.throws(
        () =>
          new BedrockModel({ apiKey: 'k', model: 'm', region: 'us-east-1', maxOutputTokens: bad }),
        RangeError,
      );
      assert.throws(
        () => new GeminiModel({ apiKey: 'k', model: 'gemini-3-pro', maxOutputTokens: bad }),
        RangeError,
      );
    });
  }
});

it('keeps bounded request snapshots and sequences replies independently of history', async () => {
  const model = new ScriptedModel(
    ['first', 'second', 'third'].map((s) => textReply(s)),
    { maxRequests: 1 },
  );
  const controller = new AbortController();
  const request = { messages: [userMessage('original')], signal: controller.signal };
  await collect(model.stream(request));
  const snapshot = model.requests;
  request.messages[0] = userMessage('next');
  assert.equal(snapshot[0]?.signal, controller.signal);
  assert.deepEqual(snapshot[0]?.messages, [userMessage('original')]);
  Reflect.set(snapshot[0]!.messages, 0, userMessage('edited'));
  snapshot.pop();
  assert.deepEqual(model.requests[0]?.messages, [userMessage('original')]);
  for (const expected of ['second', 'third']) {
    const [event] = await collect(model.stream(request));
    assert.equal(event?.type === 'text' && event.text, expected);
    assert.equal(model.requests.length, 1);
  }
  await assert.rejects(collect(model.stream(request)), { code: 'script_exhausted' });
  await model[Symbol.asyncDispose]();
  assert.deepEqual(model.requests, []);
  await assert.rejects(collect(model.stream(request)), { code: 'closed' });
});

it('passes the absolute call index to scripted callbacks after eviction', async () => {
  const model = new ScriptedModel((_request, index) => textReply(String(index)), {
    maxRequests: 1,
  });
  for (const expected of ['0', '1', '2']) {
    const [event] = await collect(model.stream({ messages: [], signal: signal() }));
    assert.equal(event?.type === 'text' && event.text, expected);
    assert.equal(model.requests.length, 1);
  }
});

it('bounds fallback models and validates each before accepting the chain', () => {
  const model = new ScriptedModel(() => textReply('ok'));
  assert.throws(() => new FallbackModel([model, model], { maxModels: 1 }), RangeError);
  assert.throws(() => new FallbackModel([model, {} as typeof model]), TypeError);
  assert.equal(new FallbackModel([model], { maxModels: 1 }).models.length, 1);
});

it('limits events consumed by the model conformance suite', async () => {
  const create = () => new ScriptedModel(() => textReply('ok'));
  const checks = modelConformance(create, { maxEvents: 1 });
  await assert.rejects(checks[0]!.run(), { code: 'conformance_failed' });
  await assert.rejects(checks[1]!.run(), { code: 'conformance_failed' });
});

it('propagates a caller cancellation into a running model conformance check', async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  const checks = modelConformance(
    () =>
      new ScriptedModel((request) => {
        received = request.signal;
        controller.abort();
        return textReply('ok');
      }),
  );
  await assert.rejects(
    checks[0]!.run(controller.signal),
    (error) => error === controller.signal.reason,
  );
  assert.equal(received?.aborted, true);
});
