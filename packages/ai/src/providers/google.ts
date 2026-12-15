import {
  isJsonObject,
  type Json,
  type JsonObject,
  randomId,
  requireInteger,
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
import { forModel, messageText, parseToolArguments, sanitizeText, toolCalls } from '../messages.ts';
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
  Usage,
} from '../types.ts';

export interface GeminiOptions extends BaseModelOptions {
  apiKey: string;
  /** Defaults to `https://generativelanguage.googleapis.com/v1beta`. */
  baseUrl?: string;
  /** Output limit when a request sets none. Defaults to `info.maxOutputTokens`, else 8192. */
  maxOutputTokens?: number;
}

const REPLAY = 'google';
/** Call ids made here, for models that send none; never sent back to Gemini as ids. */
const LOCAL_ID = 'gcall_';
const CUT_OFF = 'The reply was cut off by the output limit before this call was complete.';
const REFUSALS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
]);

/** Gemini 3 and later take a thinking level, and function responses that carry images. */
export function isGemini3(model: string): boolean {
  return (
    /gemini-(?:[3-9]|[1-9]\d)(?:[.-]|$)/.test(model) || /gemini-flash(-lite)?-latest/.test(model)
  );
}

/** The `thinkingConfig` for a reasoning level: a level on Gemini 3 and later, a budget on 2.5. */
export function thinkingConfig(model: string, level: ReasoningLevel | undefined): JsonObject {
  if (level === undefined) return { includeThoughts: true };
  if (isGemini3(model)) {
    const pro = /-pro/.test(model);
    const value =
      level === 'off'
        ? pro
          ? 'low'
          : 'minimal'
        : level === 'low'
          ? 'low'
          : level === 'medium'
            ? pro
              ? 'high'
              : 'medium'
            : 'high';
    return { thinkingLevel: value, includeThoughts: level !== 'off' };
  }
  // Gemini 2.5: Pro cannot stop thinking (its least is 128 tokens); Flash stops at 0.
  const pro = /2\.5-pro/.test(model);
  const top = pro ? 32768 : 24576;
  const budgets: Readonly<Record<ReasoningLevel, number>> = {
    off: pro ? 128 : 0,
    low: 2048,
    medium: 8192,
    high: top,
    xhigh: top,
    max: top,
  };
  const budget =
    /flash-lite/.test(model) && level !== 'off' ? Math.max(budgets[level], 512) : budgets[level];
  return { thinkingBudget: budget, includeThoughts: budget > 0 };
}

/** JSON Schema as Gemini's `parametersJsonSchema` takes it: a `const` becomes a one-value `enum`. */
export function geminiSchema(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(geminiSchema);
  if (!isJsonObject(schema)) return schema;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'const' && (typeof value === 'string' || typeof value === 'number'))
      out.enum = [value];
    else if (
      (key === 'properties' || key === '$defs' || key === 'definitions') &&
      isJsonObject(value)
    ) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, item]) => [name, geminiSchema(item)]),
      );
    } else out[key] = typeof value === 'object' && value !== null ? geminiSchema(value) : value;
  }
  return out;
}

/**
 * Google's Gemini API (`streamGenerateContent` with SSE). Gemini attaches thought signatures to text,
 * function calls and even empty parts, and requires each back where it came from. So a reply's raw
 * parts are kept as its `replay` data and sent back unchanged to the same model; another model gets
 * the reply's text and calls.
 */
export class GeminiModel extends BaseModel {
  readonly provider = 'google';
  readonly #apiKey: string;
  readonly #url: string;
  readonly #maxOutputTokens: number;
  readonly #plans = new WeakMap<ModelRequest, StrictToolPlan>();

  constructor(options: GeminiOptions) {
    super({ ...options, model: options.model?.replace(/^models\//, '') });
    if (!/^[\w.-]{1,128}$/.test(this.id)) throw new TypeError('model is not a Gemini model id.');
    this.#apiKey = checkCredential(options.apiKey, 'apiKey');
    const base = checkBaseUrl(
      options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta',
    );
    this.#url = `${base}/models/${encodeURIComponent(this.id)}:streamGenerateContent?alt=sse`;
    this.#maxOutputTokens = requireInteger(
      options.maxOutputTokens ?? this.info.maxOutputTokens ?? 8192,
      'maxOutputTokens',
      { min: 1 },
    );
  }

  protected request(request: ModelRequest): ProviderRequest {
    const tools = request.tools ?? [];
    const strict = new StrictToolPlan(this.provider, tools, this.strictTools, isGemini3(this.id));
    this.#plans.set(request, strict);
    const system = request.system === undefined ? '' : sanitizeText(request.system);
    const reasoning =
      this.info.reasoning === false ? undefined : thinkingConfig(this.id, request.reasoning);
    const body: JsonObject = {
      contents: wireContents(
        forModel(request.messages, this.id),
        this.id,
        this.info.vision !== false,
      ),
      ...(system === '' ? {} : { systemInstruction: { parts: [{ text: system }] } }),
      generationConfig: {
        maxOutputTokens: request.maxOutputTokens ?? this.#maxOutputTokens,
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(reasoning === undefined ? {} : { thinkingConfig: reasoning }),
      },
      ...(tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  parametersJsonSchema: geminiSchema(strict.schema(tool)),
                })),
              },
            ],
            ...functionCalling(request.toolChoice, strict.any),
          }
        : {}),
    };
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-goog-api-key': this.#apiKey,
    });
    return { url: this.#url, headers, body };
  }

  protected async *parse(
    body: ReadableStream<Uint8Array>,
    request: ModelRequest,
  ): AsyncGenerator<ModelEvent> {
    /** The reply's parts as they will be replayed: consecutive text joined, signatures where they came. */
    const raw: JsonObject[] = [];
    const callIds: string[] = [];
    let finish: string | undefined;
    let blocked: string | undefined;
    let usage: Usage | undefined;
    for await (const event of this.sse.decode(body, request.signal)) {
      let chunk: unknown;
      try {
        chunk = JSON.parse(event.data);
      } catch {
        throw new InvalidResponseError(this.provider, 'a stream chunk is not JSON.');
      }
      if (!isJsonObject(chunk))
        throw new InvalidResponseError(this.provider, 'a stream chunk is not an object.');
      if (isJsonObject(chunk.error)) throw this.#streamError(chunk.error);
      const reported = readUsage(chunk.usageMetadata);
      if (reported !== undefined) {
        usage = reported;
        yield { type: 'usage', usage };
      }
      if (
        isJsonObject(chunk.promptFeedback) &&
        typeof chunk.promptFeedback.blockReason === 'string'
      ) {
        blocked = chunk.promptFeedback.blockReason;
      }
      const candidate = Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined;
      if (!isJsonObject(candidate)) continue;
      if (typeof candidate.finishReason === 'string') finish = candidate.finishReason;
      const content = isJsonObject(candidate.content) ? candidate.content : {};
      for (const part of Array.isArray(content.parts) ? content.parts : []) {
        if (!isJsonObject(part)) continue;
        if (isJsonObject(part.functionCall)) {
          if (callIds.length >= this.maxToolCalls) {
            throw new InvalidResponseError(this.provider, 'too many tool calls.');
          }
          this.#checkPartCount(raw);
          const call = part.functionCall;
          const name = typeof call.name === 'string' ? call.name : '';
          const args = JSON.stringify(call.args ?? {});
          if (args.length > this.maxToolCallChars)
            throw new InvalidResponseError(this.provider, 'tool call arguments are too large.');
          const id =
            typeof call.id === 'string' && call.id !== '' ? call.id : `${LOCAL_ID}${randomId(8)}`;
          callIds.push(id);
          raw.push({ ...part });
          yield { type: 'tool_call_delta', index: raw.length - 1, id, name, text: args };
        } else if (typeof part.text === 'string') {
          const thought = part.thought === true;
          const last = raw.at(-1);
          // A stream continues a text part across chunks; its signature arrives on one of them.
          if (
            last !== undefined &&
            typeof last.text === 'string' &&
            (last.thought === true) === thought
          ) {
            last.text += part.text;
            if (typeof part.thoughtSignature === 'string')
              last.thoughtSignature = part.thoughtSignature;
          } else {
            this.#checkPartCount(raw);
            raw.push({ ...part });
          }
          if (part.text !== '') {
            yield { type: thought ? 'reasoning' : 'text', index: raw.length - 1, text: part.text };
          }
        } else {
          this.#checkPartCount(raw);
          raw.push({ ...part });
        }
      }
    }
    request.signal.throwIfAborted();
    if (blocked !== undefined && finish === undefined) {
      const message: AssistantMessage = {
        role: 'assistant',
        content: [],
        stopReason: 'refusal',
        model: this.id,
      };
      yield { type: 'done', message, ...(usage === undefined ? {} : { usage }) };
      return;
    }
    if (finish === undefined) {
      throw new ProviderError(
        this.provider,
        'incomplete',
        `${this.provider}: the stream ended early.`,
        { retryable: true },
      );
    }
    if (finish === 'MALFORMED_FUNCTION_CALL') {
      throw new ProviderError(
        this.provider,
        'malformed_call',
        `${this.provider}: the model wrote a malformed function call.`,
        {
          retryable: true,
        },
      );
    }
    const hasCalls = callIds.length > 0;
    const stopReason: StopReason =
      finish === 'MAX_TOKENS' || finish === 'CONTINUATION'
        ? 'length'
        : REFUSALS.has(finish)
          ? 'refusal'
          : hasCalls
            ? 'tool_calls'
            : 'stop';
    const cut = stopReason === 'length';
    const plan = this.#plans.get(request);
    const content: Part[] = [];
    let call = 0;
    for (const part of raw) {
      if (isJsonObject(part.functionCall)) {
        const name = typeof part.functionCall.name === 'string' ? part.functionCall.name : '';
        const parsed = cut
          ? { arguments: {}, argumentsError: CUT_OFF }
          : parseToolArguments(JSON.stringify(part.functionCall.args ?? {}), this.maxToolCallChars);
        const args =
          parsed.argumentsError === undefined && plan !== undefined
            ? plan.restore(name, parsed.arguments, this.strictTools)
            : parsed.arguments;
        content.push({ type: 'tool_call', id: callIds[call++]!, name, ...parsed, arguments: args });
      } else if (typeof part.text === 'string' && part.text !== '') {
        content.push(
          part.thought === true
            ? { type: 'reasoning', text: part.text }
            : { type: 'text', text: part.text },
        );
      }
    }
    const signed = raw.some(
      (part) => typeof part.thoughtSignature === 'string' || part.thought === true,
    );
    const message: AssistantMessage = {
      role: 'assistant',
      content,
      stopReason,
      model: this.id,
      ...(signed && !cut ? { replay: { provider: REPLAY, data: raw } } : {}),
    };
    yield { type: 'done', message, ...(usage === undefined ? {} : { usage }) };
  }

  /** Refuses a reply with more parts than `maxContentBlocks`. */
  #checkPartCount(raw: readonly JsonObject[]): void {
    if (raw.length >= this.maxContentBlocks) {
      throw new InvalidResponseError(this.provider, 'too many content parts.');
    }
  }

  #streamError(error: JsonObject): ProviderError {
    const status = typeof error.status === 'string' ? error.status : '';
    const message = typeof error.message === 'string' ? error.message : '';
    if (error.code === 413 || /context|too long|token count/i.test(message))
      return new ContextOverflowError(this.provider);
    if (status === 'RESOURCE_EXHAUSTED') return new RateLimitError(this.provider);
    const retryable =
      status === 'UNAVAILABLE' || status === 'INTERNAL' || status === 'DEADLINE_EXCEEDED';
    return new ProviderError(
      this.provider,
      retryable ? 'unavailable' : 'stream_error',
      `${this.provider}: the stream reported an error.`,
      { retryable },
    );
  }
}

function functionCalling(choice: ModelRequest['toolChoice'], strict: boolean): JsonObject {
  const config: JsonObject =
    choice === undefined || choice === 'auto'
      ? strict
        ? { mode: 'VALIDATED' }
        : {}
      : choice === 'none'
        ? { mode: 'NONE' }
        : choice === 'required'
          ? { mode: 'ANY' }
          : { mode: 'ANY', allowedFunctionNames: [choice.name] };
  return Object.keys(config).length === 0 ? {} : { toolConfig: { functionCallingConfig: config } };
}

function readUsage(value: unknown): Usage | undefined {
  if (!isJsonObject(value) || typeof value.promptTokenCount !== 'number') return undefined;
  const n = (key: string): number => (typeof value[key] === 'number' ? (value[key] as number) : 0);
  const thoughts = n('thoughtsTokenCount');
  const cached = n('cachedContentTokenCount');
  return {
    inputTokens: n('promptTokenCount'),
    outputTokens: n('candidatesTokenCount') + thoughts,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    ...(thoughts > 0 ? { reasoningTokens: thoughts } : {}),
  };
}

function inlineImage(image: ImagePart): JsonObject {
  return { inlineData: { mimeType: image.mimeType, data: image.data } };
}

/** The conversation as Gemini `contents`, consecutive turns of one role joined. */
export function wireContents(
  messages: readonly Message[],
  model: string,
  vision: boolean,
): JsonObject[] {
  const out: { role: 'user' | 'model'; parts: Json[] }[] = [];
  const nested = isGemini3(model);
  const names = new Map<string, string>();
  let pending: ImagePart[] = [];
  const add = (role: 'user' | 'model', parts: Json[]): void => {
    if (parts.length === 0) return;
    const last = out.at(-1);
    if (last?.role === role) last.parts.push(...parts);
    else out.push({ role, parts: [...parts] });
  };
  const flush = (): void => {
    if (pending.length === 0) return;
    add('user', [
      { text: 'Images returned by the tool calls above:' },
      ...pending.map(inlineImage),
    ]);
    pending = [];
  };
  const images = (content: readonly Part[]): ImagePart[] =>
    vision ? content.filter((p): p is ImagePart => p.type === 'image') : [];
  const wireId = (id: string): string | undefined =>
    id.startsWith(LOCAL_ID) ? undefined : wireCallId(id, 64);
  for (const message of messages) {
    if (message.role !== 'tool') flush();
    if (message.role === 'user') {
      const text = sanitizeText(messageText(message));
      add('user', [
        ...(text === '' ? [] : [{ text }]),
        ...images(message.content).map(inlineImage),
      ]);
    } else if (message.role === 'tool') {
      const output = sanitizeText(messageText(message));
      const id = wireId(message.callId);
      const pics = images(message.content);
      add('user', [
        {
          functionResponse: {
            ...(id === undefined ? {} : { id }),
            name: names.get(message.callId) ?? 'tool',
            response: message.isError ? { error: output } : { output },
            ...(nested && pics.length > 0 ? { parts: pics.map(inlineImage) } : {}),
          },
        },
      ]);
      if (!nested) pending.push(...pics);
    } else {
      names.clear();
      for (const call of toolCalls(message)) names.set(call.id, call.name);
      const replay = message.replay?.provider === REPLAY ? message.replay.data : undefined;
      if (Array.isArray(replay)) {
        add('model', replay);
      } else {
        const text = sanitizeText(messageText(message));
        add('model', [
          ...(text === '' ? [] : [{ text }]),
          ...toolCalls(message).map((call) => {
            const id = wireId(call.id);
            return {
              functionCall: {
                name: call.name,
                args: call.arguments,
                ...(id === undefined ? {} : { id }),
              },
            };
          }),
        ]);
      }
    }
  }
  flush();
  return out;
}
