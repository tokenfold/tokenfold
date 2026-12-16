# @tokenfold/memory

Keep selected facts and procedures across sessions. The application supplies an authenticated
scope and decides which observations to save. The package depends only on `@tokenfold/util`.

```ts
import { MemoryContext, MemoryRecordStore } from '@tokenfold/memory';

const store = new MemoryRecordStore({ maxItems: 500, ttlMs: 86_400_000 });
await store.put(scope, {
  id: 'release',
  kind: 'workflow',
  text: 'Run the packed consumer tests before publishing a release.',
}, signal);

let selected: readonly string[] = [];
const context = new MemoryContext(store, {
  scope,
  limit: 4,
  onReferences(ids) { selected = ids; },
});
```

Pass `context` to the agent or harness. It looks up the latest user message and inserts untrusted
reference text immediately before that message in the model request. The transcript stays
unchanged. The default query limit is 1,024 characters and the default reference limit is
4,096 characters. Use `maxQueryChars` and `maxChars` to change them.

## Rating retrieved records

Use one observer per conversation. Each successful preparation reports the IDs that fit
in the reference message, in display order. An empty selection reports `[]`. The callback
runs before inference, so it cannot tell you whether the model used a reference. Rate a
record only after verifying its usefulness. For example, after a reviewer confirms that
the release procedure was helpful, the application can run the following check.

```ts
if (selected.includes('release')) await store.rate(scope, 'release', true, signal);
```

The observer receives IDs only. IDs stay out of the model request. Observer errors are
ignored. With a custom retriever, use nonempty IDs of up to 256 characters.
[The release assistant tests](../../examples/agent/test/memory.test.ts) show feedback
changing retrieval across sessions and a correction taking effect after a restart.

## Storage and retrieval

- `put` replaces the record with that scope and ID, refreshes expiry and resets feedback.
  Kinds are `knowledge`, `entity` and `workflow`. The optional fourth argument shortens the TTL.
- `search` ranks matches by the fraction of unique query terms present. Use `kind`, `minScore`
  and `limit` to narrow the results. Positive and negative ratings break ties. Feedback is
  bounded from −100 to 100. Applications can rate the records they used after evaluating an outcome.
- `get` and `forget` use exact scope and ID. All operations check the optional `MemoryPolicy`.
  A policy exception denies access. Keep the scope outside model-controlled input.
- Defaults are 1,024 items, 8,192 characters per record or search, at most 32 results and a
  30-day lifetime. Configure `maxItems`, `maxChars`, `maxResults` and `ttlMs`. Expired entries
  are removed on access. A full store refuses new keys. Closing the store releases its contents.

Use a persistent `MemoryStore` for process restarts. Run `memoryStoreConformance` from
`@tokenfold/memory/testing` against an empty instance. A custom `MemoryRetriever` can supply
embedding-based search without changing context assembly.
