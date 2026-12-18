# @tokenfold/quickjs

A `ScriptEngine` for `@tokenfold/runtime`'s code mode, built on QuickJS compiled to WebAssembly
([quickjs-wasi](https://github.com/vercel-labs/quickjs-wasi), MIT). Each script runs in a fresh VM
with no I/O of its own, so the model can call several tools in one turn without getting a
general-purpose runtime. It runs on Node 24+, Deno, Bun, Cloudflare Workers and browsers: it needs
only WebAssembly.

```sh
pnpm add @tokenfold/quickjs @tokenfold/runtime quickjs-wasi
```

The app loads the QuickJS binary from `quickjs-wasi` itself, so install it directly. Under pnpm's
strict layout, an app can't resolve a package it only gets through another package's
dependencies.

```ts
import { CodemodeTool } from '@tokenfold/runtime';
import { QuickJsEngine } from '@tokenfold/quickjs';

// Load the binary however your runtime loads files. On Node:
const engine = new QuickJsEngine({
  wasm: () => readFile(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm'))),
});
// In a bundler (Vite, Wrangler): import quickjsWasm from 'quickjs-wasi/quickjs.wasm' and pass it.

const codemode = new CodemodeTool({ engine, tools, gate });
```

The binary is compiled once and shared by every script. Passing it in keeps this package free of
file-system and bundler-specific imports.

A binary loader receives the engine’s lifetime signal. Calling `close()` or disposing the engine aborts that signal, cancels active runs, releases the cached module and refuses later runs with code `closed`.

## What a script can do

A script is the body of an async function. Its only way out is the host:

| In the script | Does |
|---|---|
| `await tools.<name>(input)` | Calls a tool; a tool error rejects the promise |
| `await call(name, input)` | The same, by name |
| `print(...values)`, `console.log(...)` | Adds to the output the model sees |
| `return value` | The result, as JSON |

There is no `fetch`, `require`, `process` or timer, and QuickJS's own diagnostics are discarded
instead of reaching the host's terminal.

Host call exceptions produce a generic tool failure inside the VM. A host can throw `ScriptToolDenialError` from `@tokenfold/runtime` to share an explicit policy denial reason with the script.

## Limits

| Option | Default | Effect |
|---|---|---|
| `memoryLimitBytes` | 64 MiB | Allocation past it fails the script |
| `maxStackBytes` | 256 KiB | Stack guard; recursion about a thousand calls deep |
| `maxPrints` | 10,000 | Prints past it throw inside the script |
| `maxScriptChars` | 1,000,000 | Maximum source length in UTF-16 code units before loading the VM |
| `maxTransferBytes` | 1 MiB | Largest value, as UTF-8 JSON, crossing between script and host: a tool input or result, a printed value, the return value |

Values leave the VM as JSON serialized inside it, so building them counts against the VM's memory
limit and deadline; a script can't make the host expand a huge or sparse value. Guest exceptions produce a fixed error category such as `TypeError` and optional line and column numbers. Unrecognized categories become `Error`. Guest messages and thrown values stay private.

A script that computes without yielding is interrupted at its deadline or when the run is stopped.
A script waiting on a tool call is abandoned then. A script waiting on a promise nothing can settle
fails at once instead of at its deadline.

## Replay

With a `seed` (code mode derives one from the call's operation id), `Math.random()` and every other
source of randomness draw from a PRNG over the seed. The clock reads `startedAt` throughout.
Omitting `startedAt` uses the unsigned 32-bit seed as epoch milliseconds. `seed` must be a safe
integer and `startedAt` a finite time from 0 to 8.64e15 ms; other values fail with `RangeError`
before the VM loads. A replayed script therefore sees the same values, as durable execution needs. Without a seed, the
VM uses real time and randomness.

## Threads

The VM runs on the caller's thread while a script computes. A host that must stay responsive while
long scripts run, such as a terminal UI, should run the engine in a Worker of its own.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/quickjs` | `QuickJsEngine`. There are no subpaths |

## Related

- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share

## Credits

The VM bridge is adapted from felix's QuickJS engine, and the seeded clock and randomness from pi's
code mode (MIT).
