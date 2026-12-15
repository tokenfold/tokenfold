import { safeCall } from '@tokenfold/util';
import {
  DURATION_BOUNDARIES,
  GenAI,
  type ModelEventLike,
  type ModelLike,
  type ModelRequestLike,
  TOKEN_BOUNDARIES,
  type UsageLike,
  usageAttributes,
} from './genai-attributes.ts';
import type { Histogram } from './meter.ts';
import { requireTracer } from './require-tracer.ts';
import { errorType, recordErrorType, type Span } from './span.ts';
import type { Tracer } from './tracer.ts';
import type { SpanContext } from './types.ts';

type RequestOf<M extends ModelLike> = Parameters<M['stream']>[0];
type EventOf<M extends ModelLike> = M['stream'] extends (request: never) => AsyncIterable<infer E>
  ? E
  : never;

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
    requireTracer(tracer);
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
    const clock = this.#tracer.clock;
    // Timing is best effort: a clock that fails leaves the duration unrecorded, not the call.
    const started = readClock(clock);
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
          this.#duration.record((readClock(clock) - started) / 1000, {
            ...base,
            [GenAI.ERROR_TYPE]: failureType,
          }),
        [],
      );
      safeCall(() => span.end(), []);
    }
  }
}

/** The clock's time, or NaN when it fails: the histogram drops a non-finite duration. */
function readClock(clock: Tracer['clock']): number {
  try {
    return clock.now();
  } catch {
    return Number.NaN;
  }
}
