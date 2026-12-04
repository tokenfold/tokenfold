# Examples

| Example | Shows |
|---|---|
| [agent](agent) | An assistant that writes release notes, built from ai, agent, harness, runtime, skills, mcp, policy and telemetry |
| [evals](evals) | An eval suite over that assistant, scoring its tool use and the file it wrote |
| [durable](durable) | A refund assistant on `DurableAgent` that survives a crash without refunding twice |

All of them run offline with a scripted model:

```sh
node examples/agent/src/main.ts
node examples/evals/src/main.ts
node examples/durable/src/main.ts
# or: bun examples/agent/src/main.ts · deno run -A examples/agent/src/main.ts
```

To run the agent and evals examples against a real model, set `CF_ACCOUNT_ID` and `CF_API_TOKEN`. That uses a Workers AI
model through Cloudflare's AI REST API. Set `CF_MODEL` to choose another, such as
`anthropic/claude-sonnet-4-5` through AI Gateway.

What the agent example does, in one prompt:

1. Loads the `release-notes` skill, which is listed in the system prompt.
2. Reads `CHANGES.md`, and looks up an issue on an issue tracker served over MCP.
3. Tries to read `secrets/api-key.txt`, which policy forbids. The workspace also hides `secrets/`
   from every tool, so listings and searches never show it.
4. Writes `RELEASE_NOTES.md`, which policy sends to the approver first.
5. Answers.

Every decision lands in a hash-chained log, and every run, turn, model call and tool call becomes a
span.

What the durable example does:

1. Looks up an order with a read-only, replay-safe tool.
2. Issues a refund. The tool passes the call's `operationId` to the payments service as an
   idempotency key.
3. The process "crashes" after the refund went through, before its result was saved.
4. A new process runs the same request again. The message is not added twice, and the refund is
   recorded as having an unknown outcome instead of running again.
5. The model checks the order, sees the refund, and answers without refunding twice.
6. Retrying the finished request returns the recorded summary without asking the model.
