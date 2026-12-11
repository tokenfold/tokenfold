import { clip, requireInteger } from '@tokenfold/util';
import type { AttributeValue } from './types.ts';

export interface RedactorOptions {
  /** More attribute keys to redact, matched whole and without regard to case. */
  readonly denyKeys?: readonly string[];
  /** Keep message content attributes (`gen_ai.input.messages` and the like). Defaults to false. */
  readonly content?: boolean;
  /** Characters kept per string value. Defaults to 4,096. */
  readonly maxChars?: number;
  /** Items kept per array value. Defaults to 128. */
  readonly maxArrayItems?: number;
}

/** What a redacted value is replaced with, so its presence stays visible. */
export const REDACTED = '[redacted]';

/** Final key segments (lowercase, without `_` and `-`) that always hold secrets. */
const SECRET_SEGMENTS: ReadonlySet<string> = new Set([
  'authorization',
  'cookie',
  'setcookie',
  'credential',
  'credentials',
  'proxyauthorization',
]);
/** Endings of a final key segment that hold secrets: `auth_token`, `client_secret`, `x-api-key`. */
const SECRET_ENDINGS = [
  'token',
  'secret',
  'password',
  'passwd',
  'apikey',
  'privatekey',
  'sessionid',
];
/** Attributes that carry conversation content, kept only when asked. */
const CONTENT_KEYS = [
  'gen_ai.input.messages',
  'gen_ai.output.messages',
  'gen_ai.system_instructions',
  'gen_ai.prompt',
  'gen_ai.completion',
  'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result',
];

/**
 * Cleans attribute values before they are stored. Values under secret-looking keys become
 * `[redacted]` (`authorization`, `cookie`, and keys ending in `token`, `secret`, `password` or
 * `api_key`; `gen_ai.usage.input_tokens` is not one of them). Content attributes are dropped unless
 * `content` is set. Strings are clipped and arrays shortened.
 */
export class Redactor {
  readonly content: boolean;
  readonly maxChars: number;
  readonly maxArrayItems: number;
  readonly #deny: ReadonlySet<string>;

  constructor(options: RedactorOptions = {}) {
    const { content = false } = options;
    if (typeof content !== 'boolean') throw new TypeError('content must be a boolean.');
    this.content = content;
    this.maxChars = requireInteger(options.maxChars ?? 4096, 'maxChars', { min: 16 });
    this.maxArrayItems = requireInteger(options.maxArrayItems ?? 128, 'maxArrayItems', { min: 1 });
    this.#deny = new Set((options.denyKeys ?? []).map((k) => k.toLowerCase()));
  }

  /** Whether values under `key` are secrets. */
  isSecret(key: string): boolean {
    const lower = key.toLowerCase();
    if (this.#deny.has(lower)) return true;
    const segment = (lower.split('.').at(-1) ?? lower).replace(/[_-]/g, '');
    return (
      SECRET_SEGMENTS.has(segment) || SECRET_ENDINGS.some((ending) => segment.endsWith(ending))
    );
  }

  /** Whether `key` carries conversation content. */
  isContent(key: string): boolean {
    return CONTENT_KEYS.some((prefix) => key === prefix || key.startsWith(`${prefix}.`));
  }

  /** The value to store for `key`, or `undefined` to drop it. */
  redact(key: string, value: AttributeValue | undefined): AttributeValue | undefined {
    if (value === undefined) return undefined;
    if (this.isContent(key) && !this.content) return undefined;
    if (this.isSecret(key)) return REDACTED;
    if (typeof value === 'string') return clip(value, this.maxChars);
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
    if (typeof value === 'boolean') return value;
    if (!Array.isArray(value)) return undefined;
    const items = value.slice(0, this.maxArrayItems);
    if (items.length === 0) return [];
    const kind = typeof items[0];
    if (kind !== 'number' && kind !== 'string' && kind !== 'boolean') return undefined;
    for (const item of items) {
      if (typeof item !== kind || (kind === 'number' && !Number.isFinite(item))) return undefined;
    }
    if (kind === 'string') return (items as string[]).map((item) => clip(item, this.maxChars));
    return items as AttributeValue;
  }
}
