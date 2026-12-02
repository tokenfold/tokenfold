import { TokenfoldError } from './error.ts';

const CHUNK = 0x8000;

export interface Base64Options {
  /** Use the URL-safe alphabet (`-` and `_`) without padding. Defaults to false. */
  url?: boolean;
}

/** Encodes bytes as base64, or base64url when `url` is set. */
export function base64Encode(bytes: Uint8Array, options: Base64Options = {}): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  const encoded = btoa(binary);
  return options.url
    ? encoded.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    : encoded;
}

/**
 * Decodes base64 or base64url, with or without padding. Throws `TokenfoldError`
 * (`invalid_base64`) for any other input.
 */
export function base64Decode(text: string): Uint8Array {
  const standard = text.replaceAll('-', '+').replaceAll('_', '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(standard) || standard.replace(/=+$/, '').length % 4 === 1) {
    throw new TokenfoldError('invalid_base64', 'The text is not valid base64.');
  }
  const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, '=');
  let binary: string;
  try {
    binary = atob(padded);
  } catch (cause) {
    throw new TokenfoldError('invalid_base64', 'The text is not valid base64.', { cause });
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
