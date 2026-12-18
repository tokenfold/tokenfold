# Keep a local copy of MCP resources current

A handbook has two kinds of changes. Editing the refund policy changes the contents of a
known URI. Adding a returns policy changes the list of available URIs. The handbook
example handles both and lets you inspect the local copy after each change.

## Run the handbook

From a tokenfold checkout with Node 24+, run `pnpm install` at the repository root, then:

```sh
node examples/mcp/src/main.ts
```

The client sends requests directly to an in-process server through an injected `fetch`.
The `ask-handbook` prompt printed near the start includes the original $50 refund limit.
It is a snapshot assembled by the server. After the demo edits the refund page and adds
a returns page, the cache prints:

```text
Cached pages after the edits:
  docs://handbook/refunds: - Up to $100 without approval.
  docs://handbook/shipping: - Orders ship within two business days.
  docs://handbook/returns: - Returns are accepted within 30 days.

Stopped listening: aborted.
```

## Choose what to refresh

The [cache implementation](../../examples/mcp/src/handbook-cache.ts) registers handlers before
calling `client.listen`. Each handler starts a different read.

| Event | How the cache responds |
|---|---|
| The stream opens | `onOpen` starts a fresh list and reads every listed page. It does this on reconnect too, so it can pick up edits made while disconnected. |
| A watched URI changes | `onResourceUpdated` receives the URI and calls `readResource` for that page. The cache replaces its text after the read succeeds. |
| The resource list changes | `onResourcesChanged` triggers a fresh list. The cache drops missing URIs and reads the pages in the new list, including newly discovered pages. |

The initial list passed to `watch` selects the URIs to subscribe to. The load in `onOpen`
populates the cache once the stream is ready. Reading the contents only before opening the
stream would leave a window in which an edit could go unseen.

**Discovering a page and subscribing to it are separate operations.** The list change
brings the new returns page into the cache. Its URI is still absent from the original
subscription. To follow later edits to that page, end the current watch and start a new
one with the updated URI list. The client accepts one active listener stream at a time.

## Wait for an update and stop the watch

The [runner](../../examples/mcp/src/main.ts) keeps the promise returned by `cache.watch`
and waits until the expected page appears or its text changes. It then awaits
`cache.settled()` to drain refreshes already in progress. Calling `settled()` immediately
after a server edit can return before the notification has reached the client.

The runner aborts the watch, awaits its `aborted` result, and closes the client and server.
If a server returns `unsupported`, an application can explicitly call `cache.load(signal)`
to take a snapshot. The [MCP client reference](../../packages/mcp/README.md#listening-for-changes)
covers stream endings and reconnect behavior.
