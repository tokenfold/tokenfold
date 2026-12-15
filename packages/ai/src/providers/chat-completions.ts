import { isJsonObject, type Json, type JsonObject, randomId } from '@tokenfold/util';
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
import {
  forModel,
  messageText,
  parseToolArguments,
  sanitizeText,
  toolCalls as toolCallsOf,
} from '../messages.ts';
import { StrictToolPlan } from '../strict-tools.ts';
import type {
  AssistantMessage,
  ImagePart,
  Message,
  ModelEvent,
  ModelRequest,
  Part,
  ReasoningLevel,
  StopReason,
  ToolCallPart,
  Usage,
} from '../types.ts';

/** Differences between servers that speak Chat Completions. */
export interface ChatCompletionsCompat {
  /** The output limit's field. Defaults to `max_completion_tokens` (OpenAI's current name). */
  maxTokensField?: 'max_completion_tokens' | 'max_tokens';
  /** Ask for usage in the stream (`stream_options.include_usage`). Defaults to true. */
  streamUsage?: boolean;
  /** Send `reasoning_effort` for a reasoning level. Defaults to true. */
  reasoningEffort?: boolean;
  /** Send `store: false` so the provider keeps no copy. Defaults to false; on for OpenAI's own endpoint. */
  disableStorage?: boolean;
  /** Send the request's cache key as `prompt_cache_key`. Defaults to false. */
  promptCacheKey?: boolean;
  /** Require a finish reason before `[DONE]`. Defaults to true. */
  requireFinishReason?: boolean;
}

export interface ChatCompletionsOptions extends BaseModelOptions {
  /** For example `https://api.openai.com/v1` or `http://localhost:11434/v1`. */
  baseUrl: string;
  /** Sent as `Authorization: Bearer`. Local servers often need none. */
  apiKey?: string;
  /** The provider name used in errors and on the model. Defaults to `openai-compatible`. */
  provider?: string;
  compat?: ChatCompletionsCompat;
}

const EFFORT: Readonly<Record<ReasoningLevel, string>> = {
  off: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
};
const CUT_OFF = 'The reply was cut off by the output limit before this call was complete.';

/**
 * Any server that speaks the OpenAI Chat Completions API with streaming: OpenAI, OpenRouter, vLLM,
 * Ollama, Groq, Together, and Cloudflare's AI REST API (see `CloudflareAiModel`).
 */
export class ChatCompletionsModel extends BaseModel {
  readonly provider: string;
  protected readonly baseUrl: string;
  protected readonly compat: Required<ChatCompletionsCompat>;
  readonly #apiKey: string | undefined;
  /** The strict plan of each request in flight, for restoring strict calls' arguments. */
  readonly #plans = new WeakMap<ModelRequest, StrictToolPlan>();

  constructor(options: ChatCompletionsOptions) {
    super(options);
    this.provider = options.provider ?? 'openai-compatible';
    this.baseUrl = checkBaseUrl(options.baseUrl);
    this.#apiKey =
      options.apiKey === undefined ? undefined : checkCredential(options.apiKey, 'apiKey');
    this.compat = {
      maxTokensField: options.compat?.maxTokensField ?? 'max_completion_tokens',
      streamUsage: options.compat?.streamUsage ?? true,
      reasoningEffort: options.compat?.reasoningEffort ?? true,
      disableStorage: options.compat?.disableStorage ?? false,
      promptCacheKey: options.compat?.promptCacheKey ?? false,
      requireFinishReason: options.compat?.requireFinishReason ?? true,
    };
  }

  /** The endpoint requests go to. */
  protected get endpoint(): string {
    return `${this.baseUrl}/chat/completions`;
  }

  /** Headers for a request. Subclasses add their own and call this. */
  protected headers(_request: ModelRequest): Headers {
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'text/event-stream',
    });
    if (this.#apiKey !== undefined) headers.set('authorization', `Bearer ${this.#apiKey}`);
    return headers;
  }

  protected request(request: ModelRequest): ProviderRequest {
    const messages = forModel(request.messages, this.id);
    const maxTokens = request.maxOutputTokens ?? this.info.maxOutputTokens;
    const tools = request.tools ?? [];
    const strict = new StrictToolPlan(this.provider, tools, this.strictTools);
    this.#plans.set(request, strict);
    const body: JsonObject = {
      model: this.id,
      messages: wireMessages(request.system, messages, this.info.vision !== false),
      stream: true,
      ...(this.compat.streamUsage ? { stream_options: { include_usage: true } } : {}),
      ...(maxTokens === undefined ? {} : { [this.compat.maxTokensField]: maxTokens }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      ...(request.reasoning && this.compat.reasoningEffort
        ? { reasoning_effort: EFFORT[request.reasoning] }
        : {}),
      ...(this.compat.disableStorage ? { store: false } : {}),
      ...(this.compat.promptCacheKey && request.cacheKey && request.cache !== false
        ? { prompt_cache_key: request.cacheKey.slice(0, 64) }
        : {}),
      ...(tools.length > 0
        ? {
            tools: tools.map((tool) => ({
              type: 'function',
              function: {
                name: tool.name,
                description: tool.description,
                parameters: strict.schema(tool),
                ...(strict.isStrict(tool.name) ? { strict: true } : {}),
              },
            })),
          }
        : {}),
      ...(request.toolChoice === undefined ? {} : { tool_choice: toolChoice(request.toolChoice) }),
    };
    return { url: this.endpoint, headers: this.headers(request), body };
  }

  protected async *parse(
    body: ReadableStream<Uint8Array>,
    request: ModelRequest,
  ): AsyncGenerator<ModelEvent> {
    const parts: (TextBuilder | ReasoningBuilder)[] = [];
    const calls = new Map<number, { id?: string; name: string; arguments: string }>();
    let finish: string | undefined;
    let usage: Usage | undefined;
    let done = false;
    for await (const event of this.sse.decode(body, request.signal)) {
      if (event.data.trim() === '[DONE]') {
        done = true;
        break;
      }
      let chunk: unknown;
      try {
        chunk = JSON.parse(event.data);
      } catch {
        throw new InvalidResponseError(this.provider, 'a stream chunk is not JSON.');
      }
      if (chunk === null) continue;
      if (!isJsonObject(chunk))
        throw new InvalidResponseError(this.provider, 'a stream chunk is not an object.');
      if (chunk.error !== undefined && chunk.error !== null) throw this.#streamError(chunk.error);
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      const choice = choices[0];
      const reported = readUsage(chunk.usage ?? (isJsonObject(choice) ? choice.usage : undefined));
      if (reported !== undefined) {
        usage = reported;
        yield { type: 'usage', usage };
      }
      if (!isJsonObject(choice)) continue;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
        if (choice.finish_reason === 'model_context_window_exceeded') {
          throw new ContextOverflowError(this.provider);
        }
        finish = choice.finish_reason;
      }
      const delta = isJsonObject(choice.delta) ? choice.delta : {};
      const thought = [delta.reasoning_content, delta.reasoning, delta.reasoning_text].find(
        (v): v is string => typeof v === 'string' && v !== '',
      );
      if (thought !== undefined) {
        const index = this.#append(parts, 'reasoning', thought);
        yield { type: 'reasoning', index, text: thought };
      }
      if (typeof delta.content === 'string' && delta.content !== '') {
        const index = this.#append(parts, 'text', delta.content);
        yield { type: 'text', index, text: delta.content };
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const [position, value] of delta.tool_calls.entries()) {
          if (!isJsonObject(value))
            throw new InvalidResponseError(this.provider, 'a tool call fragment is not an object.');
          const slot = callSlot(calls, value, position);
          if (!Number.isSafeInteger(slot) || slot < 0 || slot >= this.maxToolCalls) {
            throw new InvalidResponseError(this.provider, 'a tool call index is out of range.');
          }
          const call = calls.get(slot) ?? { name: '', arguments: '' };
          calls.set(slot, call);
          if (typeof value.id === 'string' && value.id !== '' && call.id === undefined)
            call.id = value.id;
          const fn = isJsonObject(value.function) ? value.function : {};
          if (typeof fn.name === 'string' && fn.name !== '' && fn.name !== call.name)
            call.name += fn.name;
          const piece = typeof fn.arguments === 'string' ? fn.arguments : '';
          call.arguments += piece;
          if (call.arguments.length > this.maxToolCallChars) {
            throw new InvalidResponseError(this.provider, 'tool call arguments are too large.');
          }
          yield {
            type: 'tool_call_delta',
            index: slot,
            name: call.name,
            ...(call.id === undefined ? {} : { id: call.id }),
            text: piece,
          };
        }
      }
    }
    request.signal.throwIfAborted();
    if (finish === undefined && (this.compat.requireFinishReason || !done)) {
      throw new ProviderError(
        this.provider,
        'incomplete',
        `${this.provider}: the stream ended early.`,
        {
          retryable: true,
        },
      );
    }
    const nothing = parts.length === 0 && calls.size === 0;
    if (finish === 'length' && nothing && (usage === undefined || usage.outputTokens === 0)) {
      // A length stop that produced nothing means the input left no room for output.
      throw new ContextOverflowError(this.provider);
    }
    const stopReason = mapStop(finish, calls.size > 0);
    const plan = this.#plans.get(request);
    const cut = stopReason === 'length';
    const toolCalls: ToolCallPart[] = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, call]) => {
        const parsed = cut
          ? { arguments: {}, argumentsError: CUT_OFF }
          : parseToolArguments(call.arguments, this.maxToolCallChars);
        const args =
          parsed.argumentsError === undefined && plan !== undefined
            ? plan.restore(call.name, parsed.arguments, this.strictTools)
            : parsed.arguments;
        return {
          type: 'tool_call',
          id: call.id ?? `call_${randomId()}`,
          name: call.name,
          ...parsed,
          arguments: args,
        };
      });
    const content: Part[] = [
      ...parts.map(
        (p): Part =>
          p.type === 'text' ? { type: 'text', text: p.text } : { type: 'reasoning', text: p.text },
      ),
      ...toolCalls,
    ];
    const message: AssistantMessage = {
      role: 'assistant',
      content,
      ...(stopReason === undefined ? {} : { stopReason }),
      model: this.id,
    };
    yield { type: 'done', message, ...(usage === undefined ? {} : { usage }) };
  }

  /** Appends a delta to the current part of its kind, starting a new part on a change. Returns the part index. */
  #append(
    parts: (TextBuilder | ReasoningBuilder)[],
    type: 'text' | 'reasoning',
    text: string,
  ): number {
    const last = parts.at(-1);
    if (last !== undefined && last.type === type) {
      last.text += text;
      return parts.length - 1;
    }
    if (parts.length >= this.maxContentBlocks) {
      throw new InvalidResponseError(this.provider, 'too many content blocks.');
    }
    parts.push({ type, text });
    return parts.length - 1;
  }

  #streamError(error: unknown): ProviderError {
    const row = isJsonObject(error) ? error : {};
    const code =
      typeof row.code === 'string' ? row.code : typeof row.type === 'string' ? row.type : '';
    const text = `${code} ${typeof row.message === 'string' ? row.message : ''}`;
    if (/context|too many tokens|too long/i.test(text))
      return new ContextOverflowError(this.provider);
    if (/rate.?limit/i.test(text)) return new RateLimitError(this.provider);
    const retryable = /server_error|overloaded|unavailable|timeout|internal/i.test(text);
    return new ProviderError(
      this.provider,
      retryable ? 'unavailable' : 'stream_error',
      `${this.provider}: the stream reported an error.`,
      { retryable },
    );
  }
}

interface TextBuilder {
  type: 'text';
  text: string;
}
interface ReasoningBuilder {
  type: 'reasoning';
  text: string;
}

function mapStop(finish: string | undefined, hasCalls: boolean): StopReason | undefined {
  switch (finish) {
    case undefined:
      return hasCalls ? 'tool_calls' : undefined;
    case 'length':
      return 'length';
    case 'content_filter':
      return 'refusal';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    default:
      return hasCalls ? 'tool_calls' : 'stop';
  }
}

function toolChoice(choice: NonNullable<ModelRequest['toolChoice']>): Json {
  return typeof choice === 'string'
    ? choice
    : { type: 'function', function: { name: choice.name } };
}

/**
 * Where a streamed tool-call fragment belongs: its `index` when it has one; otherwise the call whose
 * id it repeats; otherwise its position in the chunk, or the next free slot if that one is taken.
 */
function callSlot(
  calls: ReadonlyMap<number, { id?: string }>,
  fragment: JsonObject,
  position: number,
): number {
  if (typeof fragment.index === 'number') return fragment.index;
  const id = typeof fragment.id === 'string' && fragment.id !== '' ? fragment.id : undefined;
  if (id === undefined) return position;
  for (const [slot, call] of calls) if (call.id === id) return slot;
  const held = calls.get(position);
  if (held === undefined || held.id === undefined) return position;
  let free = position;
  while (calls.has(free)) free++;
  return free;
}

function readUsage(value: unknown): Usage | undefined {
  if (!isJsonObject(value)) return undefined;
  const input = value.prompt_tokens;
  const output = value.completion_tokens;
  if (!isCount(input) || !isCount(output)) return undefined;
  const prompt = isJsonObject(value.prompt_tokens_details) ? value.prompt_tokens_details : {};
  const completion = isJsonObject(value.completion_tokens_details)
    ? value.completion_tokens_details
    : {};
  const cached = prompt.cached_tokens ?? value.prompt_cache_hit_tokens;
  const written = prompt.cache_write_tokens;
  const reasoning = completion.reasoning_tokens;
  return {
    inputTokens: input,
    outputTokens: output,
    ...(isCount(cached) && cached <= input ? { cachedInputTokens: cached } : {}),
    ...(isCount(written) && written <= input ? { cacheWriteTokens: written } : {}),
    ...(isCount(reasoning) && reasoning <= output ? { reasoningTokens: reasoning } : {}),
  };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function imagePart(image: ImagePart): JsonObject {
  return { type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } };
}

/** The conversation in Chat Completions form. Images are replaced by a note when `vision` is false. */
export function wireMessages(
  system: string | undefined,
  messages: readonly Message[],
  vision: boolean,
): JsonObject[] {
  const out: JsonObject[] = [];
  if (system !== undefined && system !== '')
    out.push({ role: 'system', content: sanitizeText(system) });
  let pendingImages: ImagePart[] = [];
  const flushImages = (): void => {
    if (pendingImages.length === 0) return;
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: 'Images returned by the tool calls above:' },
        ...pendingImages.map(imagePart),
      ],
    });
    pendingImages = [];
  };
  const userContent = (content: readonly Part[]): Json => {
    const texts = content.filter((p) => p.type === 'text');
    const images = content.filter((p): p is ImagePart => p.type === 'image');
    if (images.length === 0 || !vision) {
      const note =
        images.length > 0 ? `\n[${images.length} image(s) omitted: the model takes no images]` : '';
      return sanitizeText(texts.map((p) => p.text).join('') + note);
    }
    return [
      ...texts
        .filter((p) => p.text.trim() !== '')
        .map((p) => ({ type: 'text', text: sanitizeText(p.text) })),
      ...images.map(imagePart),
    ];
  };
  for (const message of messages) {
    if (message.role !== 'tool') flushImages();
    if (message.role === 'user') {
      out.push({ role: 'user', content: userContent(message.content) });
    } else if (message.role === 'tool') {
      let text = sanitizeText(messageText(message));
      const images = message.content.filter((p): p is ImagePart => p.type === 'image');
      if (text.trim() === '')
        text = images.length > 0 ? `[${images.length} image(s) follow]` : '[no output]';
      out.push({ role: 'tool', tool_call_id: wireCallId(message.callId, 40), content: text });
      if (vision) pendingImages.push(...images);
    } else {
      const text = messageText(message);
      const calls = toolCallsOf(message);
      // An empty reply says nothing; servers refuse an assistant message with neither content nor calls.
      if (text.trim() === '' && calls.length === 0) continue;
      const reasoning = message.content
        .filter((p) => p.type === 'reasoning')
        .map((p) => p.text)
        .filter((t) => t !== '')
        .join('\n\n');
      out.push({
        role: 'assistant',
        content: sanitizeText(text),
        ...(reasoning === '' ? {} : { reasoning_content: sanitizeText(reasoning) }),
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((call) => ({
                id: wireCallId(call.id, 40),
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              })),
            }
          : {}),
      });
    }
  }
  flushImages();
  return out;
}
