import { canonicalJson, type Digest, sha256 } from '@tokenfold/util';
import type { FileDigests } from './types.ts';

/** A skill's digest: SHA-256 of the canonical JSON of its file digests, by path. */
export function skillDigest(files: FileDigests): Promise<Digest> {
  const sorted: Record<string, string> = {};
  for (const path of [...files.keys()].sort()) sorted[path] = files.get(path)!;
  return sha256(canonicalJson(sorted));
}

const fatal = new TextDecoder('utf-8', { fatal: true });

/** UTF-8 text, or `undefined` when the bytes are not valid UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return fatal.decode(bytes);
  } catch {
    return undefined;
  }
}
