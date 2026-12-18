# @tokenfold/agent

The agent tool loop: ask a model, run the tools it calls, save every message, repeat until it
answers. Runs unchanged on Node 24+, Deno, Bun, Cloudflare Workers and browsers.

```sh
pnpm add @tokenfold/agent @tokenfold/ai @tokenfold/schema
```

```ts
import { userMessage } from '@tokenfold/ai';
import { CloudflareAiModel } from '@tokenfold/ai/cloudflare';
import { s } from '@tokenfold/schema';
import { Agent, FunctionTool, MemoryCheckpointer } from '@tokenfold/agent';

const weather = new FunctionTool({
  name: 'weather',
  description: 'Current weather for a city',
  input: s.object({ city: s.string({ maxLength: 100 }) }),
  traits: { readOnly: true, replaySafe: true },
  run: async ({ city }) => `It is sunny in ${city}.`,
});

const agent = new Agent({
  model: new CloudflareAiModel({ accountId, apiToken, model: '@cf/zai-org/glm-5.3' }),
  tools: [weather],
  limits: { maxTurns: 10, maxToolCalls: 20, deadlineMs: 120_000 },
});

const result = await agent.run({
  system: 'You are a helpful assistant.',
  messages: [userMessage('What is the weather in Lisbon?')],
  checkpointer: new MemoryCheckpointer(),
  signal: AbortSignal.timeout(180_000),
});
result.end.reason; // 'complete'
```

An `Agent` holds configuration, not a conversation, so one instance serves many runs. For a
conversation that persists across runs, use `@tokenfold/harness`. Each run captures its submitted
messages, system text, signal, and checkpointer before asynchronous work begins.

## What the loop guarantees

- **Every message is saved before the loop acts on it.** The `Checkpointer` is awaited for each
  assistant reply and tool result. If a write stays pending after cancellation or a deadline,
  `run` rejects with `PendingCheckpointError`. Its `settled` promise resolves when the write
  succeeds or rejects when it fails. The same agent refuses a retry using that checkpointer
  while the write is pending. After settlement, reload the transcript before retrying.
- **Results are saved in call order**, even when calls run in parallel (`toolExecution: 'parallel'`,
  at most `limits.maxConcurrency` at once). A tool with `traits.sequential` makes its whole batch
  run one call at a time.
- **Bad calls become results, not crashes.** An unknown tool, malformed arguments, input that fails
  the tool's schema, a spent budget, or a tool that throws all become error results the model reads
  and can correct. Built-in schema diagnostics reach the model. Unexpected parser and tool exceptions produce generic error results. Tools can explicitly return a model-safe error result. End events report a generic run failure while the caller receives the original exception.
- **Stopping is honest.** When the signal aborts, a running tool gets `stopGraceMs` to finish. Then
  the loop attempts to record a result for each unanswered call: "not run", or "may have partly taken
  effect". Text that had streamed is kept as an `interrupted` reply. These saves get `stopSaveMs`
  (default 1,000 ms; tool results get at least `stopGraceMs`). When a parallel batch fails, for
  example because a result could not be saved, the calls still running see their `context.signal`
  abort and the batch waits at most `stopGraceMs` for them.
- **Resume repeats only what is safe.** `run({ resume: true })` runs the calls a lost run left
  unanswered, and only if their tools are `replaySafe`. Each call's `context.operationId` is stable
  across runs, so a tool with side effects can pass it on as an idempotency key.

## Ports

Closing or disposing a `MemoryCheckpointer` releases its saved messages. Later saves reject with code `closed`.

Each is a small interface passed as an option. All are optional except the checkpointer.

| Port | Purpose |
|---|---|
| `Checkpointer` | Saves each message (`save(message, signal)`) |
| `ToolGate` | Allows, denies (optionally stopping the run) or rewrites a call. Fails closed: a gate that throws stops the run and the call does not run |
| `ToolResultFilter` | Rewrites a result before it is saved (redaction, for example) |
| `SteeringSource` | Messages a person sent mid-run, delivered between turns |
| `ContextPreparer` | Builds the model-visible context before each turn (compaction, for example) |
| `OverflowRecovery` | Returns a smaller context when the provider says it is too large; the turn is retried once |
| `ToolSelector` | Which tools are declared to the next turn (deferred tools) |
| `AgentObserver` | Receives events. Guarded: an observer that throws cannot change the run, and one that takes longer than `observerTimeoutMs` (default 5,000 ms) is left behind |

A port that returns the wrong shape fails the run with a `TypeError` naming it: `ToolSelector.active`
must return a set of names, and `ContextPreparer.prepare` and `OverflowRecovery.recover` an array of
messages.

Retries and fallback between models are not part of the loop. Wrap the model in `RetryingModel` and
`FallbackModel` from `@tokenfold/ai` instead.

## Limits

| `limits` field | Effect |
|---|---|
| `maxTurns` (required) | Model turns. With `finalTurnNote`, the last turn is asked to answer instead of calling tools |
| `maxToolCalls` | Tool executions. Later calls get a "not run" result |
| `maxInputTokens`, `maxOutputTokens` | Provider-reported token totals |
| `deadlineMs` | Wall-clock budget from the start of the run |
| `maxConcurrency` | Parallel calls at once (default 4) |
| `maxToolResultChars` | Longest text a result keeps; longer text is cut with a note (default 50,000) |
| `maxToolResultImageBytes` | Most image data a result keeps, as base64 length; later images are dropped with a note (default 10 MiB) |
| `maxToolResultParts` | Most content parts a result keeps; the rest are dropped with a note (default 100) |
| `maxToolResultStructuredBytes` | Largest `structured` output kept, as canonical JSON bytes. Larger or non-JSON output is dropped with a note (default 1 MiB) |
| `maxProgressChars` | Longest `tool_progress` text; longer text is clipped (default 4,096) |

## Tools

`FunctionTool` wraps one function. Subclass `BaseTool` for a tool with state or dependencies. Both
validate input against the schema before the gate sees it. A tool returns text, or
`{ content, structured?, isError? }`. `structured` is saved on the tool message for the
application and never sent to a model.

`context.endRun()` ends the run after the batch without another turn, unless steering arrived.
`context.progress(text)` reports progress to observers. At most one progress event per call is
delivered at a time; progress reported meanwhile is coalesced to the newest. All of a call's
progress is delivered before its `tool_end`.

## Streaming a run to a UI

`@tokenfold/agent/wire` turns a run's events into versioned frames, served as server-sent events:

```ts
import { ReplayBuffer, SseCodec, WireObserver } from '@tokenfold/agent/wire';

const buffer = new ReplayBuffer({ maxEvents: 5_000, maxBytes: 2_000_000 });
const agent = new Agent({ model, tools, limits, observers: [new WireObserver(buffer)] });

// In a fetch handler: resume from the client's Last-Event-ID.
return new SseCodec().response(buffer.subscribe(request.headers.get('last-event-id') ?? undefined, request.signal));
```

ReplayBuffer defaults to 5,000 events, 2,000,000 bytes and 1,024 subscribers waiting for the next frame. Set `maxEvents`, `maxBytes` and `maxWaiters` to override these limits. Additional waits reject with `queue_full`. Closing or asynchronously disposing the buffer wakes waiting subscribers.

A client that reconnects after older frames were dropped first receives a `gap` frame, so it knows
to reload instead of silently missing events. `parseFrame` validates frames strictly and refuses
unknown versions and event types.

## Testing

`@tokenfold/agent/testing` provides `RecordingObserver` and `checkpointerConformance(create)`, the
checks every `Checkpointer` implementation should pass. `new RecordingObserver({ maxEvents })` keeps the latest 10,000 events by default. Both `events` and `of(type)` return detached snapshots. Closing or disposing the observer releases its history and later recordings fail with code `closed`.

`BaseTool.parameters` returns a copy of the schema used to validate input.

The agent snapshots up to 64 observers at construction. Set `maxObservers` to change that limit.

`AgentOptions.maxTools` and `new ToolRegistry(tools, { maxTools })` set registry capacity (default 10,000). Registering another tool at capacity fails with `registry_full`.

Conformance cases from `/testing` accept `run(signal?, timeoutMs?)`. Each case has a 5,000 ms default deadline.

## Checking progress and completion

The agent preserves provider stops `length` and `refusal` as distinct end reasons. It refuses
pending tool calls from these incomplete replies. Update exhaustive switches and wire consumers
before enabling new controls.

```ts
const agent = new Agent({
  model,
  tools,
  limits: { maxTurns: 12 },
  progress: new WindowProgressDetector({ threshold: 3, ignore: ['poll_job'] }),
  completion: {
    async check(messages, signal) {
      if (await verified(messages, signal)) return { action: 'accept' };
      return { action: 'continue', feedback: 'Check the saved result before answering.' };
    },
  },
});
```

The completion check sees a detached transcript after a terminal answer. It can also return
`{ action: 'needs_input' }` to pause for a new prompt. Feedback becomes a saved user message
and consumes another turn if available. `maxFeedbackChars` defaults to 4,096. Keep checks
idempotent because durable recovery can recheck a saved answer.

The optional detector ends a run with `stalled` after three unchanged batches or three cycles
of two alternating batches. It ignores call IDs, compares normalized JSON and treats repeated
failures of the same call as equivalent. User input resets the window. Defaults are 128 messages
and 256 KiB of comparisons. Configure `maxMessages`, `maxBytes`, `threshold` and `ignore`.
Oversized comparisons fall back to ordinary run limits.

`ToolSelector.active(messages, tools, signal)` may return a promise. `LexicalToolSelector`
ranks tools matching the latest user text, giving names more weight than descriptions.
It selects up to eight matches by default. Set `alwaysInclude` to reserve slots within
the limit for tools that should be available across queries. The tool gate still decides access.
Use `finalTurnNotePlacement: 'append'` to keep the system prompt stable and send the final
note as a temporary user message. The default placement remains `system`.

## Sharing a budget

Pass `taskBudget: new TaskBudget({ maxRequests: 20, maxInputTokens: 100_000 })` to
`run` and reuse that instance for subsequent attempts on the same task. Each request reserves
a slot before inference. The next request stops with `limit: 'task'` when the store refuses it.
`usage` covers the current attempt and includes automatic summary calls. `taskUsage` reports
cumulative requests and input and output tokens when a task budget is present and readable.

Before a fresh or resumed tool batch, the agent checks `taskBudget.tokensSpent(signal)`.
Exhausted token budgets prevent execution. Request limits apply only to model calls.
Token limits use provider-reported counts and can overshoot by an in-flight request. A lost
or cancelled response can leave its reservation without a token count. Internal transport retries
inside one model stream count as one request. Separate model calls on overflow and recovery
reserve new slots. A persistent `TaskBudgetStore` must reserve atomically and add usage
atomically. Verify it with `taskBudgetStoreConformance` from `@tokenfold/agent/testing`.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/agent` | `Agent`, `FunctionTool`, `BaseTool`, `MemoryCheckpointer` and the loop's interfaces |
| `@tokenfold/agent/wire` | `WireObserver`, `SseCodec`, `ReplayBuffer`, for streaming a run to a UI |
| `@tokenfold/agent/testing` | `RecordingObserver`, `checkpointerConformance`, `taskBudgetStoreConformance` |

## Related

- [Run your first tool call](../../docs/tutorials/first-agent.md)
- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
