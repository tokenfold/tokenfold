import {
  base64Decode,
  base64Encode,
  isJsonObject,
  type JsonObject,
  randomId,
  requireInteger,
  requireOneOf,
} from '@tokenfold/util';
import { DEFAULT_FRAME_BYTES, decodeFrames } from '../aws/event-stream.ts';
import { type AwsCredentialsProvider, SigV4Signer } from '../aws/sigv4.ts';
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
import type {
  AssistantMessage,
  ImagePart,
  Message,
  ModelEvent,
  ModelRequest,
  Part,
  ReasoningLevel,
  StopReason,
  Usage,
} from '../types.ts';
import { claudeThinking, isClaude } from './claude.ts';

export {
  crc32,
  EventStreamDecoder,
  type EventStreamMessage,
  encodeEventStreamMessage,
} from '../aws/event-stream.ts';
export type { AwsCredentials, AwsCredentialsProvider } from '../aws/sigv4.ts';
export { SigV4Signer } from '../aws/sigv4.ts';

export interface BedrockOptions extends BaseModelOptions {
  /** A model id, an inference profile id (`us.anthropic.…`), or an inference profile ARN. */
  model: string;
  /** The region. An ARN's own region wins. */
  region?: string;
  /** SigV4 credentials, asked for before each request. Give this or `apiKey`. */
  credentials?: AwsCredentialsProvider;
  /** A Bedrock API key, sent as a bearer token instead of signing. */
  apiKey?: string;
  /** Defaults to `https://bedrock-runtime.{region}.amazonaws.com`. HTTPS, except a server on this machine. */
  endpoint?: string;
  /** Output limit when a request sets none. Defaults to `info.maxOutputTokens`, else 8192. */
  maxOutputTokens?: number;
  /** Prompt-cache lifetime for models that cache: `short` (default), `long` (one hour) or `none`. */
  cacheRetention?: 'none' | 'short' | 'long';
}

const EMPTY = '<empty>';
const CUT_OFF = 'The reply was cut off by the output limit before this call was complete.';
const RETRYABLE = new Set([
  'throttlingException',
  'internalServerException',
  'serviceUnavailableException',
  'modelStreamErrorException',
]);
const IMAGE_FORMATS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** The region an inference profile ARN names, if the model is one. */
export function arnRegion(model: string): string | undefined {
  return /^arn:aws[\w-]*:bedrock:([a-z0-9-]+):/.exec(model)?.[1];
}

/** Claude 3.7 and later take cache points. */
function cachesPrompts(model: string): boolean {
  return isClaude(model) && !/claude-3-(?:[0-6]|5-sonnet)|claude-v2|claude-instant/i.test(model);
}

/** OpenAI's reasoning fields on Bedrock: a flat effort for gpt-oss, a nested one for GPT. */
function openAiReasoning(model: string, level: ReasoningLevel | undefined): JsonObject {
  if (level === undefined) return {};
  const clipped = level === 'off' ? 'low' : level === 'xhigh' || level === 'max' ? 'high' : level;
  if (/openai[./]gpt-oss/i.test(model)) return { reasoning_effort: clipped };
  if (/openai[./]gpt-/i.test(model))
    return { reasoning: { effort: level === 'off' ? 'low' : level } };
  return {};
}

type Block =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string; signature: string; redacted: Uint8Array[] }
  | { kind: 'tool'; id: string; name: string; input: string };

/**
 * Amazon Bedrock's Converse stream API, read from AWS event-stream framing. Requests are signed with
 * SigV4 from credentials asked for before each request, or carry a Bedrock API key. Claude models
 * get their thinking settings and cache points after the system prompt, the tools and the newest
 * user turn; signed and redacted reasoning goes back unchanged, in order.
 */
export class BedrockModel extends BaseModel {
  readonly provider = 'bedrock';
  readonly region: string;
  readonly #url: string;
  readonly #signer: SigV4Signer | undefined;
  readonly #apiKey: string | undefined;
  readonly #maxOutputTokens: number;
  readonly #cache: JsonObject | undefined;
  readonly #maxFrameBytes: number;

  constructor(options: BedrockOptions) {
    super(options);
    this.#maxFrameBytes = Math.min(
      options.maxEventBytes ?? DEFAULT_FRAME_BYTES,
      options.maxResponseBytes ?? Number.MAX_SAFE_INTEGER,
    );
    const region = arnRegion(options.model) ?? options.region;
    if (region === undefined || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) {
      throw new TypeError('region must be an AWS region such as us-east-1.');
    }
    this.region = region;
    if ((options.credentials === undefined) === (options.apiKey === undefined)) {
      throw new TypeError('Give exactly one of credentials or apiKey.');
    }
    this.#apiKey =
      options.apiKey === undefined ? undefined : checkCredential(options.apiKey, 'apiKey');
    this.#signer =
      options.credentials === undefined
        ? undefined
        : new SigV4Signer({ region, service: 'bedrock', credentials: options.credentials });
    const endpoint = checkBaseUrl(
      options.endpoint ?? `https://bedrock-runtime.${region}.amazonaws.com`,
      'endpoint',
    );
    this.#url = `${endpoint}/model/${encodeURIComponent(this.id)}/converse-stream`;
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
      retention === 'none' || !cachesPrompts(this.id)
        ? undefined
        : { type: 'default', ...(retention === 'long' ? { ttl: '1h' } : {}) };
  }

  protected request(request: ModelRequest): ProviderRequest {
    const marks = request.cache === false ? undefined : this.#cache;
    const maxTokens = request.maxOutputTokens ?? this.#maxOutputTokens;
    const messages = wireMessages(
      forModel(request.messages, this.id),
      this.id,
      this.info.vision !== false,
    );
    if (marks !== undefined) addCachePoint(messages, marks);
    const system = request.system === undefined ? '' : sanitizeText(request.system);
    const tools = request.tools ?? [];
    const reasoning =
      this.info.reasoning === false
        ? {}
        : isClaude(this.id)
          ? claudeThinking(this.id, request.reasoning, maxTokens)
          : openAiReasoning(this.id, request.reasoning);
    const body: JsonObject = {
      messages,
      ...(system.trim() === ''
        ? {}
        : { system: [{ text: system }, ...(marks ? [{ cachePoint: marks }] : [])] }),
      inferenceConfig: {
        maxTokens,
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      },
      ...(tools.length > 0
        ? {
            toolConfig: {
              tools: [
                ...tools.map((tool) => ({
                  toolSpec: {
                    name: tool.name,
                    description: tool.description,
                    inputSchema: { json: tool.parameters },
                  },
                })),
                ...(marks ? [{ cachePoint: marks }] : []),
              ],
              ...(request.toolChoice === undefined || request.toolChoice === 'none'
                ? {}
                : { toolChoice: toolChoice(request.toolChoice) }),
            },
          }
        : {}),
      ...(Object.keys(reasoning).length === 0 ? {} : { additionalModelRequestFields: reasoning }),
    };
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'application/vnd.amazon.eventstream',
    });
    return { url: this.#url, headers, body };
  }

  protected override async finalize(
    url: string,
    headers: Headers,
    body: string,
    signal?: AbortSignal,
  ): Promise<Headers> {
    if (this.#apiKey !== undefined) {
      const out = new Headers(headers);
      out.set('authorization', `Bearer ${this.#apiKey}`);
      return out;
    }
    return this.#signer!.sign({ method: 'POST', url, headers, body }, signal);
  }

  protected async *parse(
    body: ReadableStream<Uint8Array>,
    request: ModelRequest,
  ): AsyncGenerator<ModelEvent> {
    const blocks = new Map<number, Block>();
    const decoder = new TextDecoder();
    let stop: string | undefined;
    let usage: Usage | undefined;
    let calls = 0;
    for await (const frame of decodeFrames(body, this.#maxFrameBytes, request.signal)) {
      const messageType = frame.headers[':message-type'];
      if (messageType === 'exception') {
        throw this.#streamError(
          String(frame.headers[':exception-type'] ?? ''),
          decoder.decode(frame.payload),
        );
      }
      if (messageType === 'error') {
        // An error frame carries its code and message in headers instead of the payload.
        throw this.#streamError(
          String(frame.headers[':error-code'] ?? ''),
          String(frame.headers[':error-message'] ?? ''),
        );
      }
      if (messageType !== 'event') continue;
      let event: unknown;
      try {
        event = JSON.parse(decoder.decode(frame.payload));
      } catch {
        throw new InvalidResponseError(this.provider, 'an event is not JSON.');
      }
      if (!isJsonObject(event)) continue;
      const type = String(frame.headers[':event-type'] ?? '');
      if (type === 'contentBlockStart') {
        const index = this.#blockIndex(event.contentBlockIndex, blocks);
        const start = isJsonObject(event.start) ? event.start : {};
        if (isJsonObject(start.toolUse)) {
          if (++calls > this.maxToolCalls) {
            throw new InvalidResponseError(this.provider, 'too many tool calls.');
          }
          // A call without an id gets one, so its result can be matched and the transcript reloads.
          const given = start.toolUse.toolUseId;
          const id = typeof given === 'string' && given !== '' ? given : `call_${randomId()}`;
          const name = String(start.toolUse.name ?? '');
          blocks.set(index, { kind: 'tool', id, name, input: '' });
          yield { type: 'tool_call_delta', index, id, name, text: '' };
        }
      } else if (type === 'contentBlockDelta') {
        const index = this.#blockIndex(event.contentBlockIndex, blocks);
        const delta = isJsonObject(event.delta) ? event.delta : {};
        let block = blocks.get(index);
        if (typeof delta.text === 'string') {
          if (block === undefined) {
            block = { kind: 'text', text: '' };
            blocks.set(index, block);
          }
          if (block.kind !== 'text')
            throw new InvalidResponseError(this.provider, 'text for another block.');
          block.text += delta.text;
          if (delta.text !== '') yield { type: 'text', index, text: delta.text };
        } else if (isJsonObject(delta.reasoningContent)) {
          if (block === undefined) {
            block = { kind: 'reasoning', text: '', signature: '', redacted: [] };
            blocks.set(index, block);
          }
          if (block.kind !== 'reasoning')
            throw new InvalidResponseError(this.provider, 'reasoning for another block.');
          const part = delta.reasoningContent;
          if (typeof part.text === 'string') {
            block.text += part.text;
            if (part.text !== '') yield { type: 'reasoning', index, text: part.text };
          }
          if (typeof part.signature === 'string') block.signature += part.signature;
          if (typeof part.redactedContent === 'string')
            block.redacted.push(base64Decode(part.redactedContent));
        } else if (isJsonObject(delta.toolUse)) {
          if (block?.kind !== 'tool')
            throw new InvalidResponseError(this.provider, 'tool input for no tool use.');
          const piece = typeof delta.toolUse.input === 'string' ? delta.toolUse.input : '';
          block.input += piece;
          if (block.input.length > this.maxToolCallChars)
            throw new InvalidResponseError(this.provider, 'tool call arguments are too large.');
          if (piece !== '')
            yield { type: 'tool_call_delta', index, id: block.id, name: block.name, text: piece };
        }
      } else if (type === 'messageStop') {
        stop = typeof event.stopReason === 'string' ? event.stopReason : 'unknown';
      } else if (type === 'metadata') {
        usage = readUsage(event.usage) ?? usage;
        if (usage !== undefined) yield { type: 'usage', usage };
      }
    }
    request.signal.throwIfAborted();
    if (stop === undefined) {
      throw new ProviderError(
        this.provider,
        'incomplete',
        `${this.provider}: the stream ended early.`,
        { retryable: true },
      );
    }
    if (stop === 'model_context_window_exceeded') throw new ContextOverflowError(this.provider);
    const stopReason = mapStop(stop);
    const cut = stopReason === 'length';
    const content: Part[] = [];
    for (const [, block] of [...blocks.entries()].sort(([a], [b]) => a - b)) {
      if (block.kind === 'text') {
        if (block.text !== '') content.push({ type: 'text', text: block.text });
      } else if (block.kind === 'reasoning') {
        if (block.redacted.length > 0) {
          content.push({
            type: 'reasoning',
            text: '',
            redacted: base64Encode(concat(block.redacted)),
          });
        } else {
          content.push({
            type: 'reasoning',
            text: block.text,
            ...(block.signature === '' ? {} : { signature: block.signature }),
          });
        }
      } else {
        const parsed = cut
          ? { arguments: {}, argumentsError: CUT_OFF }
          : parseToolArguments(block.input || '{}', this.maxToolCallChars);
        content.push({ type: 'tool_call', id: block.id, name: block.name, ...parsed });
      }
    }
    const message: AssistantMessage = { role: 'assistant', content, stopReason, model: this.id };
    yield { type: 'done', message, ...(usage === undefined ? {} : { usage }) };
  }

  /** A content block index: a non-negative integer, and a new block only while under the limit. */
  #blockIndex(value: unknown, blocks: ReadonlyMap<number, Block>): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new InvalidResponseError(this.provider, 'an invalid content block index.');
    }
    if (!blocks.has(value) && blocks.size >= this.maxContentBlocks) {
      throw new InvalidResponseError(this.provider, 'too many content blocks.');
    }
    return value;
  }

  /** The error for an exception or error frame. Its message is read only to classify it. */
  #streamError(kind: string, detail: string): ProviderError {
    const name = kind.charAt(0).toLowerCase() + kind.slice(1);
    if (name === 'validationException' && /too long|too many input tokens|context/i.test(detail)) {
      return new ContextOverflowError(this.provider);
    }
    if (name === 'throttlingException') return new RateLimitError(this.provider);
    const retryable = RETRYABLE.has(name);
    return new ProviderError(
      this.provider,
      retryable ? 'unavailable' : 'stream_error',
      `${this.provider}: the stream reported an error.`,
      { retryable },
    );
  }
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function mapStop(stop: string): StopReason {
  switch (stop) {
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'guardrail_intervened':
    case 'content_filtered':
      return 'refusal';
    default:
      return 'stop';
  }
}

function toolChoice(choice: Exclude<NonNullable<ModelRequest['toolChoice']>, 'none'>): JsonObject {
  if (choice === 'auto') return { auto: {} };
  if (choice === 'required') return { any: {} };
  return { tool: { name: choice.name } };
}

function readUsage(value: unknown): Usage | undefined {
  if (!isJsonObject(value) || typeof value.inputTokens !== 'number') return undefined;
  const n = (key: string): number => (typeof value[key] === 'number' ? (value[key] as number) : 0);
  const read = n('cacheReadInputTokens');
  const written = n('cacheWriteInputTokens');
  const details = Array.isArray(value.cacheDetails) ? value.cacheDetails : [];
  const long = Math.min(
    written,
    details.reduce<number>(
      (sum, row) =>
        isJsonObject(row) && row.ttl === '1h' && typeof row.inputTokens === 'number'
          ? sum + row.inputTokens
          : sum,
      0,
    ),
  );
  return {
    inputTokens: n('inputTokens') + read + written,
    outputTokens: n('outputTokens'),
    ...(read > 0 ? { cachedInputTokens: read } : {}),
    ...(written - long > 0 ? { cacheWriteTokens: written - long } : {}),
    ...(long > 0 ? { cacheWriteLongTokens: long } : {}),
  };
}

function imageBlock(image: ImagePart): JsonObject {
  return {
    image: { format: IMAGE_FORMATS[image.mimeType] ?? 'png', source: { bytes: image.data } },
  };
}

function textBlocks(text: string): JsonObject[] {
  const said = sanitizeText(text);
  return said.trim() === '' ? [] : [{ text: said }];
}

/** The conversation as Converse messages, consecutive turns of one role joined. */
export function wireMessages(
  messages: readonly Message[],
  model: string,
  vision: boolean,
): JsonObject[] {
  const out: { role: 'user' | 'assistant'; content: JsonObject[] }[] = [];
  const claude = isClaude(model);
  const callId = (id: string): string => wireCallId(id, 64);
  let deferred: ImagePart[] = [];
  const add = (role: 'user' | 'assistant', content: JsonObject[]): void => {
    if (content.length === 0) return;
    const last = out.at(-1);
    if (last?.role === role) last.content.push(...content);
    else out.push({ role, content: [...content] });
  };
  const flush = (): void => {
    if (deferred.length === 0) return;
    add('user', deferred.map(imageBlock));
    deferred = [];
  };
  const images = (content: readonly Part[]): ImagePart[] =>
    vision ? content.filter((p): p is ImagePart => p.type === 'image') : [];
  for (const message of messages) {
    if (message.role !== 'tool') flush();
    if (message.role === 'user') {
      const content = [
        ...textBlocks(messageText(message)),
        ...images(message.content).map(imageBlock),
      ];
      add('user', content.length > 0 ? content : [{ text: EMPTY }]);
    } else if (message.role === 'tool') {
      const pics = images(message.content);
      // Claude takes images of a failed tool result only after the results.
      const moved = claude && message.isError === true && pics.length > 0;
      if (moved) deferred.push(...pics);
      const content = [...textBlocks(messageText(message)), ...(moved ? [] : pics.map(imageBlock))];
      add('user', [
        {
          toolResult: {
            toolUseId: callId(message.callId),
            content: content.length > 0 ? content : [{ text: EMPTY }],
            status: message.isError ? 'error' : 'success',
          },
        },
      ]);
    } else {
      const blocks: JsonObject[] = [];
      for (const part of message.content) {
        if (part.type === 'text') blocks.push(...textBlocks(part.text));
        else if (part.type === 'tool_call') {
          blocks.push({
            toolUse: { toolUseId: callId(part.id), name: part.name, input: part.arguments },
          });
        } else if (part.type === 'reasoning' && claude) {
          // Only Claude takes reasoning back, and only signed or redacted.
          if (part.redacted !== undefined)
            blocks.push({ reasoningContent: { redactedContent: part.redacted } });
          else if (part.signature !== undefined) {
            blocks.push({
              reasoningContent: { reasoningText: { text: part.text, signature: part.signature } },
            });
          }
        }
      }
      add('assistant', blocks);
    }
  }
  flush();
  return out;
}

/** Adds a cache point to the newest user turn. */
function addCachePoint(messages: JsonObject[], cache: JsonObject): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    message.content.push({ cachePoint: cache });
    return;
  }
}
