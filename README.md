# tokenfold

Small TypeScript packages for building AI agents. The packages run on Node 24+, Deno, Bun, Cloudflare Workers
and browsers. Start with the agent loop and add sessions, policy or telemetry as your app needs them.

[Run your first tool call](docs/tutorials/first-agent.md) with a scripted model, then
[carry a conversation across prompts](docs/tutorials/conversations.md) and inspect the history sent to the model.
[Run the release-notes assistant](examples/README.md), [approve or refuse its write](docs/how-to/approve-a-write.md), and [test whether it wrote the file](docs/how-to/evaluate-an-agent.md).
For tools with external side effects, [recover an interrupted refund](docs/how-to/recover-a-refund.md).

[Use the packages together](docs/using-the-packages.md) shows which packages an app needs and how
they connect. The [docs index](docs/README.md) lists every guide and package reference.

| Package | Status | What it does |
|---|---|---|
| [`@tokenfold/util`](packages/util) | ready | Errors, canonical JSON, sha256, globs, a semaphore, a bounded queue, clocks |
| [`@tokenfold/schema`](packages/schema) | ready | JSON Schema validation, typed builders, strict tool mode |
| [`@tokenfold/ai`](packages/ai) | ready | Messages, streaming models; Cloudflare Workers AI and AI Gateway, Anthropic, Gemini, Bedrock and OpenAI-compatible providers; retry and fallback |
| [`@tokenfold/agent`](packages/agent) | ready | The agent loop: tools, gates, budgets, checkpoints, resume, a run-event stream for UIs |
| [`@tokenfold/harness`](packages/harness) | ready | Sessions, compaction, system prompts, tool policy and approvals, steering and follow-ups |
| [`@tokenfold/runtime`](packages/runtime) | ready | Workspace, shell, script engine and durable-step interfaces |
| [`@tokenfold/memory`](packages/memory) | ready | Scoped retrieval, expiry and feedback |
| [`@tokenfold/skills`](packages/skills) | ready | SKILL.md loading, discovery, signed bundles |
| [`@tokenfold/evals`](packages/evals) | ready | Eval suites, checks, LLM judges, A/B comparison |
| [`@tokenfold/policy`](packages/policy) | ready | Rule-based tool authorization, approvals, a hash-chained decision log |
| [`@tokenfold/telemetry`](packages/telemetry) | ready | Spans, metrics, OTLP export, GenAI conventions |
| [`@tokenfold/mcp`](packages/mcp) | ready | MCP client over fetch, MCP tools as agent tools, OAuth, server handler |
| [`@tokenfold/quickjs`](packages/quickjs) | ready | A QuickJS script engine for code mode |

## Install

The packages are published to GitHub Packages, not npmjs.com. Point the `@tokenfold` scope at
it in your project's `.npmrc`:

```ini
@tokenfold:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

GitHub Packages requires a token even for public packages: a personal access token (classic) with
`read:packages`, or `GITHUB_TOKEN` in GitHub Actions. Then install as usual:

```sh
pnpm add @tokenfold/agent @tokenfold/ai
```

## Examples

The [examples guide](examples/README.md) includes four runnable projects. Follow a release-notes
assistant through policy checks and approvals, score its work with an eval suite, recover a refund
after a simulated crash, or [keep a local cache in sync with an MCP server](docs/how-to/watch-mcp-resources.md).

The design is in [docs/design.md](docs/design.md). Contributor rules are in [AGENTS.md](AGENTS.md).

## Development

```sh
pnpm install
pnpm check       # lint, types, portability
pnpm test        # Node
pnpm test:bun    # Bun, if installed
pnpm test:workerd # portable conformance suites in the local Workers runtime
pnpm test:all    # Node 24/26, Bun and Deno in Docker, plus workerd conformance
pnpm exec playwright-core install firefox webkit  # once for the browser checks
pnpm test:dist   # the packed packages on Node, workerd, Chrome, Firefox and WebKit
pnpm test:dist:runtimes  # the packed packages on Node 24, Node 26, Bun and Deno in Docker
```
