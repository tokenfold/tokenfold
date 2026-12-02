# tokenfold audit: pi, felix, stateway

Phase 1 of the tokenfold plan. This compares how three codebases implement the concerns tokenfold
will cover, and recommends which design each tokenfold package should start from. The source
repos were read, not modified. Sections 1–4 carry file:line references into each repo.

Sources:

| Repo | Language | Packages read | Notes |
|---|---|---|---|
| pi (`pi-main-latest/packages`) | TypeScript | ai, agent, schema, evals, telemetry, mcp, env, codemode, durable, chord, coding-agent | `ai` is 34k lines on four vendor SDKs; evals, schema and telemetry have no dependencies |
| felix (`felix/packages`) | TypeScript | ai, agent, harness, skills, mcp, protocol, telemetry, transcript, workflows, workspace, quickjs | `ai` (8.6k lines) has no dependencies; mcp uses `@modelcontextprotocol/*` 2.4.0 |
| stateway (`stateway/packages`) | Python | harness, skills, evals, policy, telemetry, gateway, service | Design ideas only; depends on pydantic, cedarpy, opentelemetry-api, mcp |

edgetime is the conventions reference, not a feature source. Every recommendation below assumes its
rules: no runtime dependencies, no `node:*`/`cloudflare:*`/`bun:*`/`Deno.*` in `src`, ports passed as
options, settings checked when created, callbacks guarded and failing closed, and every buffer bounded.

## Recommendations at a glance

| Package | Starting point | Taken from the others | Left out |
|---|---|---|---|
| **ai** | felix `ai`: fetch-only, `Model.stream() → AsyncIterable<ModelEvent>`, its own SSE, AWS event-stream and SigV4 code | pi: ordered content parts, reasoning and cache usage, `toolChoice`, fake model. stateway: retry only before the first event, record/replay model, errors that never include secrets | Vendor SDKs, OAuth, bundled model catalog and registry, websocket transports, error-as-value messages |
| **schema** | pi `schema`, trimmed: draft-7, `$ref`, structured errors, no `eval` | felix: strict-mode rewrite and its inverse, rejection of unknown keywords. edgetime: Standard Schema `~standard` | bigint and bytes builders. `ai` does not depend on `schema`; tools carry plain JSON |
| **agent** | felix `runAgent` (`agent/src/run.ts:336`): runs once and keeps no state, saves each message through a callback, re-runs only replay-safe calls when resumed, budgets, a gate before each tool call | pi: text and image tool results, tool progress, truncated responses fail their tool calls. stateway: decisions carry ids and reason codes. New: cap on parallel tool calls | pi's stateful `Agent` class, retry and fallback inside the loop (they move to `ai` wrappers) |
| **harness** | felix `harness`: 4-method `Session` port, compaction that clears and then summarises | pi: system prompt built from keyed sections. stateway: untrusted text cleaned before it enters the prompt. Recovery of tool calls a crash left open | felix's bundled app tools (memory, plans, files…) |
| **runtime** | Ports with in-memory versions: `Workspace`, `Shell`, `ScriptEngine`, `DurableStep` (felix shapes); no platform adapters | pi: fixed seed and clock in code mode, so a script replays the same way | pi `chord` (app framework), pi `durable` scheduler, pi `env` SSH, felix workflow graph. QuickJS moves to an opt-in package |
| **skills** | felix format layer: a bundle is a map from path to text, no filesystem access | stateway: sha256 manifest, Ed25519 signatures through WebCrypto, pin a digest or trust a key. pi: discovery rules, collision diagnostics, `<available_skills>` | The `yaml` dependency (replaced by a frontmatter parser of about 150 lines that refuses anchors, aliases and tags), promotion gated on evals |
| **evals** | stateway: cases plus a `run` callback, independent of any agent loop | felix: JSON checks and an LLM judge that fences its inputs. pi: paired A/B comparison and flags. New: concurrency cap, per-trial timeouts, confidence intervals, one `compare()` | Docker sandboxing, vitest coupling, dataset storage |
| **policy** | stateway's rules without Cedar: deny by default, any forbid wins, escalate, an error counts as deny | felix: tool globs, one-time and time-limited approvals | Cedar (it can still be plugged in through a `PolicyEngine` port), fsync, compaction, SQLite queue |
| **telemetry** | felix: explicit spans, a recorder capped at 10k spans, W3C trace ids, OTLP/HTTP JSON builders with no dependencies | edgetime: sinks shaped like its log sinks; `flush()` returns a promise the host awaits however it likes. pi: span links. stateway: GenAI attribute names. New: sampling, redaction, and an export loop inside the package | pi's type-level schema machinery, SQL store, the OpenTelemetry API bridge, protobuf |
| **mcp** | Client: pi's, ported to fetch, Streamable HTTP only. Server: wraps the official SDK behind `./server` | felix: tool adapter that trusts read-only hints, frames tool output against injection, retries an expired session. stateway: tools disabled until approved, re-approval when a description changes | stdio in core (`McpTransport` stays public for Node users), pi's loopback OAuth callback |
| *protocol* | **No separate package.** Extract the run-event stream as `agent/wire`: versioned frames, an SSE codec, a bounded replay buffer with an explicit `gap` event | n/a | About 95% of felix `protocol`, which is product REST shapes |

## Decisions for you before Phase 2

1. **MCP client: our own implementation or the official SDK.** Your brief allowed
   `@modelcontextprotocol/typescript-sdk`. The audit recommends writing a fetch-only client of about
   1.2k lines and wrapping the SDK only on the server side. The reason is what the SDK pulls in:
   `@modelcontextprotocol/client` 2.4.0 depends on zod, jose, eventsource, eventsource-parser,
   pkce-challenge and cross-spawn, and its dist is about 7 MB. Every agent bundle that calls an
   MCP tool would carry that. The cost of our own client is that we track new protocol revisions
   ourselves. SDK 2.4.0 already speaks the 2026-07-28 revision; pi's client stops at 2025-11-25.
2. **Policy as its own package.** Recommended, because shadow mode, replay and audit have to run
   without an agent loop. The agent exposes only a `beforeTool` hook.
3. **No platform adapters (decided).** tokenfold is plain TypeScript/JavaScript that runs unchanged
   on Node, Deno, Bun, Cloudflare Workers and browsers. No package ships an adapter for a specific
   platform or runtime: not Cloudflare (DO, R2, Workflows, Worker Loader, Sandbox, Workers AI) and
   not a Node-only entry (`node:child_process` shell). Storage, exec, durable steps and script
   engines stay ports with in-memory reference versions; apps write their own adapters.
4. **Shared internal helpers** (sha256, canonical JSON, glob matching, a concurrency pool). They
   could be a private `@tokenfold/internal` package or a copy in each package. Recommended: a small
   published `util` package, so no package reaches into another's internals.
5. **Bundled model catalog.** Recommended: none. Apps supply `ModelInfo`, which covers pricing and
   limits. An optional catalog could come later as data in its own package.

## Target runtimes

Node 22+, Deno 2+, Bun 1.2+, Cloudflare Workers and current browsers, all from the same source.
Only web-standard globals are used (`fetch`, `Request`/`Response`, streams, `crypto.subtle`,
`TextEncoder`/`TextDecoder`, `AbortSignal`, `structuredClone`). Tests should run on Node, Deno and
Bun at minimum. Mentions of Workers in sections 1–4 mean one of these runtimes, never a target
that gets special code.

## Proposed package list (input to Phase 2)

`ai`, `schema`, `agent` (with the `/wire` subpath), `harness`, `runtime`, `skills`, `evals`,
`policy`, `telemetry` (`/otlp`, `/genai`, `/testing`), `mcp` (`/oauth`, `/server`),
`quickjs` (opt-in, depends on `quickjs-wasi`; WASI-based, so runtime-neutral), and possibly `util`.

---

The four detailed reports follow, one per concern group: per-repo findings with file:line
references, comparison tables, and the API sketches.


## 1. Audit: `ai` and `schema` concerns (pi / felix / stateway)


Paths abbreviated: `pi/ai` = /Users/blake/Downloads/pi-main-latest/packages/ai/src, `pi/schema` = .../packages/schema/src,
`felix/ai` = /Users/blake/Projects/v2/felix/packages/ai/src, `sw` = /Users/blake/Projects/v2/stateway/packages/harness/src/stateway_harness.

---

#### Concern 1: ai (provider-neutral model calls)

##### pi (`@earendil-works/pi-ai`, ~34k lines)

**Public shape**
- Content-block message model: `TextContent | ThinkingContent | ImageContent | ToolCall` blocks (pi/ai/types.ts:433-468);
  `Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage` (types.ts:572-670). `AssistantMessage`
  carries `api`, `provider`, `model`, `usage`, `stopReason`, `errorMessage`, `diagnostics`, `deferred`, `durationMs`.
- `StopReason = "pending"|"stop"|"length"|"toolUse"|"error"|"aborted"|"deferred"` (types.ts:500). Errors are *values*:
  a failed call yields an `AssistantMessage` with `stopReason:"error"`, not a throw.
- Streaming: 12-variant `AssistantMessageEvent` (`start`, `text_start/delta/end`, `thinking_*`, `toolcall_*`, `done`, `error`),
  every event carries the shared mutable `partial` message (types.ts:839-856). `EventStream<T,R>` push-queue with `.result()`
  promise (utils/event-stream.ts:27-104); `AssistantMessageEventStream` adds timing (event-stream.ts:112-135).
- `Usage {input, output, cacheRead, cacheWrite, cacheWrite1h?, reasoning?, totalTokens, cost{...}}` (types.ts:470-498) -
  cost is embedded in usage, computed by `calculateCost(model, usage)` (models.ts:1289) with tiered pricing.
- `Model<TApi>` catalog entry: id, api, provider, baseUrl, input modalities, cost, contextWindow, maxTokens, reasoning,
  thinkingLevelMap, per-API conditional `compat` type (types.ts:858-905). Plus `ImageModel`, `ClassifierModel`.
- `Provider` (models.ts:158-255): auth, `getModels()`, `refreshModels()`, `stream()`, `streamSimple()`, deferred fetch/cancel,
  `generateImages()`, `classify()`. `Models` registry (models.ts:266+) with auth resolution; `createModels()` (models.ts:1059).
- `StreamOptions` (types.ts:164-283): signal, apiKey, fetch, env, headers, `onPayload`, `onResponse`, timeoutMs, maxRetries,
  transport (`sse|websocket`), cacheRetention, sessionId, samplingParams, telemetry span.
- Retry: `retryAssistantCall(produce, policy, signal, callbacks)` + regex classifier `isRetryableAssistantError`
  (utils/retry.ts:254-320) - string-matching on `errorMessage`.
- Catalog: 43 generated `providers/*.models.ts` wrappers over build-time `data/*.json` (not in the source tree), aggregated in
  `models.generated.ts`. Large, churny, generated from `catalog/`.

**Good**: richest event model (block-indexed start/delta/end is ideal for UIs); errors-as-values means a stream never
throws mid-render; deferred/batch handles; tiered cost; `onPayload` hook; `fetch` injection; `faux` test provider
(providers/faux.ts); thinking-level clamping per model; lazy-loaded adapters keep the core import side-effect free.

**Tangled/duplicated**: OAuth (8 vendor flows), env-var key lookup, telemetry, images, classifiers, session resources,
websocket transports and a legacy `compat` global registry all live in the same package. `Model` type is a union of
per-API `compat` conditionals - adding a provider edits core types. `partial` shared-mutable message on every event is
a footgun (consumers must not retain it). Retry classification by regex over prose. Two parallel APIs (`stream` vs
`streamSimple`, `Context` vs `TranscriptContext`).

**Deps**: `@anthropic-ai/sdk`, `openai`, `@google/genai`, `@aws-sdk/client-bedrock-runtime` + credential-provider +
`@smithy/node-http-handler` (wire protocols, SigV4), `http(s)-proxy-agent` (Node proxies), `partial-json` (streaming tool
args, utils/json-parse.ts:1), `pi-schema`, `pi-telemetry`. Vendor SDKs disqualify it as a base for Workers/browser.

##### felix (`@felix/ai`, ~8.6k lines, zero deps)

**Public shape** (felix/ai/index.ts, types.ts)
- One interface: `Model { stream(request: ModelRequest): AsyncIterable<ModelEvent>; vision? }` (types.ts:160-169).
  Providers are factories returning `Model` (`anthropicModel(options)` providers/anthropic.ts:373) - no registry.
- Flat message model: `user {text, images?}`, `assistant {text, calls, reasoning?, replay?, stopReason?, model?, stopped?, ...}`,
  `tool {callId, text, error, images?}` (types.ts:61-111). System prompt is a request field, not a message.
- `ProviderReplay {provider, data}` (types.ts:55) - opaque per-provider data to resend a reply verbatim; reasoning/replay
  only sent back to the same model (`forModel`, messages.ts:110). Clean answer to signature/thinking replay.
- `ModelEvent` = `text | reasoning | call_delta | usage | complete` (types.ts:129-143). Deltas are presentation-only;
  `complete` carries the authoritative message.
- `ModelRequest {system, messages, tools, signal (required), cacheKey?, cache?, reasoning?, maxOutputTokens?, labels?}`
  (types.ts:144-159). `ReasoningLevel` = off..max (types.ts:31).
- `ToolDeclaration {name, description, parameters: Json, strict?: 'prefer'|'require', grammar?}` (types.ts:112-127);
  `ToolCall {id, name, arguments, argumentsError?}` (types.ts:3-12).
- `completeModel(model, request, onText, ...)` drains + validates the stream (complete.ts:9-61).
- `TokenUsage {inputTokens, outputTokens, cachedInputTokens?, cacheWriteInputTokens?, longCacheWriteInputTokens?}`
  (usage.ts:2-14) - cost kept separate: `ModelInfo`/`ModelPricing` supplied by config (model-info.ts:9-80),
  `usageCost(usage, pricing)` (model-info.ts:151). "Felix does not ship a catalog."
- Errors thrown: `ProviderError{retryable,status,retryAfterMs}`, `ContextOverflowError`, `SpendLimitError`,
  `ProviderResponseError` (errors.ts:7-70), `retryAfter(headers)` (errors.ts:105), `httpError` (errors.ts:122).
  Retry *policy* lives in the caller (felix/packages/agent/src/run.ts); adapters only classify.
- Transport: hand-written SSE (transport/sse.ts, 4 MiB frame bound, CRLF/UTF-8 safe), AWS event-stream with CRC32
  (transport/event-stream.ts), SigV4 (transport/aws-sigv4.ts), GCP auth (transport/gcp-auth.ts), stall watchdog
  `firstByteMs/idleMs` via `AbortSignal.any` (transport/stall.ts:12-40).
- Adapters: anthropic, openai-responses, openai-compatible (+ shared `chat-completions.ts` wire format), google, mistral,
  bedrock, workers-ai (binding via an injected `run` function, providers/workers-ai.ts:114), plus images/transcription/classifier.
- felix/protocol reuses only `Json`, `Message`, `parseMessage`, `TokenUsage`, `ReasoningLevel` (protocol/src/chat.ts:2-10,
  threads.ts:2) - i.e. the message model doubles as the persisted transcript format, validated by `parseMessage`.

**Good**: zero deps, web-standard only, every option validated at construction, every read bounded, abort is a required
signal, stall timeouts, typed retryable errors with `retryAfterMs`, `fetch` injectable, platform bindings described by
method (edgetime convention). Small surface. Tests per adapter.

**Tangled**: app-specific features in the core (`batchId`, `endRun/stopRun`, `cache-warming`, `labels`, spend-limit codes,
Anthropic message-threads beta); `completeModel` uses positional callbacks; flat `text`/`images` loses interleaving order
(text-image-text) and multi-part tool results; no `toolChoice`, no temperature/sampling knobs; no image URL parts.

##### stateway (Python harness, design reference only)
- `ModelProvider` Protocol: `stream(request) -> AsyncIterator[ModelEvent]` (sw/providers.py:31-34), `complete()` drains it.
- Minimal events: `TextDelta | ResponseEnd{message, usage, finish_reason}` (sw/messages.py:87-100); messages are frozen
  pydantic models with `extra="forbid"` and bounded ids.
- OpenAI-compatible adapter retries **only before the first event is read** (sw/openai_compatible.py:73-77, 115-146), so a
  retry never duplicates output already shown. Error messages never include credentials or bodies (providers.py:23).
- `RecordedProvider` replays a versioned `stateway.recording.v1` fixture and asserts offered tools (providers.py:48-107).
- Deps: httpx, pydantic. Takeaways: pre-first-byte retry rule, record/replay test provider, no-secrets-in-errors.

##### Comparison

| Dimension | pi | felix | stateway |
|---|---|---|---|
| Message model | Content-block arrays, system as message | Flat text+images+calls, system on request, opaque `replay` | Flat strings, system as message |
| Streaming | 12 block-indexed events + shared `partial`; push queue class | 5 events, async generator, `complete` authoritative | 2 events, async iterator |
| Tool calls | `ToolCall` block, partial-JSON parse, `argumentsError` | `calls[]`, `call_delta` fragments, `argumentsError`, strict/grammar | `tool_calls`, `_unparsed` fallback |
| Usage | In/out/cache r/w/1h/reasoning + embedded cost | Tokens only; cost via config `ModelPricing` + tiers | in/out only |
| Model catalog | Generated 43-provider catalog + registry + auth | None; `ModelInfo` from config with JSON schema | None |
| Errors | Values (`stopReason:"error"`), regex retry classifier | Typed throws, `retryable`, `retryAfterMs`, overflow | `ProviderError(status)` |
| Retry | `retryAssistantCall` policy helper | Caller-owned; stall watchdog in adapter | In adapter, pre-first-event only |
| Abort | Optional `signal` in options | Required `signal`, checked between awaits | None (task cancel) |
| Deps | 4 vendor SDKs, AWS, proxies, partial-json | None | httpx, pydantic |
| Portability | Node-first (proxy agents, SDKs) | Workers/Node/Bun/browser | Python |

##### Recommendation: adopt felix as the base

felix already meets the hard constraints (zero deps, fetch-only, Workers-safe, bounded, validated, abortable) and has the
cleanest boundary (`Model.stream(request) -> AsyncIterable<ModelEvent>`). Porting pi off its SDKs would mean rewriting
every adapter anyway.

Take from **pi**:
- Content parts instead of flat `text`/`images` (ordered `text | image | reasoning | tool_call` parts) so mixed content and
  multi-part tool results survive; keep felix's `replay` for provider evidence.
- `text_start/end`-style boundaries are not needed; instead add an `index` to `text`/`reasoning` deltas so UIs can split
  blocks. Keep felix's "complete is authoritative" rule; drop the shared mutable `partial`.
- `reasoningTokens` and `cacheWrite1h` split in usage; tiered pricing (felix has it too); `toolChoice`; `temperature`/`topP`;
  `onPayload` hook; faux/scripted test model; per-model thinking-level clamping as a pure function.
- Catalog **shape** only (id, contextWindow, maxOutput, input modalities, pricing, reasoning) as a typed `ModelInfo`; ship
  it as data the app passes in or an optional separate subpath, never baked into core types.

Take from **stateway**: retry only before the first byte/event (put a `withRetry(model, policy)` wrapper in the package that
honours `retryAfterMs` and never retries after a delta was yielded); record/replay fixture model; no secrets/bodies in errors.

Leave out: OAuth flows, env-var key discovery, model refresh/registry with auth, websocket transports, proxy agents, images/
classifier/transcription (separate packages later), cache-warming, labels, felix `batchId/endRun/stopRun` (agent-loop
concerns), Anthropic threads beta, pi's per-API `compat` conditional types, errors-as-values (throw typed errors; a
`complete()` helper can catch).

##### Proposed API sketch (`@tokenfold/ai`)

```ts
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Part =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }            // base64; URL refs resolved by caller
  | { type: 'reasoning'; text: string; signature?: string; redacted?: string }
  | { type: 'tool_call'; id: string; name: string; arguments: Json; argumentsError?: string };
export type Message =
  | { role: 'user'; content: Part[] }
  | { role: 'assistant'; content: Part[]; stopReason?: StopReason; model?: string; replay?: { provider: string; data: Json } }
  | { role: 'tool'; callId: string; content: Part[]; isError?: boolean };
export type StopReason = 'stop' | 'tool_calls' | 'length' | 'refusal';
export interface ToolSpec { name: string; description: string; parameters: Json; strict?: 'prefer' | 'require' }
export type ReasoningLevel = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelRequest {
  system?: string; messages: readonly Message[]; tools?: readonly ToolSpec[];
  toolChoice?: 'auto' | 'none' | 'required' | { name: string };
  signal: AbortSignal; reasoning?: ReasoningLevel; maxOutputTokens?: number;
  temperature?: number; cacheKey?: string; cache?: false;
}
export interface Usage {
  inputTokens: number; outputTokens: number; cachedInputTokens?: number;
  cacheWriteTokens?: number; cacheWriteLongTokens?: number; reasoningTokens?: number;
}
export type ModelEvent =
  | { type: 'text'; index: number; text: string }
  | { type: 'reasoning'; index: number; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name: string; text: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'done'; message: Extract<Message, { role: 'assistant' }>; usage?: Usage };
export interface Model { readonly id: string; stream(req: ModelRequest): AsyncIterable<ModelEvent> }

export class ProviderError extends Error {
  readonly provider: string; readonly status?: number; readonly retryable: boolean; readonly retryAfterMs?: number;
}
export class ContextOverflowError extends ProviderError {}

export function complete(model: Model, req: ModelRequest, on?: { text?(t: string): void; event?(e: ModelEvent): void }):
  Promise<{ message: Extract<Message, { role: 'assistant' }>; usage?: Usage }>;
export function withRetry(model: Model, policy?: { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number }): Model; // pre-first-event only
export function withTimeouts(model: Model, t: { firstByteMs?: number; idleMs?: number }): Model;

export interface Pricing { input: number; output: number; cachedInput?: number; cacheWrite?: number; cacheWriteLong?: number;
  tiers?: (Omit<Pricing, 'tiers'> & { inputTokensAbove: number })[] }   // USD per 1M tokens
export interface ModelInfo { contextWindow?: number; maxOutputTokens?: number; vision?: boolean; reasoning?: boolean; pricing?: Pricing }
export function cost(usage: Usage, pricing: Pricing): number;
export function parseMessage(value: unknown): Message;           // transcript validation at trust boundaries

// Subpath adapters, each `(opts: { apiKey: string; model: string; baseUrl?: string; fetch?: typeof fetch; ... }) => Model`
// '@tokenfold/ai/anthropic' anthropicModel | '/openai' openaiResponsesModel, chatCompletionsModel | '/google' geminiModel
// '/bedrock' bedrockModel (SigV4 in-package) | '/testing' scriptedModel, recordedModel
// '/sse' sseEvents(body, { maxFrameBytes }) - shared transport.
```

---

#### Concern 2: schema (tool-parameter JSON Schema / validation)

##### pi (`@earendil-works/pi-schema`, ~6k lines, zero runtime deps)
- `compile(schema, options) -> Validator<Static<S>>` (pi/schema/validator.ts:14-30); `Validator.errors()/validate()`
  return `ParseResult {ok, value|errors[{path (JSON Pointer), keyword, message}]}` (types.ts:33-44, validator.ts:32-68).
  `CoercingValidator.coerce()/parse()` fixes `"42"`→42, scalar→array, null→omitted (validator.ts:70-90, coerce.ts).
- Drafts 2020-12 and 7, closure-compiled (no `eval`, CSP-safe), remote `$ref` via `options.schemas`,
  `unresolvedRefs: "throw"|"reject"` (types.ts:12-31), `explain.ts` for human messages.
- Typed builders `obj/str/num/int/arr/opt/union/lit/nullable/recursive/...` returning plain JSON Schema with a phantom
  `Static<T>` (builders.ts:11-240); `TypeBoxStatic` reads TypeBox types without importing it (typebox-static.ts).
- Formats subpath `./formats` vendored from TypeBox (incl. IDNA/punycode) - the bulk of the 6k lines.
- pi/ai uses it in `validateToolArguments` with a `WeakMap` validator cache and coercion (pi/ai/utils/validation.ts:1-60).
- Good: complete, standards-faithful, typed builders. Heavy: coercion and full formats are optional extras; the builders
  plus `bigint`/`bytes` kinds go beyond JSON.

##### felix (`felix/ai/schema.ts` 496 lines + `strict-schema.ts` 236 + `formats.ts` 91)
- `compileArguments(schema) -> { parse(input): Json }` throws one error listing up to 20 problems (schema.ts:480-496).
- Refuses unknown keywords at compile time so a schema can never be silently unchecked (schema.ts:1-12, 28-76); local
  `$ref` only; no coercion by design.
- `strictSchema(params)` rewrites a schema into provider strict-mode form (all required, optional→nullable,
  `additionalProperties:false`) and `stripOptionalNulls` reverses it on the way back (strict-schema.ts:184-226).
  This is the piece pi lacks and every strict-tools provider needs.
- `modelInfoSchema` validates config with the same compiler (model-info.ts:85,124) - dogfooded.

##### edgetime convention (packages/http/src/validate.ts:1-98)
- Defines the Standard Schema v1 interface locally (validate.ts:8-26) and accepts *any* conforming validator; caps issues
  (100) and clips paths/messages. No validator is shipped; zero deps preserved by structural typing.

##### Comparison

| Dimension | pi-schema | felix schema | edgetime |
|---|---|---|---|
| Scope | Full validator + builders + formats + coercion | Tool-argument validator + strict rewrite | Adapter interface only |
| Drafts / $ref | 2020-12 + 7, remote refs | 2020-12 (+draft-7 forms), local refs | n/a |
| Errors | Structured `{path, keyword, message}[]` | Single thrown string | Standard Schema issues, capped |
| Unknown keywords | Ignored (spec) | Refused at compile | n/a |
| Typing | `Static<S>` from builders/TypeBox | `Json` | `InferOutput<S>` |
| Strict-mode rewrite | No | Yes | No |
| Size | ~6k | ~800 | ~100 |

##### Recommendation: adopt pi-schema's compiler core as the base, slimmed

Tool schemas come from MCP servers and third parties, so draft-7 support, remote refs and structured errors matter; pi's
compiler is the most complete zero-dep option and is already CSP-safe. Keep its `compile`, `ValidationError` shape and
the typed builders (`obj/str/num/arr/opt/union/lit/nullable`). Move formats to an opt-in subpath (already is) and keep
coercion opt-in. Drop `bigint`/`bytes` builders (not JSON). Add from **felix**: `strictSchema`/`stripOptionalNulls`, and a
compile-time `unknownKeywords: 'ignore'|'reject'` option (default reject for schemas we author, ignore for MCP inputs).
Add from **edgetime**: implement the Standard Schema v1 `~standard` property on `Validator`, so the same validator plugs
into `@edgetime/http` `validate()` and any other consumer, and `@tokenfold/ai` tool specs can accept any Standard Schema
that can also emit JSON Schema. Keep `@tokenfold/schema` a separate package that `ai` does not depend on (ai carries
`parameters: Json`); the agent layer joins them.

##### Proposed API sketch (`@tokenfold/schema`)

```ts
export type JsonSchema = boolean | { readonly [keyword: string]: unknown };
export interface ValidationError { path: string /* JSON Pointer */; keyword: string; message: string }
export type Result<T> = { ok: true; value: T } | { ok: false; errors: ValidationError[] };
export interface CompileOptions {
  draft?: '2020-12' | '7';
  formats?: Readonly<Record<string, (s: string) => boolean>>;   // from '@tokenfold/schema/formats'
  schemas?: Readonly<Record<string, JsonSchema>>;               // remote $ref documents by URI
  unknownKeywords?: 'ignore' | 'reject';
  unresolvedRefs?: 'throw' | 'reject';
  coerce?: boolean;                                             // "42"->42, x->[x], null->omitted
  maxErrors?: number;                                           // default 20
}
export interface Validator<T> {
  readonly schema: JsonSchema;
  validate(value: unknown): Result<T>;
  readonly '~standard': { version: 1; vendor: 'tokenfold'; validate(v: unknown): { value: T } | { issues: { message: string; path: string[] }[] } };
}
export function compile<S extends JsonSchema>(schema: S, options?: CompileOptions): Validator<Static<S>>;

// Typed builders that return plain JSON Schema
export type Schema<T> = { readonly [k: string]: unknown } & { readonly '~type'?: T };
export type Static<S> = S extends Schema<infer T> ? T : unknown;
export function str(o?: { minLength?: number; maxLength?: number; pattern?: string; format?: string; description?: string }): Schema<string>;
export function num(o?: { minimum?: number; maximum?: number; description?: string }): Schema<number>;
export function int(o?: { minimum?: number; maximum?: number; description?: string }): Schema<number>;
export function bool(o?: { description?: string }): Schema<boolean>;
export function lit<const V extends string | number | boolean | null>(v: V): Schema<V>;
export function oneOf<const V extends readonly (string | number)[]>(values: V): Schema<V[number]>;
export function arr<T>(items: Schema<T>, o?: { minItems?: number; maxItems?: number }): Schema<T[]>;
export function obj<const P extends Record<string, Schema<unknown> | Optional<unknown>>>(props: P, o?: { description?: string }): Schema<StaticObject<P>>;
export function opt<T>(s: Schema<T>): Optional<T>;
export function union<const S extends readonly Schema<unknown>[]>(...s: S): Schema<Static<S[number]>>;
export function nullable<T>(s: Schema<T>): Schema<T | null>;

// Provider strict-mode support
export class StrictSchemaError extends Error {}
export function strictSchema(schema: JsonSchema): JsonSchema;            // all-required, optional->nullable, closed objects
export function stripOptionalNulls(value: unknown, original: JsonSchema): unknown;
```

---

## 2. Audit: agent / harness / runtime (pi, felix, stateway) for tokenfold


Paths: pi = `~/Downloads/pi-main-latest/packages`, felix = `~/Projects/v2/felix/packages`,
stateway = `~/Projects/v2/stateway/packages`. Conventions = edgetime AGENTS.md (zero deps,
web-standard only, ports as options described by methods used, validate at creation, guarded
callbacks fail closed, every held thing bounded, named exports, erasable TS).

---------------------------------------------------------------------------------------------
#### 1. agent (the loop)

##### pi `agent` (pi-agent-core, 2.5k)  deps: pi-ai, pi-schema (TypeBox `Static`)
- Two layers: free functions `agentLoop/agentLoopContinue/runAgentLoop` (agent-loop.ts:47-137) and
  a stateful `class Agent` (agent.ts:194) with `prompt/continue/steer/followUp/abort/waitForIdle/
  subscribe/reset` and two `PendingMessageQueue`s (`QueueMode = "all"|"one-at-a-time"`).
- Config hooks (types.ts:193 `AgentLoopConfig`): `convertToLlm`, `transformContext`,
  `prepareRequest`, `prepareNextTurn`, `finishTurn -> {continue|end}`, `getSteeringMessages`,
  `getFollowUpMessages`, `beforeToolCall -> {block, reason, terminate}`,
  `afterToolCall -> {content, details, isError, terminate}`.
- Tool (types.ts:478 `AgentTool`): TypeBox params, `execute(id, params, signal, onUpdate)` returning
  `{content: (text|image)[], details, structuredContent?, terminate?}`, per-tool `executionMode`,
  `replay: "never"|"safe"`, `prepareArguments`.
- Loop (agent-loop.ts:172): inner loop = tool calls + steering; outer = follow-ups. `stopReason
  "length"` fails every call in the message (488) instead of running truncated args — good.
- Parallel (592): `beforeToolCall` runs sequentially in order, executes concurrently via
  unbounded `Promise.all`, results emitted in call order. Batch terminates only if every result asks.
- `declareToolChanges` (342): tool-set deltas are written into the transcript as system messages so
  replay reproduces the exact loadout. Clever, but couples transcript format to the loop.
- Events (types.ts:528): agent/turn/message start/update/end + tool_execution start/update/end.
- Good: hook granularity, steering vs follow-up distinction, truncated-call rule, tool streaming
  updates, ordered parallel results.
- Tangled: provider concerns leak in (`getApiKey`, `transport`, `thinkingBudgets`, `onPayload`,
  `ClientIdentity`/attribution, `proxy.ts` 397 lines of a proxy transport); mutable class state
  (`state.messages` mutated in place); `any` in events; unbounded concurrency; no limits/budgets;
  no persistence boundary (caller must subscribe to `message_end` and save).

##### felix `agent` (1.5k)  deps: @felix/ai (message + `Model` types only)
- One function `runAgent(options: RunOptions): Promise<Message[]>` (run.ts:336). Stateless.
- `RunOptions` (types.ts:189): `model, system, messages, tools, maxTurns, signal, toolExecution,
  stopGraceMs, limits{maxToolCalls,maxInputTokens,maxOutputTokens,deadlineMs,now}, retry,
  fallback, reasoning, cacheKey, finalTurnNote, beforeTool -> void|{block,reason,stop}|{input}
  (rewrite), afterTool -> text|{text,endRun}, steering(signal)->string[], prepareContext,
  recoverContextOverflow, deferredTools, resume, operationScope, checkpoint(msg), emit, observe`.
- `Model` port is `{ stream(req): AsyncIterable<ModelEvent>; vision? }` (ai/src/types.ts:162) — tiny.
- `Tool` (types.ts:46): `ToolDeclaration & { parse(json), execute(input, signal, ctx) -> string,
  sequential?, replaySafe? }`. Validation is a `parse` port, not a schema lib — zero-dep friendly.
- `ToolContext` (types.ts:13): `callId, operationId` (stable idempotency key across resumes),
  `progress(text)` (bounded, latest-wins), `attachImage` (max 8), `setStructuredResult`, `endRun`,
  `stopRun`.
- Durability: every message goes through `checkpoint` before the loop advances; `resume` re-runs
  replay-safe calls a lost run left open. Stop: `settleAfterStop` (run.ts:83) abandons a tool that
  ignores the signal after `stopGraceMs` so Stop always ends the run.
- Events: wire-safe `AgentEvent` (usage/text/reasoning/reasoning_reset/message/tool_start/end)
  separated from local `RunEvent` (turn_start/tool_end/steer/limit/retry/fallback/tool_call_delta/
  tool_progress) (types.ts:130,153). Good split.
- Good: stateless + checkpoint = runs inside a DO/Workflow step; budgets; idempotency keys; rewrite
  gate; deferred tools; overflow recovery hook; everything validated up front (`validateRunOptions`).
- Tangled: 1060-line single function; retry + fallback + image policy live in the loop (model
  concerns); tool result is a string (images/structured via side channel); steering is text-only.

##### stateway `harness/agent.py` (Python, design only)
- `Agent(config, provider, tools: ToolSource, guard: Guard, telemetry).run(prompt, session)`
  (agent.py:157,175). Sequential, max_turns, no streaming to caller.
- `ToolSource` protocol (tools.py:25): `definitions(agent_id)`, `policy_inputs(tool)`,
  `denial(agent_id, tool)` (pre-policy refusal), `call(...)`; `CompositeToolSource` routes by name.
- `Guard.before_tool_call -> GuardVerdict{allowed, decision_id, outcome, reason_code, message,
  policy_ids}` and `after_tool_call` (guard.py:46-70): audit-grade decisions.
- `RecordedProvider` (providers.py:77): replayed model responses with mismatch detection.
- Take: verdict shape for audit, tool-source composition, recorded model for tests.

#### 2. harness (sessions, context, compaction, prompt, approval)

##### felix `harness` (6.8k)  deps: @felix/agent, @felix/ai
- Persistence port `Session { read(); append(msg); readCompaction?(); writeCompaction?() }`
  (session.ts:4) — four methods, app-owned storage. Optional tree extension `EntrySession`
  (entries.ts) with `tree/appendEntry/setLeaf`; entries = message | model_change | label |
  instructions | script_values | signal_wait | signal; unknown kinds kept as `opaque` (forward
  compat). `entryLog(persist)` (entries.ts:415) in-memory tree that persists before advancing.
- `prompt(session, text, opts)` / `resume(session, opts)` (prompt.ts:104): wraps `runAgent`, wires
  `checkpoint -> session.append`, compaction, interrupted-call closing (`closeInterruptedCalls`,
  recovery.ts:66), image-ref resolution.
- Compaction (compaction/*): append-only; a `Compaction{summary, firstKept, tokensBefore, madeAt}`
  record indexes the transcript; never rewrites it. `clearToolResults` before summarising; `retain`
  keeps chosen tool results; `focus`; char/3.5 token estimate. Strong design.
- `createPromptQueue(session, {maxPending, steeringMode})` (prompt-queue.ts:35): bounded queue,
  steering only targets the active prompt.
- System prompt: a string passed in; per-branch `instructions` entries appended (`withInstructions`).
- Also: fork/rewind, supervisor (child agents, supervisor.ts:126), signals/wait_for_signal,
  spill (output > N to store + `read_output` tool), tool_search/deferred tools, codemode tool.
- Tangled: the package also ships app tools (time 685 lines, calculate, memory, plans, suggestions,
  file-search/edits/window, aside). Index exports ~150 symbols. `transcript` package is UI view
  models (approvals rows, emoji, tabular) — app, not primitive.

##### pi `durable` (32k src) + `coding-agent`
- `durable` = durable harness built on `chord` (object runtime: contracts, documents, store, links,
  plugin hot reload, HTTP, React/TUI surfaces — 67k src, peers esbuild/react/ws). Every API takes
  chord's `Context {abortSignal, telemetry, value(key)}`. Exposes `Harness`, tasks with
  checkpoints (`GenerationTask`, `ToolTask`, `CompactionTask`), `ToolPark` (tool parks on sleep/
  signals/child tasks, harness/types.ts:265), a 3.4k-line scheduler, `Storage.commit(batches)`
  with memory/jsonl/sqlite/indexeddb impls, extensions registry with `PromptSection{key, render}`
  and `wrapTool/wrapSection` (types.ts:489-512).
- Ideas worth taking: keyed prompt sections that extensions can wrap; tool park (a tool can suspend
  durably and resume on a signal) — that's what felix's `wait_for_signal` does ad hoc.
- Leave: chord and everything that needs it. It is an application framework, not a primitive.
- `coding-agent`: harness logic lives inside the app (`agent-session.ts` 4.6k, `session-manager.ts`
  2k, compaction 1.1k); composes `new Agent({streamFn, transformContext, ...})` (sdk.ts:403). Shows
  pi never extracted a portable harness except via durable/chord.

##### stateway
- `open_session` binds one declared intent before a run (sessions.py); `on_behalf_of` set by the
  app from its auth, never by the model. `system_prompt` renders untrusted skill text through a
  sanitizer that flattens interpolations to one bounded line (prompting.py:28) — take this.

#### 3. runtime (env, sandbox, code mode, durable steps)

- pi `durable/src/env/index.ts`: `ExecutionEnv = FileSystem & Shell` (212, 362, 377). FileSystem is
  ~30 methods (readers, watchers, temp files, line scans) returning `Result<T, FileError>`; Shell
  `exec(cmd|argv, {cwd, env, timeout, onOutput, spill, window}, ctx)`. Thorough but too big; tied
  to chord `Context`. pi `env` = SSH daemon + `RemoteExecutionEnv` (Node-only, app territory).
- pi `codemode` (3k, dep quickjs-wasi): `CodemodeSandboxBase.execute(code, {signal, timeoutMs,
  store}) -> CodemodeResult{ok, value|error{kind}, output[], calls[], storeWrites}`; deterministic
  run (`seed`, `startedAt`, `seq`, `deliver(...)`) so a script can be replayed durably; Inline,
  Remote (DO-hosted isolate) and Cloudflare entry (cloudflare.ts) sandboxes; `renderDeclarations`
  emits TS signatures from JSON Schema. Best sandbox engine of the set.
- felix codemode: `ScriptEngine { run(script, host, {deadline, signal}); timeoutSeconds }`
  (harness/codemode.ts:181) + `ScriptHost` (call/text/log/image/store) + `codemodeTool(opts)` that
  re-gates every nested call through the run's `beforeTool` (codemode.ts:229), max 4 in flight, 200
  calls, 40k output. Engine-agnostic: QuickJS (`@felix/quickjs`, 300 lines) or a Dynamic Worker.
  Best *port* of the set.
- felix `workspace`: `WorkspaceFs` (fs.ts:28) — 14 async methods, string paths, optimistic
  `expected` writes, never-overwrite renames, bounded `tree(limit)`. Right size for agents.
- felix `workflows`: `DurableStep { do(name, opts, fn); sleepUntil(name, at); waitForEvent(name,
  {type, timeout}) }` (interpreter.ts:88) — structural subset of CF Workflows `WorkflowStep`.
  `runDefinition` (241) is a DAG interpreter with approvals/child runs — app territory.
- stateway: no runtime layer (service is FastAPI app + storage).

#### Comparison

| Aspect | pi | felix | stateway |
|---|---|---|---|
| Loop shape | stateful class + loop fn | stateless `runAgent()` | class, sequential |
| Model port | `StreamFn(model, ctx, opts)` + provider opts | `{stream(req)}` | `ModelProvider.stream` |
| Tool schema | TypeBox | `parse(json)` port | JSON schema + arg check |
| Tool result | content[] + details + structured | string + ctx side channels | string + verdict |
| Parallel | per-tool mode, unbounded | batch mode, `sequential` flag, unbounded | none |
| Gate | before/after; block/terminate | before/after; block/stop/rewrite | Guard verdict w/ ids |
| Cancellation | AbortSignal | signal + `stopGraceMs` abandon | none |
| Steering | steer + followUp queues | `steering()` poll; queue in harness | none |
| Budgets | none | calls/tokens/deadline/maxTurns | max_turns |
| Durability | none (durable pkg via chord) | `checkpoint` + `resume` + `operationId` | none |
| Persistence port | none / chord Storage | `Session` 4 methods (+ tree) | none |
| Compaction | in app (coding-agent) | append-only record, clear-then-summarise | none |
| System prompt | sections + wraps (durable) | string + branch instructions | sanitised template |
| Env/exec | huge FileSystem+Shell | `WorkspaceFs`, no exec | none |
| Code mode | deterministic QuickJS sandboxes | `ScriptEngine` port + gated tool | none |
| Deps | pi-ai, schema, chord | felix/ai | pydantic etc |

#### Recommendation

**Base: felix for all three.** Its shapes already follow the edgetime conventions (ports by
method, validated options, bounds, stateless, checkpoint-based durability) and fit Workers.

**agent** — base felix `runAgent`. Take from pi: tool results as `content[]` (text|image) +
`structured?` instead of string+side channels; `tool_update`/progress streaming; truncated-`length`
rule; `finishTurn`-style decision folded into `afterTurn`; steering vs follow-up both supported
(follow-up = harness concern: queue next prompt). Take from stateway: gate decision carries
`{decisionId?, reasonCode, policyIds?}` so audit logs can cite it. Add `maxConcurrency` (default 8)
for parallel batches. Leave out: retry/fallback/image resolution (move to the model primitive as
wrappers `withRetry(model)`, `withFallback(model, other)`; they only need "has anything streamed");
provider auth/transport/attribution (pi); `declareToolChanges` (harness can do it via
`prepareContext`); the stateful `Agent` class (harness owns state). Gate throws = run stops (fail
closed), afterTool throw = stops; observer/emit failure policy explicit.

**Boundary:** agent = one run of `(model, system, messages, tools, hooks) -> new messages`, with
every message passed to `checkpoint` before advancing, plus `resume` of replay-safe calls. It holds
no transcript, does no compaction, builds no prompt, knows no storage. Harness = everything that
needs memory across runs: `SessionStore` port, prompt queue (steer + follow-up), compaction
(supplied to the agent through `prepareContext`/`recoverContextOverflow`), system prompt sections,
interrupted-call recovery, approval policy (adapted into `beforeTool`), branching.

**harness** — base felix `Session` + compaction + prompt queue + recovery. Take from pi durable:
`PromptSection {key, render}` list so system prompt assembly is composable (stable order → cache
friendly), plus `ToolPark`-like "suspend for signal" as a harness-level result (replaces ad hoc
wait_for_signal). Take from stateway: sanitised interpolation for untrusted prompt text; app-set
`onBehalfOf` on the session, passed to the policy. Approval = `ToolPolicy` port returning
allow | deny{reason} | ask{prompt} | rewrite; `ask` parks the run (checkpointed) and is resumed
with a decision — works in a DO (await) or a Workflow (`waitForEvent`). Leave out: memory, plans,
time, calculate, suggestions, file tools, supervisor (ship later as separate tool packages);
transcript view models; entry tree branching (keep `fork` as optional helper over the store);
chord and the pi durable scheduler.

**runtime** — a small set of ports + in-memory reference impls; not an execution framework.
- `Workspace` (fs): felix `WorkspaceFs` trimmed to read/readBytes/write(expected)/list/stat/
  remove/rename/tree(limit). Bounded reads (`maxBytes`).
- `Shell` (exec): pi's `exec(argv|string, {cwd, env, timeoutMs, maxOutputBytes, onOutput})` minus
  spill/window; returns `{exitCode, output, truncated}`. Optional port only — not every runtime
  can exec, so no implementation ships; apps supply one.
- `ScriptEngine` (code mode): felix port; `codemodeTool()` lives in runtime core (zero-dep) and
  re-gates nested calls through the same `beforeTool`. Engines: QuickJS in a separate opt-in package (the one allowed
  dependency, quickjs-wasi), borrowing pi's deterministic seed/clock for replay.
- `DurableStep`: felix's `do/sleepUntil/waitForEvent`, a minimal shape any durable-execution
  engine can satisfy; `memoryStep()` as the reference. Plus `durableTurn(step, ...)` helper that runs
  each agent turn as a named step (names derived from turn index, never time). KV is not a runtime
  port — the `SessionStore` (harness) and app-owned storage cover it; don't invent a generic KV.
- Belongs in apps: workflow DAG interpreter, SSH/remote env daemon, IndexedDB/mounted-folder
  stores, chord, and every platform adapter (Cloudflare, Node, Deno, Bun): tokenfold ships none.

#### Proposed API sketches

```ts
// @tokenfold/agent  (depends only on the model/message contract package)
export interface ToolContext {
  callId: string; operationId: string;            // stable across resume → idempotency key
  progress(text: string): void;                    // bounded, latest-wins, presentation only
  endRun(): void;
}
export type ToolContent = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string };
export interface ToolResult { content: ToolContent[]; structured?: Json; isError?: boolean }
export interface Tool {
  name: string; description: string; inputSchema: JsonSchema;
  parse(input: Json): Json;                         // throw = model-visible validation error
  execute(input: Json, signal: AbortSignal, ctx: ToolContext): Promise<ToolResult | string>;
  sequential?: boolean; replaySafe?: boolean;
}
export interface ToolCallInfo { callId: string; name: string; input: Json }
export type GateDecision =
  | void | { block: true; reason: string; reasonCode?: string; decisionId?: string; stop?: true }
  | { input: Json; decisionId?: string };
export interface RunLimits { maxTurns: number; maxToolCalls?: number; maxInputTokens?: number;
  maxOutputTokens?: number; deadlineMs?: number; maxConcurrency?: number; now?(): number }
export type AgentEvent =
  | { type: 'text' | 'reasoning'; text: string } | { type: 'reasoning_reset' }
  | { type: 'message'; message: Message } | { type: 'usage'; usage: TokenUsage; turn: number }
  | { type: 'tool_start'; callId: string; name: string }
  | { type: 'tool_progress'; callId: string; text: string }
  | { type: 'tool_end'; callId: string; isError: boolean; blocked: boolean; durationMs: number }
  | { type: 'turn_start' | 'turn_end'; turn: number }
  | { type: 'end'; reason: 'complete' | 'limit' | 'stopped' | 'ended_by_tool'; limit?: string };
export interface RunOptions {
  model: Model; system: string; messages: readonly Message[]; tools: readonly Tool[];
  limits: RunLimits; signal: AbortSignal;
  toolExecution?: 'sequential' | 'parallel'; stopGraceMs?: number;
  resume?: readonly ToolCall[]; operationScope?: string;
  checkpoint(message: Message): Promise<void>;     // awaited before the loop advances
  emit?(event: AgentEvent): void | Promise<void>;  // guarded: a throw cannot change the outcome
  beforeTool?(call: ToolCallInfo, signal: AbortSignal): Promise<GateDecision>; // throw = stop (closed)
  afterTool?(call: ToolCallInfo, result: ToolResult, signal: AbortSignal): Promise<ToolResult | void>;
  steering?(signal: AbortSignal): Promise<readonly Message[]>;
  prepareContext?(messages: readonly Message[], signal: AbortSignal): Promise<readonly Message[]>;
  recoverContextOverflow?(messages: readonly Message[], signal: AbortSignal): Promise<boolean>;
  deferredTools?(messages: readonly Message[]): ReadonlySet<string>;
  finalTurnNote?: string;
}
export function runAgent(options: RunOptions): Promise<Message[]>;
export function validateRunOptions(options: RunOptions): void;
export function findUnresolvedCalls(messages: readonly Message[]): ToolCall[];
```

```ts
// @tokenfold/harness
export interface SessionStore {                     // app-owned; DO SQLite / D1 / memory
  read(): Promise<readonly Message[]>;
  append(message: Message): Promise<void>;
  readCompaction?(): Promise<unknown>; writeCompaction?(c: Compaction): Promise<void>;
}
export function memorySession(init?: readonly Message[], limits?: { maxMessages: number }): SessionStore;
export interface Compaction { summary: string; firstKept: number; tokensBefore: number; madeAt: number }
export interface CompactionOptions { contextWindow: number; reserveTokens?: number;
  keepRecentTokens?: number; model?: Model; clearToolResults?: false | { minChars?: number };
  retain?(call: ToolCallInfo, result: Message): boolean; focus?: string }
export function compact(session: SessionStore, opts: CompactionOptions, signal: AbortSignal): Promise<CompactionOutcome>;
export function estimateTokens(messages: readonly Message[]): number;

export interface PromptSection { key: string; render(ctx: PromptContext): string | undefined | Promise<string | undefined> }
export function buildSystemPrompt(sections: readonly PromptSection[], ctx: PromptContext): Promise<string>;
export function safeText(strings: TemplateStringsArray, ...values: unknown[]): string; // 1 bounded line per value

export type PolicyDecision =
  | { allow: true; decisionId?: string } | { allow: false; reason: string; reasonCode?: string; decisionId?: string }
  | { ask: { prompt: string; payload?: Json } } | { rewrite: Json; decisionId?: string };
export interface ToolPolicy { decide(call: ToolCallInfo, who: Principal, signal: AbortSignal): Promise<PolicyDecision> }
export interface Principal { onBehalfOf?: string; tenant?: string }   // set by app auth, never model

export interface PromptOptions extends Omit<RunOptions, 'messages' | 'checkpoint' | 'system' | 'beforeTool'> {
  system: string | readonly PromptSection[]; policy?: ToolPolicy; principal?: Principal;
  compaction?: CompactionOptions; closeInterrupted?: boolean; replayInterrupted?: boolean;
  approvals?(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer>; // resolves `ask`
}
export function prompt(session: SessionStore, input: Message | string, o: PromptOptions): Promise<Message[]>;
export function resume(session: SessionStore, o: PromptOptions): Promise<Message[]>;
export function createPromptQueue(session: SessionStore, o?: { maxPending?: number;
  steeringMode?: 'one-at-a-time' | 'all' }): {
  submit(text: string, o: PromptOptions): Promise<Message[]>; steer(text: string): Promise<void>;
  followUp(text: string, o: PromptOptions): Promise<Message[]>; stop(): void; close(): void };
```

```ts
// @tokenfold/runtime  (ports + in-memory impls only; QuickJS engine is a separate package)
export interface Workspace {
  read(path: string, o?: { maxBytes?: number }): Promise<string>;
  readBytes(path: string, o?: { maxBytes?: number }): Promise<Uint8Array>;
  write(path: string, content: string | Uint8Array, o?: { expected?: string | null }): Promise<void>;
  list(path: string, o?: { limit?: number }): Promise<{ path: string; type: 'file' | 'dir' }[]>;
  stat(path: string): Promise<'file' | 'dir' | null>;
  remove(path: string): Promise<void>; rename(from: string, to: string): Promise<void>;
}
export function memoryWorkspace(limits: { maxFiles: number; maxBytes: number }): Workspace;
export function workspaceTools(ws: Workspace, o?: { readOnly?: boolean }): Tool[];

export interface Shell {
  exec(command: string | readonly string[], o: { cwd?: string; env?: Record<string, string>;
    timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal;
    onOutput?(chunk: string, stream: 'stdout' | 'stderr'): void }):
    Promise<{ exitCode: number; output: string; truncated: boolean }>;
}
export function shellTool(shell: Shell, o?: { timeoutMs?: number }): Tool;

export interface ScriptHost { call(tool: string, args: Json): Promise<Json>; text(v: unknown): void;
  log(v: readonly unknown[]): void; store?: { get(k: string): Json | undefined; set(k: string, v: Json): void } }
export interface ScriptEngine {
  run(script: string, host: ScriptHost, limits: { deadline: number; signal: AbortSignal }): Promise<unknown>;
  readonly timeoutSeconds: { default: number; max: number };
}
export function codemodeTool(o: { engine: ScriptEngine; tools: () => readonly Tool[];
  beforeTool?: RunOptions['beforeTool']; maxCalls?: number; maxParallel?: number; maxOutputChars?: number }): Tool;

export interface DurableStep {                       // CF Workflows' WorkflowStep satisfies this
  do<T>(name: string, o: StepOptions, fn: (ctx: { attempt: number }) => Promise<T>): Promise<T>;
  sleepUntil(name: string, at: number): Promise<void>;
  waitForEvent<T>(name: string, o: { type: string; timeout: number }): Promise<{ payload: T }>;
}
export function memoryStep(): DurableStep & { send(type: string, payload: unknown): void };
export class TransientStepError extends Error { constructor(msg: string, retryAfterMs?: number) }
```

---

## 3. Audit: skills, evals, policy → tokenfold primitives


Scope: pi (TS), felix (TS), stateway (Python). Read-only. Target: zero-dep TS on web-standard APIs,
edgetime conventions (validate at creation, callbacks fail closed, every read bounded, `.ts`
imports, erasable TS only, named exports, ports described by the methods they use).

---

#### 1. Skills

##### pi — `packages/coding-agent/src/core/skills.ts` (505 lines) + `utils/frontmatter.ts`
- API: `Skill {name, description, filePath, baseDir, sourceInfo, disableModelInvocation}` (skills.ts:73),
  `loadSkillsFromDir` (:168), `loadSkills({cwd, agentDir, skillPaths, includeDefaults})` (:414),
  `formatSkillsForPrompt(skills, fileReadTool)` (:358) emits `<available_skills>` XML (name, description,
  location). Activation: `/skill:name args` expands to a `<skill name location>` block
  (agent-session.ts:2314, parser :191).
- Good: discovery rules (SKILL.md dir = skill root, stop recursing; `.md` at root allowed), name
  collisions reported as diagnostics with winner/loser (:438), symlink dedupe by real path,
  diagnostics instead of throws, `disable-model-invocation` = manual-only skill, XML escaping.
- Tangled: sync `node:fs` throughout; `.gitignore` handling pulls `ignore` dep; `yaml` dep for
  frontmatter (frontmatter.ts:1); prompt text hard-codes tool names ("read"/"bash").
- Deps: `yaml`, `ignore`, node fs/path.

##### felix — `packages/skills/src` (326 lines; pure, no FS)
- API: `parseFrontmatter(text): Frontmatter | undefined` (format.ts:34) narrowed to
  `string | boolean | string[] | {[k]: string}` (:12); `skillBody` (:71); `validateSkill(fields, dir)`
  normalizes bad names with `renamedFrom` (:89); `bundleLimits` 256 KiB / 200 files / 8 MiB (:103);
  `bundlePathProblem` allow-lists `scripts|references|assets|evals` (:112); `checkBundle(files)` (:130);
  `composeSkill` (:167); `withArguments` / `splitArguments` for `$ARGUMENTS`, `$N` with a 256 KiB
  expansion cap (arguments.ts:56, :8); advisory `reviewChecks` / `qualityScore` (review.ts:12, :50).
- Good: storage-agnostic (bundle = `Record<path, string>`), hostile-input hardening (core schema,
  alias budget, bounded expansion), value model already a tiny YAML subset.
- Tangled: nothing serious; discovery/progressive disclosure live in apps, not here.
- Deps: `yaml` only, and only to parse a subset that felix immediately flattens.

##### stateway — `packages/skills` (661 py lines)
- API: `load_skill(root) -> Skill{name, description, version, body, files: path→sha256, digest}`
  (skill.py:71); `lint_skill` S001-S004 (:119); `build_bundle(entries, out) -> digest` (bundle.py:79);
  `SkillBundle.load(root, expected_digest=, trusted_keys=)` refuses unpinned/unsigned (:134);
  `summaries(allowed)` = tier-1 disclosure (:157); `body(name)` lazily reads and re-checks digest (:167);
  `sign_bundle_digest` / `verify_bundle_signature` Ed25519 over `"stateway.skills.signature.v1\n" + digest`
  (signing.py:36, :56, :72); `promote(skill, tier, approved_by, evidence, policy)` (promotion.py:59).
- Good: content-addressed per-file digests, manifest digest = sha256 of canonical JSON, domain-
  separated signature, key-id lookup (rotation), "pin a digest or trust a key" fail-closed, body
  re-verified at activation time, symlinks rejected, name must equal folder.
- Tangled: promotion record embedded in the manifest (couples skills ↔ evals ↔ approval); tiers
  (`domain|core|always_on`) mix visibility with governance.
- Deps: `cryptography` (Ed25519, PEM), `pydantic`, `pyyaml`.

##### Comparison
| | pi | felix | stateway |
|---|---|---|---|
| Discovery | recursive FS, ignore files, collisions | none (pure) | one folder per call |
| Frontmatter | `yaml`, any shape | `yaml`, narrowed subset | `pyyaml`, any mapping |
| Validation | warn, still load | normalize + `renamedFrom` | hard errors, name = folder |
| Disclosure | XML list → read tool | — | summaries → `body()` on invoke |
| Activation | `/skill:name`, model reads file | `$ARGUMENTS` expansion | `load_skill` tool, policy-gated |
| Bundle limits | none | yes (paths + bytes) | 1 MiB/file, 200 files |
| Integrity/signing | none | none | sha256 manifest + Ed25519 |
| Runtime | Node only | any | Python |

##### Recommendation
- **Base on felix's pure format layer**, add stateway's integrity model, pi's discovery semantics
  and prompt formatting. Storage-agnostic via a `SkillSource` port (`list`, `read`), so R2/KV/
  in-memory/fs all work; ship `memorySource`. FS adapter is the caller's (or a `/node` subpath later).
- **Drop `yaml`. A minimal frontmatter parser suffices**: SKILL.md fields are flat scalars, quoted
  strings, `>`/`|` block scalars, flow/block string lists, one-level `metadata:` map — exactly felix's
  `FrontmatterValue`. ~150 lines; reject anchors, aliases, tags and multi-docs outright (safer than an
  alias budget); unknown constructs yield a diagnostic, not a throw. `composeSkill` writes every string
  as a JSON-escaped double-quoted scalar (valid YAML), so round-trip needs no YAML emitter. Property-test
  it against a fixture corpus of real SKILL.md files.
- **Signing: WebCrypto Ed25519, no jose.** `crypto.subtle` supports Ed25519 on Workers, Node 20+,
  Bun, and current Chrome/Firefox/Safari. Keys as JWK (`{kty:"OKP", crv:"Ed25519"}`) import directly;
  SPKI/PKCS8 also import, so PEM = strip armor + base64. Keep stateway's domain prefix, `keyId` map for
  rotation, and "pin digest or trust key" rule. Canonical JSON: sorted keys, no whitespace, manifest
  restricted to strings/ints/bools so number canonicalization is moot. A JWS form is not needed; if
  interop ever demands one, it belongs in a jose-backed subpath, not core.
- **Activation model:** replace stateway tiers + pi's flag with `activation: "model" | "manual" | "always"`
  (`always` = body injected up front; `manual` = only explicit `/skill:name`; `model` = listed, loaded
  on demand). Expose `activate(name, args)` that re-verifies digest then applies `withArguments`.
  Name the loader action `load_skill` so policy can gate it (stateway's `SKILL_TOOL`).
- **Leave out:** promotion/tiers-as-governance (an app gate over eval evidence; felix keeps the
  same idea in protocol/skill-policy.ts:14), `.gitignore` parsing, review heuristics beyond felix's five
  checks + stateway S001/S002 (merge into one `lintSkill`), pydantic manifests.

##### API sketch — `@tokenfold/skills`
```ts
export type FrontmatterValue = string | boolean | string[] | { readonly [k: string]: string };
export type Frontmatter = Readonly<Record<string, FrontmatterValue>>;
export interface Diagnostic { level: 'error' | 'warning'; code: string; message: string; path?: string }

export function parseSkillMarkdown(text: string): { fields: Frontmatter; body: string; diagnostics: Diagnostic[] };
export function composeSkillMarkdown(fields: { name: string; description: string } & Frontmatter, body: string): string;
export function withArguments(body: string, args: string): string;

export type Activation = 'model' | 'manual' | 'always';
export interface SkillMeta { name: string; description: string; version: string; activation: Activation; fields: Frontmatter }
export interface Skill extends SkillMeta { files: Readonly<Record<string, string>>; digest: string } // path -> "sha256:<hex>"

/** Port: R2, KV, memory or fs. Paths are '/'-separated and relative. */
export interface SkillSource {
  list(prefix: string): AsyncIterable<string>;
  read(path: string): Promise<Uint8Array>;
}
export function memorySource(files: Readonly<Record<string, string | Uint8Array>>): SkillSource;

export const skillLimits: { skillBytes: number; fileBytes: number; files: number; totalBytes: number; descriptionChars: 1024; nameChars: 64 };
export function checkBundlePath(path: string): string | undefined;
export function loadSkill(source: SkillSource, dir: string): Promise<{ skill?: Skill; diagnostics: Diagnostic[] }>;
export function discoverSkills(source: SkillSource, roots: readonly string[]): Promise<{ skills: Skill[]; diagnostics: Diagnostic[] }>; // first root wins collisions
export function lintSkill(skill: Skill, body: string): Diagnostic[];

/** Tier-1 disclosure: XML list of `model` skills; `always` bodies are returned separately. */
export function formatSkillIndex(skills: readonly SkillMeta[], opts?: { loader?: string }): string;

export interface BundleManifest { schema: 'tokenfold.skills.bundle.v1'; skills: readonly (SkillMeta & { digest: string; files: Readonly<Record<string, string>> })[] }
export function buildManifest(skills: readonly Skill[]): Promise<{ manifest: BundleManifest; digest: string }>;
export interface BundleSignature { schema: 'tokenfold.skills.signature.v1'; digest: string; keyId: string; alg: 'Ed25519'; sig: string; signedAt: string }
export function signDigest(digest: string, key: CryptoKey, keyId: string): Promise<BundleSignature>;
export function importKey(jwk: JsonWebKey, use: 'sign' | 'verify'): Promise<CryptoKey>;

export interface BundleTrust { digest?: string; keys?: Readonly<Record<string, CryptoKey>> } // at least one required
export interface SkillBundle {
  readonly digest: string;
  readonly signature?: BundleSignature;
  index(allowed?: readonly string[]): SkillMeta[];
  /** Re-verifies SKILL.md digest, strips frontmatter, applies arguments. Throws on mismatch. */
  activate(name: string, args?: string): Promise<string>;
  readFile(name: string, path: string): Promise<Uint8Array>; // tier 3, digest-checked
}
export function openBundle(source: SkillSource, trust: BundleTrust): Promise<SkillBundle>;
```

---

#### 2. Evals

##### pi — `packages/evals` (1.45k src lines; zero *runtime* deps, but built on `vitest-evals` + Docker)
- API: `createPiCodingAgentHarness(opts)` (harness.ts:~497) adapts a pi session to vitest-evals
  (transcript events, usage, cost); judges are vitest-evals' `StructuredOutputJudge`, `ToolCallJudge`,
  `createJudge` (evals/*.eval.ts). `createTaskPlan(cases, model, runs)` alternates arm order per run
  (plan.ts:41). `summarizeEvalObservations(protocolDigest, expected, observed)` (report.ts:360) pairs
  control/treatment by `(evalSet, caseId, model, runNumber)`, blocks incomplete pairs (:250), withholds
  headline lift when any pair is blocked, flags `no-lift|negative-delta|*-saturated|flaky` (:337),
  sums tokens/cost/time per arm; `schemaVersion: 3` report.
- Good: the most rigorous comparison protocol of the three (planned cohort vs observed, protocol
  digest, no headline on incomplete data, order-bias mitigation).
- Tangled: harness is pi-session-specific; sandboxing via setuid/Docker; vitest JSON as transport.
- Deps: vitest, vitest-evals, Docker, node:*.

##### felix — `protocol/src/evals.ts` (403), `skill-evals.ts` (211), `apps/api/src/evals/judge.ts` (115), `apps/evals` (~1.2k)
- API: declarative `EvalCheck` union: `contains | not_contains | matches | tool_called |
  tool_not_called | max_tool_calls | rubric` (evals.ts:27); `EvalCase {id, prompt, checks}`;
  `EvalCaseResult` with `graded: 'rule' | 'model'`, reply, toolCalls, tokens, duration (:75-92);
  skill ablation `SkillEvalScenario {name, prompt, criteria}` scored 0-100, uplift = with − baseline
  (skill-evals.ts:27). LLM judge with injection-resistant fencing: `unfenceable`/`fence` strip tags
  repeatedly (judge.ts:19, :29), `judgeVerdict`/`judgeScore` fail = FAIL (:75, :98). `compareArms`
  (apps/evals/report.ts:75) is a lighter pi-style lift report.
- Good: JSON-serializable checks (datasets are data), honest `graded` marker, judge prompt hygiene,
  bounds on every field.
- Tangled: wire contract, runner and judge are split across protocol/api/apps; runner sequential.
- Deps: internal `@felix/ai`, `@felix/agent`.

##### stateway — `packages/evals` (337 py lines)
- API: `GoldenCase {id, prompt, intent, expected_tools, allowed_tools, expected_denied, answer_contains,
  mode}` (runner.py:27); `RunCase = (case) -> RunResult` (:50); `run_suite(suite, cases, run, repeat)`
  (:112); `ablate(cases, with_skill, without_skill, judge, repeat)` → win rate, ties = ½ (:188);
  `TrajectoryJudge` deterministic pairwise preference (:152); `to_evidence(skill, suite, ablation)`
  binds results to a skill digest (:233); `grade_trajectory(expected, actual, mode)` LCS/Dice score
  (trajectory.py:49).
- Good: harness-agnostic callback, repeats as first-class, trajectory scoring, `expected_denied`
  (tests policy), evidence bound to exact digest.
- Tangled: `_grade` hard-codes the case schema (no pluggable scorers); sequential; imports harness
  `RunResult` and skills types.
- Deps: pydantic, stateway-harness, stateway-skills.

##### Comparison
| | pi | felix | stateway |
|---|---|---|---|
| Case model | vitest `it()` | JSON `EvalCase` + checks | pydantic `GoldenCase` |
| Scorers | vitest-evals judges | 6 rule checks + rubric | fixed `_grade` + trajectory |
| LLM judge | via vitest-evals | fenced, fail-closed, 0-100 or P/F | pluggable `Judge` (pairwise) |
| Runner | Docker per arm | sequential | sequential, repeats |
| Concurrency | per-container process | none | none |
| A/B / ablation | paired, blocked-pair rules, flags | uplift + `compareArms` | win rate |
| Report | JSON v3 + text | JSON + markdown | pydantic models |
| Regression vs baseline | arms only | arms only | via promotion thresholds |

##### Recommendation
- **Base on stateway's shape** (cases + `run` callback + repeats + ablation + digest-bound evidence),
  **scorers from felix** (JSON-serializable check union, `graded` marker, fenced fail-closed judge via a
  `complete(system, user)` port, so no AI SDK dep), **trajectory scorer from stateway**, **comparison
  rules from pi** (pair by identity, planned vs observed, blocked pairs withhold headline, flags,
  alternating order, protocol digest).
- Add what none has: bounded concurrency (semaphore), per-trial timeout via `AbortSignal.timeout`,
  errors captured per trial (never abort the suite), `onResult` streaming hook for persistence
  (D1/R2/file), and one `compare(baseline, candidate)` that serves both A/B arms and run-over-run
  regression. Add a Wilson 95% interval on pass rates (a few lines) so "flaky" is quantified.
- **Leave out:** Docker/setuid sandboxing and vitest coupling (the runner's caller isolates), dataset
  storage/HTTP wire, model-generated scenarios, skill promotion (app policy over `Evidence`).

##### API sketch — `@tokenfold/evals`
```ts
export interface EvalCase<I = string> { id: string; input: I; checks?: Check[]; meta?: Record<string, string> }
export interface ToolCallRecord { name: string; args?: unknown; error?: boolean; denied?: boolean }
export interface Trial { output: string; toolCalls: ToolCallRecord[]; usage?: { input: number; output: number; costUsd?: number }; ms?: number; ended?: 'complete' | string }

export type Check =
  | { type: 'equals' | 'contains' | 'not_contains'; text: string; ignoreCase?: boolean }
  | { type: 'matches'; pattern: string; flags?: string }
  | { type: 'tool_called' | 'tool_not_called' | 'tool_denied'; tool: string }
  | { type: 'max_tool_calls'; count: number }
  | { type: 'trajectory'; tools: string[]; mode?: 'in_order' | 'exact'; ignore?: string[] }
  | { type: 'rubric'; rubric: string; scale?: 'verdict' | 'score'; threshold?: number };

export interface Score { name: string; score: number /* 0..1 */; passed: boolean; graded: 'rule' | 'model'; detail?: string }
export type Scorer<I = string> = (c: EvalCase<I>, t: Trial, signal: AbortSignal) => Score | Promise<Score>;
export type Complete = (req: { system: string; user: string; signal: AbortSignal }) => Promise<string>;
export function checkScorer<I>(check: Check, opts?: { judge?: Complete }): Scorer<I>;
export function llmJudge(opts: { complete: Complete; rubric: string; scale?: 'verdict' | 'score'; maxChars?: number }): Scorer;
export function gradeTrajectory(expected: readonly string[], actual: readonly string[], mode?: 'in_order' | 'exact'): { score: number; passed: boolean; missing: string[]; unexpected: string[] };

export interface RunOptions<I> {
  suite: string; arm?: string; repeat?: number; concurrency?: number; timeoutMs?: number;
  scorers?: Scorer<I>[]; signal?: AbortSignal; onResult?(r: TrialResult): void | Promise<void>;
}
export interface TrialResult { suite: string; arm: string; caseId: string; trial: number; passed: boolean; scores: Score[]; error?: string; usage?: Trial['usage']; ms: number; toolCalls: number }
export interface SuiteReport { schema: 'tokenfold.evals.report.v1'; suite: string; arm: string; protocolDigest: string; cases: number; trials: number; passRate: number; ci95: [number, number]; results: TrialResult[] }
export function runSuite<I>(cases: readonly EvalCase<I>[], run: (c: EvalCase<I>, signal: AbortSignal) => Promise<Trial>, opts: RunOptions<I>): Promise<SuiteReport>;

export type Flag = 'no-lift' | 'negative' | 'control-saturated' | 'treatment-saturated' | 'flaky' | 'incomplete';
export interface Comparison { cases: { caseId: string; control: number; treatment: number; delta: number; flags: Flag[] }[]; lift: number | null; blocked: string[]; newlyFailing: string[]; newlyPassing: string[]; flags: Flag[] }
/** A/B arms or baseline vs candidate run. Headline lift is null when any pair is blocked. */
export function compare(control: SuiteReport, treatment: SuiteReport): Comparison;
export function ablate<I>(cases: readonly EvalCase<I>[], arms: { without: RunFn<I>; with: RunFn<I> }, opts: RunOptions<I>): Promise<Comparison>; // alternates order per repeat
export interface Evidence { subject: string; digest: string; suite: string; cases: number; passRate: number; lift: number | null }
export function toEvidence(subject: { name: string; digest: string }, report: SuiteReport, ab?: Comparison): Evidence;
export function formatMarkdown(x: SuiteReport | Comparison): string;
type RunFn<I> = (c: EvalCase<I>, signal: AbortSignal) => Promise<Trial>;
```

---

#### 3. Policy

##### stateway — `packages/policy` (2.55k py lines)
- API: `RegistrySnapshot {org, tools: ToolPolicySpec{name, inputs: name→string|path|long}, agents:
  AgentRecord{intents: Intent{actions, approval_required, constraints, delegation}}}` (registry.py:96-180);
  constraints `allowed_prefixes | denied_patterns(*, case-insens.) | max_value | min_value` (:45-85);
  `compile_bundle` → Cedar text + digest (cedar.py:317); `PolicyDecisionPoint.decide(DecisionRequest)
  -> Decision{outcome allow|deny|escalate, reason_code, reasons, policy_ids, bundle_digest, mode}`
  fail-closed on any exception (pdp.py:92); declared-inputs-only + canonical path check (:186, :202);
  `Enforcer.enforce` = revocations → decide → shadow → approval (timeout = deny) → revocation recheck
  → durable record (enforcement.py:117, :143); hash-chained `DecisionLog.append` (decision_log.py:290);
  `replay(records, candidate)` (replay.py:40); `select_intent` with a rule decider (intents.py).
- Good: deny-by-default, forbid-overrides, explainable reason codes + policy ids, privacy by
  construction (log holds only declared inputs; args go to approver only), shadow/replay for safe
  rollout, revocation kill switch, tamper-evident log. This is the enterprise-review core.
- Tangled: Cedar used as a compile target for ~4 constraint kinds (string-building, escaping);
  file fsync/locks/compaction/segment shipping and SQLite approval queue are storage, not policy.
- Deps: `cedarpy` (Rust wheel), pydantic.

##### felix — rules in app code
- `ApprovalRule {id, tools: glob[], ttl_seconds, one_shot, when_args}` with literal-beats-glob,
  last-wins selection (apps/api/src/approvals/gate.ts:12, :64); composed as the agent's
  `beforeTool(invocation, signal) → void | ToolBlock{reason, stop?} | ToolRewrite{input}`
  (packages/agent/src/types.ts:99, :114, :241). No allow/deny policy; approvals only.
- Good: the hook contract (block keeps the run going with a model-visible reason; rewrite = edited
  args re-parsed), grants with TTL/one-shot. Tangled: lives in apps/api; no audit chain.

##### pi — no tool authorization (trust/project-trust only); nothing to take.

##### Comparison
| | pi | felix | stateway |
|---|---|---|---|
| Model | none | approval rules per agent | registry → Cedar, intents, constraints |
| Outcomes | — | approve/deny/timeout | allow/deny/escalate + reason codes |
| Arg constraints | — | `when_args` presence | prefix, glob deny, min/max, path canon |
| Approvals | — | DO-backed, TTL, one-shot, edit args | Approver protocol, timeout = deny |
| Audit | — | approval rows | hash-chained log, replay, shadow |
| Where | — | `beforeTool` hook | `Enforcer` shared by harness + service |

##### Recommendation
- **Policy is its own primitive; the agent/harness exposes only a hook.** Reasons: stateway shares
  one `Enforcer` between in-process and central enforcement; shadow, replay and audit must run
  without an agent; felix's rules ended up in app code because the harness had no home for them.
  Harness owns `beforeTool` (felix's contract); policy ships `toBeforeTool(enforcer)` typed
  structurally so neither package imports the other.
- **Zero-dep: drop Cedar, keep its semantics.** Evaluate a declarative JSON document natively:
  default deny; `permit` if action ∈ intent; any matching `forbid` wins; `escalate` if action ∈
  `approval`; every error → deny `pdp_error`. Constraints: `prefix`, `glob` (with `*`, optional
  case-fold), `min`, `max`, `oneOf`, plus delegation (`onBehalfOf` glob). That is everything
  stateway's compiler emits, in ~250 lines, with no string-escaping layer. Keep a `PolicyEngine`
  port so a Cedar WASM engine can be plugged in by a caller who wants it.
- Take from stateway: declared inputs only, path canonicalization, reason codes, policy ids,
  bundle digest (sha256 canonical JSON), shadow mode, `replay`, revocations rechecked after
  approval, approval timeout/failure = deny, hash-chain as a pure function over a `DecisionSink`
  port. From felix: tool globs (literal beats glob), `once`/`ttlMs` grants, block-with-reason vs stop,
  rewrite with re-validation.
- **Leave out:** Cedar, fsync/locks/compaction/segment shipping, SQLite queue (storage adapters —
  DO/D1/R2 belong in a platform package), intent classification (`select_intent` is routing, not
  authorization; keep `intent` as a caller-supplied field), pydantic. Promotion gates for skills are
  a few lines of app code over `Evidence`, not policy-package surface.

##### API sketch — `@tokenfold/policy`
```ts
export type InputType = 'string' | 'path' | 'int';
export type Constraint =
  | { id: string; input: string; kind: 'prefix'; values: string[] }
  | { id: string; input: string; kind: 'deny_glob'; values: string[]; ignoreCase?: boolean }
  | { id: string; input: string; kind: 'one_of'; values: string[] }
  | { id: string; input: string; kind: 'min' | 'max'; value: number };
export interface Delegation { users: string[] } // globs, e.g. "*@example.com"
export interface Intent { name: string; actions: string[]; approval?: string[]; constraints?: Constraint[]; delegation?: Delegation }
export interface PolicyDocument {
  schema: 'tokenfold.policy.v1'; version: string;
  tools: Record<string, { inputs?: Record<string, InputType> }>; // tool names may be globs; literal wins
  agents: Record<string, { intents: Intent[]; skills?: string[]; constraints?: Constraint[]; delegation?: Delegation }>;
  org?: { constraints?: Constraint[]; delegation?: Delegation; revoked?: { agents?: string[]; tools?: string[] } };
}
export interface DecisionRequest { agent: string; intent: string; tool: string; inputs: Record<string, string | number>; onBehalfOf?: string; runId?: string; callId?: string }
export type Outcome = 'allow' | 'deny' | 'escalate';
export interface Decision { id: string; outcome: Outcome; code: string; reasons: string[]; policyIds: string[]; digest: string; mode: 'enforce' | 'shadow' }

export interface Policy { readonly digest: string; decide(req: DecisionRequest): Decision } // never throws; errors -> deny
/** Validates and throws at creation (edgetime rule); digest = sha256 of canonical JSON. */
export function createPolicy(doc: PolicyDocument, opts?: { mode?: 'enforce' | 'shadow'; engine?: PolicyEngine }): Promise<Policy>;
export interface PolicyEngine { evaluate(doc: PolicyDocument, req: DecisionRequest): { allowed: boolean; escalate: boolean; policyIds: string[]; errors: string[] } }
/** Keeps only declared inputs; replaces non-identifier ids with digests; checks path canon. */
export function recordable(req: DecisionRequest, policy: Policy): { request: DecisionRequest; problem?: [code: string, reason: string] };

export interface ApprovalRequest { decision: Decision; request: DecisionRequest; args?: unknown }
export interface ApprovalOutcome { approved: boolean; approver: string; reason: string; at: number; args?: unknown; grant?: { once?: boolean; ttlMs?: number } }
export type Approver = (req: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalOutcome>;
export const denyAll: Approver;

export interface DecisionRecord { schema: 'tokenfold.decision.v1'; seq: number; ts: number; request: DecisionRequest; decision: Decision; final: 'allow' | 'deny'; approval?: Omit<ApprovalOutcome, 'args'>; prevHash: string; hash: string }
export interface DecisionSink { append(record: DecisionRecord): Promise<void> } // must be durable before resolving
export function chainRecord(prev: { seq: number; hash: string } | undefined, body: Omit<DecisionRecord, 'seq' | 'prevHash' | 'hash'>): Promise<DecisionRecord>;
export function verifyChain(records: Iterable<DecisionRecord> | AsyncIterable<DecisionRecord>): Promise<{ ok: boolean; count: number; brokenAt?: number }>;

export interface Enforcer { enforce(req: DecisionRequest, ctx?: { args?: unknown; signal?: AbortSignal }): Promise<{ allowed: boolean; decision: Decision; approval?: ApprovalOutcome; record: DecisionRecord }> }
export function createEnforcer(opts: { policy: Policy; sink: DecisionSink; approver?: Approver; approvalTimeoutMs?: number; shadow?: Policy; revoked?: () => { agents: ReadonlySet<string>; tools: ReadonlySet<string> } }): Enforcer;
export function replay(records: Iterable<DecisionRecord>, candidate: Policy): { total: number; changed: { id: string; tool: string; from: Outcome; to: Outcome; code: string }[] };

/** Adapter for the harness hook: block with reason on deny, rewrite on edited approval args. */
export function toBeforeTool(e: Enforcer, map: (call: { name: string; input: unknown }) => DecisionRequest):
  (call: { callId: string; name: string; input: unknown }, signal: AbortSignal) => Promise<void | { block: true; reason: string } | { input: unknown }>;
```

---

#### Cross-cutting notes
- Shared tiny internals (one `internal/` module or a `@tokenfold/core`): `sha256(bytes)` →
  `"sha256:<hex>"`, canonical JSON, glob → RegExp (escape, `*`, `?`), bounded-concurrency `pool()`.
  All three packages need at least two of these.
- Skills ↔ policy: skill activation is the action `load_skill` with input `{skill}`; an agent's
  `skills` list compiles to that permit (stateway registry.py:33, pdp.py:152).
- Skills ↔ evals: `toEvidence({name, digest})` binds results to `Skill.digest`; whatever gate
  consumes it (felix `min_eval_uplift`, stateway `min_ablation_win_rate`) stays in the app.
- No jose anywhere in these three packages.

---

## 4. Audit: telemetry, mcp, protocol/gateway


Scope: pi (`/Users/blake/Downloads/pi-main-latest/packages`), felix (`/Users/blake/Projects/v2/felix/packages`),
stateway (`/Users/blake/Projects/v2/stateway/packages`, Python, design only), edgetime conventions.
Paths below are relative to each repo's `packages/` dir.

---

#### 1. Telemetry

##### pi `telemetry/` (1.9k lines, zero deps)
- API: `TelemetryContext.startSpan(opts, cb)` callback-scoped spans, no globals (`src/index.ts:102`);
  `TelemetrySpan` = context + `addEvent/addLink/setAttributes/setStatus` (`:109`); opaque
  `TelemetryPropagation.inject/extract` (`:13`); `TelemetryMetrics` counter/upDown/histogram
  (`src/metrics.ts`); read side `TelemetryStore.findTraces/getTrace/findMetrics` (`:95`);
  `InMemoryTelemetryContext` (`src/memory.ts:313`); `NOOP_TELEMETRY_CONTEXT` (`src/noop.ts:37`);
  `renderTrace` text tree (`src/render.ts:28`); adapter conformance suite (`src/testing/conformance.ts`).
- Good: explicit-context callback contract; metrics hang off the context; span links; conformance suite.
- Tangled: ~350 lines of type-level schema machinery (`defineTelemetrySchema` `:179`,
  `createTypedSpanStarter` `:456`, `createTypedMetrics`) — impressive, heavy, hard to evolve.
  No exporter, no OTLP, no sampling, no bounded buffer, no redaction (only a `sensitive?` flag in
  schema metadata, `:136`, never enforced).

##### felix `telemetry/` (2.1k lines; deps `@felix/agent`, `@felix/ai`; optional peer `@opentelemetry/api`)
- API: same contract shape as pi, trimmed: `SpanKind`, status `{code}` with error *name only*
  (`src/contract.ts:20-80`); `openSpan(parent, opts) -> {span,end,done}` for event-stream spans
  (`contract.ts:~90`); `TelemetryRecorder` (`src/recorder.ts:56`): W3C ids via `crypto.getRandomValues`,
  `traceparent` carrier, bounded queue `maxSpans` default 10k with drop counter, `take()` batch,
  `onSettled` hook, delta metric aggregates per 10 s interval (`store.ts:95`);
  pure OTLP/HTTP JSON builders `otlpTraceRequest` (`src/otlp.ts:38`), `otlpMetricsRequest` (`:84`),
  env readers `otlpResource` (`:179`) / `otlpTarget` (`:206`, honours `OTEL_EXPORTER_OTLP_*`);
  `teeTelemetry` fan-out (`src/tee.ts:14`); `sqliteTelemetryStore(SqlExecutor)` port (`src/sqlite.ts:71`,
  fits D1 / DO SQLite); `otelTelemetry` bridge to `@opentelemetry/api` (`src/otel.ts:111`, subpath `./otel`);
  `runTelemetry` GenAI mapping (`src/instrument.ts:60`): `invoke_agent felix` → `chat {model}` (client) →
  `execute_tool {tool}`, `gen_ai.usage.*` incl. cache read/creation tokens, duration histograms.
- Good: OTLP without the OTel SDK already exists and is pure; bounded queue; content policy
  (never prompt/args/error messages) written into the contract; SQL port instead of driver.
- Tangled: `instrument.ts` imports `@felix/agent` events and `@felix/ai` pricing (`:10-11`), so the
  GenAI mapping isn't reusable. The flush/POST loop lives in the app (`apps/cli/src/telemetry.ts:112`),
  not the package — no reusable exporter, no retry/backoff, no `waitUntil`. No sampling, no redaction hook.

##### stateway `telemetry/` (389 py, `opentelemetry` api + pydantic) — ideas only
- `attributes.py`: GenAI names as plain constants with a test against published semconv — the right
  amount of "schema". `events.py`: closed event union with `extra="forbid"` so content *cannot* be
  recorded; `safe_identifier()` hashes anything not matching `^[A-Za-z0-9._:-]{1,128}$`.
  `recorder.py`: `TraceSink` protocol (`write(event)`), JSONL sink with size rotation, fail-open.

##### edgetime `log` (convention reference)
- Sink is a plain function `sink?: (record) => void` (`log/src/index.ts:38`); async sinks are
  caught (`:324`); default console JSON sink; `redact` word list + `scrubSecrets` (`:31`, `:94`);
  every buffer bounded. No trace context anywhere in edgetime. Router exposes `waitUntil`.
- Telemetry should reuse that shape: sinks are functions over a settled batch, guarded, async-safe.

| | pi | felix | stateway |
|---|---|---|---|
| Deps | none | agent/ai + opt. OTel API | OTel API, pydantic |
| Context model | explicit callback | explicit callback (+ `openSpan`) | OTel global |
| Ids / propagation | adapter-defined | W3C traceparent | OTel |
| OTLP w/o SDK | no | yes (JSON, pure) | no |
| Exporter loop | no | app-level only | sink protocol |
| Bounded buffer | no | yes (10k, drop count) | file rotation |
| Sampling | no | no | no |
| Redaction | metadata flag | content policy (docs) | closed schema + `safe_identifier` |
| GenAI semconv | no | yes, coupled to agent | constants |
| Typed schemas | heavy type-level | none | pydantic |
| Store/query | memory | memory + SQL port | JSONL |

##### Recommendation
Base on **felix's contract + recorder + OTLP builders**, decoupled. Take pi's span links and
conformance suite; stateway's `safe_identifier` and GenAI constant module; edgetime's sink-as-function.
Add what nobody has: head sampling (traceId-ratio, parent-based, respects traceparent flags),
attribute redaction hook, a reusable batching exporter whose flush() the host awaits, retry-once, byte/count caps.
Leave out: pi's type-level schemas (replace with `const` attribute name tables); the SQL store and
trace query (an app concern — keep `StoredSpan` serializable so apps can store it); `renderTrace`
(testing subpath at most); the OTel API bridge (users with the OTel SDK can tee into it themselves;
revisit only if requested). GenAI mapping ships as a subpath over a *generic* event interface, not
tokenfold's agent loop, so it doesn't create a package cycle. Protobuf OTLP: no — JSON only.

##### API sketch `@tokenfold/telemetry`
```ts
// "."
export type AttributeValue = string | number | boolean | readonly (string | number | boolean)[];
export type Attributes = Readonly<Record<string, AttributeValue | undefined>>;
export type SpanKind = 'internal' | 'client' | 'server' | 'producer' | 'consumer';
export type SpanStatus = { code: 'ok' } | { code: 'error'; errorName?: string };
export interface SpanOptions { name: string; kind?: SpanKind; attributes?: Attributes; links?: readonly SpanLink[] }
export interface SpanLink { traceId: string; spanId: string; attributes?: Attributes }
export interface Telemetry {
  startSpan<T>(opts: SpanOptions, run: (span: Span) => T | Promise<T>): Promise<T>;
  openSpan(opts: SpanOptions): { span: Span; end(status?: SpanStatus): void };
  readonly metrics: Metrics;
  inject(): { traceparent: string; tracestate?: string } | undefined;
  extract(carrier: Readonly<Record<string, string>> | Headers | undefined): Telemetry;
}
export interface Span extends Telemetry {
  readonly traceId: string; readonly spanId: string; readonly sampled: boolean;
  setAttributes(a: Attributes): void; addEvent(name: string, a?: Attributes): void;
  setStatus(s: SpanStatus): void;
}
export interface Metrics {
  counter(name: string, o?: { unit?: string; description?: string }): { add(v: number, a?: Attributes): void };
  upDownCounter(name: string, o?: { unit?: string }): { add(v: number, a?: Attributes): void };
  histogram(name: string, o?: { unit?: string; boundaries?: readonly number[] }): { record(v: number, a?: Attributes): void };
}
export interface SpanRecord { traceId: string; spanId: string; parentSpanId?: string; name: string; kind: SpanKind;
  startMs: number; endMs: number; attributes: Record<string, AttributeValue>; status: SpanStatus;
  events: { name: string; timeMs: number; attributes: Record<string, AttributeValue> }[]; links: SpanLink[] }
export interface MetricRecord { name: string; kind: 'counter' | 'upDownCounter' | 'histogram'; unit?: string;
  startMs: number; endMs: number; attributes: Record<string, AttributeValue>;
  count: number; sum: number; min: number; max: number; buckets?: { bounds: number[]; counts: number[] } }
export interface Batch { spans: SpanRecord[]; metrics: MetricRecord[]; dropped: number }
export type Sink = (batch: Batch) => void | Promise<void>;          // edgetime-style
export type Sampler = (traceId: string, parentSampled: boolean | undefined, name: string) => boolean;
export function ratioSampler(ratio: number): Sampler;                // parent-based, deterministic on traceId
export interface TelemetryOptions {
  sinks?: readonly Sink[]; sampler?: Sampler;
  redact?: (key: string, value: AttributeValue) => AttributeValue | undefined; // default: safeAttribute
  maxQueuedSpans?: number /*10_000*/; maxAttributesPerSpan?: number /*128*/; maxEventsPerSpan?: number /*128*/;
  maxAttributeChars?: number /*4096*/; flushAt?: number /*512 spans*/; now?: () => number;
}
export function createTelemetry(o?: TelemetryOptions): Telemetry & {
  flush(): Promise<void>;                     // host awaits or schedules it (e.g. waitUntil)
  take(): Batch;
};
export const NOOP_TELEMETRY: Telemetry;
export function safeIdentifier(value: string): Promise<string>; // stateway: keep id-like, else sha256: digest
export function teeSinks(...s: Sink[]): Sink;
export function memorySink(max?: number): Sink & { readonly batches: readonly Batch[] };
export function consoleSink(): Sink;
// "./otlp"  — OTLP/HTTP JSON, no OTel SDK
export function otlpTraceBody(spans: readonly SpanRecord[], resource: Attributes, scope?: string): unknown;
export function otlpMetricsBody(m: readonly MetricRecord[], resource: Attributes, scope?: string): unknown;
export function otlpSink(o: { endpoint: string; headers?: HeadersInit; resource: Attributes;
  fetch?: typeof fetch; timeoutMs?: number; onError?(e: unknown): void }): Sink;
export function otlpFromEnv(env: Record<string, string | undefined>, service: string): Sink | undefined;
// "./genai" — OTel GenAI semconv constants + helpers over a generic shape
export const GenAI: { readonly OPERATION: 'gen_ai.operation.name'; readonly PROVIDER: 'gen_ai.provider.name';
  readonly REQUEST_MODEL: 'gen_ai.request.model'; readonly INPUT_TOKENS: 'gen_ai.usage.input_tokens'; /* … */ };
export function chatSpan(t: Telemetry, o: { provider: string; model: string }): ReturnType<Telemetry['openSpan']>;
export function toolSpan(t: Telemetry, o: { tool: string; callId: string }): ReturnType<Telemetry['openSpan']>;
export function recordUsage(span: Span, u: { input: number; output: number; cacheRead?: number; cacheWrite?: number }): void;
// "./testing" — conformance(fixture) from pi, renderTrace
```
Notes: redaction default drops keys matching edgetime-like words (`token`, `secret`, `authorization`,
`cookie`, `password`) and clips strings; content-bearing `gen_ai.*.messages` attributes are opt-in only.
Exporting to more than one backend: pass multiple sinks (`teeSinks`); no extra mechanism.

---

#### 2. MCP

##### pi `mcp/` (5.1k lines; dep `cross-spawn`) — hand-written client, no SDK
- API: `McpClient` (`src/client.ts:156`): `connect(transport)`, `listTools/listResources/readResource/
  callTool/ping`, per-request `timeoutMs/signal/onProgress`, roots handler, cancellation,
  `MAX_LIST_PAGES`. `McpTransport` interface (`src/transports/transport.ts`) with
  `StreamableHttpTransport` (`transports/streamable-http.ts:249`; SSE parse, session expiry,
  reconnect/backoff, `maxMessageBytes` 16 MiB, `AuthProvider`), `StdioTransport` (`stdio.ts:69`,
  cross-spawn), `PipeTransport`, in-memory. JSON-RPC types/errors (`protocol/jsonrpc.ts`); spec
  types (`protocol/types.ts`, `LATEST_PROTOCOL_VERSION = "2025-11-25"`). `AuthProvider { token(),
  onUnauthorized() }` (`src/auth-provider.ts`). `./oauth`: RFC 9728 PRM discovery, AS metadata, DCR,
  client metadata documents, PKCE, step-up scope (`oauth/discovery.ts`, `oauth/flow.ts:327,500`,
  `oauth/provider.ts:53`). Tool helpers: `createMcpToolName` (`src/naming.ts`), `limitMcpContent` 20 KiB
  middle-cut (`src/output-limit.ts`), `toMcpModelContent` (`src/model-content.ts`), `createMcpResultSchema`.
- Good: proves a dependency-free client is ~2k lines for core + HTTP; abort/timeout semantics are careful.
- Tangled / non-portable: `Buffer` in SSE and PKCE (`streamable-http.ts:79,121`, `oauth/flow.ts:165-178`),
  `node:crypto` in naming and client-settings, `node:http` loopback callback (`oauth/callback.ts:1`),
  stdio + cross-spawn. Config validation is pi-specific. No server side at all. Does not know 2026-07-28.

##### felix `mcp/` (438 lines; `@modelcontextprotocol/client` + `server` 2.4.0, `@felix/agent`, `@felix/ai`)
- API: `mcpTools(source, opts)` / `adaptTools` (`src/tools.ts:179,187`) map SDK tools → Felix `Tool`
  (name `mcp__server__tool` + portable FNV hash `:35`, `normalizeInputSchema` `:46`, local arg
  compilation with fallback warning, `trustReadOnlyHint` gate, progress-reset timeouts capped at 10×,
  `sessionExpired` 404 → reconnect via `ClientSource` function `:97,120`, transient retry-once for reads
  `:128`, 20k-char middle clip, `framedResult` prompt-injection framing `:89`); `serveTools(tools)` →
  `McpServer` (`src/serve.ts`, Workers validator passthrough); `toolExposure` direct/deferred (`src/exposure.ts`).
- Good: the agent-tool mapping is the reusable part and it's small; injection framing; trust gate.
- Tangled: types from `@felix/agent`/`@felix/ai` throughout; transport/connection lifecycle left to app.

##### stateway `gateway/` (405 py, python `mcp`) — ideas only
- `ToolCatalog`: discovered tools start **disabled**; enabling needs an owner; descriptor digest
  (sha256 of canonical JSON) — any description/schema change hides the tool until re-approved
  (rug-pull defence). `Gateway.denial()` codes: `unknown_tool | tool_disabled | description_unapproved
  | server_unverified | not_allowlisted`; per-agent allowlists; per-call timeout; result `redact` + 64 KiB cap.

##### Official SDK as installed (felix `node_modules/.pnpm`, v2.4.0, split packages)
- `@modelcontextprotocol/client@2.4.0` exports `. ./stdio ./ext/skills ./validators/ajv ./validators/cf-worker ./_shims`;
  deps `@modelcontextprotocol/core, zod ^4.2, jose ^6.1, eventsource, eventsource-parser, pkce-challenge,
  cross-spawn` (cross-spawn only reached via `./stdio`); dist 7.2 MB.
- `@modelcontextprotocol/server@2.4.0` exports `. ./stdio ./ext/skills ./ext/skills/node ./validators/* ./_shims`
  (`_shims` has `workerd`/`browser`/`node` conditions); deps `core, zod` only; has
  `WebStandardStreamableHTTPServerTransport` and `createMcpHandler(factory, opts)` (per-request, stateless). 6.9 MB.
- `@modelcontextprotocol/core@2.4.0`: deps `zod`. Knows protocol `2026-07-28` (`server/discover`,
  per-request `_meta` version negotiation, SEP-2577 deprecations) alongside `2025-11-25`.

| | pi | felix | stateway |
|---|---|---|---|
| Client | own, ~2k core | official SDK | python SDK |
| Server | none | SDK `McpServer` | none (gateway is client-side) |
| Transports | HTTP, stdio, pipe, memory | caller's choice | HTTP, in-process |
| Portable (Workers) | no (Buffer, node:*) | yes for HTTP | n/a |
| OAuth | full, own | SDK | none |
| Tool mapping | naming/content/limits | full adapter + trust gate | catalog + approval digest |
| Governance | none | readOnly trust flag | allowlist, digest approval, deny codes |
| Deps | cross-spawn | client+server (zod, jose…) | mcp, pydantic |

##### Recommendation
- **Client: own it, fetch-only, Streamable HTTP only.** A tool-using agent needs `initialize`
  (or 2026-07-28 stateless `_meta`), `tools/list` (paged), `tools/call` (JSON or SSE response, progress,
  cancel), `ping`, session id + 404 expiry, and a `notifications/tools/list_changed` hook. Port pi's
  client + streamable-HTTP transport with `Buffer`→`TextEncoder`, ~1.2k lines; drop stdio, pipe,
  resources/prompts/sampling/elicitation for v1 (resources later). Wrapping the SDK client would drag
  zod+jose+eventsource+pkce-challenge (7 MB) into every agent bundle on Workers — not acceptable for a
  zero-dep primitive. Stdio: out of core; Node-only users can supply any `McpTransport` (interface is public).
- **Server: wrap the SDK**, peer dep `@modelcontextprotocol/server` (optional), subpath `./server`.
  Use `createMcpHandler`/`WebStandardStreamableHTTPServerTransport` → `(Request) => Response`. Writing
  a spec-tracking server is where the SDK earns its weight (validation, capabilities, 2026 revision).
- **OAuth (client)**: subpath `./oauth`, port pi's discovery/PKCE/DCR/refresh onto WebCrypto; no
  loopback HTTP server (Node-only) — expose `beginAuthorization() -> URL` and `finishAuthorization(code)`
  with a pluggable `TokenStore`; hosts (Workers/DO/browser) own the redirect. No `jose` needed here.
- **Tool mapping**: felix's adapter generalised (structural `AgentTool`), pi's naming/limits, felix's
  injection framing + trust gate, **stateway's catalog digest + default-disabled + deny codes** as an
  optional `policy` hook. This is the enterprise-audit story; build it in, not as a separate gateway package.

##### API sketch `@tokenfold/mcp`
```ts
// "."  — zero deps
export const PROTOCOL_VERSIONS: readonly ['2026-07-28', '2025-11-25', '2025-06-18'];
export interface McpTool { name: string; title?: string; description?: string; inputSchema: JsonObject;
  outputSchema?: JsonObject; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean } }
export interface CallToolResult { content: ContentBlock[]; structuredContent?: unknown; isError?: boolean }
export interface AuthProvider { token(): Promise<string | undefined>; onUnauthorized?(r: Response): Promise<void> }
export interface McpClientOptions {
  url: string | URL; headers?: HeadersInit; auth?: AuthProvider; fetch?: typeof fetch;
  clientInfo?: { name: string; version: string }; requestTimeoutMs?: number /*60_000*/;
  maxMessageBytes?: number /*16 MiB*/; telemetry?: import('@tokenfold/telemetry').Telemetry; // structural, optional
}
export interface McpClient {
  connect(signal?: AbortSignal): Promise<{ protocolVersion: string; instructions?: string; serverInfo: { name: string; version: string } }>;
  listTools(signal?: AbortSignal): Promise<McpTool[]>;   // all pages, bounded, repeated-cursor guard
  callTool(name: string, args: JsonObject, o?: { signal?: AbortSignal; timeoutMs?: number;
    onProgress?(p: { progress: number; total?: number; message?: string }): void }): Promise<CallToolResult>;
  ping(signal?: AbortSignal): Promise<void>;
  onToolsChanged(listener: () => void): () => void;
  close(): Promise<void>;
}
export function createMcpClient(o: McpClientOptions): McpClient;
export class McpError extends Error { code: number; data?: unknown }
export class McpHttpError extends Error { status: number }  // 401 auth, 404 session expired
// tool mapping
export interface AgentTool { name: string; description: string; parameters: JsonObject;
  readOnly?: boolean; execute(args: JsonObject, ctx: { signal: AbortSignal; progress?(m: string): void }): Promise<ToolOutput> }
export interface ToolOutput { text: string; images?: { mimeType: string; data: string }[]; structured?: unknown; isError?: boolean }
export interface McpToolPolicy {                // stateway catalog, optional
  allow(server: string, tool: McpTool, digest: string): true | { denied: 'disabled' | 'unapproved' | 'not_allowlisted' };
}
export function mcpTools(client: McpClient, o: { server: string; isTaken?(n: string): boolean;
  trustReadOnlyHint?: boolean; maxOutputChars?: number /*20_000*/; frame?: boolean /*true*/;
  policy?: McpToolPolicy; onWarning?(m: string): void }, signal?: AbortSignal): Promise<AgentTool[]>;
export function mcpToolName(server: string, tool: string, isTaken?: (n: string) => boolean): string;
export function toolDigest(tool: McpTool): Promise<string>;   // sha256 canonical JSON (WebCrypto)
// "./oauth" — zero deps, WebCrypto
export function discoverAuthorization(serverUrl: string | URL, o?: { fetch?: typeof fetch }): Promise<AuthorizationInfo>;
export function oauthProvider(o: { serverUrl: string; redirectUri: string; clientMetadataUrl?: string;
  store: TokenStore; fetch?: typeof fetch }): AuthProvider & {
  beginAuthorization(scope?: string): Promise<URL>; finishAuthorization(code: string, state: string): Promise<void> };
export interface TokenStore { get(key: string): Promise<string | undefined>; set(key: string, v: string): Promise<void>; delete(key: string): Promise<void> }
// "./server" — peer @modelcontextprotocol/server (optional)
export function mcpHandler(tools: readonly AgentTool[], o: { name: string; version: string;
  instructions?: string; authorize?(req: Request): Promise<boolean | AuthInfo> }): (req: Request) => Promise<Response>;
```

---

#### 3. Protocol / gateway

##### felix `protocol/` (9.7k src, 11.7k with tests; dep `@felix/ai`)
- "Public wire contract; no HTTP client or server" (`src/index.ts:1`). ~40 modules of *product* routes:
  threads, workflows (1.5k), sandbox, agents, github, schedules, skills, push, spend… each `xxxPath`
  constant + `parseXxx(value: unknown)` hand-written validators with max-size constants.
- The reusable core is small: `ChatEvent` union (`src/chat.ts:92`) — `text | reasoning | reasoning_reset |
  usage | message | tool_start | end | error | approval_required | approval_resolved | client_tool_call |
  gap`; versioned `ChatFrame {version:1, event}` (`:129`); `encodeChatFrame` → SSE (`:338`);
  `parseChatFrame` strict decode (`:241`); resumable run socket with `?after=POS`, `follow`, `gap`
  for bounded replay (`src/run-socket.ts:1-40`); `requestId` idempotent retry (`chat.ts:~70`).
- felix `client/` (3.5k): fetch SSE client with strict terminal-event validation (`client/src/chat.ts`)
  and WebSocket feed with ticket + backoff `[1,2,5,10,30]s` (`client/src/feed-socket.ts`). App-specific.
- stateway `gateway/` is not a wire protocol — it's MCP tool governance (absorbed into mcp above).

##### Recommendation
**No `protocol` package.** 95% of felix protocol is a product API; publishing it as a primitive would
freeze product decisions. **Do** extract the run-event stream as a ~250-line module — put it as a
subpath of the agent/core package (`@tokenfold/agent/wire`), not its own package — because every UI
client needs exactly this and it's tied to the agent's event vocabulary: versioned frame, SSE + NDJSON
codecs, strict decoder, resumable positions with a bounded replay buffer and explicit `gap`.
Leave out threads/approvals REST shapes, WebSocket tickets, and the client SDK.

##### API sketch `@tokenfold/agent/wire`
```ts
export type RunEvent =
  | { type: 'text' | 'reasoning'; text: string } | { type: 'reasoning_reset' }
  | { type: 'tool_start'; callId: string; name: string }
  | { type: 'tool_end'; callId: string; isError: boolean }
  | { type: 'usage'; turn: number; input: number; output: number; cacheRead?: number; cacheWrite?: number }
  | { type: 'approval_required'; callId: string; name: string; input: unknown }
  | { type: 'client_tool_call'; callId: string; name: string; input: unknown }
  | { type: 'end'; reason: 'complete' | 'limit' | 'stopped' } | { type: 'error'; code: string; message: string }
  | { type: 'gap' };
export interface Frame { v: 1; pos: string; event: RunEvent }
export function encodeSse(f: Frame): string;                       // id: pos, data: json
export function decodeSse(body: ReadableStream<Uint8Array>, o?: { maxEventBytes?: number }): AsyncIterable<Frame>;
export function parseFrame(value: unknown): Frame;                 // strict; unknown event types rejected
export function replayBuffer(o: { maxEvents: number; maxBytes: number }): {
  push(e: RunEvent): Frame; since(pos?: string): Frame[];           // leading {type:'gap'} when trimmed
};
```

---

#### Cross-cutting decisions
- All three packages follow edgetime rules: no `node:*` in src, bounds on everything, callbacks guarded,
  settings validated at creation, named exports, subpath only when it adds a dep/runtime.
- mcp takes telemetry *structurally* (optional `telemetry` option, `execute_tool`/`chat` spans via
  `./genai` helpers) — no hard dependency between packages.
- Peer deps: only `@modelcontextprotocol/server` (optional) behind `@tokenfold/mcp/server`. No `jose`
  needed anywhere in these packages.

---
