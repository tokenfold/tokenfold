// Fails when package source uses anything outside the web-standard globals every supported runtime
// shares: Node, Deno, Bun, Cloudflare Workers and browsers. Run with `pnpm check:portability`.
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

interface Rule {
  readonly pattern: RegExp;
  readonly reason: string;
}

const rules: readonly Rule[] = [
  {
    pattern: /\bfrom\s+['"](node|bun|cloudflare|deno):/,
    reason: 'imports a runtime-specific module',
  },
  {
    pattern: /\bimport\(\s*['"](node|bun|cloudflare|deno):/,
    reason: 'imports a runtime-specific module',
  },
  { pattern: /\brequire\s*\(/, reason: 'uses require (ESM only)' },
  { pattern: /\bprocess\s*\.\s*\w/, reason: 'uses process (Node-only)' },
  {
    pattern: /\bBuffer\s*\.\s*\w|\bnew\s+Buffer\b/,
    reason: 'uses Buffer (Node-only); use Uint8Array',
  },
  { pattern: /\b__(dirname|filename)\b/, reason: 'uses __dirname or __filename (CommonJS only)' },
  { pattern: /\bDeno\s*\./, reason: 'uses the Deno namespace' },
  { pattern: /\bBun\s*\./, reason: 'uses the Bun namespace' },
  {
    pattern: /\bsetImmediate\s*\(/,
    reason: 'uses setImmediate (not in browsers or Workers); use queueMicrotask or setTimeout',
  },
];

const root = new URL('..', import.meta.url).pathname;
const packagesDir = join(root, 'packages');

async function* sourceFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (entry.name.endsWith('.ts')) yield path;
  }
}

function withoutComments(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return '';
  return line.replace(/\/\/.*$/, '');
}

const problems: string[] = [];
let checked = 0;
for (const name of await readdir(packagesDir)) {
  const src = join(packagesDir, name, 'src');
  let files: AsyncGenerator<string>;
  try {
    await readdir(src);
    files = sourceFiles(src);
  } catch {
    continue;
  }
  for await (const file of files) {
    checked++;
    const lines = (await readFile(file, 'utf8')).split('\n');
    lines.forEach((line, index) => {
      const code = withoutComments(line);
      for (const rule of rules) {
        if (rule.pattern.test(code))
          problems.push(`${relative(root, file)}:${index + 1}: ${rule.reason}`);
      }
    });
  }
}

if (problems.length > 0) {
  console.error(`Portability check failed:\n${problems.join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`Portability check passed (${checked} files).`);
}
