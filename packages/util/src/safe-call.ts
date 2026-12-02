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
    if (result instanceof Promise) result.catch((error: unknown) => report(onError, error));
  } catch (error) {
    report(onError, error);
  }
}

function report(onError: ((error: unknown) => void) | undefined, error: unknown): void {
  try {
    onError?.(error);
  } catch {
    // An error handler that throws has nowhere left to report to.
  }
}
