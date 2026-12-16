import { TokenfoldError } from '@tokenfold/util';
import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
import type { MemoryStore } from './types.ts';
export function memoryStoreConformance(create: () => MemoryStore): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'isolates, updates, rates and forgets scoped memory',
      async run(signal) {
        const store = create();
        await store.put('a', { id: '1', kind: 'entity', text: 'Alice' }, signal);
        if (
          (await store.get('b', '1', signal)) ||
          (await store.forget('b', '1', signal)) ||
          (await store.rate('b', '1', true, signal)) ||
          (await store.search('b', { text: 'Alice' }, signal)).length
        )
          throw new TokenfoldError('conformance_failed', 'Memory scope failed.');
        await store.put('a', { id: '1', kind: 'entity', text: 'Bob' }, signal);
        await store.rate('a', '1', true, signal);
        const records = await store.search('a', { text: 'Bob' }, signal);
        if (
          records.length !== 1 ||
          records[0]?.text !== 'Bob' ||
          records[0].feedback !== 1 ||
          !(await store.forget('a', '1', signal)) ||
          (await store.get('a', '1', signal))
        )
          throw new TokenfoldError('conformance_failed', 'Memory lifecycle failed.');
      },
    },
  ]);
}
