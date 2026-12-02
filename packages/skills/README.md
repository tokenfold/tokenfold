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
with a diagnostic, never half-understood. `compose` writes SKILL.md that reads back to the same
fields.

## Loading and discovery

`SkillSource` is two methods, `list(prefix)` and `read(path)`, so skills can live on a filesystem,
in an object store or in memory (`MemorySkillSource`).

- `SkillLoader.load(dir)` reads one skill. It records a SHA-256 digest of every file, and a digest
  over those. Problems come back as diagnostics, never thrown. A skill with an error does not
  load.
- `SkillRegistry.discover(loader, roots)` treats every directory with a SKILL.md as a skill and
  does not look inside it for more. When two skills share a name, the first root wins and the other
  is reported as `name_collision`.
- `SkillLinter` gives advisory warnings: short descriptions, no "when to use", long bodies, and
  mentions of files the skill does not contain.

| Limit (`limits`) | Default |
|---|---|
| `skillBytes` (SKILL.md) | 256 KiB |
| `fileBytes` | 1 MiB |
| `files` | 200 |
| `totalBytes` | 8 MiB |

Paths that could leave a skill (`..`, absolute paths, backslashes, unusual characters) are refused.

## Signed bundles

A bundle is a manifest (`tokenfold.skills.bundle.v1`) listing each skill's metadata and per-file
digests. Its digest is the SHA-256 of its canonical JSON (RFC 8785).

```ts
import { BundleBuilder, BundleSigner, SkillBundle } from '@tokenfold/skills';

// Publishing
const { manifest, digest } = await new BundleBuilder().build(registry.list());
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
  digest, so content changed in storage after opening is refused (`digest_mismatch`).

`SkillTool` works with a `SkillRegistry` or a `SkillBundle`. It loads `model` skills, refuses
`manual` ones, and names the available skills when asked for one that doesn't exist.
