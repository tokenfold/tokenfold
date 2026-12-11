import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));

export async function testWorkerd(entry: string, wasm: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'tokenfold-workerd-'));
  try {
    await build({
      entryPoints: [entry],
      outfile: join(dir, 'worker.js'),
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2024',
      conditions: ['workerd', 'worker', 'browser'],
      mainFields: ['module', 'main'],
      external: ['./quickjs.wasm'],
    });
    await copyFile(wasm, join(dir, 'quickjs.wasm'));
    await writeFile(
      join(dir, 'config.capnp'),
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [(name = "main", worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
    (name = "quickjs.wasm", wasm = embed "quickjs.wasm"),
  ],
  compatibilityDate = "2026-11-01",
))]);
`,
    );
    execFileSync(join(root, 'node_modules/.bin/workerd'), ['test', 'config.capnp'], {
      cwd: dir,
      stdio: 'inherit',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await testWorkerd(
    join(root, 'scripts/workerd-conformance.ts'),
    join(root, 'packages/quickjs/node_modules/quickjs-wasi/quickjs.wasm'),
  );
}
