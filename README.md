# tokenfold

Small TypeScript packages for building AI agents. Each package does one thing, has no runtime
dependencies, and runs unchanged on Node 24+, Deno, Bun, Cloudflare Workers and browsers.

| Package | Status | What it does |
|---|---|---|
| [`@tokenfold/util`](packages/util) | ready | Errors, canonical JSON, sha256, globs, a semaphore, a bounded queue, clocks |
| [`@tokenfold/schema`](packages/schema) | ready | JSON Schema validation, typed builders, strict tool mode |
| [`@tokenfold/ai`](packages/ai) | ready | Messages, streaming models; Cloudflare Workers AI and AI Gateway, Anthropic, Gemini, Bedrock and OpenAI-compatible providers; retry and fallback |
| [`@tokenfold/agent`](packages/agent) | ready | The agent loop: tools, gates, budgets, checkpoints, resume, a run-event stream for UIs |
| [`@tokenfold/harness`](packages/harness) | ready | Sessions, compaction, system prompts, tool policy and approvals, steering and follow-ups |
| [`@tokenfold/runtime`](packages/runtime) | ready | Workspace, shell, script engine and durable-step interfaces |
| [`@tokenfold/skills`](packages/skills) | ready | SKILL.md loading, discovery, signed bundles |
| [`@tokenfold/evals`](packages/evals) | ready | Eval suites, checks, LLM judges, A/B comparison |
| [`@tokenfold/policy`](packages/policy) | ready | Rule-based tool authorization, approvals, a hash-chained decision log |
| [`@tokenfold/telemetry`](packages/telemetry) | ready | Spans, metrics, OTLP export, GenAI conventions |
| `@tokenfold/mcp` | planned | MCP client over fetch, MCP tools as agent tools, OAuth, server handler |
| [`@tokenfold/quickjs`](packages/quickjs) | ready | A QuickJS script engine for code mode |

The design is in [docs/design.md](docs/design.md). Contributor rules are in [AGENTS.md](AGENTS.md).

## Development

```sh
pnpm install
pnpm check       # lint, types, portability
pnpm test        # Node
pnpm test:bun    # Bun, if installed
pnpm test:all    # Node 24, Node 26, Bun and Deno in Docker
```
