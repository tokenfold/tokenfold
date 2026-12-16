import { canonicalJson, type Json, requireInteger } from '@tokenfold/util';
export interface PromptSnapshot {
  readonly system?: string;
  readonly tools?: readonly unknown[];
  readonly messages: readonly unknown[];
  readonly cacheKey?: string;
  readonly cache?: false;
}

/** Compares request inputs. Provider serialization and cache retention are outside this check. */
export function preservesPromptPrefix(
  previous: PromptSnapshot,
  next: PromptSnapshot,
  options: { maxBytes?: number } = {},
): boolean {
  if (
    previous.cache === false ||
    next.cache === false ||
    previous.cacheKey !== next.cacheKey ||
    previous.system !== next.system ||
    previous.messages.length > next.messages.length
  )
    return false;
  const maxBytes = requireInteger(options.maxBytes ?? 16777216, 'maxBytes', { min: 1 });
  if (previous.messages.length > maxBytes) return false;
  const encode = (request: PromptSnapshot) =>
    canonicalJson(
      [request.tools ?? [], request.messages.slice(0, previous.messages.length)] as Json,
      { maxBytes },
    );
  return encode(previous) === encode(next);
}
