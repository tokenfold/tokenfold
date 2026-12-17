import { TokenfoldError } from '@tokenfold/util';
import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
import type { MemoryStore, VersionedMemoryFeedback } from './types.ts';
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

/** Version checks must survive identical rewrites and remain scoped to the caller. */
export function versionedFeedbackConformance(
  create: () => MemoryStore & VersionedMemoryFeedback,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'rates only the retrieved version and preserves it across ratings',
      async run(signal) {
        const store = create();
        const record = { id: 'guide', text: 'Release guide', kind: 'workflow' } as const;
        await store.put('a', record, signal);
        await store.put('b', record, signal);
        const [shown] = await store.search('a', { text: 'Release' }, signal);
        if (!shown?.version)
          throw new TokenfoldError('conformance_failed', 'Missing memory version.');
        const reference = { id: shown.id, version: shown.version };
        if (
          (await store.rateIfCurrent('b', reference, true, signal)) ||
          !(await store.rateIfCurrent('a', reference, true, signal)) ||
          !(await store.rateIfCurrent('a', reference, true, signal)) ||
          (await store.get('a', record.id, signal))?.feedback !== 2
        )
          throw new TokenfoldError(
            'conformance_failed',
            'Versioned feedback scope or rating failed.',
          );
        await store.put('a', record, signal);
        if (
          (await store.rateIfCurrent('a', reference, false, signal)) ||
          (await store.get('a', record.id, signal))?.feedback !== 0
        )
          throw new TokenfoldError('conformance_failed', 'Stale feedback changed a replacement.');
      },
    },
  ]);
}
