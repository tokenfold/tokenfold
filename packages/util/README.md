# @tokenfold/util

Shared building blocks for the other tokenfold packages. It has no dependencies and runs on
Node 24+, Deno, Bun, Cloudflare Workers and browsers.

```sh
pnpm add @tokenfold/util
```

| Export | What it does |
|---|---|
| `TokenfoldError` | Base class for every error tokenfold throws. Has a stable `code` and an optional `cause` |
| `Json`, `JsonObject`, `isJsonObject` | JSON value types and a type guard |
| `copyJson` | Detached JSON copy with the same byte and depth limits as `canonicalJson`, preserving property order and negative zero |
| `canonicalJson` | RFC 8785 canonical JSON, so equal values hash and sign identically |
| `sha256`, `Digest`, `isDigest`, `parseDigest`, `digestEquals` | SHA-256 via WebCrypto with an optional cancellation signal, returning `sha256:<hex>`, with a constant-time compare |
| `Glob`, `globMatch` | `*`, `**` and `?` patterns; every other character is literal. A `**` segment followed by `/` matches zero or more directories, so `**/.env` matches `.env` and `a/b/.env` |
| `Semaphore` | Limits concurrent async tasks; waiting is bounded and abortable. `map` runs a pool of `limit` workers that pull items as they free up |
| `MemoryPromptLock` | In-memory prompt lock for durable transcripts; `close()` rejects waiting and later runs |
| `BoundedQueue` | FIFO buffer that drops the oldest items past its item or size limit and counts drops |
| `Clock`, `SystemClock`, `ManualClock` | Time as a dependency. Both clocks accept a `maxPending` limit (default 10,000). Closing or disposing either releases pending waits and rejects sleeps with code `closed` |
| `safeCall` | Calls an observer so its throws and rejections can't affect the caller |
| `clip`, `base64Encode`, `base64Decode`, `randomId` | Small text and byte helpers |
| `requireString`, `requireInteger`, `requireNumber`, `requireFunction`, `requireOneOf` | Option checks for constructors |

`canonicalJson(value, { maxBytes, maxDepth })` defaults to 16 MiB of UTF-8 output and 256 nested containers. Output beyond the byte budget raises `json_too_large`. Invalid values and property access failures raise `invalid_json`.

`semaphore.map(items, fn, signal)` pulls items lazily, so it never queues more than `limit` tasks and works with any `maxWaiting`. Results keep input order. Each call accepts up to `maxMapItems` items (default 100,000). Reading an extra item closes the iterator and rejects with `map_limit` before its callback runs. The first failure or an abort rejects the promise and stops pulling items; tasks already started keep running.

`BoundedQueue.toArray()` returns a new array of the retained items in FIFO order. The queue keeps the items until drained or evicted.

Closing or disposing a `Semaphore` rejects waiting and future tasks with code `closed`. Tasks already running can finish. Closing or disposing a `BoundedQueue` discards its buffered entries, adds them to `dropped`, and rejects further pushes with code `closed`. If the sizing callback throws, the push fails with code `size_failed` and carries the original cause.

```ts
import { canonicalJson, Semaphore, sha256 } from '@tokenfold/util';

const digest = await sha256(canonicalJson({ b: 1, a: 2 })); // same digest for { a: 2, b: 1 }

const pool = new Semaphore({ limit: 4 });
const pages = await pool.map(urls, (url) => fetch(url).then((r) => r.text()));
```

## Testing

`clockConformance(create)` from `@tokenfold/util/testing` returns the cases every `Clock` must pass: a zero sleep resolves, invalid delays reject with `RangeError`, an abort rejects with the signal's reason, and `close()` (when the clock has one) rejects pending and later sleeps. Register each case's `name` and `run` with your test runner.

```ts
import { clockConformance } from '@tokenfold/util/testing';

for (const check of clockConformance(() => new MyClock())) it(check.name, check.run);
```

`@tokenfold/util/testing` exports `conformanceCases(probes, { timeoutMs?, maxCases? }?)` for up to 10,000 adapter probes by default. Each returned case supports `run(signal?, timeoutMs?)` and has a 5,000 ms default deadline. `clockConformance(create, { timeoutMs? })` uses the same runner.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/util` | Everything in the table above |
| `@tokenfold/util/testing` | `clockConformance` and `conformanceCases`, for checking your own `Clock` |

## Related

- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
