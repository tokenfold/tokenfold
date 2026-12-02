# tokenfold package design

Phase 2. This turns the recommendations in [audit.md](audit.md) into a package list, class
designs, a dependency graph and a build order. Approve it before any code is written.

Decisions already made:

- **TypeScript only.** Every source file, test, script and example is `.ts`. The only non-TS files
  are configuration that has to be JSON (`package.json`, `tsconfig.json`, `biome.json`) and docs.
- **Runs anywhere.** The same source runs on Node, Deno, Bun, Cloudflare Workers and browsers.
  No package ships an adapter for a specific platform or runtime.
- **Class-based, following SOLID.** The rules are below.
- **Zero runtime dependencies.** The exceptions are `quickjs-wasi` in the opt-in `quickjs` package
  and an optional peer dependency on `@modelcontextprotocol/server` behind `@tokenfold/mcp/server`.
  `jose` is allowed, but nothing needs it, because WebCrypto covers Ed25519 and PKCE.
- The MCP client is our own fetch-only implementation; the server wraps the SDK. `policy` is its
  own package. A small `util` package holds shared helpers. No bundled model catalog.

## Design rules

These become the repo's AGENTS.md in Phase 3.

### Classes and SOLID

1. **Classes for anything with state, dependencies or a lifecycle.** That covers models, agents,
   harnesses, stores, clients, sinks, engines and tools. Pure, stateless transforms stay as
   exported functions: `sha256`, `canonicalJson`, `globMatch`, the schema builders, `cost`. A
   class with one method and no state is a function.
2. **Single responsibility.** Each class does one job, sized to its class name. The agent loop
   doesn't build prompts, compaction doesn't store messages, and the MCP client doesn't adapt
   tools. When a class collects a second reason to change, it gets split.
3. **Open/closed.** Behavior is extended by implementing an interface or wrapping an instance,
   never by editing a core class. Retry, timeouts, fallback and tracing are decorators over
   `Model`. New providers, tools, sinks, scorers and policy engines are new classes.
4. **Liskov substitution.** Every implementation of an interface passes that interface's shared
   conformance suite, which is exported from `/testing`. A `MemorySessionStore` and an app's
   database store must behave the same way under that suite.
5. **Interface segregation.** Ports are small. The agent takes separate `ToolGate`, `Checkpointer`,
   `SteeringSource`, `ContextPreparer` and `AgentObserver` interfaces rather than one large hooks
   object, so an app implements only what it uses.
6. **Dependency inversion.** Classes take their dependencies as interfaces through the constructor.
   No class constructs its own I/O: `fetch`, clocks, random sources, storage, shells and script
   engines are all injected, each with a default that is a web-standard global or an in-memory
   class.
7. **Composition before inheritance.** Abstract base classes exist only where implementations
   really share behavior: `BaseModel` (abort handling, error mapping, event assembly) and
   `BaseTool` (input validation, result normalization). Inheritance is never deeper than one
   level below an abstract base.
8. **Construction validates.** Constructors check their options and throw `TypeError` or
   `RangeError`. An object that exists is always usable. If construction needs async work, the
   class has a `static async create()` and its constructor is not exported for direct use.
9. **Encapsulation.** State lives in ES `#private` fields. Public fields are `readonly`. No
   parameter properties, because tokenfold allows only erasable syntax.
10. **Resources are disposable.** Classes that hold connections or timers implement `close()` and
    `[Symbol.asyncDispose]`, so callers can write `await using client = new McpClient(...)`.

### Portability and safety

11. **Web-standard globals only in `src`:**
    - `fetch`, `Request`, `Response` and `Headers`
    - streams
    - `crypto.subtle` and `crypto.getRandomValues`
    - `TextEncoder` and `TextDecoder`
    - `AbortController`, `AbortSignal.any` and `AbortSignal.timeout`
    - `structuredClone`, `Promise.withResolvers`, `queueMicrotask` and `setTimeout`

    Banned in `src`: `node:*`, `cloudflare:*`, `bun:*`, `Deno.*`, `process`, `Buffer` and
    `__dirname`. A portability script enforces this list. Tests may use `node:*`.
12. **Guard callbacks.** An observer that throws can't change the outcome. A component that
    decides access fails closed. That covers `ToolGate`, `ToolPolicy`, `Approver` and
    `McpToolApproval`: when one of them throws, the action is refused.
13. **Bound everything.** Every buffer, queue, read, list, cache and loop has a limit in bytes,
    items or time. Each limit has a default that can be changed.
14. **Abort everywhere.** Every async method takes an `AbortSignal`. Model calls require one.
15. **No module-level state** beyond bounded caches derived from configuration. No singletons.
16. **Typed errors.** Each package has an error hierarchy rooted in one class (for example
    `ProviderError extends TokenfoldError`). Errors carry `cause` and never include secrets or
    response bodies.

### Modern TypeScript

17. **TypeScript 7, targeting ES2024, with strict settings:** `strict`, `exactOptionalPropertyTypes`,
    `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly`,
    `isolatedDeclarations`. Erasable syntax only: no enums (use `as const` objects and unions), no
    namespaces, no parameter properties. Relative imports use `.ts`, so Node, Deno and Bun run the
    sources directly.
18. **Discriminated unions** for messages, events and results. `satisfies` for constant tables. No
    `any`, so `unknown` gets narrowed at trust boundaries. Branded types for ids where mixing them
    up would be a bug (`CallId`, `Digest`).
19. **ESM only.** Named exports only, `"sideEffects": false`, one class per module, and nothing runs
    on import. A subpath export exists only when it pulls in something the main entry avoids: a
    provider adapter, a peer dependency, or test helpers.
20. **Async iteration for streams.** Models, MCP responses and SSE decoders are `AsyncIterable`.
    No EventEmitter.

## Packages

| Package | Purpose | Depends on | Size budget (src lines) |
|---|---|---|---|
| `@tokenfold/util` | `TokenfoldError`, Json types, sha256, canonical JSON, glob, `Semaphore`, `BoundedQueue`, `Clock`, base64 | none | 500 |
| `@tokenfold/schema` | `SchemaCompiler` and `Validator` (2020-12 and draft-7), typed builders, strict-mode rewrite, Standard Schema | util | 2,000 |
| `@tokenfold/ai` | Message model, the `Model` port and `BaseModel`, fetch-based providers, model decorators, cost | util | 1,500 core + about 600 per provider |
| `@tokenfold/agent` | `Agent` (one run of the tool loop), the `Tool` port and `BaseTool`, the ports the agent uses. `/wire` is the run-event stream | ai, schema, util | 1,600 + 300 wire |
| `@tokenfold/harness` | `Harness`, `SessionStore`, `Compactor`, `SystemPromptBuilder`, `ToolPolicy`, approvals | agent, ai, util | 1,500 |
| `@tokenfold/runtime` | `Workspace`, `Shell`, `ScriptEngine` and `DurableStep` ports; memory implementations; workspace, shell and codemode tools; `DurableAgent` | agent, util | 1,200 |
| `@tokenfold/skills` | `FrontmatterParser`, `SkillLoader`, `SkillRegistry`, `BundleBuilder`, `BundleSigner`, `SkillBundle`, `SkillTool` | util | 1,000 |
| `@tokenfold/evals` | `EvalSuite`, scorers, `LlmJudge`, `Comparator`, reporters | util | 1,000 |
| `@tokenfold/policy` | `Policy`, `RuleEngine`, `Enforcer`, `DecisionLog`, `PolicyReplayer`, `EnforcerToolPolicy` | util | 1,200 |
| `@tokenfold/telemetry` | `Tracer`, `Span`, `Meter`, samplers, `Redactor`, sinks. `/otlp`, `/genai` and `/testing` | util | 1,300 |
| `@tokenfold/mcp` | `McpClient`, `StreamableHttpTransport`, `McpToolset`. `/oauth` and `/server` | agent, util (+ optional peer `@modelcontextprotocol/server`) | 1,800 |
| `@tokenfold/quickjs` | `QuickJsEngine implements ScriptEngine`, with a fixed seed and clock so scripts replay | runtime, `quickjs-wasi` | 400 |

A package that grows past its budget by more than 50% gets reviewed to see whether it should split.

### Dependency graph

```mermaid
graph TD
  schema --> util
  ai --> util
  agent --> ai
  agent --> schema
  harness --> agent
  runtime --> agent
  mcp --> agent
  quickjs --> runtime
  skills --> util
  evals --> util
  policy --> util
  telemetry --> util
```

skills, evals, policy and telemetry depend only on `util`, so they work with any agent stack.
They connect to the agent through interfaces, not imports:

- `EnforcerToolPolicy` satisfies harness's `ToolPolicy`.
- `TracedModel` wraps anything that satisfies `Model`.
- `AgentTracer` satisfies `AgentObserver`.
- `SkillTool` satisfies `Tool`.

TypeScript's structural typing makes this work: each package declares the shape it needs, and the
conformance suites check that the shapes stay compatible.

## Settled conflicts between the audit sketches

| Conflict | Resolution |
|---|---|
| Three tool shapes: `ToolSpec` (ai), `Tool` (agent), `AgentTool` (mcp) | `ai.ToolSpec` is what is sent to the model. `agent.Tool` is the only executable tool interface. `McpToolset` returns `Tool[]` |
| Content types for tool results | `ToolResult.content` uses `ai.Part`, limited to text and image |
| Two policy hooks | The agent has `ToolGate`. Harness has `ToolPolicy` (allow, deny, ask, rewrite) and turns it into a `ToolGate`. `policy` provides `EnforcerToolPolicy` |
| Two approval types | Harness: `ApprovalPrompt` and `Approver`. Policy: `ApprovalRequest` and `PolicyApprover` |
| `RunOptions` defined in both agent and evals | Agent uses `AgentOptions` and `RunInput`; evals uses `SuiteOptions` |
| Usage field names | `ai.Usage` names are canonical everywhere |
| Should agent and telemetry depend on each other? | Neither. `telemetry/genai` provides `TracedModel` and `AgentTracer` against structural types |
| Where `Json` lives | `util` |

## Public APIs

These are the final shapes for Phase 3. Method bodies, private members and some option fields are
left out. The audit's longer sketches remain the reference for behavior.

### `@tokenfold/util`

```ts
export class TokenfoldError extends Error { readonly code: string; constructor(code: string, message: string, options?: ErrorOptions) }
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };
export type Digest = string & { readonly __brand: 'Digest' };                    // "sha256:<hex>"

export function sha256(data: string | Uint8Array): Promise<Digest>;
export function canonicalJson(value: Json): string;                               // RFC 8785
export function globMatch(pattern: string, value: string, o?: { ignoreCase?: boolean }): boolean;
export function clip(text: string, maxChars: number, marker?: string): string;
export function base64Encode(bytes: Uint8Array, o?: { url?: boolean }): string;
export function base64Decode(text: string): Uint8Array;

export interface Clock { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> }
export class SystemClock implements Clock {}
export class ManualClock implements Clock { advance(ms: number): void }           // for tests

export class Semaphore {
  constructor(o: { limit: number; maxWaiting?: number });
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  map<T, R>(items: Iterable<T>, fn: (item: T, i: number) => Promise<R>, signal?: AbortSignal): Promise<R[]>;
}
export class BoundedQueue<T> {                                                    // drops the oldest item and counts drops
  constructor(o: { maxItems: number; maxSize?: number; sizeOf?(item: T): number });
  push(item: T): void; drain(): T[]; readonly length: number; readonly size: number; readonly dropped: number;
}
export class Glob { constructor(pattern: string, o?: { ignoreCase?: boolean }); matches(value: string): boolean; readonly literal: boolean }
export function requireString(...): string; /* also requireInteger, requireNumber, requireFunction, requireOneOf: option checks for constructors */
export function safeCall<A extends unknown[]>(fn: ((...a: A) => unknown) | undefined, args: A, onError?: (e: unknown) => void): void;  // calls an observer; throws and rejections go to onError
```

### `@tokenfold/schema`

Built. The compiler is adapted from pi-schema. The package passes the official JSON Schema Test
Suite for both drafts, except for the documented gaps listed in its README.

```ts
export class SchemaCompiler {
  constructor(o?: { draft?: '2020-12' | '7'; formats?: Readonly<Record<string, FormatCheck>>; documents?: Readonly<Record<string, JsonSchema>>;
    unknownKeywords?: 'ignore' | 'reject'; unresolvedRefs?: 'throw' | 'reject'; maxIssues?: number; maxDepth?: number; maxPatterns?: number });
  compile<const S extends JsonSchema>(schema: S): Validator<Static<S>>;           // throws SchemaError
}
export class Validator<T> implements StandardSchemaV1<unknown, T> {
  readonly schema: JsonSchema;
  is(value: unknown): value is T;                                                 // fast boolean path
  validate(value: unknown): Result<T>;                                            // { ok, value } | { ok: false, issues }
  assert(value: unknown): T;                                                      // throws ValidationError
  issues(value: unknown): readonly ValidationIssue[];
}
export const s: SchemaBuilders;   // string number integer boolean null unknown literal enum array tuple record object optional nullable union recursive unsafe
export type Static<S>;
export class StrictSchemaTransform { toStrict(schema: JsonSchema): JsonObject; fromStrict(value: Json, original: JsonSchema): Json }
export class SchemaError, ValidationError, StrictSchemaError extends TokenfoldError;
export function jsonEqual(a: unknown, b: unknown): boolean;
// '/formats': standardFormats plus each check (date, time, dateTime, duration, hostname, email, ipv4, ipv6, uri, uriReference, uuid, regex, jsonPointer, relativeJsonPointer)
```

Not in this version: coercion of loosely typed input (`"42"` to `42`). Add it as a `Coercer` class if
model output needs it.

### `@tokenfold/ai`

Based on felix `ai`, using pi's content model. `Model` is the only port. Providers extend
`BaseModel`; cross-cutting behavior is a decorator.

```ts
export type Part =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'reasoning'; text: string; signature?: string; redacted?: string }
  | { type: 'tool_call'; id: CallId; name: string; arguments: Json; argumentsError?: string };
export type UserMessage = { role: 'user'; content: Part[] };
export type AssistantMessage = { role: 'assistant'; content: Part[]; stopReason?: StopReason; model?: string; replay?: { provider: string; data: Json } };
export type ToolMessage = { role: 'tool'; callId: CallId; content: Part[]; isError?: boolean };
export type Message = UserMessage | AssistantMessage | ToolMessage;
export type StopReason = 'stop' | 'tool_calls' | 'length' | 'refusal';
export interface ToolSpec { name: string; description: string; parameters: JsonObject; strict?: 'prefer' | 'require' }
export interface ModelRequest { system?: string; messages: readonly Message[]; tools?: readonly ToolSpec[];
  toolChoice?: 'auto' | 'none' | 'required' | { name: string }; signal: AbortSignal;
  reasoning?: ReasoningLevel; maxOutputTokens?: number; temperature?: number; cacheKey?: string; cache?: false }
export interface Usage { inputTokens: number; outputTokens: number; cachedInputTokens?: number;
  cacheWriteTokens?: number; cacheWriteLongTokens?: number; reasoningTokens?: number }
export type ModelEvent =
  | { type: 'text' | 'reasoning'; index: number; text: string }
  | { type: 'tool_call_delta'; index: number; id?: CallId; name: string; text: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; message: AssistantMessage; usage?: Usage };                 // always the last event

export interface Model {
  readonly id: string; readonly provider: string; readonly info: ModelInfo;
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
}

/** Shared provider machinery: option validation, abort, bounded body reads, error mapping, event assembly. */
export abstract class BaseModel implements Model {
  protected constructor(o: BaseModelOptions);                                  // { model, info?, fetch?, headers?, baseUrl?, onPayload?, maxEventBytes? }
  stream(request: ModelRequest): AsyncIterable<ModelEvent>;
  protected abstract buildRequest(request: ModelRequest): Request;
  protected abstract parse(response: Response, request: ModelRequest): AsyncIterable<ModelEvent>;
  protected mapError(response: Response): Promise<ProviderError>;
}

// Decorators. Each implements Model and wraps another Model.
export class RetryingModel implements Model { constructor(inner: Model, o?: { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number; clock?: Clock }) }  // retries only before the first event
export class TimeoutModel implements Model { constructor(inner: Model, o: { firstEventMs?: number; idleMs?: number }) }
export class FallbackModel implements Model { constructor(models: readonly Model[]) }                                    // next model only before the first event

export class Conversation { static complete(model: Model, request: ModelRequest, observer?: (e: ModelEvent) => void): Promise<{ message: AssistantMessage; usage?: Usage }> }
export class MessageCodec { static parse(value: unknown): Message; static text(message: Message): string; static toolCalls(message: AssistantMessage): ToolCallPart[] }
export interface ModelInfo { contextWindow?: number; maxOutputTokens?: number; vision?: boolean; reasoning?: boolean; pricing?: Pricing }
export interface Pricing { input: number; output: number; cachedInput?: number; cacheWrite?: number; cacheWriteLong?: number; tiers?: PricingTier[] }  // USD per million tokens
export function cost(usage: Usage, pricing: Pricing): number;

export class ProviderError extends TokenfoldError { readonly provider: string; readonly status?: number; readonly retryable: boolean; readonly retryAfterMs?: number }
export class ContextOverflowError extends ProviderError {}
export class RateLimitError extends ProviderError {}
export class AuthenticationError extends ProviderError {}
```

Provider subpaths. Each class extends `BaseModel` and passes the shared `/testing` conformance suite.

| Subpath | Class | Notes |
|---|---|---|
| `/anthropic` | `AnthropicModel` | Messages API with SSE; cache breakpoints, thinking, signatures |
| `/openai` | `OpenAIResponsesModel`, `ChatCompletionsModel` | Chat Completions also covers any compatible endpoint: OpenRouter, vLLM, Ollama, Groq and others |
| `/google` | `GeminiModel` | Gemini API with SSE |
| `/bedrock` | `BedrockModel` | Converse stream; `SigV4Signer` and `EventStreamDecoder` are in the package |
| `/sse` | `SseDecoder` | `new SseDecoder({ maxEventBytes }).decode(body): AsyncIterable<SseEvent>` |
| `/testing` | `ScriptedModel`, `RecordingModel`, `ReplayModel`, `modelConformance(factory)` | Fake models and the shared conformance suite |

### `@tokenfold/agent`

Based on felix `runAgent`, as a class. An `Agent` holds configuration and its ports, but no
conversation. Each `run()` is independent, and every message passes through the `Checkpointer`
before the loop moves on.

```ts
// Tools
export interface ToolContext { readonly callId: CallId; readonly operationId: string; readonly signal: AbortSignal;
  progress(text: string): void; endRun(): void }
export interface ToolResult { content: Part[]; structured?: Json; isError?: boolean }
export interface Tool {
  readonly name: string; readonly description: string; readonly parameters: JsonObject;
  readonly traits?: { sequential?: boolean; replaySafe?: boolean; readOnly?: boolean };
  execute(input: Json, ctx: ToolContext): Promise<ToolResult>;
}
/** Validates input against its schema and normalizes string returns into a ToolResult. */
export abstract class BaseTool<I> implements Tool {
  protected constructor(o: { name: string; description: string; input: Schema<I>; traits?: Tool['traits']; strict?: boolean });
  execute(input: Json, ctx: ToolContext): Promise<ToolResult>;
  protected abstract run(input: I, ctx: ToolContext): Promise<ToolResult | string>;
}
export class FunctionTool<I> extends BaseTool<I> {                               // for tools that are a single function
  constructor(o: { name: string; description: string; input: Schema<I>; run(input: I, ctx: ToolContext): Promise<ToolResult | string>; traits?: Tool['traits'] });
}
export class ToolRegistry {                                                       // unique names, lookup, specs sent to the model
  constructor(tools?: readonly Tool[]);
  add(tool: Tool): this; get(name: string): Tool | undefined; specs(active?: ReadonlySet<string>): ToolSpec[];
}

// Ports the agent depends on. Each is small and optional except Checkpointer.
export interface Checkpointer { save(message: Message, signal: AbortSignal): Promise<void> }
export interface ToolGate { check(call: ToolCall, signal: AbortSignal): Promise<GateDecision> }          // a throw blocks the call and stops the run
export interface ToolResultFilter { filter(call: ToolCall, result: ToolResult, signal: AbortSignal): Promise<ToolResult> }
export interface SteeringSource { take(signal: AbortSignal): Promise<readonly Message[]> }
export interface ContextPreparer { prepare(messages: readonly Message[], signal: AbortSignal): Promise<readonly Message[]> }
export interface OverflowRecovery { recover(messages: readonly Message[], signal: AbortSignal): Promise<readonly Message[] | undefined> }
export interface ToolSelector { active(messages: readonly Message[]): ReadonlySet<string> }             // deferred tools
export interface AgentObserver { onEvent(event: AgentEvent): void | Promise<void> }                       // guarded
export type GateDecision = { allow: true; input?: Json; decisionId?: string }
  | { allow: false; reason: string; reasonCode?: string; decisionId?: string; stop?: boolean };

export interface AgentOptions {
  model: Model; tools: ToolRegistry | readonly Tool[]; limits: RunLimits;
  gate?: ToolGate; resultFilter?: ToolResultFilter; steering?: SteeringSource; context?: ContextPreparer;
  overflow?: OverflowRecovery; selector?: ToolSelector; observers?: readonly AgentObserver[];
  request?: Partial<Pick<ModelRequest, 'reasoning' | 'temperature' | 'toolChoice' | 'cacheKey' | 'maxOutputTokens'>>;
  stopGraceMs?: number; finalTurnNote?: string; clock?: Clock;
}
export interface RunLimits { maxTurns: number; maxToolCalls?: number; maxInputTokens?: number; maxOutputTokens?: number;
  deadlineMs?: number; maxConcurrency?: number /* 4 */; maxToolResultChars?: number /* 50_000 */ }
export interface RunInput { system?: string; messages: readonly Message[]; checkpointer: Checkpointer; signal: AbortSignal;
  resume?: readonly ToolCall[]; operationScope?: string }
export interface RunResult { messages: Message[]; usage: Usage; end: EndEvent }

export class Agent {
  constructor(o: AgentOptions);                                                   // validates and throws
  run(input: RunInput): Promise<RunResult>;
  static unresolvedCalls(messages: readonly Message[]): ToolCall[];
}
export type AgentEvent = /* turn_start | turn_end | text | reasoning | reasoning_reset | message | usage
  | tool_start | tool_progress | tool_end | end, as in audit §2 */;
export class MemoryCheckpointer implements Checkpointer { readonly messages: readonly Message[] }
export function agentConformance(): void;                                         // '/testing': shared tests for ToolGate and Checkpointer implementations
```

Collaborators inside the package, not exported: `TurnRunner` (one model call), `ToolExecutor`
(concurrency, ordering, the grace period on stop), `BudgetTracker` and `ResumePlanner`. `Agent`
coordinates them. Behavior carried over from the sources:

- A reply cut off at `length` fails all of its tool calls.
- Results are saved in call order.
- On resume, calls marked `replaySafe` run again. Every other call gets an "interrupted" result.

`/wire` turns agent events into versioned frames for UIs:

```ts
export class WireEncoder implements AgentObserver {                    // AgentEvent → RunEvent → Frame, kept in a ReplayBuffer
  constructor(o: { buffer: ReplayBuffer }); onEvent(e: AgentEvent): void; approvalRequired(...): void; error(code: string, message: string): void;
}
export class ReplayBuffer { constructor(o: { maxEvents: number; maxBytes: number }); push(e: RunEvent): Frame; since(pos?: string): Frame[] }  // starts with a gap frame when older frames were dropped
export class SseCodec { encode(f: Frame): string; decode(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncIterable<Frame>; response(frames: AsyncIterable<Frame>, init?: ResponseInit): Response }
export class FrameParser { static parse(value: unknown): Frame }        // strict; unknown event types rejected
```

### `@tokenfold/harness`

Owns the conversation. It wires `SessionStore`, `Compactor`, `SystemPromptBuilder` and `ToolPolicy`
into the agent's ports.

```ts
export interface SessionStore {
  read(signal?: AbortSignal): Promise<readonly Message[]>;
  append(message: Message, signal?: AbortSignal): Promise<void>;
  readCompaction(signal?: AbortSignal): Promise<Compaction | undefined>;
  writeCompaction(c: Compaction, signal?: AbortSignal): Promise<void>;
}
export class MemorySessionStore implements SessionStore { constructor(o?: { messages?: readonly Message[]; maxMessages?: number }) }

export class Compactor implements ContextPreparer, OverflowRecovery {
  constructor(o: { store: SessionStore; contextWindow: number; summarizer?: Model; reserveTokens?: number;
    keepRecentTokens?: number; clearToolResults?: false | { minChars?: number }; retain?: (r: ToolMessage) => boolean; estimator?: TokenEstimator });
  compact(signal: AbortSignal, focus?: string): Promise<{ compacted: boolean; tokensBefore: number; tokensAfter: number }>;
}
export interface TokenEstimator { estimate(messages: readonly Message[]): number }
export class CharTokenEstimator implements TokenEstimator {}

export interface PromptSection { readonly key: string; render(ctx: PromptContext): string | undefined | Promise<string | undefined> }
export class SystemPromptBuilder { constructor(sections: readonly PromptSection[]); with(section: PromptSection): SystemPromptBuilder; build(ctx: PromptContext): Promise<string> }
export class StaticSection implements PromptSection { constructor(key: string, text: string) }
export function untrusted(strings: TemplateStringsArray, ...values: unknown[]): string;   // tagged template: each value fenced, clipped, control chars removed

export interface Principal { subject?: string; onBehalfOf?: string; tenant?: string }       // set by the app's auth, never by the model
export type PolicyDecision = { allow: true; decisionId?: string } | { allow: false; reason: string; reasonCode?: string; decisionId?: string; stop?: boolean }
  | { ask: ApprovalPrompt } | { rewrite: Json; decisionId?: string };
export interface ToolPolicy { decide(call: ToolCall, principal: Principal | undefined, signal: AbortSignal): Promise<PolicyDecision> }
export interface Approver { approve(call: ToolCall, prompt: ApprovalPrompt, signal: AbortSignal): Promise<ApprovalAnswer> }
export class AllowAllPolicy implements ToolPolicy {}
export class ToolRulesPolicy implements ToolPolicy { constructor(rules: { allow?: string[]; ask?: string[]; deny?: string[] }) }  // tool-name globs
export class PolicyGate implements ToolGate { constructor(o: { policy: ToolPolicy; approver?: Approver; principal?: Principal; grants?: GrantCache }) }  // with no approver, 'ask' is a deny

export class Harness {
  constructor(o: { agent: AgentOptions; store: SessionStore; system?: string | SystemPromptBuilder; promptContext?: PromptContextInput;
    policy?: ToolPolicy; approver?: Approver; principal?: Principal; compactor?: Compactor; maxPending?: number });
  prompt(input: string | UserMessage, signal?: AbortSignal): Promise<RunResult>;
  steer(input: string | UserMessage): void;                       // delivered between turns of the current run
  followUp(input: string | UserMessage): Promise<RunResult>;      // queued until the current run ends
  resume(signal?: AbortSignal): Promise<RunResult>;               // finishes calls an interrupted run left open
  stop(): void;
  readonly running: boolean;
  [Symbol.asyncDispose](): Promise<void>;
}
export function sessionStoreConformance(factory: () => SessionStore): void;      // '/testing'
```

### `@tokenfold/runtime`

Ports and in-memory implementations only. No package ships an implementation for a real platform.

```ts
export interface Workspace {
  read(path: string, o?: ReadOptions): Promise<string>; readBytes(path: string, o?: ReadOptions): Promise<Uint8Array>;
  write(path: string, content: string | Uint8Array, o?: { expectedVersion?: string | null; signal?: AbortSignal }): Promise<{ version: string }>;
  list(path: string, o?: { limit?: number; recursive?: boolean; signal?: AbortSignal }): Promise<Entry[]>;
  stat(path: string): Promise<Stat | null>; remove(path: string): Promise<void>; rename(from: string, to: string): Promise<void>;
}
export class MemoryWorkspace implements Workspace { constructor(o: { maxFiles: number; maxBytes: number; files?: Record<string, string | Uint8Array> }) }
export class WorkspacePath { static normalize(path: string): string }               // throws on '..' escapes, absolute paths and NUL
export class WorkspaceToolkit { constructor(ws: Workspace, o?: { readOnly?: boolean; maxReadBytes?: number }); tools(): Tool[] }   // read, write, edit, list, find, grep

export interface Shell { exec(command: string | readonly string[], o: ExecOptions): Promise<ExecResult> }
export class ShellTool extends BaseTool<{ command: string; timeoutMs?: number }> { constructor(shell: Shell, o?: { timeoutMs?: number; maxOutputBytes?: number }) }

export interface ScriptHost { call(tool: string, args: Json, signal: AbortSignal): Promise<Json>; print(value: unknown): void; store?: KeyValue }
export interface ScriptEngine { run(script: string, host: ScriptHost, o: { deadline: number; signal: AbortSignal; seed?: number; startedAt?: number }): Promise<Json> }
export class CodemodeTool extends BaseTool<{ script: string; timeoutSeconds?: number }> {
  constructor(o: { engine: ScriptEngine; tools: ToolRegistry; gate?: ToolGate; maxCalls?: number; maxParallel?: number; maxOutputChars?: number });
}
export class ToolDeclarations { static render(tools: readonly Tool[]): string }    // TypeScript signatures shown to the model

export interface DurableStep {
  do<T extends Json>(name: string, fn: (ctx: { attempt: number }) => Promise<T>, o?: StepOptions): Promise<T>;
  sleepUntil(name: string, at: number): Promise<void>;
  waitForEvent<T extends Json>(name: string, o: { type: string; timeoutMs: number }): Promise<T>;
}
export class MemoryStep implements DurableStep { send(type: string, payload: Json): void }
export class DurableAgent { constructor(agent: Agent, step: DurableStep); run(input: Omit<RunInput, 'checkpointer'>): Promise<RunResult> }  // one named step per turn; names come from the turn index
export class TransientStepError extends TokenfoldError { readonly retryAfterMs?: number }
export function workspaceConformance(factory: () => Workspace): void;             // '/testing'
```

### `@tokenfold/skills`

```ts
export class FrontmatterParser { parse(text: string): { fields: Frontmatter; body: string; diagnostics: Diagnostic[] }; compose(fields: Frontmatter, body: string): string }  // refuses anchors, aliases and tags
export interface SkillSource { list(prefix: string, signal?: AbortSignal): AsyncIterable<string>; read(path: string, signal?: AbortSignal): Promise<Uint8Array> }
export class MemorySkillSource implements SkillSource { constructor(files: Readonly<Record<string, string | Uint8Array>>) }

export class Skill {                                                     // immutable value object
  readonly name: string; readonly description: string; readonly activation: 'model' | 'manual' | 'always';
  readonly fields: Frontmatter; readonly dir: string; readonly files: ReadonlyMap<string, Digest>; readonly digest: Digest;
  body(args?: string): string;
}
export class SkillLoader { constructor(o: { source: SkillSource; parser?: FrontmatterParser; limits?: Partial<SkillLimits> }); load(dir: string, signal?: AbortSignal): Promise<{ skill?: Skill; diagnostics: Diagnostic[] }> }
export class SkillRegistry {
  static discover(loader: SkillLoader, roots: readonly string[], signal?: AbortSignal): Promise<{ registry: SkillRegistry; diagnostics: Diagnostic[] }>;  // the first root wins a name collision
  get(name: string): Skill | undefined; list(): readonly Skill[];
  index(): string;                                                     // <available_skills> block for the system prompt
}
export class SkillLinter { lint(skill: Skill): Diagnostic[] }

export class BundleBuilder { build(skills: readonly Skill[]): Promise<{ manifest: BundleManifest; digest: Digest }> }
export class BundleSigner { static importKey(jwk: JsonWebKey, use: 'sign' | 'verify'): Promise<CryptoKey>; constructor(key: CryptoKey, keyId: string); sign(digest: Digest): Promise<BundleSignature> }  // Ed25519 through WebCrypto
export class SkillBundle {
  static open(source: SkillSource, manifestPath: string, trust: { digest?: Digest; keys?: ReadonlyMap<string, CryptoKey> }): Promise<SkillBundle>;  // at least one of digest or keys is required
  readonly digest: Digest; readonly signature?: BundleSignature;
  list(allowed?: readonly string[]): readonly Skill[];
  activate(name: string, args?: string): Promise<string>;              // re-checks the digest and throws on a mismatch
  readFile(name: string, path: string): Promise<Uint8Array>;
}
export class SkillTool implements Tool { constructor(provider: SkillRegistry | SkillBundle) }   // the activation tool given to the model
```

### `@tokenfold/evals`

```ts
export interface EvalCase<I = string> { id: string; input: I; checks?: Check[]; meta?: Readonly<Record<string, string>> }
export interface Trial { output: string; toolCalls: ToolCallRecord[]; usage?: Usage; costUsd?: number; ms?: number; end?: string }
export class TrialRecorder { static fromMessages(messages: readonly Message[], o?: { usage?: Usage; ms?: number }): Trial }
export type Check = /* equals | contains | not_contains | matches | tool_called | tool_not_called | tool_denied
  | max_tool_calls | trajectory | rubric, as in audit §3 */;

export interface Scorer<I = string> { readonly name: string; score(c: EvalCase<I>, t: Trial, signal: AbortSignal): Promise<Score> }
export interface Judge { judge(request: { system: string; user: string; signal: AbortSignal }): Promise<string> }
export class CheckScorer<I> implements Scorer<I> { constructor(check: Check, o?: { judge?: Judge }) }
export class TrajectoryScorer implements Scorer { constructor(expected: readonly string[], mode?: 'in_order' | 'exact') }
export class LlmJudge implements Scorer { constructor(o: { judge: Judge; rubric: string; scale?: 'verdict' | 'score'; threshold?: number; maxChars?: number }) }  // fails closed
export class ModelJudge implements Judge { constructor(model: ModelLike) }                     // adapts anything shaped like an ai Model

export interface Subject<I> { run(c: EvalCase<I>, signal: AbortSignal): Promise<Trial> }       // the thing under test
export class EvalSuite<I = string> {
  constructor(o: { name: string; cases: readonly EvalCase<I>[]; scorers?: readonly Scorer<I>[]; judge?: Judge;
    repeat?: number; concurrency?: number; timeoutMs?: number; clock?: Clock });
  run(subject: Subject<I>, o?: { arm?: string; signal?: AbortSignal; onResult?(r: TrialResult): void }): Promise<SuiteReport>;
  ablate(control: Subject<I>, treatment: Subject<I>, signal?: AbortSignal): Promise<Comparison>;  // alternates arm order on each repeat
}
export class Comparator { compare(control: SuiteReport, treatment: SuiteReport): Comparison }    // A/B, or baseline against candidate
export interface Reporter { render(x: SuiteReport | Comparison): string }
export class MarkdownReporter implements Reporter {}
export class JsonReporter implements Reporter {}
```

### `@tokenfold/policy`

Cedar's rules without Cedar. Deny by default, any matching forbid wins, escalate for approval, and
any error is a deny.

```ts
export interface PolicyDocument { schema: 'tokenfold.policy.v1'; version: string; inputs?: InputDeclarations; rules: Rule[]; revoked?: Revocations }
export interface Rule { id: string; effect: 'permit' | 'forbid' | 'escalate'; agents?: string[]; tools: string[]; constraints?: Constraint[]; onBehalfOf?: string[] }
export interface DecisionRequest { agent: string; tool: string; inputs: Readonly<Record<string, string | number>>; onBehalfOf?: string; runId?: string; callId?: string }
export interface Decision { id: string; outcome: 'allow' | 'deny' | 'escalate'; code: string; reasons: string[]; ruleIds: string[]; digest: Digest }

export interface PolicyEngine { evaluate(doc: PolicyDocument, req: DecisionRequest): EngineVerdict }      // Cedar can be plugged in here
export class RuleEngine implements PolicyEngine {}
export class Policy {
  static create(doc: PolicyDocument, o?: { engine?: PolicyEngine }): Promise<Policy>;   // validates, computes the digest, throws when invalid
  readonly digest: Digest;
  decide(req: DecisionRequest): Decision;                              // never throws
  recordable(req: DecisionRequest): DecisionRequest;                   // keeps only declared inputs; checks paths
}
export interface PolicyApprover { approve(req: ApprovalRequest, signal: AbortSignal): Promise<ApprovalOutcome> }
export class DenyAllApprover implements PolicyApprover {}

export interface DecisionSink { append(record: DecisionRecord, signal?: AbortSignal): Promise<void> }    // must be durable before it resolves
export class MemoryDecisionSink implements DecisionSink { constructor(max: number); readonly records: readonly DecisionRecord[] }
export class DecisionLog { constructor(sink: DecisionSink); append(body: DecisionBody): Promise<DecisionRecord>; static verify(records: AsyncIterable<DecisionRecord> | Iterable<DecisionRecord>): Promise<ChainCheck> }  // hash chain

export class Enforcer {
  constructor(o: { policy: Policy; log: DecisionLog; approver?: PolicyApprover; approvalTimeoutMs?: number; mode?: 'enforce' | 'shadow'; shadow?: Policy; clock?: Clock });
  enforce(req: DecisionRequest, o?: { args?: Json; signal?: AbortSignal }): Promise<Enforcement>;
}
export class PolicyReplayer { constructor(candidate: Policy); replay(records: Iterable<DecisionRecord>): ReplayReport }
export class EnforcerToolPolicy { constructor(enforcer: Enforcer, map: RequestMapper); decide(call, principal, signal): Promise<ToolPolicyDecision> }  // structurally a harness ToolPolicy
```

### `@tokenfold/telemetry`

```ts
// "."
export interface Sink { export(batch: Batch, signal?: AbortSignal): Promise<void> }
export interface Sampler { shouldSample(traceId: string, parentSampled: boolean | undefined, name: string): boolean }
export class AlwaysSampler implements Sampler {}
export class RatioSampler implements Sampler { constructor(ratio: number) }        // follows the parent's decision; deterministic on traceId
export class Redactor { constructor(o?: { denyKeys?: readonly string[]; maxChars?: number; content?: boolean }); redact(key: string, v: AttributeValue): AttributeValue | undefined }
export class Tracer {
  constructor(o?: { sinks?: readonly Sink[]; sampler?: Sampler; redactor?: Redactor; limits?: TelemetryLimits; clock?: Clock });  // defaults: 10k queued spans, 128 attributes, 4,096 characters
  startActiveSpan<T>(o: SpanOptions, fn: (span: Span) => T | Promise<T>): Promise<T>;
  startSpan(o: SpanOptions & { parent?: Span | SpanContext }): Span;
  inject(span: Span): { traceparent: string; tracestate?: string };
  extract(carrier: Headers | Readonly<Record<string, string>>): SpanContext | undefined;
  readonly meter: Meter;
  flush(signal?: AbortSignal): Promise<void>;                     // the host awaits or schedules it
  [Symbol.asyncDispose](): Promise<void>;
}
export class Span { readonly context: SpanContext; setAttributes(a: Attributes): this; addEvent(name: string, a?: Attributes): this; addLink(l: SpanLink): this; setStatus(s: SpanStatus): this; end(): void }
export class Meter { counter(name: string, o?: InstrumentOptions): Counter; upDownCounter(name: string, o?: InstrumentOptions): Counter; histogram(name: string, o?: HistogramOptions): Histogram }
export class MemorySink implements Sink { constructor(maxBatches?: number); readonly batches: readonly Batch[] }
export class ConsoleSink implements Sink {}
export class TeeSink implements Sink { constructor(sinks: readonly Sink[]) }
export class NoopTracer extends Tracer {}

// "./otlp": OTLP/HTTP JSON without the OpenTelemetry SDK
export class OtlpEncoder { constructor(resource: Attributes, scope?: string); traces(spans: readonly SpanRecord[]): JsonObject; metrics(m: readonly MetricRecord[]): JsonObject }
export class OtlpSink implements Sink { constructor(o: { endpoint: string; headers?: HeadersInit; resource: Attributes; fetch?: typeof fetch; timeoutMs?: number }) }
export class OtlpConfig { static fromEnv(env: Readonly<Record<string, string | undefined>>, service: string): OtlpSink | undefined }  // the app passes env in

// "./genai": OpenTelemetry GenAI semantic conventions
export const GenAI: { readonly OPERATION: 'gen_ai.operation.name'; /* … */ };
export class TracedModel implements ModelLike { constructor(inner: ModelLike, tracer: Tracer) }       // a chat span per call, with usage
export class AgentTracer implements AgentObserverLike { constructor(tracer: Tracer, o?: { content?: boolean }) }  // agent and tool spans from agent events

// "./testing"
export function sinkConformance(factory: () => Sink): void;
export class TraceRenderer { render(batch: Batch): string }
```

### `@tokenfold/mcp`

```ts
// "." has no dependencies
export interface McpTransport { send(message: JsonRpcMessage, signal: AbortSignal): Promise<AsyncIterable<JsonRpcMessage>>; close(): Promise<void> }
export interface AuthProvider { token(signal?: AbortSignal): Promise<string | undefined>; onUnauthorized?(r: Response): Promise<boolean> }
export class StaticTokenAuth implements AuthProvider { constructor(token: string) }
export class StreamableHttpTransport implements McpTransport {
  constructor(o: { url: string | URL; headers?: HeadersInit; auth?: AuthProvider; fetch?: typeof fetch; maxMessageBytes?: number /* 16 MiB */ });
}
export class McpClient {
  constructor(o: { transport: McpTransport; clientInfo?: { name: string; version: string }; requestTimeoutMs?: number; maxTools?: number });
  connect(signal?: AbortSignal): Promise<ServerHello>;           // version negotiation: 2026-07-28, 2025-11-25, 2025-06-18
  listTools(signal?: AbortSignal): Promise<McpTool[]>;           // reads every page, bounded, guards against a repeated cursor
  callTool(name: string, args: JsonObject, o?: CallOptions): Promise<CallToolResult>;
  ping(signal?: AbortSignal): Promise<void>;
  onToolsChanged(listener: () => void): () => void;
  close(): Promise<void>; [Symbol.asyncDispose](): Promise<void>;
}
export interface McpToolApproval { check(server: string, tool: McpTool, digest: Digest): true | { denied: 'disabled' | 'unapproved' | 'changed' } }
export class McpToolset {                                         // MCP tools as agent Tools
  constructor(client: McpClient, o: { server: string; approval?: McpToolApproval; trustReadOnlyHint?: boolean; maxOutputChars?: number; frame?: boolean; naming?: ToolNamer });
  tools(signal?: AbortSignal): Promise<Tool[]>;
}
export class ToolNamer { constructor(isTaken?: (n: string) => boolean); name(server: string, tool: string): string }
export class McpError extends TokenfoldError { readonly rpcCode: number; readonly data?: Json }
export class McpHttpError extends TokenfoldError { readonly status: number }

// "./oauth": no dependencies; PKCE, discovery and dynamic client registration through WebCrypto
export interface TokenStore { get(key: string): Promise<string | undefined>; set(key: string, v: string): Promise<void>; delete(key: string): Promise<void> }
export class MemoryTokenStore implements TokenStore {}
export class OAuthProvider implements AuthProvider {
  constructor(o: { serverUrl: string; redirectUri: string; clientMetadataUrl?: string; store: TokenStore; fetch?: typeof fetch });
  beginAuthorization(scope?: string): Promise<URL>;
  finishAuthorization(code: string, state: string): Promise<void>;
}

// "./server": optional peer dependency @modelcontextprotocol/server
export class McpServerHandler {
  constructor(o: { name: string; version: string; tools: readonly Tool[]; instructions?: string; authorizer?: RequestAuthorizer });
  fetch(request: Request): Promise<Response>;                     // mounts on any Fetch-API server
}
```

### `@tokenfold/quickjs`

```ts
export class QuickJsEngine implements ScriptEngine {
  constructor(o: { wasm: WebAssembly.Module | (() => Promise<WebAssembly.Module>); memoryLimitBytes?: number; stackLimitBytes?: number });
}
```

The app supplies the WASM module however its runtime loads one. That keeps the package free of
`node:fs` and of any bundler-specific import.

## Repository layout and tooling

```
tokenfold/
  AGENTS.md            the design rules above
  README.md            what each package does and how they fit together
  package.json         private workspace root
  pnpm-workspace.yaml  packages/*, examples/*; strict catalog; minimumReleaseAge 3 days; trustPolicy no-downgrade
  tsconfig.base.json   edgetime's settings + isolatedDeclarations
  biome.json           lint and format; noExplicitAny, useImportType and noParameterProperties set to error
  docs/                audit.md, design.md
  packages/<name>/
    package.json       "type": "module", "sideEffects": false, exports point at src/*.ts during development
    src/index.ts       public surface; one class per module under src/
    src/testing.ts     conformance suites and fakes, where the package has a port
    test/*.test.ts
    README.md          purpose, install, a minimal example that runs
  examples/
    agent/main.ts      ai + agent + harness + skills + telemetry + mcp from end to end, against ScriptedModel; runs on node, deno and bun
    evals/main.ts      an EvalSuite over the example agent
  scripts/
    check-portability.ts  fails on node:*, Buffer, process and similar in packages/*/src
    check-size.ts         bundled and gzipped size of each entry point against its budget
    build.ts              tsc emit for publishing
```

**TypeScript only, and publishing.** Everything in the repo is TypeScript. One detail matters for
publishing. Node runs `.ts` files directly, but it won't strip types from files inside
`node_modules`. So the npm tarballs must include JavaScript compiled by `tsc` plus `.d.ts` files.
That output is generated at publish time and never committed or edited. JSR receives the `.ts`
sources directly, so Deno users get TypeScript with no build step.

| Script | Runs |
|---|---|
| `pnpm test` | `node --test 'packages/*/test/*.test.ts'` |
| `pnpm test:bun` | `bun test packages/*/test` |
| `pnpm test:deno` | `deno test -A packages/*/test` |
| `pnpm check` | biome, `tsc -b`, `check-portability.ts`, `check-size.ts` |
| `pnpm coverage` | Node test coverage: 95% of lines, 90% of branches |

Tests use `node:test` and `node:assert/strict`, which Deno and Bun both implement. If Bun's support
is incomplete in Phase 3, I'll add a thin runner shim. Deno isn't installed on this machine, so the
Deno run needs it installed or CI.

Engines: Node 24 or later, Deno 2.9 and Bun 1.3. `compose.yaml` runs the tests on Node 24, Node 26, Bun and Deno at pinned versions, so a full run doesn't depend on what is installed on the host.

Other practices:
- Changesets for versioning.
- npm provenance on publish.
- Conventional commits.
- An API report per package, so changes to the public surface show up in review.
- Dependency settings from edgetime (minimum release age, trust policy).

## Build order

Each step ends with passing tests on Node and Bun, plus Deno once it's available.

1. Repository scaffold, AGENTS.md, scripts, and `util`.
2. `schema`.
3. `ai` core, `BaseModel`, decorators and `/testing`. Then providers in this order: `/anthropic`,
   `/openai`, `/google`, `/bedrock`.
4. `agent` and `/wire`.
5. `harness`.
6. `telemetry`, `/otlp` and `/genai`.
7. `skills`.
8. `policy`.
9. `runtime`.
10. `mcp` core and `/oauth`, then `/server`.
11. `evals`.
12. `quickjs`.
13. `examples/` and a README for each package.

Steps 6 to 8 depend only on `util`, so they can be built in parallel with steps 4 and 5.

## Deliberately left out

| Left out | Why |
|---|---|
| Platform adapters (Cloudflare, Node fs and child_process, Deno, Bun) | Decided: apps implement the ports |
| JavaScript source files | Decided: TypeScript only. Compiled JS exists only inside published tarballs |
| Vendor SDKs, the bundled model catalog, provider OAuth logins, API keys read from environment variables | Dependencies; app concerns |
| A wire protocol package | Only the event stream is general, and it lives in `agent/wire` |
| MCP over stdio; terminal and web UIs | Not portable; apps can supply an `McpTransport` |
| Cedar | `PolicyEngine` lets an app plug it in |
| pi `chord`, pi `durable` scheduler, pi `env`, felix workflow graph | App frameworks, not primitives |
| Docker sandboxes and vitest coupling in evals | App concerns |
| Protobuf OTLP, the OpenTelemetry API bridge | Every collector accepts JSON OTLP |

## Open questions

1. **npm scope.** `tokenfold` without a scope is already taken on npm. Nothing is published under
   `@tokenfold/*` yet, but the scope may need to be registered as an org before publishing.
2. **Providers for the first release.** The plan is Anthropic, OpenAI (Responses and Chat
   Completions), Google and Bedrock. Trimming to Anthropic and OpenAI-compatible would cut about
   1,200 lines.
3. **License.** MIT, matching edgetime and pi, unless you want something else.
