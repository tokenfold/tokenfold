// Tests the packages as they are published, not as the workspace sees them. Builds, packs every
// package with `pnpm pack` (which applies `publishConfig` and replaces `workspace:*`), installs
// the tarballs into a fresh project in `.dist-smoke/`, then:
//
// 1. type-checks a consumer against the shipped `.d.ts` files, with `skipLibCheck` off;
// 2. imports every public entry point and runs scripts/dist-smoke/smoke.ts on Node (the host),
//    on workerd (the Cloudflare Workers runtime) and in headless Chrome.
//
// `pnpm test:dist` runs all of that. `pnpm test:dist:runtimes` then runs the same checks on
// Node 24, Node 26, Bun and Deno in Docker. Set CHROME_BIN to choose the browser.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, '.dist-smoke');
const smokeSrc = join(root, 'scripts', 'dist-smoke');
const bin = (name: string): string => join(root, 'node_modules', '.bin', name);

function step(title: string): void {
  console.log(`\n== ${title}`);
}

function run(command: string, args: readonly string[], cwd = root): void {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status ?? result.signal}`);
  }
}

interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly publishConfig?: { readonly exports?: Record<string, unknown> };
}

/** The published packages, from packages/*. */
async function packages(): Promise<{ dir: string; manifest: Manifest }[]> {
  const found: { dir: string; manifest: Manifest }[] = [];
  for (const name of (await readdir(join(root, 'packages'))).sort()) {
    const file = join(root, 'packages', name, 'package.json');
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(await readFile(file, 'utf8')) as Manifest;
    if (manifest.private !== true) found.push({ dir: join(root, 'packages', name), manifest });
  }
  return found;
}

/** A version from the workspace catalog, so the consumer installs what the workspace tests. */
async function catalogVersion(name: string): Promise<string> {
  const text = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8');
  const quoted = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const match = new RegExp(`^\\s+"?${quoted}"?:\\s*([^\\s#]+)`, 'm').exec(text);
  if (match === null) throw new Error(`${name} is not in the catalog.`);
  return match[1]!;
}

async function prepare(): Promise<void> {
  step('build');
  run('pnpm', ['build']);

  step('pack');
  await rm(out, { recursive: true, force: true });
  const tarballs = join(out, 'tarballs');
  await mkdir(tarballs, { recursive: true });
  const all = await packages();
  const deps: Record<string, string> = {};
  for (const { dir, manifest } of all) {
    execFileSync('pnpm', ['pack', '--pack-destination', tarballs], { cwd: dir, stdio: 'ignore' });
    const file = `${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`;
    if (!existsSync(join(tarballs, file))) throw new Error(`pnpm pack did not write ${file}.`);
    deps[manifest.name] = `file:./tarballs/${file}`;
    console.log(`packed ${manifest.name}`);
  }

  step('consumer project');
  await writeFile(
    join(out, 'package.json'),
    `${JSON.stringify(
      {
        name: 'tokenfold-dist-smoke',
        private: true,
        type: 'module',
        dependencies: {
          ...deps,
          // The optional peer of @tokenfold/mcp/server.
          '@modelcontextprotocol/server': await catalogVersion('@modelcontextprotocol/server'),
          // Apps load the QuickJS binary themselves, so they depend on quickjs-wasi directly.
          'quickjs-wasi': await catalogVersion('quickjs-wasi'),
        },
        devDependencies: {
          '@types/node': await catalogVersion('@types/node'),
          '@cloudflare/workers-types': await catalogVersion('@cloudflare/workers-types'),
        },
      },
      null,
      2,
    )}\n`,
  );
  // Its own workspace root, so the repository's workspace is not picked up. Packages depend on
  // each other by version, which is not on npm yet, so overrides point those at the tarballs.
  await writeFile(
    join(out, 'pnpm-workspace.yaml'),
    [
      'minimumReleaseAge: 4320',
      'strictDepBuilds: true',
      'overrides:',
      ...Object.entries(deps).map(([name, spec]) => `  "${name}": "${spec}"`),
      '',
    ].join('\n'),
  );
  await writeFile(join(out, 'deno.json'), '{ "nodeModulesDir": "manual" }\n');
  await writeFile(
    join(out, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2024',
          lib: ['ES2024', 'ESNext.Disposable', 'DOM', 'DOM.Iterable'],
          types: ['node'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          // Check the shipped declarations, not only this project's files.
          skipLibCheck: false,
        },
        include: ['src'],
      },
      null,
      2,
    )}\n`,
  );
  await cp(smokeSrc, join(out, 'src'), { recursive: true });

  // One namespace import per public entry point, from each package's publishConfig.exports.
  const entries: string[] = [];
  for (const { manifest } of all) {
    for (const key of Object.keys(manifest.publishConfig?.exports ?? { '.': null })) {
      entries.push(key === '.' ? manifest.name : `${manifest.name}/${key.slice(2)}`);
    }
  }
  await writeFile(
    join(out, 'src', 'entries.ts'),
    [
      '// Generated by scripts/check-dist.ts: every public entry point of every package.',
      ...entries.map((name, i) => `import * as e${i} from '${name}';`),
      '',
      'export const ENTRY_POINTS: Readonly<Record<string, object>> = {',
      ...entries.map((name, i) => `  '${name}': e${i},`),
      '};',
      '',
    ].join('\n'),
  );

  step('install');
  run('pnpm', ['install', '--prefer-offline'], out);
}

async function typecheck(): Promise<void> {
  step('types: a consumer against the shipped .d.ts files');
  run(bin('tsc'), ['-p', join(out, 'tsconfig.json')]);
  step('types: MCP with Cloudflare Workers globals');
  run(bin('tsc'), ['-p', join(out, 'src', 'tsconfig.workers.json')]);
}

async function node(): Promise<void> {
  step(`node ${process.version}`);
  run(process.execPath, [join(out, 'src', 'run.ts')], out);
}

async function bundle(entry: string, platform: 'browser' | 'neutral'): Promise<string> {
  const result = await build({
    absWorkingDir: out,
    entryPoints: [join(out, 'src', entry)],
    bundle: true,
    write: false,
    format: 'esm',
    platform,
    target: 'es2024',
    conditions: platform === 'neutral' ? ['workerd', 'worker', 'browser'] : [],
    mainFields: ['module', 'main'],
    external: ['./quickjs.wasm'],
    logLevel: 'warning',
  });
  return result.outputFiles[0]!.text;
}

async function workerd(): Promise<void> {
  step('workerd');
  const dir = join(out, 'workerd');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'worker.js'), await bundle('worker.ts', 'neutral'));
  await cp(join(out, 'node_modules', 'quickjs-wasi', 'quickjs.wasm'), join(dir, 'quickjs.wasm'));
  await writeFile(
    join(dir, 'config.capnp'),
    [
      'using Workerd = import "/workerd/workerd.capnp";',
      'const config :Workerd.Config = (services = [(name = "main", worker = .smoke)]);',
      'const smoke :Workerd.Worker = (',
      '  modules = [',
      '    (name = "worker.js", esModule = embed "worker.js"),',
      '    (name = "quickjs.wasm", wasm = embed "quickjs.wasm"),',
      '  ],',
      '  compatibilityDate = "2026-11-01",',
      ');',
      '',
    ].join('\n'),
  );
  run(bin('workerd'), ['test', join(dir, 'config.capnp')], dir);
}

function chrome(): string {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === '') continue;
    if (spawnSync(candidate, ['--version'], { stdio: 'ignore' }).status === 0) return candidate;
  }
  throw new Error('No Chrome or Chromium found. Install one or set CHROME_BIN.');
}

async function browser(): Promise<void> {
  const executable = chrome();
  step(`browser: ${execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim()}`);
  const dir = join(out, 'browser');
  await mkdir(dir, { recursive: true });
  const files: Record<string, { type: string; body: string | Buffer }> = {
    '/': {
      type: 'text/html',
      body: '<!doctype html><meta charset="utf-8"><title>dist smoke</title><script type="module" src="/smoke.js"></script>',
    },
    '/smoke.js': { type: 'text/javascript', body: await bundle('browser.ts', 'browser') },
    '/quickjs.wasm': {
      type: 'application/wasm',
      body: await readFile(join(out, 'node_modules', 'quickjs-wasi', 'quickjs.wasm')),
    },
  };
  // Real time, not --virtual-time-budget, which fast-forwards timers past real async work.
  let settle: (text: string) => void = () => undefined;
  const reported = new Promise<string>((resolve) => {
    settle = resolve;
  });
  const server = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/result') {
      let text = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        text += chunk;
      });
      request.on('end', () => {
        response.end();
        settle(text);
      });
      return;
    }
    const file = files[request.url ?? ''];
    response.writeHead(file === undefined ? 404 : 200, {
      'content-type': file?.type ?? 'text/plain',
    });
    response.end(file?.body ?? 'not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const child = spawn(
    executable,
    [
      '--headless',
      '--disable-gpu',
      '--no-sandbox',
      '--no-first-run',
      '--remote-debugging-port=0',
      `--user-data-dir=${join(dir, 'profile')}`,
      `http://127.0.0.1:${port}/`,
    ],
    { stdio: 'ignore' },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = await Promise.race([
      reported,
      new Promise<string>((resolve) => {
        timer = setTimeout(
          () => resolve('DIST-SMOKE-FAILED no result within 120 seconds'),
          120_000,
        );
      }),
    ]);
    if (!text.includes('DIST-SMOKE-PASSED'))
      throw new Error(`the browser run did not pass:\n${text}`);
    console.log(text.replace('DIST-SMOKE-PASSED', 'dist smoke passed in the browser'));
  } finally {
    clearTimeout(timer);
    child.kill();
    server.close();
  }
}

await prepare();
await typecheck();
await node();
await workerd();
await browser();
console.log('\nThe packed packages pass on Node, workerd and Chrome.');
