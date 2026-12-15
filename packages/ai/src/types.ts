import type { Json, JsonObject } from '@tokenfold/util';

/** One piece of message content, in the order it was produced. */
export type Part = TextPart | ImagePart | ReasoningPart | ToolCallPart;

export interface TextPart {
  readonly type: 'text';
  readonly text: string;
}

/** An inline image. `data` is base64 without a `data:` prefix. */
export interface ImagePart {
  readonly type: 'image';
  readonly mimeType: string;
  readonly data: string;
}

/**
 * Model reasoning. `signature` and `redacted` are provider evidence that some providers require
 * back, unchanged, on later turns. Reasoning is only ever sent back to the model that produced it.
 */
export interface ReasoningPart {
  readonly type: 'reasoning';
  readonly text: string;
  readonly signature?: string;
  readonly redacted?: string;
}

/**
 * A tool call. When the call cannot be run as sent (its arguments were not a JSON object, or the
 * reply was cut off while writing it), `argumentsError` says why and `arguments` is `{}`. An agent
 * returns that text to the model as an error result and never runs the tool.
 */
export interface ToolCallPart {
  readonly type: 'tool_call';
  readonly id: string;
  readonly name: string;
  readonly arguments: JsonObject;
  readonly argumentsError?: string;
}

/** Why a model stopped. */
export type StopReason = 'stop' | 'tool_calls' | 'length' | 'refusal';

export interface UserMessage {
  readonly role: 'user';
  readonly content: readonly Part[];
}

export interface AssistantMessage {
  readonly role: 'assistant';
  readonly content: readonly Part[];
  readonly stopReason?: StopReason;
  /** The model that produced the reply. Reasoning and replay data go back only to that model. */
  readonly model?: string;
  /** Provider-owned data needed to send the reply back exactly as produced. Opaque elsewhere. */
  readonly replay?: { readonly provider: string; readonly data: Json };
  /**
   * The reply ended while it was being written (the run was stopped, or the provider failed partway).
   * Its content is what had streamed by then, without tool calls.
   */
  readonly interrupted?: true;
}

export interface ToolMessage {
  readonly role: 'tool';
  readonly callId: string;
  readonly content: readonly Part[];
  readonly isError?: boolean;
  /** Output for the application alongside the content. Never sent to a model. */
  readonly structured?: Json;
}

export type Message = UserMessage | AssistantMessage | ToolMessage;

/** A tool as a model sees it. `parameters` is a JSON Schema object. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonObject;
  /** Ask the provider to sample arguments against the schema: `prefer` falls back, `require` refuses. */
  readonly strict?: 'prefer' | 'require';
}

/** Requested reasoning effort, lowest to highest. Providers map it; models without reasoning ignore it. */
export type ReasoningLevel = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const REASONING_LEVELS: readonly ReasoningLevel[] = Object.freeze([
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export interface ModelRequest {
  readonly system?: string;
  readonly messages: readonly Message[];
  readonly tools?: readonly ToolSpec[];
  readonly toolChoice?: 'auto' | 'none' | 'required' | { readonly name: string };
  /** Required: every model call can be cancelled. */
  readonly signal: AbortSignal;
  readonly reasoning?: ReasoningLevel;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  /** A stable id for one conversation, used only for provider prompt-cache routing. Never sent as content. */
  readonly cacheKey?: string;
  /** `false` for a one-off request not worth caching. */
  readonly cache?: false;
}

/** Tokens a request used, as the provider reported them. */
export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Input tokens read from the provider's prompt cache (included in `inputTokens`). */
  readonly cachedInputTokens?: number;
  /** Input tokens written to the prompt cache (included in `inputTokens`). */
  readonly cacheWriteTokens?: number;
  /** Input tokens written with long (1 hour or more) retention. */
  readonly cacheWriteLongTokens?: number;
  /** Output tokens spent on reasoning (included in `outputTokens`). */
  readonly reasoningTokens?: number;
}

/**
 * What a model streams. Deltas are for showing progress; the `done` event, always last, carries the
 * completed message that counts.
 */
export type ModelEvent =
  | { readonly type: 'text'; readonly index: number; readonly text: string }
  | { readonly type: 'reasoning'; readonly index: number; readonly text: string }
  | {
      readonly type: 'tool_call_delta';
      readonly index: number;
      readonly id?: string;
      readonly name: string;
      readonly text: string;
    }
  | { readonly type: 'usage'; readonly usage: Usage }
  | { readonly type: 'done'; readonly message: AssistantMessage; readonly usage?: Usage };

/** Per-million-token prices in US dollars. */
export interface Pricing {
  readonly input: number;
  readonly output: number;
  readonly cachedInput?: number;
  readonly cacheWrite?: number;
  readonly cacheWriteLong?: number;
  /** Higher prices that apply once a request's input passes `inputTokensAbove`. */
  readonly tiers?: readonly (Omit<Pricing, 'tiers'> & { readonly inputTokensAbove: number })[];
}

/** What an application knows about a model. Nothing here is fetched; the app supplies it. */
export interface ModelInfo {
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly vision?: boolean;
  readonly reasoning?: boolean;
  readonly pricing?: Pricing;
}

/** A model that streams replies. The only port in this package. */
export interface Model {
  /** The model id as the provider names it. */
  readonly id: string;
  /** A short provider name, such as `cloudflare` or `openai`. */
  readonly provider: string;
  readonly info: ModelInfo;
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
}
