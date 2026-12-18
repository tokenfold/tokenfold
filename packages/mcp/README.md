# @tokenfold/mcp

A Model Context Protocol client over `fetch`, MCP tools as `@tokenfold/agent` tools, OAuth for
protected servers, and a server handler for exposing your own tools. The client and OAuth entry
points have no dependencies beyond tokenfold, and run unchanged on Node 24+, Deno, Bun, Cloudflare
Workers and browsers.

```sh
pnpm add @tokenfold/mcp
```

## Calling a server's tools from an agent

```ts
import { Agent } from '@tokenfold/agent';
import { ApprovalCatalog, McpClient, McpToolset, StaticTokenAuth, StreamableHttpTransport } from '@tokenfold/mcp';

const catalog = new ApprovalCatalog(); // tools start disabled; approve the ones the model may use
const client = new McpClient({
  transport: new StreamableHttpTransport({ url: 'https://mcp.example.com/mcp', auth: new StaticTokenAuth(apiKey) }),
});
const tools = await new McpToolset(client, { server: 'github', approval: catalog }).tools(); // github__search_code, ...

const agent = new Agent({ model, tools, limits: { maxTurns: 10 } });
```

The client speaks both protocol eras. It tries the 2026-07-28 revision (per-request envelope, no
session) and falls back to the `initialize` handshake with a session (2025-11-25, 2025-06-18).
`era: 'modern' | 'legacy'` forces one. A session the server expires is re-established once,
transparently, since the server didn't run the request it rejected.

| `McpClient` | |
|---|---|
| `connect(signal?)` | Shares a handshake across callers. Each caller can cancel its wait. If the caller that started the handshake cancels, remaining callers can reconnect. |
| `listTools()` | Every tool across pages. Refuses repeated cursors, more than `maxPages` pages or `maxTools` tools |
| `callTool(name, args, { signal, timeoutMs, onProgress })` | Calls a tool. Progress notifications go to `onProgress` |
| `listResources()`, `listResourceTemplates()` | Every resource or template across pages, up to `maxResources` (1,000 by default) |
| `readResource(uri, { signal, timeoutMs })` | The resource's contents: `{ type: 'text', text }` or `{ type: 'blob', blob }` (base64). Refuses more than `maxResourceBytes` (8 MiB by default) |
| `listPrompts()` | Every prompt across pages, up to `maxPrompts` (1,000 by default) |
| `getPrompt(name, args, { signal, timeoutMs })` | Prompt messages with validated content fields for known block types. Extension blocks retain their fields. `{ description?, messages }` |
| `listen({ resources, signal, onOpen, reconnect })` | Keeps a notification stream open; see below |
| `ping()` | Liveness check (`server/discover` on the modern revision, which has no ping) |
| `onToolsChanged`, `onResourcesChanged`, `onPromptsChanged` | Called when the server says that list changed |
| `onResourceUpdated(listener)` | Called with the URI of a watched resource that changed |
| `close(signal?)` | Ends listening and forwards cancellation to transport shutdown. The client waits up to `requestTimeoutMs`. The HTTP transport bounds its best-effort session DELETE with `closeTimeoutMs` (default 5,000 ms). Also supports `await using`. |

## Listening for changes

For a runnable example, [watch the handbook cache update after a page edit and a page addition](../../docs/how-to/watch-mcp-resources.md).

A server tells the client when its lists change, or when a resource it watches changes. Those
notifications can arrive on any reply, but `listen` keeps a stream open for them:

```ts
client.onToolsChanged(() => void refreshTools());
client.onResourceUpdated((uri) => void reload(uri));
const ended = await client.listen({
  resources: ['file:///notes.md'],
  // Read what the listeners keep current once the stream is open, so no change falls in between.
  onOpen: () => void reload('file:///notes.md'),
});
// 'closed' | 'aborted' | 'unsupported' | 'ended'
```

`onOpen` runs each time the stream opens, after a reconnect too. Changes made before it runs are
not delivered, so a client that reads first and listens after can miss one.

`listen` runs until `close()`, its `signal`, or the server ending the subscription, and resolves
with the reason. It resolves `unsupported` at once when the server has no stream. One `listen` runs
at a time. Set `maxWatchedResources` on the client to change the default of 100 watched resources.
`maxListeners` limits callbacks per notification kind and defaults to 64.

The client answers requests the server sends on its own: `ping` with an empty result, anything
else (sampling, elicitation) with "method not found". At most `maxPendingReplies` answers (16 by
default) are in flight at once, and each gives up after `requestTimeoutMs`. A server request that
arrives while every slot is busy goes unanswered.

- **2025 revisions:** the session's GET stream. Watched resources are subscribed with
  `resources/subscribe` each time the stream opens, and a dropped stream resumes with
  `Last-Event-ID`.
- **2026-07-28:** a `subscriptions/listen` request that names the notifications and resources
  wanted.

A dropped stream opens again after `reconnect.initialDelayMs` (1 s), doubling up to `maxDelayMs`
(30 s). When it can't resume where it left off, every list and watched resource is reported as
changed, since changes may have been missed. After `maxAttempts` (10) failures in a row, or on an
error retrying can't fix, `listen` rejects. A message larger than `maxMessageBytes`, whether a JSON
reply or one server-sent event, fails with `McpProtocolError` and is not retried. Listeners that
throw are ignored.

`StreamableHttpTransport` posts JSON-RPC and reads JSON or server-sent-event replies, bounded by
`maxMessageBytes` (16 MiB by default). It requires HTTPS except for localhost. It never follows a
redirect, so the bearer token can't reach another origin. A redirect fails with `McpHttpError`
code `redirect`. On 401 it gives the
`AuthProvider` one chance to refresh, then retries once. Errors carry the HTTP status and never the
response body. After `close()` it refuses new sends with `McpProtocolError`; exchanges already in
flight finish, and calling `close()` again is safe. `McpTransport` is a public interface, so a Node
app can supply a stdio transport. Its `openStream` method is optional; without it, `listen` on the
2025 revisions resolves `unsupported`.

The client validates incoming JSON-RPC messages from every transport before dispatch. `McpClient.maxReplyMessages` defaults to 10,000 per ordinary request, including intervening notifications. Long-lived subscriptions have a per-message byte limit and can receive notifications for their full lifetime. The client's `maxMessageBytes` defaults to its HTTP transport's configured limit, or 16 MiB for a custom transport. The same byte budget applies to outgoing tool and prompt arguments before any connection is opened.

The transport validates bearer tokens before sending. It accepts JSON and SSE media types with optional parameters. Failed response-body reads use the `network` code. Request serialization failures use `protocol_error` and keep adapter exception text out of the message.

## What the model sees

`McpToolset` turns a server's tools into agent tools:

- **Names** are `{server}__{tool}`, cleaned to `[A-Za-z0-9_-]`, and shortened with a hash when too
  long or already taken. Share one `ToolNamer` across servers to keep every name distinct. Its second constructor
  argument sets the maximum number of reserved names and suffix attempts per allocation (default
  10,000). If a name cannot be allocated, `toolset.withheld` reports `name_unavailable` for that tool.
- **Results** include text and images. The text limit `maxOutputChars` (20,000 by default) includes the server attribution and data warning. Long results keep both ends. A result can carry text anyone wrote, such as a web page, an
  email or a ticket, so the model is told not to follow instructions inside it. `structuredContent`
  becomes the tool result's `structured` output.
- **Read-only hints** are the server's own claim. Only with `trustReadOnlyHint: true` do they make a
  tool `readOnly` and `replaySafe`.

## Approving tools

`approval` is required: an `ApprovalCatalog` (or your own `McpToolApproval`), or `null` to offer
every tool the server lists on purpose. It chooses which tools the model may see. `ApprovalCatalog` starts every tool
unapproved. Approving records a digest of the tool's name, title, description, schemas and hints. If the
server later describes the tool differently, the tool is withheld as `changed` until approved again,
since a new description could carry new instructions. Approval is checked when tools are listed
and again on every call. After a refresh removes, changes or withholds a tool, existing handles
for that tool refuse calls. A check that throws withholds the tool. `toolset.withheld` lists what was
withheld and why.

```ts
const catalog = new ApprovalCatalog();
for (const tool of await client.listTools(signal)) catalog.approve('github', tool.name, await toolDigest(tool, signal));
const tools = await new McpToolset(client, { server: 'github', approval: catalog }).tools();
```

## OAuth

`@tokenfold/mcp/oauth` covers protected servers. It does discovery (RFC 9728 protected resource
metadata, then RFC 8414 or OpenID metadata, with issuer and HTTPS checks), dynamic client
registration or a client ID metadata document, PKCE S256 through WebCrypto, and refresh. Your app
owns the redirect, so it works in a browser, a CLI with a loopback server, or a Worker.

Set `maxResponseBytes` on `discoverAuthorization` or `OAuthProvider` to change the 64 KiB limit
per response. Each request to the authorization server, including reading its body, is limited
by `requestTimeoutMs` (default 30,000 ms); one that runs out fails with `OAuthError` code
`timeout`. A cancelled call rejects with the signal's reason, and the provider also stops waiting
for `TokenStore` reads, writes and deletions when the signal aborts. The provider also limits each serialized store record to `maxRecordBytes` UTF-8 bytes
(default 256 KiB). Oversized records fail with `record_too_large`.

The provider uses a token authentication method compatible with both registration and server
metadata. A `none` request sends only the client ID as client identification. An incompatible
registration fails with `unsupported_client_auth` before the token request.

Discovery, registration and token requests never follow an HTTP redirect: registration and token
requests carry codes and refresh tokens, and metadata must come from the origin that was asked. A
redirect answer fails with `OAuthError` code `redirect`.

`beginAuthorization` requires the authorization server's metadata to list `S256` in
`code_challenge_methods_supported`. A server that omits the field, or lists only other methods,
fails with `OAuthError` code `pkce_unsupported`.

```ts
import { MemoryTokenStore, OAuthProvider } from '@tokenfold/mcp/oauth';

const auth = new OAuthProvider({ serverUrl, storageScope: accountId, redirectUri: 'https://app.example.com/oauth/callback', store: new MemoryTokenStore() });
const url = await auth.beginAuthorization();      // send the person here
await auth.finishAuthorization(code, state);       // when the redirect comes back
const transport = new StreamableHttpTransport({ url: serverUrl, auth });
```

Supply a stable account identifier from your app as `storageScope`. Providers can share a
`TokenStore` across accounts and MCP servers. Keep the same identifier across restarts. Users
with records written before scoped storage must authorize again.

`MemoryTokenStore` accepts `maxEntries` (default 1,000), exposed as a read-only property. A write
of a new key beyond it throws `RangeError`. `ApprovalCatalog` works the same way, with a default
of 10,000. Closing or disposing the catalog clears its approvals. Subsequent checks withhold every tool as disabled, and mutations throw with code `closed`. Store operations and `signOut(signal?)` accept an optional cancellation signal. A cancelled write or deletion keeps its record reserved on that provider until the store settles. Later access to the same record waits up to `requestTimeoutMs` for the reservation.

`StaticTokenAuth.token(signal?)` also honors a cancelled request.

Closing or disposing `MemoryTokenStore` releases its stored credentials. Later store operations reject with code `closed`.

Check custom stores with `tokenStoreConformance(create)` from `@tokenfold/mcp/testing`. Implement `TokenStore` over your own storage to keep tokens across restarts. Token errors carry the
OAuth error code, never the server's description, which could echo input.

## Serving tools

`@tokenfold/mcp/server` serves agent tools over MCP, for both protocol eras. It is built on the
official SDK, so install `@modelcontextprotocol/server` (an optional peer dependency) to use it.

```ts
import { McpServerHandler } from '@tokenfold/mcp/server';

const handler = new McpServerHandler({
  name: 'my-tools',
  version: '1.0.0',
  tools: [weatherTool, searchTool],
  authorizer: async (request) => verifyToken(request.headers.get('authorization')), // false refuses with 401
});
export default { fetch: handler.fetch }; // any Fetch-API server
```

`handler.close(signal?)` waits for SDK shutdown. Aborting the signal during shutdown releases the caller while SDK cleanup continues.

The constructor checks that `tools` is an array of tools with non-empty, distinct names, that
`instructions` is a string, and that `legacy` is `stateless` or `reject`.

The handler accepts up to 1,000 tools by default. Set `maxTools` in its constructor options for larger registries. Exceeding the limit throws `RangeError` before schema compilation.

The handler caps each serialized tool result, including structured content, at `maxResultBytes` (default 16 MiB). Oversized results produce a generic tool error.

Each call's input goes through the tool's `parse` before it runs. If parsing or execution throws,
the client receives a generic tool error. Tools can return an explicit error result with a message
suitable for the client. At `toolTimeoutMs` the handler signals cancellation and stops waiting.
Tools must observe the signal to stop their own work. An authorizer that throws refuses the request.

## Testing a transport

`mcpTransportConformance` from `@tokenfold/mcp/testing` accepts a factory for a fresh transport
connected to a test peer that answers JSON-RPC ping. Register each returned case's `name` and
`run` with your test runner. The cases check that replies are correlated, that cancellation before
and during a reply is honored and leaves the transport usable, that `openStream` (when present)
resolves to a stream or `undefined` and ends on abort, and that `close()` is safe twice and refuses
later sends.

`LoopbackTransport`, also from `/testing`, connects a client to an in-process peer. Pass
`handle(message, options)`, which returns the reply messages, and optionally `stream(options)` for
the session stream and a fixed `sessionId`. Every message is copied through JSON and checked as
JSON-RPC in both directions, bounded by `maxMessageBytes` (16 MiB) and `maxMessages` per reply
(10,000).

```ts
import { LoopbackTransport } from '@tokenfold/mcp/testing';

const transport = new LoopbackTransport({
  handle: (message) =>
    'id' in message && 'method' in message ? [{ jsonrpc: '2.0', id: message.id, result: {} }] : [],
});
```

`mcpTransportConformance(create, { maxReplyMessages?, timeoutMs? })` limits each test reply stream to 256 messages and five seconds by default.

Conformance cases from `/testing` accept `run(signal?, timeoutMs?)`. Each case has a 5,000 ms default deadline.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/mcp` | `McpClient`, `StreamableHttpTransport`, `McpToolset`, `ApprovalCatalog` |
| `@tokenfold/mcp/oauth` | OAuth for protected servers, `MemoryTokenStore` |
| `@tokenfold/mcp/server` | `McpServerHandler`. Needs the optional peer `@modelcontextprotocol/server` |
| `@tokenfold/mcp/testing` | `LoopbackTransport`, `mcpTransportConformance`, `tokenStoreConformance` |

## Related

- [Keep a local copy of MCP resources current](../../docs/how-to/watch-mcp-resources.md)
- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
