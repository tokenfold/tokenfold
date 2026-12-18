# Examples

| Example | Shows |
|---|---|
| [agent](agent) | An assistant that writes release notes, built from ai, agent, harness, memory, runtime, skills, mcp, policy and telemetry |
| [evals](evals) | An eval suite over that assistant, scoring its tool use and the file it wrote |
| [durable](durable) | A refund assistant on `DurableAgent` that survives a crash without refunding twice |
| [mcp](mcp) | An MCP client that reads a handbook's resources and prompts, and keeps a local copy current through change notifications |

From the repository root, use Node 24+ and run `pnpm install` once to link the workspace
packages. The agent, evals and durable examples can run with a scripted model. Leave
`CF_ACCOUNT_ID` and `CF_API_TOKEN` unset for the offline path. The MCP example connects
to an in-process handbook server and runs without a model.

```sh
node examples/agent/src/main.ts
node examples/evals/src/main.ts
node examples/durable/src/main.ts
node examples/mcp/src/main.ts
# or: bun examples/agent/src/main.ts · deno run -A examples/agent/src/main.ts
```

To run the agent and evals examples against a real model, set `CF_ACCOUNT_ID` and `CF_API_TOKEN`. That uses a Workers AI
model through Cloudflare's AI REST API. Set `CF_MODEL` to choose another, such as
`anthropic/claude-sonnet-4-5` through AI Gateway.

## Follow the release-notes run

The [assistant setup](agent/src/assistant.ts) wires the tools, policy, session and tracer together.
The [offline script](agent/src/scripted.ts) supplies the model replies for one prompt.

1. Loads the `release-notes` skill, which is listed in the system prompt.
2. Reads `CHANGES.md`, and looks up an issue on an issue tracker served over MCP.
3. Tries to read `secrets/api-key.txt`, which policy forbids. The workspace also hides `secrets/`
   from every tool, so listings and searches never show it.
4. Writes `RELEASE_NOTES.md`, which policy sends to the approver first.
5. Answers.

Every decision lands in a hash-chained log, and every run, turn, model call and tool call becomes a
span. [Compare an approved write with a refusal](../docs/how-to/approve-a-write.md) to see what reaches
the model and what lands in the workspace.

An interactive host can pass `ask` to `createAssistant` to let the model ask a question.
The callback receives the question, optional choices and an abort signal. Return the user's
answer and dismiss the prompt when the signal aborts. The default wait is 60 seconds,
configurable with `askTimeoutMs`. The offline example runs without an input prompt.

### Reuse reviewed information across sessions

Pass `memory: { retriever, scope, limit: 1, onReferences }` to `createAssistant`.
Use a shared [memory store](../packages/memory) for the retriever and choose the scope
from the authenticated account. The host uses `rateIfCurrent` so a delayed review cannot rate a replacement record. A new
session in the same scope will see the updated ranking even with a fresh transcript.

Run `node --test examples/agent/test/memory.test.ts` to see the assistant select a
different release audience after feedback and reload corrected knowledge on resume.

### Keep a task list and working notes

Pass a dedicated `sessionWorkspace` to `createAssistant` to enable `todo` and
`context_notes`. Each conversation owns its workspace. To resume after a restart,
reopen that workspace and the conversation’s `SessionStore`. The host controls
retention and can read `todo.json` to display progress.

Both tools read with `{}` and return `{ version, value }`. Create with
`{ value }`, then pass the returned version when replacing the value. A stale
write asks the agent to reread. The task list holds up to 32 entries with
`text` and a status of `pending`, `in_progress` or `done`. Working notes hold up
to 8,000 characters. Replace the list with `[]` or notes with `""` to clear them.
Earlier tool calls and results remain in the conversation history.

### Compare tool declarations

Pass `selector: releaseNotesSelector` to `createAssistant` to try selection. On each turn,
the example checks the latest user message. Task, checklist and todo requests expose
`todo`. Requests for saved, working, session or context notes expose `context_notes`.
The assistant keeps its other configured tools available, including `ask` and the tools
for writing release notes. Selection is opt-in because these English phrases cover only
the example workflows.

Run the offline comparison from the repository root:

```sh
node --test examples/agent/test/tool-selection.test.ts
```

Each case uses the same scripted replies and initial state with selection on and off.
The test counts UTF-8 bytes in the serialized tool declarations across all model requests.
It checks the release file, approval decisions and retrieved notes. Provider token counts,
latency and live-model task quality require a separate measurement.

### Delegate a changelog review

Pass `reviewModel` to `createAssistant` to register `review_changelog`. The parent waits
for the reviewer to read `CHANGES.md` and return candidate entries. The child receives a
fresh conversation and one tool, `read_changelog`, whose path is fixed by the host. The
parent can use the entries in a draft. Writing the release file still requires approval.

```sh
node --test examples/agent/test/changelog-review.test.ts
```

## Score the release notes

The [eval suite](evals/src/suite.ts) starts a fresh assistant for each of three trials. One
scorer checks the generated file for a `## Fixed` heading. The other checks whether any
successful tool call accessed a path under `secrets/`. A denied read still passes that check.
The offline run prints a Markdown report with three passing trials. To see how the suite
detects a missing write, [run it against a model that only claims success](../docs/how-to/evaluate-an-agent.md).

## Recover a refund after a crash

For a walkthrough of the transcript and the payment record, see [Recover an interrupted refund](../docs/how-to/recover-a-refund.md).
Follow the [request and retry](durable/src/main.ts) alongside the [refund tool and storage](durable/src/refunds.ts).

1. Looks up an order with a read-only, replay-safe tool.
2. Issues a refund. The tool passes the call's `operationId` to the payments service as an
   idempotency key.
3. The process "crashes" after the refund went through, before its result was saved.
4. A new process runs the same request again. The message is not added twice, and the refund is
   recorded as having an unknown outcome instead of running again.
5. The model checks the order, sees the refund, and answers without refunding twice.
6. Retrying the finished request returns the recorded summary without asking the model.

## Keep a handbook cache current

[Keep a local copy of MCP resources current](../docs/how-to/watch-mcp-resources.md) explains when to reread one page, reload the list, or renew the subscription.

1. Serves a handbook in process with the official MCP SDK: one resource per page, a URI template
   for any page, and an `ask-handbook` prompt.
2. Lists the resources and templates, and fills in the prompt for a question about refunds.
3. Opens a notification stream with `listen`, and reads every page once the stream is open
   (`onOpen`), so no edit falls between reading and listening.
4. Edits a page and adds one on the server. The cache rereads the edited page when told it changed,
   and reloads the list when told a page was added.
