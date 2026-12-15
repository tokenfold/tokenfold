/** GenAI attribute and metric names. */
const names = {
  OPERATION: 'gen_ai.operation.name',
  PROVIDER: 'gen_ai.provider.name',
  REQUEST_MODEL: 'gen_ai.request.model',
  REQUEST_MAX_TOKENS: 'gen_ai.request.max_tokens',
  REQUEST_TEMPERATURE: 'gen_ai.request.temperature',
  RESPONSE_MODEL: 'gen_ai.response.model',
  RESPONSE_FINISH_REASONS: 'gen_ai.response.finish_reasons',
  INPUT_TOKENS: 'gen_ai.usage.input_tokens',
  OUTPUT_TOKENS: 'gen_ai.usage.output_tokens',
  CACHE_READ_INPUT_TOKENS: 'gen_ai.usage.cache_read.input_tokens',
  CACHE_CREATION_INPUT_TOKENS: 'gen_ai.usage.cache_creation.input_tokens',
  /** Not yet in the conventions; named after them. */
  REASONING_OUTPUT_TOKENS: 'gen_ai.usage.reasoning.output_tokens',
  CONVERSATION_ID: 'gen_ai.conversation.id',
  AGENT_NAME: 'gen_ai.agent.name',
  TOOL_NAME: 'gen_ai.tool.name',
  TOOL_CALL_ID: 'gen_ai.tool.call.id',
  /** Content: kept only when the tracer's redactor allows content. */
  TOOL_CALL_ARGUMENTS: 'gen_ai.tool.call.arguments',
  TOKEN_TYPE: 'gen_ai.token.type',
  ERROR_TYPE: 'error.type',
  METRIC_TOKEN_USAGE: 'gen_ai.client.token.usage',
  METRIC_OPERATION_DURATION: 'gen_ai.client.operation.duration',
} as const;

export const GenAI: typeof names = Object.freeze(names);

/** Token-count bucket bounds the conventions recommend for `gen_ai.client.token.usage`. */
export const TOKEN_BOUNDARIES: readonly number[] = Object.freeze([
  1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864,
]);
/** Duration bucket bounds, in seconds, for `gen_ai.client.operation.duration`. */
export const DURATION_BOUNDARIES: readonly number[] = Object.freeze([
  0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92,
]);

/** Token usage as `@tokenfold/ai` reports it. */
export interface UsageLike {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cacheWriteLongTokens?: number;
  readonly reasoningTokens?: number;
}

/** What a traced model reads from a request. */
export interface ModelRequestLike {
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
}

/** What a traced model reads from its events. */
export interface ModelEventLike {
  readonly type: string;
  readonly usage?: UsageLike;
  readonly message?: { readonly stopReason?: string; readonly model?: string };
}

/** Anything shaped like a `@tokenfold/ai` `Model`. */
export interface ModelLike {
  readonly id: string;
  readonly provider: string;
  readonly info?: unknown;
  stream(request: never): AsyncIterable<ModelEventLike>;
}

/** Usage as GenAI span attributes. */
export function usageAttributes(usage: UsageLike): Record<string, number> {
  const write = (usage.cacheWriteTokens ?? 0) + (usage.cacheWriteLongTokens ?? 0);
  return {
    [GenAI.INPUT_TOKENS]: usage.inputTokens,
    [GenAI.OUTPUT_TOKENS]: usage.outputTokens,
    ...(usage.cachedInputTokens === undefined
      ? {}
      : { [GenAI.CACHE_READ_INPUT_TOKENS]: usage.cachedInputTokens }),
    ...(write > 0 ? { [GenAI.CACHE_CREATION_INPUT_TOKENS]: write } : {}),
    ...(usage.reasoningTokens === undefined
      ? {}
      : { [GenAI.REASONING_OUTPUT_TOKENS]: usage.reasoningTokens }),
  };
}
