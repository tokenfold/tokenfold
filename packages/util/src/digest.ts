import { TokenfoldError } from './error.ts';

/** A SHA-256 digest in the form `sha256:<64 lowercase hex digits>`. */
export type Digest = string & { readonly __brand: 'Digest' };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const encoder = new TextEncoder();

/** Hashes text (as UTF-8) or bytes with SHA-256 through WebCrypto. */
export async function sha256(data: string | Uint8Array): Promise<Digest> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  let hex = '';
  for (const byte of hash) hex += byte.toString(16).padStart(2, '0');
  return `sha256:${hex}` as Digest;
}

/** Checks the `sha256:<hex>` form. */
export function isDigest(value: unknown): value is Digest {
  return typeof value === 'string' && DIGEST.test(value);
}

/** Returns the value as a `Digest`, or throws `TokenfoldError` (`invalid_digest`). */
export function parseDigest(value: unknown): Digest {
  if (!isDigest(value)) {
    throw new TokenfoldError(
      'invalid_digest',
      'Expected a digest of the form sha256:<64 hex digits>.',
    );
  }
  return value;
}

/**
 * Compares two digests in time that does not depend on where they differ, so a comparison
 * against a secret-derived digest leaks nothing through timing.
 */
export function digestEquals(a: Digest, b: Digest): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
