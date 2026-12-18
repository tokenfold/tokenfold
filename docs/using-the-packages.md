# Use the packages together

tokenfold is thirteen packages, and most apps need four or five of them. This guide shows which
package does which job, how they plug into each other, and the conventions they all share. Each
package's README is the reference for its options and limits.

## Pick packages by job

| You need to… | Package | Start with |
|---|---|---|
| Call a model, stream its reply, retry or fall back | [`ai`](../packages/ai) | `complete`, a provider such as `CloudflareAiModel` from `@tokenfold/ai/cloudflare` |
| Declare a tool's input and validate it | [`schema`](../packages/schema) | `s.object(...)` |
| Run the tool loop once | [`agent`](../packages/agent) | `Agent`, `FunctionTool`, `MemoryCheckpointer` |
| Keep a conversation across prompts, compact it, ask before a tool runs | [`harness`](../packages/harness) | `Harness`, `MemorySessionStore`, `ToolRulesPolicy` |
| Give the agent files, a shell, web tools or code mode | [`runtime`](../packages/runtime) | `MemoryWorkspace`, `WorkspaceToolkit` |
| Run JavaScript in a sandbox for code mode | [`quickjs`](../packages/quickjs) | `QuickJsEngine` |
| Survive a crash without repeating side effects | [`runtime`](../packages/runtime) | `DurableAgent`, `MemoryStep` |
| Use tools from an MCP server, or serve your own | [`mcp`](../packages/mcp) | `McpClient`, `McpToolset`; `McpServerHandler` from `/server` |
| Load SKILL.md instructions on demand | [`skills`](../packages/skills) | `SkillRegistry`, `SkillTool` |
| Recall saved facts in later sessions | [`memory`](../packages/memory) | `MemoryRecordStore`, `MemoryContext` |
| Allow, refuse or escalate tool calls by rule, with an audit log | [`policy`](../packages/policy) | `Policy`, `Enforcer`, `EnforcerToolPolicy` |
| Trace runs and export to an OTLP collector | [`telemetry`](../packages/telemetry) | `Tracer`; `AgentTracer`, `TracedModel` from `/genai` |
| Score an agent and compare two versions | [`evals`](../packages/evals) | `EvalSuite`, `trialFromMessages` |
| Errors, canonical JSON, hashing, clocks, queues | [`util`](../packages/util) | `TokenfoldError` |

## How they connect

`agent` runs one prompt. `harness` wraps an agent to hold a conversation. Tools come from
`runtime`, `mcp`, `skills` or your own `FunctionTool`s, and all of them are the same `Tool`
interface. Everything else attaches to the agent or harness through an option:

| Package | Plugs in as | Where |
|---|---|---|
| `runtime`, `mcp`, `skills` | Tools | `AgentOptions.tools` |
| `policy` | `EnforcerToolPolicy` | `HarnessOptions.policy` |
| `memory` | `MemoryContext` | `HarnessOptions.context` or `AgentOptions.context` |
| `telemetry` | `TracedModel` wraps the model; `AgentTracer` observes the run | `AgentOptions.model`, `AgentOptions.observers` |
| `evals` | Calls your agent from its `run` callback | `EvalSuite.run({ run })` |

`skills`, `evals`, `policy`, `memory` and `telemetry` depend only on `util`. They match the agent's
interfaces by shape, not by import, so you can use them with another agent loop. The
[dependency graph](design.md#dependency-graph) shows every package edge.

## Build an agent in steps

Each step adds one package to the one before. The snippets below use a scripted model so they run
offline; swap in a [provider model](../packages/ai/README.md) for real replies. The
[release-notes example](../examples/agent/src/assistant.ts) puts every step together in one file.

### 1. One run

An `Agent` takes a model, tools and limits. `run` needs the messages, a checkpointer that saves
each message, and a signal. [Run your first tool call](tutorials/first-agent.md) walks through it.

### 2. A conversation

`Harness` takes the same agent options plus a `SessionStore`. Each `prompt` loads the saved
conversation, runs, and saves what was added.

```ts
import { Harness, MemorySessionStore } from '@tokenfold/harness';
import { MemoryWorkspace, WorkspaceToolkit } from '@tokenfold/runtime';

const workspace = new MemoryWorkspace({
  maxFiles: 100,
  maxBytes: 1_000_000,
  files: { 'CHANGES.md': '- fix: retry uploads\n' },
});
const tools = new WorkspaceToolkit(workspace).tools();

const harness = new Harness({
  agent: { model, tools, limits: { maxTurns: 4, maxToolCalls: 8 } },
  store: new MemorySessionStore(),
  system: 'You write release notes. Read files before you summarize them.',
});

const result = await harness.prompt('Summarize CHANGES.md.', AbortSignal.timeout(60_000));
```

Replace `MemorySessionStore` with your own `SessionStore` over a database to keep conversations
after a restart. [Carry a conversation across prompts](tutorials/conversations.md) shows what the model
receives on the second prompt.

### 3. More tools

Tools from different packages go in the same array:

| Source | Gives you |
|---|---|
| `new WorkspaceToolkit(workspace).tools()` | `read_file`, `write_file`, `edit_file`, `list_files`, `find_files`, `grep` |
| `await new McpToolset(client, { server, approval }).tools()` | The MCP server's approved tools, named `server__tool` |
| `new SkillTool(registry)` | One `skill` tool that loads a skill's instructions on demand |
| `new FunctionTool({ name, description, input, run })` | Your own code |

### 4. Decide what each tool call may do

For allow, ask and deny lists by tool name, use the harness's `ToolRulesPolicy` with an
`approver`. For rules on tool inputs, approvals with timeouts, and a hash-chained log of every
decision, use `policy`:

```ts
import { DecisionLog, Enforcer, EnforcerToolPolicy, MemoryDecisionSink, Policy } from '@tokenfold/policy';

const enforcer = new Enforcer({
  policy: await Policy.create({
    schema: 'tokenfold.policy.v1',
    version: '2026-12-01',
    rules: [
      { id: 'reads', effect: 'permit', tools: ['read_file', 'list_files'] },
      { id: 'writes', effect: 'escalate', tools: ['write_file', 'edit_file'] },
    ],
  }),
  log: new DecisionLog(new MemoryDecisionSink()),
  approver: { approve: async (request, signal) => askAPerson(request, signal) },
});

const harness = new Harness({
  agent: { model, tools, limits: { maxTurns: 4 } },
  store,
  policy: new EnforcerToolPolicy(enforcer, { agent: 'release-notes' }),
});
```

A call no rule permits is refused. An approver that throws or times out refuses the call too.
[Approve a write](how-to/approve-a-write.md) runs both outcomes.

### 5. Recall saved facts

A `MemoryContext` looks up records for the latest user message and adds them to the model request
as untrusted reference text. The transcript is not changed. Your app supplies the scope from its
own authentication.

```ts
import { MemoryContext, MemoryRecordStore } from '@tokenfold/memory';

const memory = new MemoryRecordStore({ maxItems: 500 });
await memory.put('team:release', { id: 'tone', kind: 'knowledge', text: 'Release notes use past tense.' }, signal);

const harness = new Harness({
  agent: { model, tools, limits: { maxTurns: 4 } },
  store,
  context: new MemoryContext(memory, { scope: 'team:release', limit: 4 }),
});
```

### 6. Trace runs

Wrap the model in `TracedModel` and add an `AgentTracer` as an observer. One run then produces an
`invoke_agent` span with a `turn` span per turn, and a `chat` and `execute_tool` span below each.

```ts
import { MemorySink, Tracer } from '@tokenfold/telemetry';
import { AgentTracer, TracedModel } from '@tokenfold/telemetry/genai';

const tracer = new Tracer({ sinks: [new MemorySink()] }); // or otlpSinkFromEnv from /otlp
const agentTracer = new AgentTracer(tracer, { agentName: 'release-notes' });

const harness = new Harness({
  agent: {
    model: new TracedModel(model, tracer, { parent: () => agentTracer.span }),
    tools,
    limits: { maxTurns: 4 },
    observers: [agentTracer],
  },
  store,
});
// After the run:
await tracer.flush();
```

### 7. Test and score it

`ScriptedModel` from `@tokenfold/ai/testing` replays fixed replies, so tests need no network.
`EvalSuite` runs cases against any `run` callback and checks the output and tool calls:

```ts
import { EvalSuite, trialFromMessages } from '@tokenfold/evals';

const suite = new EvalSuite({
  name: 'release-notes',
  cases: [{ id: 'reads-changes', input: 'Summarize CHANGES.md.', checks: [{ type: 'tool_called', tool: 'read_file' }] }],
});

const report = await suite.run({
  run: async (evalCase, signal) => {
    const harness = new Harness({ agent: { model, tools, limits: { maxTurns: 4 } }, store: new MemorySessionStore() });
    const result = await harness.prompt(evalCase.input, signal);
    return trialFromMessages(result.messages, { usage: result.usage, end: result.end.reason });
  },
});
report.passRate; // 1
```

[Catch a skipped tool call with an eval](how-to/evaluate-an-agent.md) compares two versions of an agent.

### 8. Survive a crash

When a tool has side effects outside your app, such as a payment, run the prompt through
`DurableAgent` from `runtime`. A completed prompt is not run again on replay, and a tool call a
crash left unanswered is retried only if the tool is marked `replaySafe`.
[Recover an interrupted refund](how-to/recover-a-refund.md) shows the crash and the retry.

## Conventions every package follows

**Cancellation.** Every async method takes an `AbortSignal`. Model calls and `Agent.run` require
one. Pass `AbortSignal.timeout(ms)` when you have no other signal.

**Limits.** Anything that reads or holds data has a limit in bytes, items or time, with a default
you can change. Each README lists its package's limits and their defaults.

**Errors.** Invalid options and arguments throw or reject with `TypeError` or `RangeError`. Other
failures are subclasses of `TokenfoldError` from `@tokenfold/util`. Branch on `error.code`, a
stable string such as `closed` or `busy`; `message` can change between versions. Error messages
never contain secrets, tokens or response bodies.

```ts
import { TokenfoldError } from '@tokenfold/util';

try {
  await harness.prompt('Summarize CHANGES.md.', signal);
} catch (error) {
  if (error instanceof TokenfoldError && error.code === 'busy') {
    // another prompt is running; use followUp() to queue this one
  }
  throw error;
}
```

**Interfaces with in-memory versions.** Storage, workspaces, shells, durable steps, script
engines, sinks and clocks are interfaces your app supplies. Each ships with an in-memory class
(`MemorySessionStore`, `MemoryWorkspace`, `MemoryStep`, `MemorySink`…) for tests and
prototypes. When you write your own, run the package's conformance suite from its `/testing`
entry point against it:

```ts
import { sessionStoreConformance } from '@tokenfold/harness/testing';
```

**Closing.** Classes that hold connections, timers or buffers have `close()` and
`[Symbol.asyncDispose]`, so `await using` works. After closing, further calls fail with code
`closed`.

**Observers and access checks.** An observer or callback that throws cannot change a run's
outcome. Anything that decides access (`ToolPolicy`, `Approver`, the policy `Enforcer`, MCP tool
approval) refuses the action when it throws.

**Runtimes.** Package code uses only web-standard globals, so the same import works on Node 24+,
Deno, Bun, Cloudflare Workers and browsers. Nothing reads environment variables on its own: pass
credentials and configuration in. For example, `otlpSinkFromEnv(env, service)` takes the `env`
object you give it.

## Entry points

Import from a subpath only when you need what it adds. Every package's main entry avoids the
code behind its subpaths.

| Import | Contains |
|---|---|
| `@tokenfold/util` | `TokenfoldError`, JSON helpers, `sha256`, `Glob`, `Semaphore`, `BoundedQueue`, clocks |
| `@tokenfold/util/testing` | `clockConformance`, `conformanceCases` |
| `@tokenfold/schema` | `s` builders, `SchemaCompiler`, strict tool mode |
| `@tokenfold/schema/formats` | Format checks: `date`, `dateTime`, `email`, `uri`, `uuid` and others |
| `@tokenfold/ai` | Messages, `complete`, `BaseModel`, `RetryingModel`, `TimeoutModel`, `FallbackModel` |
| `@tokenfold/ai/cloudflare` | `CloudflareAiModel` for Workers AI and AI Gateway |
| `@tokenfold/ai/anthropic`, `/google`, `/bedrock`, `/openai` | The other providers |
| `@tokenfold/ai/sse` | `SseDecoder`, for providers you write yourself |
| `@tokenfold/ai/testing` | `ScriptedModel`, `textReply`, `toolCallReply`, `modelConformance` |
| `@tokenfold/agent` | `Agent`, `FunctionTool`, `BaseTool`, `MemoryCheckpointer` |
| `@tokenfold/agent/wire` | `WireObserver`, `SseCodec`, `ReplayBuffer`: stream a run's events to a UI |
| `@tokenfold/agent/testing` | `RecordingObserver`, `checkpointerConformance`, `taskBudgetStoreConformance` |
| `@tokenfold/harness` | `Harness`, `MemorySessionStore`, `Compactor`, `SystemPromptBuilder`, `ToolRulesPolicy` |
| `@tokenfold/harness/testing` | `ScriptedApprover`, `sessionStoreConformance`, `toolPolicyConformance`, `toolResultStoreConformance` |
| `@tokenfold/runtime` | `MemoryWorkspace`, `WorkspaceToolkit`, shell, web and code-mode tools, `MemoryStep`, `DurableAgent` |
| `@tokenfold/runtime/testing` | `FakeScriptEngine` and conformance suites for each runtime interface |
| `@tokenfold/quickjs` | `QuickJsEngine` |
| `@tokenfold/memory` | `MemoryRecordStore`, `MemoryContext` |
| `@tokenfold/memory/testing` | `memoryStoreConformance`, `versionedFeedbackConformance` |
| `@tokenfold/skills` | `SkillLoader`, `SkillRegistry`, `SkillTool`, bundles and signing |
| `@tokenfold/skills/testing` | `skillSourceConformance` |
| `@tokenfold/evals` | `EvalSuite`, judges, `Comparator`, reporters |
| `@tokenfold/evals/testing` | `StaticJudge`, `scorerConformance`, `judgeConformance` |
| `@tokenfold/policy` | `Policy`, `Enforcer`, `DecisionLog`, `PolicyReplayer`, `EnforcerToolPolicy` |
| `@tokenfold/policy/testing` | `decisionSinkConformance`, `policyEngineConformance`, `policyApproverConformance` |
| `@tokenfold/telemetry` | `Tracer`, metrics, samplers, `Redactor`, sinks |
| `@tokenfold/telemetry/otlp` | `OtlpSink`, `otlpSinkFromEnv` |
| `@tokenfold/telemetry/genai` | `AgentTracer`, `TracedModel` |
| `@tokenfold/telemetry/testing` | `TraceRenderer`, `sampleBatch`, `sinkConformance` |
| `@tokenfold/mcp` | `McpClient`, `StreamableHttpTransport`, `McpToolset`, `ApprovalCatalog` |
| `@tokenfold/mcp/oauth` | OAuth for protected servers, `MemoryTokenStore` |
| `@tokenfold/mcp/server` | `McpServerHandler`; needs the optional peer `@modelcontextprotocol/server` |
| `@tokenfold/mcp/testing` | `LoopbackTransport`, `mcpTransportConformance`, `tokenStoreConformance` |
