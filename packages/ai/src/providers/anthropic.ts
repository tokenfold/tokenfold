import {
  isJsonObject,
  type JsonObject,
  randomId,
  requireInteger,
  requireOneOf,
} from '@tokenfold/util';
import {
  BaseModel,
  type BaseModelOptions,
  checkBaseUrl,
  checkCredential,
  type ProviderRequest,
} from '../base-model.ts';
import { wireCallId } from '../call-ids.ts';
import { ContextOverflowError } from '../errors/context-overflow-error.ts';
import { InvalidResponseError } from '../errors/invalid-response-error.ts';
import { ProviderError } from '../errors/provider-error.ts';
import { RateLimitError } from '../errors/rate-limit-error.ts';
import { forModel, messageText, parseToolArguments, sanitizeText } from '../messages.ts';
import { StrictToolPlan } from '../strict-tools.ts';
import type {
  AssistantMessage,
  ImagePart,
  Message,
  ModelEvent,
  ModelRequest,
  Part,
  StopReason,
  ToolSpec,
  Usage,
} from '../types.ts';
import { claudeThinking } from './claude.ts';

export { claudeThinking, isAdaptiveClaude, isClaude, legacyClaude } from './claude.ts';

export interface AnthropicOptions extends BaseModelOptions {
  apiKey: string;
  /** Where the Messages API is: `{baseUrl}/v1/messages`. Defaults to `https://api.anthropic.com`. */
  baseUrl?: string;
  /** Output limit when a request sets none. Defaults to `info.maxOutputTokens`, else 8192. */
  maxOutputTokens?: number;
  /** Prompt-cache lifetime: `short` (default, about five minutes), `long` (one hour) or `none`. */
  cacheRetention?: 'none' | 'short' | 'long';
}

const VERSION = '2023-06-01';
const EMPTY = '<empty>';
const CUT_OFF = 'The reply was cut off by the output limit before this call was complete.';

type Block =
  | { kind: 'text'; text: string; closed: boolean }
  | { kind: 'thinking'; text: string; signature: string; closed: boolean }
  | { kind: 'redacted'; data: string; closed: boolean }
  | { kind: 'tool'; id: string; name: string; json: string; initial: JsonObject; closed: boolean };

/**
 * Anthropic's Messages API with streaming. Thinking, text and tool calls keep their original
 * order, and signed or redacted thinking goes back unchanged to the model that produced it, as the
 * API requires. Prompt-cache breakpoints sit on the system prompt, the last tool and the newest
 * user turn, so each turn reuses the previous turn's prefix.
 */
export class AnthropicModel extends BaseModel {
  readonly provider = 'anthropic';
  readonly #apiKey: string;
  readonly #url: string;
  readonly #maxOutputTokens: number;
  readonly #cache: JsonObject | undefined;
  readonly #plans = new WeakMap<ModelRequest, StrictToolPlan>();

  constructor(options: AnthropicOptions) {
    super(options);
    this.#apiKey = checkCredential(options.apiKey, 'apiKey');
    this.#url = `${checkBaseUrl(options.baseUrl ?? 'https://api.anthropic.com')}/v1/messages`;
    this.#maxOutputTokens = requireInteger(
      options.maxOutputTokens ?? this.info.maxOutputTokens ?? 8192,
      'maxOutputTokens',
      { min: 1 },
    );
    const retention = requireOneOf(options.cacheRetention ?? 'short', 'cacheRetention', [
      'none',
      'short',
      'long',
    ]);
    this.#cache =
      retention === 'none'
        ? undefined
        : { type: 'ephemeral', ...(retention === 'long' ? { ttl: '1h' } : {}) };
  }

  protected request(request: ModelRequest): ProviderRequest {
    const maxTokens = request.maxOutputTokens ?? this.#maxOutputTokens;
    const marks = request.cache === false ? undefined : this.#cache;
    const tools = request.tools ?? [];
    const strict = new StrictToolPlan(this.provider, tools, this.strictTools);
    this.#plans.set(request, strict);
    const messages = wireMessages(forModel(request.messages, this.id), this.info.vision !== false);
    if (marks !== undefined) markLastUser(messages, marks);
    const system = request.system === undefined ? '' : sanitizeText(request.system);
    const body: JsonObject = {
      model: this.id,
      max_tokens: maxTokens,
      stream: true,
      ...claudeThinking(this.id, request.reasoning, maxTokens),
      ...(system === ''
        ? {}
        : { system: [{ type: 'text', text: system, ...(marks ? { cache_control: marks } : {}) }] }),
      messages,
      ...(tools.length > 0
        ? {
            tools: tools.map((tool, i) => ({
              name: tool.name,
              description: tool.description,
              input_schema: strict.isStrict(tool.name) ? strict.schema(tool) : rootSchema(tool),
              ...(strict.isStrict(tool.name) ? { strict: true } : {}),
              ...(marks && i === tools.length - 1 ? { cache_control: marks } : {}),
            })),
          }
        : {}),
      ...(request.toolChoice === undefined ? {} : { tool_choice: toolChoice(request.toolChoice) }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    };
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': VERSION,
      'x-api-key': this.#apiKey,
    });
    return { url: this.#url, headers, body };
  }

  protected async *parse(
    body: ReadableStream<Uint8Array>,
    request: ModelRequest,
  ): AsyncGenerator<ModelEvent> {
    const blocks = new Map<number, Block>();
    const counts: UsageCounts = {};
    let started = false;
    let calls = 0;
    let stop: string | undefined;
    for await (const raw of this.sse.decode(body, request.signal)) {
      let event: JsonObject;
      try {
        const parsed: unknown = JSON.parse(raw.data);
        // A relay may add frames of its own; every Messages event is an object with a type.
        if (!isJsonObject(parsed) || typeof parsed.type !== 'string') continue;
        event = parsed;
      } catch {
        continue;
      }
      const type = event.type as string;
      if (type === 'ping') continue;
      if (type === 'error') throw this.#streamError(event.error);
      if (type === 'message_start') {
        if (started) throw new InvalidResponseError(this.provider, 'a second message_start.');
        started = true;
        const message = isJsonObject(event.message) ? event.message : {};
        updateUsage(counts, message.usage);
        const early = usageOf(counts);
        if (early !== undefined) yield { type: 'usage', usage: early };
        continue;
      }
      if (!started) throw new InvalidResponseError(this.provider, 'an event before message_start.');
      if (type === 'content_block_start') {
        const index = blockIndex(event.index, this.provider);
        if (blocks.has(index) || blocks.size >= this.maxContentBlocks) {
          throw new InvalidResponseError(this.provider, 'a duplicate or excess content block.');
        }
        const block = isJsonObject(event.content_block) ? event.content_block : {};
        if (block.type === 'thinking') {
          const text = typeof block.thinking === 'string' ? block.thinking : '';
          const signature = typeof block.signature === 'string' ? block.signature : '';
          blocks.set(index, { kind: 'thinking', text, signature, closed: false });
          if (text !== '') yield { type: 'reasoning', index, text };
        } else if (block.type === 'redacted_thinking') {
          blocks.set(index, { kind: 'redacted', data: String(block.data ?? ''), closed: false });
        } else if (block.type === 'text') {
          const text = typeof block.text === 'string' ? block.text : '';
          blocks.set(index, { kind: 'text', text, closed: false });
          if (text !== '') yield { type: 'text', index, text };
        } else if (block.type === 'tool_use') {
          if (++calls > this.maxToolCalls) {
            throw new InvalidResponseError(this.provider, 'too many tool calls.');
          }
          // A call without an id gets one, so its result can be matched and the transcript reloads.
          const id =
            typeof block.id === 'string' && block.id !== '' ? block.id : `call_${randomId()}`;
          const name = String(block.name ?? '');
          const initial = isJsonObject(block.input) ? block.input : {};
          blocks.set(index, { kind: 'tool', id, name, json: '', initial, closed: false });
          yield { type: 'tool_call_delta', index, id, name, text: '' };
        } else {
          throw new InvalidResponseError(this.provider, 'an unsupported content block type.');
        }
      } else if (type === 'content_block_delta') {
        const index = blockIndex(event.index, this.provider);
        const block = blocks.get(index);
        if (block === undefined || block.closed) {
          throw new InvalidResponseError(this.provider, 'a delta for an inactive block.');
        }
        const delta = isJsonObject(event.delta) ? event.delta : {};
        if (delta.type === 'citations_delta') continue;
        if (delta.type === 'thinking_delta' && block.kind === 'thinking') {
          const text = String(delta.thinking ?? '');
          block.text += text;
          if (text !== '') yield { type: 'reasoning', index, text };
        } else if (delta.type === 'signature_delta' && block.kind === 'thinking') {
          block.signature += String(delta.signature ?? '');
        } else if (delta.type === 'text_delta' && block.kind === 'text') {
          const text = String(delta.text ?? '');
          block.text += text;
          if (text !== '') yield { type: 'text', index, text };
        } else if (delta.type === 'input_json_delta' && block.kind === 'tool') {
          const text = String(delta.partial_json ?? '');
          block.json += text;
          if (block.json.length > this.maxToolCallChars) {
            throw new InvalidResponseError(this.provider, 'tool call arguments are too large.');
          }
          if (text !== '')
            yield { type: 'tool_call_delta', index, id: block.id, name: block.name, text };
        } else {
          throw new InvalidResponseError(this.provider, 'a delta that does not fit its block.');
        }
      } else if (type === 'content_block_stop') {
        const block = blocks.get(blockIndex(event.index, this.provider));
        if (block === undefined || block.closed) {
          throw new InvalidResponseError(this.provider, 'a stop for an inactive block.');
        }
        block.closed = true;
      } else if (type === 'message_delta') {
        const delta = isJsonObject(event.delta) ? event.delta : {};
        if (typeof delta.stop_reason === 'string') {
          if (delta.stop_reason === 'model_context_window_exceeded') {
            throw new ContextOverflowError(this.provider);
          }
          stop = delta.stop_reason;
        }
        updateUsage(counts, event.usage);
      } else if (type === 'message_stop') {
        if ([...blocks.values()].some((b) => !b.closed)) {
          throw new InvalidResponseError(this.provider, 'the message ended with an open block.');
        }
        yield this.#done(blocks, stop, counts, request);
        return;
      }
    }
    request.signal.throwIfAborted();
    throw new ProviderError(
      this.provider,
      'incomplete',
      `${this.provider}: the stream ended early.`,
      {
        retryable: true,
      },
    );
  }

  #done(
    blocks: ReadonlyMap<number, Block>,
    stop: string | undefined,
    counts: UsageCounts,
    request: ModelRequest,
  ): ModelEvent {
    const stopReason = mapStop(stop);
    const cut = stopReason === 'length';
    const plan = this.#plans.get(request);
    const content: Part[] = [];
    for (const [, block] of [...blocks.entries()].sort(([a], [b]) => a - b)) {
      if (block.kind === 'text') {
        if (block.text !== '') content.push({ type: 'text', text: block.text });
      } else if (block.kind === 'thinking') {
        content.push({
          type: 'reasoning',
          text: block.text,
          ...(block.signature === '' ? {} : { signature: block.signature }),
        });
      } else if (block.kind === 'redacted') {
        content.push({ type: 'reasoning', text: '', redacted: block.data });
      } else {
        const parsed = cut
          ? { arguments: {}, argumentsError: CUT_OFF }
          : block.json === ''
            ? { arguments: block.initial }
            : parseToolArguments(block.json, this.maxToolCallChars);
        const args =
          parsed.argumentsError === undefined && plan !== undefined
            ? plan.restore(block.name, parsed.arguments, this.strictTools)
            : parsed.arguments;
        content.push({
          type: 'tool_call',
          id: block.id,
          name: block.name,
          ...parsed,
          arguments: args,
        });
      }
    }
    const message: AssistantMessage = {
      role: 'assistant',
      content,
      ...(stopReason === undefined ? {} : { stopReason }),
      model: this.id,
    };
    const usage = usageOf(counts);
    return { type: 'done', message, ...(usage === undefined ? {} : { usage }) };
  }

  #streamError(error: unknown): ProviderError {
    const detail = isJsonObject(error) ? error : {};
    const kind = typeof detail.type === 'string' ? detail.type : '';
    const message = typeof detail.message === 'string' ? detail.message : '';
    if (kind === 'request_too_large' || /context|prompt is too long/i.test(message)) {
      return new ContextOverflowError(this.provider);
    }
    if (kind === 'rate_limit_error') return new RateLimitError(this.provider);
    const retryable =
      kind === 'overloaded_error' || kind === 'api_error' || kind === 'timeout_error';
    return new ProviderError(
      this.provider,
      retryable ? 'unavailable' : 'stream_error',
      `${this.provider}: the stream reported an error.`,
      { retryable },
    );
  }
}

function blockIndex(value: unknown, provider: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidResponseError(provider, 'an invalid content block index.');
  }
  return value;
}

function mapStop(stop: string | undefined): StopReason | undefined {
  switch (stop) {
    case 'end_turn':
    case 'stop_sequence':
    case 'pause_turn':
      return 'stop';
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'refusal':
      return 'refusal';
    default:
      return undefined;
  }
}

function toolChoice(choice: NonNullable<ModelRequest['toolChoice']>): JsonObject {
  if (choice === 'auto') return { type: 'auto' };
  if (choice === 'none') return { type: 'none' };
  if (choice === 'required') return { type: 'any' };
  return { type: 'tool', name: choice.name };
}

/** Anthropic refuses `anyOf`, `oneOf` and `allOf` at a tool schema's root; they are left out. */
function rootSchema(tool: ToolSpec): JsonObject {
  const { anyOf, oneOf, allOf, ...rest } = tool.parameters;
  if (anyOf === undefined && oneOf === undefined && allOf === undefined) return tool.parameters;
  return { ...rest, type: 'object' };
}

interface UsageCounts {
  input?: number | undefined;
  output?: number | undefined;
  read?: number | undefined;
  written?: number | undefined;
  long?: number | undefined;
}

/** Counts are cumulative per field; a later event may omit any unchanged count. */
function updateUsage(counts: UsageCounts, value: unknown): void {
  if (!isJsonObject(value)) return;
  const take = (key: string): number | undefined => {
    const n = value[key];
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  counts.input = take('input_tokens') ?? counts.input;
  counts.output = take('output_tokens') ?? counts.output;
  counts.read = take('cache_read_input_tokens') ?? counts.read;
  counts.written = take('cache_creation_input_tokens') ?? counts.written;
  const split = isJsonObject(value.cache_creation) ? value.cache_creation : {};
  const long = split.ephemeral_1h_input_tokens;
  if (typeof long === 'number' && long >= 0) counts.long = long;
}

/** Anthropic reports uncached, cache-read and cache-write input apart; `inputTokens` is their total. */
function usageOf(counts: UsageCounts): Usage | undefined {
  if (counts.input === undefined && counts.read === undefined && counts.written === undefined)
    return undefined;
  const read = counts.read ?? 0;
  const written = counts.written ?? 0;
  const long = Math.min(counts.long ?? 0, written);
  return {
    inputTokens: (counts.input ?? 0) + read + written,
    outputTokens: counts.output ?? 0,
    ...(read > 0 ? { cachedInputTokens: read } : {}),
    ...(written - long > 0 ? { cacheWriteTokens: written - long } : {}),
    ...(long > 0 ? { cacheWriteLongTokens: long } : {}),
  };
}

function imageBlock(image: ImagePart): JsonObject {
  return {
    type: 'image',
    source: { type: 'base64', media_type: image.mimeType, data: image.data },
  };
}

/** The conversation as Messages API turns, consecutive turns of one role joined. */
export function wireMessages(messages: readonly Message[], vision: boolean): JsonObject[] {
  const out: { role: 'user' | 'assistant'; content: JsonObject[] }[] = [];
  const add = (role: 'user' | 'assistant', content: JsonObject[]): void => {
    if (content.length === 0) return;
    const last = out.at(-1);
    if (last?.role === role) last.content.push(...content);
    else out.push({ role, content });
  };
  // The API refuses images in a failed tool result; they follow the turn's results instead.
  let deferred: JsonObject[] = [];
  const flush = (): void => {
    add('user', deferred);
    deferred = [];
  };
  const images = (content: readonly Part[]): ImagePart[] =>
    vision ? content.filter((p): p is ImagePart => p.type === 'image') : [];
  const callId = (id: string): string => wireCallId(id, 64);
  for (const message of messages) {
    if (message.role !== 'tool') flush();
    if (message.role === 'user') {
      const text = sanitizeText(messageText(message));
      const pics = images(message.content);
      add('user', [
        ...(text.trim() !== ''
          ? [{ type: 'text', text }]
          : pics.length > 0
            ? []
            : [{ type: 'text', text: EMPTY }]),
        ...pics.map(imageBlock),
      ]);
    } else if (message.role === 'tool') {
      const id = callId(message.callId);
      const text = sanitizeText(messageText(message));
      const pics = images(message.content);
      let content: JsonObject['content'] = text;
      if (pics.length > 0) {
        if (message.isError) {
          content = `${text.trim() === '' ? '' : `${text}\n`}[See images below.]`;
          deferred.push(
            { type: 'text', text: `Images from the failed tool call ${id}:` },
            ...pics.map(imageBlock),
          );
        } else {
          content = [
            { type: 'text', text: text.trim() === '' ? '[See attached images.]' : text },
            ...pics.map(imageBlock),
          ];
        }
      } else if (text.trim() === '') {
        content = '[no output]';
      }
      add('user', [
        { type: 'tool_result', tool_use_id: id, is_error: message.isError === true, content },
      ]);
    } else {
      add('assistant', assistantBlocks(message, callId));
    }
  }
  flush();
  return out;
}

/** An assistant reply's blocks in their original order. Unsigned reasoning is not sent back. */
function assistantBlocks(message: AssistantMessage, callId: (id: string) => string): JsonObject[] {
  const blocks: JsonObject[] = [];
  for (const part of message.content) {
    if (part.type === 'reasoning') {
      if (part.redacted !== undefined)
        blocks.push({ type: 'redacted_thinking', data: part.redacted });
      else if (part.signature !== undefined) {
        blocks.push({ type: 'thinking', thinking: part.text, signature: part.signature });
      }
    } else if (part.type === 'text') {
      // The API refuses text blocks of whitespace alone.
      if (part.text.trim() !== '') blocks.push({ type: 'text', text: sanitizeText(part.text) });
    } else if (part.type === 'tool_call') {
      blocks.push({
        type: 'tool_use',
        id: callId(part.id),
        name: part.name,
        input: part.arguments,
      });
    }
  }
  return blocks;
}

/** Puts a cache breakpoint on the newest user turn's last block. */
function markLastUser(messages: JsonObject[], cache: JsonObject): void {
  const last = messages.at(-1);
  if (last === undefined || last.role !== 'user' || !Array.isArray(last.content)) return;
  const block = last.content.at(-1);
  if (isJsonObject(block)) block.cache_control = cache;
}
