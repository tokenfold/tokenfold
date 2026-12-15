import type { Message } from '@tokenfold/ai';
import { TokenfoldError } from '@tokenfold/util';
import { copyMessage } from './copy-message.ts';

/** The default for `maxRestoredMessages` when the store sets no capacity of its own. */
export const DEFAULT_MAX_RESTORED_MESSAGES = 100_000;

/**
 * Checks a transcript read from a `SessionStore`: an array of at most `maxMessages` messages,
 * each copied and validated. Throws `invalid_session`, `session_full` or `invalid_message`.
 */
export function restoreTranscript(
  saved: unknown,
  maxMessages: number,
  signal: AbortSignal,
): Message[] {
  signal.throwIfAborted();
  if (!Array.isArray(saved))
    throw new TokenfoldError(
      'invalid_session',
      'The session store must return an array of messages.',
    );
  const count = saved.length;
  if (!Number.isSafeInteger(count) || count < 0 || count > maxMessages)
    throw new TokenfoldError(
      'session_full',
      `The transcript exceeds the restoration limit of ${maxMessages} messages.`,
    );
  const messages: Message[] = [];
  for (let i = 0; i < count; i++) {
    messages.push(copyMessage(() => saved[i] as Message));
    signal.throwIfAborted();
  }
  return messages;
}
