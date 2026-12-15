import assert from 'node:assert/strict';
import { it } from 'node:test';
import { MemoryShell } from '../src/index.ts';
import { shellConformance } from '../src/testing.ts';

for (const probe of shellConformance(
  () => new MemoryShell([{ command: 'sample', output: 'abcde' }]),
  'sample',
))
  it(probe.name, probe.run);

it('matches argv exactly, clips UTF-8 and isolates fixtures', async () => {
  const command = ['echo', 'hello world'];
  const row = { command, output: 'é🙂', exitCode: 3 };
  const shell = new MemoryShell([row]);
  row.output = '';
  command.push('changed');
  const options = { timeoutMs: 100, maxOutputBytes: 4 };
  assert.deepEqual(await shell.exec(['echo', 'hello world'], options), {
    output: 'é',
    exitCode: 3,
    truncated: true,
    timedOut: false,
  });
  assert.equal((await shell.exec('echo hello world', options)).exitCode, 127);
  assert.throws(() => new MemoryShell([row], { maxEntries: 0 }), RangeError);
});
