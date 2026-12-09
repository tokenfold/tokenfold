import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { StrictSchemaTransform, s } from '@tokenfold/schema';
import { type Clock, type JsonObject, ManualClock } from '@tokenfold/util';
import {
  type AssistantMessage,
  ContextOverflowError,
  complete,
  type Message,
  type ModelEvent,
  ProviderError,
  RateLimitError,
  userMessage,
} from '../src/index.ts';
import { AnthropicModel, claudeThinking } from '../src/providers/anthropic.ts';
import {
  BedrockModel,
  crc32,
  EventStreamDecoder,
  encodeEventStreamMessage,
  SigV4Signer,
} from '../src/providers/bedrock.ts';
import { GeminiModel, geminiSchema, thinkingConfig } from '../src/providers/google.ts';
import { ChatCompletionsModel } from '../src/providers/openai.ts';
import { modelConformance } from '../src/testing.ts';

const encoder = new TextEncoder();
const signal = (): AbortSignal => new AbortController().signal;

interface Sent {
  url: string;
  headers: Headers;
  body: JsonObject;
}

function fakeFetch(respond: (sent: Sent) => Response): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const request = {
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as JsonObject,
    };
    sent.push(request);
    return respond(request);
  }) as typeof fetch;
  return { fetch: fn, sent };
}

function chunked(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= bytes.length) c.close();
      else {
        c.enqueue(bytes.slice(at, at + size));
        at += size;
      }
    },
  });
}

/** An SSE response of JSON events, delivered in small pieces. */
function sseResponse(events: readonly unknown[], withType = false): Response {
  const text = events
    .map(
      (e) =>
        `${withType && typeof e === 'object' && e !== null && 'type' in e ? `event: ${(e as { type: string }).type}\n` : ''}data: ${JSON.stringify(e)}\n\n`,
    )
    .join('');
  return new Response(chunked(encoder.encode(text), 11), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function collect(stream: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const out: ModelEvent[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

const doneOf = (events: readonly ModelEvent[]): Extract<ModelEvent, { type: 'done' }> => {
  const last = events.at(-1);
  assert.equal(last?.type, 'done');
  return last as Extract<ModelEvent, { type: 'done' }>;
};

// ── Anthropic ───────────────────────────────────────────────────────────────

const anthropicReply = [
  {
    type: 'message_start',
    message: {
      id: 'msg_1',
      usage: {
        input_tokens: 50,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 100,
        cache_creation: { ephemeral_1h_input_tokens: 40 },
        output_tokens: 1,
      },
    },
  },
  { type: 'ping' },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'Check the file.' },
  },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } },
  { type: 'content_block_stop', index: 0 },
  {
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} },
  },
  {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: '{"path"' },
  },
  {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'input_json_delta', partial_json: ':"a.ts"}' },
  },
  { type: 'content_block_stop', index: 1 },
  {
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'redacted_thinking', data: 'opaque' },
  },
  { type: 'content_block_stop', index: 2 },
  { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'Reading.' } },
  { type: 'content_block_stop', index: 3 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } },
  { type: 'message_stop' },
];

describe('AnthropicModel', () => {
  const create = (respond: (s: Sent) => Response, extra: Record<string, unknown> = {}) => {
    const fake = fakeFetch(respond);
    return {
      model: new AnthropicModel({
        apiKey: 'sk-ant',
        model: 'claude-opus-5-5',
        fetch: fake.fetch,
        ...extra,
      }),
      sent: fake.sent,
    };
  };

  it('streams thinking, tool calls, redacted thinking and text in their original order', async () => {
    const { model } = create(() => sseResponse(anthropicReply, true));
    const events = await collect(model.stream({ messages: [userMessage('go')], signal: signal() }));
    const done = doneOf(events);
    assert.deepEqual(done.message.content, [
      { type: 'reasoning', text: 'Check the file.', signature: 'sig-1' },
      { type: 'tool_call', id: 'toolu_1', name: 'read', arguments: { path: 'a.ts' } },
      { type: 'reasoning', text: '', redacted: 'opaque' },
      { type: 'text', text: 'Reading.' },
    ]);
    assert.equal(done.message.stopReason, 'tool_calls');
    assert.deepEqual(done.usage, {
      inputTokens: 1050,
      outputTokens: 30,
      cachedInputTokens: 900,
      cacheWriteTokens: 60,
      cacheWriteLongTokens: 40,
    });
    assert.ok(
      events.some((e) => e.type === 'usage'),
      'input usage is reported as soon as it is known',
    );
  });

  it('sends signed thinking back in place, drops unsigned thinking, and sets cache breakpoints', async () => {
    const { model, sent } = create(() => sseResponse(anthropicReply, true));
    const earlier: AssistantMessage = {
      role: 'assistant',
      model: 'claude-opus-5-5',
      content: [
        { type: 'reasoning', text: 'unsigned' },
        { type: 'tool_call', id: 'toolu_a', name: 'read', arguments: { path: 'x' } },
        { type: 'reasoning', text: 'between', signature: 'sig-b' },
        { type: 'tool_call', id: 'toolu_b', name: 'read', arguments: { path: 'y' } },
      ],
    };
    const history: Message[] = [
      userMessage('start'),
      earlier,
      { role: 'tool', callId: 'toolu_a', content: [{ type: 'text', text: 'X' }] },
      {
        role: 'tool',
        callId: 'toolu_b',
        isError: true,
        content: [{ type: 'image', mimeType: 'image/png', data: 'IMG' }],
      },
    ];
    await collect(
      model.stream({
        system: 'Be careful.',
        messages: history,
        tools: [
          {
            name: 'read',
            description: 'Read',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
          {
            name: 'both',
            description: 'Union root',
            parameters: { anyOf: [{ type: 'object' }], properties: {} },
          },
        ],
        toolChoice: 'required',
        reasoning: 'high',
        signal: signal(),
      }),
    );
    const { url, headers, body } = sent[0]!;
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(headers.get('x-api-key'), 'sk-ant');
    assert.equal(headers.get('anthropic-version'), '2023-06-01');
    assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepEqual(body.output_config, { effort: 'high' });
    assert.deepEqual(body.tool_choice, { type: 'any' });
    assert.deepEqual(body.system, [
      { type: 'text', text: 'Be careful.', cache_control: { type: 'ephemeral' } },
    ]);
    const tools = body.tools as JsonObject[];
    assert.deepEqual(tools[1]?.cache_control, { type: 'ephemeral' });
    assert.equal(
      (tools[1]!.input_schema as JsonObject).anyOf,
      undefined,
      'root unions are left out',
    );
    const messages = body.messages as JsonObject[];
    assert.deepEqual(messages[1]?.content, [
      { type: 'tool_use', id: 'toolu_a', name: 'read', input: { path: 'x' } },
      { type: 'thinking', thinking: 'between', signature: 'sig-b' },
      { type: 'tool_use', id: 'toolu_b', name: 'read', input: { path: 'y' } },
    ]);
    const results = messages[2]?.content as JsonObject[];
    assert.equal(results[1]?.is_error, true);
    assert.match(String(results[1]?.content), /See images below/);
    assert.equal(results[2]?.text, 'Images from the failed tool call toolu_b:');
    assert.deepEqual(results.at(-1)?.cache_control, { type: 'ephemeral' });
  });

  it('maps thinking settings by Claude family', () => {
    assert.deepEqual(claudeThinking('claude-sonnet-4-5', 'high', 32000), {
      thinking: { type: 'enabled', budget_tokens: 16384 },
    });
    assert.deepEqual(claudeThinking('claude-sonnet-4-5', 'off', 32000), {});
    assert.deepEqual(claudeThinking('claude-sonnet-4-5', 'high', 1500), {}, 'no room for a budget');
    assert.deepEqual(claudeThinking('claude-3-5-haiku', 'high', 8000), {});
    assert.deepEqual(claudeThinking('claude-opus-4-6', 'xhigh', 8000).output_config, {
      effort: 'max',
    });
    assert.deepEqual(claudeThinking('claude-sonnet-5-5', 'off', 8000), {
      thinking: { type: 'between_tools' },
      output_config: { effort: 'low' },
    });
    assert.deepEqual(claudeThinking('claude-opus-5-5', undefined, 8000), {
      thinking: { type: 'adaptive', display: 'summarized' },
    });
  });

  it('maps stream errors and refuses events out of order', async () => {
    const overloaded = [
      anthropicReply[0],
      { type: 'error', error: { type: 'overloaded_error', message: 'busy' } },
    ];
    await assert.rejects(
      collect(
        create(() => sseResponse(overloaded)).model.stream({ messages: [], signal: signal() }),
      ),
      (e: unknown) => e instanceof ProviderError && e.retryable,
    );
    const tooBig = [
      anthropicReply[0],
      {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'prompt is too long: 300000 tokens' },
      },
    ];
    await assert.rejects(
      collect(create(() => sseResponse(tooBig)).model.stream({ messages: [], signal: signal() })),
      ContextOverflowError,
    );
    const early = [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ];
    await assert.rejects(
      collect(create(() => sseResponse(early)).model.stream({ messages: [], signal: signal() })),
      /before message_start/,
    );
    await assert.rejects(
      collect(
        create(() => sseResponse([anthropicReply[0]])).model.stream({
          messages: [],
          signal: signal(),
        }),
      ),
      (e: unknown) => e instanceof ProviderError && e.code === 'incomplete',
    );
  });

  it('marks calls cut off by max_tokens', async () => {
    const cut = [
      anthropicReply[0],
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 't', name: 'write', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"text":"ab' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
      { type: 'message_stop' },
    ];
    const { message } = await complete(create(() => sseResponse(cut)).model, {
      messages: [],
      signal: signal(),
    });
    assert.equal(message.stopReason, 'length');
    assert.match(
      message.content[0]?.type === 'tool_call' ? (message.content[0].argumentsError ?? '') : '',
      /cut off/,
    );
  });

  it('turns caching off on request and validates options', async () => {
    const { model, sent } = create(() => sseResponse(anthropicReply), { cacheRetention: 'long' });
    await collect(model.stream({ system: 's', messages: [userMessage('x')], signal: signal() }));
    assert.deepEqual((sent[0]!.body.system as JsonObject[])[0]?.cache_control, {
      type: 'ephemeral',
      ttl: '1h',
    });
    await collect(
      model.stream({ system: 's', messages: [userMessage('x')], cache: false, signal: signal() }),
    );
    assert.equal((sent[1]!.body.system as JsonObject[])[0]?.cache_control, undefined);
    assert.throws(() => new AnthropicModel({ apiKey: '', model: 'm' }), /apiKey/);
    assert.throws(
      () => new AnthropicModel({ apiKey: 'k', model: 'm', cacheRetention: 'forever' as never }),
      /cacheRetention/,
    );
  });
});

// ── Gemini ──────────────────────────────────────────────────────────────────

const geminiReply = [
  { candidates: [{ content: { role: 'model', parts: [{ text: 'Thinking ', thought: true }] } }] },
  {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text: 'hard.', thought: true, thoughtSignature: 'ts-1' }],
        },
      },
    ],
  },
  { candidates: [{ content: { role: 'model', parts: [{ text: 'Calling ' }] } }] },
  { candidates: [{ content: { role: 'model', parts: [{ text: 'a tool.' }] } }] },
  {
    candidates: [
      {
        content: {
          role: 'model',
          parts: [
            {
              functionCall: { id: 'fc-1', name: 'read', args: { path: 'a' } },
              thoughtSignature: 'ts-2',
            },
          ],
        },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: {
      promptTokenCount: 40,
      candidatesTokenCount: 10,
      thoughtsTokenCount: 5,
      cachedContentTokenCount: 20,
    },
  },
];

describe('GeminiModel', () => {
  const create = (respond: (s: Sent) => Response, extra: Record<string, unknown> = {}) => {
    const fake = fakeFetch(respond);
    return {
      model: new GeminiModel({
        apiKey: 'g-key',
        model: 'models/gemini-3-pro',
        fetch: fake.fetch,
        ...extra,
      }),
      sent: fake.sent,
    };
  };

  it('streams thoughts, text and calls, keeping raw parts for replay', async () => {
    const { model, sent } = create(() => sseResponse(geminiReply));
    const done = doneOf(
      await collect(model.stream({ messages: [userMessage('hi')], signal: signal() })),
    );
    assert.equal(
      sent[0]!.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse',
    );
    assert.equal(sent[0]!.headers.get('x-goog-api-key'), 'g-key');
    assert.deepEqual(done.message.content, [
      { type: 'reasoning', text: 'Thinking hard.' },
      { type: 'text', text: 'Calling a tool.' },
      { type: 'tool_call', id: 'fc-1', name: 'read', arguments: { path: 'a' } },
    ]);
    assert.equal(done.message.stopReason, 'tool_calls');
    assert.equal(done.message.replay?.provider, 'google');
    assert.deepEqual(done.usage, {
      inputTokens: 40,
      outputTokens: 15,
      cachedInputTokens: 20,
      reasoningTokens: 5,
    });
  });

  it('sends replay parts back unchanged to the same model and rebuilt to another', async () => {
    const { model } = create(() => sseResponse(geminiReply));
    const done = doneOf(
      await collect(model.stream({ messages: [userMessage('hi')], signal: signal() })),
    );
    const history: Message[] = [
      userMessage('hi'),
      done.message,
      { role: 'tool', callId: 'fc-1', content: [{ type: 'text', text: 'file text' }] },
    ];
    const same = create(() => sseResponse(geminiReply));
    await collect(same.model.stream({ messages: history, signal: signal() }));
    const contents = same.sent[0]!.body.contents as JsonObject[];
    assert.deepEqual(contents[1]?.parts, done.message.replay?.data);
    assert.deepEqual(contents[2]?.parts, [
      { functionResponse: { id: 'fc-1', name: 'read', response: { output: 'file text' } } },
    ]);
    const other = create(() => sseResponse(geminiReply), { model: 'gemini-2.5-flash' });
    await collect(other.model.stream({ messages: history, signal: signal() }));
    const rebuilt = other.sent[0]!.body.contents as JsonObject[];
    assert.deepEqual(rebuilt[1]?.parts, [
      { text: 'Calling a tool.' },
      { functionCall: { name: 'read', args: { path: 'a' }, id: 'fc-1' } },
    ]);
  });

  it('never sends ids it made itself and reports blocked prompts as refusals', async () => {
    const noIds = [
      {
        candidates: [
          {
            content: { parts: [{ functionCall: { name: 'list', args: {} } }] },
            finishReason: 'STOP',
          },
        ],
      },
    ];
    const { model } = create(() => sseResponse(noIds), { model: 'gemini-2.5-flash' });
    const done = doneOf(await collect(model.stream({ messages: [], signal: signal() })));
    const call = done.message.content[0];
    assert.ok(call?.type === 'tool_call' && call.id.startsWith('gcall_'));
    const next = create(() => sseResponse(noIds), { model: 'gemini-2.5-flash' });
    await collect(
      next.model.stream({
        messages: [done.message, { role: 'tool', callId: call.id, content: [] }],
        signal: signal(),
      }),
    );
    const response = ((next.sent[0]!.body.contents as JsonObject[])[1]!.parts as JsonObject[])[0]!
      .functionResponse as JsonObject;
    assert.equal(response.id, undefined);
    assert.equal(response.name, 'list');
    const blocked = create(() => sseResponse([{ promptFeedback: { blockReason: 'SAFETY' } }]));
    const refusal = doneOf(await collect(blocked.model.stream({ messages: [], signal: signal() })));
    assert.equal(refusal.message.stopReason, 'refusal');
  });

  it('maps thinking levels and converts schemas', () => {
    assert.deepEqual(thinkingConfig('gemini-3-pro', 'off'), {
      thinkingLevel: 'low',
      includeThoughts: false,
    });
    assert.deepEqual(thinkingConfig('gemini-3-flash', 'medium'), {
      thinkingLevel: 'medium',
      includeThoughts: true,
    });
    assert.deepEqual(thinkingConfig('gemini-2.5-pro', 'off'), {
      thinkingBudget: 128,
      includeThoughts: true,
    });
    assert.deepEqual(thinkingConfig('gemini-2.5-flash', 'off'), {
      thinkingBudget: 0,
      includeThoughts: false,
    });
    assert.deepEqual(geminiSchema({ type: 'object', properties: { kind: { const: 'a' } } }), {
      type: 'object',
      properties: { kind: { enum: ['a'] } },
    });
  });

  it('maps stream errors', async () => {
    const busy = [{ error: { code: 503, status: 'UNAVAILABLE', message: 'try later' } }];
    await assert.rejects(
      collect(create(() => sseResponse(busy)).model.stream({ messages: [], signal: signal() })),
      (e: unknown) => e instanceof ProviderError && e.retryable,
    );
    const limited = [{ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'slow down' } }];
    await assert.rejects(
      collect(create(() => sseResponse(limited)).model.stream({ messages: [], signal: signal() })),
      RateLimitError,
    );
  });
});

// ── Bedrock ─────────────────────────────────────────────────────────────────

function eventFrame(type: string, payload: unknown): Uint8Array {
  return encodeEventStreamMessage(
    { ':message-type': 'event', ':event-type': type, ':content-type': 'application/json' },
    encoder.encode(JSON.stringify(payload)),
  );
}

function eventStreamResponse(frames: readonly Uint8Array[]): Response {
  const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const f of frames) {
    all.set(f, at);
    at += f.length;
  }
  return new Response(chunked(all, 13), {
    headers: { 'content-type': 'application/vnd.amazon.eventstream' },
  });
}

const bedrockReply = [
  eventFrame('messageStart', { role: 'assistant' }),
  eventFrame('contentBlockDelta', {
    contentBlockIndex: 0,
    delta: { reasoningContent: { text: 'Plan.' } },
  }),
  eventFrame('contentBlockDelta', {
    contentBlockIndex: 0,
    delta: { reasoningContent: { signature: 'bsig' } },
  }),
  eventFrame('contentBlockDelta', { contentBlockIndex: 1, delta: { text: 'Using a tool.' } }),
  eventFrame('contentBlockStart', {
    contentBlockIndex: 2,
    start: { toolUse: { toolUseId: 'tu-1', name: 'read' } },
  }),
  eventFrame('contentBlockDelta', {
    contentBlockIndex: 2,
    delta: { toolUse: { input: '{"path":' } },
  }),
  eventFrame('contentBlockDelta', { contentBlockIndex: 2, delta: { toolUse: { input: '"b"}' } } }),
  eventFrame('messageStop', { stopReason: 'tool_use' }),
  eventFrame('metadata', {
    usage: {
      inputTokens: 10,
      outputTokens: 7,
      cacheReadInputTokens: 100,
      cacheWriteInputTokens: 5,
    },
  }),
];

const fixedClock = (iso: string): Clock => new ManualClock(Date.parse(iso));

describe('BedrockModel', () => {
  const credentials = () => ({
    accessKeyId: 'AKID',
    secretAccessKey: 'SECRET',
    sessionToken: 'TOKEN',
  });
  const model = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';

  it('signs with SigV4, encodes the model id, and parses the event stream', async () => {
    const fake = fakeFetch(() => eventStreamResponse(bedrockReply));
    const bedrock = new BedrockModel({
      model,
      region: 'us-west-2',
      credentials,
      fetch: fake.fetch,
    });
    const done = doneOf(
      await collect(
        bedrock.stream({
          system: 'sys',
          messages: [userMessage('hi')],
          reasoning: 'medium',
          signal: signal(),
        }),
      ),
    );
    const { url, headers, body } = fake.sent[0]!;
    assert.equal(
      url,
      'https://bedrock-runtime.us-west-2.amazonaws.com/model/us.anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse-stream',
    );
    assert.match(
      headers.get('authorization') ?? '',
      /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-west-2\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    );
    assert.equal(headers.get('x-amz-security-token'), 'TOKEN');
    assert.deepEqual(body.additionalModelRequestFields, {
      thinking: { type: 'enabled', budget_tokens: 7168 },
    });
    assert.deepEqual(body.system, [{ text: 'sys' }, { cachePoint: { type: 'default' } }]);
    assert.deepEqual(done.message.content, [
      { type: 'reasoning', text: 'Plan.', signature: 'bsig' },
      { type: 'text', text: 'Using a tool.' },
      { type: 'tool_call', id: 'tu-1', name: 'read', arguments: { path: 'b' } },
    ]);
    assert.deepEqual(done.usage, {
      inputTokens: 115,
      outputTokens: 7,
      cachedInputTokens: 100,
      cacheWriteTokens: 5,
    });
  });

  it('sends Claude reasoning back in order and uses an API key as a bearer token', async () => {
    const fake = fakeFetch(() => eventStreamResponse(bedrockReply));
    const bedrock = new BedrockModel({
      model,
      region: 'us-east-1',
      apiKey: 'bedrock-key',
      fetch: fake.fetch,
    });
    const previous: AssistantMessage = {
      role: 'assistant',
      model,
      content: [
        { type: 'reasoning', text: 'Plan.', signature: 'bsig' },
        { type: 'tool_call', id: 'tu-1', name: 'read', arguments: { path: 'b' } },
      ],
    };
    await collect(
      bedrock.stream({
        messages: [
          userMessage('hi'),
          previous,
          { role: 'tool', callId: 'tu-1', content: [{ type: 'text', text: 'B' }] },
        ],
        signal: signal(),
      }),
    );
    const { headers, body } = fake.sent[0]!;
    assert.equal(headers.get('authorization'), 'Bearer bedrock-key');
    const messages = body.messages as JsonObject[];
    assert.deepEqual(messages[1]?.content, [
      { reasoningContent: { reasoningText: { text: 'Plan.', signature: 'bsig' } } },
      { toolUse: { toolUseId: 'tu-1', name: 'read', input: { path: 'b' } } },
    ]);
    assert.deepEqual(messages[2]?.content, [
      { toolResult: { toolUseId: 'tu-1', content: [{ text: 'B' }], status: 'success' } },
      { cachePoint: { type: 'default' } },
    ]);
  });

  it('maps exception frames and early ends', async () => {
    const throttled = encodeEventStreamMessage(
      { ':message-type': 'exception', ':exception-type': 'throttlingException' },
      encoder.encode('{"message":"slow"}'),
    );
    const fake = fakeFetch(() => eventStreamResponse([throttled]));
    const bedrock = new BedrockModel({
      model,
      region: 'us-east-1',
      apiKey: 'k',
      fetch: fake.fetch,
    });
    await assert.rejects(
      collect(bedrock.stream({ messages: [], signal: signal() })),
      RateLimitError,
    );
    const tooLong = encodeEventStreamMessage(
      { ':message-type': 'exception', ':exception-type': 'validationException' },
      encoder.encode('{"message":"Input is too long for requested model"}'),
    );
    const overflow = new BedrockModel({
      model,
      region: 'us-east-1',
      apiKey: 'k',
      fetch: fakeFetch(() => eventStreamResponse([tooLong])).fetch,
    });
    await assert.rejects(
      collect(overflow.stream({ messages: [], signal: signal() })),
      ContextOverflowError,
    );
    const early = new BedrockModel({
      model,
      region: 'us-east-1',
      apiKey: 'k',
      fetch: fakeFetch(() => eventStreamResponse(bedrockReply.slice(0, 3))).fetch,
    });
    await assert.rejects(
      collect(early.stream({ messages: [], signal: signal() })),
      (e: unknown) => e instanceof ProviderError && e.code === 'incomplete',
    );
  });

  it('validates its options', () => {
    assert.throws(() => new BedrockModel({ model, credentials }), /region/);
    assert.throws(() => new BedrockModel({ model, region: 'us-east-1' }), /exactly one/);
    assert.throws(
      () => new BedrockModel({ model, region: 'us-east-1', apiKey: 'k', credentials }),
      /exactly one/,
    );
    assert.throws(
      () => new BedrockModel({ model, region: 'us-east-1', apiKey: 'k', endpoint: 'http://x' }),
      /HTTPS/,
    );
    const arn = new BedrockModel({
      model: 'arn:aws:bedrock:eu-west-1:123456789012:inference-profile/eu.anthropic.claude-x',
      region: 'us-east-1',
      apiKey: 'k',
    });
    assert.equal(arn.region, 'eu-west-1');
  });
});

describe('SigV4Signer', () => {
  it('matches the AWS get-vanilla test vector', async () => {
    const signer = new SigV4Signer({
      region: 'us-east-1',
      service: 'service',
      credentials: () => ({
        accessKeyId: 'AKIDEXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      }),
      clock: fixedClock('2015-08-30T12:36:00Z'),
      contentHash: false,
    });
    const headers = await signer.sign({
      method: 'GET',
      url: 'https://example.amazonaws.com/',
      headers: new Headers(),
      body: '',
    });
    assert.equal(
      headers.get('authorization'),
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
    assert.equal(headers.get('x-amz-date'), '20150830T123600Z');
  });
});

describe('EventStreamDecoder', () => {
  it('honors cancellation between frames delivered in one read', async () => {
    const frame = eventFrame('a', { n: 1 });
    const combined = new Uint8Array(frame.length * 2);
    combined.set(frame);
    combined.set(frame, frame.length);
    const body = new Response(combined).body!;
    const controller = new AbortController();
    const frames = new EventStreamDecoder({ maxFrameBytes: frame.length }).decode(
      body,
      controller.signal,
    );
    assert.equal((await frames.next()).done, false);
    controller.abort(new Error('stop'));
    await assert.rejects(frames.next(), /stop/);
    assert.equal(body.locked, false);
  });

  it('decodes a batch larger than the per-frame limit and preserves earlier payloads', async () => {
    const frames = [eventFrame('a', 10), eventFrame('b', 20)];
    const joined = new Uint8Array(frames[0]!.length + frames[1]!.length);
    joined.set(frames[0]!);
    joined.set(frames[1]!, frames[0]!.length);
    const decoder = new EventStreamDecoder({
      maxFrameBytes: Math.max(...frames.map((f) => f.length)),
    });
    const payloads = [];
    for await (const event of decoder.decode(new Response(joined).body!))
      payloads.push(event.payload);
    assert.deepEqual(
      payloads.map((bytes) => new TextDecoder().decode(bytes)),
      ['10', '20'],
    );
  });

  it('decodes frames split across chunks and verifies checksums', async () => {
    const frames = [eventFrame('a', { n: 1 }), eventFrame('b', { n: 2 })];
    const messages = [];
    for await (const m of new EventStreamDecoder().decode(eventStreamResponse(frames).body!))
      messages.push(m);
    assert.deepEqual(
      messages.map((m) => [
        m.headers[':event-type'],
        JSON.parse(new TextDecoder().decode(m.payload)),
      ]),
      [
        ['a', { n: 1 }],
        ['b', { n: 2 }],
      ],
    );
    const corrupt = eventFrame('a', { n: 1 });
    corrupt[corrupt.length - 6]! ^= 0xff;
    await assert.rejects(async () => {
      for await (const _ of new EventStreamDecoder().decode(eventStreamResponse([corrupt]).body!)) {
        // drain
      }
    }, /checksum/);
    const truncated = eventFrame('a', { n: 1 }).slice(0, 20);
    await assert.rejects(async () => {
      for await (const _ of new EventStreamDecoder().decode(
        eventStreamResponse([truncated]).body!,
      )) {
        // drain
      }
    }, /inside a frame/);
    assert.equal(crc32(encoder.encode('123456789')), 0xcbf43926);
  });
});

// ── Strict tools across providers ───────────────────────────────────────────

describe('strict tools', () => {
  const tool = {
    name: 'search',
    description: 'Search',
    parameters: s.object({ query: s.string(), limit: s.optional(s.integer()) }) as JsonObject,
    strict: 'require' as const,
  };
  const reply = [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'c',
                function: { name: 'search', arguments: '{"query":"x","limit":null}' },
              },
            ],
          },
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ];

  it('sends the strict schema and restores omitted optionals', async () => {
    const fake = fakeFetch(() => sseResponse(reply));
    const model = new ChatCompletionsModel({
      baseUrl: 'https://llm.example/v1',
      model: 'm',
      fetch: fake.fetch,
      strictTools: new StrictSchemaTransform(),
    });
    const { message } = await complete(model, { messages: [], tools: [tool], signal: signal() });
    const sentTool = (fake.sent[0]!.body.tools as JsonObject[])[0]?.function as JsonObject;
    assert.equal(sentTool.strict, true);
    assert.deepEqual((sentTool.parameters as JsonObject).required, ['query', 'limit']);
    assert.deepEqual(message.content[0], {
      type: 'tool_call',
      id: 'c',
      name: 'search',
      arguments: { query: 'x' },
    });
  });

  it('fails a required strict tool when no transform is set, and sends a preferred one plainly', async () => {
    const model = new ChatCompletionsModel({
      baseUrl: 'https://llm.example/v1',
      model: 'm',
      fetch: fakeFetch(() => sseResponse(reply)).fetch,
    });
    await assert.rejects(
      complete(model, { messages: [], tools: [tool], signal: signal() }),
      (e: unknown) => e instanceof ProviderError && e.code === 'strict_unavailable',
    );
    const fake = fakeFetch(() => sseResponse(reply));
    const plain = new ChatCompletionsModel({
      baseUrl: 'https://llm.example/v1',
      model: 'm',
      fetch: fake.fetch,
    });
    await complete(plain, {
      messages: [],
      tools: [{ ...tool, strict: 'prefer' }],
      signal: signal(),
    });
    assert.equal(
      ((fake.sent[0]!.body.tools as JsonObject[])[0]!.function as JsonObject).strict,
      undefined,
    );
  });
});

// ── Conformance ─────────────────────────────────────────────────────────────

describe('Model conformance', () => {
  const suites = {
    AnthropicModel: () =>
      new AnthropicModel({
        apiKey: 'k',
        model: 'claude-opus-5-5',
        fetch: fakeFetch(() => sseResponse(anthropicReply)).fetch,
      }),
    GeminiModel: () =>
      new GeminiModel({
        apiKey: 'k',
        model: 'gemini-3-pro',
        fetch: fakeFetch(() => sseResponse(geminiReply)).fetch,
      }),
    BedrockModel: () =>
      new BedrockModel({
        model: 'us.anthropic.claude-sonnet-4-5-v1:0',
        region: 'us-east-1',
        apiKey: 'k',
        fetch: fakeFetch(() => eventStreamResponse(bedrockReply)).fetch,
      }),
  };
  for (const [name, create] of Object.entries(suites)) {
    for (const check of modelConformance(create)) it(`${name}: ${check.name}`, () => check.run());
  }
});
