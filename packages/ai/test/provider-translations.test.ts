import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { JsonObject } from '@tokenfold/util';
import {
  ContextOverflowError,
  complete,
  InvalidResponseError,
  type Message,
  ProviderError,
  parseMessage,
  RateLimitError,
  toolCalls,
} from '../src/index.ts';
import {
  AnthropicModel,
  wireMessages as anthropicMessages,
  claudeThinking,
} from '../src/providers/anthropic.ts';
import { ChatCompletionsModel, wireMessages as chatMessages } from '../src/providers/openai.ts';

const request = () => ({ messages: [], signal: new AbortController().signal });

function streamFetch(events: readonly unknown[]): typeof fetch {
  const data = events
    .map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
    .join('');
  return async () => new Response(data, { headers: { 'content-type': 'text/event-stream' } });
}

function anthropic(events: readonly unknown[]): AnthropicModel {
  return new AnthropicModel({ model: 'claude', apiKey: 'test', fetch: streamFetch(events) });
}

function chat(events: readonly unknown[], requireFinishReason = true): ChatCompletionsModel {
  return new ChatCompletionsModel({
    model: 'chat',
    baseUrl: 'https://chat.example',
    fetch: streamFetch(events),
    compat: { requireFinishReason },
  });
}

const start = { type: 'message_start' };
const text = {
  type: 'content_block_start',
  index: 0,
  content_block: { type: 'text', text: 'answer' },
};
const close = { type: 'content_block_stop', index: 0 };
const end = { type: 'message_stop' };

describe('Anthropic message framing', () => {
  const invalid: [string, unknown[], RegExp][] = [
    ['repeated message start', [start], /second message_start/],
    ['negative block index', [{ ...text, index: -1 }], /invalid content block index/],
    ['duplicate block index', [text, text], /duplicate or excess content block/],
    [
      'unsupported block',
      [{ ...text, content_block: { type: 'unknown' } }],
      /unsupported content block/,
    ],
    [
      'delta after close',
      [
        text,
        close,
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'late' } },
      ],
      /delta for an inactive block/,
    ],
    [
      'signature on text',
      [
        text,
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'signature_delta', signature: 'sig' },
        },
      ],
      /does not fit its block/,
    ],
    ['duplicate stop', [text, close, close], /stop for an inactive block/],
    ['open block at message stop', [text, end], /ended with an open block/],
  ];
  for (const [name, events, detail] of invalid) {
    it(`rejects ${name}`, async () => {
      await assert.rejects(
        complete(anthropic([start, ...events]), request()),
        (error: unknown) => error instanceof InvalidResponseError && detail.test(error.message),
      );
    });
  }

  it('bounds tool arguments accumulated over multiple blocks of stream data', async () => {
    const piece = {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: 'x'.repeat(500_001) },
    };
    await assert.rejects(
      complete(
        anthropic([
          start,
          { ...text, content_block: { type: 'tool_use', id: 't', name: 'read' } },
          piece,
          piece,
        ]),
        request(),
      ),
      (error: unknown) =>
        error instanceof InvalidResponseError && /arguments are too large/.test(error.message),
    );
  });

  it('forwards tool choices and leaves unknown stop reasons unspecified', async () => {
    const payloads: JsonObject[] = [];
    const model = new AnthropicModel({
      model: 'claude',
      apiKey: 'test',
      cacheRetention: 'none',
      fetch: streamFetch([
        start,
        { type: 'message_delta', delta: { stop_reason: 'future_reason' } },
        end,
      ]),
      onPayload(payload) {
        payloads.push(payload);
        return undefined;
      },
    });
    for (const toolChoice of ['auto', 'none', { name: 'inspect' }] as const) {
      const { message } = await complete(model, {
        ...request(),
        tools: [{ name: 'inspect', description: 'Inspect', parameters: { type: 'object' } }],
        toolChoice,
      });
      assert.equal(message.stopReason, undefined);
    }
    assert.deepEqual(
      payloads.map((body) => body.tool_choice),
      [{ type: 'auto' }, { type: 'none' }, { type: 'tool', name: 'inspect' }],
    );
  });

  it('maps off and xhigh reasoning to the controls each Claude family supports', () => {
    for (const id of ['claude-sonnet-4-6', 'claude-opus-5', 'claude-haiku-5-5']) {
      assert.deepEqual(claudeThinking(id, 'off', 8000), {
        thinking: { type: 'disabled' },
        output_config: { effort: 'low' },
      });
    }
    for (const id of ['claude-opus-5-5', 'claude-experimental']) {
      assert.deepEqual(claudeThinking(id, 'off', 8000), {
        thinking: { type: 'adaptive', display: 'summarized' },
        output_config: { effort: 'low' },
      });
    }
    assert.deepEqual(claudeThinking('claude-opus-4-7', 'xhigh', 8000).output_config, {
      effort: 'xhigh',
    });
  });

  it('retains initial blocks in index order across citations and relay frames', async () => {
    const model = anthropic([
      'relay heartbeat',
      null,
      { relay: true },
      start,
      { ...text, index: 2 },
      { ...close, index: 2 },
      { ...text, index: 1, content_block: { type: 'thinking', thinking: 'initial' } },
      { ...close, index: 1 },
      { ...text, content_block: { type: 'tool_use', id: 't', name: 'read', input: { path: 'a' } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'citations_delta' } },
      close,
      { type: 'message_delta', delta: { stop_reason: 'pause_turn' } },
      end,
    ]);
    const { message, usage } = await complete(model, request());
    assert.equal(message.stopReason, 'stop');
    assert.equal(usage, undefined);
    assert.deepEqual(message.content, [
      { type: 'tool_call', id: 't', name: 'read', arguments: { path: 'a' } },
      { type: 'reasoning', text: 'initial' },
      { type: 'text', text: 'answer' },
    ]);
  });

  it('translates error and refusal outcomes', async () => {
    await assert.rejects(
      complete(anthropic([{ type: 'error', error: { type: 'rate_limit_error' } }]), request()),
      RateLimitError,
    );
    await assert.rejects(
      complete(anthropic([{ type: 'error', error: { type: 'request_too_large' } }]), request()),
      ContextOverflowError,
    );
    await assert.rejects(
      complete(
        anthropic([
          start,
          { type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' } },
        ]),
        request(),
      ),
      ContextOverflowError,
    );
    await assert.rejects(
      complete(
        anthropic([
          { type: 'error', error: { type: 'sensitive content', message: 'sensitive content' } },
        ]),
        request(),
      ),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.code === 'stream_error' &&
        !error.retryable &&
        !error.message.includes('sensitive content'),
    );
    const { message } = await complete(
      anthropic([start, { type: 'message_delta', delta: { stop_reason: 'refusal' } }, end]),
      request(),
    );
    assert.equal(message.stopReason, 'refusal');
  });

  it('encodes image-only turns and successful tool attachments for each vision setting', () => {
    const image = { type: 'image', mimeType: 'image/png', data: 'aQ==' } as const;
    const history: Message[] = [
      { role: 'user', content: [image] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '', redacted: 'opaque' },
          { type: 'text', text: '  ' },
          { type: 'tool_call', id: 't', name: 'capture', arguments: {} },
        ],
      },
      { role: 'tool', callId: 't', content: [image] },
    ];
    const picture = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aQ==' },
    };
    const replay = {
      role: 'assistant',
      content: [
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'tool_use', id: 't', name: 'capture', input: {} },
      ],
    };
    const result = { type: 'tool_result', tool_use_id: 't', is_error: false };
    assert.deepEqual(anthropicMessages(history, true), [
      { role: 'user', content: [picture] },
      replay,
      {
        role: 'user',
        content: [
          { ...result, content: [{ type: 'text', text: '[See attached images.]' }, picture] },
        ],
      },
    ]);
    assert.deepEqual(anthropicMessages(history, false), [
      { role: 'user', content: [{ type: 'text', text: '<empty>' }] },
      replay,
      { role: 'user', content: [{ ...result, content: '[no output]' }] },
    ]);
  });
});

const choice = (delta: JsonObject) => ({ choices: [{ delta }] });
describe('Chat Completions stream translation', () => {
  it('preserves distinct generated tool call ids when a conversation resumes', async () => {
    const events = [
      choice({ tool_calls: [{ function: { name: 'read', arguments: '{}' } }] }),
      '[DONE]',
    ];
    const history: Message[] = [];
    const ids: string[] = [];
    for (let turn = 0; turn < 2; turn++) {
      const { message } = await complete(chat(events, false), { ...request(), messages: history });
      const [call] = toolCalls(message);
      assert.ok(call);
      ids.push(call.id);
      history.push(message, {
        role: 'tool',
        callId: call.id,
        content: [{ type: 'text', text: 'ok' }],
      });
    }
    assert.notEqual(ids[0], ids[1]);
    const restored = history.map((message) => parseMessage(JSON.parse(JSON.stringify(message))));
    const wire = chatMessages(undefined, restored, true);
    for (const [turn, id] of ids.entries()) {
      assert.deepEqual(wire[turn * 2]?.tool_calls, [
        { id, type: 'function', function: { name: 'read', arguments: '{}' } },
      ]);
      assert.equal(wire[turn * 2 + 1]?.tool_call_id, id);
    }
  });

  it('matches indexless tool fragments by id across reordered chunks', async () => {
    const call = (id: string, name: string, args: string) => ({
      id,
      function: { name, arguments: args },
    });
    const { message } = await complete(
      chat(
        [
          choice({ tool_calls: [call('a', 'first', '{"a":')] }),
          choice({ tool_calls: [call('b', 'sec', '{"b":')] }),
          choice({ tool_calls: [call('b', 'ond', '2}'), call('a', 'first', '1}')] }),
          '[DONE]',
        ],
        false,
      ),
      request(),
    );
    assert.equal(message.stopReason, 'tool_calls');
    assert.deepEqual(message.content, [
      { type: 'tool_call', id: 'a', name: 'first', arguments: { a: 1 } },
      { type: 'tool_call', id: 'b', name: 'second', arguments: { b: 2 } },
    ]);
  });

  it('accepts an optional finish reason only after a completion marker', async () => {
    const frame = choice({ content: 'part' });
    const { message } = await complete(chat([null, frame, '[DONE]'], false), request());
    assert.equal(message.stopReason, undefined);
    assert.deepEqual(message.content, [{ type: 'text', text: 'part' }]);
    await assert.rejects(
      complete(chat([frame], false), request()),
      (error: unknown) =>
        error instanceof ProviderError && error.code === 'incomplete' && error.retryable,
    );
  });

  it('reads usage from a choice and drops detail counts that exceed their totals', async () => {
    const { usage, message } = await complete(
      chat([
        {
          choices: [
            {
              finish_reason: 'content_filter',
              usage: {
                prompt_tokens: 3,
                completion_tokens: 2,
                prompt_cache_hit_tokens: 1,
                prompt_tokens_details: { cache_write_tokens: 4 },
                completion_tokens_details: { reasoning_tokens: 3 },
              },
            },
          ],
        },
        '[DONE]',
      ]),
      request(),
    );
    assert.equal(message.stopReason, 'refusal');
    assert.deepEqual(usage, { inputTokens: 3, outputTokens: 2, cachedInputTokens: 1 });
  });

  it('rejects malformed chunks, invalid call slots and oversized arguments', async () => {
    for (const event of [
      'bad JSON',
      42,
      choice({ tool_calls: [null] }),
      choice({ tool_calls: [{ index: 128 }] }),
      choice({ tool_calls: [{ function: { arguments: 'x'.repeat(1_000_001) } }] }),
    ]) {
      await assert.rejects(complete(chat([event]), request()), InvalidResponseError);
    }
  });

  it('maps streamed rate and context limits and distinguishes permanent failures', async () => {
    await assert.rejects(
      complete(chat([{ error: { type: 'rate_limit' } }]), request()),
      RateLimitError,
    );
    await assert.rejects(
      complete(chat([{ error: { message: 'too many tokens' } }]), request()),
      ContextOverflowError,
    );
    await assert.rejects(
      complete(
        chat([{ choices: [{ finish_reason: 'model_context_window_exceeded' }] }]),
        request(),
      ),
      ContextOverflowError,
    );
    await assert.rejects(
      complete(
        chat([{ error: { code: 'sensitive content', message: 'sensitive content' } }]),
        request(),
      ),
      (error: unknown) =>
        error instanceof ProviderError &&
        error.code === 'stream_error' &&
        !error.retryable &&
        !error.message.includes('sensitive content'),
    );
  });
});
