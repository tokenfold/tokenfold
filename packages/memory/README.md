# @tokenfold/memory

Keep selected facts and procedures across sessions. The application supplies an authenticated
scope and decides which observations to save. The package depends only on `@tokenfold/util`.

```sh
pnpm add @tokenfold/memory
```

```ts
import { MemoryContext, MemoryRecordStore, type MemoryReference } from '@tokenfold/memory';

const store = new MemoryRecordStore({ maxItems: 500, ttlMs: 86_400_000 });
await store.put(scope, {
  id: 'release',
  kind: 'workflow',
  text: 'Run the packed consumer tests before publishing a release.',
}, signal);

let selected: readonly MemoryReference[] = [];
const context = new MemoryContext(store, {
  scope,
  limit: 4,
  onReferences(_ids, references) { selected = references; },
});
```

Pass `context` to the agent or harness. It looks up the latest user message and inserts untrusted
reference text immediately before that message in the model request. When the harness has
summarized the question, retrieval still uses the original question and places references
after the summary and any retained instructions. Successful overflow recovery repeats
retrieval and reports the selection again before the retry. The transcript stays
unchanged. The default query limit is 1,024 characters and the default reference limit is
4,096 characters. Use `maxQueryChars` and `maxChars` to change them.

## Rating retrieved records

Use one observer per conversation. `onReferences(ids, references)` runs before inference.
The first argument lists all included record IDs. The second contains the subset with
versions, each represented by `{ id, version }`. Both arrays follow display order and
are empty when nothing fits. IDs and versions stay out of the reference text. Observer
errors are ignored.

Save the references alongside the answer being reviewed. Inclusion alone cannot tell
you whether the model used a reference. Once a reviewer confirms that the release
procedure was helpful, apply the rating to the version they saw.

```ts
const reviewed = selected.find(ref => ref.id === 'release');
if (reviewed) await store.rateIfCurrent(scope, reviewed, true, signal);
```

Every `put` issues a new version, even if the text is unchanged. `rateIfCurrent` returns
`false` when the record was replaced, forgotten or expired. Discard that stale rating.
Ratings leave the version unchanged. Use `rate(scope, id, useful, signal)` when the
rating intentionally applies to whichever version is current.

Custom retrievers can omit versions. Use nonempty IDs and versions of up to 256 characters.
Adapters offering `VersionedMemoryFeedback` must compare the scope, ID, version and
expiry in the same transaction as the rating update. Test the adapter with
`versionedFeedbackConformance` from `@tokenfold/memory/testing`.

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

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/memory` | `MemoryRecordStore`, `MemoryContext` |
| `@tokenfold/memory/testing` | `memoryStoreConformance`, `versionedFeedbackConformance` |

## Related

- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
