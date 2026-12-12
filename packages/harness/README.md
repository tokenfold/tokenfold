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

For a runnable two-prompt example, see [Carry a conversation across prompts](../../docs/conversations.md).

## One prompt at a time

| Method | Does |
|---|---|
| `prompt(input)` | Runs now. Refuses with `busy` while another prompt runs or waits |
| `followUp(input)` | Queues a prompt to run after the current one |
| `steer(input, signal?)` | Delivers a message to the running prompt at its next turn. Resolves once delivered. Aborting its signal withdraws a queued message and frees its slot. |
| `resume()` | Runs again on the saved conversation without a new message, for a turn that failed partway |
| `stop()` | Stops the running prompt and cancels queued follow-ups |
| `close()` | Stops everything and refuses further prompts (also `await using`) |

When a previous run was lost with tool calls unanswered, the next prompt first records each one
as "outcome unknown", so the model knows to check before repeating it. With
`replayInterrupted: true`, `resume()` instead runs the replay-safe calls again.

Stopping a prompt releases a pending session read. If a transcript append has already
started, the harness keeps the session busy until it settles. A transcript write that
outlasts cancellation rejects the active prompt with `PendingCheckpointError`. This includes
saving the initial user message and recording interrupted tool results. A later
`resume()` reads the stored transcript after settlement. Queued follow-ups and steering messages retain the
content they had when submitted. Direct users of `SteerQueue.push(message, signal?)` can withdraw a queued message by aborting its signal. Disposing the queue rejects outstanding receipts.

## Sessions

`MemorySessionStore.close()` and async disposal release the transcript, operation IDs, and saved compaction. Subsequent session operations reject with code `closed`. The application owns the store and can close it independently of the harness.

Set `maxRestoredMessages` on the harness to bound the number of historical messages accepted before starting a run. The default is the memory store’s configured capacity, or 100,000 for a custom store.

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
`compactNow(signal, focus)` compacts on request (`/compact`).

The summarizer treats the transcript as untrusted data inside a fence it can't close. A transcript
too long for one request is summarized in parts, so nothing is dropped.

## System prompts

`SystemPromptBuilder` builds the prompt from keyed sections before each run. `with` adds or replaces
a section and returns a new builder with the same limits. The constructor accepts `maxSections`
(default 256) and `maxChars` (default 1,000,000) in its second argument. The character limit
applies to each raw section and to the joined prompt, including blank-line separators.
Async sections receive the run’s abort signal as the second argument to `render`. Stopping
a prompt stops the harness from waiting for a renderer.

Use the `untrusted` tag for any value that comes from users or the outside world. Each value is fenced, made single-line, stripped of control characters, and
clipped, so it can't pose as an instruction.

## Policy and approvals

A `ToolPolicy` decides each call: `allow`, `deny` (optionally stopping the run), `ask`, or `rewrite`.
`ToolRulesPolicy` covers the common case with tool-name globs: deny wins over ask, which wins over
allow. For rules with a hash-chained decision log, see [`@tokenfold/policy`](../policy/README.md).

An `ask` goes to the `Approver`. The approver can edit the input, decline (optionally stopping the
run), or grant the tool for a while (`grant: { ttlMs }`). Gates sharing a `GrantCache` reuse an
approval only for the same tool, subject, tenant and delegated principal. With no approver, an
`ask` without a cached grant is a denial.
Policy fails closed: a policy or approver that throws stops the run, and the call doesn't run. When
the agent also has its own `gate`, the policy runs first, and an edited input is what the gate sees.

Direct calls to `AllowAllPolicy.decide` and `ToolRulesPolicy.decide` accept an optional cancellation signal as their third argument.
