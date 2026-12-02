/**
 * Shortens text to at most `maxChars` characters, ending with `marker` when it was cut. Never
 * splits a surrogate pair, so the result is always valid UTF-16.
 */
export function clip(text: string, maxChars: number, marker = '…'): string {
  if (!Number.isInteger(maxChars) || maxChars < 0) {
    throw new RangeError('maxChars must be a non-negative integer.');
  }
  if (text.length <= maxChars) return text;
  if (marker.length >= maxChars) return marker.slice(0, maxChars);
  let end = maxChars - marker.length;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return text.slice(0, end) + marker;
}
