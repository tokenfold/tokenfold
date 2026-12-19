# Working on tokenfold

tokenfold is a set of small TypeScript packages for building AI agents: model calls, the agent loop,
sessions, skills, evals, policy, telemetry and MCP. Read [docs/design.md](docs/design.md) for what
each package does, its public API and how the packages depend on each other. Changes to a public API
start there.

## Rules for package code

### Runtime

- TypeScript only. Every source file, test, script and example is `.ts`. JavaScript exists only in
  the `dist` output that publishing generates. Never edit or commit it.
- Code under `packages/*/src` runs unchanged on Node 24+, Deno, Bun, Cloudflare Workers and
  browsers. Use only web-standard globals. Never use `node:*`, `cloudflare:*`, `bun:*`, `Deno.*`,
  `process`, `Buffer`, `__dirname` or `require`. `pnpm check:portability` enforces this. Tests
  and scripts may use `node:*`.
- No platform adapters. Storage, files, shells, durable steps, script engines, clocks and `fetch`
  are interfaces passed in by the app. Each one ships with an in-memory implementation.
- No runtime dependencies. There are two exceptions. `@tokenfold/quickjs` may depend on
  `quickjs-wasi`. `@tokenfold/mcp/server` may have an optional peer dependency on
  `@modelcontextprotocol/server`. `jose` is allowed if a package needs JWTs, but WebCrypto comes
  first.

### Design

- Use classes for anything with state, dependencies or a lifecycle. Pure, stateless transforms stay
  as exported functions. A class with one method and no state should be a function.
- Single responsibility. Each class does the one job its name says. When a class picks up a second
  reason to change, split it.
- Extend behavior by implementing an interface or wrapping an instance, not by editing a core class.
  Retry, timeouts, fallback and tracing are decorators.
- Every implementation of a port must pass that port's conformance suite from the package's
  `/testing` entry point.
- Keep ports small. Prefer several focused interfaces to one large options bag of callbacks.
- Pass dependencies in through the constructor as interfaces. No class creates its own I/O. Defaults
  are web-standard globals or in-memory classes.
- Prefer composition. Abstract base classes exist only where implementations share real behavior
  (`BaseModel`, `BaseTool`). Inheritance is never deeper than one level below an abstract base.
- Constructors validate their options and throw `TypeError` or `RangeError`. An object that exists
  is usable. When construction needs async work, provide `static async create()`.
- Keep state in `#private` fields and make public fields `readonly`. Don't use parameter
  properties.
- Classes that hold connections, timers or buffers implement `close()` and
  `[Symbol.asyncDispose]`.

### Safety

- Guard callbacks and observers, so one that throws cannot change the outcome. Anything that
  decides access (`ToolGate`, `ToolPolicy`, `Approver`, `McpToolApproval`) fails closed: when it
  throws, the action is refused.
- Everything that reads or holds data has a limit in bytes, items or time. Each limit has a default
  that can be changed.
- Every async method takes an `AbortSignal`. Model calls require one.
- No module-level state beyond bounded caches derived from configuration. No singletons.
- Errors are classes that extend `TokenfoldError`. They carry `cause` and never contain secrets,
  tokens or response bodies.

### TypeScript

- Erasable syntax only: no enums (use `as const` objects and unions), no namespaces, no parameter
  properties. Relative imports use the `.ts` extension.
- `isolatedDeclarations` is on, so exported functions and members declare their return types.
- No `any`. Narrow `unknown` at trust boundaries. Use discriminated unions for messages, events
  and results.
- ESM only. Named exports only, `"sideEffects": false`, one class per module, and no work at import
  time.

## What belongs where

- Packages depend only on each other's public exports. Never import another package's `src/`
  internals.
- `skills`, `evals`, `policy` and `telemetry` depend only on `util`. They connect to agents through
  structural types, not imports. Keep it that way.
- Add a subpath export only when an entry point pulls in something the main entry avoids: a
  provider adapter, a peer dependency or test helpers.
- Never name an HTTP route with a trailing `z`. Use `/health`, not `/healthz`.

## Layout

- `packages/<name>/src/index.ts` is the public surface. Each class lives in its own module under
  `src/`.
- `packages/<name>/src/testing.ts`, where present, holds conformance suites and fakes.
- `packages/<name>/test/*.test.ts` use `node:test` and `node:assert/strict`. Node, Bun and Deno all
  run these files unchanged.
- Shared dependency versions live in the strict catalog in `pnpm-workspace.yaml`.

## Commits

Commit messages and PR titles follow `type(scope): summary`. The scope is required: a package name
without `@tokenfold/` (`agent`, `mcp`, …) or one of `repo`, `ci`, `deps`, `release`, `docs`,
`examples`, `scripts`, `claude`. `commitlint.config.ts` holds the rules. A lefthook `commit-msg`
hook checks each commit, and the Commits workflow checks every PR.

## Checks

Run all of these before handing work back:

```sh
pnpm format
pnpm check            # biome, tsc, portability
pnpm test             # Node, on the host
pnpm test:all         # Node 24/26, Bun and Deno in Docker, plus workerd conformance
```

When a change touches package manifests, exports, the build or anything runtime-specific, also
run the checks on the packed packages. CI runs them on every push:

```sh
pnpm exec playwright-core install firefox webkit  # once for the browser checks
pnpm test:dist            # pack, install, type-check a consumer; run on Node, workerd, Chrome, Firefox and WebKit
pnpm test:dist:runtimes   # the same packed packages on Node 24, Node 26, Bun and Deno in Docker
```
