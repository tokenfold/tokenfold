import {
  base64Decode,
  base64Encode,
  type Clock,
  canonicalJson,
  type Digest,
  digestEquals,
  isDigest,
  isJsonObject,
  type Json,
  requireString,
  SystemClock,
  sha256,
} from '@tokenfold/util';
import { withArguments } from './arguments.ts';
import { decodeUtf8, skillDigest } from './digests.ts';
import { SkillError } from './errors.ts';
import { FrontmatterParser } from './frontmatter.ts';
import { type SkillLimits, skillLimits } from './loader.ts';
import { joinPath, normalizeDir, skillPathProblem } from './paths.ts';
import {
  MAX_DESCRIPTION_CHARS,
  MAX_NAME_CHARS,
  SKILL_FILE,
  SKILL_NAME,
  type Skill,
  sortedSkills,
} from './skill.ts';
import { readBytes, type SkillSource } from './source.ts';
import type { Activation, Frontmatter, SkillMeta, SkillProvider } from './types.ts';

export const BUNDLE_SCHEMA = 'tokenfold.skills.bundle.v1';
export const SIGNATURE_SCHEMA = 'tokenfold.skills.signature.v1';
/** Signatures cover this prefix followed by the digest, so one cannot be replayed over other data. */
const DOMAIN = `${SIGNATURE_SCHEMA}\n`;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_SKILLS = 1000;

/** One skill in a bundle manifest. */
export interface ManifestSkill extends SkillMeta {
  readonly dir: string;
  /** A single-file skill's file. Absent for a directory skill, whose entry is `SKILL.md`. */
  readonly entry?: string;
  readonly digest: Digest;
  /** Digest of every file, by path relative to `dir`. */
  readonly files: { readonly [path: string]: Digest };
}

/** What a bundle contains. Its digest is SHA-256 of its canonical JSON. */
export interface BundleManifest {
  readonly schema: typeof BUNDLE_SCHEMA;
  readonly skills: readonly ManifestSkill[];
}

/** An Ed25519 signature over a bundle digest. */
export interface BundleSignature {
  readonly schema: typeof SIGNATURE_SCHEMA;
  readonly digest: Digest;
  readonly keyId: string;
  readonly alg: 'Ed25519';
  /** base64url signature over `tokenfold.skills.signature.v1\n` followed by the digest. */
  readonly sig: string;
  readonly signedAt: string;
}

/** Builds a bundle manifest from loaded skills. */
export class BundleBuilder {
  async build(skills: readonly Skill[]): Promise<{ manifest: BundleManifest; digest: Digest }> {
    if (skills.length > MAX_SKILLS)
      throw new RangeError(`A bundle holds at most ${MAX_SKILLS} skills.`);
    const names = new Set<string>();
    const entries: ManifestSkill[] = [];
    for (const skill of sortedSkills(skills)) {
      if (names.has(skill.name)) throw new TypeError(`Duplicate skill name: ${skill.name}.`);
      names.add(skill.name);
      const files = Object.fromEntries(
        [...skill.files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      entries.push({
        name: skill.name,
        description: skill.description,
        activation: skill.activation,
        fields: skill.fields,
        dir: skill.dir,
        ...(skill.entry === 'SKILL.md' ? {} : { entry: skill.entry }),
        digest: skill.digest,
        files,
      });
    }
    const manifest: BundleManifest = { schema: BUNDLE_SCHEMA, skills: entries };
    return { manifest, digest: await sha256(canonicalJson(manifest as unknown as Json)) };
  }
}

/** Signs bundle digests with an Ed25519 private key, through WebCrypto. */
export class BundleSigner {
  readonly keyId: string;
  readonly #key: CryptoKey;
  readonly #clock: Clock;

  constructor(key: CryptoKey, keyId: string, options: { clock?: Clock } = {}) {
    if (
      key?.algorithm?.name !== 'Ed25519' ||
      key.type !== 'private' ||
      !key.usages.includes('sign')
    ) {
      throw new TypeError('key must be an Ed25519 private key that can sign.');
    }
    this.keyId = requireString(keyId, 'keyId', { maxLength: 128 });
    this.#key = key;
    this.#clock = options.clock ?? new SystemClock();
  }

  /** Imports an Ed25519 key from a JWK (`{ kty: 'OKP', crv: 'Ed25519', x, d? }`). */
  static importKey(jwk: JsonWebKey, use: 'sign' | 'verify'): Promise<CryptoKey> {
    if (jwk?.kty !== 'OKP' || jwk.crv !== 'Ed25519')
      throw new TypeError('The JWK must be an Ed25519 OKP key.');
    return crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, [use]);
  }

  /** A new Ed25519 key pair, extractable so the public key can be published. */
  static generateKeyPair(): Promise<CryptoKeyPair> {
    return crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ]) as Promise<CryptoKeyPair>;
  }

  async sign(digest: Digest): Promise<BundleSignature> {
    if (!isDigest(digest)) throw new TypeError('digest must be a sha256 digest.');
    const sig = await crypto.subtle.sign(
      { name: 'Ed25519' },
      this.#key,
      new TextEncoder().encode(DOMAIN + digest),
    );
    return {
      schema: SIGNATURE_SCHEMA,
      digest,
      keyId: this.keyId,
      alg: 'Ed25519',
      sig: base64Encode(new Uint8Array(sig), { url: true }),
      signedAt: new Date(this.#clock.now()).toISOString(),
    };
  }
}

/**
 * Whether `signature` is a valid Ed25519 signature of `digest` by one of `keys` (by key id).
 * Never throws: anything malformed is simply not valid.
 */
export async function verifyBundleSignature(
  signature: unknown,
  digest: Digest,
  keys: ReadonlyMap<string, CryptoKey>,
): Promise<boolean> {
  try {
    if (!isJsonObject(signature)) return false;
    const { schema, keyId, alg, sig } = signature;
    if (
      schema !== SIGNATURE_SCHEMA ||
      alg !== 'Ed25519' ||
      typeof keyId !== 'string' ||
      typeof sig !== 'string' ||
      sig.length > 88 ||
      !isDigest(digest) ||
      signature.digest !== digest
    )
      return false;
    const key = keys.get(keyId);
    if (key === undefined) return false;
    const bytes = base64Decode(sig);
    return await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      bytes as BufferSource,
      new TextEncoder().encode(DOMAIN + digest),
    );
  } catch {
    return false;
  }
}

/** What a bundle must match to be opened. At least one of `digest` and `keys` is required. */
export interface BundleTrust {
  /** The exact bundle digest expected (pinning). */
  readonly digest?: Digest;
  /** Trusted verification keys by key id; the bundle must carry a valid signature by one of them. */
  readonly keys?: ReadonlyMap<string, CryptoKey> | Readonly<Record<string, CryptoKey>>;
}

export interface OpenBundleOptions {
  /** Where the signature is. Defaults to the manifest path with `.sig` appended. */
  readonly signaturePath?: string;
  readonly limits?: Partial<SkillLimits>;
  readonly parser?: FrontmatterParser;
  readonly signal?: AbortSignal;
}

/**
 * A verified, content-addressed set of skills. Opening checks the manifest against a pinned digest,
 * a trusted signature, or both, and refuses anything else. Every file is checked against its
 * digest again when it is read, so a source changed after opening cannot slip in other content.
 */
export class SkillBundle implements SkillProvider {
  readonly digest: Digest;
  readonly signature: BundleSignature | undefined;
  readonly #manifest: BundleManifest;

  readonly #source: SkillSource;
  readonly #skills: ReadonlyMap<
    string,
    { skill: ManifestSkill; read: Set<string>; remaining: number }
  >;
  readonly #limits: SkillLimits;
  readonly #parser: FrontmatterParser;

  private constructor(
    source: SkillSource,
    manifest: BundleManifest,
    digest: Digest,
    signature: BundleSignature | undefined,
    limits: SkillLimits,
    parser: FrontmatterParser,
  ) {
    this.#source = source;
    this.#manifest = manifest;
    this.digest = digest;
    this.signature = Object.freeze(signature);
    this.#skills = new Map(
      manifest.skills.map((entry) => [
        entry.name,
        { skill: entry, read: new Set<string>(), remaining: limits.totalBytes },
      ]),
    );
    this.#limits = limits;
    this.#parser = parser;
    Object.freeze(this);
  }

  static async open(
    source: SkillSource,
    manifestPath: string,
    trust: BundleTrust,
    options: OpenBundleOptions = {},
  ): Promise<SkillBundle> {
    const { signal, parser, signaturePath } = options;
    signal?.throwIfAborted();
    const pinned = trust?.digest;
    const trusted = trust?.keys;
    if (pinned === undefined && trusted === undefined) {
      throw new TypeError('Opening a bundle needs a pinned digest, trusted keys, or both.');
    }
    if (pinned !== undefined && !isDigest(pinned))
      throw new TypeError('trust.digest must be a sha256 digest.');
    const keys =
      trusted === undefined
        ? undefined
        : new Map(
            Symbol.iterator in trusted
              ? (trusted as ReadonlyMap<string, CryptoKey>)
              : Object.entries(trusted),
          );
    const limits = skillLimits(options.limits);
    const raw = await readJson(source, manifestPath, MAX_MANIFEST_BYTES, signal);
    const manifest = parseManifest(raw);
    for (const entry of manifest.skills) {
      const files = new Map(Object.entries(entry.files));
      signal?.throwIfAborted();
      if (files.size > Math.min(limits.files, limits.paths))
        throw new SkillError('too_many_files', `Skill ${entry.name} exceeds its file count limit.`);
      if (!digestEquals(await skillDigest(files), entry.digest)) {
        throw new SkillError(
          'invalid_manifest',
          `The manifest digest of skill ${entry.name} does not match its files.`,
        );
      }
    }
    const digest = await sha256(canonicalJson(raw));
    signal?.throwIfAborted();
    if (pinned !== undefined && !digestEquals(digest, pinned)) {
      throw new SkillError(
        'untrusted_bundle',
        'The bundle digest does not match the pinned digest.',
      );
    }
    let signature: BundleSignature | undefined;
    if (keys !== undefined) {
      const signed = await readJson(
        source,
        signaturePath ?? `${manifestPath}.sig`,
        64 * 1024,
        signal,
      ).catch(() => {
        signal?.throwIfAborted();
        return undefined;
      });
      if (signed === undefined || !(await verifyBundleSignature(signed, digest, keys))) {
        throw new SkillError(
          'untrusted_bundle',
          'The bundle has no valid signature from a trusted key.',
        );
      }
      signature = signed as unknown as BundleSignature;
    }
    signal?.throwIfAborted();
    return new SkillBundle(
      source,
      manifest,
      digest,
      signature,
      limits,
      parser ?? new FrontmatterParser(),
    );
  }

  get manifest(): BundleManifest {
    return structuredClone(this.#manifest);
  }

  /** The skills' metadata, limited to `allowed` names when given. */
  list(allowed?: readonly string[]): readonly SkillMeta[] {
    const permit = allowed === undefined ? undefined : new Set(allowed);
    return this.#manifest.skills
      .filter((s) => permit === undefined || permit.has(s.name))
      .map((s) => ({
        name: s.name,
        description: s.description,
        activation: s.activation,
        fields: structuredClone(s.fields),
      }));
  }

  /** The skill's instructions with arguments applied, after checking its entry file's digest. */
  async activate(name: string, args?: string, signal?: AbortSignal): Promise<string> {
    const entry = this.#skills.get(name)?.skill.entry ?? 'SKILL.md';
    const bytes = await this.#verified(name, entry, signal);
    const text = decodeUtf8(bytes);
    if (text === undefined)
      throw new SkillError('invalid_skill', `${entry} of ${name} is not valid UTF-8.`);
    const body = this.#parser.parse(text).body;
    return args === undefined ? body : withArguments(body, args);
  }

  /** A file of a skill, checked against its digest. */
  readFile(name: string, path: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.#verified(name, path, signal);
  }

  async #verified(
    name: string,
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const state = this.#skills.get(name);
    if (state === undefined) throw new SkillError('unknown_skill', `No skill named ${name}.`);
    const entry = state.skill;
    const expected = Object.hasOwn(entry.files, path) ? entry.files[path] : undefined;
    if (expected === undefined)
      throw new SkillError('unknown_file', `Skill ${name} has no file ${path}.`);
    const bytes = await readBytes(this.#source, joinPath(entry.dir, path), signal);
    const limit =
      path === (entry.entry ?? 'SKILL.md') ? this.#limits.skillBytes : this.#limits.fileBytes;
    if (bytes.length > limit)
      throw new SkillError('file_too_large', `${path} of ${name} is larger than ${limit} bytes.`);

    const owned = new Uint8Array(bytes);
    const actual = await sha256(owned);
    signal?.throwIfAborted();
    if (!digestEquals(actual, expected)) {
      throw new SkillError(
        'digest_mismatch',
        `${path} of ${name} does not match its digest; the bundle was changed.`,
      );
    }
    if (!state.read.has(path)) {
      if (owned.length > state.remaining)
        throw new SkillError('skill_too_large', `Skill ${name} exceeds its total byte limit.`);
      state.read.add(path);
      state.remaining -= owned.length;
    }
    return owned;
  }
}

async function readJson(
  source: SkillSource,
  path: string,
  max: number,
  signal: AbortSignal | undefined,
): Promise<Json> {
  const bytes = await readBytes(source, path, signal);
  if (bytes.length > max)
    throw new SkillError('invalid_manifest', `${path} is larger than ${max} bytes.`);
  const text = decodeUtf8(bytes);
  if (text === undefined) throw new SkillError('invalid_manifest', `${path} is not valid UTF-8.`);
  try {
    return JSON.parse(text) as Json;
  } catch (cause) {
    throw new SkillError('invalid_manifest', `${path} is not valid JSON.`, { cause });
  }
}

/** Validates a manifest strictly: known fields only, valid names, paths and digests. */
export function parseManifest(value: unknown): BundleManifest {
  const fail = (reason: string): never => {
    throw new SkillError('invalid_manifest', `Invalid bundle manifest: ${reason}.`);
  };
  if (!isJsonObject(value)) return fail('not an object');
  if (Object.keys(value).some((k) => k !== 'schema' && k !== 'skills')) fail('unknown field');
  if (value.schema !== BUNDLE_SCHEMA) fail(`schema must be ${BUNDLE_SCHEMA}`);
  if (!Array.isArray(value.skills) || value.skills.length > MAX_SKILLS)
    fail('skills must be a list of at most 1000');
  const names = new Set<string>();
  const skills = (value.skills as unknown[]).map((entry, i): ManifestSkill => {
    if (!isJsonObject(entry)) return fail(`skills[${i}] is not an object`);
    const allowed = new Set([
      'name',
      'description',
      'activation',
      'fields',
      'dir',
      'entry',
      'digest',
      'files',
    ]);
    if (Object.keys(entry).some((k) => !allowed.has(k))) fail(`skills[${i}] has an unknown field`);
    const { name, description, activation, fields, dir, digest, files } = entry;
    const main = entry.entry ?? 'SKILL.md';
    if (typeof name !== 'string' || !SKILL_NAME.test(name) || name.length > MAX_NAME_CHARS)
      fail(`skills[${i}].name is invalid`);
    if (names.has(name as string)) fail(`duplicate skill ${name as string}`);
    names.add(name as string);
    if (
      typeof description !== 'string' ||
      description === '' ||
      description.length > MAX_DESCRIPTION_CHARS
    )
      fail(`skills[${i}].description is invalid`);
    if (activation !== 'model' && activation !== 'manual' && activation !== 'always')
      fail(`skills[${i}].activation is invalid`);
    if (!isJsonObject(fields)) fail(`skills[${i}].fields is invalid`);
    if (typeof dir !== 'string') fail(`skills[${i}].dir is invalid`);
    try {
      if (normalizeDir(dir as string) !== dir) fail(`skills[${i}].dir is not normalized`);
    } catch {
      fail(`skills[${i}].dir is invalid`);
    }
    if (!isDigest(digest)) fail(`skills[${i}].digest is invalid`);
    // A single-file skill names its file and has no others; `entry: "SKILL.md"` is not written.
    if (
      entry.entry !== undefined &&
      (typeof main !== 'string' || main === 'SKILL.md' || !SKILL_FILE.test(main))
    )
      fail(`skills[${i}].entry is invalid`);
    if (!isJsonObject(files) || !Object.hasOwn(files, main as string))
      fail(`skills[${i}].files must include ${main as string}`);
    if (entry.entry !== undefined && Object.keys(files as object).length !== 1)
      fail(`skills[${i}] is a single-file skill with other files`);
    for (const [path, fileDigest] of Object.entries(files as object)) {
      if (skillPathProblem(path) !== undefined || !isDigest(fileDigest))
        fail(`skills[${i}].files has an invalid entry`);
    }
    return {
      name: name as string,
      description: description as string,
      activation: activation as Activation,
      fields: fields as Frontmatter,
      dir: dir as string,
      ...(entry.entry === undefined ? {} : { entry: main as string }),
      digest: digest as Digest,
      files: files as Record<string, Digest>,
    };
  });
  return { schema: BUNDLE_SCHEMA, skills };
}
