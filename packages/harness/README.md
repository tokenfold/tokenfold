# @tokenfold/harness

Conversations around the `@tokenfold/agent` loop. Covers session storage, compaction, system prompt
sections, tool policy with approvals, and steering and follow-ups. Runs unchanged on Node 24+, Deno,
Bun, Cloudflare Workers and browsers.

```sh
pnpm add @tokenfold/harness @tokenfold/agent @tokenfold/ai
```

```ts
import { Compactor, Harness, MemorySessionStore, StaticSection, SystemPromptBuilder, ToolRulesPolicy, untrusted } from '@tokenfold/harness';

const store = new MemorySessionStore(); // or your own SessionStore over a database
const harness = new Harness({
  agent: { model, tools, limits: { maxTurns: 20, maxToolCalls: 50 } },
  store,
  system: new SystemPromptBuilder([
    new StaticSection('role', 'You are a careful coding assistant.'),
    { key: 'user', render: (ctx) => untrusted`The user is ${ctx.data.name}.` },
  ]),
  promptData: { name: user.displayName },
  compactor: new Compactor({ store, contextWindow: 200_000, summarizer: model }),
  policy: new ToolRulesPolicy({ allow: ['read_*', 'search'], ask: ['write_*'], deny: ['delete_*'] }),
  approver: { approve: async (call, prompt) => askTheUser(call, prompt) },
});

await harness.prompt('Rename the config loader and update its callers.');
```

For a runnable two-prompt example, see [Carry a conversation across prompts](../../docs/tutorials/conversations.md).

## One prompt at a time

| Method | Does |
|---|---|
| `prompt(input)` | Runs now. Refuses with `busy` while another prompt runs or waits |
| `followUp(input)` | Queues a prompt to run after the current one |
| `steer(input, signal?)` | Delivers a message to the running prompt at its next turn. Resolves once delivered. Aborting its signal withdraws a queued message and frees its slot. |
| `resume()` | Runs again on the saved conversation without a new message, for a turn that failed partway |
| `stop()` | Stops the running prompt and cancels queued follow-ups |
| `close()` | Stops everything and refuses further prompts |
| `[Symbol.asyncDispose]()` | Closes, then waits for the running prompt and any transcript write it left pending to settle, for at most the agent's `stopGraceMs` (default 5,000 ms). Used by `await using` |

Invalid input never throws from these methods: an empty, oversized or malformed prompt rejects
the returned promise. A string prompt or a message's text parts may hold at most `maxPromptChars`
characters (default 1,000,000), and a message's image parts at most `maxPromptImageBytes` decoded
bytes (default 20 MiB). Steering messages follow the same limits. `SteerQueue` takes the same two
options for direct use.

When a previous run was lost with tool calls unanswered, the next prompt first records each one
as "outcome unknown", so the model knows to check before repeating it. With
`replayInterrupted: true`, `resume()` instead runs the replay-safe calls again.

Stopping a prompt releases a pending session read. If a transcript append has already
started, the harness keeps the session busy until it settles. A transcript write that
outlasts cancellation rejects the active prompt with `PendingCheckpointError`. This includes
saving the initial user message and recording interrupted tool results. A later
`resume()` reads the stored transcript after settlement. Queued follow-ups and steering messages retain the
content they had when submitted. Direct users of `SteerQueue.push(message, signal?)` can withdraw a queued message by aborting its signal. Disposing the queue rejects outstanding receipts and closes it for good: later `open` and `push` calls fail with `closed`.

## Sessions

`MemorySessionStore.close()` and async disposal close the prompt lock and release the transcript, operation IDs, and saved compaction. Subsequent session operations reject with code `closed`. The application owns the store and can close it independently of the harness.

Set `maxRestoredMessages` on the harness to bound the number of historical messages accepted before starting a run. The default is the memory store’s configured capacity, or 100,000 for a custom store. A store whose `read` returns something other than an array fails the run with `invalid_session`; too many messages fail it with `session_full`.

`MemorySessionStore` accepts `maxSummaryChars` (default 65,536) for the longest compaction summary it stores. `parseCompaction(value, transcript, { maxSummaryChars? })` applies the same check to a compaction your own store reads.

The store validates each restored or appended message after copying it. A malformed message rejects with `invalid_message` before it can consume an operation ID.

`SessionStore` is four methods: `read`, `append`, `readCompaction` and `writeCompaction`. It is
append-only, and messages are never rewritten. Implement it over your database and check it with
`sessionStoreConformance` from `@tokenfold/harness/testing`.

## Compaction

Cancelling compaction stops the caller’s wait. A pending summary write keeps its place until
storage settles, so a retry uses the last committed summary.

`Compactor` keeps the conversation within the model's context window, in two steps:

1. **Clearing.** Large tool results older than the recent window are replaced in the model's view by
   a one-line note. This is cheap, and earlier turns keep rendering the same way, so the provider's
   prompt cache stays warm.
2. **Summarizing.** If clearing isn't enough, everything before the recent window is summarized
   and stored as a `Compaction`: a summary plus the index of the first message kept verbatim. The
   cut never separates a tool call from its result.

The stored transcript is never rewritten. Kept replies made against the full history lose their
provider signatures, since those no longer match the context. Retention considers the newest `maxRetainedKeys` keys (default 1,024) and selects up to `maxRetainedChars` characters of text (default 65,536). A `retain` function can keep
chosen results, such as loaded skill instructions, verbatim after the summary.
`compactNow(signal, focus)` compacts on request (`/compact`). It reads the transcript from the
store and validates it the way the harness does, bounded by the compactor's `maxRestoredMessages`
(default: the memory store's capacity, or 100,000). `maxSummaryChars` (default 65,536) bounds a
stored summary on load, and is passed to the `Summarizer` built when `summarizer` is a model.

The summarizer treats the transcript as untrusted data inside a fence it can't close. A transcript
too long for one request is summarized in parts, so nothing is dropped. `Summarizer` options:

| Option | Default | Does |
|---|---|---|
| `maxTranscriptChars` | 120,000 | Transcript characters per request (at least 1,000) |
| `maxMessageChars` | 4,000 | Each message, and each call's arguments, is clipped in the middle to this (at least 100) |
| `maxFocusChars` | 2,000 | Longest focus `compactNow` accepts |
| `maxSummaryChars` | 65,536 | Maximum length of a supplied previous summary and each model-written summary |

## System prompts

`SystemPromptBuilder` builds the prompt from keyed sections before each run. `with` adds or replaces
a section and returns a new builder with the same limits. The constructor accepts `maxSections`
(default 256) and `maxChars` (default 1,000,000) in its second argument. The character limit
applies to each raw section and to the joined prompt, including blank-line separators.
Async sections receive the run’s abort signal as the second argument to `render`. Stopping
a prompt stops the harness from waiting for a renderer.

Use the `untrusted` tag for any value that comes from users or the outside world. Each value is fenced, made single-line, stripped of control characters, and
clipped to 2,000 characters, so it can't pose as an instruction. `untrustedWith({ maxValueChars })`
returns the same tag with a different clip length.

## Policy and approvals

A `ToolPolicy` decides each call: `allow`, `deny` (optionally stopping the run), `ask`, or `rewrite`.
`ToolRulesPolicy` covers the common case with tool-name globs: deny wins over ask, which wins over
allow. Globs follow `@tokenfold/util` `Glob`: a `**/` segment also matches zero
directories. For rules with a hash-chained decision log, see [`@tokenfold/policy`](../policy/README.md).
`toolPolicyConformance` from `@tokenfold/harness/testing` checks your own policy. The suite snapshots up to 1,024 sample calls and passes an independent copy to each invocation. Use the third argument, `{ maxCalls }`, to configure the limit.

An `ask` goes to the `Approver`. The approver can edit the input, decline (optionally stopping the
run), or grant the tool for a while (`grant: { ttlMs }`). An answer that both edits the input and
grants the tool is refused, since the grant would let later calls run unedited input unasked. Gates
sharing a `GrantCache` reuse an approval only for the same tool, subject, tenant and delegated
principal. A grant lasts at most the cache's `maxTtlMs` (default 1 hour); a longer `ttlMs` is
shortened to it. `maxGrants` (default 256) bounds how many are held. With no approver, an `ask`
without a cached grant is a denial.

An approver that has not answered within `approvalTimeoutMs` (default 600,000 ms, the same as
`@tokenfold/policy`'s `Enforcer`) is a denial with reason code `approval_timeout`. Set it on the
`Harness` or on `PolicyGate`. The approver's signal aborts when the wait ends, whether by timeout,
answer or cancellation. `ScriptedApprover` from `@tokenfold/harness/testing` answers from a fixed
list, for tests. Its second constructor argument accepts `maxRequests` (default 1,000). Its history contains snapshots of the latest requests, including those received after exhaustion.


Both `GrantCache.grant(tool, ttlMs, principal?, signal?)` and `has(tool, principal?, signal?)` honor cancellation during clock callbacks.

A clock reading earlier than a grant’s issue time revokes it. Closing or disposing a `GrantCache` revokes its grants and rejects future grants with code `closed`.
Closing or disposing a `ScriptedApprover` releases both pending answers and request history.

`GateChain` accepts 1 to 1,024 gates by default. For a larger chain, pass its capacity explicitly,
for example `new GateChain(gates, { maxGates: 2048 })`. Exceeding the capacity throws `RangeError`. The harness puts its `PolicyGate` ahead of the agent's own
`gate` when both are set.
Policy fails closed: a policy or approver that throws stops the run, and the call doesn't run. When
the agent also has its own `gate`, the policy runs first, and an edited input is what the gate sees.

Set `maxPatterns` in the rules object to change the default of 10,000 globs across the allow, ask and deny lists.
For longer test scripts, pass `{ maxAnswers }` as the second argument to `ScriptedApprover`. The default is 10,000 answers.
Both constructors throw `RangeError` when the supplied list or combined lists exceed the configured capacity.

Direct calls to `AllowAllPolicy.decide` and `ToolRulesPolicy.decide` accept an optional cancellation signal as their third argument.

Conformance cases from `/testing` accept `run(signal?, timeoutMs?)`. Each case has a 5,000 ms default deadline.

## Reading a saved result

```ts
const access = { scope: sessionId, store: new MemoryToolResultStore() };
const harness = new Harness({
  store: session,
  agent: {
    model,
    limits: { maxTurns: 10 },
    tools: [...tools, new ReadToolResultTool(access)],
    resultFilter: new OffloadingResultFilter(access),
  },
});
```

The application chooses the authenticated scope. Allow the reader in your tool policy and
selector where appropriate. With `LexicalToolSelector`, use
`alwaysInclude: ['read_tool_result']` so a query can reach the reader even without
matching its description. The filter saves results over 4,096 characters before ordinary
agent truncation. It gives the model a reference. The reader accepts `reference`, `part`,
`offset` and `limit`. Each page contains up to 4,096 characters or one image with up to
1 MiB of base64 data. Structured application output stays outside the model response.
Redact sensitive content before storage. Expired and out-of-scope pages return the same error.

Configure `thresholdChars` on the filter, `maxChars` and `maxImageBytes` on the reader,
and `maxItems`, `maxBytes` and `ttlMs` on the store. The store defaults to 256 entries,
16 MiB of JSON and one hour. A failed save stops the run. Use a persistent store for
cross-process recall and verify it with `toolResultStoreConformance` from the testing entry.
The in-memory store reuses a reference for identical results in one scope until the original
expiry time. Repeated observations stay comparable for progress detection.
Compaction keeps the newest eight distinct references alongside the summary so a model
can still request the original results. Set `maxResultReferences` to adjust this count.
Zero disables automatic retention. Expiry and scope checks still apply to every read.

## Preparing context after compaction

With both `compactor` and `context`, the harness calls `context.prepare` on the compacted
messages before inference. If the provider rejects the window and compaction succeeds,
the preparer runs again on the smaller context before the single retry. This lets the
application recheck access and retrieve current data. A failed preparer stops the retry.

The fourth argument to `prepare` is the latest user message in the original transcript,
or `null` when there is none. Use it to look up references when the visible history
contains only a summary and recent tool activity. Keep the original message out of
the request if compaction already summarized it.

Use `taskBudget` for shared inference accounting across prompts. Reserve room for injected text with
`overheadTokens`. Pass a meter as the third argument to `compactNow` for manual summaries.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/harness` | `Harness`, `MemorySessionStore`, `Compactor`, `SystemPromptBuilder`, `ToolRulesPolicy` |
| `@tokenfold/harness/testing` | `ScriptedApprover`, `sessionStoreConformance`, `toolPolicyConformance`, `toolResultStoreConformance` |

## Related

- [Carry a conversation across prompts](../../docs/tutorials/conversations.md)
- [Approve a write before it changes the workspace](../../docs/how-to/approve-a-write.md)
- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
