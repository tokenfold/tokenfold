# @tokenfold/ai

Provider-neutral messages and streaming models for TypeScript. Providers are thin `fetch` clients,
not vendor SDKs, so they run unchanged on Node 24+, Deno, Bun, Cloudflare Workers and browsers.

```sh
pnpm add @tokenfold/ai
```

## Cloudflare Workers AI and AI Gateway

`CloudflareAiModel` calls Cloudflare's AI REST API. That one endpoint serves Workers AI models and
every model AI Gateway routes to. Your Cloudflare API token is the only credential: third-party
models are billed through Unified Billing or the provider keys stored on your gateway.

```ts
import { complete, userMessage } from '@tokenfold/ai';
import { CloudflareAiModel } from '@tokenfold/ai/cloudflare';

// A Workers AI model
const kimi = new CloudflareAiModel({
  accountId: env.CF_ACCOUNT_ID,
  apiToken: env.CF_API_TOKEN,
  model: '@cf/moonshotai/kimi-k2.6',
});

// Any model through a named gateway, with caching and log metadata
const claude = new CloudflareAiModel({
  accountId: env.CF_ACCOUNT_ID,
  apiToken: env.CF_API_TOKEN,
  model: 'anthropic/claude-sonnet-4-5',
  gateway: { id: 'production', cacheTtl: 3600, metadata: { team: 'support' } },
});

const { message, usage } = await complete(claude, {
  messages: [userMessage('What is Cloudflare?')],
  signal: AbortSignal.timeout(60_000),
});
```

| `gateway` option | Header | Effect |
|---|---|---|
| `id` | `cf-aig-gateway-id` | The gateway to route through; the account default otherwise |
| `cacheTtl`, `skipCache`, `cacheKey` | `cf-aig-cache-ttl`, `cf-aig-skip-cache`, `cf-aig-cache-key` | Response caching |
| `collectLog` | `cf-aig-collect-log` | Turn logging on or off for these requests |
| `metadata` | `cf-aig-metadata` | Log metadata, for analytics and spend limits |
| `requestTimeoutMs`, `maxAttempts`, `retryDelayMs`, `backoff` | `cf-aig-request-timeout`, `cf-aig-max-attempts`, `cf-aig-retry-delay`, `cf-aig-backoff` | Gateway-side timeouts and retries |

When a request has a `cacheKey`, it is sent as `x-session-affinity`. That routes a conversation to
the same Workers AI instance, so the prompt cache is reused. Set `sessionAffinity: false` to turn
this off.

## Other providers

| Import | Class | For |
|---|---|---|
| `@tokenfold/ai/openai` | `OpenAIChatModel` | OpenAI Chat Completions, with storage off and prompt-cache keys on |
| `@tokenfold/ai/openai` | `ChatCompletionsModel` | Any OpenAI-compatible server: OpenRouter, vLLM, Ollama, Groq and others |

Anthropic, Google and Bedrock adapters are next.

## Streaming

`model.stream(request)` yields events. The deltas are for showing progress. The final `done` event
carries the completed message, which is the one that counts.

```ts
for await (const event of model.stream({ messages, tools, signal })) {
  if (event.type === 'text') process.stdout.write(event.text);
  if (event.type === 'done') history.push(event.message);
}
```

Messages are lists of ordered parts: `text`, `image`, `reasoning` and `tool_call`. Reasoning is only
sent back to the model that produced it. A tool call whose arguments aren't a JSON object, or that
the output limit cut off, carries an `argumentsError` instead of throwing. An agent reports that
error to the model and doesn't run the tool.

## Retry, timeouts and fallback

Cross-cutting behavior wraps any model:

```ts
import { FallbackModel, RetryingModel, TimeoutModel } from '@tokenfold/ai';

const model = new RetryingModel(
  new FallbackModel([
    new TimeoutModel(claude, { firstEventMs: 20_000, idleMs: 60_000 }),
    new TimeoutModel(kimi, { firstEventMs: 20_000, idleMs: 60_000 }),
  ]),
  { maxRetries: 3 },
);
```

Retry and fallback act only before the first event arrives. Once a reply has started streaming, an
error passes through, so output the caller has already shown is never repeated. Retries honor a
provider's `Retry-After`.

## Errors

| Error | Meaning | Retryable |
|---|---|---|
| `AuthenticationError` | Credentials refused (401, 403) | no |
| `RateLimitError` | 429, with `retryAfterMs` when the provider gave one | yes |
| `ContextOverflowError` | The request doesn't fit the context window | no; compact and resend |
| `ModelTimeoutError` | No first event, or the stream went quiet | yes |
| `ProviderError` | Anything else; check `retryable` | depends |

Error messages carry the provider and the HTTP status. They never include a response body, which
could echo the prompt or a key.

## Testing

`@tokenfold/ai/testing` provides `ScriptedModel`, which replays scripted replies and records every
request, plus `textReply` and `toolCallReply`. It also exports `modelConformance(create)`: checks
every `Model` implementation should pass, returned as plain cases for any test runner.
