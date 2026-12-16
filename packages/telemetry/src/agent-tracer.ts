import { clip, requireInteger } from '@tokenfold/util';
import { GenAI, type UsageLike, usageAttributes } from './genai-attributes.ts';
import type { Counter } from './meter.ts';
import { requireTracer } from './require-tracer.ts';
import type { Span } from './span.ts';
import type { Tracer } from './tracer.ts';
import type { SpanContext } from './types.ts';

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

const ERROR_REASONS: ReadonlySet<string> = new Set(['error', 'stopped', 'stalled', 'length']);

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
  #usage = { input: 0, output: 0, cached: 0 };

  constructor(tracer: Tracer, options: AgentTracerOptions = {}) {
    requireTracer(tracer);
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
        this.#usage.cached += usage.cachedInputTokens ?? 0;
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
          [GenAI.CACHE_READ_INPUT_TOKENS]: this.#usage.cached,
          'agent.cache_read_ratio': this.#usage.input
            ? this.#usage.cached / this.#usage.input
            : undefined,
          [GenAI.OUTPUT_TOKENS]: this.#usage.output,
        });
        run.setStatus(
          ERROR_REASONS.has(e.reason) ? { code: 'error', message: e.reason } : { code: 'ok' },
        );
        run.end();
        this.#run = undefined;
        this.#turn = undefined;
        this.#tools = new Map();
        this.#usage = { input: 0, output: 0, cached: 0 };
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
