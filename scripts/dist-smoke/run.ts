// Runs the smoke checks on Node, Bun or Deno: `node src/run.ts` in the consumer project.
import { readFile } from 'node:fs/promises';
import { smoke } from './smoke.ts';

const runtime =
  'Deno' in globalThis
    ? 'deno'
    : 'Bun' in globalThis
      ? 'bun'
      : `node ${globalThis.process.version}`;
const wasm = await readFile(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')));
const passed = await smoke({ quickjsWasm: wasm });
for (const line of passed) console.log(`ok  ${line}`);
console.log(`dist smoke passed on ${runtime}`);
