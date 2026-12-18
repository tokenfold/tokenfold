# tokenfold package design

Use this document when proposing a public API change. It records package responsibilities,
dependencies and the design decisions that followed the [original audit](archive/audit.md).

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

Contributor instructions and required checks are in [AGENTS.md](../AGENTS.md).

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

Adapter conformance cases in the package `/testing` entry points accept `run(signal?, timeoutMs?)`. Each probe defaults to a 5,000 ms deadline. Model and MCP transport suites also accept a suite-wide timeout. An aborted probe rejects with its caller’s reason.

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
| `@tokenfold/runtime` | `Workspace`, `Shell`, `ScriptEngine` and `DurableStep` ports; memory implementations; workspace, shell and codemode tools; `DurableAgent` | agent, ai, schema, util | 1,200 |
| `@tokenfold/memory` | `MemoryRecordStore`, `MemoryContext` | util | 400 |
| `@tokenfold/skills` | `FrontmatterParser`, `SkillLoader`, `SkillRegistry`, `buildBundle`, `BundleSigner`, `SkillBundle`, `SkillTool` | util | 1,000 |
| `@tokenfold/evals` | `EvalSuite`, scorers, `LlmJudge`, `Comparator`, reporters | util | 1,000 |
| `@tokenfold/policy` | `Policy`, `RuleEngine`, `Enforcer`, `DecisionLog`, `PolicyReplayer`, `EnforcerToolPolicy` | util | 1,200 |
| `@tokenfold/telemetry` | `Tracer`, `Span`, `Meter`, samplers, `Redactor`, sinks. `/otlp`, `/genai` and `/testing` | util | 1,300 |
| `@tokenfold/mcp` | `McpClient`, `StreamableHttpTransport`, `McpToolset`. `/oauth`, `/server` and `/testing` | agent, ai, util (+ optional peer `@modelcontextprotocol/server`) | 1,800 |
| `@tokenfold/quickjs` | `QuickJsEngine implements ScriptEngine`, with a fixed seed and clock so scripts replay | runtime, util, `quickjs-wasi` | 400 |

A package that grows past its budget by more than 50% gets reviewed to see whether it should split.

### December 2026 package review

Nine packages crossed the review threshold, counting all TypeScript lines under each package’s
`src/`, including comments and conformance helpers. The review retained the existing public
imports for all nine.

| Package | Source lines | Reason to keep the boundary |
|---|---:|---|
| util | 1,183 | The shared primitives have no package dependencies. Consumers can import them individually. |
| schema | 3,872 | Compilation, validation and diagnostics share schema traversal and reference resolution. Optional formats already have a separate entry. |
| harness | 2,469 | Session restoration, compaction and approvals are parts of the same agent-run lifecycle. Conformance helpers have their own entry. |
| runtime | 3,658 | Workspace, shell and durable-step implementations can be imported independently. The conformance entry accounts for 856 lines. |
| skills | 2,676 | Loading, bundling and registration share the skill representation. A registry-only import excludes the loader and bundle signer. |
| evals | 1,806 | The suite coordinates checks, judges and comparisons. Importing the suite excludes the reporters. |
| policy | 1,885 | Rule evaluation, enforcement and replay share one decision model. Importing `Policy` excludes the enforcer and replayer. |
| telemetry | 2,576 | OTLP export and GenAI instrumentation already have separate entries. Importing the redactor pulls in only its option and text helpers. |
| mcp | 3,934 | The client and transport share protocol handling. OAuth and the optional server integration already have separate entries. |

Source lines measure maintenance scope. To check the cost to consumers, the review also bundled
individual named imports from the packed ESM packages. For example, a minified, gzipped
`MemoryWorkspace` import measured 1,956 bytes and included only workspace, option and error
modules. `pnpm size` enforces gzip budgets for the package roots and the runtime subpaths listed
in `scripts/check-size.ts`. The packed-package checks cover public entry-point resolution.

### Dependency graph

```mermaid
graph TD
  schema --> util
  ai --> util
  agent --> ai
  agent --> schema
  agent --> util
  harness --> agent
  harness --> ai
  harness --> util
  runtime --> agent
  runtime --> ai
  runtime --> schema
  runtime --> util
  mcp --> agent
  mcp --> ai
  mcp --> util
  quickjs --> runtime
  quickjs --> util
  memory --> util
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
| Three tool shapes: `ToolSpec` (ai), `Tool` (agent), `McpTool` (mcp) | `ai.ToolSpec` is what is sent to the model. `agent.Tool` is the only executable tool interface. `McpTool` is the server's description of a tool, and `McpToolset` turns each approved one into a `Tool` |
| Content types for tool results | `ToolResult.content` uses `ai.Part`, limited to text and image |
| Two policy hooks | The agent has `ToolGate`. Harness has `ToolPolicy` (allow, deny, ask, rewrite) and turns it into a `ToolGate`. `policy` provides `EnforcerToolPolicy` |
| Two approval types | Harness: `ApprovalPrompt` and `Approver`. Policy: `ApprovalRequest` and `PolicyApprover` |
| `RunOptions` defined in both agent and evals | Agent uses `AgentOptions` and `RunInput`; evals uses `SuiteOptions` |
| Usage field names | `ai.Usage` names are canonical everywhere |
| Should agent and telemetry depend on each other? | Neither. `telemetry/genai` provides `TracedModel` and `AgentTracer` against structural types |
| Where `Json` lives | `util` |

## Public APIs

These sketches record each package's public shape. Method bodies, private members and some option
fields are left out. Each package's README is the reference for behavior, options and limits. When
a change alters a shape here, update this section in the same change.

### `@tokenfold/util`

```ts
export class TokenfoldError extends Error { readonly code: string; constructor(code: string, message: string, options?: ErrorOptions) }
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };
export type Digest = string & { readonly __brand: 'Digest' };                    // "sha256:<hex>"

export function sha256(data: string | Uint8Array, signal?: AbortSignal): Promise<Digest>;
export function isDigest(value: unknown): value is Digest;
export function parseDigest(value: unknown): Digest;                              // throws TokenfoldError('invalid_digest')
export function digestEquals(a: Digest, b: Digest): boolean;                      // constant time
export function isJsonObject(value: unknown): value is JsonObject;
export function randomId(): string;
export function copyJson<T extends Json>(value: T, options?: { maxBytes?: number; maxDepth?: number }): T; // detached copy in property order; same byte and depth budgets as canonicalJson
export function canonicalJson(value: Json, options?: { maxBytes?: number; maxDepth?: number }): string;                               // RFC 8785
export function globMatch(pattern: string, value: string, o?: { ignoreCase?: boolean }): boolean;  // a `**` segment before `/` matches zero or more directories
export function clip(text: string, maxChars: number, marker?: string): string;
export function base64Encode(bytes: Uint8Array, o?: { url?: boolean }): string;
export function base64Decode(text: string): Uint8Array;

export interface Clock { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> }
export class SystemClock implements Clock { constructor(options?: { maxPending?: number }); close(): void; [Symbol.asyncDispose](): Promise<void> }
export class ManualClock implements Clock { constructor(start?: number, options?: { maxPending?: number }); advance(ms: number): void; close(): void; [Symbol.asyncDispose](): Promise<void> } // maxPending defaults to 10,000

export class Semaphore {
  constructor(o: { limit: number; maxWaiting?: number; maxMapItems?: number }); // map_limit above 100,000 results per call by default
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  close(): void; [Symbol.asyncDispose](): Promise<void>; // refuse waiting and future work
  map<T, R>(items: Iterable<T>, fn: (item: T, i: number) => Promise<R>, signal?: AbortSignal): Promise<R[]>;  // pool of `limit` workers pulling lazily; never fills the waiting queue
}
export class MemoryPromptLock { run<T>(name: string, work: () => Promise<T>, signal: AbortSignal): Promise<T>; complete(name: string, signal: AbortSignal): Promise<void>; close(): void; [Symbol.asyncDispose](): Promise<void> }
export class BoundedQueue<T> {                                                    // drops the oldest item and counts drops
  constructor(o: { maxItems: number; maxSize?: number; sizeOf?(item: T): number });
  close(): void; [Symbol.asyncDispose](): Promise<void>; // release buffered entries
  push(item: T): void; toArray(): T[]; drain(): T[]; readonly length: number; readonly size: number; readonly dropped: number;
}
export class Glob { constructor(pattern: string, o?: { ignoreCase?: boolean }); matches(value: string): boolean; readonly literal: boolean }
export function requireString(...): string; /* also requireInteger, requireNumber, requireFunction, requireOneOf: option checks for constructors */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T>;  // stops waiting when the signal aborts
export function readChunks(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array>;  // cancels the reader on abort or early exit
export function safeCall<A extends unknown[]>(fn: ((...a: A) => unknown) | undefined, args: A, onError?: (e: unknown) => void): void;  // calls an observer; throws and rejections go to onError
// '/testing': clockConformance(create, { timeoutMs? }?), conformanceCases(probes, { timeoutMs?, maxCases? }?) // run(signal?) forwards cancellation; 5 s default per case
```

### `@tokenfold/schema`

Built. The compiler is adapted from pi-schema. The package passes the official JSON Schema Test
Suite for both drafts, except for the documented gaps listed in its README.

```ts
export class SchemaCompiler {
  constructor(o?: { draft?: '2020-12' | '7'; formats?: Readonly<Record<string, FormatCheck>>; documents?: Readonly<Record<string, JsonSchema>>;
    unknownKeywords?: 'ignore' | 'reject'; unresolvedRefs?: 'throw' | 'reject'; maxIssues?: number; maxDepth?: number; maxPatterns?: number; maxSchemaBytes?: number;
    maxPatternLength?: number; maxPatternInputLength?: number; untrustedPatterns?: boolean });  // 1,000 / 10,000 / true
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

Patterns are screened before they run. With `untrustedPatterns` (the default) `compile` refuses a
backreference, or a repeated group containing a quantifier whose repetitions are not separated by a
literal the inner quantifier cannot match; `false` opts out for trusted schemas. Every pattern runs
only on strings and property names up to `maxPatternInputLength`; longer ones do not match.
`uniqueItems` buckets objects by a canonical encoding, so it is linear. Issue messages and path
segments quote at most 200 characters.

The compiler snapshots external documents at construction and the root schema at compilation. Each root and the entire document registry have separate `maxSchemaBytes` budgets, measured in UTF-8 bytes of compact JSON. The default is 1 MiB. Reading `validator.schema` returns a copy.

### `@tokenfold/ai`

Built: the core, and providers for Cloudflare, Anthropic, Google Gemini, Bedrock and
OpenAI-compatible servers. Changes from the
earlier sketch:
- Message helpers are functions (`parseMessage`, `userMessage`, `messageText`, `toolCalls`,
  `forModel`, `parseToolArguments`), not a static-only class.
- `Conversation.complete` became `complete()`.
- Cloudflare's AI REST API is the first provider, as `CloudflareAiModel` (Workers AI and AI Gateway).

```ts
export interface Model { readonly id: string; readonly provider: string; readonly info: ModelInfo; stream(r: ModelRequest): AsyncIterable<ModelEvent> }
export abstract class BaseModel implements Model { protected abstract request(r): ProviderRequest; protected abstract parse(body, r): AsyncIterable<ModelEvent>; protected mapError(res, signal?): Promise<ProviderError> }
export class RetryingModel, TimeoutModel, FallbackModel implements Model;   // retry and fallback only before the first event; FallbackModel(models, { maxModels? }?) defaults to 64 models
// TimeoutModel accepts firstEventMs, idleMs and an optional Clock for deadlines.
// Bedrock honors maxEventBytes for binary frames (16 MiB by default).
// BaseModelOptions.maxResponseBytes bounds successful streams (64 MiB by default).
// maxErrorBodyBytes bounds the prefix used to classify HTTP errors (16 KiB by default, zero disables reading).
// maxToolCallChars (1,000,000), maxToolCalls (128) and maxContentBlocks (512) bound each reply; maxRetryAfterMs (10 min) caps Retry-After.
// checkCredential(value, name): keys must be visible ASCII; errors name the option, never the value.
// Extra header names must be valid HTTP tokens.
// Failures while building a request (request(), finalize()) become ProviderError request_failed, with no cause.
// parseRetryAfter(headers, now?, maxMs?); parseToolArguments(raw, maxChars?). Calls without an id get a generated call_ id.
// BaseModel passes the request signal to onPayload(body, signal). Hook failures stop the request with payload_error.
// SigV4Signer reports credential acquisition or validation failures as invalid_credentials.
export function complete(model, request, observer?): Promise<{ message: AssistantMessage; usage?: Usage }>;
export function cost(usage: Usage, pricing: Pricing): number;
export class ProviderError, AuthenticationError, RateLimitError, ContextOverflowError, InvalidResponseError, ModelTimeoutError;
// '/cloudflare': CloudflareAiModel (AI REST API /ai/v1/chat/completions; gateway cf-aig-* options; x-session-affinity), gatewayHeaders
// '/openai':     ChatCompletionsModel (any OpenAI-compatible server), OpenAIChatModel
// '/anthropic':  AnthropicModel (Messages API; ordered signed thinking; cache breakpoints), claudeThinking
// '/google':     GeminiModel (thought signatures kept as replay data), thinkingConfig, geminiSchema
// '/bedrock':    BedrockModel (Converse stream), SigV4Signer.sign(request, signal?), EventStreamDecoder; finalize and AWS credential providers receive the request signal
// EventStreamDecoder returns binary headers as Uint8Array, UUIDs as strings, and 64-bit integers
// and epoch milliseconds as numbers when safe or bigint otherwise.
// strictTools option on every provider: a StrictToolTransform port (StrictSchemaTransform satisfies it)
// '/sse':        SseDecoder
// '/testing':    ScriptedModel(replies, { maxRequests? }), textReply, toolCallReply, modelConformance(create, { maxEvents?, timeoutMs? }?) // run(signal?) checks up to 10,000 events within 5,000 ms; latest 10,000 requests by default, original signals, close and async disposal
```

Not yet built: `OpenAIResponsesModel`, Vertex AI, and Anthropic's message-threads beta.

### Agent loop extensions

- `AgentOptions.progress` accepts a `ProgressDetector`. `WindowProgressDetector` examines
  recent batches for unchanged calls and results, alternating batches and repeated failures.
  Polling tools can be exempt. A stall ends the run with `stalled`.
- `AgentOptions.completion` accepts a `CompletionCheck` for terminal answers. It can accept,
  request another budgeted turn with feedback, or return `needs_input`. Provider stops
  `length` and `refusal` remain distinct on the wire and on durable recovery.
- `ToolSelector.active(messages, tools, signal)` can return a promise. `LexicalToolSelector`
  ranks a bounded set from the latest user message. Its optional `alwaysInclude` names
  reserve slots within the limit for registered tools. Selection never grants permission.
- Optional `TaskBudget` and a task-scoped `TaskBudgetStore` accumulate model requests and
  provider-reported tokens across attempts. `MemoryTaskBudgetStore` supports snapshot restore.
  Context preparation and recovery receive a usage meter so summary chunks consume the same
  budget. Durable summaries include the cumulative usage when configured.
- The harness exports `ToolResultStore`, `MemoryToolResultStore`, `OffloadingResultFilter`
  and `ReadToolResultTool`. References are scoped, expiring and paged. The memory
  store reuses an unexpired handle for identical results within a scope without extending
  its lifetime. This lets progress detection compare repeated offloaded observations. Clearing old results
  never recommends repeating an action. Compaction carries forward the newest distinct
  result references as data, limited by `maxResultReferences` (default 8, zero disables).
  Tool execution also respects task input and output token limits on recovery. Request
  limits govern model calls only. `TaskBudget.tokensSpent(signal)` checks the task's
  cumulative token counts without reserving a model request.
- `inspectTurn(messages)` returns unanswered calls and any refusal or length stop in the
  final assistant turn, including when tool results follow it. `Agent.unresolvedCalls`
  delegates to this helper. Durable recovery validates the supplied agent's run and registry
  methods so it can inspect saved turns without bundling the entire loop.
- Telemetry tracks the share of reported input tokens served from cache. Evals can check
  prefix stability independently of provider cache availability.

### `@tokenfold/memory`

Depends only on util. `MemoryStore` combines `MemoryWriter`, `MemoryRetriever` and
`MemoryFeedback` with lookup and deletion. `MemoryPolicy` restricts access by scope and
operation. `MemoryRecordStore` is the bounded in-memory implementation with expiry,
lexical retrieval and feedback. `MemoryContext` injects bounded reference material through
the structural context port. With a compactor, the harness runs the context preparer
after initial compaction and after successful overflow recovery. Its optional fourth
argument is the latest user message from the original transcript, or `null` when absent.
When omitted, `MemoryContext` looks for a user message in the supplied context. This
keeps summary text and retained instructions out of retrieval queries. The original
question stays summarized if it fell outside the recent window.
Optional `MemoryContextOptions.onReferences(ids, references)` observes
the record IDs included in each prepared context after filtering and clipping. Empty
selections report an empty array. Observer failures cannot interrupt preparation. IDs
stay outside model input. The second argument contains only versioned `MemoryReference`
values (`id`, `version`) for included records. `MemoryRecord.version` is optional for existing
retrievers. `MemoryRecordStore` issues a fresh opaque version on every put. Ratings preserve
that version. `VersionedMemoryFeedback.rateIfCurrent(scope, reference, useful, signal)`
compares the version and records feedback atomically after authorization. Missing, expired
or replaced records return false. Existing `rate` calls still target the current ID.
Applications decide when to write knowledge, entity and
workflow records. The testing entry point exports `memoryStoreConformance` and `versionedFeedbackConformance`.

### `@tokenfold/agent`

The constructor snapshots its observer list. `AgentOptions.maxObservers` defaults to 64.

Built. Changes from the earlier sketch, made while building:
- `Tool.parse` is optional and takes and returns `JsonObject`. `BaseTool` implements it with a
  compiled schema validator.
- `OverflowRecovery.recover` returns the smaller context, or `undefined` to give up.
- `ToolSelector.active` also receives the tool list.
- Unexpected parser and tool exceptions produce generic tool results. End events omit private diagnostics.
- `BaseTool.parameters` returns a copy of the compiled input schema.
- Events include `tool_call_delta`, `steer`, `context_overflow` and `limit`.
- `RunInput.resume` is a boolean: the loop finds the unanswered calls itself.
- `RunResult` gives both the whole conversation and the messages this run added.
- `AssistantMessage.interrupted` and `ToolMessage.structured` were added to `@tokenfold/ai`.

```ts
export class Agent {
  constructor(o: AgentOptions);                // model, tools, limits, toolExecution, gate, resultFilter, steering, context, overflow, selector, observers, request, stopGraceMs, stopSaveMs (1,000 ms), observerTimeoutMs (5,000 ms), finalTurnNote, clock
  // limits: maxTurns, maxToolCalls, maxInputTokens, maxOutputTokens, deadlineMs, maxConcurrency (4), maxToolResultChars (50,000),
  //   maxToolResultImageBytes (10 MiB), maxToolResultParts (100), maxToolResultStructuredBytes (1 MiB; non-JSON dropped), maxProgressChars (4,096)
  run(input: RunInput): Promise<RunResult>;    // { system?, messages, checkpointer, signal, resume?, operationScope? } -> { messages, added, usage, end }
  static unresolvedCalls(messages): ToolCallPart[];
  readonly tools: ToolRegistry;
}
export abstract class BaseTool<I> implements Tool;   // validates input against its schema; normalizes string results
export class FunctionTool<S extends Schema> extends BaseTool<Static<S>>;
export class ToolRegistry { constructor(tools?, { maxTools? }?); readonly maxTools } // 10,000 by default, AgentOptions.maxTools configures the agent registry
export function parseGateDecision(value: unknown): GateDecision; // throws on malformed verdicts
export class MemoryCheckpointer implements Checkpointer { close(): void; [Symbol.asyncDispose](): Promise<void> }
export class PendingCheckpointError extends TokenfoldError { readonly settled: Promise<void> }
export function awaitCheckpoint(write: Promise<void>, signal: AbortSignal): Promise<void>;
// ports: Checkpointer, ToolGate, ToolResultFilter, SteeringSource, ContextPreparer, OverflowRecovery, ToolSelector, AgentObserver
//   (a port returning the wrong shape fails the run with a TypeError naming it; observers are bounded by observerTimeoutMs,
//    and progress is coalesced to one delivery in flight per call, all delivered before its tool_end)
// internal collaborators, one module each: ToolExecutor, TurnRunner, BudgetTracker, EventDispatcher, Transcript
// '/wire':    RunEvent, Frame, parseFrame, toRunEvent, ReplayBuffer (subscribe, since, gap, async disposal; maxEvents 5,000, maxBytes 2,000,000, maxWaiters 1,024 by default; excess waiters get queue_full), WireObserver, SseCodec
// '/testing': RecordingObserver({ maxEvents? }), checkpointerConformance // latest 10,000 by default, detached snapshots, close and async disposal
```

If a checkpoint is still pending when its signal expires, the agent rejects with
`PendingCheckpointError` (code `checkpoint_pending`). Its `settled` promise mirrors the
adapter write. Wait for settlement and reload the authoritative transcript before retrying.
The harness keeps the session busy while that write is pending, and durable runs retain
the transcript lock until the write settles.

### `@tokenfold/harness`

Built. Changes from the earlier sketch, made while building:
- `prompt` refuses while busy; `followUp` queues.
- `Compactor` takes `summarizer: Model | Summarizer`, plus `overheadTokens`, `onEvent`, `maxRetainedKeys` and `maxRetainedChars`. It adds
  `compactNow(signal, focus)`.
- `SessionStore` methods take an optional signal. `HarnessOptions.maxRestoredMessages` bounds the messages accepted from a store read (default 100,000, or the configured memory store capacity).
- The policy conformance suite snapshots up to 1,024 sample calls by default and supplies an independent copy to each policy invocation. Set `maxCalls` to change the limit.
- Built-in policies accept an optional signal as the third argument to `decide`.
- `Harness` puts its `PolicyGate` ahead of the agent's own gate in a `GateChain`. The chain runs
  gates in the order given and needs at least one. The constructor accepts up to 1,024 gates by default.
  Set `maxGates` in the second constructor argument for larger chains. Successful chains return the last
  decision ID supplied by an allowing gate. A denial carries the denying gate’s decision.
- `GrantCache.grant(tool, ttlMs, principal?, signal?)` and `has(tool, principal?, signal?)` scope timed approvals
  by tool, subject, tenant and delegated principal. Omitting the principal selects anonymous grants.
  Identity fields longer than 256 characters require fresh approval. Options: `clock`, `maxGrants`
  (default 256) and `maxTtlMs` (default 1 hour). A longer `ttlMs` is shortened to `maxTtlMs`.
  A clock reading earlier than issuance revokes that grant. Closing or disposing the cache revokes its grants. Later grants fail with code `closed`.
- `ToolRulesPolicy` accepts up to `maxPatterns` tool-name globs across allow, ask and deny (default 10,000).
- `ScriptedApprover` accepts up to `maxAnswers` scripted answers (default 10,000), independently of its request history.
- Closing or disposing a `ScriptedApprover` releases both pending answers and request history.
- `PolicyGate` options: `policy`, `approver?`, `principal?`, `grants?`, `approvalTimeoutMs?`
  (default 600,000 ms, matching `Enforcer`) and `clock?`. An unanswered approval is denied with
  `approval_timeout`. An approval that both edits the input and grants the tool is refused.
  `HarnessOptions.approvalTimeoutMs` passes through.
- Prompt, follow-up and steering input is bounded by `maxPromptChars` (default 1,000,000) and
  `maxPromptImageBytes` (default 20 MiB), on `HarnessOptions` and `SteerQueue`. Invalid input
  rejects; it never throws synchronously. A disposed `SteerQueue` refuses `open` and `push` with `closed`.
- `Harness[Symbol.asyncDispose]` waits for the active run and a pending checkpoint write, bounded by
  the agent's `stopGraceMs`.
- `Compactor.compactNow` validates the store read as the harness does, bounded by
  `CompactorOptions.maxRestoredMessages`. A non-array read fails with `invalid_session`.
- Overridable limits: `Summarizer` `maxMessageChars` (4,000), `maxFocusChars` (2,000) and
  `maxSummaryChars` (65,536); `MemorySessionStore`/`Compactor` `maxSummaryChars`; `untrustedWith({ maxValueChars })`
  (2,000). The summarizer counts tool-call labels and escaped delimiters toward each rendered message’s limit.
  It applies the summary limit to both the caller’s previous summary and each model-written update.

```ts
export class Harness { constructor(o: HarnessOptions); prompt(input, signal?); followUp(input, signal?); resume(signal?); steer(input, signal?): Promise<void>; stop(reason?); close(reason?); readonly running; readonly pending; [Symbol.asyncDispose]() }
export interface SessionStore { read(signal?); append(message, signal?); readCompaction(signal?); writeCompaction(c, signal?) }
export class SteerQueue implements SteeringSource { push(message, signal?): Promise<void>; open(); close(reason?); take(signal?); [Symbol.asyncDispose](): Promise<void> }
export class MemorySessionStore implements SessionStore { close(): void; [Symbol.asyncDispose](): Promise<void> } // closes its prompt lock on disposal, also supports appendOnce(operationId, message, signal?)
export class Compactor implements ContextPreparer, OverflowRecovery { prepare; recover; compactNow(signal, focus?); render(transcript) }
export class Summarizer { constructor(model, SummarizerOptions?); summarize(messages, previous, signal, focus?) }
export class SystemPromptBuilder { constructor(sections?, { maxSections?, maxChars? }?); with(section); build(ctx, signal?) }  ; export class StaticSection ; export function untrusted`...` ; export function untrustedWith({ maxValueChars? })
export interface ToolPolicy { decide(call, principal, signal): Promise<PolicyDecision> }   // allow | deny | ask | rewrite
export class ToolRulesPolicy, AllowAllPolicy implements ToolPolicy ; export class PolicyGate(PolicyGateOptions), GateChain(gates, { maxGates? }?) implements ToolGate ; export class GrantCache(GrantCacheOptions?)
export class CharTokenEstimator implements TokenEstimator
export function parseCompaction(value, transcript, { maxSummaryChars? }?): Compaction
export function interruptedResult(callId, replaySafe): ToolMessage ; export function summaryMessage(summary): Message
export type Retainer = (call, result) => { key, text } | undefined ; export type CompactionEvent   // tool_results_cleared | compaction
// '/testing': sessionStoreConformance, toolPolicyConformance(create, calls?, { maxCalls? }?), ScriptedApprover(answers, { maxRequests?, maxAnswers? }) // retains the latest 1,000 by default
```

### `@tokenfold/runtime`

Built. Ports with in-memory implementations; no platform implementations ship.

```ts
export interface Workspace { read; readBytes; write(path, content, { expectedVersion? }); list(path, { limit?, recursive? }); stat(path, signal?); remove(path, signal?); rename(from, to, signal?) }  // list returns exactly min(limit, total) entries
export class MemoryWorkspace implements Workspace;   // bounded files/bytes; versions v<n>
export class FilteredWorkspace implements Workspace; // { workspace, hide: globs, ignoreCase?, maxRemoveScan?, maxListScan? }; hidden paths read as absent, writes into them are invalid_path; listings refill past hidden entries; remove refuses when its scan fills its limit
export function normalizePath(path): string;          // refuses absolute, '..', '\', control chars
export class WorkspaceToolkit { tools(): Tool[] }     // read_file, write_file, edit_file (unique match, version-checked), list_files, find_files, grep (bounded)
// requireReadBeforeEdit binds edit_file, and write_file over an existing file, to text displayed by this session's WorkspaceToolkit. grep refuses backreferences and nested quantifiers.
export class ReadUrlTool { constructor({ allowedOrigins, fetch?, maxBytes?, maxRedirects?, timeoutMs?, maxUrlChars?, maxOrigins?, clock? }) }  // read_url fetches bounded text from app-approved HTTPS origins
export interface WebSearchProvider { search(query, { limit, signal }): Promise<readonly WebSearchResult[]> }
export class WebSearchTool { constructor(provider, options?) }  // web_search uses an injected WebSearchProvider for bounded title, URL and snippet results
export class MemoryWebSearchProvider implements WebSearchProvider
export interface Shell { exec(command, { timeoutMs, maxOutputBytes, signal?, onOutput?, cwd?, env? }) } ; export class ShellTool // clock? controls its enforced deadline
export class MemoryShell implements Shell; // exact command or argv fixtures, shellConformance in /testing
export interface ScriptEngine { run(script, host: { call, print, tools }, { deadline, signal, clock?, seed?, startedAt? }): Promise<Json> }
export class ScriptToolDenialError extends TokenfoldError; // explicit policy denial safe to show a script
export class CodemodeTool;                            // maxTools? inherits registry capacity, defaults to 10,000 for an array; gate required (or null on purpose); script calls parsed, gated, bounded; tools rendered as TypeScript; maxOutputChars also cuts return and error text; maxStructuredBytes? (1 MiB)
export class CodemodeError extends TokenfoldError;   // host-side code-mode failures: script_timeout, too_many_calls, run_stopping, unknown_tool, invalid_input, approval_failed, tool_failed
export interface DurableStep { do(name, fn: ({ attempt, signal }) => Promise<T>, { retries?, timeoutMs?, signal }); sleepUntil(name, at, signal); waitForEvent(name, { type, timeoutMs, signal }) } ; export class MemoryStep (snapshot/send/close, maxSteps?, maxQueuedEvents?, maxRecordBytes? /* 16 MiB per value */) ; TransientStepError ; durableStepConformance (from /testing)
export interface PromptLock { run(name, work, signal); complete(name, signal) } // MemoryPromptLock in util
export interface DurableTranscript { readonly promptLock: PromptLock; read; append; appendOnce(operationId, message, signal?) }
export class DurableAgent { constructor({ agent, step, transcript, stepOptions? }); run({ name, message?, system?, signal, operationScope? }) }  // one recorded run step per prompt
// '/testing': webSearchProviderConformance, workspaceConformance, scriptEngineConformance(create, { replay, wait, busy? }), promptLockConformance, FakeScriptEngine(scripts, { clock?, maxRuns? }?) // unknown_script for missing fixtures, script_timeout at the deadline
```

`CodemodeTool` sends every call a script makes through a `ToolGate`, and the gate is a required
option. A missing gate would let a model call every tool through a script, past the policy that
governs its own calls. Once a gate stops the run, the script gets no further tool calls, even if it
catches the error.

`MemoryStep.do` reserves a step name and one capacity slot for the lifetime of its callback.
On timeout it rejects waiting callers. A callback that succeeds later records its result for replay.
A callback that fails after timeout frees the slot for an explicit retry. Cancelling through the
signal aborts the callback's signal and stops retry delays, sleeps and event waits; the call
rejects once the callback settles. `close()` stops every timer and rejects pending work with
`step_closed`. `DurableAgent` passes each run's signal to its step.

`DurableAgent` guarantees:
- A completed prompt never reruns. Each active attempt holds an exclusive lock on its transcript, including across workers using the same persistent store. The store retains the pending prompt name between attempts until its step result is recorded. A retry of a recorded step clears only its own reservation.
- The transcript atomically records the prompt message and its operation ID with `appendOnce`.
  Retrying the same prompt after a crash leaves one message in storage. `MemorySessionStore`
  implements this port. Persistent stores must retain the IDs across restarts. For a new user
  prompt, `appendOnce` atomically appends an error result for each unanswered call in the prior
  turn, followed by the user message and operation ID. Check the ID first so retrying an existing
  prompt leaves its unanswered calls available for recovery. Adapter authors can verify this with
  `durableTranscriptConformance` from `@tokenfold/runtime/testing`.
- After a crash, only replay-safe calls run again; any other unanswered call is recorded with an
  unknown outcome.
- A model turn that was in flight at the crash is asked again.

Changes from the earlier sketch, made while building:
- Path helpers and declaration rendering are functions, not static-only classes.
- `ScriptHost` has no `store`.
- `DurableAgent` takes a transcript and runs each prompt as one step, because the agent does not
  expose turn boundaries.

### `@tokenfold/skills`

The `/testing` entry exports `skillSourceConformance` for source adapters.

Built. Depends only on `util`, and signs with WebCrypto Ed25519 (checked on Node, Bun and Deno).
About 2,150 source lines against a 1,000-line budget: the YAML-subset frontmatter parser takes
about 370 of them. It is kept, because it refuses anchors, aliases, tags and merge keys, which a
smaller parser would accept silently. The `.gitignore` matcher and promotion added about 300, and
raised the gzipped size budget from 11 to 12 KB.

```ts
export class FrontmatterParser { parse(text): { fields, body, diagnostics, hasFrontmatter }; compose(fields, body) }  // YAML subset; refuses anchors, aliases, tags, merge keys, flow maps, deep nesting, multi-docs, and __proto__/constructor/prototype keys
export interface SkillSource { list(prefix, signal?): AsyncIterable<string>; read(path, signal?, maxBytes?): Promise<Uint8Array> }  // read returns at most maxBytes bytes
export class MemorySkillSource implements SkillSource { constructor(files?, options?: { maxFiles?: number; maxBytes?: number }); close(): void; [Symbol.asyncDispose](): Promise<void> }
export class Skill { name; description; activation: 'model'|'manual'|'always'; fields; dir; entry; files: Map<path, Digest>; digest; body(args?) }  // entry: 'SKILL.md', or '<name>.md' for a single-file skill; the constructor checks dir, file paths and digests
export class SkillLoader { constructor({ source, parser?, limits? }); load(dir, signal?); loadFile(path, signal?): Promise<{ skill?, diagnostics }> }  // bounded; diagnostics, not throws (invalid_path, invalid_source, read_failed); only an abort rejects; honors the skill's .gitignore
export const DEFAULT_SKILL_LIMITS: SkillLimits;  // skillBytes 256 KiB, fileBytes 1 MiB, files 200, totalBytes 8 MiB, paths 10,000
export class SkillRegistry implements SkillProvider { constructor(skills?, { maxSkills? }?); static discover(loader, roots, { maxSkills?, maxPaths?, maxRoots?, maxDiagnostics?, signal? }); get; list; always(); activate(name, args?, signal?); index({ toolName? }) }  // first root wins collisions; directories before single files; a bad root is a diagnostic
export function skillIndex(skills: readonly SkillMeta[], options?: { toolName? }): string;  // the <available_skills> block for any skill list
export function skillPathProblem(path: string): string | undefined;                       // why a path cannot be a file inside a skill
export function splitArguments(args: string): string[];
export function withArguments(body: string, args: string): string;                        // fills $ARGUMENTS, or appends
export function parseManifest(value: unknown): BundleManifest;                            // throws SkillError('invalid_manifest')
export class GitignoreMatcher { constructor(text, { maxPatterns?, maxPatternChars? }); ignores(path): boolean }  // the common subset; no regular expressions, so matching time is bounded by pattern and path length
export class SkillPromotion { constructor({ minTrials?, minLowerBound?, maxRegression? }); decide(candidate, current?): PromotionDecision }  // reads tokenfold.evals.report.v1 structurally; fails closed
export class SkillLinter { constructor(options?: { maxDiagnostics?: number; maxBodyLines?: number }); lint(skill): Diagnostic[] }
export function buildBundle(skills, signal?): Promise<{ manifest, digest }>    // 'tokenfold.skills.bundle.v1'; digest = sha256(canonical JSON)
export class BundleSigner { static importKey(jwk, use, signal?); static generateKeyPair(signal?); sign(digest, signal?): BundleSignature }  // 'tokenfold.skills.signature.v1'; signs a domain prefix plus the digest
export function verifyBundleSignature(signature, digest, keys, signal?): Promise<boolean>;
export class SkillBundle implements SkillProvider { static open(source, manifestPath, { digest?, keys? }, options?); list(allowed?); activate(name, args?); readFile(name, path) }  // every read re-checks digests
export class SkillTool;   // structurally an agent Tool; loads only 'model' skills on demand and checks the declared argument schema
```

Changes from the earlier sketch:
- The registry and the bundle both implement `SkillProvider`, which `SkillTool` takes.
- A bundle's signature is read from `<manifest>.sig`.
- `disable-model-invocation: true` maps to `manual`.

Added after the first build:
- **Single-file skills.** A `<name>.md` file directly under a root, with frontmatter, is a skill
  with no other files. Its `entry` is the file name, and a manifest entry carries `entry` only when
  it is not `SKILL.md`, so existing bundle digests do not change. Markdown files without
  frontmatter (a README) are skipped. A root that is itself a skill has no single-file skills, and
  in one root a directory skill hides a single file of the same name (`name_collision`).
- **`.gitignore`.** Only the `.gitignore` at the top of a skill directory is read; one at a root or
  in a subdirectory is not. Ignored files are left out of `files` and the digests, and are not
  checked for path problems, so `node_modules` or build output can sit beside a skill. SKILL.md is
  never ignored. Supported: comments, blank lines, `!` negation, a trailing `/` for directories,
  anchoring by a leading or middle `/`, `*`, `?`, `**` and character classes, with git's rule that
  a file in an ignored directory cannot be re-included. Not supported: escaped trailing spaces and
  `.gitignore` files below the skill's top. More than 500 patterns, or one over 1,024 characters,
  is an error, because ignoring less than the author meant could publish a secret.
- **Promotion.** `SkillPromotion.decide` says whether a candidate version may replace the current
  one, from eval reports read structurally (skills does not import evals). The suite must be run
  with the skill's digest as its arm, so a report cannot vouch for another version. A candidate
  needs at least `minTrials` trials (20), a lower 95% bound of at least `minLowerBound` (0.8), and,
  when there is a current version, the same suite and cases and a pass rate no more than
  `maxRegression` (0) below it. A malformed report is refused. The decision lists every reason.

Both `buildBundle(skills, signal?)` and `skillDigest(files, signal?)` accept an optional cancellation signal.

### `@tokenfold/evals`

Built. It depends only on `util` at runtime; the model, message and usage types are structural.

```ts
export class EvalSuite<I extends Json = string> { constructor({ name, cases, maxCases?, maxScorers?, maxTrialBytes?, scorers?, judge?, repeat?, concurrency?, timeoutMs?, observerTimeoutMs?, clock? }); run(subject, { arm?, signal?, onResult? }): Promise<SuiteReport>; ablate(control, treatment, { signal?, onResult? }): Promise<{ control, treatment, comparison }>; digest(signal?): Promise<Digest> }
export interface Subject<I> { run(case, signal): Promise<Trial> }   ; export interface Scorer<I> { name; score(case, trial, signal): Promise<Score> }
export class CheckScorer implements Scorer;   // equals | contains | not_contains | matches | tool_called | tool_not_called | tool_denied | max_tool_calls | trajectory | rubric
export class LlmJudge implements Scorer;      // fenced rubric/input/output, strict PASS|FAIL or SCORE parsing, fails closed; { judge, rubric, scale?, threshold?, maxChars?, timeoutMs?, name?, clock? }
export interface Judge { judge({ system, user, signal }): Promise<string> } ; export class ModelJudge implements Judge { constructor(model, { clock?, timeoutMs?, maxEvents?, maxParts?, maxReplyChars? }?) }   // any @tokenfold/ai Model, structurally
export class TrajectoryScorer ; export function gradeTrajectory(expected, actual, mode?, ignore?)
export class Comparator { compare(control, treatment): Comparison }   // lift null when any pair is incomplete or the case digests differ
export class MarkdownReporter, JsonReporter implements Reporter ; export function wilsonInterval(passes, trials) ; export function trialFromMessages(messages, { usage?, ms?, end?, deniedCallIds? })
// '/testing': scorerConformance(create, sample?), judgeConformance(create), StaticJudge (scripted replies, detached request snapshots, close and async disposal). Each case accepts run(signal?).
```

The output, tool calls and optional artifacts of a trial together accept up to `maxTrialBytes` of canonical UTF-8 JSON (default 16 MiB). Case checks and suite scorers together are limited to `maxScorers` per trial (default 1,000). Suites accept up to `maxCases` indexed cases (default 10,000). Every case must be JSON: the constructor throws `EvalsError` (`invalid_suite`) otherwise, before any trial runs. `onResult` is awaited at most `observerTimeoutMs` (default 5,000) per result. Reports use stage-specific descriptions for unexpected subject, scorer and clock failures. Timeouts include the configured duration, and cancelling the run rejects with the caller’s reason.

What a run does:
- **Reports:** each one has schema `tokenfold.evals.report.v1`. It carries `casesDigest` (sha256 of
  the cases as canonical JSON), the pass rate and its Wilson 95% interval, and results sorted by
  case and trial.
- Direct model judgments default to a 60-second deadline, 100,000 events, 512 reply parts and 1,000,000 characters of text. Malformed final replies fail with `incomplete_judgment`. Exceeding a size limit fails with `judgment_limit`.
- **Model judgments:** `ModelJudge` accepts a text reply with an omitted stop reason or with
  `stopReason: 'stop'`. An interrupted reply or another stop reason fails the judgment.
- **Trials:** a trial that throws or times out is recorded with a safe failure description, and the suite
  carries on. Aborting the run's signal stops the whole run.
- **Ablation:** the arms alternate which goes first on each repeat.
- **Flags:** `no-lift`, `negative`, `control-saturated`, `treatment-saturated`, `flaky`, `incomplete`.
- **The judge fails closed:** an unreachable judge, a reply that doesn't open with the verdict, or a
  score outside 0 to 100 is a failed score. The verdict must stand alone (`PASS/FAIL` or `Pass?`
  is not one), and a reply naming both PASS and FAIL fails.
- **`matches` checks:** patterns with backreferences or nested unbounded quantifiers (`(a+)+`)
  are refused when the check is built, and a pattern reads at most the first 20,000 characters of
  the answer.

Changes from the earlier sketch, made while building:
- `trialFromMessages` is a function, not a static-only class.
- The error class is `EvalsError`, since `EvalError` is a JavaScript global.
- `ablate` returns both reports with the comparison.
- `Trial.artifacts` carries what a run produced besides its messages, for scorers that check
  effects rather than words.
- `Comparison` names the arms and says why a lift was withheld.

### `@tokenfold/policy`

Built. Cedar's semantics without Cedar: deny by default, any matching `forbid` wins, `escalate`
needs approval even when a `permit` matches, and every error is a denial. Every decision carries an
outcome, a reason code, the rule ids behind it and the policy digest.

```ts
export class Policy { static create(doc, { engine?, signal? }): Promise<Policy>; readonly document; readonly digest; decide(req): Decision /* never throws */; recordable(req): { request, problem? } }
export class RuleEngine implements PolicyEngine { constructor(options?: { maxPatterns?: number }); evaluate(doc, request): EngineVerdict } // rules: { id, effect, tools, agents?, onBehalfOf?, constraints? }; constraints: prefix (ignoreCase?) | deny_glob (ignoreCase?) | one_of | min | max
export class Enforcer { constructor({ policy, log, approver?, approvalTimeoutMs?, mode?, shadow?, revoked?, clock?, maxGrants?, maxRevocationPatterns? }); enforce(req, { args?, principal?, signal?, mapArgs? }): Promise<{ allowed, code, decision, approval?, edit?, record }> }
export class DecisionLog { constructor(sink, { last?, maxWaiting? }); append(body, signal?): Promise<DecisionRecord>; static verify(records, { last?, expectedHead?, signal?, maxRecords? }?): Promise<{ ok, count, brokenAt? }> }
// verify rejects malformed iterator results with log_read_failed; unreadable rows fail at the expected sequence.
// @tokenfold/policy/testing: decisionSinkConformance(create), policyEngineConformance(create), policyApproverConformance(create). Each case accepts run(signal?).
export class MemoryDecisionSink implements DecisionSink { close(): void; [Symbol.asyncDispose](): Promise<void> } export class DenyAllApprover implements PolicyApprover; // approve(request?, signal?)
export class PolicyReplayer { replay(records, { maxRecords? }?): { total, changed, unreplayable? } }
export class EnforcerToolPolicy { constructor(enforcer, { agent, map? }); decide(call, principal, signal) }   // structurally @tokenfold/harness ToolPolicy, propagates cancellation after enforcement
```

How it behaves:
- **Logged inputs:** only declared inputs (`string`, `path`, `int` per tool glob) are evaluated and
  logged. Paths are made canonical in Unicode NFC, and `..` (including an encoded `%2e%2e`) is
  denied. `prefix` constraints compare in NFC too. `__proto__`, `constructor` and `prototype`
  cannot name a tool glob or an input.
- **Edited arguments:** arguments an approver edits are a new request. `mapArgs` (or, by default,
  the edited arguments' top-level strings and numbers) builds it, and it must keep the agent and
  tool. The call goes ahead only if the policy allows the edited request, or escalates it under
  exactly the rules just approved; otherwise it is denied as `approval_edit_denied`. The record
  keeps the edited decision as `edit` and `approval.argsDigest` (sha256 of the edited arguments as
  canonical JSON), never the arguments themselves. An approval containing both edited `args` and `grant.ttlMs` is denied with `approval_error` before recording an approval or caching a grant.
- **Approvals:** an escalation goes to the approver with a timeout. A timeout and an approver
  failure are logged separately. An unavailable audit timestamp rejects enforcement with `audit_clock_failed`. Revocations are rechecked after the wait. A `ttlMs` grant becomes reusable after
  the log accepts the approval. Reuse requires the same agent, tool, request `onBehalfOf` and
  principal identity (`subject`, `tenant`, `onBehalfOf`). The tool adapter supplies the caller's
  identity even when a custom mapper changes the decision request. Principal fields longer than
  256 characters require approval on every escalation.
- **Shadow mode:** allows every call but records what would have happened, and can evaluate a
  candidate policy beside the real one. It never asks the approver: an escalation is recorded as
  `shadow:approval_required`.
- **Replay:** validation failures discard input values. The enforcer records whether request validation succeeded. Replay lists the sequence numbers of discarded inputs in `unreplayable`.
- **Decision log:** a hash chain. An optional trusted `expectedHead` pins the final sequence number and hash. Each record's hash covers its body, its sequence number and the
  previous hash. A full or failing sink rejects the call instead of dropping history, so nothing
  runs without a record.

Changes from the earlier sketch, made while building:
- `Enforcement` gains `code`, and `DecisionRecord` gains `mode` and `finalCode`.
- `revoked` is a function returning glob lists.
- `DecisionLog` can continue an existing chain.
- `EnforcerToolPolicy` takes `{ agent, map? }`, and returns an approver's edited input to the
  harness as `rewrite` once the policy allows it. Edited input is mapped with the same mapper.

### `@tokenfold/telemetry`

Built. Changes from the earlier sketch:
- Environment config is the functions `otlpSinkFromEnv` and `otlpResource`, since a static-only class
  breaks the AGENTS.md rules.
- OTLP `headers` apply to both collectors. `tracesHeaders` and `metricsHeaders` override matching
  names for their respective requests.
- `Batch` reports `droppedSpans` and `droppedMetrics`, and `SpanStatus` includes `unset`.
- `recordError` records the built-in error class, using `Error` for other Error instances and `typeof` for other thrown values.
- `TracedModel` is generic over the model it wraps.
- `AgentTracer` exposes the run span for parenting model calls.
- `limits.maxMetricInstruments` bounds distinct instrument names across flushes (default 1,000).
  Measurements for additional names count toward `droppedMetrics`.
- A histogram accepts up to `limits.maxHistogramBoundaries` boundaries (default 128). Units and
  descriptions accept up to `limits.maxMetricMetadataChars` characters each (default 4,096).
  Oversized options throw `RangeError` at registration.
- Cancelling a flush before dispatch leaves its spans, metrics and drop counts queued. Cancelling
  after dispatch releases the waiter. Each sink receives the signal, and the next export waits
  for the current sinks to settle.
- Every sink export, background flushes included, is bounded by `exportTimeoutMs` (default
  30,000, timed by the tracer's clock). On expiry the sink's signal aborts and `onError` receives
  an `export_timeout` error.
- `OtlpSink` never follows a redirect (`redirect: 'manual'`); a 3xx is a non-retryable
  `OtlpExportError` with `reason: 'redirect'`. Requests are at most `maxRequestBytes` (default
  4 MiB); a single span or metric larger than that is dropped and reported as `too_large`.
- Non-finite span, event and end times are replaced with the clock's time; the encoder also leaves
  out records whose times cannot be encoded instead of failing the batch.
- Event names are clipped to 256 characters and status messages to 1,024, both through
  `Redactor.redactText`. `TracedModel` times calls with the tracer's clock.
- `sinkConformance` failures throw `TokenfoldError` (`conformance_failed`).

```ts
export class Tracer { constructor(o?: { sinks?, sampler?, redactor?, limits?, clock?, onError?, enabled?, exportTimeoutMs? }); readonly clock; readonly exportTimeoutMs;
  startSpan(o: SpanOptions): Span; startActiveSpan<T>(o, fn, signal?): Promise<T>; inject(span|ctx); extract(headers|record): SpanContext|undefined;
  readonly meter: Meter; take(): Batch; flush(signal?): Promise<void> /* never rejects */; close(signal?); [Symbol.asyncDispose]() }
export class NoopTracer extends Tracer; export class Span { setAttributes; addEvent; addLink; setStatus; recordError(e) /* type only */; end() }
export class Meter { counter; upDownCounter; histogram }   // delta aggregates per attribute set, bounded series
export interface Sink { export(batch: Batch, signal?): Promise<void> }  // Batch { spans, metrics, droppedSpans, droppedMetrics }
export class AlwaysSampler, NeverSampler, RatioSampler implements Sampler;  // parent-based, deterministic on trace id
export class Redactor;  // secret keys -> [redacted], URL query/userinfo and Bearer/Basic credentials stripped, content dropped unless allowed, clipping; redactText(text, max?)
export class MemorySink, ConsoleSink, TeeSink implements Sink; // Tracer limits.maxSinks and TeeSink(sinks, { maxSinks? }?) default to 64 sinks. MemorySink.close() and async disposal release batches. formatTraceparent/parseTraceparent
// '/otlp':    OtlpEncoder, OtlpSink (split by count and maxRequestBytes, timeout, one retry, redirects refused, OtlpExportError { status, reason, dropped }), otlpSinkFromEnv(env, service), otlpResource(env, service)
// '/genai':   GenAI constants, TracedModel<M> (chat spans and token/duration metrics), AgentTracer (invoke_agent / turn / execute_tool spans), usageAttributes
// '/testing': sinkConformance, sampleBatch, TraceRenderer
```

### `@tokenfold/mcp`

The `/testing` entry exports `mcpTransportConformance` for transport adapters, `tokenStoreConformance`, and `LoopbackTransport`, an in-process `McpTransport` for tests.
JSON-RPC failures expose the numeric `rpcCode`. Server-provided error messages and data are discarded.

Built. A fetch-only client speaking both MCP eras: the 2026-07-28 revision through
`server/discover`, and 2025-11-25 and 2025-06-18 through `initialize` with a session. Also MCP tools
as agent tools behind an approval check, OAuth, and a server handler on the official SDK.

```ts
export class StreamableHttpTransport implements McpTransport { constructor({ url, headers?, auth?, fetch?, maxMessageBytes?, closeTimeoutMs? }) }  // refuses sends after close(); an oversized JSON reply or SSE event is McpProtocolError; HTTPS except localhost; redirects refused (redirect: 'manual', since Workers rejects 'error'); 401 -> one refresh + retry; bounded; body never in errors
export class McpClient { constructor({ transport, clientInfo?, requestTimeoutMs?, maxTools?, maxResources?, maxPrompts?, maxResourceBytes?, maxPages?, maxReplyMessages?, maxMessageBytes?, maxWatchedResources?, maxListeners?, maxPendingReplies?, era? }); connect(); listTools(); callTool(name, args, { signal?, timeoutMs?, onProgress? }); listResources(); listResourceTemplates(); readResource(uri, { signal?, timeoutMs? }); listPrompts(); getPrompt(name, args?, { signal?, timeoutMs? }); listen({ resources?, signal?, onOpen?, reconnect? }): Promise<ListenEnd>; ping(); onToolsChanged(fn); onResourcesChanged(fn); onPromptsChanged(fn); onResourceUpdated(fn); close(signal?); [Symbol.asyncDispose] }
// maxMessageBytes bounds incoming envelopes and outgoing tool/prompt arguments. maxReplyMessages bounds finite exchanges.
// McpTransport gains an optional openStream({ signal, headers?, lastEventId? }): the session's GET stream, or undefined when the server offers none (405)
export class McpToolset { constructor(client, { server, approval /* required, or null */, trustReadOnlyHint?, maxOutputChars?, frame?, naming?, timeoutMs? }); tools(signal?): Promise<Tool[]>; readonly withheld }
export interface McpToolApproval { check(server, tool, digest): true | { denied: 'disabled' | 'unapproved' | 'changed' } }
export class ApprovalCatalog implements McpToolApproval { constructor({ maxEntries? }); readonly maxEntries; approve(server, tool, digest); disable(server, tool); forget(server, tool); close(); [Symbol.asyncDispose]() }
export class ToolNamer { constructor(isTaken?, maxNames?); name(server, tool) }  // maxNames bounds reservations and suffix attempts per allocation (default 10,000)
export function toolDigest(tool, signal?: AbortSignal): Promise<Digest>
export class McpError, McpHttpError, McpProtocolError, McpTimeoutError extends TokenfoldError  // one module each under src/errors/
// Server-initiated requests are answered with at most maxPendingReplies (default 16) in flight, each bounded by requestTimeoutMs; extras go unanswered.
// Prompt and tool-result messages share content validation and preserve extension blocks.
// HTTP transport validates bearer tokens and media types. Body read failures use network and request serialization failures use protocol_error.
// StaticTokenAuth.token(signal?) honors cancellation.
// './oauth':  discoverAuthorization(serverUrl, { fetch?, signal?, resourceMetadataUrl?, maxResponseBytes?, requestTimeoutMs? }), parseChallenge, OAuthProvider({ ..., maxResponseBytes?, maxRecordBytes?, requestTimeoutMs? }; readonly requestTimeoutMs; beginAuthorization, finishAuthorization, token, onUnauthorized, signOut(signal?)), TokenStore (get/set/delete accept signal?), MemoryTokenStore({ maxEntries? }; readonly maxEntries; close(); [Symbol.asyncDispose]()), OAuthError; tokenStoreConformance from /testing
// './testing': mcpTransportConformance(create, { maxReplyMessages?, timeoutMs? }), tokenStoreConformance(create), LoopbackTransport({ handle, stream?, sessionId?, maxMessageBytes?, maxMessages? })
// './server': McpServerHandler({ name, version, tools, authorizer /* required, or null */, instructions?, legacy?, maxTools?, maxRequestBodySize?, toolTimeoutMs?, maxResultBytes? }).fetch(request)  // peer @modelcontextprotocol/server
```

Client shutdown forwards cancellation to the transport and waits up to `requestTimeoutMs`. The HTTP transport accepts `closeTimeoutMs` (default 5,000 ms) for its best-effort session DELETE.

How it behaves:
- **Fail-closed defaults:** `McpToolset.approval` and `McpServerHandler.authorizer` are required.
  `null` opts out on purpose. A forgotten option would otherwise offer every tool a server lists,
  or serve a public route to anyone.
- The server accepts up to `maxTools` tool definitions (default 1,000) and rejects larger lists before compiling schemas.
- The server bounds each serialized tool result, including structured content, with `maxResultBytes` (default 16 MiB). Oversized results become generic tool errors.
- The HTTP transport keeps its validated endpoint for its lifetime. Its public URL is a copy.
  Constructor and per-request headers reserve credentials and session IDs for the transport.
  Both the transport and server handler support async disposal. The server handler accepts an optional signal in `close(signal?)` to cancel the wait for SDK shutdown. Request cancellation ends
  the server’s wait for authorization before dispatch.
- **Sessions:** an expired session is re-established once.
- **Approval:** checked when tools are listed and again on each call. A changed tool description
  withholds the tool until it is approved again.
- **Results:** the text limit includes the server attribution and data warning. Long results retain both ends. Read-only hints count only
  when trusted.
- **OAuth:** PKCE with S256 is required, the state is checked, and the issuer in the server's
  metadata must match. OAuthProvider requires a stable application-supplied `storageScope` for the
  signed-in account. Store keys also include the MCP server, redirect URI and client metadata URL.
  OAuth discovery and the provider accept `maxResponseBytes` (default 64 KiB) and `requestTimeoutMs`
  (default 30 s, covering each request and its body; `OAuthError` code `timeout`). Discovery,
  registration and token requests refuse redirects. Metadata without `S256` in
  `code_challenge_methods_supported`, including metadata that omits the field, is refused with
  `pkce_unsupported`. Store reads, writes and deletions are raced against the caller's signal. A cancelled write or deletion keeps its record reserved on that provider until the store settles. Later access to the same record waits up to `requestTimeoutMs` for the reservation. The provider checks
  `maxRecordBytes` (default 256 KiB) on stored JSON before parsing and before writing it back.
  Token requests honor the registered authentication method and the issuer's advertised methods.
  Tokens, client registrations and pending grants are bound to their issuer. Upgrading requires
  fresh authorization because legacy store keys carry no ownership information.
- **Resources and prompts:** listings are paged and bounded like tools (`maxResources`,
  `maxPrompts`, `maxPages`). `readResource` returns text or base64 blob contents and refuses
  more than `maxResourceBytes` (8 MiB by default) in one read.
- **Notifications:** `listen` keeps a stream open until `close`, its signal, or the server ends it,
  and feeds the `on…Changed` and `onResourceUpdated` listeners. In the 2025 revisions it is the
  session's GET stream, resumed with `Last-Event-ID`, and watched resources are subscribed with
  `resources/subscribe`. In 2026-07-28 it is a `subscriptions/listen` request that names the
  notifications and resources wanted. A server without a stream (405, or no `subscriptions/listen`)
  ends it as `unsupported`. Drops reconnect with doubling delays; a reconnect that cannot resume
  reports every watched list and resource as changed, since changes may have been missed. After
  `maxAttempts` consecutive failures `listen` rejects with the last error.

Not built: stdio, which is not portable (an app can supply its own `McpTransport`), and resource
subscriptions outside `listen`.

### `@tokenfold/quickjs`

Built. It depends on `quickjs-wasi` 3.7.0, the one runtime dependency outside tokenfold.

```ts
export class QuickJsEngine implements ScriptEngine {
  constructor(o: { wasm: BufferSource | WebAssembly.Module | ((signal?: AbortSignal) => Promise<...>); memoryLimitBytes?: number /* 64 MiB */; maxStackBytes?: number /* 256 KiB */; maxPrints?: number; maxScriptChars?: number /* 1,000,000 */; maxTransferBytes?: number /* 1 MiB */ });
  close(): void; [Symbol.asyncDispose](): Promise<void>;
}
export class ScriptError extends TokenfoldError;   // fixed error category and optional validated line/column for guest exceptions; host call failures are generic except ScriptToolDenialError
```

- **Loading:** the shared loader receives the engine’s lifetime signal. Closing the engine aborts the loader and active runs. The app supplies the binary however its runtime loads files, so the package has no
  file-system or bundler-specific import.
- **Each script:** runs in a fresh VM with `tools.<name>`, `call`, `print` and `console` as its only
  way out. Memory and stack are capped. Values leave the VM as JSON serialized inside it, under its
  memory limit and deadline, and capped at `maxTransferBytes`; guest exceptions expose only a category and optional script coordinates. The host never expands a script value itself.
- **Stopping:** a script is interrupted at its deadline or on abort. A script waiting on a promise
  nothing can settle fails at once.
- **Replay:** with a seed, randomness and the clock are fixed by the seed and `startedAt` (defaulting to the unsigned 32-bit seed), so a
  replayed script behaves the same.

## Repository layout and tooling

```
tokenfold/
  AGENTS.md            the design rules above
  README.md            what each package does and how they fit together
  package.json         private workspace root
  pnpm-workspace.yaml  packages/*, examples/*; strict catalog; minimumReleaseAge 3 days; trustPolicy no-downgrade
  tsconfig.base.json   edgetime's settings + isolatedDeclarations
  biome.json           lint and format; noExplicitAny, useImportType and noParameterProperties set to error
  docs/                README.md (index), using-the-packages.md, design.md, tutorials/, how-to/, archive/
  packages/<name>/
    package.json       "type": "module", "sideEffects": false, exports point at src/*.ts during development
    src/index.ts       public surface; one class per module under src/
    src/testing.ts     conformance suites and fakes, where the package has a port
    test/*.test.ts
    README.md          purpose, install, a minimal example, entry points, related guides
  examples/
    agent/src/main.ts    the release-notes assistant, built from every package except evals and quickjs; runs offline against ScriptedModel
    evals/src/main.ts    an EvalSuite over the example agent
    durable/src/main.ts  a refund assistant on DurableAgent that survives a simulated crash
    mcp/src/main.ts      an MCP client that keeps a local copy of a server's resources current
  scripts/
    check-portability.ts     fails on node:*, Buffer, process and similar in packages/*/src
    check-size.ts            bundled and gzipped size of each entry point against its budget
    check-dist.ts            packs the packages, installs them in a fresh project and runs them on Node, workerd and browsers
    test-workerd.ts          runs the conformance suites in the local Workers runtime
    workerd-conformance.ts   the conformance suites test-workerd.ts bundles
    dist-smoke/              consumer code check-dist.ts runs against the packed packages
```

**TypeScript only, and publishing.** Everything in the repo is TypeScript. One detail matters for
publishing. Node runs `.ts` files directly, but it won't strip types from files inside
`node_modules`. So the npm tarballs must include JavaScript compiled by `tsc` plus `.d.ts` files.
That output is generated at publish time by `pnpm build` (`tsc -b`) and never committed or edited.

| Script | Runs |
|---|---|
| `pnpm test` | Node tests under `packages/*/test` and `examples/*/test` |
| `pnpm test:bun` | The same test directories under Bun |
| `pnpm test:deno` | The same test directories under Deno with `--allow-read` |
| `pnpm test:all` | Node 24, Node 26, Bun and Deno in Docker, followed by workerd conformance |
| `pnpm check` | Biome, package and test type checks, and portability checks |
| `pnpm size` | Bundled and gzipped entry points against their size budgets |
| `pnpm coverage` | Node coverage thresholds of 95% for lines and 90% for branches and functions |

Other practices:
- Published to GitHub Packages (`npm.pkg.github.com`) under the `tokenfold` GitHub org by
  `.github/workflows/publish.yml` on a `v*` tag, after `pnpm check`, `pnpm test` and
  `pnpm test:dist` pass.
- Dependency settings from edgetime (minimum release age, trust policy).

Planned but not in place:
- Changesets for versioning. Releases are currently one commit that bumps every package.
- Conventional commit messages.
- An API report per package, so changes to the public surface show up in review.
- Publishing the `.ts` sources to JSR, so Deno users get TypeScript with no build step.

## Build order

All thirteen steps were complete when the packages were released at 0.2.0. Each step ended with
passing tests on Node and Bun, plus Deno once it was available.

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

## Settled questions

1. **npm scope.** `@tokenfold/*` on GitHub Packages, owned by the `tokenfold` GitHub org.
   GitHub Packages requires the scope to match the repository's owner.
2. **Providers for the first release.** Cloudflare Workers AI and AI Gateway, Anthropic, Google,
   Bedrock and OpenAI-compatible Chat Completions. The OpenAI Responses API is not implemented.
3. **License.** MIT, matching edgetime and pi.
