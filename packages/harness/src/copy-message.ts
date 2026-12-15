import { type Message, parseMessage } from '@tokenfold/ai';
import { TokenfoldError } from '@tokenfold/util';

/** Validate a detached message while retaining optional fields exactly as supplied. */
export function copyMessage<T extends Message>(read: () => T): T {
  let saved: T;
  try {
    saved = structuredClone(read());
  } catch (cause) {
    throw new TokenfoldError('invalid_message', 'The message could not be copied.', { cause });
  }
  parseMessage(saved);
  return saved;
}
