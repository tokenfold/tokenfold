// Runs the smoke checks in workerd, the Cloudflare Workers runtime, through its `test` handler.
// Bundled with esbuild; the QuickJS binary is a separate Wasm module in the workerd config.
import quickjsWasm from './quickjs.wasm';
import { smoke } from './smoke.ts';

export default {
  async test(): Promise<void> {
    const passed = await smoke({ quickjsWasm });
    for (const line of passed) console.log(`ok  ${line}`);
    console.log('dist smoke passed on workerd');
  },
};
