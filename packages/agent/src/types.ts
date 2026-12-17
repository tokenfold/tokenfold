import type {
  AssistantMessage,
  ImagePart,
  Message,
  Model,
  ModelRequest,
  TextPart,
  ToolMessage,
  Usage,
  UserMessage,
} from '@tokenfold/ai';
import type { Clock, Json, JsonObject } from '@tokenfold/util';
import type { TaskBudget, TaskUsage, UsageMeter } from './task-budget.ts';

// ── Tools ───────────────────────────────────────────────────────────────────

/** Services the loop offers a running tool. */
export interface ToolContext {
  /** The call being run, as the model named it. */
  readonly callId: string;
  /**
   * The call's stable identity: the same every time this call runs, including when a lost run is
   * resumed. A tool with external effects passes it to the service as an idempotency key.
   */
  readonly operationId: string;
  /** Aborts when the run is stopped. A tool should end promptly when it does. */
  readonly signal: AbortSignal;
  /** Reports progress for display (recent output, a percentage). Never shown to the model. */
  progress(text: string): void;
  /** Asks for the run to end after this batch without another model turn. Honored only on success. */
  endRun(): void;
  /** Relays a nested gate's stop: remaining calls are refused and no further turn runs. */
  stopRun(): void;
}

/** What a tool returns. Content is text and images only. */
export interface ToolResult {
  readonly content: readonly (TextPart | ImagePart)[];
  /** Output for the application. Recorded on the tool message, never sent to a model. */
  readonly structured?: Json;
  readonly isError?: boolean;
}

/** How a tool may be run. */
export interface ToolTraits {
  /** Never runs alongside other calls; its whole batch runs one at a time. */
  readonly sequential?: boolean;
  /** Running it again with the same input has no further effect, so a resumed run may repeat it. */
  readonly replaySafe?: boolean;
  /** Changes nothing outside itself. For policy and display. */
  readonly readOnly?: boolean;
}

/** An executable tool. `BaseTool` and `FunctionTool` implement it. */
export interface Tool {
  readonly name: string;
  readonly description: string;
  /** A JSON Schema object for the input. */
  readonly parameters: JsonObject;
  readonly traits?: ToolTraits | undefined;
  readonly strict?: 'prefer' | 'require' | undefined;
  /** Validates and normalizes input before gating. Throwing reports the message to the model. */
  parse?(input: JsonObject): JsonObject;
  execute(input: JsonObject, context: ToolContext): Promise<ToolResult | string>;
}

/** A call the loop is about to run, as gates and filters see it. */
export interface ToolCall {
  readonly callId: string;
  readonly name: string;
  readonly input: JsonObject;
}

// ── Ports ───────────────────────────────────────────────────────────────────

/** Persists each message before the loop moves on. The only required port. */
export interface Checkpointer {
  save(message: Message, signal: AbortSignal): Promise<void>;
}

/** A gate's answer for one call. */
export type GateDecision =
  | { readonly allow: true; readonly input?: JsonObject; readonly decisionId?: string }
  | {
      readonly allow: false;
      readonly reason: string;
      readonly reasonCode?: string;
      readonly decisionId?: string;
      /** Also end the run after this batch. */
      readonly stop?: boolean;
    };

/**
 * Decides whether a call runs, possibly with edited input. Fails closed: when `check` throws, the
 * call does not run and the run stops with that error.
 */
export interface ToolGate {
  check(call: ToolCall, signal: AbortSignal): Promise<GateDecision>;
}

/** Rewrites a result before it is saved (truncation, redaction). Throwing stops the run. */
export interface ToolResultFilter {
  filter(call: ToolCall, result: ToolResult, signal: AbortSignal): Promise<ToolResult>;
}

/** Messages a person sent while the run was working, delivered between turns. */
export interface SteeringSource {
  take(signal: AbortSignal): Promise<readonly UserMessage[]>;
}

/** Derives the model-visible context before each turn (compaction, for example). */
export interface ContextPreparer {
  prepare(
    messages: readonly Message[],
    signal: AbortSignal,
    meter?: UsageMeter,
    /** When composing with compaction, supply the latest original user message or null. */
    latestUser?: UserMessage | null,
  ): Promise<readonly Message[]>;
}

/**
 * Called once per turn when the provider says the context is too large. Return a smaller
 * model-visible context to retry that turn with, or `undefined` to fail the run.
 */
export interface OverflowRecovery {
  recover(
    messages: readonly Message[],
    signal: AbortSignal,
    meter?: UsageMeter,
  ): Promise<readonly Message[] | undefined>;
}

/** Which tools are declared to the next turn. Others stay executable but calls to them are refused. */
export interface ToolSelector {
  active(
    messages: readonly Message[],
    tools: readonly Tool[],
    signal: AbortSignal,
  ): ReadonlySet<string> | Promise<ReadonlySet<string>>;
}

export interface ProgressDetector {
  stalled(messages: readonly Message[]): boolean;
}

export type CompletionDecision =
  | { readonly action: 'accept' | 'needs_input' }
  | { readonly action: 'continue'; readonly feedback: string };
export interface CompletionCheck {
  check(messages: readonly Message[], signal: AbortSignal): Promise<CompletionDecision>;
}

/** Watches a run. Guarded: an observer that throws or rejects cannot change the run. */
export interface AgentObserver {
  onEvent(event: AgentEvent): void | Promise<void>;
}

// ── Events ──────────────────────────────────────────────────────────────────

export type EndReason =
  | 'length'
  | 'refusal'
  | 'stalled'
  | 'needs_input'
  | 'complete'
  | 'limit'
  | 'stopped'
  | 'ended_by_tool'
  | 'error';
export type LimitKind =
  'task' | 'turns' | 'toolCalls' | 'inputTokens' | 'outputTokens' | 'deadline';

export type AgentEvent =
  | { readonly type: 'turn_start'; readonly turn: number }
  | { readonly type: 'turn_end'; readonly turn: number }
  | { readonly type: 'text'; readonly turn: number; readonly text: string }
  | { readonly type: 'reasoning'; readonly turn: number; readonly text: string }
  | {
      readonly type: 'tool_call_delta';
      readonly turn: number;
      readonly index: number;
      readonly name: string;
      readonly callId?: string;
      readonly text: string;
    }
  | { readonly type: 'message'; readonly message: Message }
  | { readonly type: 'usage'; readonly turn: number; readonly usage: Usage }
  | {
      readonly type: 'tool_start';
      readonly callId: string;
      readonly name: string;
      readonly input: JsonObject;
    }
  | {
      readonly type: 'tool_progress';
      readonly callId: string;
      readonly name: string;
      readonly text: string;
    }
  | {
      readonly type: 'tool_end';
      readonly callId: string;
      readonly name: string;
      readonly isError: boolean;
      readonly blocked: boolean;
      readonly durationMs?: number;
      readonly decisionId?: string;
      readonly reasonCode?: string;
    }
  | { readonly type: 'steer'; readonly count: number }
  | { readonly type: 'context_overflow'; readonly turn: number; readonly recovered: boolean }
  | { readonly type: 'limit'; readonly limit: LimitKind }
  | {
      readonly type: 'end';
      readonly reason: EndReason;
      readonly limit?: LimitKind;
      readonly error?: string;
    };

// ── Options ─────────────────────────────────────────────────────────────────

/** Budgets for one run. Token budgets count provider-reported usage. */
export interface RunLimits {
  /** Model turns. Required. */
  readonly maxTurns: number;
  /** Tool executions. Later calls get a "not run" result and the model answers with what it has. */
  readonly maxToolCalls?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  /** Wall-clock budget from the run's start, in milliseconds. */
  readonly deadlineMs?: number;
  /** Most calls running at once when tools run in parallel. Defaults to 4. */
  readonly maxConcurrency?: number;
  /** Longest text a tool result keeps; longer text is cut with a note. Defaults to 50,000. */
  readonly maxToolResultChars?: number;
  /**
   * Most image data one tool result keeps, counted as the base64 text's length. Images past it are
   * dropped with a note. Defaults to 10 MiB.
   */
  readonly maxToolResultImageBytes?: number;
  /** Most content parts one tool result keeps; the rest are dropped with a note. Defaults to 100. */
  readonly maxToolResultParts?: number;
  /**
   * Largest `structured` output kept, in bytes of canonical JSON. Larger output, or output that is
   * not JSON, is dropped with a note. Defaults to 1 MiB.
   */
  readonly maxToolResultStructuredBytes?: number;
  /** Longest `tool_progress` text; longer text is clipped. Defaults to 4,096. */
  readonly maxProgressChars?: number;
}

export interface AgentOptions {
  readonly model: Model;
  readonly tools?: readonly Tool[];
  /** Most tools held by the registry, including later additions. Defaults to 10,000. */
  readonly maxTools?: number;
  readonly limits: RunLimits;
  /** `sequential` (default) runs calls one at a time; `parallel` runs a batch concurrently, up to `maxConcurrency`. */
  readonly toolExecution?: 'sequential' | 'parallel';
  readonly gate?: ToolGate;
  readonly resultFilter?: ToolResultFilter;
  readonly steering?: SteeringSource;
  readonly context?: ContextPreparer;
  readonly overflow?: OverflowRecovery;
  readonly selector?: ToolSelector;
  readonly completion?: CompletionCheck;
  readonly progress?: ProgressDetector;
  readonly maxFeedbackChars?: number;
  readonly maxObservers?: number;
  readonly observers?: readonly AgentObserver[];
  /** Request settings passed to every turn. */
  readonly request?: Pick<
    ModelRequest,
    'reasoning' | 'temperature' | 'toolChoice' | 'cacheKey' | 'maxOutputTokens'
  >;
  /** How long a running tool may take to settle after the run is stopped. Defaults to 5,000 ms. */
  readonly stopGraceMs?: number;
  /**
   * After a stop, how long saving the honest record (results for unanswered calls, a partial reply)
   * may take. Tool results get at least `stopGraceMs`. Defaults to 1,000 ms.
   */
  readonly stopSaveMs?: number;
  /** How long the run waits on one observer's `onEvent` before moving on. Defaults to 5,000 ms. */
  readonly observerTimeoutMs?: number;
  /** Added to the system prompt on the last allowed turn, asking for an answer instead of more calls. */
  readonly finalTurnNote?: string;
  /** Append a temporary user message to preserve the system prefix. Default is system. */
  readonly finalTurnNotePlacement?: 'system' | 'append';
  readonly clock?: Clock;
}

export interface RunInput {
  readonly system?: string;
  /** The conversation so far, ending with the new user message (or with calls to resume). */
  readonly messages: readonly Message[];
  readonly checkpointer: Checkpointer;
  readonly signal: AbortSignal;
  /** Run the replay-safe calls a lost run left unanswered before the first turn. */
  readonly resume?: boolean;
  readonly taskBudget?: TaskBudget;
  /** Re-evaluate an already checkpointed terminal answer after a crash. */
  readonly recoverAnswer?: boolean;
  /** Names the conversation in each call's `operationId`, such as a thread id. */
  readonly operationScope?: string;
}

export interface RunResult {
  /** The whole conversation after the run. */
  readonly messages: readonly Message[];
  /** The messages this run added, in order. */
  readonly added: readonly Message[];
  readonly usage: Usage;
  readonly taskUsage?: TaskUsage;
  readonly end: Extract<AgentEvent, { type: 'end' }>;
}

export type { AssistantMessage, ToolMessage };
