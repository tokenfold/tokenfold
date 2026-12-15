import { TokenfoldError } from '@tokenfold/util';
import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
import { SkillError } from './errors.ts';
import type { SkillSource } from './source.ts';

export type { ConformanceCase } from '@tokenfold/util/testing';

/** The factory seeds a fresh source from the supplied relative paths and UTF-8 text. */
export function skillSourceConformance(
  create: (
    files: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ) => SkillSource | Promise<SkillSource>,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'lists the requested prefix and reads its file bytes',
      async run(signal) {
        const source = await create({ 'one/a.md': 'é', 'two/b.md': 'other' }, signal);
        const paths: string[] = [];
        for await (const path of source.list('one/', signal)) {
          if (paths.length)
            throw new TokenfoldError('conformance_failed', 'Unexpected extra path.');
          paths.push(path);
        }
        if (paths.length !== 1 || paths[0] !== 'one/a.md')
          throw new TokenfoldError('conformance_failed', 'Unexpected source listing.');
        const bytes = await source.read(paths[0], signal);
        if (bytes.length !== 2 || bytes[0] !== 195 || bytes[1] !== 169)
          throw new TokenfoldError('conformance_failed', 'Unexpected source bytes.');
      },
    },
    {
      name: 'lists nothing for a prefix no path starts with',
      async run(signal) {
        const source = await create({ 'one/a.md': 'a', 'two/b.md': 'b' }, signal);
        for await (const _ of source.list('three/', signal))
          throw new TokenfoldError('conformance_failed', 'An unrelated prefix listed a file.');
        let found = false;
        for await (const path of source.list('on', signal)) {
          if (path !== 'one/a.md' || found)
            throw new TokenfoldError(
              'conformance_failed',
              'A prefix listing returned an unexpected file.',
            );
          found = true;
        }
        if (!found)
          throw new TokenfoldError(
            'conformance_failed',
            'A prefix listing omitted the matching file.',
          );
      },
    },
    {
      name: 'returns exactly the first maxBytes bytes when asked for fewer than the file holds',
      async run(signal) {
        const text = 'abcdefgh';
        const source = await create({ 'a.md': text }, signal);
        for (const max of [0, 1, 3, 8, 20]) {
          const bytes = await source.read('a.md', signal, max);
          const expected = new TextEncoder().encode(text).subarray(0, max);
          if (bytes.length !== expected.length || bytes.some((b, i) => b !== expected[i]))
            throw new TokenfoldError(
              'conformance_failed',
              `read with maxBytes ${max} returned ${bytes.length} bytes.`,
            );
        }
      },
    },
    {
      name: 'reports missing files with not_found',
      async run(signal) {
        const source = await create({}, signal);
        try {
          await source.read('missing.md', signal);
        } catch (error) {
          if (error instanceof SkillError && error.code === 'not_found') return;
          throw error;
        }
        throw new TokenfoldError('conformance_failed', 'A missing skill file was returned.');
      },
    },
    {
      name: 'rejects cancelled reads and listings with the abort reason',
      async run(signal) {
        const source = await create({ 'a.md': 'a' }, signal);
        const aborted = AbortSignal.abort(new Error('cancelled'));
        for (const work of [
          () => source.read('a.md', aborted),
          () => source.list('', aborted)[Symbol.asyncIterator]().next(),
        ]) {
          try {
            await work();
          } catch (error) {
            if (error === aborted.reason) continue;
            throw error;
          }
          throw new TokenfoldError('conformance_failed', 'A cancelled source operation succeeded.');
        }
      },
    },
  ]);
}
