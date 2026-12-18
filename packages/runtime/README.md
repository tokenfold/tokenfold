# @tokenfold/runtime

What an agent works in: a workspace of files, a shell, a script engine for code mode, and durable
steps. Each one is a small interface with an in-memory implementation. tokenfold ships no
platform-specific implementation, so you supply one over your own storage, sandbox or workflow
engine. It runs unchanged on Node 24+, Deno, Bun, Cloudflare Workers and browsers.

```sh
pnpm add @tokenfold/runtime @tokenfold/agent @tokenfold/ai @tokenfold/schema
```

## Workspace and file tools

```ts
import { Agent } from '@tokenfold/agent';
import { MemoryWorkspace, WorkspaceToolkit } from '@tokenfold/runtime';

const workspace = new MemoryWorkspace({ maxFiles: 1_000, maxBytes: 50_000_000 });
const agent = new Agent({ model, tools: new WorkspaceToolkit(workspace).tools(), limits: { maxTurns: 30 } });
```

`Workspace` has seven methods: `read`, `readBytes`, `write`, `list`, `stat`, `remove` and
`rename`. Paths are relative and use `/`. `normalizePath` refuses absolute paths, `..`,
backslashes and control characters, so a path can't leave the workspace. `write` takes an
`expectedVersion`: `null` to create only, or a version to update only if nothing changed since.
`list` returns exactly `min(limit, total)` entries: an implementation must not return fewer while
more exist, so a short listing is a complete one. Implement the interface over object storage, a
database or a real directory, and check it with `workspaceConformance` from
`@tokenfold/runtime/testing`.

`WorkspaceToolkit` provides these tools:

| Tool | Does |
|---|---|
| `read_file` | Numbered lines, with `offset` and `limit`; long lines are cut |
| `write_file` | Creates or replaces a file |
| `edit_file` | Replaces text that must match exactly and occur once (or `replace_all`). Writes only if the file hasn't changed since it was read |
| `list_files` | A directory's entries, or everything below it |
| `find_files` | Paths matching a glob (`*`, `**`, `?`) |
| `grep` | Regular-expression search with a match limit, a line-length limit and a size limit per file. Refuses backreferences and nested quantifiers such as `(a+)+` |

The reading tools are marked `readOnly` and `replaySafe`. `{ readOnly: true }` gives only those.

Set `requireReadBeforeEdit: true` to require a matching `read_file` before each
`edit_file`. Give each session its own toolkit. If the file changes, or a replacement
would touch text outside the returned range, read the target again. This check applies
to the text returned by the toolkit, before agent-level clipping or filtering. The toolkit
retains up to `maxReadRanges` ranges (1,024 by default). With the check on, `write_file` can
create a new file, but replaces an existing one only after the toolkit displayed all of it at its
current version, and only if it is still at that version.

### Hiding paths

`FilteredWorkspace` wraps any workspace and takes some paths out of it:

```ts
import { FilteredWorkspace } from '@tokenfold/runtime';

const visible = new FilteredWorkspace({ workspace, hide: ['secrets', '**/.env'] });
```

A path is hidden when it, or a directory above it, matches one of the `hide` globs. `secrets` hides
everything under `secrets/`. Wrapped tools, `grep` and `find_files` included, behave as if hidden
paths don't exist:

- Reads fail with `not_found`, `stat` returns `null`, and listings leave hidden paths out.
- Writes and renames into a hidden path fail with `invalid_path`, whether or not something is there.
- A directory that holds a hidden path can't be removed. Removal scans up to `maxRemoveScan`
  entries (10,000) below the directory and refuses when the scan fills that limit.

Listings still return `min(limit, visible entries)`. When hidden entries take up part of a
listing, the filter asks the wrapped workspace again for twice as many, up to `maxListScan`
(100,000) entries, and fails with `too_large` past that. Without a `limit`, listings return at most
1,000 entries. Pass `ignoreCase: true` when the storage underneath ignores case.

## Web tools

Register `ReadUrlTool` and `WebSearchTool` independently. The URL reader takes an
explicit list of HTTPS origins. It checks each redirect and bounds the time and
bytes spent reading the response; pass `clock` to measure `timeoutMs` on your own clock. Browsers can read origins that permit the request
through CORS. A redirect whose destination the browser hides is refused.

```ts
import { MemoryWebSearchProvider, ReadUrlTool, WebSearchTool } from '@tokenfold/runtime';

const tools = [
  new ReadUrlTool({ allowedOrigins: ['https://docs.example'] }),
  new WebSearchTool(new MemoryWebSearchProvider([
    { title: 'Guide', url: 'https://docs.example/guide', snippet: 'Getting started' },
  ])),
];
```

For live search, supply a `WebSearchProvider` that implements
`search(query, { limit, signal })` and returns titles, URLs and snippets.
Use `webSearchProviderConformance` from `@tokenfold/runtime/testing` to check an adapter.

## Shell

`Shell` is one method, `exec(command, { timeoutMs, maxOutputBytes, signal, onOutput })`. Not every
runtime can run commands, so supply your own implementation over a sandbox, a container or
`child_process`. `ShellTool` caps time and output and streams output as progress. Its optional `clock` controls the deadline. On expiry the tool signals the adapter and returns a timeout result even if the adapter is still running.

`new MemoryShell([{ command: ["echo", "ok"], output: "ok", exitCode: 0 }])` returns fixture results for exact command strings or argument lists. Unknown commands exit with 127. Options `maxEntries` (1,000) and `maxChars` (65,536 per command and per output) bound the fixtures. Use `shellConformance(create, command)` from `/testing` with a successful command that outputs at least four ASCII bytes.

## Code mode

`CodemodeTool` lets the model write one script that calls several tools, instead of one call per
turn:

```ts
import { CodemodeTool } from '@tokenfold/runtime';

const tools = new WorkspaceToolkit(workspace).tools();
const codemode = new CodemodeTool({ engine, tools, gate }); // gate is required: the agent's gate, or null on purpose
const agent = new Agent({ model, tools: [...tools, codemode], gate, limits });
```

The tool's description lists the callable tools as TypeScript (`renderToolDeclarations`). Every
call a script makes is parsed by its tool and checked by the same `ToolGate` as the model's own
calls. A gate that throws stops the whole run, not just the script. Limits cover calls, parallel
calls, printed output and time. `maxOutputChars` (20,000) also cuts the returned value's text and
an error's text. The returned value is attached as `structured` output only up to
`maxStructuredBytes` (1 MiB) of JSON. Errors the host raises are `CodemodeError`s with a `code`
(`script_timeout`, `too_many_calls`, `unknown_tool`, `tool_failed` and others). When the script finishes, pending tool calls receive an abort
signal and the host refuses further calls. The script’s virtual start time is its 32-bit
operation seed in milliseconds since the Unix epoch. Replaying the same operation ID gives
the script the same clock and random seed. The deadline uses the host clock.

A tool with `traits.sequential` waits for earlier calls in the same script and finishes before
later script calls can start. This also applies when the script submits calls concurrently.

`ScriptToolDenialError` carries an explicit policy denial reason suitable for the script. Code mode uses it when the gate denies a call.

`ScriptEngine` is the interface a sandbox implements. `@tokenfold/quickjs` provides one.
The `/testing` entry exports `FakeScriptEngine`, which runs registered test functions. The tool passes its deadline clock to the engine. Use `scriptEngineConformance` from the same entry point to check seeded replay, deadline handling and cancellation. Pass a `busy` script, one that prints once and then loops forever, to also check that the engine interrupts running code; leave it out only for an engine like the fake that cannot run code synchronously. The fake keeps
its latest 1,000 runs by default. Set `maxRuns` to change that limit.

## Durable steps

`DurableStep` is `do(name, fn, { retries, timeoutMs, signal })`, `sleepUntil(name, at, signal)`
and `waitForEvent(name, { type, timeoutMs, signal })`. Every call takes a signal. The callback
receives `{ attempt, signal }`; its signal aborts when the caller cancels, the attempt times out or
the step is closed. Cancelling stops retry delays, sleeps and event waits, and a step that did not
complete is not recorded. A completed step records its result under its name, and when the work is replayed after a crash it
returns that result instead of running again. Durable-execution engines with this shape satisfy it.
Set `MemoryStepOptions.maxRecordBytes` to bound each restored value, step result and event payload in canonical UTF-8 JSON (default 16 MiB).

`MemoryStep` is the in-memory version; `snapshot()` and a new `MemoryStep({ completed })` simulate a
restart. `maxQueuedEvents` defaults to 10,000. A full event queue rejects the next send.
`MemoryStep` holds timers and waiters, so it has `close()` and `[Symbol.asyncDispose]`: closing
stops every timer and rejects pending steps and waits with `step_closed`. A cancelled `do` rejects
once its callback settles, so the name stays reserved while the callback runs; a caller that joined
the step by name stops waiting at once.

When a `MemoryStep.do` attempt times out, callers receive `step_timeout`. The callback can still
finish, so it keeps its name and capacity reservation. Calls with the same name receive the timeout
while it runs. A late success records the result for replay. A late failure releases the name for
an explicit retry.

`DurableAgent` runs each prompt as a step over a transcript, passing the run's signal to the step (the harness `MemorySessionStore` fits).
Persistent transcripts must implement `appendOnce(operationId, message, signal?)` by committing
the message and the unique operation ID in the same transaction. Check the ID before changing
the transcript. For a new user message, include an error result for each unanswered call from
the preceding assistant turn before appending the user message. If any part fails, the transaction
must leave both the messages and the ID untouched. Run `durableTranscriptConformance` from
`@tokenfold/runtime/testing` against a fresh instance of your adapter. Implement
the transcript’s `promptLock` across all workers sharing the store. Its `run(name, work, signal)`
atomically reserves the name before any transcript writes and holds exclusive access until
`work` settles. Persist the reserved name across crashes and between retries.
`complete(name, signal)` clears the reservation only when the name matches. The agent calls it
after the durable step records success, including on replay of a completed step.

The in-memory store uses `MemoryPromptLock` from `@tokenfold/util`. An overlapping attempt
receives `queue_full`. After a failed attempt, another name receives `prompt_pending`.
A checkpoint that outlasts its signal reports `PendingCheckpointError` to the caller.
This includes the initial prompt and any unknown-outcome tool results written during recovery.
The transcript stays reserved until the write settles.
Retry the original name to finish recovery, including after a timeout whose callback succeeded
later. Prompt names must be unique within a transcript. A caller that joins an in-flight step by name
can cancel its own wait while the original prompt continues.

- A completed prompt never runs again on replay.
- The new message is copied at submission and appended exactly once, including across retries.
- Every message is saved as it's produced, so a replay continues from what was saved.
- After a crash, calls left unanswered run again only if their tool is `replaySafe`. Otherwise
  they're recorded as having an unknown outcome, so nothing with side effects runs twice silently.

It doesn't guarantee that a model turn in flight at the crash is paid for only once: that turn is
asked again.

`FakeScriptEngine` rejects an unregistered script with code `unknown_script`. Its diagnostic omits the script text. A missed deadline rejects with `script_timeout`.

`CodemodeTool` accepts `maxTools` to bound tool registration. It defaults to 10,000 for an array and inherits the limit of a supplied `ToolRegistry`.

Conformance cases from `/testing` accept `run(signal?, timeoutMs?)`. Each case has a 5,000 ms default deadline.

### Budgeting recovery

Pass the same task-scoped `TaskBudget` to each attempt of `DurableAgent.run`. For persistent
recovery, bind its store to the task ID across workers. The recorded summary includes
`taskUsage` alongside the attempt's `usage`. Replaying a recorded step returns the saved
totals without reserving another request. Recovery checks a saved terminal answer before
calling the model again and preserves refusal and length stops.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/runtime` | Workspaces and `WorkspaceToolkit`, shell, web and code-mode tools, `MemoryStep`, `DurableAgent` |
| `@tokenfold/runtime/testing` | `FakeScriptEngine` and a conformance suite for each interface: workspace, shell, script engine, durable step, durable transcript, prompt lock, web search |

## Related

- [Recover an interrupted refund](../../docs/how-to/recover-a-refund.md)
- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
