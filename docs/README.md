# tokenfold docs

New to tokenfold? Run [your first tool call](tutorials/first-agent.md), then read
[Use the packages together](using-the-packages.md) to see which packages your app needs.

## Tutorials

Run these in order in a tokenfold checkout. Each one builds on the last.

| Tutorial | You learn to |
|---|---|
| [Run your first tool call](tutorials/first-agent.md) | Define a tool, run the agent loop with a scripted model, read the result |
| [Carry a conversation across prompts](tutorials/conversations.md) | Keep history in a session, inspect what the model receives, queue a second message |

## How-to guides

| Guide | Packages |
|---|---|
| [Approve a write before it changes the workspace](how-to/approve-a-write.md) | harness, policy, runtime |
| [Catch a skipped tool call with an eval](how-to/evaluate-an-agent.md) | evals |
| [Recover an interrupted refund](how-to/recover-a-refund.md) | runtime (`DurableAgent`) |
| [Keep a local copy of MCP resources current](how-to/watch-mcp-resources.md) | mcp |

The [examples](../examples/README.md) behind these guides run offline with a scripted model.

## Using the packages

[Use the packages together](using-the-packages.md) covers which package does which job, how they
plug into each other, the conventions they share (signals, limits, errors, conformance suites)
and every entry point.

Each package README is the reference for that package's options, limits and testing helpers:

| Package | Reference |
|---|---|
| `@tokenfold/util` | [packages/util](../packages/util/README.md) |
| `@tokenfold/schema` | [packages/schema](../packages/schema/README.md) |
| `@tokenfold/ai` | [packages/ai](../packages/ai/README.md) |
| `@tokenfold/agent` | [packages/agent](../packages/agent/README.md) |
| `@tokenfold/harness` | [packages/harness](../packages/harness/README.md) |
| `@tokenfold/runtime` | [packages/runtime](../packages/runtime/README.md) |
| `@tokenfold/quickjs` | [packages/quickjs](../packages/quickjs/README.md) |
| `@tokenfold/memory` | [packages/memory](../packages/memory/README.md) |
| `@tokenfold/skills` | [packages/skills](../packages/skills/README.md) |
| `@tokenfold/evals` | [packages/evals](../packages/evals/README.md) |
| `@tokenfold/policy` | [packages/policy](../packages/policy/README.md) |
| `@tokenfold/telemetry` | [packages/telemetry](../packages/telemetry/README.md) |
| `@tokenfold/mcp` | [packages/mcp](../packages/mcp/README.md) |

## Design

For contributors and anyone proposing a public API change:

- [Package design](design.md): responsibilities, public API shapes, the dependency graph and
  settled questions.
- [Original audit](archive/audit.md): the Phase 1 comparison of pi, felix and stateway that the design
  started from. Kept as a record; the design document and the code supersede it.
- [AGENTS.md](../AGENTS.md): rules for package code and the checks to run.
