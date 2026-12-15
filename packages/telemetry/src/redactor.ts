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

/** `value` without its query string and fragment. */
function withoutQuery(value: string): string {
  const end = value.search(/[?#]/);
  return end < 0 ? value : value.slice(0, end);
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
  'dsn',
]);
/** Endings of a final key segment that hold secrets: `auth_token`, `client_secret`, `x-api-key`. */
const SECRET_ENDINGS = [
  'token',
  'secret',
  'password',
  'passwd',
  'apikey',
  'privatekey',
  'secretkey',
  'accesskey',
  'signingkey',
  'sessionid',
  'connectionstring',
  'dsn',
  'auth',
];
/** Attributes holding a URL or request target: query strings and fragments are removed. */
const URL_KEYS: ReadonlySet<string> = new Set([
  'url.full',
  'url.original',
  'http.url',
  'http.target',
]);
/** Attributes that are only a query string or fragment, redacted whole. */
const QUERY_KEYS: ReadonlySet<string> = new Set(['url.query', 'url.fragment']);
/** `scheme://user:password@` in a URL anywhere in a value. */
const USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi;
/** An HTTP authorization credential: `Bearer …` or `Basic …`. */
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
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
 * `[redacted]` (`authorization`, `cookie`, `dsn`, and keys ending in `token`, `secret`,
 * `password`, `api_key`, `secret_key`, `access_key`, `signing_key`, `connection_string` or
 * `auth`; `gen_ai.usage.input_tokens` is not one of them). URL attributes (`url.full`,
 * `http.url`, `http.target`) lose their query string and fragment, `url.query` is redacted, and
 * every string loses URL credentials (`user:pass@`) and `Bearer` or `Basic` credentials. Content
 * attributes are dropped unless `content` is set. Strings are clipped and arrays shortened.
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
    if (this.isSecret(key) || QUERY_KEYS.has(key.toLowerCase())) return REDACTED;
    if (typeof value === 'string') {
      const text = URL_KEYS.has(key.toLowerCase()) ? withoutQuery(value) : value;
      return this.redactText(text);
    }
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
    if (kind === 'string') return (items as string[]).map((item) => this.redactText(item));
    return items as AttributeValue;
  }

  /**
   * Free text with URL credentials and `Bearer`/`Basic` credentials replaced, clipped to
   * `max` (default `maxChars`). Used for attribute strings, event names and status messages.
   */
  redactText(value: string, max: number = this.maxChars): string {
    const scrubbed = value
      .replace(USERINFO, '$1')
      .replace(AUTH_SCHEME, (_match, scheme: string) => `${scheme} ${REDACTED}`);
    return clip(scrubbed, max);
  }
}
