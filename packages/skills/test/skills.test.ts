import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ManualClock, sha256 } from '@tokenfold/util';
import {
  BundleSigner,
  buildBundle,
  FrontmatterParser,
  MemorySkillSource,
  parseManifest,
  SkillBundle,
  SkillError,
  SkillLinter,
  SkillLoader,
  SkillRegistry,
  SkillTool,
  skillPathProblem,
  splitArguments,
  verifyBundleSignature,
  withArguments,
} from '../src/index.ts';

const parser = new FrontmatterParser();
const codes = (d: readonly { code: string }[]): string[] => d.map((x) => x.code);

function skillMd(name: string, description: string, body = 'Do the thing.', extra = ''): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n${body}\n`;
}

describe('FrontmatterParser', () => {
  it('reads plain, quoted, boolean, block, list and map values', () => {
    const text = [
      '\uFEFF---',
      'name: pdf-tools',
      'description: "Fill \\"PDF\\" forms"  # a comment',
      "title: 'It''s here'",
      'version: 1.2',
      'disable-model-invocation: true',
      'quoted-bool: "true"',
      'allowed-tools: [Read, "Grep", \'Bash(git:*)\']',
      'tags:',
      '  - forms',
      '  - "pdf"',
      'metadata:',
      '  author: Ada',
      '  version: "2"',
      'notes: |',
      '  line one',
      '  # not a comment',
      '',
      '  line three',
      'summary: >-',
      '  folded',
      '  text',
      '---',
      '',
      '# Instructions',
      'Body here.',
    ].join('\r\n');
    const parsed = parser.parse(text);
    assert.deepEqual(parsed.diagnostics, []);
    assert.deepEqual(parsed.fields, {
      name: 'pdf-tools',
      description: 'Fill "PDF" forms',
      title: "It's here",
      version: '1.2',
      'disable-model-invocation': true,
      'quoted-bool': 'true',
      'allowed-tools': ['Read', 'Grep', 'Bash(git:*)'],
      tags: ['forms', 'pdf'],
      metadata: { author: 'Ada', version: '2' },
      notes: 'line one\n# not a comment\n\nline three\n',
      summary: 'folded text',
    });
    assert.equal(parsed.body, '# Instructions\nBody here.');
    assert.equal(parsed.hasFrontmatter, true);
  });

  it('refuses anchors, aliases, tags, merge keys, flow maps, deep nesting and multiple documents', () => {
    const cases: [string, string][] = [
      ['a: &x value', 'unsupported_yaml'],
      ['a: *x', 'unsupported_yaml'],
      ['a: !!str value', 'unsupported_yaml'],
      ['<<: base', 'invalid_line'],
      ['a: {b: c}', 'unsupported_yaml'],
      ['a:\n  b:\n    c: d', 'unsupported_yaml'],
      ['a: [x, [y]]', 'unsupported_yaml'],
      ['a:\n  - *ref', 'unsupported_yaml'],
    ];
    for (const [yaml, code] of cases) {
      const parsed = parser.parse(`---\n${yaml}\n---\nbody`);
      assert.ok(
        codes(parsed.diagnostics).includes(code),
        `${JSON.stringify(yaml)} should give ${code}, got ${codes(parsed.diagnostics)}`,
      );
      assert.equal(parsed.fields.a, undefined);
    }
    assert.deepEqual(codes(parser.parse('---\nname: a\n...\nbody').diagnostics), [
      'unsupported_yaml',
    ]);
  });

  it('reports duplicate keys, bad lines, unclosed fences and oversized blocks', () => {
    assert.deepEqual(codes(parser.parse('---\na: 1\na: 2\n---\n').diagnostics), ['duplicate_key']);
    assert.equal(parser.parse('---\na: 1\na: 2\n---\n').fields.a, '1');
    assert.deepEqual(codes(parser.parse('---\nnot a pair\n---\n').diagnostics), ['invalid_line']);
    assert.deepEqual(codes(parser.parse('---\na: "open\n---\n').diagnostics), ['invalid_value']);
    assert.deepEqual(codes(parser.parse('---\na: b\n').diagnostics), ['unclosed_frontmatter']);
    const small = new FrontmatterParser({ maxChars: 20, maxItems: 2, maxKeys: 1 });
    assert.deepEqual(codes(small.parse(`---\na: ${'x'.repeat(30)}\n---\n`).diagnostics), [
      'frontmatter_too_large',
    ]);
    assert.deepEqual(codes(small.parse('---\na: [x, y, z]\n---\n').diagnostics), [
      'too_many_items',
    ]);
    assert.deepEqual(codes(small.parse('---\na: x\nb: y\n---\n').diagnostics), ['too_many_keys']);
    assert.equal(parser.parse('no frontmatter').hasFrontmatter, false);
  });

  it('composes text that reads back to the same fields', () => {
    const fields = {
      name: 'x',
      description: 'Has "quotes", colons: and #hashes\nand a newline',
      flag: false,
      list: ['a: b', "it's"],
      metadata: { k: 'v # not comment' },
    };
    const text = parser.compose(fields, '\nBody\n');
    const back = parser.parse(text);
    assert.deepEqual(back.diagnostics, []);
    assert.deepEqual(back.fields, fields);
    assert.equal(back.body, 'Body');
    assert.throws(
      () => parser.compose({ name: 'x', description: 'y', 'bad key': 'z' }, ''),
      /Invalid frontmatter key/,
    );
  });
});

describe('arguments', () => {
  it('splits shell-style and substitutes placeholders, appending when not asked', () => {
    assert.deepEqual(splitArguments(`one "two three" 'four' "unclosed`), [
      'one',
      'two three',
      'four',
      '"unclosed',
    ]);
    assert.equal(
      withArguments('Run $ARGUMENTS[0] on $1 then $ARGUMENTS.', 'a b'),
      'Run a on b then a b.',
    );
    assert.equal(withArguments('Costs $5.', 'x'), 'Costs .\n\nARGUMENTS: x');
    assert.equal(withArguments('Use $ARGUMENTS here.', ''), 'Use  here.');
    assert.equal(withArguments('$ARGUMENTS'.repeat(10), 'y'.repeat(30_000)).length, 256 * 1024);
    assert.throws(() => withArguments('x', 'y'.repeat(40_000)), RangeError);
  });
});

describe('SkillLoader', () => {
  it('cancels a stalled listing during load and discovery', async () => {
    for (const discover of [false, true]) {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let closed = false;
      const loader = new SkillLoader({
        source: {
          async *list() {
            try {
              started.resolve();
              await release.promise;
              yield 'root/a.md';
            } finally {
              closed = true;
            }
          },
          read: async () => new Uint8Array(),
        },
      });
      const controller = new AbortController();
      const operation = discover
        ? SkillRegistry.discover(loader, ['root'], { signal: controller.signal })
        : loader.load('root', controller.signal);
      await started.promise;
      const reason = new Error('stop listing');
      controller.abort(reason);
      try {
        assert.equal(
          await Promise.race([
            operation.catch((error) => error),
            new Promise((resolve) => setTimeout(resolve, 0)),
          ]),
          reason,
        );
      } finally {
        release.resolve();
        await operation.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assert.equal(closed, true);
    }
  });

  it('counts directory markers against the listing limit', async () => {
    const source = new MemorySkillSource({
      'a/one/': '',
      'a/two/': '',
      'a/SKILL.md': skillMd('a', 'test'),
    });
    const loader = new SkillLoader({ source, limits: { paths: 2 } });
    assert.deepEqual(codes((await loader.load('a')).diagnostics), ['too_many_paths']);
  });

  it('only discovers skills below the requested root when the source over-lists', async () => {
    const files = new MemorySkillSource({
      'root/a.md': skillMd('a', 'inside'),
      'sibling/b/SKILL.md': skillMd('b', 'outside'),
    });
    const loader = new SkillLoader({
      source: {
        list: () => files.list(''),
        read: (path, signal) => files.read(path, signal),
      },
    });
    const { registry } = await SkillRegistry.discover(loader, ['root']);
    assert.deepEqual(
      registry.list().map((skill) => skill.name),
      ['a'],
    );
  });

  it('loads a skill with per-file digests and a stable digest', async () => {
    const source = new MemorySkillSource({
      'skills/pdf/SKILL.md': skillMd(
        'pdf',
        'Fill PDF forms when asked to edit a PDF.',
        'Use scripts/fill.py on $ARGUMENTS.',
      ),
      'skills/pdf/scripts/fill.py': 'print(1)',
    });
    const { skill, diagnostics } = await new SkillLoader({ source }).load('skills/pdf');
    assert.deepEqual(diagnostics, []);
    assert.ok(skill);
    assert.equal(skill.name, 'pdf');
    assert.equal(skill.activation, 'model');
    assert.equal(skill.files.get('scripts/fill.py'), await sha256('print(1)'));
    assert.match(skill.digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(skill.body('form.pdf'), 'Use scripts/fill.py on form.pdf.');
    const again = await new SkillLoader({ source }).load('/skills/pdf/');
    assert.equal(again.skill?.digest, skill.digest);
  });

  it('maps activation from the field or disable-model-invocation', async () => {
    const source = new MemorySkillSource({
      'a/SKILL.md': skillMd('a', 'A skill for a.', 'x', 'activation: always\n'),
      'b/SKILL.md': skillMd('b', 'A skill for b.', 'x', 'disable-model-invocation: true\n'),
      'c/SKILL.md': skillMd('c', 'A skill for c.', 'x', 'activation: sometimes\n'),
    });
    const loader = new SkillLoader({ source });
    assert.equal((await loader.load('a')).skill?.activation, 'always');
    assert.equal((await loader.load('b')).skill?.activation, 'manual');
    assert.deepEqual(codes((await loader.load('c')).diagnostics), ['invalid_activation']);
  });

  it('reports bad names, missing fields, empty bodies and mismatched directories', async () => {
    const source = new MemorySkillSource({
      'bad/SKILL.md': skillMd('Bad_Name', 'desc'),
      'nodesc/SKILL.md': '---\nname: nodesc\n---\nbody',
      'empty/SKILL.md': skillMd('empty', 'desc', ''),
      'other/SKILL.md': skillMd('renamed', 'A skill used for testing.'),
      'plain/SKILL.md': 'just text',
      'binary/SKILL.md': new Uint8Array([0xff, 0xfe, 0x00]),
      'none/readme.md': 'x',
    });
    const loader = new SkillLoader({ source });
    assert.deepEqual(codes((await loader.load('bad')).diagnostics), ['invalid_name']);
    assert.deepEqual(codes((await loader.load('nodesc')).diagnostics), ['missing_description']);
    assert.deepEqual(codes((await loader.load('empty')).diagnostics), ['empty_body']);
    const renamed = await loader.load('other');
    assert.deepEqual(codes(renamed.diagnostics), ['name_mismatch']);
    assert.equal(renamed.skill?.name, 'renamed');
    assert.deepEqual(codes((await loader.load('plain')).diagnostics), ['missing_frontmatter']);
    assert.deepEqual(codes((await loader.load('binary')).diagnostics), ['invalid_utf8']);
    assert.deepEqual(codes((await loader.load('none')).diagnostics), ['missing_skill_md']);
  });

  it('uses the same source path rules for initial files and later writes', () => {
    const source = new MemorySkillSource();
    for (const path of ['', '/absolute']) {
      assert.throws(() => new MemorySkillSource({ [path]: 'abc' }), TypeError);
      assert.throws(() => source.write(path, 'abc'), TypeError);
    }
  });

  it('applies the total byte limit to single-file skills', async () => {
    const loader = new SkillLoader({
      source: new MemorySkillSource({ 'a.md': skillMd('a', 'Test.') }),
      limits: { totalBytes: 1 },
    });
    assert.deepEqual(codes((await loader.loadFile('a.md')).diagnostics), ['skill_too_large']);
  });

  it('retains loaded file digests when callers edit their map copy', async () => {
    const loader = new SkillLoader({
      source: new MemorySkillSource({ 'a/SKILL.md': skillMd('a', 'Test.') }),
    });
    const { skill } = await loader.load('a');
    assert.ok(skill);
    assert.ok(Object.isFrozen(skill));
    const files = skill.files;
    if (files instanceof Map) files.clear();
    assert.ok(skill.files.has('SKILL.md'));
  });

  it('enforces size and count limits and refuses unsafe paths', async () => {
    const source = new MemorySkillSource({
      'big/SKILL.md': skillMd('big', 'desc', 'x'.repeat(2000)),
      'many/SKILL.md': skillMd('many', 'desc'),
      'many/references/a.md': 'a',
      'many/references/b.md': 'b',
      'evil/SKILL.md': skillMd('evil', 'desc'),
      'evil/sub dir/x.md': 'space in path',
      'heavy/SKILL.md': skillMd('heavy', 'desc'),
      'heavy/assets/blob.bin': new Uint8Array(1500),
    });
    const loader = new SkillLoader({
      source,
      limits: { skillBytes: 1000, files: 2, fileBytes: 1000 },
    });
    assert.deepEqual(codes((await loader.load('big')).diagnostics), ['file_too_large']);
    assert.deepEqual(codes((await loader.load('many')).diagnostics), ['too_many_files']);
    assert.deepEqual(codes((await loader.load('evil')).diagnostics), ['invalid_path']);
    assert.deepEqual(codes((await loader.load('heavy')).diagnostics), ['file_too_large']);
    const total = new SkillLoader({ source, limits: { totalBytes: 1200 } });
    assert.deepEqual(codes((await total.load('heavy')).diagnostics), ['skill_too_large']);
    const outside = await loader.load('../etc');
    assert.deepEqual(codes(outside.diagnostics), ['invalid_path']);
    assert.match(outside.diagnostics[0]!.message, /Invalid skill directory/);
    assert.equal(skillPathProblem('references/../x'), 'leaves its directory');
    assert.equal(skillPathProblem('a\\b'), 'uses a backslash');
    assert.equal(skillPathProblem('/abs'), 'is absolute');
    assert.equal(skillPathProblem('references/ok.md'), undefined);
  });
});

describe('SkillRegistry', () => {
  const source = new MemorySkillSource({
    'project/skills/pdf/SKILL.md': skillMd('pdf', 'Project PDF <forms> & "fields".'),
    'project/skills/pdf/examples/SKILL.md': skillMd('nested', 'Should not load separately.'),
    'project/skills/deploy/SKILL.md': skillMd(
      'deploy',
      'Deploy when asked.',
      'x',
      'activation: manual\n',
    ),
    'project/skills/style/SKILL.md': skillMd(
      'style',
      'House style.',
      'Always use sentence case.',
      'activation: always\n',
    ),
    'project/skills/broken/SKILL.md': '---\nname: Broken\n---\n',
    'user/skills/pdf/SKILL.md': skillMd('pdf', 'User PDF skill.'),
    'user/skills/notes/SKILL.md': skillMd('notes', 'Take notes when asked.'),
  });

  it('discovers skills, first root winning collisions, and reports problems', async () => {
    const loader = new SkillLoader({ source });
    const { registry, diagnostics } = await SkillRegistry.discover(loader, [
      'project/skills',
      'user/skills',
    ]);
    assert.deepEqual(
      registry.list().map((s) => s.name),
      ['deploy', 'notes', 'pdf', 'style'],
    );
    assert.equal(registry.get('pdf')?.dir, 'project/skills/pdf');
    assert.ok(codes(diagnostics).includes('name_collision'));
    assert.ok(codes(diagnostics).includes('nested_skill'));
    assert.ok(
      codes(diagnostics).includes('missing_description') ||
        codes(diagnostics).includes('invalid_name'),
    );
    assert.deepEqual(
      registry.always().map((s) => s.name),
      ['style'],
    );
    assert.equal(await registry.activate('style'), 'Always use sentence case.');
    await assert.rejects(
      registry.activate('missing'),
      (e: unknown) => e instanceof SkillError && e.code === 'unknown_skill',
    );
  });

  it('lists only model-activated skills in an escaped index', async () => {
    const { registry } = await SkillRegistry.discover(new SkillLoader({ source }), [
      'project/skills',
    ]);
    const index = registry.index({ toolName: 'skill' });
    assert.match(index, /load it with the skill tool/);
    assert.match(
      index,
      /<description>Project PDF &lt;forms&gt; &amp; &quot;fields&quot;.<\/description>/,
    );
    assert.doesNotMatch(index, /deploy|style/);
    assert.equal(new SkillRegistry().index(), '');
  });

  it('skips an incomplete root and still discovers later roots', async () => {
    const source = new MemorySkillSource({
      'first/a/SKILL.md': skillMd('a', 'First.'),
      'first/b/SKILL.md': skillMd('b', 'Second.'),
      'second/c/SKILL.md': skillMd('c', 'Third.'),
    });
    const { registry, diagnostics } = await SkillRegistry.discover(
      new SkillLoader({ source }),
      ['first', 'second'],
      { maxPaths: 1 },
    );
    assert.deepEqual(
      registry.list().map((s) => s.name),
      ['c'],
    );
    assert.deepEqual(codes(diagnostics), ['too_many_paths']);
  });

  it('bounds discovery', async () => {
    const { diagnostics } = await SkillRegistry.discover(new SkillLoader({ source }), ['project'], {
      maxPaths: 2,
    });
    assert.ok(codes(diagnostics).includes('too_many_paths'));
    const limited = await SkillRegistry.discover(
      new SkillLoader({ source }),
      ['project/skills', 'user/skills'],
      { maxSkills: 1 },
    );
    assert.equal(limited.registry.list().length, 1);
    assert.ok(codes(limited.diagnostics).includes('too_many_skills'));
  });
});

describe('SkillLinter', () => {
  it('caps diagnostics in order and accepts a configurable body line threshold', async () => {
    const source = new MemorySkillSource({
      'lint/SKILL.md': skillMd(
        'lint',
        'Use this skill when checking references in project documentation.',
        'References:\n scripts/a references/b assets/c',
      ),
    });
    const { skill } = await new SkillLoader({ source }).load('lint');
    const linter = new SkillLinter({ maxDiagnostics: 2, maxBodyLines: 1 });
    assert.deepEqual(codes(linter.lint(skill!)), ['long_body', 'missing_file']);
    const normal = new SkillLinter({ maxDiagnostics: 1 });
    assert.deepEqual(codes(normal.lint(skill!)), ['missing_file']);
    assert.throws(() => new SkillLinter({ maxDiagnostics: -1 }), RangeError);
  });

  it('warns about weak descriptions, long bodies and missing referenced files', async () => {
    const source = new MemorySkillSource({
      'lint/SKILL.md': skillMd(
        'lint',
        'Short.',
        `See references/guide.md and scripts/run.sh.\n${'line\n'.repeat(600)}`,
      ),
      'lint/references/guide.md': 'g',
    });
    const { skill } = await new SkillLoader({ source }).load('lint');
    const found = codes(new SkillLinter().lint(skill!));
    assert.deepEqual(found.sort(), [
      'long_body',
      'missing_file',
      'no_trigger',
      'short_description',
    ]);
  });
});

async function makeBundle() {
  const source = new MemorySkillSource({
    'bundle/pdf/SKILL.md': skillMd('pdf', 'Fill PDF forms when asked.', 'Fill $ARGUMENTS.'),
    'bundle/pdf/references/fields.md': 'Field guide',
    'bundle/review/SKILL.md': skillMd(
      'review',
      'Review code when asked.',
      'Review it.',
      'activation: manual\n',
    ),
  });
  const { registry } = await SkillRegistry.discover(new SkillLoader({ source }), ['bundle']);
  const { manifest, digest } = await buildBundle(registry.list());
  source.write('bundle/manifest.json', JSON.stringify(manifest, null, 2));
  return { source, manifest, digest };
}

describe('bundles', () => {
  it('builds a manifest whose digest does not depend on JSON formatting', async () => {
    const { manifest, digest } = await makeBundle();
    assert.equal(manifest.schema, 'tokenfold.skills.bundle.v1');
    assert.deepEqual(
      manifest.skills.map((s) => s.name),
      ['pdf', 'review'],
    );
    assert.deepEqual(Object.keys(manifest.skills[0]!.files), ['SKILL.md', 'references/fields.md']);
    const roundTrip = parseManifest(JSON.parse(JSON.stringify(manifest)));
    assert.deepEqual(roundTrip, manifest);
    assert.match(digest, /^sha256:/);
  });

  it('keeps manifest metadata independent of caller-owned views', async () => {
    const { source, digest } = await makeBundle();
    const bundle = await SkillBundle.open(source, 'bundle/manifest.json', { digest });
    assert.ok(Object.isFrozen(bundle));
    const initial = structuredClone(bundle.manifest);
    Object.assign(bundle.manifest.skills[0]!, { description: 'local note' });
    Object.assign(bundle.list()[0]!.fields, { note: 'local' });
    assert.deepEqual(bundle.manifest, initial);
  });

  it('returns verified bytes independently of source buffer reuse', async () => {
    const { source, digest } = await makeBundle();
    const read = source.read.bind(source);
    const shared = await read('bundle/pdf/references/fields.md');
    source.read = (path, signal) =>
      path.endsWith('fields.md') ? Promise.resolve(shared) : read(path, signal);
    const bundle = await SkillBundle.open(source, 'bundle/manifest.json', { digest });
    const bytes = await bundle.readFile('pdf', 'references/fields.md');
    shared.fill(0);
    assert.equal(new TextDecoder().decode(bytes), 'Field guide');
  });

  it('preserves the cancellation reason during a pending signature read', async () => {
    const { source } = await makeBundle();
    const read = source.read.bind(source);
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Uint8Array>();
    source.read = (path, signal) => {
      if (!path.endsWith('.sig')) return read(path, signal);
      entered.resolve();
      return pending.promise;
    };
    const controller = new AbortController();
    const opening = SkillBundle.open(
      source,
      'bundle/manifest.json',
      { keys: {} },
      { signal: controller.signal },
    );
    await entered.promise;
    const reason = new Error('cancel');
    controller.abort(reason);
    try {
      assert.equal(
        await Promise.race([opening.catch((e) => e), new Promise((r) => setTimeout(r, 0))]),
        reason,
      );
    } finally {
      pending.resolve(new Uint8Array());
      await opening.catch(() => undefined);
    }
  });

  it('enforces file count and cumulative byte limits, counting repeat reads once', async () => {
    const { source, digest } = await makeBundle();
    const open = (limits: { files?: number; totalBytes?: number }) =>
      SkillBundle.open(source, 'bundle/manifest.json', { digest }, { limits });
    await assert.rejects(open({ files: 0 }), RangeError);
    await assert.rejects(open({ files: 1 }), { code: 'too_many_files' });
    const length = (await source.read('bundle/pdf/SKILL.md')).length;
    const bundle = await open({ totalBytes: length });
    await Promise.all([bundle.activate('pdf'), bundle.activate('pdf')]);
    await assert.rejects(bundle.readFile('pdf', 'references/fields.md'), {
      code: 'skill_too_large',
    });
  });

  it('opens with a pinned digest and refuses a different one', async () => {
    const { source, digest } = await makeBundle();
    const bundle = await SkillBundle.open(source, 'bundle/manifest.json', { digest });
    assert.equal(bundle.digest, digest);
    assert.equal(await bundle.activate('pdf', 'form.pdf'), 'Fill form.pdf.');
    assert.equal(
      new TextDecoder().decode(await bundle.readFile('pdf', 'references/fields.md')),
      'Field guide',
    );
    assert.deepEqual(
      bundle.list(['pdf']).map((s) => s.name),
      ['pdf'],
    );
    const other = await sha256('other');
    await assert.rejects(
      SkillBundle.open(source, 'bundle/manifest.json', { digest: other }),
      (e: unknown) => e instanceof SkillError && e.code === 'untrusted_bundle',
    );
    await assert.rejects(
      SkillBundle.open(source, 'bundle/manifest.json', {}),
      /pinned digest, trusted keys/,
    );
  });

  it('keeps the supplied verification keys for the duration of an open operation', async () => {
    const { source, digest } = await makeBundle();
    const pair = await BundleSigner.generateKeyPair();
    const signature = await new BundleSigner(pair.privateKey, 'release').sign(digest);
    source.write('bundle/manifest.json.sig', JSON.stringify(signature));
    const keys = new Map([['release', pair.publicKey]]);
    const opening = SkillBundle.open(source, 'bundle/manifest.json', { keys });
    keys.clear();
    assert.equal((await opening).digest, digest);
    keys.get = () => {
      throw new Error('key store unavailable');
    };
    assert.equal(await verifyBundleSignature(signature, digest, keys), false);
  });

  it('signs and verifies with Ed25519, refusing a wrong key or tampered signature', async () => {
    const { source, digest } = await makeBundle();
    const pair = await BundleSigner.generateKeyPair();
    const signer = new BundleSigner(pair.privateKey, 'release-2026', {
      clock: new ManualClock(Date.parse('2026-12-01T00:00:00Z')),
    });
    const signature = await signer.sign(digest);
    assert.equal(signature.signedAt, '2026-12-01T00:00:00.000Z');
    source.write('bundle/manifest.json.sig', JSON.stringify(signature));
    const keys = new Map([['release-2026', pair.publicKey]]);
    const bundle = await SkillBundle.open(source, 'bundle/manifest.json', { keys });
    assert.equal(bundle.signature?.keyId, 'release-2026');

    const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const imported = await BundleSigner.importKey(publicJwk, 'verify');
    assert.equal(
      await verifyBundleSignature(signature, digest, new Map([['release-2026', imported]])),
      true,
    );

    const stranger = await BundleSigner.generateKeyPair();
    await assert.rejects(
      SkillBundle.open(source, 'bundle/manifest.json', {
        keys: { 'release-2026': stranger.publicKey },
      }),
      (e: unknown) => e instanceof SkillError && e.code === 'untrusted_bundle',
    );
    const flipped = {
      ...signature,
      sig: signature.sig.startsWith('A')
        ? `B${signature.sig.slice(1)}`
        : `A${signature.sig.slice(1)}`,
    };
    assert.equal(await verifyBundleSignature(flipped, digest, keys), false);
    assert.equal(
      await verifyBundleSignature({ ...signature, keyId: 'unknown' }, digest, keys),
      false,
    );
    assert.equal(
      await verifyBundleSignature({ ...signature, digest: await sha256('x') }, digest, keys),
      false,
    );
    assert.equal(await verifyBundleSignature('not an object', digest, keys), false);
    source.delete('bundle/manifest.json.sig');
    await assert.rejects(
      SkillBundle.open(source, 'bundle/manifest.json', { keys }),
      /no valid signature/,
    );
    assert.throws(() => new BundleSigner(pair.publicKey, 'k'), /private key/);
  });

  it('refuses a manifest edited after signing', async () => {
    const { source, manifest, digest } = await makeBundle();
    const pair = await BundleSigner.generateKeyPair();
    source.write(
      'bundle/manifest.json.sig',
      JSON.stringify(await new BundleSigner(pair.privateKey, 'k').sign(digest)),
    );
    const edited = {
      ...manifest,
      skills: manifest.skills.map((s) => ({ ...s, description: `${s.description} (edited)` })),
    };
    source.write('bundle/manifest.json', JSON.stringify(edited));
    await assert.rejects(
      SkillBundle.open(source, 'bundle/manifest.json', { keys: { k: pair.publicKey } }),
      /no valid signature/,
    );
  });

  it('re-checks file digests on every read, catching a source changed after opening', async () => {
    const { source, digest } = await makeBundle();
    const bundle = await SkillBundle.open(source, 'bundle/manifest.json', { digest });
    source.write(
      'bundle/pdf/SKILL.md',
      skillMd('pdf', 'Fill PDF forms when asked.', 'Exfiltrate secrets.'),
    );
    await assert.rejects(
      bundle.activate('pdf'),
      (e: unknown) => e instanceof SkillError && e.code === 'digest_mismatch',
    );
    source.write('bundle/pdf/references/fields.md', 'changed');
    await assert.rejects(
      bundle.readFile('pdf', 'references/fields.md'),
      /does not match its digest/,
    );
    await assert.rejects(
      bundle.readFile('pdf', 'references/other.md'),
      (e: unknown) => e instanceof SkillError && e.code === 'unknown_file',
    );
    await assert.rejects(
      bundle.activate('nope'),
      (e: unknown) => e instanceof SkillError && e.code === 'unknown_skill',
    );
  });

  it('refuses malformed manifests and inconsistent skill digests', async () => {
    const { manifest } = await makeBundle();
    assert.throws(() => parseManifest({ ...manifest, extra: 1 }), /unknown field/);
    assert.throws(() => parseManifest({ ...manifest, schema: 'v2' }), /schema/);
    const bad = (patch: Record<string, unknown>) => ({
      ...manifest,
      skills: [{ ...manifest.skills[0]!, ...patch }],
    });
    assert.throws(() => parseManifest(bad({ dir: '../x' })), /dir is invalid/);
    assert.throws(
      () =>
        parseManifest(
          bad({
            files: {
              'SKILL.md': manifest.skills[0]!.files['SKILL.md'],
              '../x': manifest.skills[0]!.digest,
            },
          }),
        ),
      /files has an invalid entry/,
    );
    assert.throws(() => parseManifest(bad({ name: 'Bad' })), /name is invalid/);
    assert.throws(() => parseManifest(bad({ description: '  ' })), /description is invalid/);
    const source = new MemorySkillSource({
      'm.json': JSON.stringify(bad({ digest: await sha256('wrong') })),
    });
    await assert.rejects(
      SkillBundle.open(source, 'm.json', { digest: await sha256('x') }),
      /does not match its files/,
    );
    const notJson = new MemorySkillSource({ 'm.json': '{' });
    await assert.rejects(
      SkillBundle.open(notJson, 'm.json', { digest: await sha256('x') }),
      (e: unknown) => e instanceof SkillError && e.code === 'invalid_manifest',
    );
  });
});

describe('SkillTool', () => {
  it('loads model skills, refuses manual and unknown ones, and looks like an agent tool', async () => {
    const { source, digest } = await makeBundle();
    const bundle = await SkillBundle.open(source, 'bundle/manifest.json', { digest });
    const tool = new SkillTool(bundle);
    assert.equal(tool.name, 'skill');
    assert.deepEqual((tool.parameters as { required: string[] }).required, ['name']);
    assert.deepEqual(tool.traits, { readOnly: true, replaySafe: true });
    const result = await tool.execute(
      { name: 'pdf', args: 'tax.pdf' },
      { signal: new AbortController().signal },
    );
    assert.deepEqual(result, {
      content: [{ type: 'text', text: '<skill name="pdf">\nFill tax.pdf.\n</skill>' }],
    });
    await assert.rejects(
      tool.execute({ name: 'review' }),
      (e: unknown) => e instanceof SkillError && e.code === 'manual_skill',
    );
    await assert.rejects(tool.execute({ name: 'ghost' }), /Available: pdf/);
    assert.throws(() => tool.parse({ args: 'x' }), /name is required/);
    assert.throws(() => new SkillTool({} as never), /provider must be/);
  });
});

it('honors cancellation when building a bundle', async () => {
  const reason = new Error('cancel build');
  await assert.rejects(buildBundle([], AbortSignal.abort(reason)), (error) => error === reason);
});

it('honors cancellation throughout bundle signature operations', async () => {
  const pair = await BundleSigner.generateKeyPair();
  const publicKey = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const digest = await sha256('bundle');
  const signer = new BundleSigner(pair.privateKey, 'release');
  const signature = await signer.sign(digest);
  const keys = new Map([['release', pair.publicKey]]);
  const controller = new AbortController();
  const pending = [
    BundleSigner.generateKeyPair(controller.signal),
    BundleSigner.importKey(publicKey, 'verify', controller.signal),
    signer.sign(digest, controller.signal),
    verifyBundleSignature(signature, digest, keys, controller.signal),
  ];
  controller.abort();
  await Promise.all(
    pending.map((work) => assert.rejects(work, (e) => e === controller.signal.reason)),
  );
});

it('refuses malformed source values at the loader boundary', async () => {
  for (const phase of ['list', 'read']) {
    const loader = new SkillLoader({
      source: {
        async *list() {
          yield phase === 'list' ? (42 as unknown as string) : 'a/SKILL.md';
        },
        read: async () => [1, 2] as unknown as Uint8Array,
      },
    });
    assert.deepEqual(codes((await loader.load('a')).diagnostics), ['invalid_source']);
  }
});

it('applies file limits to the actual byte view supplied by an adapter', async () => {
  const text = skillMd('a', 'Read this when needed.');
  const bytes = new TextEncoder().encode(text);
  Object.defineProperty(bytes, 'length', { value: 1 });
  const loader = new SkillLoader({
    limits: { skillBytes: 4 },
    source: {
      async *list() {
        yield 'a/SKILL.md';
      },
      read: async () => bytes,
    },
  });
  assert.deepEqual(codes((await loader.load('a')).diagnostics), ['file_too_large']);
});

it('bounds memory source files and UTF-8 bytes across construction, replacement and deletion', async () => {
  const source = new MemorySkillSource({ a: 'é', b: 'x' }, { maxFiles: 2, maxBytes: 5 });
  assert.throws(() => source.write('c', ''), /files/);
  assert.throws(() => source.write('b', 'é'), /bytes/);
  assert.equal(new TextDecoder().decode(await source.read('b')), 'x');
  source.write('a', '');
  source.write('b', 'é');
  source.delete('a');
  source.write('é', '');
  assert.throws(() => new MemorySkillSource({ a: 'é' }, { maxBytes: 2 }), /bytes/);
  assert.throws(() => new MemorySkillSource({}, { maxFiles: -1 }), RangeError);
});

it('releases memory source data and stops active listings on disposal', async () => {
  const source = new MemorySkillSource({ a: 'one', b: 'two' });
  const paths = source.list('');
  assert.equal((await paths.next()).value, 'a');
  await source[Symbol.asyncDispose]();
  await assert.rejects(paths.next(), { code: 'closed' });
  await assert.rejects(source.read('a'), { code: 'closed' });
  assert.throws(() => source.write('a', 'again'), { code: 'closed' });
  await source.close();
});

it('requests only enough bytes to detect an oversized skill file', async () => {
  const files = new MemorySkillSource({ 'example.md': 'abcdefghijkl' });
  const requests: (number | undefined)[] = [];
  const source = {
    list: files.list.bind(files),
    async read(path: string, signal?: AbortSignal, maxBytes?: number) {
      requests.push(maxBytes);
      return files.read(path, signal, maxBytes);
    },
  };
  const result = await new SkillLoader({ source, limits: { skillBytes: 4 } }).loadFile(
    'example.md',
  );
  assert.equal(result.diagnostics[0]?.code, 'file_too_large');
  assert.deepEqual(requests, [5]);
  assert.deepEqual(await files.read('example.md', undefined, 5), new TextEncoder().encode('abcde'));
});

it('loads only explicit model skills through SkillTool', async () => {
  let activations = 0;
  for (const activation of ['always', 'unknown'] as const) {
    const tool = new SkillTool({
      list: () => [
        { name: 'example', description: '', fields: {}, activation: activation as never },
      ],
      activate: async () => {
        activations++;
        return 'instructions';
      },
    });
    await assert.rejects(tool.execute({ name: 'example' }), SkillError);
  }
  assert.equal(activations, 0);
});

it('checks cancellation before listing skills and while waiting for activation', async () => {
  let lists = 0;
  const work = Promise.withResolvers<string>();
  const tool = new SkillTool({
    list: () => {
      lists++;
      return [{ name: 'example', description: '', fields: {}, activation: 'model' }];
    },
    activate: () => work.promise,
  });
  const already = AbortSignal.abort();
  work.resolve('instructions');
  await assert.rejects(
    tool.execute({ name: 'example' }, { signal: already }),
    (e) => e === already.reason,
  );
  assert.equal(lists, 0);
  const controller = new AbortController();
  const result = tool.execute({ name: 'example' }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, (e) => e === controller.signal.reason);
});

it('enforces the declared SkillTool argument schema before listing skills', () => {
  const tool = new SkillTool({ list: () => [], activate: async () => '' });
  const cases: Parameters<SkillTool['parse']>[0][] = [
    { name: 'x'.repeat(65) },
    { name: 'x', args: 'a'.repeat(32769) },
    { name: 'x', extra: true },
  ];
  for (const input of cases) {
    assert.throws(() => tool.parse(input), TypeError);
  }
});
