import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  Agent,
  FunctionTool,
  MemoryCheckpointer,
  PendingCheckpointError,
  TaskBudget,
  type Tool,
  type ToolContext,
  ToolRegistry,
  type ToolResult,
} from '@tokenfold/agent';
import {
  type AssistantMessage,
  type Message,
  messageText,
  type ToolMessage,
  userMessage,
} from '@tokenfold/ai';
import { ScriptedModel, type ScriptedReply, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { s } from '@tokenfold/schema';
import { type Json, ManualClock, MemoryPromptLock, type TokenfoldError } from '@tokenfold/util';
import {
  CodemodeTool,
  DurableAgent,
  FilteredWorkspace,
  MemoryStep,
  MemoryWorkspace,
  normalizePath,
  renderToolDeclarations,
  type Shell,
  ShellTool,
  TransientStepError,
  type Workspace,
  WorkspaceError,
  WorkspaceToolkit,
} from '../src/index.ts';
import {
  durableStepConformance,
  FakeScriptEngine,
  promptLockConformance,
  scriptEngineConformance,
  workspaceConformance,
} from '../src/testing.ts';

describe('FakeScriptEngine conformance', () => {
  for (const probe of scriptEngineConformance(
    () =>
      new FakeScriptEngine({
        replay: async (_host, options) => [options.startedAt ?? null, 0.5],
        wait: (host, options) => host.call('wait', {}, options.signal),
      }),
    // No busy script: the fake runs functions, which cannot be interrupted mid-computation.
    { replay: 'replay', wait: 'wait' },
  ))
    it(probe.name, probe.run);
});

const ctx = (overrides: Partial<ToolContext> = {}): ToolContext => ({
  callId: 'c1',
  operationId: 'op-1',
  signal: new AbortController().signal,
  progress: () => undefined,
  endRun: () => undefined,
  stopRun: () => undefined,
  ...overrides,
});

const text = (result: unknown): string =>
  typeof result === 'string'
    ? result
    : (result as { content: { type: string; text?: string }[] }).content
        .map((p) => p.text ?? '')
        .join('');

async function call(tool: Tool, input: Record<string, unknown>, context: ToolContext = ctx()) {
  const parsed = tool.parse ? tool.parse(input as never) : (input as never);
  return tool.execute(parsed, context);
}

const workspace = (files: Record<string, string> = {}) =>
  new MemoryWorkspace({ maxFiles: 100, maxBytes: 1_000_000, files });

describe('MemoryWorkspace conformance', () => {
  for (const check of workspaceConformance(() => workspace())) it(check.name, () => check.run());
});

describe('MemoryWorkspace', () => {
  it('refuses traversal and malformed paths', () => {
    for (const bad of ['../x', 'a/../../b', '/etc', 'a\\b', 'a\u0000', 'x'.repeat(2000)]) {
      assert.throws(
        () => normalizePath(bad),
        (e: unknown) => e instanceof WorkspaceError && e.code === 'invalid_path',
        bad,
      );
    }
    assert.equal(normalizePath('./a//b/./c/'), 'a/b/c');
  });

  it('validates seed paths and file maps during construction', () => {
    const conflictingPaths: Record<string, string>[] = [
      { '.': 'x' },
      { a: 'x', 'a/b': 'y' },
      { 'a/b': 'y', a: 'x' },
    ];
    for (const files of conflictingPaths) {
      assert.throws(() => workspace(files), WorkspaceError);
    }
    for (const files of [null, true, 'abc', [], new Map()]) {
      assert.throws(() => workspace(files as unknown as Record<string, string>), TypeError);
    }
  });

  it('copies binary input and isolates every read from the stored bytes', async () => {
    const { Buffer } = await import('node:buffer');
    const input = Buffer.from([1, 2]);
    const ws = new MemoryWorkspace({ maxFiles: 2, maxBytes: 4, files: { seed: input } });
    await ws.write('copy', input);
    input.fill(9);
    (await ws.readBytes('copy')).fill(8);
    assert.deepEqual([...(await ws.readBytes('seed'))], [1, 2]);
    assert.deepEqual([...(await ws.readBytes('copy'))], [1, 2]);
    assert.equal(ws.size, 4);
  });

  it('requires a nonnegative integer read limit', async () => {
    const ws = workspace({ a: 'x', empty: '' });
    for (const limit of [Number.NaN, Infinity, -1, 1.5, '1', null]) {
      await assert.rejects(ws.readBytes('a', { maxBytes: limit as number }), RangeError);
    }
    assert.equal(await ws.read('empty', { maxBytes: 0 }), '');
    await assert.rejects(
      ws.read('a', { maxBytes: 0 }),
      (error: unknown) => error instanceof WorkspaceError && error.code === 'too_large',
    );
  });

  it('rejects malformed version preconditions before changing a file', async () => {
    const ws = workspace({ a: 'old' });
    const stat = await ws.stat('a');
    for (const invalid of [0, false, {}]) {
      const options = { expectedVersion: invalid as unknown as string };
      await assert.rejects(ws.write('a', 'replacement', options), TypeError);
      await assert.rejects(ws.write('b', 'new', options), TypeError);
    }
    assert.deepEqual(await ws.stat('a'), stat);
    assert.equal(await ws.read('a'), 'old');
    assert.equal(await ws.stat('b'), null);
    assert.equal(ws.size, 3);
  });

  it('allows only one concurrent rename to claim a destination', async () => {
    const ws = workspace({ a: 'one', b: 'two' });
    const moves = await Promise.allSettled([ws.rename('a', 'c'), ws.rename('b', 'c')]);
    assert.equal(moves.filter((move) => move.status === 'fulfilled').length, 1);
    assert.equal(ws.size, 6);
    assert.equal((await ws.list('')).length, 2);
  });

  it('bounds files and bytes, and moves a file even when full', async () => {
    const ws = new MemoryWorkspace({ maxFiles: 2, maxBytes: 10 });
    const original = await ws.write('a', '12345');
    await assert.rejects(
      ws.write('a', '🍊🍊🍊', { expectedVersion: original.version }),
      (e: unknown) => e instanceof WorkspaceError && e.code === 'full',
    );
    assert.equal(await ws.read('a'), '12345');
    assert.equal((await ws.stat('a'))?.version, original.version);
    assert.equal(ws.size, 5);
    await assert.rejects(
      ws.write('b', '1234567'),
      (e: unknown) => e instanceof WorkspaceError && e.code === 'full',
    );
    await ws.write('b', '1');
    await assert.rejects(
      ws.write('c', '1'),
      (e: unknown) => e instanceof WorkspaceError && e.code === 'full',
    );
    await ws.rename('a', 'moved/a');
    assert.equal(await ws.read('moved/a'), '12345');
    assert.equal(ws.size, 6);
  });

  it('applies the listing limit to directory prefixes and files in traversal order', async () => {
    const ws = workspace({ 'root/b': '', 'root/a/n/y': '', 'root/a/n/x': '' });
    for (const [recursive, expected] of [
      [false, ['root/a', 'root/b']],
      [true, ['root/a', 'root/a/n', 'root/a/n/x', 'root/a/n/y', 'root/b']],
    ] as const) {
      for (let limit = 1; limit <= expected.length; limit++) {
        const entries = await ws.list('root', { recursive, limit });
        assert.deepEqual(
          entries.map((entry) => entry.path),
          expected.slice(0, limit),
        );
      }
    }
  });

  it('refuses writing through a file or onto a directory', async () => {
    const ws = workspace({ 'f.txt': 'x', 'dir/inner': 'y' });
    await assert.rejects(
      ws.write('f.txt/child', 'z'),
      (e: unknown) => e instanceof WorkspaceError && e.code === 'not_a_file',
    );
    await assert.rejects(
      ws.write('dir', 'z'),
      (e: unknown) => e instanceof WorkspaceError && e.code === 'not_a_file',
    );
    await assert.rejects(
      ws.rename('f.txt', 'dir/inner'),
      (e: unknown) => e instanceof WorkspaceError && e.code === 'exists',
    );
    assert.equal((await ws.list('', { limit: 1 })).length, 1);
  });
});

describe('FilteredWorkspace conformance', () => {
  for (const check of workspaceConformance(
    // Hidden files sort first, so a filter that drops them from a short listing would come up short.
    () =>
      new FilteredWorkspace({
        workspace: workspace(
          Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`0hidden/${i}`, 'secret'])),
        ),
        hide: ['0hidden'],
      }),
  )) {
    it(check.name, () => check.run());
  }
});

describe('FilteredWorkspace', () => {
  const files = {
    'notes.md': 'hello',
    'secrets/api-key.txt': 'do-not-read',
    'secrets/deep/token': 'do-not-read',
    'app/.env': 'KEY=do-not-read',
    'app/main.ts': 'export {};',
  };
  const filtered = (inner = workspace(files)) =>
    new FilteredWorkspace({ workspace: inner, hide: ['secrets/', '**/.env'] });
  const code = (expected: string) => (e: unknown) =>
    e instanceof WorkspaceError && e.code === expected;

  it('validates its options', () => {
    assert.throws(() => new FilteredWorkspace({ workspace: workspace(), hide: [] }), TypeError);
    assert.throws(() => new FilteredWorkspace({ workspace: {} as never, hide: ['x'] }), TypeError);
    assert.throws(
      () => new FilteredWorkspace({ workspace: workspace(), hide: Array(101).fill('x') }),
      RangeError,
    );
  });

  it('rejects workspace adapters missing methods used by the tools or filter', () => {
    const incomplete = { read: async () => '', list: async () => [] } as unknown as Workspace;
    assert.throws(
      () => new FilteredWorkspace({ workspace: incomplete, hide: ['private'] }),
      TypeError,
    );
    assert.throws(() => new WorkspaceToolkit(incomplete), TypeError);
  });

  it('makes hidden paths look absent to reads, stat and listings', async () => {
    const ws = filtered();
    assert.ok(ws.isHidden('./secrets//deep/token'));
    assert.ok(ws.isHidden('app/.env'));
    assert.ok(!ws.isHidden('secrets-public.md'));
    for (const path of ['secrets', 'secrets/api-key.txt', './secrets/deep/token', 'app/.env']) {
      await assert.rejects(ws.read(path), code('not_found'), path);
      await assert.rejects(ws.readBytes(path), code('not_found'), path);
      assert.equal(await ws.stat(path), null, path);
    }
    await assert.rejects(ws.list('secrets'), code('not_found'));
    assert.deepEqual(
      (await ws.list('', { recursive: true })).map((e) => e.path),
      ['app', 'app/main.ts', 'notes.md'],
    );
    assert.deepEqual(
      (await ws.list('')).map((e) => e.path),
      ['app', 'notes.md'],
    );
    assert.equal(await ws.read('notes.md'), 'hello');
  });

  it('refuses writes, renames and removals that reach a hidden path', async () => {
    const inner = workspace(files);
    const ws = filtered(inner);
    await assert.rejects(ws.write('secrets/api-key.txt', 'x'), code('invalid_path'));
    await assert.rejects(ws.write('secrets/new.txt', 'x'), code('invalid_path'));
    await assert.rejects(ws.write('other/.env', 'x'), code('invalid_path'));
    await assert.rejects(ws.rename('notes.md', 'secrets/notes.md'), code('invalid_path'));
    await assert.rejects(ws.rename('secrets/api-key.txt', 'stolen.txt'), code('not_found'));
    await assert.rejects(ws.remove('secrets'), code('not_found'));
    await assert.rejects(ws.remove('app'), code('invalid_path'));
    await assert.rejects(ws.remove(''), code('invalid_path'));
    assert.equal(await inner.read('secrets/api-key.txt'), 'do-not-read');
    assert.equal(await inner.read('app/.env'), 'KEY=do-not-read');
    await ws.remove('app/main.ts');
    await ws.write('docs/a.md', 'a');
    await ws.remove('docs');
    assert.equal(await ws.stat('docs'), null);
  });

  it('honors cancellation during the directory scan before removing anything', async () => {
    const inner = workspace({ 'dir/a': 'keep' });
    const ws = filtered(inner);
    const controller = new AbortController();
    const reason = new Error('cancel removal');
    const list = inner.list.bind(inner);
    inner.list = async (path, options) => {
      const entries = await list(path, options);
      controller.abort(reason);
      return entries;
    };
    await assert.rejects(ws.remove('dir', controller.signal), (error) => error === reason);
    assert.equal(await inner.read('dir/a'), 'keep');
  });

  it('fills a listing past hidden entries up to the limit', async () => {
    const inner = workspace({
      'a/.env': 'x',
      'a/b/.env': 'x',
      'a/c/.env': 'x',
      'a/main.ts': '1',
      'z.ts': '2',
    });
    const ws = new FilteredWorkspace({ workspace: inner, hide: ['**/.env', 'a/b', 'a/c'] });
    assert.deepEqual(
      (await ws.list('', { recursive: true, limit: 3 })).map((e) => e.path),
      ['a', 'a/main.ts', 'z.ts'],
    );
    const capped = new FilteredWorkspace({
      workspace: inner,
      hide: ['**/.env', 'a/b', 'a/c'],
      maxListScan: 2,
    });
    await assert.rejects(capped.list('', { recursive: true, limit: 2 }), code('too_large'));
    assert.throws(
      () => new FilteredWorkspace({ workspace: inner, hide: ['x'], maxListScan: 0 }),
      RangeError,
    );
  });

  it('refuses to remove a directory whose scan fills the requested limit', async () => {
    const inner = workspace({ 'dir/a': 'a', 'dir/hidden': 'secret' });
    const list = inner.list.bind(inner);
    let requested: number | undefined;
    inner.list = async (path, options) => {
      requested = options?.limit;
      return list(path, options);
    };
    const ws = new FilteredWorkspace({ workspace: inner, hide: ['**/hidden'], maxRemoveScan: 1 });
    await assert.rejects(ws.remove('dir'), code('invalid_path'));
    assert.equal(requested, 2);
    assert.equal(await inner.read('dir/hidden'), 'secret');
  });

  it('allows directory removal exactly at the scan limit and refuses larger directories', async () => {
    const inner = workspace({ 'dir/a': 'a', 'dir/b': 'b' });
    const ws = new FilteredWorkspace({ workspace: inner, hide: ['hidden'], maxRemoveScan: 1 });
    await assert.rejects(ws.remove('dir'), code('invalid_path'));
    assert.equal(await inner.read('dir/a'), 'a');
    await ws.remove('dir/b');
    await ws.remove('dir');
    assert.equal(await inner.stat('dir'), null);
  });

  it('keeps hidden files out of every toolkit tool, grep and find_files included', async () => {
    const registry = new ToolRegistry(new WorkspaceToolkit(filtered()).tools());
    await assert.rejects(
      call(registry.get('read_file')!, { path: 'secrets/api-key.txt' }),
      code('not_found'),
    );
    const outputs = [
      await call(registry.get('list_files')!, { recursive: true }),
      await call(registry.get('find_files')!, { pattern: '**' }),
      await call(registry.get('grep')!, { pattern: 'do-not-read' }),
      await call(registry.get('grep')!, { pattern: 'KEY', glob: '**' }),
    ].map(text);
    for (const output of outputs) {
      // Paths and file contents, not the search pattern, which grep echoes when nothing matches.
      assert.doesNotMatch(output, /secrets\/|api-key|\.env|KEY=/, output);
    }
    assert.match(outputs[0]!, /notes\.md/);
  });
});

describe('WorkspaceToolkit', () => {
  const tools = (ws: MemoryWorkspace, options = {}) =>
    new ToolRegistry(new WorkspaceToolkit(ws, options).tools());

  it('reads with line numbers, ranges and long-line clipping', async () => {
    const ws = workspace({ 'a.txt': `one\ntwo\nthree\n${'x'.repeat(50)}` });
    const read = tools(ws, { maxLineChars: 20 }).get('read_file')!;
    assert.equal(
      text(await call(read, { path: 'a.txt', offset: 2, limit: 2 })),
      '2\ttwo\n3\tthree\n[1 more lines; read with offset 4.]',
    );
    assert.match(text(await call(read, { path: 'a.txt', offset: 4 })), /^4\tx{19}…$/);
    assert.equal(read.traits?.readOnly, true);
    assert.equal(read.traits?.replaySafe, true);
  });

  it('edits only a unique match, and refuses missing or ambiguous text', async () => {
    const ws = workspace({ 'code.ts': 'let a = 1;\nlet b = 1;\n' });
    const edit = tools(ws).get('edit_file')!;
    const missing = await call(edit, { path: 'code.ts', old_text: 'let c', new_text: 'x' });
    assert.match(text(missing), /not found/);
    const ambiguous = await call(edit, { path: 'code.ts', old_text: '= 1', new_text: '= 2' });
    assert.match(text(ambiguous), /occurs 2 times/);
    assert.match(
      text(await call(edit, { path: 'code.ts', old_text: 'let a = 1', new_text: 'let a = $&' })),
      /Replaced 1 occurrence/,
    );
    assert.equal(
      await ws.read('code.ts'),
      'let a = $&;\nlet b = 1;\n',
      'replacement text is literal',
    );
    await call(edit, { path: 'code.ts', old_text: '= ', new_text: ':= ', replace_all: true });
    assert.equal(await ws.read('code.ts'), 'let a := $&;\nlet b := 1;\n');
  });

  it('cancels an edit stalled on metadata without starting a file read', async () => {
    const ws = workspace({ file: 'before' });
    const controller = new AbortController();
    const reason = new Error('stop edit');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<null>();
    let metadataSignal: AbortSignal | undefined;
    let reads = 0;
    ws.stat = (_path, signal) => {
      metadataSignal = signal;
      started.resolve();
      return release.promise;
    };
    ws.readBytes = async () => {
      reads++;
      return new Uint8Array();
    };
    const editing = call(
      tools(ws).get('edit_file')!,
      { path: 'file', old_text: 'before', new_text: 'after' },
      ctx({ signal: controller.signal }),
    );
    await started.promise;
    controller.abort(reason);
    try {
      assert.equal(
        await Promise.race([
          editing.catch((error) => error),
          new Promise((resolve) => setTimeout(resolve, 0)),
        ]),
        reason,
      );
      assert.equal(metadataSignal, controller.signal);
      assert.equal(reads, 0);
    } finally {
      release.resolve(null);
      await editing.catch(() => undefined);
    }
  });

  it('preserves the UTF-8 byte order mark and line endings during edits', async () => {
    const ws = workspace({ file: '\uFEFFone\r\ntwo\r\n' });
    const edit = tools(ws).get('edit_file')!;
    assert.match(
      text(await call(edit, { path: 'file', old_text: 'one', new_text: 'three' })),
      /Replaced/,
    );
    assert.deepEqual(
      await ws.readBytes('file'),
      new TextEncoder().encode('\uFEFFthree\r\ntwo\r\n'),
    );
  });

  it('preserves bytes and version when a text edit encounters invalid UTF-8', async () => {
    const ws = workspace();
    const original = Uint8Array.of(65, 255, 66);
    await ws.write('file', original);
    const stat = await ws.stat('file');
    const result = await call(tools(ws).get('edit_file')!, {
      path: 'file',
      old_text: 'A',
      new_text: 'C',
    });
    assert.ok(typeof result !== 'string' && result.isError);
    assert.deepEqual(await ws.readBytes('file'), original);
    assert.deepEqual(await ws.stat('file'), stat);
  });

  it('propagates cancellation while grep reads the final file', async () => {
    const ws = workspace({ file: 'hello' });
    const controller = new AbortController();
    const reason = new Error('stop searching');
    ws.read = async () => {
      controller.abort(reason);
      throw reason;
    };
    await assert.rejects(
      call(tools(ws).get('grep')!, { pattern: 'hello' }, ctx({ signal: controller.signal })),
      (error) => error === reason,
    );
  });

  it('applies the write limit to new files and to the complete replacement result', async () => {
    const ws = workspace({ file: 'aaa' });
    const registry = tools(ws, { maxWriteChars: 4 });
    const write = registry.get('write_file')!;
    const edit = registry.get('edit_file')!;
    await call(write, { path: 'other', content: '🐝🐝ab' });
    const sameSize = await call(edit, { path: 'other', old_text: 'b', new_text: 'c' });
    assert.match(text(sameSize), /Replaced 1 occurrence/);
    assert.equal(await ws.read('other'), '🐝🐝ac');
    const extra = await call(edit, { path: 'other', old_text: 'a', new_text: 'aa' });
    assert.match(text(extra), /too large/);

    const original = await ws.stat('file');
    const input = { path: 'file', old_text: 'a', new_text: '$&', replace_all: true };
    assert.match(text(await call(edit, input)), /too large/);
    assert.deepEqual(await ws.stat('file'), original);
    assert.match(
      text(await call(edit, { ...input, old_text: 'aa', new_text: '$&!' })),
      /Replaced 1 occurrence/,
    );
    assert.equal(await ws.read('file'), '$&!a');
  });

  it('counts surrogate pairs across replacement boundaries', async () => {
    const ws = workspace({ file: '🐝' });
    const edit = tools(ws, { maxWriteChars: 1 }).get('edit_file')!;
    const result = await call(edit, { path: 'file', old_text: '\udc1d', new_text: '\udc1b' });
    assert.match(text(result), /Replaced 1 occurrence/);
    assert.equal(await ws.read('file'), '🐛');
  });

  it('writes, lists and finds files', async () => {
    const ws = workspace();
    const registry = tools(ws);
    assert.match(
      text(await call(registry.get('write_file')!, { path: 'src/a.ts', content: 'export {}' })),
      /Wrote 9 bytes to src\/a.ts/,
    );
    await ws.write('src/deep/b.ts', '');
    await ws.write('README.md', '#');
    assert.equal(text(await call(registry.get('list_files')!, {})), 'README.md (1 bytes)\nsrc/');
    assert.equal(
      text(await call(registry.get('find_files')!, { pattern: 'src/**.ts' })),
      'src/a.ts\nsrc/deep/b.ts',
    );
  });

  it('reports partial searches at the file and directory entry limits', async () => {
    for (const files of [{ a: 'first', b: 'last' }, { 'deep/sub/b': 'last' }] as Record<
      string,
      string
    >[]) {
      const registry = tools(workspace(files), { maxFilesScanned: 1 });
      assert.match(text(await call(registry.get('find_files')!, { pattern: 'b' })), /scan limit/i);
      assert.match(text(await call(registry.get('grep')!, { pattern: 'last' })), /scan limit/i);
    }
    for (const limit of [1, Number.MAX_SAFE_INTEGER]) {
      const registry = tools(workspace({ a: 'first' }), { maxFilesScanned: limit });
      assert.equal(
        text(await call(registry.get('find_files')!, { pattern: 'b' })),
        'No files match b.',
      );
      assert.equal(
        text(await call(registry.get('grep')!, { pattern: 'last' })),
        'No matches for last.',
      );
    }
  });

  it('greps with bounds, a glob filter and invalid patterns as errors', async () => {
    const files: Record<string, string> = {
      'a.ts': 'TODO one\nok\nTODO two',
      'b.md': 'TODO three',
      big: 'TODO'.repeat(1000),
    };
    const ws = workspace(files);
    const grep = tools(ws, { maxMatches: 5, maxReadBytes: 1000 }).get('grep')!;
    assert.equal(
      text(await call(grep, { pattern: 'TODO \\w+' })),
      'a.ts:1: TODO one\na.ts:3: TODO two\nb.md:1: TODO three\n[1 file(s) skipped: too large or unreadable.]',
    );
    assert.equal(
      text(await call(grep, { pattern: 'TODO \\w+', limit: 2 })),
      'a.ts:1: TODO one\na.ts:3: TODO two\n[More matches not shown; narrow the pattern or glob.]',
    );
    assert.equal(
      text(await call(grep, { pattern: 'todo', glob: '*.md', ignore_case: true })),
      'b.md:1: TODO three',
    );
    const bad = await call(grep, { pattern: '(' });
    assert.equal((bad as { isError?: boolean }).isError, true);
  });

  it('refuses grep patterns that can backtrack exponentially', async () => {
    const ws = workspace({ 'a.txt': `${'a'.repeat(1990)}!`, 'b.txt': 'foo bar\n(x+)+' });
    const grep = tools(ws).get('grep')!;
    for (const pattern of [
      '^(a+)+$',
      '(a*)*b',
      '(\\w+\\s?)+$',
      '((ab)+c?)+',
      '(?:a|a?)+$',
      '(a+){2,}',
      '(?<x>a)\\k<x>',
      '(a)\\1',
    ]) {
      const started = performance.now();
      const result = await call(grep, { pattern });
      assert.equal((result as { isError?: boolean }).isError, true, pattern);
      assert.match(text(result), /backreference|nested quantifier/, pattern);
      assert.ok(performance.now() - started < 500, pattern);
    }
    for (const [pattern, expected] of [
      ['(foo|bar)+', 'b.txt:1: foo bar'],
      ['\\(x\\+\\)\\+', 'b.txt:2: (x+)+'],
      ['[(a+)]+x', 'b.txt:2: (x+)+'],
      ['(fo+)? bar', 'b.txt:1: foo bar'],
      ['(?:ba)r{1,2}', 'b.txt:1: foo bar'],
    ] as const) {
      assert.equal(text(await call(grep, { pattern })), expected, pattern);
    }
  });

  it('offers only reading tools when read-only', () => {
    assert.deepEqual(
      new WorkspaceToolkit(workspace(), { readOnly: true }).tools().map((t) => t.name),
      ['read_file', 'list_files', 'find_files', 'grep'],
    );
  });

  it('works inside an agent run', async () => {
    const ws = workspace({ 'notes.txt': 'old' });
    const model = new ScriptedModel([
      toolCallReply('edit_file', { path: 'notes.txt', old_text: 'old', new_text: 'new' }),
      textReply('Updated the notes.'),
    ]);
    const agent = new Agent({
      model,
      tools: new WorkspaceToolkit(ws).tools(),
      limits: { maxTurns: 3 },
    });
    const result = await agent.run({
      messages: [userMessage('update notes')],
      checkpointer: new MemoryCheckpointer(),
      signal: new AbortController().signal,
    });
    assert.equal(result.end.reason, 'complete');
    assert.equal(await ws.read('notes.txt'), 'new');
    const tool = result.messages.find((m) => m.role === 'tool') as ToolMessage;
    assert.match(messageText(tool), /Replaced 1 occurrence/);
  });
});

describe('ShellTool', () => {
  it('limits returned output to whole characters within the byte budget', async () => {
    const shell: Shell = {
      exec: async () => ({ exitCode: 0, output: 'é🍊x', truncated: false, timedOut: false }),
    };
    for (const [limit, expected] of [
      [5, 'é\n[Output cut at 5 bytes.]'],
      [6, 'é🍊\n[Output cut at 6 bytes.]'],
      [7, 'é🍊x'],
    ] as const) {
      const tool = new ShellTool(shell, { maxOutputBytes: limit });
      assert.equal(text(await call(tool, { command: 'run' })), `exit code 0\n${expected}`);
    }
  });

  it('bounds progress across both streams and ignores output after completion', async () => {
    let emit: Parameters<Shell['exec']>[1]['onOutput'];
    const shell: Shell = {
      exec: async (_, options) => {
        emit = options.onOutput;
        emit?.('é', 'stdout');
        emit?.('🍊later', 'stderr');
        emit?.('x', 'stdout');
        return { exitCode: 0, output: 'done', truncated: false, timedOut: false };
      },
    };
    const progress: string[] = [];
    const result = await call(
      new ShellTool(shell, { maxOutputBytes: 6 }),
      { command: 'run' },
      ctx({ progress: (t) => progress.push(t) }),
    );
    emit?.('late', 'stdout');
    assert.deepEqual(progress, ['é', '🍊']);
    assert.equal(text(result), 'exit code 0\ndone');
  });

  it('closes the progress callback after success or adapter failure', async () => {
    for (const fails of [false, true]) {
      let emit: Parameters<Shell['exec']>[1]['onOutput'];
      const tool = new ShellTool({
        exec: async (_, options) => {
          emit = options.onOutput;
          if (fails) throw new Error('adapter failed');
          return { exitCode: 0, output: '', truncated: false, timedOut: false };
        },
      });
      const progress: string[] = [];
      const running = call(tool, { command: 'run' }, ctx({ progress: (t) => progress.push(t) }));
      if (fails) await assert.rejects(running, /adapter failed/);
      else await running;
      emit?.('late', 'stdout');
      assert.deepEqual(progress, []);
    }
  });

  it('rejects cancellation before dispatch and while waiting for a shell', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<Shell['exec']>>>();
    const entered = Promise.withResolvers<void>();
    const reason = new Error('stop shell');
    const controller = new AbortController();
    let calls = 0;
    let emit: Parameters<Shell['exec']>[1]['onOutput'];
    const shell: Shell = {
      exec: async (_, options) => {
        calls++;
        emit = options.onOutput;
        entered.resolve();
        return pending.promise;
      },
    };
    const tool = new ShellTool(shell);
    const progress: string[] = [];
    const running = call(
      tool,
      { command: 'run' },
      ctx({ signal: controller.signal, progress: (t) => progress.push(t) }),
    );
    await entered.promise;
    controller.abort(reason);
    emit?.('late', 'stderr');
    const stopped = running.then(
      () => false,
      (e) => e === reason,
    );
    try {
      assert.equal(
        await Promise.race([
          stopped,
          new Promise((resolve) => setTimeout(() => resolve(false), 0)),
        ]),
        true,
      );
    } finally {
      pending.resolve({ exitCode: 0, output: '', truncated: false, timedOut: false });
    }
    await assert.rejects(
      call(tool, { command: 'run' }, ctx({ signal: controller.signal })),
      (e) => e === reason,
    );
    assert.equal(calls, 1);
    assert.deepEqual(progress, []);
  });

  it('ends the shell call at its deadline even when the adapter ignores it', async () => {
    const clock = new ManualClock();
    const release = Promise.withResolvers<Awaited<ReturnType<Shell['exec']>>>();
    let received: AbortSignal | undefined;
    const tool = new ShellTool(
      {
        exec: (_, options) => {
          received = options.signal;
          return release.promise;
        },
      },
      { clock, timeoutMs: 50 },
    );
    const run = call(tool, { command: 'run' });
    clock.advance(50);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(received?.aborted, true);
      const result = await run;
      assert.equal((result as { isError?: boolean }).isError, true);
      assert.match(text(result), /timed out/);
    } finally {
      release.resolve({ exitCode: 0, output: '', truncated: false, timedOut: false });
    }
  });

  it('rejects malformed shell results before reporting command success', async () => {
    const valid = { exitCode: 0, output: 'done', truncated: false, timedOut: false };
    for (const fields of [
      { exitCode: NaN },
      { output: 42 },
      { timedOut: undefined },
      { truncated: 'false' },
    ]) {
      const tool = new ShellTool({ exec: async () => ({ ...valid, ...fields }) as never });
      await assert.rejects(call(tool, { command: 'run' }), TypeError);
    }
  });

  it('returns the command result when a progress observer throws', async () => {
    const shell: Shell = {
      exec: async (_, options) => {
        options.onOutput?.('hello', 'stderr');
        return { exitCode: 0, output: 'done', truncated: false, timedOut: false };
      },
    };
    const result = await call(
      new ShellTool(shell),
      { command: 'run' },
      ctx({
        progress() {
          throw new Error('observer failed');
        },
      }),
    );
    assert.equal(text(result), 'exit code 0\ndone');
  });

  it('passes limits to the shell and reports exit codes and truncation', async () => {
    const seen: unknown[] = [];
    const shell: Shell = {
      exec: async (command, options) => {
        seen.push({
          command,
          timeoutMs: options.timeoutMs,
          maxOutputBytes: options.maxOutputBytes,
          cwd: options.cwd,
        });
        options.onOutput?.('partial', 'stdout');
        return { exitCode: 2, output: 'boom', truncated: true, timedOut: false };
      },
    };
    const progress: string[] = [];
    const tool = new ShellTool(shell, {
      timeoutMs: 1000,
      maxTimeoutMs: 5000,
      maxOutputBytes: 100,
      cwd: 'repo',
    });
    const result = await call(
      tool,
      { command: 'make', timeout_ms: 99_999 },
      ctx({ progress: (t) => progress.push(t) }),
    );
    assert.deepEqual(seen, [
      { command: 'make', timeoutMs: 5000, maxOutputBytes: 100, cwd: 'repo' },
    ]);
    assert.equal(text(result), 'exit code 2\nboom\n[Output cut at 100 bytes.]');
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.deepEqual(progress, ['partial']);
  });
});

describe('FakeScriptEngine', () => {
  it('propagates cancellation while the script and clock are both pending', async () => {
    const started = Promise.withResolvers<void>();
    const work = Promise.withResolvers<null>();
    const sleep = Promise.withResolvers<void>();
    const engine = new FakeScriptEngine({
      wait: async () => {
        started.resolve();
        return work.promise;
      },
    });
    const stop = new AbortController();
    const pending = engine.run(
      'wait',
      { tools: [], call: async () => null, print() {} },
      {
        signal: stop.signal,
        deadline: 10_000,
        clock: { now: () => 0, sleep: () => sleep.promise },
      },
    );
    await started.promise;
    stop.abort(new Error('stop'));
    const fallback = setTimeout(() => work.reject(new Error('late script failure')), 50);
    try {
      await assert.rejects(pending, (error) => error === stop.signal.reason);
    } finally {
      clearTimeout(fallback);
      work.resolve(null);
      sleep.reject(new Error('timer stopped'));
    }
  });

  it('rechecks the absolute deadline if a timer wakes early', async () => {
    const clock = new ManualClock(1000);
    const sleep = clock.sleep.bind(clock);
    let first = true;
    clock.sleep = (ms, signal) => {
      if (!first) return sleep(ms, signal);
      first = false;
      return Promise.resolve();
    };
    const engine = new FakeScriptEngine({ ok: async () => 'ok' }, { clock });
    const result = await engine.run(
      'ok',
      { tools: [], call: async () => null, print() {} },
      {
        deadline: 1001,
        signal: new AbortController().signal,
      },
    );
    assert.equal(result, 'ok');
    assert.equal(clock.pending, 0);
  });

  it('checks an injected deadline before starting and bounds the recorded runs', async () => {
    const clock = new ManualClock(1000);
    const ran: string[] = [];
    const engine = new FakeScriptEngine(
      {
        first: async () => {
          ran.push('first');
          return null;
        },
        later: async () => {
          ran.push('later');
          return null;
        },
      },
      { clock, maxRuns: 1 },
    );
    const host = { tools: [], print: () => undefined, call: async () => null };
    const options = { deadline: 1000, signal: new AbortController().signal };
    await assert.rejects(engine.run('first', host, options), /deadline/);
    assert.deepEqual(ran, []);
    await engine.run('first', host, { ...options, deadline: 1010 });
    await engine.run('later', host, { ...options, deadline: 1010 });
    assert.deepEqual(
      engine.runs.map((run) => run.script),
      ['later'],
    );
    assert.equal(clock.pending, 0);
  });
});

describe('CodemodeTool', () => {
  const add = new FunctionTool({
    name: 'add',
    description: 'Add two numbers',
    input: s.object({ a: s.number(), b: s.number() }),
    run: async ({ a, b }) => ({
      content: [{ type: 'text', text: String(a + b) }],
      structured: a + b,
    }),
  });
  const fails = new FunctionTool({
    name: 'fails',
    description: 'Fails',
    input: s.object({}),
    run: async () => ({ content: [{ type: 'text', text: 'nope' }], isError: true }),
  });

  it('honors registry capacity with arrays and existing registries', () => {
    const tools = [add, fails];
    for (const supplied of [tools, new ToolRegistry(tools)]) {
      assert.throws(
        () =>
          new CodemodeTool({
            tools: supplied,
            engine: new FakeScriptEngine({}),
            gate: null,
            maxTools: 1,
          }),
        { code: 'registry_full' },
      );
    }
  });

  it('runs a script that calls tools, with printed output and a return value', async () => {
    const clock = new ManualClock(1000);
    const engine = new FakeScriptEngine(
      {
        sum: async (host) => {
          const x = (await host.call(
            'add',
            { a: 1, b: 2 },
            new AbortController().signal,
          )) as number;
          const y = (await host.call(
            'add',
            { a: x, b: 10 },
            new AbortController().signal,
          )) as number;
          host.print(`total ${y}`);
          try {
            await host.call('fails', {}, new AbortController().signal);
          } catch (error) {
            host.print((error as Error).message);
          }
          return { y };
        },
      },
      { clock },
    );
    const tool = new CodemodeTool({
      engine,
      tools: [add, fails],
      gate: null,
      clock,
    });
    const result = await call(tool, { script: 'sum' }, ctx({ operationId: 'thread:c9' }));
    assert.equal(text(result), 'total 13\nnope\nReturned: {"y":13}');
    assert.deepEqual((result as { structured?: Json }).structured, { y: 13 });
    const run = engine.runs[0]!.options;
    assert.equal(run.deadline, 31_000);
    const again = new FakeScriptEngine({ sum: async () => null });
    await call(
      new CodemodeTool({ engine: again, tools: [add], gate: null }),
      { script: 'sum' },
      ctx({ operationId: 'thread:c9' }),
    );
    assert.equal(again.runs[0]!.options.seed, run.seed, 'the same call gets the same seed');
    assert.equal(
      again.runs[0]!.options.startedAt,
      run.startedAt,
      'replay sees the same virtual time',
    );
  });

  it('runs sequential script calls alone in submission order and ordinary calls concurrently', async () => {
    const events: string[] = [];
    const makeTool = (name: string, sequential: boolean) =>
      new FunctionTool({
        name,
        description: name,
        traits: { sequential },
        input: s.object({ id: s.string() }),
        run: async ({ id }) => {
          events.push(`start ${id}`);
          await Promise.resolve();
          events.push(`end ${id}`);
          if (id === 'c') throw new Error('failed');
          return id;
        },
      });
    const tool = new CodemodeTool({
      gate: null,
      tools: [makeTool('read', false), makeTool('write', true)],
      engine: new FakeScriptEngine({
        batch: async (host, options) => {
          const jobs = ['read', 'read', 'write', 'write', 'read'].map((name, index) =>
            host.call(name, { id: 'abcde'[index]! }, options.signal),
          );
          await Promise.allSettled(jobs);
          return null;
        },
      }),
    });
    await call(tool, { script: 'batch' });
    assert.deepEqual(events, [
      'start a',
      'start b',
      'end a',
      'end b',
      'start c',
      'end c',
      'start d',
      'end d',
      'start e',
      'end e',
    ]);
  });

  it('rejects an aborted sequential waiter while preserving earlier calls for the next waiter', async () => {
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const events: string[] = [];
    const tool = new CodemodeTool({
      gate: null,
      tools: [
        new FunctionTool({
          name: 'read',
          description: 'Read',
          input: s.object({}),
          run: async () => {
            started.resolve();
            await release.promise;
            events.push('read');
            return 'read';
          },
        }),
        new FunctionTool({
          name: 'write',
          description: 'Write',
          traits: { sequential: true },
          input: s.object({ id: s.string() }),
          run: async ({ id }) => {
            events.push(id);
            return id;
          },
        }),
      ],
      engine: new FakeScriptEngine({
        batch: async (host, options) => {
          const read = host.call('read', {}, options.signal);
          await started.promise;
          const controller = new AbortController();
          const waiting = host.call('write', { id: 'cancelled' }, controller.signal);
          const last = host.call('write', { id: 'last' }, options.signal);
          const reason = new Error('skip this write');
          controller.abort(reason);
          try {
            await assert.rejects(waiting, (error) => error === reason);
            assert.deepEqual(events, []);
          } finally {
            release.resolve();
          }
          await Promise.all([read, last]);
          return null;
        },
      }),
    });
    const result = await call(tool, { script: 'batch' });
    assert.equal(text(result), '(no output)');
    assert.deepEqual(events, ['read', 'last']);
  });

  it('closes host calls after script completion, including calls awaiting a gate', async () => {
    const gateStarted = Promise.withResolvers<void>();
    const releaseGate = Promise.withResolvers<void>();
    let executions = 0;
    const count = new FunctionTool({
      name: 'count',
      description: 'Count calls',
      input: s.object({}),
      run: async () => {
        executions++;
        return 'ok';
      },
    });
    const signal = new AbortController().signal;
    let later!: () => Promise<Json>;
    let pending!: Promise<Json>;
    const engine = new FakeScriptEngine({
      done: async (host) => {
        later = () => host.call('count', {}, signal);
        pending = later();
        void pending.catch(() => undefined);
        await gateStarted.promise;
        return null;
      },
    });
    const tool = new CodemodeTool({
      engine,
      tools: [count],
      gate: {
        check: async () => {
          gateStarted.resolve();
          await releaseGate.promise;
          return { allow: true };
        },
      },
    });
    await call(tool, { script: 'done' });
    releaseGate.resolve();
    await assert.rejects(pending);
    await assert.rejects(later());
    assert.equal(executions, 0);
  });

  it('cuts error and return text to maxOutputChars and drops oversized structured output', async () => {
    const engine = new FakeScriptEngine({
      big: async () => ({ text: 'r'.repeat(5000) }),
      small: async () => ({ ok: true }),
      boom: async () => {
        throw new Error('e'.repeat(5000));
      },
      calls: async (host) => {
        const errors: unknown[] = [];
        for (const name of ['missing', 'fails']) {
          try {
            await host.call(name, name === 'missing' ? {} : {}, new AbortController().signal);
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          await host.call('add', [] as never, new AbortController().signal);
        } catch (error) {
          errors.push(error);
        }
        return errors.map((error) => (error as TokenfoldError).code ?? 'plain');
      },
    });
    const tool = new CodemodeTool({
      engine,
      tools: [add, fails],
      gate: null,
      maxOutputChars: 200,
      maxStructuredBytes: 1024,
    });
    const big = await call(tool, { script: 'big' });
    assert.ok(text(big).length <= 400, String(text(big).length));
    assert.match(text(big), /^Returned: \{"text":"rrr/);
    assert.match(text(big), /larger than 1024 bytes/);
    assert.equal((big as ToolResult).structured, undefined);
    assert.deepEqual(((await call(tool, { script: 'small' })) as ToolResult).structured, {
      ok: true,
    });
    const boom = await call(tool, { script: 'boom' });
    assert.equal((boom as ToolResult).isError, true);
    assert.ok(text(boom).length <= 200, String(text(boom).length));
    assert.deepEqual(((await call(tool, { script: 'calls' })) as ToolResult).structured, [
      'unknown_tool',
      'tool_failed',
      'invalid_input',
    ]);
    assert.throws(
      () => new CodemodeTool({ engine, tools: [], gate: null, maxStructuredBytes: 0 }),
      RangeError,
    );
  });

  it('counts separators in printed output and keeps complete characters at the cutoff', async () => {
    const engine = new FakeScriptEngine({
      log: async (host) => {
        host.print('a'.repeat(98));
        host.print('😀');
        host.print('');
        return null;
      },
    });
    const tool = new CodemodeTool({ engine, tools: [], gate: null, maxOutputChars: 100 });
    assert.equal(
      text(await call(tool, { script: 'log' })),
      `${'a'.repeat(98)}\n[Output cut at 100 characters.]`,
    );
  });

  it('refuses a tool call at the deadline even before the timer callback runs', async () => {
    const clock = new ManualClock(0);
    let ran = false;
    const tool = new CodemodeTool({
      clock,
      gate: null,
      tools: [
        new FunctionTool({
          name: 'mark',
          description: 'Record a call',
          input: s.object({}),
          run: async () => {
            ran = true;
            return 'ok';
          },
        }),
      ],
      engine: {
        run: async (_, host, options) => {
          clock.advance(1000);
          return host.call('mark', {}, options.signal);
        },
      },
    });
    assert.match(
      text(await call(tool, { script: 'boundary', timeout_seconds: 1 })),
      /ran past 1 seconds/,
    );
    assert.equal(ran, false);
  });

  it('enforces the deadline when an engine ignores cancellation', async () => {
    const clock = new ManualClock(1000);
    const started = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<Json>();
    const tool = new CodemodeTool({
      tools: [],
      gate: null,
      clock,
      engine: {
        run: async () => {
          started.resolve();
          return stalled.promise;
        },
      },
    });
    const running = call(tool, { script: 'wait', timeout_seconds: 1 });
    await started.promise;
    clock.advance(1000);
    try {
      const answer = await Promise.race([
        running,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 0)),
      ]);
      assert.ok(answer);
      assert.match(text(answer), /ran past 1 seconds/);
    } finally {
      stalled.resolve(null);
      await running;
    }
    assert.equal(clock.pending, 0);
  });

  it('describes tools as TypeScript', () => {
    const declarations = renderToolDeclarations([add]);
    assert.match(declarations, /add\(input: \{ a: number; b: number \}\): Promise<unknown>;/);
    assert.match(
      new CodemodeTool({ engine: new FakeScriptEngine({}), tools: [add], gate: null }).description,
      /declare const tools/,
    );
  });

  it('gates every call, denying with a reason and stopping the run when the gate throws', async () => {
    const stops: string[] = [];
    const engine = new FakeScriptEngine({
      deny: async (host) => host.call('add', { a: 1, b: 1 }, new AbortController().signal),
    });
    const denying = new CodemodeTool({
      engine,
      tools: [add],
      gate: { check: async () => ({ allow: false, reason: 'Adding is not allowed.' }) },
    });
    assert.match(text(await call(denying, { script: 'deny' })), /Error: Adding is not allowed\./);
    const throwing = new CodemodeTool({
      engine,
      tools: [add],
      gate: { check: async () => Promise.reject(new Error('policy down')) },
    });
    const result = await call(
      throwing,
      { script: 'deny' },
      ctx({ stopRun: () => stops.push('stop') }),
    );
    assert.match(text(result), /Tool approval failed for add; the run is stopping/);
    assert.deepEqual(stops, ['stop']);
  });

  it('stops code mode when a gate returns a malformed verdict', async () => {
    const engine = new FakeScriptEngine({
      one: (host) => host.call('add', { a: 1, b: 2 }, new AbortController().signal),
    });
    for (const verdict of [
      { allow: 'false' },
      { allow: true, input: [] },
      { allow: true, stop: true },
    ]) {
      const tool = new CodemodeTool({
        engine,
        tools: [add],
        gate: { check: async () => verdict as never },
      });
      let stopped = false;
      const result = await call(
        tool,
        { script: 'one' },
        ctx({
          stopRun: () => {
            stopped = true;
          },
        }),
      );
      assert.equal(stopped, true);
      assert.ok(typeof result === 'object' && result.isError);
    }
  });

  it('cancels queued calls when a gate stops the script', async () => {
    let checked = 0;
    const engine = new FakeScriptEngine({
      batch: async (host) => {
        const signal = new AbortController().signal;
        const calls = [1, 2, 3].map((a) => host.call('add', { a, b: 0 }, signal));
        return (await Promise.allSettled(calls)).map((result) => result.status);
      },
    });
    const tool = new CodemodeTool({
      engine,
      tools: [add],
      maxParallel: 1,
      gate: {
        check: async () =>
          ++checked === 1 ? { allow: false, reason: 'stop', stop: true } : { allow: true },
      },
    });
    const result = await call(tool, { script: 'batch' });
    assert.ok(typeof result === 'object');
    assert.deepEqual(result.structured, ['rejected', 'rejected', 'rejected']);
    assert.equal(checked, 1);
  });

  it('requires a gate, and refuses further calls once a gate stops the run', async () => {
    assert.throws(
      () => new CodemodeTool({ engine: new FakeScriptEngine({}), tools: [add] } as never),
      /gate is required/,
    );
    let checked = 0;
    const persistent = new FakeScriptEngine({
      retry: async (host) => {
        for (let i = 0; i < 3; i++) {
          try {
            await host.call('add', { a: i, b: 0 }, new AbortController().signal);
          } catch (error) {
            host.print((error as Error).message);
          }
        }
        return null;
      },
    });
    const stopping = new CodemodeTool({
      engine: persistent,
      tools: [add],
      gate: {
        check: async () => {
          checked++;
          return { allow: false, reason: 'Stop everything.', stop: true };
        },
      },
    });
    const result = await call(stopping, { script: 'retry' }, ctx({ stopRun: () => undefined }));
    assert.equal(checked, 1, 'the gate is not asked again after it stopped the run');
    assert.match(
      text(result),
      /Stop everything\.\nThe run is stopping; no further tools run\.\nThe run is stopping/,
    );
  });

  it('bounds calls, output and time, and refuses unknown tools and itself', async () => {
    const engine = new FakeScriptEngine({
      many: async (host) => {
        for (let i = 0; i < 10; i++)
          await host.call('add', { a: i, b: 0 }, new AbortController().signal);
        return null;
      },
      loud: async (host) => {
        host.print('x'.repeat(500));
        host.print('more');
        return null;
      },
      slow: () => new Promise(() => undefined),
      unknown: async (host) =>
        host.call('run_script', { script: 'x' }, new AbortController().signal),
    });
    const tool = new CodemodeTool({
      engine,
      tools: [add],
      gate: null,
      maxCalls: 3,
      maxOutputChars: 100,
    });
    assert.match(text(await call(tool, { script: 'many' })), /at most 3 tools/);
    assert.match(
      text(await call(tool, { script: 'loud' })),
      /^x{100}\n\[Output cut at 100 characters\.\]$/,
    );
    assert.match(
      text(await call(tool, { script: 'slow', timeout_seconds: 1 })),
      /ran past 1 seconds/,
    );
    assert.match(text(await call(tool, { script: 'unknown' })), /Unknown tool: run_script/);
  });

  it('reports a timeout the same way when the engine stops the script first', async () => {
    const clock = new ManualClock(0);
    const engine = new FakeScriptEngine(
      {
        // The engine's own deadline fires before the tool's timer does.
        overdue: async () => {
          clock.advance(1000);
          throw new Error('The script ran past its deadline.');
        },
        broken: async () => {
          throw new Error('ReferenceError: x is not defined');
        },
      },
      { clock },
    );
    const tool = new CodemodeTool({ engine, tools: [add], gate: null, clock });
    assert.match(
      text(await call(tool, { script: 'overdue', timeout_seconds: 1 })),
      /^Error: The script ran past 1 seconds\.$/,
    );
    assert.match(
      text(await call(tool, { script: 'broken', timeout_seconds: 1 })),
      /ReferenceError: x is not defined/,
    );
  });
});

describe('MemoryStep conformance', () => {
  for (const check of durableStepConformance(() => {
    let step = new MemoryStep();
    return {
      get step() {
        return step;
      },
      restart() {
        step = new MemoryStep({ completed: step.snapshot() });
        return step;
      },
      send: (type, payload) => step.send(type, payload),
    };
  }))
    it(check.name, () => check.run());
});

const signal = new AbortController().signal;

describe('MemoryStep', () => {
  it('never repeats successful work when its result cannot be recorded', async () => {
    for (const invalid of [() => 1, NaN, new Map(), { value: undefined }]) {
      const step = new MemoryStep({ maxSteps: 1 });
      let calls = 0;
      await assert.rejects(
        step.do(
          'one',
          async () => {
            calls++;
            return invalid as never;
          },
          { retries: { limit: 2, delayMs: 0 }, signal },
        ),
      );
      assert.equal(calls, 1);
      assert.deepEqual(step.snapshot(), {});
      assert.equal(await step.do('two', async () => 1, { signal }), 1);
    }
  });

  it('delivers an event arriving just after a previous waiter times out', async () => {
    const clock = new ManualClock();
    const step = new MemoryStep({ clock });
    const first = step.waitForEvent('first', { type: 'ready', timeoutMs: 5, signal });
    const second = step.waitForEvent('second', { type: 'ready', timeoutMs: 10, signal });
    clock.advance(5);
    await Promise.resolve();
    step.send('ready', 42);
    const settled = Promise.allSettled([first, second]);
    clock.advance(5);
    const [expired, delivered] = await settled;
    assert.equal(expired.status, 'rejected');
    assert.deepEqual(delivered, { status: 'fulfilled', value: 42 });
    assert.equal(clock.pending, 0);
  });

  it('keeps the next event when the clock throws while starting a timeout', async () => {
    const clock = {
      now: () => 0,
      sleep: (): Promise<void> => {
        throw new Error('clock unavailable');
      },
    };
    const step = new MemoryStep({ clock });
    await assert.rejects(
      step.waitForEvent('first', { type: 'ready', timeoutMs: 5, signal }),
      /clock unavailable/,
    );
    step.send('ready', 42);
    assert.equal(await step.waitForEvent('second', { type: 'ready', timeoutMs: 5, signal }), 42);
  });

  it('rejects non-JSON events before consuming a waiter or queue slot', async () => {
    const step = new MemoryStep({ maxQueuedEvents: 1 });
    assert.throws(() => step.send('queued', NaN));
    step.send('queued', 1);
    assert.equal(await step.waitForEvent('one', { type: 'queued', timeoutMs: 100, signal }), 1);
    const waiting = step.waitForEvent('two', { type: 'waiting', timeoutMs: 100, signal });
    assert.throws(() => step.send('waiting', new Set() as never));
    step.send('waiting', 2);
    assert.equal(await waiting, 2);
  });

  it('preserves FIFO delivery and capacity when copying an event triggers another send', async () => {
    const step = new MemoryStep({ maxQueuedEvents: 1 });
    const options = { type: 'ready', timeoutMs: 100, signal };
    const payload = {
      get value() {
        step.send('ready', 'first');
        return 'second';
      },
    };
    assert.throws(() => step.send('ready', payload), /queued events/);
    assert.equal(await step.waitForEvent('queued', options), 'first');

    const waiting = step.waitForEvent('waiting', options);
    step.send('ready', payload);
    assert.equal(await waiting, 'first');
    assert.deepEqual(await step.waitForEvent('next', options), { value: 'second' });
  });

  it('rejects malformed snapshot containers before they can replay as empty or numbered steps', () => {
    for (const completed of [null, false, 'saved', [], new Map([['saved', 1]]), new Date()]) {
      assert.throws(() => new MemoryStep({ completed: completed as never }), TypeError);
    }
  });

  it('restores a null-prototype snapshot with an own __proto__ step', async () => {
    const completed = Object.assign(Object.create(null), { ['__proto__']: 7 });
    const step = new MemoryStep({ completed });
    assert.equal(await step.do('__proto__', async () => 0, { signal }), 7);
    assert.equal(step.runs('__proto__'), 0);
  });

  it('validates restored results and rejects invalid sleep targets without recording a step', async () => {
    assert.throws(() => new MemoryStep({ completed: { bad: Infinity } }));
    const step = new MemoryStep();
    for (const at of [NaN, -Infinity, 'later' as never]) {
      await assert.rejects(step.sleepUntil('wake', at, signal), RangeError);
      assert.deepEqual(step.snapshot(), {});
    }
  });

  it('validates and snapshots retry settings before running work', async () => {
    const step = new MemoryStep();
    let calls = 0;
    await assert.rejects(
      step.do('bad', async () => ++calls, {
        retries: { limit: 1, delayMs: 0, backoff: 'other' as never },
        signal,
      }),
      TypeError,
    );
    assert.equal(calls, 0);
    const retries = { limit: 1, delayMs: 0 };
    assert.equal(
      await step.do(
        'again',
        async ({ attempt }) => {
          if (attempt === 1) {
            retries.delayMs = NaN;
            throw new Error('retry');
          }
          return attempt;
        },
        { retries, signal },
      ),
      2,
    );
  });

  it('reserves capacity and shares pending work by name', async () => {
    const step = new MemoryStep({ maxSteps: 1 });
    const pending = Promise.withResolvers<{ value: number }>();
    const first = step.do('one', () => pending.promise, { signal });
    const second = step.do('one', async () => ({ value: 2 }), { signal });
    await assert.rejects(
      step.do('two', async () => 2, { signal }),
      /at most/,
    );
    pending.resolve({ value: 1 });
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, b);
    assert.notEqual(a, b);
    assert.equal(step.runs('one'), 1);
  });

  it('uses the configured clock for attempt and event deadlines and releases completed timers', async () => {
    const clock = new ManualClock();
    const step = new MemoryStep({ clock });
    const work = Promise.withResolvers<number>();
    const running = step.do('work', () => work.promise, { timeoutMs: 50, signal });
    const waiting = step.waitForEvent('wait', { type: 'tick', timeoutMs: 50, signal });
    try {
      assert.equal(clock.pending, 2);
      clock.advance(50);
      await Promise.all([
        assert.rejects(running, { code: 'step_timeout' }),
        assert.rejects(waiting, { code: 'step_timeout' }),
      ]);
    } finally {
      work.resolve(1);
      step.send('tick', 1);
      await Promise.allSettled([running, waiting]);
    }
    assert.equal(await step.do('quick', async () => 2, { timeoutMs: 50, signal }), 2);
    assert.equal(clock.pending, 0);
  });

  it('holds a timed-out callback’s reservation and records its late success', async () => {
    const step = new MemoryStep({ maxSteps: 1 });
    const work = Promise.withResolvers<number>();
    const first = step.do('one', () => work.promise, {
      timeoutMs: 5,
      retries: { limit: 1, delayMs: 0 },
      signal,
    });
    const waiting = step.do('one', async () => 2, { signal });
    await Promise.all([
      assert.rejects(first, /longer than/),
      assert.rejects(waiting, /longer than/),
    ]);
    assert.equal(step.runs('one'), 1);
    await assert.rejects(
      step.do('one', async () => 2, { signal }),
      /longer than/,
    );
    await assert.rejects(
      step.do('two', async () => 2, { signal }),
      /at most/,
    );
    work.resolve(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(step.snapshot(), { one: 1 });
    assert.equal(await step.do('one', async () => 2, { signal }), 1);
    assert.equal(step.runs('one'), 1);
  });

  it('releases a timed-out callback’s reservation after late failure', async () => {
    const step = new MemoryStep({ maxSteps: 1 });
    const work = Promise.withResolvers<number>();
    await assert.rejects(
      step.do('one', () => work.promise, {
        timeoutMs: 5,
        retries: { limit: 1, delayMs: 0 },
        signal,
      }),
      /longer than/,
    );
    work.reject(new Error('late failure'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(step.snapshot(), {});
    assert.equal(step.runs('one'), 1);
    assert.equal(await step.do('one', async () => 2, { signal }), 2);
  });

  it('bounds restored steps and undelivered events across types', async () => {
    assert.throws(() => new MemoryStep({ maxSteps: 1, completed: { a: 0, b: 0 } }), RangeError);
    const step = new MemoryStep({ maxQueuedEvents: 1 });
    step.send('one', 1);
    assert.throws(() => step.send('two', 2), /queued events/);
    assert.equal(await step.waitForEvent('take', { type: 'one', timeoutMs: 10, signal }), 1);
    step.send('two', 2);
    assert.equal(await step.waitForEvent('another', { type: 'two', timeoutMs: 10, signal }), 2);
  });

  it('records completed steps so a replay does not run them again', async () => {
    const first = new MemoryStep();
    let ran = 0;
    const charge = (value: string) => async (): Promise<string> => {
      ran++;
      return value;
    };
    assert.equal(await first.do('charge', charge('charged'), { signal }), 'charged');
    assert.equal(await first.do('charge', charge('again'), { signal }), 'charged');
    const replay = new MemoryStep({ completed: first.snapshot() });
    assert.equal(await replay.do('charge', charge('again'), { signal }), 'charged');
    assert.equal(ran, 1);
  });

  it('keeps exponential retry delays finite across long retry sequences', async () => {
    for (const delayMs of [0, 1]) {
      const sleeps: number[] = [];
      const clock = {
        now: () => 0,
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
      };
      const step = new MemoryStep({ clock });
      const retry = new Error('try again');
      await step.do(
        'retry',
        async ({ attempt }) => {
          if (attempt <= 1026) throw retry;
          return null;
        },
        { retries: { limit: 1026, delayMs, backoff: 'exponential' }, signal },
      );
      assert.equal(sleeps.length, 1026);
      assert.deepEqual(sleeps.slice(0, 3), [delayMs, delayMs * 2, delayMs * 4]);
      assert.deepEqual(sleeps.slice(-2), Array(2).fill(delayMs === 0 ? 0 : Number.MAX_VALUE));
    }
  });

  it('accepts only finite non-negative retry hints', () => {
    for (const ms of [-1, NaN, Infinity]) {
      assert.throws(() => new TransientStepError('try again', ms), RangeError);
    }
    assert.equal(new TransientStepError('try again', 0.5).retryAfterMs, 0.5);
  });

  it('retries with backoff, honoring retryAfterMs, and times out an attempt', async () => {
    const clock = new ManualClock(0);
    const sleeps: number[] = [];
    const sleep = clock.sleep.bind(clock);
    clock.sleep = async (ms: number) => {
      sleeps.push(ms);
      clock.advance(ms);
      return sleep(0);
    };
    const step = new MemoryStep({ clock });
    let attempts = 0;
    const value = await step.do(
      'flaky',
      async ({ attempt }) => {
        attempts = attempt;
        if (attempt === 1) throw new Error('blip');
        if (attempt === 2) throw new TransientStepError('slow down', 500);
        return 'ok';
      },
      { retries: { limit: 3, delayMs: 100, backoff: 'exponential' }, signal },
    );
    assert.equal(value, 'ok');
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [100, 500]);
    await assert.rejects(
      step.do('hang', () => new Promise(() => undefined), { timeoutMs: 10, signal }),
      /longer than 10 ms/,
    );
  });

  it('stops a retry delay, a sleep and an event wait when the signal aborts', async () => {
    const clock = new ManualClock(0);
    const step = new MemoryStep({ clock });
    const reason = new Error('cancelled');
    const controller = new AbortController();
    let attempts = 0;
    const retrying = step.do(
      'retry',
      async () => {
        attempts++;
        throw new Error('blip');
      },
      { retries: { limit: 5, delayMs: 60_000 }, signal: controller.signal },
    );
    const sleeping = step.sleepUntil('nap', 60_000, controller.signal);
    const waiting = step.waitForEvent('wait', {
      type: 'never',
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(clock.pending, 3);
    controller.abort(reason);
    for (const pending of [retrying, sleeping, waiting])
      await assert.rejects(pending, (error) => error === reason);
    assert.equal(attempts, 1);
    assert.equal(clock.pending, 0);
    assert.deepEqual(step.snapshot(), {});
    await assert.rejects(
      step.do('late', async () => 1, { signal: controller.signal }),
      (error) => error === reason,
    );
    await assert.rejects(
      step.do('none', async () => 1, {} as never),
      TypeError,
    );
  });

  it('passes an attempt signal that aborts on timeout', async () => {
    const step = new MemoryStep();
    let seen: AbortSignal | undefined;
    await assert.rejects(
      step.do(
        'slow',
        ({ signal: active }) => {
          seen = active;
          return new Promise<Json>(() => undefined);
        },
        { timeoutMs: 5, signal },
      ),
      { code: 'step_timeout' },
    );
    assert.equal(seen?.aborted, true);
  });

  it('closes: stops timers and rejects pending steps and waiters', async () => {
    const clock = new ManualClock(0);
    const step = new MemoryStep({ clock });
    const running = step.do('work', () => new Promise<Json>(() => undefined), {
      timeoutMs: 60_000,
      signal,
    });
    const waiting = step.waitForEvent('wait', { type: 'never', timeoutMs: 60_000, signal });
    const sleeping = step.sleepUntil('nap', 60_000, signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(clock.pending >= 3);
    await step[Symbol.asyncDispose]();
    for (const pending of [running, waiting, sleeping])
      await assert.rejects(pending, { code: 'step_closed' });
    assert.equal(clock.pending, 0);
    await assert.rejects(
      step.do('after', async () => 1, { signal }),
      { code: 'step_closed' },
    );
    assert.throws(() => step.send('x', 1), { code: 'step_closed' });
    step.close();
  });

  it('delivers events to waiting steps and times out', async () => {
    const step = new MemoryStep();
    const waiting = step.waitForEvent<Json>('approval', {
      type: 'approved',
      timeoutMs: 1000,
      signal,
    });
    step.send('approved', { by: 'ada' });
    assert.deepEqual(await waiting, { by: 'ada' });
    step.send('early', 1);
    assert.equal(await step.waitForEvent('later', { type: 'early', timeoutMs: 1000, signal }), 1);
    await assert.rejects(
      step.waitForEvent('never', { type: 'nothing', timeoutMs: 5, signal }),
      /longer than 5 ms/,
    );
  });
});

describe('DurableAgent', () => {
  for (const probe of promptLockConformance(() => new MemoryPromptLock()))
    it(probe.name, probe.run);

  class Transcript {
    readonly messages: Message[] = [];
    readonly keys = new Set<string>();
    readonly promptLock = new MemoryPromptLock();

    async appendOnce(id: string, message: Message): Promise<void> {
      if (this.keys.has(id)) return;
      this.messages.push(structuredClone(message));
      this.keys.add(id);
    }
    async read(): Promise<readonly Message[]> {
      return structuredClone(this.messages);
    }
    async append(message: Message): Promise<void> {
      this.messages.push(structuredClone(message));
    }
  }

  const make = (replies: ScriptedReply[], tools: Tool[]) => {
    const model = new ScriptedModel(replies);
    return { model, agent: new Agent({ model, tools, limits: { maxTurns: 4 } }) };
  };

  it('rejects invalid retry and timeout settings at construction', () => {
    const { agent } = make([], []);
    const transcript = new Transcript();
    const step = new MemoryStep();
    for (const stepOptions of [
      { retries: { limit: -1, delayMs: 0 } },
      { retries: { limit: 1, delayMs: NaN } },
      { retries: { limit: 1, delayMs: 0, backoff: 'other' as never } },
      { timeoutMs: 2_147_483_648 },
    ]) {
      assert.throws(
        () => new DurableAgent({ agent, step, transcript, stepOptions }),
        (error) => error instanceof TypeError || error instanceof RangeError,
      );
    }
  });

  it('retains the configured retries when the caller reuses its options', async () => {
    const { agent, model } = make([textReply('done')], []);
    const transcript = new Transcript();
    const read = transcript.read.bind(transcript);
    transcript.read = async () => {
      transcript.read = read;
      throw new Error('temporary read failure');
    };
    const step = new MemoryStep();
    const stepOptions = { retries: { limit: 1, delayMs: 0 } };
    const durable = new DurableAgent({ agent, step, transcript, stepOptions });
    stepOptions.retries.limit = 0;
    await durable.run({
      name: 'p',
      message: userMessage('question'),
      signal: new AbortController().signal,
    });
    assert.equal(step.runs('p:run'), 2);
    assert.equal(model.requests.length, 1);
    assert.deepEqual(transcript.messages.map(messageText), ['question', 'done']);
  });

  it('preserves adapter defaults and isolates the policy passed to each step', async () => {
    const { agent } = make([textReply('first'), textReply('second')], []);
    const step = new MemoryStep();
    const run = step.do.bind(step);
    const observed: unknown[] = [];
    step.do = (name, fn, options) => {
      const { signal, ...policy } = options;
      assert.ok(signal instanceof AbortSignal);
      observed.push(structuredClone(policy));
      const result = run(name, fn, options);
      Object.assign(options?.retries ?? {}, { limit: 99 });
      return result;
    };
    const retries = { limit: 1, delayMs: 0 };
    const durable = new DurableAgent({
      agent,
      step,
      transcript: new Transcript(),
      stepOptions: { retries },
    });
    for (const name of ['first', 'second']) {
      await durable.run({ name, message: userMessage(name), signal: new AbortController().signal });
    }
    assert.deepEqual(observed, [
      { retries: { limit: 1, delayMs: 0 } },
      { retries: { limit: 1, delayMs: 0 } },
    ]);
    assert.equal(retries.limit, 1);
  });

  it('releases the original prompt reservation when the caller reuses its input', async () => {
    const transcript = new Transcript();
    const { agent } = make([textReply('first'), textReply('second')], []);
    const durable = new DurableAgent({ agent, step: new MemoryStep(), transcript });
    const input = {
      name: 'one',
      message: userMessage('one'),
      signal: new AbortController().signal,
    };
    const first = durable.run(input);
    input.name = 'two';
    input.message = userMessage('two');
    await first;
    await durable.run(input);
    assert.deepEqual(transcript.messages.map(messageText), ['one', 'first', 'two', 'second']);
  });

  it('cancels a caller waiting on the same step while the original run continues', async () => {
    const transcript = new Transcript();
    const { model, agent } = make([textReply('done')], []);
    const step = new MemoryStep();
    const durable = new DurableAgent({ agent, step, transcript });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = transcript.read.bind(transcript);
    transcript.read = async () => {
      started.resolve();
      await release.promise;
      return read();
    };
    const input = { name: 'prompt', message: userMessage('question') };
    const owner = durable.run({ ...input, signal: new AbortController().signal });
    await started.promise;
    const controller = new AbortController();
    const waiting = durable
      .run({ ...input, signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort();
    try {
      assert.equal(
        await Promise.race([waiting, new Promise<void>((resolve) => setTimeout(resolve, 250))]),
        controller.signal.reason,
      );
      assert.deepEqual(step.snapshot(), {});
    } finally {
      release.resolve();
      await owner;
      await waiting;
    }
    assert.equal(model.requests.length, 1);
    assert.equal(step.runs('prompt:run'), 1);
  });

  it('releases a cancelled transcript read and retries the reserved prompt', async () => {
    const transcript = new Transcript();
    const { model, agent } = make([textReply('finished')], []);
    const step = new MemoryStep();
    const durable = new DurableAgent({ agent, step, transcript });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<readonly Message[]>();
    const read = transcript.read.bind(transcript);
    transcript.read = () => {
      entered.resolve();
      return release.promise;
    };
    const controller = new AbortController();
    const input = { name: 'p', message: userMessage('question'), signal: controller.signal };
    const run = durable.run(input).catch((error: unknown) => error);
    await entered.promise;
    const reason = new Error('cancelled');
    controller.abort(reason);
    try {
      assert.equal(
        await Promise.race([run, new Promise<void>((resolve) => setTimeout(() => resolve(), 200))]),
        reason,
      );
      assert.deepEqual(step.snapshot(), {});
      transcript.read = read;
      await durable.run({ ...input, signal: new AbortController().signal });
    } finally {
      release.resolve([]);
      await run;
    }
    assert.deepEqual(transcript.messages.map(messageText), ['question', 'finished']);
    assert.equal(model.requests.length, 1);
  });

  for (const stage of ['prompt', 'recovery'] as const) {
    for (const commits of [true, false]) {
      it(`retains the lock until a cancelled ${stage} write ${commits ? 'commits' : 'fails'}`, async () => {
        const transcript = new Transcript();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        if (stage === 'prompt') {
          const appendOnce = transcript.appendOnce.bind(transcript);
          transcript.appendOnce = async (id, message) => {
            transcript.appendOnce = appendOnce;
            entered.resolve();
            await release.promise;
            await appendOnce(id, message);
          };
        } else {
          await transcript.append(userMessage('question'));
          await transcript.append({
            role: 'assistant',
            content: [{ type: 'tool_call', id: 'old', name: 'send', arguments: {} }],
          });
          const append = transcript.append.bind(transcript);
          transcript.append = async (message) => {
            transcript.append = append;
            entered.resolve();
            await release.promise;
            await append(message);
          };
        }
        const { model, agent } = make([textReply('done')], []);
        const step = new MemoryStep();
        const durable = new DurableAgent({ agent, step, transcript });
        const controller = new AbortController();
        const input =
          stage === 'prompt' ? { name: 'p', message: userMessage('question') } : { name: 'p' };
        const run = durable
          .run({ ...input, signal: controller.signal })
          .catch((error: unknown) => error);
        await entered.promise;
        controller.abort();
        try {
          const error = await Promise.race([
            run,
            new Promise<void>((resolve) => setTimeout(resolve, 250)),
          ]);
          assert.ok(error instanceof PendingCheckpointError);
          assert.equal(error.cause, controller.signal.reason);
          assert.deepEqual(step.snapshot(), {});
          await assert.rejects(
            new DurableAgent({ agent, step: new MemoryStep(), transcript }).run({
              ...input,
              signal: new AbortController().signal,
            }),
            { code: 'queue_full' },
          );
          if (commits) {
            release.resolve();
            await error.settled;
          } else {
            const failure = new Error('write failed');
            release.reject(failure);
            await assert.rejects(error.settled, (e) => e === failure);
          }
          await durable.run({ ...input, signal: new AbortController().signal });
          assert.equal(model.requests.length, 1);
          assert.deepEqual(
            transcript.messages.map((m) => m.role),
            stage === 'prompt' ? ['user', 'assistant'] : ['user', 'assistant', 'tool', 'assistant'],
          );
        } finally {
          release.resolve();
          await run;
        }
      });
    }
  }

  it('retains the submitted message while its durable append is pending', async () => {
    const transcript = new Transcript();
    const release = Promise.withResolvers<void>();
    const append = transcript.appendOnce.bind(transcript);
    transcript.appendOnce = async (id, message) => {
      await release.promise;
      await append(id, message);
    };
    const { agent } = make([textReply('done')], []);
    const durable = new DurableAgent({ agent, step: new MemoryStep(), transcript });
    const part = { type: 'text' as const, text: 'original' };
    const input = {
      name: 'prompt',
      message: { role: 'user' as const, content: [part] },
      signal: new AbortController().signal,
    };
    const run = durable.run(Object.create(input) as typeof input);
    part.text = 'reused';
    release.resolve();
    await run;
    assert.deepEqual(transcript.messages.map(messageText), ['original', 'done']);
  });

  it('refuses overlapping prompts on the same transcript before writing', async () => {
    const transcript = new Transcript();
    const { model, agent } = make([textReply('hello'), textReply('again')], []);
    const step = new MemoryStep();
    const prompt = (name: string) =>
      new DurableAgent({ agent, step, transcript }).run({
        name,
        message: userMessage(name),
        signal: new AbortController().signal,
      });
    const first = prompt('one');
    await assert.rejects(prompt('two'), { code: 'queue_full' });
    await first;
    await prompt('two');
    assert.deepEqual(
      model.requests.map((r) => r.messages.map(messageText)),
      [['one'], ['one', 'hello', 'two']],
    );
  });

  it('keeps the transcript locked after a caller times out until the attempt settles', async () => {
    const transcript = new Transcript();
    const { agent } = make([textReply('first'), textReply('second')], []);
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = transcript.read.bind(transcript);
    transcript.read = async () => {
      reading.resolve();
      await resume.promise;
      return read();
    };
    const step = new MemoryStep();
    const first = new DurableAgent({ agent, step, transcript, stepOptions: { timeoutMs: 5 } });
    const second = new DurableAgent({ agent, step, transcript });
    const input = (name: string) => ({
      name,
      message: userMessage(name),
      signal: new AbortController().signal,
    });
    const timedOut = assert.rejects(first.run(input('one')), { code: 'step_timeout' });
    await reading.promise;
    await timedOut;
    try {
      await assert.rejects(second.run(input('two')), { code: 'queue_full' });
      assert.deepEqual(transcript.messages.map(messageText), ['one']);
    } finally {
      resume.resolve();
    }
  });

  for (const saved of [false, true])
    it(`preserves refusal across a crash with a tool result saved = ${saved}`, async () => {
      const transcript = new Transcript();
      await transcript.append({
        role: 'assistant',
        stopReason: 'refusal',
        content: [{ type: 'tool_call', name: 'write', id: 'x', arguments: {} }],
      });
      if (saved)
        await transcript.append({
          role: 'tool',
          callId: 'x',
          content: [{ type: 'text', text: 'Not run' }],
          isError: true,
        });
      const { agent, model } = make([], []);
      const result = await new DurableAgent({ agent, step: new MemoryStep(), transcript }).run({
        name: 'refused',
        signal: new AbortController().signal,
      });
      assert.equal(result.end.reason, 'refusal');
      assert.equal(model.requests.length, 0);
      assert.equal(transcript.messages.length, 2);
      assert.match(messageText(transcript.messages[1]!), /Not run/);
    });
  it('recovers a refused answer and existing task usage without invoking the model', async () => {
    const transcript = new Transcript();
    await transcript.append({ role: 'assistant', content: [], stopReason: 'refusal' });
    const { agent, model } = make([], []);
    const taskBudget = new TaskBudget({ maxRequests: 1 });
    const signal = new AbortController().signal;
    await taskBudget.begin(signal);
    await taskBudget.record({ inputTokens: 42, outputTokens: 5 }, signal);
    const summary = await new DurableAgent({ agent, step: new MemoryStep(), transcript }).run({
      name: 'saved',
      signal,
      taskBudget,
    });
    assert.equal(summary.end.reason, 'refusal');
    assert.deepEqual(summary.taskUsage, { requests: 1, inputTokens: 42, outputTokens: 5 });
    assert.equal(model.requests.length, 0);
  });
  it('runs a prompt once; a replay returns the recorded result without asking the model', async () => {
    const transcript = new Transcript();
    const { model, agent } = make([textReply('hello')], []);
    const step = new MemoryStep();
    const summary = await new DurableAgent({ agent, step, transcript }).run({
      name: 'p1',
      message: userMessage('hi'),
      signal: new AbortController().signal,
    });
    assert.equal(summary.end.reason, 'complete');
    const replay = new DurableAgent({
      agent,
      step: new MemoryStep({ completed: step.snapshot() }),
      transcript,
    });
    const again = await replay.run({
      name: 'p1',
      message: userMessage('hi'),
      signal: new AbortController().signal,
    });
    assert.deepEqual(again, summary);
    assert.equal(model.requests.length, 1);
    assert.equal(transcript.messages.length, 2, 'the message was appended once');
  });

  it('releases the reservation by replaying a recorded step after a lost acknowledgement', async () => {
    const transcript = new Transcript();
    const { model, agent } = make([textReply('one'), textReply('two')], []);
    const step = new MemoryStep();
    const durable = new DurableAgent({ agent, step, transcript });
    const prompt = (name: string) =>
      durable.run({ name, message: userMessage(name), signal: new AbortController().signal });
    const complete = transcript.promptLock.complete.bind(transcript.promptLock);
    transcript.promptLock.complete = async () => {
      throw new Error('lost acknowledgement');
    };
    await assert.rejects(prompt('one'), /lost acknowledgement/);
    assert.ok(step.snapshot()['one:run']);
    transcript.promptLock.complete = complete;
    await assert.rejects(prompt('two'), { code: 'prompt_pending' });
    await prompt('one');
    await prompt('two');
    assert.equal(model.requests.length, 2);
    assert.deepEqual(transcript.messages.map(messageText), ['one', 'one', 'two', 'two']);
  });

  it('recovers a prompt whose append committed before the step was recorded', async () => {
    const transcript = new Transcript();
    const input = { name: 'p', message: userMessage('hi'), signal: new AbortController().signal };
    const { agent } = make([textReply('hello')], []);
    const appendOnce = transcript.appendOnce.bind(transcript);
    transcript.appendOnce = async (id, message) => {
      await appendOnce(id, message);
      throw new Error('lost acknowledgement');
    };
    const step = new MemoryStep();
    await assert.rejects(
      new DurableAgent({ agent, step, transcript }).run(input),
      /lost acknowledgement/,
    );
    transcript.appendOnce = appendOnce;
    await new DurableAgent({
      agent,
      step: new MemoryStep({ completed: step.snapshot() }),
      transcript,
    }).run(input);
    assert.deepEqual(
      transcript.messages.map((m) => m.role),
      ['user', 'assistant'],
    );
  });

  it('after a crash, reruns replay-safe calls and records others as unknown', async () => {
    const log: string[] = [];
    const tool = (name: string, replaySafe: boolean) =>
      new FunctionTool({
        name,
        description: name,
        input: s.object({}),
        traits: { replaySafe },
        run: async () => {
          log.push(name);
          return 'done';
        },
      });
    const crashed: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'tool_call', id: 't1', name: 'read', arguments: {} }],
    };
    const safe = new Transcript();
    await safe.appendOnce('p:message', userMessage('go'));
    safe.messages.push(crashed);
    const { agent } = make([textReply('finished')], [tool('read', true)]);
    // The message step completed before the crash; the run step did not.
    const step = new MemoryStep({ completed: { 'p:message': null } });
    await new DurableAgent({ agent, step, transcript: safe }).run({
      name: 'p',
      message: userMessage('go'),
      signal: new AbortController().signal,
    });
    assert.deepEqual(log, ['read']);
    assert.equal(safe.messages.filter((m) => m.role === 'user').length, 1);

    const unsafeTranscript = new Transcript();
    unsafeTranscript.messages.push(userMessage('go'), {
      ...crashed,
      content: [
        { type: 'tool_call', id: 't1', name: 'pay', arguments: {} },
        { type: 'tool_call', id: 't2', name: 'read', arguments: {} },
      ],
    });
    const unsafe = make([textReply('checked')], [tool('pay', false), tool('read', true)]);
    await new DurableAgent({
      agent: unsafe.agent,
      step: new MemoryStep(),
      transcript: unsafeTranscript,
    }).run({ name: 'p', signal: new AbortController().signal });
    assert.deepEqual(log, ['read', 'read'], 'only replay-safe calls ran again');
    assert.match(messageText(unsafeTranscript.messages[2]!), /outcome is unknown/);
  });
});

it('copies workspace bytes from another realm', async () => {
  const bytes = runInNewContext('Uint8Array.of(65, 66)') as Uint8Array;
  const ws = new MemoryWorkspace({ maxBytes: 2, maxFiles: 1 });
  await ws.write('notes', bytes);
  const otherView = Object.defineProperty(new Uint16Array([1]), Symbol.toStringTag, {
    value: 'Uint8Array',
  });
  await assert.rejects(ws.write('notes', otherView as unknown as Uint8Array), TypeError);
  bytes.fill(0);
  assert.equal(await ws.read('notes'), 'AB');
});

it('keeps unknown script text out of fake engine diagnostics', async () => {
  const engine = new FakeScriptEngine({});
  const host = { tools: [], print() {}, call: async () => null };
  await assert.rejects(
    engine.run('private-input', host, {
      deadline: Date.now() + 1000,
      signal: new AbortController().signal,
    }),
    (error: unknown) =>
      error instanceof Error &&
      !error.message.includes('private-input') &&
      'code' in error &&
      error.code === 'unknown_script',
  );
});

it('enforces the durable record byte budget on restore, delivery and completion', async () => {
  const limits = { maxRecordBytes: 5 };
  const options = { signal: new AbortController().signal };
  const step = new MemoryStep(limits);
  const oversized = { code: 'json_too_large' };
  assert.throws(() => new MemoryStep({ ...limits, completed: { prior: 'abcd' } }), oversized);
  assert.throws(() => step.send('message', 'abcd'), oversized);
  await assert.rejects(
    step.do('result', async () => 'abcd', options),
    oversized,
  );
  assert.equal(await step.do('result', async () => '界', options), '界');
});

it('honors cancellation from the runtime conformance runner', async () => {
  const cases = workspaceConformance(() => workspace());
  const signal = AbortSignal.abort(new Error('stop probes'));
  await assert.rejects(cases[0]!.run(signal), (error) => error === signal.reason);
});
