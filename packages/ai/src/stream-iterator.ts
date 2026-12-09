import type { ModelEvent } from './types.ts';

export async function closeIterator(iterator: AsyncIterator<ModelEvent>): Promise<void> {
  try {
    await iterator.return?.();
  } catch {
    // Cleanup must preserve the stream outcome.
  }
}
