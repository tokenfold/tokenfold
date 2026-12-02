// Runs the smoke checks in a browser. scripts/check-dist.ts serves this page, the bundle and the
// QuickJS binary from a local server; the page posts its result back to /result.
import { smoke } from './smoke.ts';

let body: string;
try {
  const quickjsWasm = new Uint8Array(await (await fetch('./quickjs.wasm')).arrayBuffer());
  const passed = await smoke({ quickjsWasm });
  body = `${passed.map((line) => `ok  ${line}`).join('\n')}\nDIST-SMOKE-PASSED`;
} catch (error) {
  body = `DIST-SMOKE-FAILED ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
}
await fetch('./result', { method: 'POST', body });
