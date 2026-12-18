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
  model: '@cf/zai-org/glm-5.3',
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

All HTTP providers accept `maxResponseBytes` (default 64 MiB) for the successful response stream. Exceeding it raises a non-retryable `ProviderError` with code `response_too_large`. The separate `maxErrorBodyBytes` option controls how many bytes of a failed HTTP response are used for classification (default 16 KiB). Set it to zero to classify from HTTP status and headers alone.

Every HTTP provider also bounds the reply it reads. A reply past a limit raises a non-retryable
`ProviderError` with code `invalid_response`.

| Option | Default | Bounds |
|---|---|---|
| `maxToolCallChars` | 1,000,000 | The JSON arguments of one tool call, in characters |
| `maxToolCalls` | 128 | Tool calls in one reply |
| `maxContentBlocks` | 512 | Content blocks (text, reasoning and tool calls) in one reply |
| `maxRetryAfterMs` | 600,000 (10 minutes) | The delay taken from a `Retry-After` header |

`parseRetryAfter(headers, now?, maxMs?)` takes the same cap as its third argument, and
`parseToolArguments(raw, maxChars?)` takes the argument limit as its second.

API keys and tokens must be visible ASCII (0x21 to 0x7E). Constructors throw a `TypeError` that names
the option and leaves out the value. `checkCredential(value, name)` applies that check for your own
providers. The `headers` option requires HTTP token names. Header values may not contain line breaks or NUL. When a request cannot
be built, for example because a header value is refused, the stream fails with a `ProviderError`
with code `request_failed`. It has no `cause`, because the runtime's message would quote the value.
A tool call that arrives without an id gets a generated `call_…` id, so its result can be matched.

## Other providers

| Import | Class | Credentials | Notes |
|---|---|---|---|
| `@tokenfold/ai/anthropic` | `AnthropicModel` | `apiKey` | Messages API. Signed and redacted thinking round-trips in order. Cache breakpoints on the system prompt, the last tool and the newest user turn (`cacheRetention`) |
| `@tokenfold/ai/google` | `GeminiModel` | `apiKey` | Gemini API. Thought signatures go back unchanged to the same model. `thinkingLevel` on Gemini 3, `thinkingBudget` on 2.5 |
| `@tokenfold/ai/bedrock` | `BedrockModel` | `credentials` (SigV4) or `apiKey` | Converse stream over AWS event-stream framing. Claude thinking and cache points. `SigV4Signer` and `EventStreamDecoder` are exported |
| `@tokenfold/ai/openai` | `OpenAIChatModel` | `apiKey` | OpenAI Chat Completions, with storage off and prompt-cache keys on |
| `@tokenfold/ai/openai` | `ChatCompletionsModel` | `apiKey` (optional) | Any OpenAI-compatible server: OpenRouter, vLLM, Ollama, Groq and others |

```ts
import { BedrockModel } from '@tokenfold/ai/bedrock';

const bedrock = new BedrockModel({
  model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  region: 'us-west-2',
  credentials: async () => ({ accessKeyId, secretAccessKey, sessionToken }), // called before each request
});
```

Bedrock applies `maxEventBytes` to each complete binary frame, including its headers and checksums. Its default frame limit is 16 MiB.

Bedrock checks `endpoint` like every other base URL: HTTPS (plain HTTP only for localhost), with no
credentials, query or fragment. Error frames (`:message-type: error`) map like exception frames:
throttling is a `RateLimitError`, internal and unavailable errors are retryable, and the rest are not.

Bedrock passes the model request signal to its credentials provider and to the protected `BaseModel.finalize` hook. Direct callers can pass a signal to `signer.sign(request, signal?)`. Bedrock signs with WebCrypto, so it runs on every runtime without the AWS SDK.

## Strict tool sampling

Tools marked `strict: 'prefer'` or `'require'` are sampled against their schema by providers that
support it. The schema must first be rewritten into the provider's strict dialect, so pass a
transform:

```ts
import { StrictSchemaTransform } from '@tokenfold/schema';

const model = new AnthropicModel({ apiKey, model: 'claude-opus-5-5', strictTools: new StrictSchemaTransform() });
```

The model removes the nulls that stood for omitted optional arguments before returning a call.
Without a transform, `prefer` tools go as ordinary tools and `require` tools fail the request.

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

Model conformance checks from `@tokenfold/ai/testing` accept caller cancellation via `run(signal?)`. Configure `maxEvents` (default 10,000) and `timeoutMs` (default 5,000) in the second argument to `modelConformance`.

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

A fallback chain accepts up to 64 models by default. Set `maxModels` in the second constructor argument to change the limit.

Retry and fallback act only before the first event arrives. Once a reply has started streaming, an
error passes through, so output the caller has already shown is never repeated. Retries honor a
provider's `Retry-After`. `TimeoutModel` accepts an optional `clock` for testing deadlines.
A timeout aborts the provider request and rejects the pending read even if the provider is still
cleaning up. The first-event deadline includes provider stream setup. An empty stream is a
retryable incomplete reply. Ending a retry or fallback stream early aborts the selected
provider attempt. Provider payload hooks receive the request signal as their second argument. If a hook throws or rejects, the request stops before fetch with a `payload_error`. SigV4 credential acquisition and validation failures raise `invalid_credentials`. Both errors carry the cause and use a generic public message. If a retry jitter callback fails or returns a value outside [0, 1), the retry uses the capped backoff delay.

## Errors

| Error | Meaning | Retryable |
|---|---|---|
| `AuthenticationError` | Credentials refused (401, 403) | no |
| `RateLimitError` | 429, with `retryAfterMs` when the provider gave one | yes |
| `ContextOverflowError` | The request doesn't fit the context window | no; compact and resend |
| `ModelTimeoutError` | No first event, or the stream went quiet | yes |
| `ProviderError` | Anything else; check `retryable`. `code: 'quota_exhausted'` means credits ran out | depends |

Error messages carry the provider and the HTTP status. They never include a response body, which
could echo the prompt or a key.

## Testing

`@tokenfold/ai/testing` provides `ScriptedModel`, which replays scripted replies, plus `textReply` and `toolCallReply`. It also exports `modelConformance(create)`: checks
every `Model` implementation should pass, returned as plain cases for any test runner. One case
checks that a request without an `AbortSignal` is rejected with a `TypeError`. Every built-in model and
decorator passes the suite.

`ScriptedModel(replies, { maxRequests })` retains the most recent 10,000 requests by default. Its `requests` getter copies the request data and preserves each original abort signal. Reply selection and callback indices count all calls, including evicted ones. An exhausted script rejects with `script_exhausted`. Closing or disposing the model releases its request history and later calls reject with `closed`.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/ai` | Messages, `complete`, `BaseModel`, `RetryingModel`, `TimeoutModel`, `FallbackModel` |
| `@tokenfold/ai/cloudflare` | `CloudflareAiModel` for Workers AI and AI Gateway |
| `@tokenfold/ai/anthropic`, `/google`, `/bedrock`, `/openai` | The other providers |
| `@tokenfold/ai/sse` | `SseDecoder`, for a provider you write yourself |
| `@tokenfold/ai/testing` | `ScriptedModel`, `textReply`, `toolCallReply`, `modelConformance` |

## Related

- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
