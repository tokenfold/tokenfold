// OpenTelemetry GenAI semantic conventions over structural types: anything shaped like a
// `@tokenfold/ai` model or `@tokenfold/agent` observer works, without importing either package.

import { clip, requireInteger, safeCall } from '@tokenfold/util';
import type { Counter, Histogram } from './meter.ts';
import { errorType, recordErrorType, type Span } from './span.ts';
import type { Tracer } from './tracer.ts';
import type { SpanContext } from './types.ts';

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

type RequestOf<M extends ModelLike> = Parameters<M['stream']>[0];
type EventOf<M extends ModelLike> = M['stream'] extends (request: never) => AsyncIterable<infer E>
  ? E
  : never;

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

export interface TracedModelOptions {
  /** The span each call goes under: a fixed span or context, or a function asked per call. */
  readonly parent?: Span | SpanContext | (() => Span | SpanContext | undefined);
  /** `gen_ai.conversation.id` on every call. */
  readonly conversationId?: string;
}

/**
 * Wraps a model so every call is a `chat {model}` client span with GenAI attributes, plus the
 * `gen_ai.client.token.usage` and `gen_ai.client.operation.duration` metrics. Events pass through
 * unchanged; a failure marks the span by error type and is rethrown.
 */
export class TracedModel<M extends ModelLike> {
  readonly id: string;
  readonly provider: string;
  readonly info: M['info'];
  readonly #inner: M;
  readonly #tracer: Tracer;
  readonly #options: TracedModelOptions;
  readonly #tokens: Histogram;
  readonly #duration: Histogram;

  constructor(inner: M, tracer: Tracer, options: TracedModelOptions = {}) {
    if (typeof inner?.stream !== 'function') throw new TypeError('inner must be a model.');
    this.#inner = inner;
    this.#tracer = tracer;
    this.#options = options;
    this.id = inner.id;
    this.provider = inner.provider;
    this.info = inner.info;
    this.#tokens = tracer.meter.histogram(GenAI.METRIC_TOKEN_USAGE, {
      unit: '{token}',
      boundaries: TOKEN_BOUNDARIES,
    });
    this.#duration = tracer.meter.histogram(GenAI.METRIC_OPERATION_DURATION, {
      unit: 's',
      boundaries: DURATION_BOUNDARIES,
    });
  }

  async *stream(request: RequestOf<M>): AsyncGenerator<EventOf<M>> {
    const r = (request ?? {}) as ModelRequestLike;
    let parent: Span | SpanContext | undefined;
    try {
      parent =
        typeof this.#options.parent === 'function' ? this.#options.parent() : this.#options.parent;
    } catch {
      // The parent context is optional even when its source fails.
    }
    const base = {
      [GenAI.OPERATION]: 'chat',
      [GenAI.PROVIDER]: this.provider,
      [GenAI.REQUEST_MODEL]: this.id,
    };
    let span: Span;
    try {
      span = this.#tracer.startSpan({
        name: `chat ${this.id}`,
        kind: 'client',
        ...(parent === undefined ? {} : { parent }),
        attributes: {
          ...base,
          [GenAI.REQUEST_MAX_TOKENS]: r.maxOutputTokens,
          [GenAI.REQUEST_TEMPERATURE]: r.temperature,
          [GenAI.CONVERSATION_ID]: this.#options.conversationId,
        },
      });
    } catch {
      yield* this.#inner.stream(request as never) as AsyncIterable<EventOf<M>>;
      return;
    }
    const started = performance.now();
    let failureType: string | undefined;
    let reported: UsageLike | undefined;
    try {
      for await (const event of this.#inner.stream(request as never) as AsyncIterable<EventOf<M>>) {
        safeCall(() => {
          const e = event as ModelEventLike;
          if (e.type === 'usage' && e.usage !== undefined) reported = { ...e.usage };
          if (e.type === 'done') {
            if (e.message?.stopReason !== undefined)
              span.setAttribute(GenAI.RESPONSE_FINISH_REASONS, [e.message.stopReason]);
            if (e.message?.model !== undefined)
              span.setAttribute(GenAI.RESPONSE_MODEL, e.message.model);
            const usage = e.usage ?? reported;
            if (usage !== undefined) {
              span.setAttributes(usageAttributes(usage));
              this.#tokens.record(usage.inputTokens, { ...base, [GenAI.TOKEN_TYPE]: 'input' });
              this.#tokens.record(usage.outputTokens, { ...base, [GenAI.TOKEN_TYPE]: 'output' });
            }
          }
        }, []);
        yield event;
      }
    } catch (error) {
      const type = errorType(error);
      failureType = type;
      safeCall(() => recordErrorType(span, type), []);
      throw error;
    } finally {
      safeCall(
        () =>
          this.#duration.record((performance.now() - started) / 1000, {
            ...base,
            [GenAI.ERROR_TYPE]: failureType,
          }),
        [],
      );
      safeCall(() => span.end(), []);
    }
  }
}

/** Agent events as `@tokenfold/agent` emits them; only the fields read here. */
export type AgentEventLike =
  | { readonly type: 'turn_start'; readonly turn: number }
  | { readonly type: 'turn_end'; readonly turn: number }
  | {
      readonly type: 'tool_start';
      readonly callId: string;
      readonly name: string;
      readonly input?: unknown;
    }
  | {
      readonly type: 'tool_end';
      readonly callId: string;
      readonly name: string;
      readonly isError: boolean;
      readonly blocked: boolean;
      readonly decisionId?: string;
      readonly reasonCode?: string;
    }
  | { readonly type: 'usage'; readonly turn: number; readonly usage: UsageLike }
  | { readonly type: 'end'; readonly reason: string; readonly limit?: string }
  | { readonly type: string };

export interface AgentTracerOptions {
  /** `gen_ai.agent.name`, and the run span's name: `invoke_agent {name}`. Defaults to `agent`. */
  readonly agentName?: string;
  readonly conversationId?: string;
  /** The span runs go under. */
  readonly parent?: Span | SpanContext;
  /** Record tool arguments (content). Also needs a redactor that allows content. Defaults to false. */
  readonly content?: boolean;
  /** Open tool spans held at once. Defaults to 256. */
  readonly maxOpenTools?: number;
}

const ERROR_REASONS: ReadonlySet<string> = new Set(['error', 'stopped']);

/**
 * Turns an agent run's events into spans: `invoke_agent {name}` for the run, `turn {n}` below it,
 * and `execute_tool {tool}` below the turn. Use one per run at a time; it resets after `end`.
 * Guarded by the agent, as every observer is.
 */
export class AgentTracer {
  readonly #tracer: Tracer;
  readonly #options: AgentTracerOptions;
  readonly #maxOpen: number;
  readonly #toolCalls: Counter;
  #run: Span | undefined;
  #turn: Span | undefined;
  #tools = new Map<string, Span>();
  #usage = { input: 0, output: 0 };

  constructor(tracer: Tracer, options: AgentTracerOptions = {}) {
    this.#tracer = tracer;
    this.#options = options;
    this.#maxOpen = requireInteger(options.maxOpenTools ?? 256, 'maxOpenTools');
    this.#toolCalls = tracer.meter.counter('gen_ai.agent.tool_calls', { unit: '{call}' });
  }

  /** The current run's span, for work done inside the run (model calls, for example). */
  get span(): Span | undefined {
    return this.#run;
  }

  onEvent(event: AgentEventLike): void {
    switch (event.type) {
      case 'turn_start': {
        const run = this.#ensureRun();
        this.#turn?.end();
        this.#turn = this.#tracer.startSpan({
          name: `turn ${(event as { turn: number }).turn}`,
          parent: run,
        });
        break;
      }
      case 'turn_end':
        this.#turn?.end();
        this.#turn = undefined;
        break;
      case 'usage': {
        const { usage } = event as { usage: UsageLike };
        this.#turn?.setAttributes(usageAttributes(usage));
        this.#usage.input += usage.inputTokens;
        this.#usage.output += usage.outputTokens;
        break;
      }
      case 'tool_start': {
        const e = event as { callId: string; name: string; input?: unknown };
        if (this.#tools.size >= this.#maxOpen) break;
        const parent = this.#turn ?? this.#ensureRun();
        const args =
          this.#options.content === true && e.input !== undefined
            ? clip(JSON.stringify(e.input) ?? '', 4096)
            : undefined;
        this.#tools.set(
          e.callId,
          this.#tracer.startSpan({
            name: `execute_tool ${e.name}`,
            parent,
            attributes: {
              [GenAI.OPERATION]: 'execute_tool',
              [GenAI.TOOL_NAME]: e.name,
              [GenAI.TOOL_CALL_ID]: e.callId,
              [GenAI.TOOL_CALL_ARGUMENTS]: args,
            },
          }),
        );
        break;
      }
      case 'tool_end': {
        const e = event as {
          callId: string;
          name: string;
          isError: boolean;
          blocked: boolean;
          decisionId?: string;
          reasonCode?: string;
        };
        const span = this.#tools.get(e.callId);
        this.#tools.delete(e.callId);
        this.#toolCalls.add(1, {
          [GenAI.TOOL_NAME]: e.name,
          outcome: e.blocked ? 'blocked' : e.isError ? 'error' : 'ok',
        });
        if (span === undefined) break;
        span.setAttributes({
          'tool.blocked': e.blocked,
          'policy.decision_id': e.decisionId,
          'policy.reason_code': e.reasonCode,
        });
        if (e.isError)
          span.setStatus({ code: 'error', message: e.blocked ? 'blocked' : 'tool error' });
        span.end();
        break;
      }
      case 'end': {
        const e = event as { reason: string; limit?: string };
        for (const span of this.#tools.values())
          span.setStatus({ code: 'error', message: 'interrupted' }).end();
        this.#turn?.end();
        const run = this.#ensureRun();
        run.setAttributes({
          'agent.end_reason': e.reason,
          'agent.limit': e.limit,
          [GenAI.INPUT_TOKENS]: this.#usage.input,
          [GenAI.OUTPUT_TOKENS]: this.#usage.output,
        });
        run.setStatus(
          ERROR_REASONS.has(e.reason) ? { code: 'error', message: e.reason } : { code: 'ok' },
        );
        run.end();
        this.#run = undefined;
        this.#turn = undefined;
        this.#tools = new Map();
        this.#usage = { input: 0, output: 0 };
        break;
      }
      default:
        break;
    }
  }

  #ensureRun(): Span {
    if (this.#run === undefined) {
      const name = this.#options.agentName ?? 'agent';
      this.#run = this.#tracer.startSpan({
        name: `invoke_agent ${name}`,
        ...(this.#options.parent === undefined ? {} : { parent: this.#options.parent }),
        attributes: {
          [GenAI.OPERATION]: 'invoke_agent',
          [GenAI.AGENT_NAME]: name,
          [GenAI.CONVERSATION_ID]: this.#options.conversationId,
        },
      });
    }
    return this.#run;
  }
}
