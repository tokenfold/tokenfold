import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ToolRegistry, type ToolResult } from '@tokenfold/agent';
import type { JsonObject } from '@tokenfold/util';
import { MemoryWorkspace } from '../src/memory-workspace.ts';
import { WorkspaceToolkit, type WorkspaceToolkitOptions } from '../src/workspace-toolkit.ts';

function assertDenied(result: string | ToolResult): void {
  assert.ok(typeof result === 'object' && result.isError === true);
}

function guarded(ws: MemoryWorkspace, options: WorkspaceToolkitOptions = {}) {
  const registry = new ToolRegistry(
    new WorkspaceToolkit(ws, { requireReadBeforeEdit: true, ...options }).tools(),
  );
  const call = (name: string, args: JsonObject) => {
    const tool = registry.get(name)!;
    return tool.execute(tool.parse?.(args) ?? args, {
      callId: 'call',
      operationId: 'operation',
      signal: new AbortController().signal,
      progress() {},
      endRun() {},
      stopRun() {},
    });
  };
  return {
    read: (path: string, offset = 1, limit = 1) => call('read_file', { path, offset, limit }),
    write: (path: string, content: string) => call('write_file', { path, content }),
    edit: (path: string, old: string, all = false) =>
      call('edit_file', { path, old_text: old, new_text: 'edited', replace_all: all }),
  };
}

it('guards every replacement with a read from the same toolkit and version', async () => {
  const ws = new MemoryWorkspace({
    maxFiles: 10,
    maxBytes: 4096,
    files: { file: 'same\nsame\nthird' },
  });
  const session = guarded(ws);
  await session.read('./file');
  assertDenied(await session.edit('file', 'same', true));
  await session.read('file', 2);
  assertDenied(await guarded(ws).edit('file', 'same', true));
  await session.edit('file', 'same', true);
  assert.equal(await ws.read('file'), 'edited\nedited\nthird');
  await session.read('file', 3);
  await ws.write('file', 'changed\nthird');
  assertDenied(await session.edit('file', 'third'));
  assert.equal(await ws.read('file'), 'changed\nthird');
});

it('tracks displayed source characters across clipping, BOM and line endings', async () => {
  const ws = new MemoryWorkspace({
    maxFiles: 10,
    maxBytes: 4096,
    files: { file: '\uFEFF12345678😀tail\r\nsecond\r\nthird' },
  });
  const session = guarded(ws, { maxLineChars: 10 });
  await session.read('file', 1, 3);
  for (const hidden of ['\uFEFF', '😀', 'tail', '8😀']) {
    assertDenied(await session.edit('file', hidden));
  }
  await session.edit('file', 'second\r\nthird');
  assert.equal(await ws.read('file'), '12345678😀tail\r\nedited');
});

it('evicts old read ranges and rejects invalid guard options', async () => {
  const ws = new MemoryWorkspace({ maxFiles: 10, maxBytes: 4096, files: { a: 'one', b: 'two' } });
  assert.throws(() => guarded(ws, { maxReadRanges: 0 }), RangeError);
  assert.throws(() => guarded(ws, { requireReadBeforeEdit: 'true' as never }), TypeError);
  const session = guarded(ws, { maxReadRanges: 1 });
  await session.read('a');
  await session.read('b');
  assertDenied(await session.edit('a', 'one'));
  await session.edit('b', 'two');
  assert.equal(await ws.read('b'), 'edited');
});

it('refuses a read snapshot raced by a write even if the targeted text survives', async () => {
  const ws = new MemoryWorkspace({ maxFiles: 10, maxBytes: 4096, files: { file: 'same\nbefore' } });
  const original = ws.readBytes.bind(ws);
  ws.readBytes = async (path, options) => {
    const bytes = await original(path, options);
    await ws.write(path, 'same\nafter');
    return bytes;
  };
  const session = guarded(ws);
  const read = await session.read('file');
  ws.readBytes = original;
  assertDenied(read);
  assertDenied(await session.edit('file', 'same'));
});

it('lets write_file create files but overwrite only a fully read current version', async () => {
  const ws = new MemoryWorkspace({
    maxFiles: 10,
    maxBytes: 4096,
    files: { file: 'one\ntwo\nthree', bom: '\uFEFFa\nb' },
  });
  const session = guarded(ws);
  assert.match(JSON.stringify(await session.write('new.txt', 'fresh')), /Wrote 5 bytes/);
  assert.equal(await ws.read('new.txt'), 'fresh');
  assertDenied(await session.write('new.txt', 'again'));
  assertDenied(await session.write('file', 'replaced'));
  await session.read('file', 1, 2);
  assertDenied(await session.write('file', 'replaced'));
  await session.read('file', 2, 2);
  await session.write('file', 'replaced');
  assert.equal(await ws.read('file'), 'replaced');
  assertDenied(await session.write('file', 'again'));
  await session.read('bom', 1, 2);
  await session.write('bom', 'plain');
  assert.equal(await ws.read('bom'), 'plain');
  await session.read('file', 1, 1);
  await ws.write('file', 'changed');
  assertDenied(await session.write('file', 'stale'));
  assert.equal(await ws.read('file'), 'changed');
  const open = new ToolRegistry(new WorkspaceToolkit(ws).tools()).get('write_file')!;
  await open.execute(open.parse?.({ path: 'file', content: 'free' }) ?? {}, {
    callId: 'call',
    operationId: 'operation',
    signal: new AbortController().signal,
    progress() {},
    endRun() {},
    stopRun() {},
  });
  assert.equal(await ws.read('file'), 'free');
});
