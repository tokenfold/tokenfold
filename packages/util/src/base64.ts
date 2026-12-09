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
  let binary: string;
  try {
    if (
      typeof text !== 'string' ||
      /[^A-Za-z0-9+/_=-]/.test(text) ||
      (/[+/]/.test(text) && /[-_]/.test(text)) ||
      (text.includes('=') && text.length % 4 !== 0)
    ) {
      throw new TypeError('Invalid base64 alphabet or padding.');
    }
    binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  } catch (cause) {
    throw new TokenfoldError('invalid_base64', 'The text is not valid base64.', { cause });
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
