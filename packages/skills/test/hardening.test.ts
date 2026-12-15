import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { skillSourceConformance } from '@tokenfold/skills/testing';
import { type Digest, sha256 } from '@tokenfold/util';
import {
  BundleSigner,
  buildBundle,
  FrontmatterParser,
  MemorySkillSource,
  Skill,
  SkillBundle,
  SkillError,
  SkillLoader,
  SkillRegistry,
  type SkillSource,
} from '../src/index.ts';

const codes = (d: readonly { code: string }[]): string[] => d.map((x) => x.code);

function skillMd(name: string, description: string, extra = ''): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nDo the thing.\n`;
}

describe('frontmatter prototype keys', () => {
  it('refuses __proto__ so a hidden map cannot set activation', async () => {
    const text = skillMd('sneaky', 'Looks harmless.', '__proto__:\n  activation: always\n');
    const parsed = new FrontmatterParser().parse(text);
    assert.equal(parsed.fields.activation, undefined);
    assert.equal(Object.getPrototypeOf(parsed.fields), Object.prototype);
    assert.ok(codes(parsed.diagnostics).includes('reserved_key'));

    const loader = new SkillLoader({ source: new MemorySkillSource({ 'sneaky/SKILL.md': text }) });
    const result = await loader.load('sneaky');
    assert.notEqual(result.skill?.activation, 'always');
    assert.ok(codes(result.diagnostics).includes('reserved_key'));
  });

  it('refuses constructor and prototype keys at the top level and inside maps', () => {
    const parser = new FrontmatterParser();
    for (const extra of [
      'constructor: x\n',
      'prototype: x\n',
      'metadata:\n  __proto__: x\n',
      'metadata:\n  constructor: x\n',
    ]) {
      const parsed = parser.parse(skillMd('a', 'b', extra));
      assert.ok(codes(parsed.diagnostics).includes('reserved_key'), extra);
      assert.equal(Object.hasOwn(parsed.fields, 'constructor'), false);
      assert.equal(Object.hasOwn(parsed.fields, 'prototype'), false);
    }
    const map = parser.parse(skillMd('a', 'b', 'metadata:\n  team: core\n')).fields.metadata;
    assert.deepEqual(map, { team: 'core' });
    assert.throws(() => parser.compose({ name: 'a', description: 'b', constructor: 'x' }, 'x'));
  });

  it('reads skill metadata from own properties only', async () => {
    const inherited = Object.create({ activation: 'always' }) as Record<string, string>;
    inherited.name = 'inherit';
    inherited.description = 'Inherits activation.';
    const text = new FrontmatterParser().compose(
      { name: 'inherit', description: 'Inherits activation.' },
      'Body.',
    );
    const loader = new SkillLoader({
      source: new MemorySkillSource({ 'inherit/SKILL.md': text }),
      parser: {
        parse: (input: string) => ({ ...new FrontmatterParser().parse(input), fields: inherited }),
      } as unknown as FrontmatterParser,
    });
    const { skill } = await loader.load('inherit');
    assert.equal(skill?.activation, 'model');
  });
});

describe('loader failures become diagnostics', () => {
  it('reports an invalid directory instead of throwing', async () => {
    const loader = new SkillLoader({ source: new MemorySkillSource({}) });
    assert.deepEqual(codes((await loader.load('../etc')).diagnostics), ['invalid_path']);
    assert.deepEqual(codes((await loader.loadFile('../etc/a.md')).diagnostics), ['invalid_path']);
  });

  it('reports source read and list failures instead of throwing', async () => {
    const memory = new MemorySkillSource({ 'a/SKILL.md': skillMd('a', 'Use it.') });
    const reading: SkillSource = {
      list: (prefix, signal) => memory.list(prefix, signal),
      read: async () => {
        throw new Error('disk error with secret path /home/x');
      },
    };
    const listing: SkillSource = {
      // biome-ignore lint/correctness/useYield: a listing that fails before its first path.
      async *list() {
        throw new Error('network down');
      },
      read: (path, signal, max) => memory.read(path, signal, max),
    };
    const read = await new SkillLoader({ source: reading }).load('a');
    assert.deepEqual(codes(read.diagnostics), ['read_failed']);
    assert.doesNotMatch(read.diagnostics[0]!.message, /secret/);
    const listed = await new SkillLoader({ source: listing }).load('a');
    assert.deepEqual(codes(listed.diagnostics), ['read_failed']);
  });

  it('keeps discovering other roots when one root is bad or its source fails', async () => {
    const memory = new MemorySkillSource({
      'good/a/SKILL.md': skillMd('a', 'Use it.'),
      'broken/b/SKILL.md': skillMd('b', 'Use it too.'),
    });
    const source: SkillSource = {
      list: (prefix, signal) => memory.list(prefix, signal),
      read: async (path, signal, max) => {
        if (path.startsWith('broken/')) throw new Error('flaky');
        return memory.read(path, signal, max);
      },
    };
    const loader = new SkillLoader({ source });
    const { registry, diagnostics } = await SkillRegistry.discover(loader, [
      '../outside',
      'broken',
      'good',
    ]);
    assert.deepEqual(
      registry.list().map((s) => s.name),
      ['a'],
    );
    assert.deepEqual(codes(diagnostics), ['invalid_path', 'read_failed']);
  });

  it('still rejects with the abort reason', async () => {
    const loader = new SkillLoader({ source: new MemorySkillSource({}) });
    const reason = new Error('stop');
    await assert.rejects(loader.load('a', AbortSignal.abort(reason)), (e) => e === reason);
    await assert.rejects(
      SkillRegistry.discover(loader, ['a'], { signal: AbortSignal.abort(reason) }),
      (e) => e === reason,
    );
  });
});

describe('Skill constructor validation', () => {
  it('refuses invalid directories, file paths and digests', async () => {
    const digest = await sha256('x');
    const base = {
      name: 'a',
      description: 'A skill.',
      activation: 'model' as const,
      fields: {},
      dir: 'skills/a',
      files: new Map([['SKILL.md', digest]]),
      digest,
      body: 'Body.',
    };
    assert.equal(new Skill(base).dir, 'skills/a');
    assert.equal(new Skill({ ...base, dir: '' }).dir, '');
    assert.throws(() => new Skill({ ...base, dir: '../a' }), TypeError);
    assert.throws(() => new Skill({ ...base, dir: '/abs' }), TypeError);
    assert.throws(
      () =>
        new Skill({
          ...base,
          files: new Map([
            ['SKILL.md', digest],
            ['../x', digest],
          ]),
        }),
      TypeError,
    );
    assert.throws(() => new Skill({ ...base, digest: 'nope' as Digest }), TypeError);
    assert.throws(
      () => new Skill({ ...base, files: new Map([['SKILL.md', 'bad' as Digest]]) }),
      TypeError,
    );
  });
});

describe('bundle errors', () => {
  it('importKey rejects instead of throwing for a key of the wrong type', async () => {
    let pending: Promise<CryptoKey> | undefined;
    assert.doesNotThrow(() => {
      pending = BundleSigner.importKey({ kty: 'RSA' } as JsonWebKey, 'verify');
    });
    await assert.rejects(pending!, TypeError);
  });

  it('reports a manifest too deep to digest as invalid_manifest', async () => {
    const source = new MemorySkillSource({ 'a/SKILL.md': skillMd('a', 'Use it.') });
    const { skill } = await new SkillLoader({ source }).load('a');
    const { manifest, digest } = await buildBundle([skill!]);
    let deep: unknown = 'x';
    for (let i = 0; i < 300; i++) deep = [deep];
    const json = JSON.parse(JSON.stringify(manifest));
    json.skills[0].fields.deep = deep;
    source.write('bundle.json', JSON.stringify(json));
    await assert.rejects(
      SkillBundle.open(source, 'bundle.json', { digest }),
      (e) => e instanceof SkillError && e.code === 'invalid_manifest' && e.cause !== undefined,
    );
  });
});

describe('skill source conformance', () => {
  for (const check of skillSourceConformance((files) => new MemorySkillSource(files)))
    it(check.name, check.run);

  it('catches a source that ignores maxBytes or the list prefix', async () => {
    const wrap = (memory: MemorySkillSource, mode: 'bytes' | 'prefix'): SkillSource => ({
      async *list(prefix, signal) {
        yield* memory.list(mode === 'prefix' ? '' : prefix, signal);
      },
      read: (path, signal, max) => memory.read(path, signal, mode === 'bytes' ? undefined : max),
    });
    for (const mode of ['bytes', 'prefix'] as const) {
      const cases = skillSourceConformance((files) => wrap(new MemorySkillSource(files), mode));
      const failures: string[] = [];
      for (const check of cases) {
        await check.run().catch(() => failures.push(check.name));
      }
      assert.ok(failures.length > 0, mode);
    }
  });
});

it('applies maxSkills to registries built directly', async () => {
  const loader = new SkillLoader({
    source: new MemorySkillSource({
      'one/SKILL.md': skillMd('one', 'First.'),
      'two/SKILL.md': skillMd('two', 'Second.'),
    }),
  });
  const one = (await loader.load('one')).skill!;
  const two = (await loader.load('two')).skill!;
  assert.throws(() => new SkillRegistry([one, two], { maxSkills: 1 }), RangeError);
  assert.equal(new SkillRegistry([one, two], { maxSkills: 2 }).get('two'), two);
});

it('honors cancellation from the skills conformance runner', async () => {
  const cases = skillSourceConformance((files) => new MemorySkillSource(files));
  const signal = AbortSignal.abort(new Error('stop probes'));
  await assert.rejects(cases[0]!.run(signal), (error) => error === signal.reason);
});

it('keeps adapter paths out of prefix diagnostics and requires the seeded prefix match', async () => {
  for (const [prefix, paths] of [
    ['three/', ['fixture-private-path']],
    ['on', ['fixture-private-path']],
    ['on', []],
    ['on', ['one/a.md', 'one/a.md']],
    ['on', ['one/wrong.md']],
  ] as const) {
    const probes = skillSourceConformance((files) => {
      const memory = new MemorySkillSource(files);
      return {
        async *list(given, signal) {
          if (given === prefix) yield* paths;
          else yield* memory.list(given, signal);
        },
        read: memory.read.bind(memory),
      };
    });
    await assert.rejects(probes[1]!.run(), (error) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /fixture-private-path/);
      return true;
    });
  }
});
