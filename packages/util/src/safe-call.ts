/**
 * Calls an observer so that nothing it does can affect the caller: a throw or a rejected promise
 * is passed to `onError` (or ignored when there is none) and never propagates. Use it for
 * callbacks that only watch, such as event listeners and progress reporters. Never use it for a
 * callback that decides access; those must fail closed instead.
 */
export function safeCall<A extends unknown[]>(
  fn: ((...args: A) => unknown) | undefined,
  args: A,
  onError?: (error: unknown) => void,
): void {
  if (!fn) return;
  try {
    const result = fn(...args);
    if ((typeof result === 'object' && result !== null) || typeof result === 'function') {
      void observeResult(result, onError);
    }
  } catch (error) {
    safeCall(onError, [error]);
  }
}

async function observeResult(result: object, onError?: (error: unknown) => void): Promise<void> {
  try {
    await result;
  } catch (error) {
    safeCall(onError, [error]);
  }
}
