import {
  base64Decode,
  base64Encode,
  type Clock,
  type Digest,
  isDigest,
  isJsonObject,
  raceAbort,
  requireString,
} from '@tokenfold/util';

export const SIGNATURE_SCHEMA = 'tokenfold.skills.signature.v1';
/** Signatures cover this prefix followed by the digest, so one cannot be replayed over other data. */
const DOMAIN = `${SIGNATURE_SCHEMA}\n`;
export interface BundleSignature {
  readonly schema: typeof SIGNATURE_SCHEMA;
  readonly digest: Digest;
  readonly keyId: string;
  readonly alg: 'Ed25519';
  /** base64url signature over `tokenfold.skills.signature.v1\n` followed by the digest. */
  readonly sig: string;
  readonly signedAt: string;
}

async function waitForCrypto<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  const result = await (signal ? raceAbort(pending, signal) : pending);
  signal?.throwIfAborted();
  return result;
}

/** Signs bundle digests with an Ed25519 private key, through WebCrypto. */
export class BundleSigner {
  readonly keyId: string;
  readonly #key: CryptoKey;
  readonly #clock: Pick<Clock, 'now'>;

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
    this.#clock = options.clock ?? { now: () => Date.now() };
  }

  /** Imports an Ed25519 key from a JWK (`{ kty: 'OKP', crv: 'Ed25519', x, d? }`). */
  static importKey(
    jwk: JsonWebKey,
    use: 'sign' | 'verify',
    signal?: AbortSignal,
  ): Promise<CryptoKey> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (jwk?.kty !== 'OKP' || jwk.crv !== 'Ed25519')
      return Promise.reject(new TypeError('The JWK must be an Ed25519 OKP key.'));
    if (use !== 'sign' && use !== 'verify')
      return Promise.reject(new TypeError("use must be 'sign' or 'verify'."));
    let pending: Promise<CryptoKey>;
    try {
      pending = crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, [use]);
    } catch (error) {
      return Promise.reject(error);
    }
    return waitForCrypto(pending, signal);
  }

  /** A new Ed25519 key pair, extractable so the public key can be published. */
  static generateKeyPair(signal?: AbortSignal): Promise<CryptoKeyPair> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const pending = crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ]) as Promise<CryptoKeyPair>;
    return waitForCrypto(pending, signal);
  }

  async sign(digest: Digest, signal?: AbortSignal): Promise<BundleSignature> {
    signal?.throwIfAborted();
    if (!isDigest(digest)) throw new TypeError('digest must be a sha256 digest.');
    const pending = crypto.subtle.sign(
      { name: 'Ed25519' },
      this.#key,
      new TextEncoder().encode(DOMAIN + digest),
    );
    const sig = await waitForCrypto(pending, signal);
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
 * Malformed signatures return false. Cancellation rejects with the abort reason.
 */
export async function verifyBundleSignature(
  signature: unknown,
  digest: Digest,
  keys: ReadonlyMap<string, CryptoKey>,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    signal?.throwIfAborted();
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
    const pending = crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      bytes as BufferSource,
      new TextEncoder().encode(DOMAIN + digest),
    );
    return await waitForCrypto(pending, signal);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}
