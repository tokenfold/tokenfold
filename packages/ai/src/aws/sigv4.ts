// AWS Signature Version 4 with WebCrypto, so it runs on every runtime.

import { type Clock, raceAbort, requireString, SystemClock, TokenfoldError } from '@tokenfold/util';

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

/** Credentials, asked for before each request so expiring ones can be renewed. */
export type AwsCredentialsProvider = (
  signal?: AbortSignal,
) => AwsCredentials | Promise<AwsCredentials>;

export interface SigV4Options {
  region: string;
  service: string;
  credentials: AwsCredentialsProvider;
  clock?: Clock;
  /** Sign the body's hash as `x-amz-content-sha256`. Defaults to true. */
  contentHash?: boolean;
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  let out = '';
  for (const byte of new Uint8Array(bytes)) out += byte.toString(16).padStart(2, '0');
  return out;
}

async function sha256Hex(data: string | Uint8Array, signal: AbortSignal): Promise<string> {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return hex(await raceAbort(crypto.subtle.digest('SHA-256', bytes as BufferSource), signal));
}

async function hmac(key: BufferSource, data: string, signal: AbortSignal): Promise<ArrayBuffer> {
  signal.throwIfAborted();
  const imported = await raceAbort(
    crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    signal,
  );
  signal.throwIfAborted();
  return raceAbort(crypto.subtle.sign('HMAC', imported, encoder.encode(data)), signal);
}

/** RFC 3986 encoding, as SigV4 requires: everything but unreserved characters. */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Signs requests with AWS Signature Version 4. The canonical path encodes each segment again, as
 * every AWS service except S3 expects (a Bedrock model id's `:` is `%3A` in the URL and `%253A` in
 * the canonical request). Signs `host`, `x-amz-date`, `x-amz-content-sha256`, the session token
 * when there is one, and every header passed in.
 */
export class SigV4Signer {
  readonly region: string;
  readonly service: string;
  readonly #credentials: AwsCredentialsProvider;
  readonly #clock: Clock;
  readonly #contentHash: boolean;

  constructor(options: SigV4Options) {
    this.region = requireString(options.region, 'region');
    this.service = requireString(options.service, 'service');
    if (typeof options.credentials !== 'function')
      throw new TypeError('credentials must be a function.');
    this.#credentials = options.credentials;
    this.#clock = options.clock ?? new SystemClock();
    this.#contentHash = options.contentHash ?? true;
  }

  /** The headers to send: those given, plus the signing headers and `authorization`. */
  async sign(
    request: {
      method: string;
      url: string;
      headers: Headers;
      body: string | Uint8Array;
    },
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Headers> {
    signal.throwIfAborted();
    let credentials: AwsCredentials;
    try {
      const { accessKeyId, secretAccessKey, sessionToken } = await raceAbort(
        Promise.resolve(this.#credentials(signal)),
        signal,
      );
      requireString(accessKeyId, 'credentials.accessKeyId');
      requireString(secretAccessKey, 'credentials.secretAccessKey');
      if (
        (sessionToken !== undefined && typeof sessionToken !== 'string') ||
        /[\0\r\n\u0100-\u{10FFFF}]/u.test(accessKeyId) ||
        (sessionToken && /[\0\r\n\u0100-\u{10FFFF}]/u.test(sessionToken))
      )
        throw new TypeError('Invalid signing header value.');
      credentials = {
        accessKeyId,
        secretAccessKey,
        ...(sessionToken === undefined ? {} : { sessionToken }),
      };
    } catch (cause) {
      signal.throwIfAborted();
      throw new TokenfoldError(
        'invalid_credentials',
        'Could not load usable signing credentials.',
        { cause },
      );
    }
    signal.throwIfAborted();
    const url = new URL(request.url);
    const stamp = new Date(this.#clock.now()).toISOString().replace(/[-:]|\.\d{3}/g, '');
    const day = stamp.slice(0, 8);
    const payloadHash = await sha256Hex(request.body, signal);
    const signed = new Map<string, string>();
    for (const [name, value] of request.headers) signed.set(name.toLowerCase(), value);
    signed.set('host', url.host);
    signed.set('x-amz-date', stamp);
    if (this.#contentHash) signed.set('x-amz-content-sha256', payloadHash);
    if (credentials.sessionToken) signed.set('x-amz-security-token', credentials.sessionToken);
    const names = [...signed.keys()].sort();
    const canonicalHeaders = names
      .map((n) => `${n}:${signed.get(n)!.trim().replace(/\s+/g, ' ')}\n`)
      .join('');
    const signedHeaders = names.join(';');
    const path = url.pathname.split('/').map(rfc3986).join('/') || '/';
    const query = [...url.searchParams.entries()]
      .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
      .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1))
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    const canonical = [
      request.method.toUpperCase(),
      path,
      query,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');
    const scope = `${day}/${this.region}/${this.service}/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', stamp, scope, await sha256Hex(canonical, signal)].join(
      '\n',
    );
    let key = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), day, signal);
    for (const part of [this.region, this.service, 'aws4_request'])
      key = await hmac(key, part, signal);
    const signature = hex(await hmac(key, toSign, signal));
    const out = new Headers(request.headers);
    for (const [name, value] of signed) if (name !== 'host') out.set(name, value);
    out.set(
      'authorization',
      `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    );
    return out;
  }
}
