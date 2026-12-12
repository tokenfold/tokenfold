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
| `canonicalJson` | RFC 8785 canonical JSON, so equal values hash and sign identically |
| `sha256`, `Digest`, `isDigest`, `parseDigest`, `digestEquals` | SHA-256 via WebCrypto with an optional cancellation signal, returning `sha256:<hex>`, with a constant-time compare |
| `Glob`, `globMatch` | `*`, `**` and `?` patterns; every other character is literal |
| `Semaphore` | Limits concurrent async tasks; waiting is bounded and abortable |
| `BoundedQueue` | FIFO buffer that drops the oldest items past its item or size limit and counts drops |
| `Clock`, `SystemClock`, `ManualClock` | Time as a dependency. Both clocks accept a `maxPending` limit (default 10,000). Closing or disposing either releases pending waits and rejects sleeps with code `closed` |
| `safeCall` | Calls an observer so its throws and rejections can't affect the caller |
| `clip`, `base64Encode`, `base64Decode`, `randomId` | Small text and byte helpers |
| `requireString`, `requireInteger`, `requireNumber`, `requireFunction`, `requireOneOf` | Option checks for constructors |

`canonicalJson(value, { maxBytes, maxDepth })` defaults to 16 MiB of UTF-8 output and 256 nested containers. Output beyond the byte budget raises `json_too_large`. Invalid values and property access failures raise `invalid_json`.

Closing or disposing a `Semaphore` rejects waiting and future tasks with code `closed`. Tasks already running can finish. Closing or disposing a `BoundedQueue` discards its buffered entries, adds them to `dropped`, and rejects further pushes with code `closed`. If the sizing callback throws, the push fails with code `size_failed` and carries the original cause.

```ts
import { canonicalJson, Semaphore, sha256 } from '@tokenfold/util';

const digest = await sha256(canonicalJson({ b: 1, a: 2 })); // same digest for { a: 2, b: 1 }

const pool = new Semaphore({ limit: 4 });
const pages = await pool.map(urls, (url) => fetch(url).then((r) => r.text()));
```
