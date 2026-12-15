import type { UserMessage } from '@tokenfold/ai';
import { requireInteger } from '@tokenfold/util';

/** Size limits for a prompt or steering message. */
export interface PromptLimits {
  /** Most characters of text in one message, across its text parts. */
  readonly maxChars: number;
  /** Most decoded bytes of images in one message, across its image parts. */
  readonly maxImageBytes: number;
}

export const DEFAULT_MAX_PROMPT_CHARS = 1_000_000;
export const DEFAULT_MAX_PROMPT_IMAGE_BYTES: number = 20 * 1024 * 1024;

/** Reads and validates the limits, applying the defaults. */
export function promptLimits(options: {
  readonly maxPromptChars?: number | undefined;
  readonly maxPromptImageBytes?: number | undefined;
}): PromptLimits {
  return {
    maxChars: requireInteger(options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS, 'maxPromptChars', {
      min: 1,
    }),
    maxImageBytes: requireInteger(
      options.maxPromptImageBytes ?? DEFAULT_MAX_PROMPT_IMAGE_BYTES,
      'maxPromptImageBytes',
      { min: 1 },
    ),
  };
}

/** Throws `RangeError` when a validated user message exceeds the limits. */
export function checkPromptSize(message: UserMessage, limits: PromptLimits): UserMessage {
  let chars = 0;
  let bytes = 0;
  for (const part of message.content) {
    if (part.type === 'text') chars += part.text.length;
    else if (part.type === 'image') {
      const padding = part.data.endsWith('==') ? 2 : part.data.endsWith('=') ? 1 : 0;
      bytes += Math.floor(((part.data.length - padding) * 3) / 4);
    }
  }
  if (chars > limits.maxChars)
    throw new RangeError(`A prompt may hold at most ${limits.maxChars} characters of text.`);
  if (bytes > limits.maxImageBytes)
    throw new RangeError(`A prompt may hold at most ${limits.maxImageBytes} bytes of images.`);
  return message;
}
