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
| `sha256`, `Digest`, `isDigest`, `parseDigest`, `digestEquals` | SHA-256 via WebCrypto as `sha256:<hex>`, with a constant-time compare |
| `Glob`, `globMatch` | `*`, `**` and `?` patterns; every other character is literal |
| `Semaphore` | Limits concurrent async tasks; waiting is bounded and abortable |
| `BoundedQueue` | FIFO buffer that drops the oldest items past its item or size limit and counts drops |
| `Clock`, `SystemClock`, `ManualClock` | Time as a dependency; `ManualClock` for tests |
| `safeCall` | Calls an observer so its throws and rejections can't affect the caller |
| `clip`, `base64Encode`, `base64Decode`, `randomId` | Small text and byte helpers |
| `requireString`, `requireInteger`, `requireNumber`, `requireFunction`, `requireOneOf` | Option checks for constructors |

```ts
import { canonicalJson, Semaphore, sha256 } from '@tokenfold/util';

const digest = await sha256(canonicalJson({ b: 1, a: 2 })); // same digest for { a: 2, b: 1 }

const pool = new Semaphore({ limit: 4 });
const pages = await pool.map(urls, (url) => fetch(url).then((r) => r.text()));
```
