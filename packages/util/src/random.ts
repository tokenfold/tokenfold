/** A random identifier: `bytes` bytes from `crypto.getRandomValues`, as lowercase hex. */
export function randomId(bytes = 16): string {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 64) {
    throw new RangeError('bytes must be an integer from 1 to 64.');
  }
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  let hex = '';
  for (const value of values) hex += value.toString(16).padStart(2, '0');
  return hex;
}
