import { SkillError } from './errors.ts';
import type { SkillSource } from './source.ts';

export interface ConformanceCase {
  readonly name: string;
  run(): Promise<void>;
}

/** The factory seeds a fresh source from the supplied relative paths and UTF-8 text. */
export function skillSourceConformance(
  create: (files: Readonly<Record<string, string>>) => SkillSource | Promise<SkillSource>,
): ConformanceCase[] {
  return [
    {
      name: 'lists the requested prefix and reads its file bytes',
      async run() {
        const source = await create({ 'one/a.md': 'é', 'two/b.md': 'other' });
        const paths: string[] = [];
        for await (const path of source.list('one/')) paths.push(path);
        if (paths.length !== 1 || paths[0] !== 'one/a.md')
          throw new Error('Unexpected source listing.');
        const bytes = await source.read(paths[0]);
        if (bytes.length !== 2 || bytes[0] !== 195 || bytes[1] !== 169)
          throw new Error('Unexpected source bytes.');
      },
    },
    {
      name: 'reports missing files with not_found',
      async run() {
        const source = await create({});
        try {
          await source.read('missing.md');
        } catch (error) {
          if (error instanceof SkillError && error.code === 'not_found') return;
          throw error;
        }
        throw new Error('A missing skill file was returned.');
      },
    },
    {
      name: 'rejects cancelled reads and listings with the abort reason',
      async run() {
        const source = await create({ 'a.md': 'a' });
        const signal = AbortSignal.abort(new Error('cancelled'));
        for (const work of [
          () => source.read('a.md', signal),
          () => source.list('', signal)[Symbol.asyncIterator]().next(),
        ]) {
          try {
            await work();
          } catch (error) {
            if (error === signal.reason) continue;
            throw error;
          }
          throw new Error('A cancelled source operation succeeded.');
        }
      },
    },
  ];
}
