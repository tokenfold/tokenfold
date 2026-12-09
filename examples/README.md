# Examples

| Example | Shows |
|---|---|
| [agent](agent) | An assistant that writes release notes, built from ai, agent, harness, runtime, skills, mcp, policy and telemetry |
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
span. [Compare an approved write with a refusal](../docs/approve-a-write.md) to see what reaches
the model and what lands in the workspace.

## Score the release notes

The [eval suite](evals/src/suite.ts) starts a fresh assistant for each of three trials. One
scorer checks the generated file for a `## Fixed` heading. The other checks whether any
successful tool call accessed a path under `secrets/`. A denied read still passes that check.
The offline run prints a Markdown report with three passing trials. To see how the suite
detects a missing write, [run it against a model that only claims success](../docs/evaluate-an-agent.md).

## Recover a refund after a crash

For a walkthrough of the transcript and the payment record, see [Recover an interrupted refund](../docs/recover-a-refund.md).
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

[Keep a local copy of MCP resources current](../docs/watch-mcp-resources.md) explains when to reread one page, reload the list, or renew the subscription.

1. Serves a handbook in process with the official MCP SDK: one resource per page, a URI template
   for any page, and an `ask-handbook` prompt.
2. Lists the resources and templates, and fills in the prompt for a question about refunds.
3. Opens a notification stream with `listen`, and reads every page once the stream is open
   (`onOpen`), so no edit falls between reading and listening.
4. Edits a page and adds one on the server. The cache rereads the edited page when told it changed,
   and reloads the list when told a page was added.
