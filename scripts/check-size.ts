// Reports the minified and gzipped size of package roots and selected runtime subpaths, bundled for a platform-neutral
// target, and fails when an entry point exceeds its budget. Run with `pnpm size`.
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

interface Entry {
  readonly name: string;
  readonly path: string;
  /** Gzipped budget in kilobytes. */
  readonly budgetKb: number;
}

const entries: readonly Entry[] = [
  { name: '@tokenfold/util', path: 'packages/util/src/index.ts', budgetKb: 5.5 },
  { name: '@tokenfold/schema', path: 'packages/schema/src/index.ts', budgetKb: 16 },
  { name: '@tokenfold/schema/formats', path: 'packages/schema/src/formats.ts', budgetKb: 3 },
  { name: '@tokenfold/ai', path: 'packages/ai/src/index.ts', budgetKb: 7.5 },
  {
    name: '@tokenfold/ai/cloudflare',
    path: 'packages/ai/src/providers/cloudflare.ts',
    budgetKb: 8,
  },
  { name: '@tokenfold/ai/openai', path: 'packages/ai/src/providers/openai.ts', budgetKb: 7 },
  { name: '@tokenfold/ai/anthropic', path: 'packages/ai/src/providers/anthropic.ts', budgetKb: 9 },
  { name: '@tokenfold/ai/google', path: 'packages/ai/src/providers/google.ts', budgetKb: 9 },
  { name: '@tokenfold/ai/bedrock', path: 'packages/ai/src/providers/bedrock.ts', budgetKb: 11 },
  { name: '@tokenfold/agent', path: 'packages/agent/src/index.ts', budgetKb: 24.5 },
  { name: '@tokenfold/agent/wire', path: 'packages/agent/src/wire/index.ts', budgetKb: 4 },
  { name: '@tokenfold/harness', path: 'packages/harness/src/index.ts', budgetKb: 21.5 },
  { name: '@tokenfold/policy', path: 'packages/policy/src/index.ts', budgetKb: 11 },
  { name: '@tokenfold/telemetry', path: 'packages/telemetry/src/index.ts', budgetKb: 8 },
  { name: '@tokenfold/telemetry/otlp', path: 'packages/telemetry/src/otlp.ts', budgetKb: 4 },
  { name: '@tokenfold/telemetry/genai', path: 'packages/telemetry/src/genai.ts', budgetKb: 3 },
  { name: '@tokenfold/memory', path: 'packages/memory/src/index.ts', budgetKb: 2.5 },
  { name: '@tokenfold/skills', path: 'packages/skills/src/index.ts', budgetKb: 14.5 },
  { name: '@tokenfold/evals', path: 'packages/evals/src/index.ts', budgetKb: 10 },
  { name: '@tokenfold/runtime', path: 'packages/runtime/src/index.ts', budgetKb: 36 },
  { name: '@tokenfold/mcp', path: 'packages/mcp/src/index.ts', budgetKb: 13.5 },
  { name: '@tokenfold/mcp/oauth', path: 'packages/mcp/src/oauth.ts', budgetKb: 6.5 },
  {
    name: '@tokenfold/quickjs (with quickjs-wasi JS, not the .wasm)',
    path: 'packages/quickjs/src/index.ts',
    budgetKb: 16,
  },
];

const kb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} kB`.padStart(9);

let over = false;
console.log(
  `${'entry'.padEnd(38)}${'minified'.padStart(9)}${'gzip'.padStart(9)}${'budget'.padStart(9)}`,
);
for (const entry of entries) {
  const result = await build({
    entryPoints: [entry.path],
    bundle: true,
    minify: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2024',
    logLevel: 'silent',
  });
  const code = result.outputFiles[0]!.contents;
  const gzipped = gzipSync(code).byteLength;
  const flag = gzipped > entry.budgetKb * 1024 ? '  over budget' : '';
  if (flag) over = true;
  console.log(
    `${entry.name.padEnd(38)}${kb(code.byteLength)}${kb(gzipped)}${kb(entry.budgetKb * 1024)}${flag}`,
  );
}
if (over) process.exitCode = 1;
