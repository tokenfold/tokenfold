import type { Clock } from '@tokenfold/util';
import type { Redactor } from './redactor.ts';
import type {
  Attributes,
  SpanContext,
  SpanKind,
  SpanLink,
  SpanRecord,
  SpanStatus,
  StoredAttributes,
} from './types.ts';

/** What a span needs from the tracer that made it. Internal. */
export interface SpanHost {
  readonly clock: Clock;
  readonly redactor: Redactor;
  readonly maxAttributes: number;
  readonly maxEvents: number;
  readonly maxLinks: number;
  finish(record: SpanRecord): void;
}

/** Longest event name kept, as for span names. */
const MAX_NAME_CHARS = 256;
/** Longest status message kept. */
const MAX_STATUS_CHARS = 1024;

/** `ms` when it is a finite time, otherwise the clock's current time. */
function timeOr(ms: number | undefined, clock: Clock): number {
  return typeof ms === 'number' && Number.isFinite(ms) ? ms : clock.now();
}

/** Copies attributes through the redactor, up to `max`; returns how many were dropped. */
export function storeAttributes(
  into: StoredAttributes,
  attributes: Attributes | undefined,
  redactor: Redactor,
  max: number,
): number {
  if (attributes === undefined) return 0;
  let dropped = 0;
  for (const [key, raw] of Object.entries(attributes)) {
    const value = redactor.redact(key, raw);
    if (value === undefined) continue;
    if (!Object.hasOwn(into, key) && Object.keys(into).length >= max) {
      dropped++;
      continue;
    }
    Object.defineProperty(into, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return dropped;
}

/**
 * One unit of work in a trace. Create spans with `Tracer.startSpan`. A span that was not sampled
 * still has a context to propagate, but records nothing. Ending is idempotent; changes after the
 * end are ignored.
 */
export class Span {
  readonly context: SpanContext;
  readonly name: string;
  readonly kind: SpanKind;
  readonly parentSpanId: string | undefined;
  readonly startMs: number;
  readonly #host: SpanHost | undefined;
  readonly #attributes: StoredAttributes = {};
  readonly #events: SpanRecord['events'][number][] = [];
  readonly #links: SpanRecord['links'][number][] = [];
  readonly #dropped = { attributes: 0, events: 0, links: 0 };
  #status: SpanStatus = { code: 'unset' };
  #ended = false;

  /** @internal Use `Tracer.startSpan`. A span without a host records nothing. */
  constructor(init: {
    context: SpanContext;
    name: string;
    kind: SpanKind;
    parentSpanId: string | undefined;
    startMs: number;
    host: SpanHost | undefined;
    attributes?: Attributes | undefined;
    links?: readonly SpanLink[] | undefined;
  }) {
    this.context = init.context;
    this.name = init.name;
    this.kind = init.kind;
    this.parentSpanId = init.parentSpanId;
    // A non-finite start (NaN from a bad clock or caller) would break export: use now instead.
    this.startMs = init.host === undefined ? init.startMs : timeOr(init.startMs, init.host.clock);
    this.#host = init.context.sampled ? init.host : undefined;
    this.setAttributes(init.attributes ?? {});
    for (const link of init.links ?? []) this.addLink(link);
  }

  /** Whether this span records anything (sampled and not yet ended). */
  get isRecording(): boolean {
    return this.#host !== undefined && !this.#ended;
  }

  get ended(): boolean {
    return this.#ended;
  }

  setAttribute(key: string, value: AttributeValueOrUndefined): this {
    return this.setAttributes({ [key]: value });
  }

  setAttributes(attributes: Attributes): this {
    const host = this.#host;
    if (host === undefined || this.#ended) return this;
    this.#dropped.attributes += storeAttributes(
      this.#attributes,
      attributes,
      host.redactor,
      host.maxAttributes,
    );
    return this;
  }

  addEvent(name: string, attributes?: Attributes, timeMs?: number): this {
    const host = this.#host;
    if (host === undefined || this.#ended) return this;
    if (this.#events.length >= host.maxEvents) {
      this.#dropped.events++;
      return this;
    }
    const stored: StoredAttributes = {};
    storeAttributes(stored, attributes, host.redactor, host.maxAttributes);
    this.#events.push({
      name: host.redactor.redactText(String(name), MAX_NAME_CHARS),
      timeMs: timeOr(timeMs, host.clock),
      attributes: stored,
    });
    return this;
  }

  addLink(link: SpanLink): this {
    const host = this.#host;
    if (host === undefined || this.#ended) return this;
    if (this.#links.length >= host.maxLinks) {
      this.#dropped.links++;
      return this;
    }
    const stored: StoredAttributes = {};
    storeAttributes(stored, link.attributes, host.redactor, host.maxAttributes);
    this.#links.push({ traceId: link.traceId, spanId: link.spanId, attributes: stored });
    return this;
  }

  /** Sets the outcome. An error message goes through the redactor and is clipped to 1,024 characters. */
  setStatus(status: SpanStatus): this {
    const host = this.#host;
    if (host === undefined || this.#ended) return this;
    const { code } = status;
    const message = code === 'error' ? status.message : undefined;
    this.#status =
      code === 'error' && message !== undefined
        ? { code, message: host.redactor.redactText(String(message), MAX_STATUS_CHARS) }
        : { code };
    return this;
  }

  /**
   * Marks the span failed by an error. Records the error's type only, never its message, which can
   * hold user data.
   */
  recordError(error: unknown): this {
    recordErrorType(this, errorType(error));
    return this;
  }

  /** Ends the span. Only the first call counts. */
  end(endMs?: number): void {
    if (this.#ended) return;
    this.#ended = true;
    const host = this.#host;
    if (host === undefined) return;
    host.finish({
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      ...(this.parentSpanId === undefined ? {} : { parentSpanId: this.parentSpanId }),
      name: this.name,
      kind: this.kind,
      startMs: this.startMs,
      endMs: Math.max(this.startMs, timeOr(endMs, host.clock)),
      attributes: { ...this.#attributes },
      events: [...this.#events],
      links: [...this.#links],
      status: this.#status,
      dropped: { ...this.#dropped },
    });
  }
}

type AttributeValueOrUndefined = Attributes[string];

export function errorType(error: unknown): string {
  try {
    if (!(error instanceof Error)) return typeof error;
    for (const type of [
      TypeError,
      RangeError,
      ReferenceError,
      SyntaxError,
      URIError,
      EvalError,
      AggregateError,
      DOMException,
    ]) {
      if (error instanceof type) return type.name;
    }
    return 'Error';
  } catch {
    return 'Error';
  }
}

export function recordErrorType(span: Span, type: string): void {
  span.addEvent('exception', { 'exception.type': type });
  span.setAttribute('error.type', type);
  span.setStatus({ code: 'error' });
}
