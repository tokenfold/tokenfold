import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { skillSourceConformance } from '@tokenfold/skills/testing';
import { type Digest, sha256 } from '@tokenfold/util';
import {
  buildBundle,
  GitignoreMatcher,
  MemorySkillSource,
  parseManifest,
  Skill,
  SkillBundle,
  SkillLoader,
  SkillPromotion,
  SkillRegistry,
} from '../src/index.ts';

const codes = (d: readonly { code: string }[]): string[] => d.map((x) => x.code);

function skillMd(name: string, description: string, body = 'Do the thing.'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

describe('skill source and discovery boundaries', () => {
  it('keeps valid skills when a listed file disappears before loading', async () => {
    const source = new MemorySkillSource({ 'skills/good.md': skillMd('good', 'Available') });
    const loader = new SkillLoader({
      source: {
        async *list(prefix) {
          yield* source.list(prefix);
          yield 'skills/missing.md';
        },
        read: source.read.bind(source),
      },
    });
    const result = await SkillRegistry.discover(loader, ['skills']);
    assert.deepEqual(
      result.registry.list().map((s) => s.name),
      ['good'],
    );
    assert.deepEqual(
      result.diagnostics.map((d) => [d.code, d.path]),
      [['not_found', 'skills/missing.md']],
    );
  });

  it('registers the skill metadata and file map that were validated', async () => {
    const digest = await sha256('skill');
    const files = new Map([['SKILL.md', digest]]);
    let names = 0;
    const init = {
      get name() {
        return ++names === 1 ? 'sample' : 'invalid name';
      },
      description: 'A sample skill.',
      activation: 'model' as const,
      fields: {},
      dir: 'sample',
      files,
      digest,
      body: 'Instructions.',
    };
    const skill = new Skill(init);
    assert.equal(new SkillRegistry([skill]).get('sample'), skill);
    assert.equal(names, 1);
    let reads = 0;
    assert.ok(
      new Skill({
        ...init,
        name: 'sample',
        get files() {
          return ++reads === 1 ? files : new Map();
        },
      }).files.has('SKILL.md'),
    );
    assert.equal(reads, 1);
  });

  it('keeps the submitted discovery roots after the caller reuses its array', async () => {
    const loader = new SkillLoader({
      source: new MemorySkillSource({
        'chosen/a.md': skillMd('a', 'Chosen.'),
        'other/b.md': skillMd('b', 'Other.'),
      }),
    });
    const roots = ['empty', 'chosen'];
    const pending = SkillRegistry.discover(loader, roots);
    roots[1] = 'other';
    const { registry } = await pending;
    assert.deepEqual(
      registry.list().map((skill) => skill.name),
      ['a'],
    );
  });

  it('keeps the submitted cancellation signal across discovery roots', async () => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const loader = new SkillLoader({
      source: {
        async *list(prefix) {
          options.signal = new AbortController().signal;
          if (prefix === 'second/') controller.abort();
          yield prefix;
        },
        async read() {
          return new Uint8Array();
        },
      },
    });
    await assert.rejects(
      SkillRegistry.discover(loader, ['first', 'second'], options),
      (e) => e === controller.signal.reason,
    );
  });

  it('rejects a cancelled listing even when the source is empty', async () => {
    const signal = AbortSignal.abort();
    await assert.rejects(
      new MemorySkillSource().list('', signal).next(),
      (e) => e === signal.reason,
    );
  });

  it('observes cancellation when a listing resumes after its final path', async () => {
    const controller = new AbortController();
    const listing = new MemorySkillSource({ a: 'one' }).list('', controller.signal);
    assert.equal((await listing.next()).value, 'a');
    controller.abort();
    await assert.rejects(listing.next(), (e) => e === controller.signal.reason);
  });

  it('preserves file contents after an invalid replacement', async () => {
    const source = new MemorySkillSource({ file: 'saved' });
    assert.throws(() => source.write('file', 5 as never), TypeError);
    assert.equal(new TextDecoder().decode(await source.read('file')), 'saved');
  });
});

describe('GitignoreMatcher', () => {
  it('matches the common syntax, last pattern winning', () => {
    const m = new GitignoreMatcher(
      [
        '# build output',
        '',
        '*.log',
        '!keep.log',
        'node_modules/',
        '/build',
        'docs/*.tmp',
        '**/cache/**',
        'a?c',
        '[abc].txt',
        '[!x]y',
        '\\#hash',
        'data[0-9]   ',
      ].join('\n'),
    );
    const ignored = [
      'x.log',
      'deep/dir/x.log',
      'node_modules/pkg/index.js',
      'sub/node_modules/a',
      'build/out.js',
      'docs/a.tmp',
      'one/cache/two/file',
      'cache/file',
      'abc',
      'b.txt',
      'zy',
      '#hash',
      'data7',
    ];
    const kept = [
      'keep.log',
      'deep/keep.log',
      'node_modules',
      'sub/build/out.js',
      'docs/deep/a.tmp',
      'one/cache',
      'abbc',
      'd.txt',
      'xy',
      'hash',
      'data',
      'SKILL.md',
    ];
    for (const path of ignored) assert.equal(m.ignores(path), true, path);
    for (const path of kept) assert.equal(m.ignores(path), false, path);
  });

  it('never re-includes a file inside an ignored directory', () => {
    const m = new GitignoreMatcher('secret/\n!secret/ok.txt\nlogs/*\n!logs/keep.txt\n');
    assert.equal(m.ignores('secret/ok.txt'), true);
    assert.equal(m.ignores('logs/keep.txt'), false);
    assert.equal(m.ignores('logs/other.txt'), true);
  });

  it('bounds patterns and stays fast on patterns built to backtrack', () => {
    assert.throws(() => new GitignoreMatcher('a\nb\nc', { maxPatterns: 2 }), RangeError);
    assert.throws(() => new GitignoreMatcher('x'.repeat(20), { maxPatternChars: 10 }), RangeError);
    const m = new GitignoreMatcher(`${'*a'.repeat(30)}b\n${'**/a/'.repeat(30)}b`);
    const started = performance.now();
    assert.equal(m.ignores('a'.repeat(128)), false);
    assert.equal(m.ignores(Array(100).fill('a').join('/')), false);
    assert.ok(performance.now() - started < 1000);
  });
});

describe('SkillLoader and .gitignore', () => {
  it('leaves ignored files out of the skill and its digest, but never SKILL.md', async () => {
    const md = skillMd('pdf', 'Fill PDF forms when asked.');
    const gitignore = 'node_modules/\n*.log\nSKILL.md\n';
    const source = new MemorySkillSource({
      'pdf/SKILL.md': md,
      'pdf/.gitignore': gitignore,
      'pdf/fill.py': 'print()',
      'pdf/run.log': 'noise',
      // A path the loader would refuse, were it not ignored.
      'pdf/node_modules/@scope/pkg/index.js': 'x',
    });
    const { skill, diagnostics } = await new SkillLoader({ source }).load('pdf');
    assert.deepEqual(codes(diagnostics), []);
    assert.deepEqual([...skill!.files.keys()].sort(), ['.gitignore', 'SKILL.md', 'fill.py']);
    const plain = new MemorySkillSource({
      'pdf/SKILL.md': md,
      'pdf/.gitignore': gitignore,
      'pdf/fill.py': 'print()',
    });
    const same = await new SkillLoader({ source: plain }).load('pdf');
    assert.equal(skill!.digest, same.skill!.digest);
  });

  it('refuses a .gitignore it cannot fully read, and bounds listed paths', async () => {
    const many = Array.from({ length: 501 }, (_, i) => `f${i}`).join('\n');
    const source = new MemorySkillSource({
      'a/SKILL.md': skillMd('a', 'Does a when asked.'),
      'a/.gitignore': many,
      'b/SKILL.md': skillMd('b', 'Does b when asked.'),
      'b/.gitignore': new Uint8Array([0xff, 0xfe]),
      'c/SKILL.md': skillMd('c', 'Does c when asked.'),
      'c/x1': '1',
      'c/x2': '2',
    });
    const loader = new SkillLoader({ source, limits: { paths: 2 } });
    assert.deepEqual(codes((await loader.load('a')).diagnostics), ['invalid_gitignore']);
    assert.deepEqual(codes((await loader.load('b')).diagnostics), ['invalid_gitignore']);
    assert.deepEqual(codes((await loader.load('c')).diagnostics), ['too_many_paths']);
  });
});

describe('single-file skills', () => {
  it('discovers <name>.md under a root, skips markdown without frontmatter, and prefers directories', async () => {
    const source = new MemorySkillSource({
      'skills/quick.md': skillMd('quick', 'Answers quickly when asked.'),
      'skills/README.md': '# My skills\n',
      'skills/pdf/SKILL.md': skillMd('pdf', 'Fill PDF forms when asked.', 'From the directory.'),
      'skills/pdf.md': skillMd('pdf', 'Fill PDF forms when asked.', 'From the file.'),
      'skills/misnamed.md': skillMd('other', 'Does other things when asked.'),
      'skills/notes/deep.md': skillMd('deep', 'Never a skill: not directly under a root.'),
    });
    const { registry, diagnostics } = await SkillRegistry.discover(new SkillLoader({ source }), [
      'skills',
    ]);
    assert.deepEqual(
      registry.list().map((s) => s.name),
      ['other', 'pdf', 'quick'],
    );
    assert.equal(await registry.activate('pdf'), 'From the directory.');
    const quick = registry.get('quick')!;
    assert.equal(quick.dir, 'skills');
    assert.equal(quick.entry, 'quick.md');
    assert.deepEqual([...quick.files.keys()], ['quick.md']);
    assert.deepEqual(codes(diagnostics).sort(), ['name_collision', 'name_mismatch']);
    assert.equal(diagnostics.find((d) => d.code === 'name_collision')!.path, 'skills/pdf.md');
  });

  it('keeps first-root-wins across roots, and finds none in a root that is a skill', async () => {
    const source = new MemorySkillSource({
      'one/pdf.md': skillMd('pdf', 'Fill PDF forms when asked.', 'From one.'),
      'two/pdf/SKILL.md': skillMd('pdf', 'Fill PDF forms when asked.', 'From two.'),
      'whole/SKILL.md': skillMd('whole', 'The whole root is one skill.'),
      'whole/part.md': skillMd('part', 'Only a file of the whole skill.'),
    });
    const loader = new SkillLoader({ source });
    const { registry, diagnostics } = await SkillRegistry.discover(loader, ['one', 'two', 'whole']);
    assert.equal(await registry.activate('pdf'), 'From one.');
    assert.equal(registry.get('part'), undefined);
    assert.deepEqual([...registry.get('whole')!.files.keys()].sort(), ['SKILL.md', 'part.md']);
    assert.deepEqual(codes(diagnostics), ['name_collision']);
  });

  it('loads a file directly, refusing SKILL.md and files without frontmatter', async () => {
    const source = new MemorySkillSource({
      'a.md': skillMd('a', 'Does a when asked.'),
      'plain.md': 'no frontmatter',
      'SKILL.md': skillMd('root', 'A root skill.'),
    });
    const loader = new SkillLoader({ source });
    const loaded = await loader.loadFile('a.md');
    assert.equal(loaded.skill?.dir, '');
    assert.deepEqual(codes((await loader.loadFile('plain.md')).diagnostics), [
      'missing_frontmatter',
    ]);
    assert.deepEqual(codes((await loader.loadFile('SKILL.md')).diagnostics), ['invalid_path']);
  });

  it('round-trips through a bundle, writing entry only for single-file skills', async () => {
    const source = new MemorySkillSource({
      'b/quick.md': skillMd('quick', 'Answers quickly when asked.', 'Quick: $ARGUMENTS.'),
      'b/pdf/SKILL.md': skillMd('pdf', 'Fill PDF forms when asked.'),
    });
    const { registry } = await SkillRegistry.discover(new SkillLoader({ source }), ['b']);
    const { manifest, digest } = await buildBundle(registry.list());
    assert.equal(Object.hasOwn(manifest.skills[0]!, 'entry'), false);
    assert.equal(manifest.skills[1]!.entry, 'quick.md');
    source.write('b/manifest.json', JSON.stringify(manifest));
    const bundle = await SkillBundle.open(source, 'b/manifest.json', { digest });
    assert.equal(await bundle.activate('quick', 'now'), 'Quick: now.');
    source.write('b/quick.md', skillMd('quick', 'Answers quickly when asked.', 'Changed.'));
    await assert.rejects(bundle.activate('quick'), /does not match its digest/);

    const single = JSON.parse(JSON.stringify(manifest.skills[1]));
    const withExtra = { ...single, files: { ...single.files, 'x.txt': single.digest } };
    const named = { ...manifest.skills[0], entry: 'SKILL.md' };
    for (const bad of [withExtra, named]) {
      assert.throws(
        () => parseManifest({ schema: manifest.schema, skills: [bad] }),
        /Invalid bundle manifest/,
      );
    }
  });
});

describe('SkillPromotion', () => {
  const casesDigest = 'sha256:'.padEnd(71, 'c');
  const report = (
    arm: string,
    over: Partial<{ trials: number; passRate: number; ci95: [number, number]; suite: string }> = {},
  ) => ({
    schema: 'tokenfold.evals.report.v1',
    suite: 'pdf',
    arm,
    casesDigest,
    cases: 10,
    trials: 30,
    passRate: 0.95,
    ci95: [0.84, 0.99],
    results: [],
    ...over,
  });
  let v1: Digest;
  let v2: Digest;

  it('promotes a first version that clears the bar, and lists every reason it refuses', async () => {
    v1 = await sha256('v1');
    v2 = await sha256('v2');
    const promotion = new SkillPromotion();
    assert.deepEqual(promotion.decide({ digest: v1, report: report(v1) }), {
      promote: true,
      digest: v1,
    });
    const weak = promotion.decide({
      digest: v1,
      report: report(v1, { trials: 5, passRate: 0.8, ci95: [0.38, 0.96] }),
    });
    assert.equal(weak.promote, false);
    assert.deepEqual(codes(weak.promote ? [] : weak.reasons), [
      'too_few_trials',
      'below_threshold',
    ]);
  });

  it('fails closed on malformed reports and on reports for another version', () => {
    const promotion = new SkillPromotion();
    const refused = (candidate: { digest: Digest; report: unknown }): string[] => {
      const decision = promotion.decide(candidate);
      return decision.promote ? [] : codes(decision.reasons);
    };
    assert.deepEqual(refused({ digest: v1, report: report(v2) }), ['wrong_version']);
    for (const bad of [
      null,
      'report',
      { ...report(v1), schema: 'other' },
      report(v1, { suite: '' }),
      report(v1, { suite: 's'.repeat(201) }),
      report(v1, { passRate: 0.4 }),
      report(v1, { passRate: 1, ci95: [0.85, 0.9] }),
      {
        ...report(v1),
        get suite() {
          throw new Error('unreadable');
        },
      },
      { ...report(v1), ci95: [0.9, 0.8] },
      { ...report(v1), passRate: Number.NaN },
      { ...report(v1), trials: 1.5 },
      { ...report(v1), casesDigest: 'cases' },
    ]) {
      assert.deepEqual(refused({ digest: v1, report: bad }), ['invalid_report']);
    }
    assert.deepEqual(refused({ digest: 'v1' as Digest, report: report('v1') }), ['invalid_report']);
  });

  it('accepts a perfect pass rate with a rounded Wilson upper bound', () => {
    const candidate = report(v1, {
      trials: 25,
      passRate: 1,
      ci95: [0.8668077490609515, 0.9999999999999999],
    });
    assert.deepEqual(new SkillPromotion().decide({ digest: v1, report: candidate }), {
      promote: true,
      digest: v1,
    });
  });

  it('returns the version digest that matched the report', () => {
    let reads = 0;
    const evidence = {
      get digest() {
        return ++reads <= 2 ? v1 : v2;
      },
      report: report(v1),
    };
    const decision = new SkillPromotion().decide(evidence);
    assert.ok(!decision.promote || decision.digest === v1);
  });

  it('compares with the current version on the same cases', () => {
    const strict = new SkillPromotion();
    const current: { digest: Digest; report: unknown } = {
      digest: v1,
      report: report(v1, { passRate: 0.97 }),
    };
    const decide = (p: SkillPromotion, candidate: unknown, base = current): string[] => {
      const d = p.decide({ digest: v2, report: candidate }, base);
      return d.promote ? ['promote'] : codes(d.reasons);
    };
    assert.deepEqual(decide(strict, report(v2, { passRate: 0.95 })), ['regression']);
    assert.deepEqual(decide(new SkillPromotion({ maxRegression: 0.05 }), report(v2)), ['promote']);
    assert.deepEqual(decide(strict, report(v2, { suite: 'other', passRate: 0.99 })), [
      'different_cases',
    ]);
    assert.deepEqual(decide(strict, report(v2), { digest: v1, report: { bad: true } }), [
      'invalid_report',
    ]);
    const same = strict.decide({ digest: v1, report: report(v1, { passRate: 0.99 }) }, current);
    assert.deepEqual(same.promote ? [] : codes(same.reasons), ['same_version']);
  });

  it('validates its policy', () => {
    assert.throws(() => new SkillPromotion({ minTrials: 0 }), RangeError);
    assert.throws(() => new SkillPromotion({ minLowerBound: 1.5 }), RangeError);
    assert.throws(() => new SkillPromotion({ maxRegression: -0.1 }), RangeError);
  });
});

for (const check of skillSourceConformance((files) => new MemorySkillSource(files)))
  it(check.name, check.run);

it('skips invalid listed skill directories while still loading valid siblings', async () => {
  const files = new MemorySkillSource({ 'root/ok/SKILL.md': skillMd('ok', 'Use when needed.') });
  const reads: string[] = [];
  const loader = new SkillLoader({
    source: {
      async *list(prefix) {
        if (prefix === 'root/') yield 'root/invalid name/SKILL.md';
        yield* files.list(prefix);
      },
      read(path, signal) {
        reads.push(path);
        return files.read(path, signal);
      },
    },
  });
  const { registry, diagnostics } = await SkillRegistry.discover(loader, ['root']);
  assert.deepEqual(codes(diagnostics), ['invalid_path']);
  assert.deepEqual(
    registry.list().map((skill) => skill.name),
    ['ok'],
  );
  assert.deepEqual(reads, ['root/ok/SKILL.md']);
});

it('bounds the roots snapshot before accessing excess entries', async () => {
  const roots = ['first', 'second'];
  Object.defineProperty(roots, 1, {
    get() {
      throw new Error('unexpected excess root access');
    },
  });
  const loader = new SkillLoader({
    source: new MemorySkillSource({ 'first/ok.md': skillMd('ok', 'Ready') }),
  });
  const result = await SkillRegistry.discover(loader, roots, { maxRoots: 1 });
  assert.ok(result.registry.get('ok'));
  assert.deepEqual(codes(result.diagnostics), ['too_many_roots']);
  await assert.rejects(SkillRegistry.discover(loader, [], { maxRoots: 0 }), RangeError);
});

it('bounds diagnostics without hiding a later valid skill', async () => {
  const loader = new SkillLoader({
    source: new MemorySkillSource({
      'root/a.md': skillMd('INVALID', 'Invalid'),
      'root/b.md': skillMd('INVALID', 'Invalid'),
      'root/z.md': skillMd('z', 'Ready'),
    }),
  });
  const result = await SkillRegistry.discover(loader, ['root'], { maxDiagnostics: 1 });
  assert.ok(result.registry.get('z'));
  assert.deepEqual(codes(result.diagnostics), ['too_many_diagnostics']);
  await assert.rejects(SkillRegistry.discover(loader, [], { maxDiagnostics: 0 }), RangeError);
});
