/**
 * Maps a tool call id onto what a provider accepts. Ids that already fit pass through unchanged;
 * others become a stable hash of the original, so a call and its result always map to the same id.
 */
export function wireCallId(
  id: string,
  maxLength: number,
  allowed: RegExp = /^[A-Za-z0-9_-]+$/,
): string {
  if (id.length > 0 && id.length <= maxLength && allowed.test(id)) return id;
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `call_${hash.toString(36)}_${id.length.toString(36)}`.slice(0, maxLength);
}
