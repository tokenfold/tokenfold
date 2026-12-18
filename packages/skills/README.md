# @tokenfold/skills

Agent skills: folders with a `SKILL.md` that tell a model how to do something. This package
discovers and loads them from any storage, lists them in a prompt, loads their instructions on
demand, and ships them as signed, content-addressed bundles. It depends only on
`@tokenfold/util`, and signs with WebCrypto Ed25519, so it runs unchanged on Node 24+, Deno, Bun,
Cloudflare Workers and browsers.

```sh
pnpm add @tokenfold/skills
```

```ts
import { MemorySkillSource, SkillLoader, SkillRegistry, SkillTool } from '@tokenfold/skills';

const source = new MemorySkillSource({
  'skills/pdf/SKILL.md': '---\nname: pdf\ndescription: Fill PDF forms when asked to edit a PDF.\n---\n\nUse scripts/fill.py on $ARGUMENTS.',
  'skills/pdf/scripts/fill.py': '...',
});

const { registry, diagnostics } = await SkillRegistry.discover(new SkillLoader({ source }), ['skills']);
const system = `You are helpful.\n\n${registry.index({ toolName: 'skill' })}`;
const tools = [new SkillTool(registry)]; // an @tokenfold/agent Tool, structurally
```

Direct construction with `new SkillRegistry(skills, { maxSkills })` uses the same default limit of 1,000 skills as discovery.

## SKILL.md

```markdown
---
name: pdf                      # lowercase letters, digits, single hyphens; at most 64
description: Fill PDF forms when asked to edit a PDF.   # at most 1024
activation: model              # model (default), manual or always
allowed-tools: [Read, Grep]
metadata:
  version: "2"
---

Instructions. $ARGUMENTS is replaced by the arguments; without it they are appended.
```

| `activation` | Meaning |
|---|---|
| `model` | Listed in `index()`; the model loads it with `SkillTool` when a task matches |
| `manual` | Not listed; only a person loads it. `disable-model-invocation: true` means the same |
| `always` | Its instructions belong in every prompt: `registry.always()` |

`FrontmatterParser` reads the small YAML subset skills use. It handles plain and quoted strings,
`true`/`false`, `|` and `>` block strings, flow and block string lists, and a one-level map.
Anchors, aliases, tags, merge keys, flow maps, deeper nesting and multiple documents are refused
with a diagnostic, never half-understood. The keys `__proto__`, `constructor` and `prototype` are
refused with `reserved_key`, at the top level and inside maps, and values are stored as own
properties only. `compose` writes SKILL.md that reads back to the same
fields.

## Loading and discovery

`new MemorySkillSource(files, { maxFiles, maxBytes })` defaults to 10,000 files and 64 MiB
across UTF-8 path names and file contents. An oversized replacement preserves the previous file.
`close()` or `await using` releases the retained files and ends access to the source.

Loaders pass a byte count as the optional third argument to `read(path, signal, maxBytes)`. An adapter must return at most that many bytes: the file's first `maxBytes` bytes, or the whole file when it is shorter. The count includes one extra byte so oversized files are detected without reading them whole.

`SkillSource` is two methods, `list(prefix)` and `read(path)`, so skills can live on a filesystem,
in an object store or in memory (`MemorySkillSource`). To check an adapter, pass a factory that
seeds the supplied path-to-text map to `skillSourceConformance` from `@tokenfold/skills/testing`.
Register each returned case's `name` and `run` with your test runner.

- `SkillLoader.load(dir)` reads one skill. It records a SHA-256 digest of every file, and a digest
  over those. It never throws except on cancellation: an invalid directory is `invalid_path`, a
  source that returns malformed values is `invalid_source`, a source that fails to list or read is
  `read_failed`, and invalid skills and missing files produce their own diagnostics. Discovery
  turns the same problems with a root into diagnostics and continues with the next root.
- `SkillRegistry.discover(loader, roots)` treats every directory with a SKILL.md as a skill and
  does not look inside it for more. When two skills share a name, the first root wins and the other
  is reported as `name_collision`. When a root exceeds `maxPaths` (default 100,000), discovery
  skips that root and continues with the next. A partial listing cannot establish which
  directories are nested inside another skill. Discovery scans the first `maxRoots` roots (default 1,000)
  and reports `too_many_roots` if any are skipped. It retains up to `maxDiagnostics` entries
  (default 1,000). On overflow, the last entry becomes `too_many_diagnostics` and scanning continues.
- **Single-file skills.** A `<name>.md` file with frontmatter directly under a root is a skill with
  no other files (`skill.entry` is its file name; `SkillLoader.loadFile(path)` loads one). Markdown
  without frontmatter, such as a README, is skipped. In one root, a directory skill hides a single
  file of the same name. A root that is itself a skill has no single-file skills.
- **`.gitignore`.** A `.gitignore` at the top of a skill directory leaves matching files out of the
  skill and its digest, and ignored paths are not checked, so `node_modules` or build output can
  sit beside a skill. SKILL.md is never ignored. `.gitignore` files at a root or in a subdirectory
  are not read. `GitignoreMatcher` handles comments, `!`, trailing `/`, anchoring `/`, `*`, `?`,
  `**` and character classes, and keeps a file in an ignored directory ignored, as git does. It
  does not handle escaped trailing spaces. A `.gitignore` with more than 500 patterns, or one over
  1,024 characters, stops the skill from loading rather than ignoring less than intended.
- `SkillLinter` gives advisory warnings: short descriptions, no "when to use", long bodies, and
  mentions of files the skill does not contain.

| Limit (`limits`) | Default |
|---|---|
| `skillBytes` (SKILL.md) | 256 KiB |
| `fileBytes` | 1 MiB |
| `files` | 200 |
| `totalBytes` | 8 MiB |
| `paths` (listed, ignored ones included) | 10,000 |

Paths that could leave a skill (`..`, absolute paths, backslashes, unusual characters) are refused.

## Signed bundles

A bundle is a manifest (`tokenfold.skills.bundle.v1`) listing each skill's metadata and per-file
digests. Its digest is the SHA-256 of its canonical JSON (RFC 8785).

```ts
import { buildBundle, BundleSigner, SkillBundle } from '@tokenfold/skills';

// Publishing
const { manifest, digest } = await buildBundle(registry.list());
const signer = new BundleSigner(await BundleSigner.importKey(privateJwk, 'sign'), 'release-2026');
await store.put('bundle/manifest.json', JSON.stringify(manifest));
await store.put('bundle/manifest.json.sig', JSON.stringify(await signer.sign(digest)));

// Using
const bundle = await SkillBundle.open(source, 'bundle/manifest.json', {
  keys: { 'release-2026': await BundleSigner.importKey(publicJwk, 'verify') }, // and/or digest: pinned
});
const instructions = await bundle.activate('pdf', 'form.pdf');
```

- **Pin a digest, trust a key, or both.** `open` refuses a bundle that matches neither, and when
  both are given, both must hold.
- **Signatures are domain-separated.** They cover `tokenfold.skills.signature.v1\n` followed by
  the digest, so a signature can't be replayed over other data. Editing the manifest invalidates
  it.
- **Files are checked again on every read.** `activate` and `readFile` compare each file with its
  digest, so content changed in storage after opening is refused (`digest_mismatch`). Returned
  bytes and metadata are independent snapshots.
- **Bundle limits.** Opening checks each manifest entry against `files` and `paths`. The bundle
  enforces `totalBytes` per skill as distinct files are verified. Reading a file again checks
  its digest without charging the byte limit again.

A single-file skill's manifest entry carries `entry`, its file name. Directory skills don't, so
their bundle digests are the same as before.

Both `buildBundle(skills, signal?)` and `skillDigest(files, signal?)` accept an optional cancellation signal. Key generation, key import, signing and signature verification also accept a final optional signal.

## Promotion

`SkillPromotion` decides from eval results whether a new version of a skill may replace the
current one. It reads `@tokenfold/evals` reports structurally, so this package does not depend on
evals. Run the suite with the skill's digest as the arm, so a report can only vouch for the version
it ran:

```ts
const report = await suite.run(subject, { arm: candidate.digest });
const decision = new SkillPromotion({ minTrials: 20, minLowerBound: 0.8, maxRegression: 0 }).decide(
  { digest: candidate.digest, report },
  { digest: current.digest, report: currentReport }, // omit for a first version
);
if (!decision.promote) console.log(decision.reasons); // every reason, with a code
```

| Rule | Refusal code |
|---|---|
| The report is a well-formed `tokenfold.evals.report.v1` | `invalid_report` |
| Its arm is the version's digest | `wrong_version` |
| The candidate is not the current version | `same_version` |
| At least `minTrials` trials (default 20) | `too_few_trials` |
| Lower 95% bound at least `minLowerBound` (default 0.8) | `below_threshold` |
| Same suite and cases as the current version's report | `different_cases` |
| Pass rate no more than `maxRegression` (default 0) below the current one | `regression` |

`SkillTool` works with a `SkillRegistry` or a `SkillBundle`. It loads only `model` skills on demand. It refuses
`manual` ones, and names the available skills when asked for one that doesn't exist.

`new SkillLinter({ maxDiagnostics, maxBodyLines })` defaults to 100 warnings per skill and a long-body warning above 500 lines. It returns the first warnings in check order.

Conformance cases from `/testing` accept `run(signal?, timeoutMs?)`. Each case has a 5,000 ms default deadline.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/skills` | `SkillLoader`, `SkillRegistry`, `SkillTool`, bundles and signing |
| `@tokenfold/skills/testing` | `skillSourceConformance` |

## Related

- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
