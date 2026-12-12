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
| `getPrompt(name, args, { signal, timeoutMs })` | The prompt filled in with string arguments: `{ description?, messages }` |
| `listen({ resources, signal, onOpen, reconnect })` | Keeps a notification stream open; see below |
| `ping()` | Liveness check (`server/discover` on the modern revision, which has no ping) |
| `onToolsChanged`, `onResourcesChanged`, `onPromptsChanged` | Called when the server says that list changed |
| `onResourceUpdated(listener)` | Called with the URI of a watched resource that changed |
| `close(signal?)` | Ends listening and forwards cancellation to transport shutdown. The client waits up to `requestTimeoutMs`. The HTTP transport bounds its best-effort session DELETE with `closeTimeoutMs` (default 5,000 ms). Also supports `await using`. |

## Listening for changes

For a runnable example, [watch the handbook cache update after a page edit and a page addition](../../docs/watch-mcp-resources.md).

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

- **2025 revisions:** the session's GET stream. Watched resources are subscribed with
  `resources/subscribe` each time the stream opens, and a dropped stream resumes with
  `Last-Event-ID`.
- **2026-07-28:** a `subscriptions/listen` request that names the notifications and resources
  wanted.

A dropped stream opens again after `reconnect.initialDelayMs` (1 s), doubling up to `maxDelayMs`
(30 s). When it can't resume where it left off, every list and watched resource is reported as
changed, since changes may have been missed. After `maxAttempts` (10) failures in a row, or on an
error retrying can't fix, `listen` rejects. Listeners that throw are ignored.

`StreamableHttpTransport` posts JSON-RPC and reads JSON or server-sent-event replies, bounded by
`maxMessageBytes` (16 MiB by default). It requires HTTPS except for localhost. It never follows a
redirect, so the bearer token can't reach another origin. A redirect fails with `McpHttpError`
code `redirect`. On 401 it gives the
`AuthProvider` one chance to refresh, then retries once. Errors carry the HTTP status and never the
response body. `McpTransport` is a public interface, so a Node app can supply a stdio transport.
Its `openStream` method is optional; without it, `listen` on the 2025 revisions resolves
`unsupported`.

The client validates incoming JSON-RPC messages from every transport before dispatch. `McpClient.maxReplyMessages` defaults to 10,000 per ordinary request, including intervening notifications. Long-lived subscriptions have a per-message byte limit and can receive notifications for their full lifetime. The client's `maxMessageBytes` defaults to its HTTP transport's configured limit, or 16 MiB for a custom transport. The same byte budget applies to outgoing tool and prompt arguments before any connection is opened.

The transport validates bearer tokens before sending. It accepts JSON and SSE media types with optional parameters. Failed response-body reads use the `network` code. Request serialization failures use `protocol_error` and keep adapter exception text out of the message.

## What the model sees

`McpToolset` turns a server's tools into agent tools:

- **Names** are `{server}__{tool}`, cleaned to `[A-Za-z0-9_-]`, and shortened with a hash when too
  long or already taken. Share one `ToolNamer` across servers to keep every name distinct. Its second constructor
  argument sets the maximum number of reserved names and suffix attempts per allocation (default
  10,000). If a name cannot be allocated, `toolset.withheld` reports `name_unavailable` for that tool.
- **Results** are text and images, cut to `maxOutputChars` (20,000 by default, keeping both ends),
  and framed as data from the server. A result can carry text anyone wrote, such as a web page, an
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
per response. The provider also limits each serialized store record to `maxRecordBytes` UTF-8 bytes
(default 256 KiB). Oversized records fail with `record_too_large`.

The provider uses a token authentication method compatible with both registration and server
metadata. A `none` request sends only the client ID as client identification. An incompatible
registration fails with `unsupported_client_auth` before the token request.

Registration and token requests never follow an HTTP redirect, because they carry codes and
refresh tokens. A redirect answer fails with `OAuthError` code `redirect`.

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

`MemoryTokenStore` accepts `maxEntries` (default 1,000). Store operations and `signOut(signal?)` accept an optional cancellation signal.

`StaticTokenAuth.token(signal?)` also honors a cancelled request.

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

The handler caps each serialized tool result, including structured content, at `maxResultBytes` (default 16 MiB). Oversized results produce a generic tool error.

Each call's input goes through the tool's `parse` before it runs. If parsing or execution throws,
the client receives a generic tool error. Tools can return an explicit error result with a message
suitable for the client. At `toolTimeoutMs` the handler signals cancellation and stops waiting.
Tools must observe the signal to stop their own work. An authorizer that throws refuses the request.

## Testing a transport

`mcpTransportConformance` from `@tokenfold/mcp/testing` accepts a factory for a fresh transport
connected to a test peer that answers JSON-RPC ping. Register each returned case's `name` and
`run` with your test runner.
