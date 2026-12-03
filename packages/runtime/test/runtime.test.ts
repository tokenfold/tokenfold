import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  Agent,
  FunctionTool,
  MemoryCheckpointer,
  type Tool,
  type ToolContext,
  ToolRegistry,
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
import { type Json, ManualClock } from '@tokenfold/util';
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
  WorkspaceError,
  WorkspaceToolkit,
} from '../src/index.ts';
import { durableStepConformance, FakeScriptEngine, workspaceConformance } from '../src/testing.ts';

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

  it('bounds files and bytes, and moves a file even when full', async () => {
    const ws = new MemoryWorkspace({ maxFiles: 2, maxBytes: 10 });
    await ws.write('a', '12345');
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
    () => new FilteredWorkspace({ workspace: workspace(), hide: ['hidden'] }),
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

  it('runs a script that calls tools, with printed output and a return value', async () => {
    const engine = new FakeScriptEngine({
      sum: async (host) => {
        const x = (await host.call('add', { a: 1, b: 2 }, new AbortController().signal)) as number;
        const y = (await host.call('add', { a: x, b: 10 }, new AbortController().signal)) as number;
        host.print(`total ${y}`);
        try {
          await host.call('fails', {}, new AbortController().signal);
        } catch (error) {
          host.print((error as Error).message);
        }
        return { y };
      },
    });
    const tool = new CodemodeTool({
      engine,
      tools: [add, fails],
      gate: null,
      clock: new ManualClock(1000),
    });
    const result = await call(tool, { script: 'sum' }, ctx({ operationId: 'thread:c9' }));
    assert.equal(text(result), 'total 13\nnope\nReturned: {"y":13}');
    assert.deepEqual((result as { structured?: Json }).structured, { y: 13 });
    const run = engine.runs[0]!.options;
    assert.equal(run.startedAt, 1000);
    const again = new FakeScriptEngine({ sum: async () => null });
    await call(
      new CodemodeTool({ engine: again, tools: [add], gate: null }),
      { script: 'sum' },
      ctx({ operationId: 'thread:c9' }),
    );
    assert.equal(again.runs[0]!.options.seed, run.seed, 'the same call gets the same seed');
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
    const engine = new FakeScriptEngine({
      // The engine's own deadline fires before the tool's timer does.
      overdue: async () => {
        clock.advance(1000);
        throw new Error('The script ran past its deadline.');
      },
      broken: async () => {
        throw new Error('ReferenceError: x is not defined');
      },
    });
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

describe('MemoryStep', () => {
  it('records completed steps so a replay does not run them again', async () => {
    const first = new MemoryStep();
    let ran = 0;
    const charge = (value: string) => async (): Promise<string> => {
      ran++;
      return value;
    };
    assert.equal(await first.do('charge', charge('charged')), 'charged');
    assert.equal(await first.do('charge', charge('again')), 'charged');
    const replay = new MemoryStep({ completed: first.snapshot() });
    assert.equal(await replay.do('charge', charge('again')), 'charged');
    assert.equal(ran, 1);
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
      { retries: { limit: 3, delayMs: 100, backoff: 'exponential' } },
    );
    assert.equal(value, 'ok');
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [100, 500]);
    await assert.rejects(
      step.do('hang', () => new Promise(() => undefined), { timeoutMs: 10 }),
      /longer than 10 ms/,
    );
  });

  it('delivers events to waiting steps and times out', async () => {
    const step = new MemoryStep();
    const waiting = step.waitForEvent<Json>('approval', { type: 'approved', timeoutMs: 1000 });
    step.send('approved', { by: 'ada' });
    assert.deepEqual(await waiting, { by: 'ada' });
    step.send('early', 1);
    assert.equal(await step.waitForEvent('later', { type: 'early', timeoutMs: 1000 }), 1);
    await assert.rejects(
      step.waitForEvent('never', { type: 'nothing', timeoutMs: 5 }),
      /longer than 5 ms/,
    );
  });
});

describe('DurableAgent', () => {
  class Transcript {
    readonly messages: Message[] = [];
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
    safe.messages.push(userMessage('go'), crashed);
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
      content: [{ type: 'tool_call', id: 't1', name: 'pay', arguments: {} }],
    });
    const unsafe = make([textReply('checked')], [tool('pay', false)]);
    await new DurableAgent({
      agent: unsafe.agent,
      step: new MemoryStep(),
      transcript: unsafeTranscript,
    }).run({ name: 'p', signal: new AbortController().signal });
    assert.deepEqual(log, ['read'], 'the unsafe call did not run again');
    assert.match(messageText(unsafeTranscript.messages[2]!), /outcome is unknown/);
  });
});
