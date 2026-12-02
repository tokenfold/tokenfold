import { requireInteger, requireOneOf } from '@tokenfold/util';
import type { BaseModelOptions } from '../base-model.ts';
import type { ModelRequest } from '../types.ts';
import { type ChatCompletionsCompat, ChatCompletionsModel } from './chat-completions.ts';

/** Per-request AI Gateway behavior, sent as `cf-aig-*` headers. */
export interface AiGatewayOptions {
  /** The gateway to route through. Without one, the account's default gateway is used. */
  id?: string;
  /** Cache time-to-live in seconds (`cf-aig-cache-ttl`). */
  cacheTtl?: number;
  /** Bypass the cache (`cf-aig-skip-cache`). */
  skipCache?: boolean;
  /** A custom cache key (`cf-aig-cache-key`). Requests with the same key share a cached reply. */
  cacheKey?: string;
  /** Turn logging on or off for these requests (`cf-aig-collect-log`). */
  collectLog?: boolean;
  /** Custom metadata attached to the gateway log (`cf-aig-metadata`), for analytics and spend limits. */
  metadata?: Readonly<Record<string, string | number | boolean>>;
  /** Gateway-side request timeout in milliseconds (`cf-aig-request-timeout`). */
  requestTimeoutMs?: number;
  /** Gateway-side attempts, at most 5 (`cf-aig-max-attempts`). */
  maxAttempts?: number;
  /** Gateway-side delay between attempts in milliseconds, at most 60,000 (`cf-aig-retry-delay`). */
  retryDelayMs?: number;
  /** Gateway-side backoff (`cf-aig-backoff`). */
  backoff?: 'constant' | 'linear' | 'exponential';
}

export interface CloudflareAiOptions extends BaseModelOptions {
  /** The Cloudflare account id (32 hexadecimal characters). */
  accountId: string;
  /** A Cloudflare API token with Workers AI or AI Gateway permission. Sent as `Authorization: Bearer`. */
  apiToken: string;
  /** AI Gateway options. All requests go through AI Gateway; these tune it. */
  gateway?: AiGatewayOptions;
  /**
   * Send the request's `cacheKey` as `x-session-affinity`, which routes a conversation to the same
   * Workers AI instance so its prompt cache is reused. Defaults to true.
   */
  sessionAffinity?: boolean;
  /** Overrides the derived Chat Completions differences. */
  compat?: ChatCompletionsCompat;
  /** Overrides the API root. Defaults to `https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1`. */
  baseUrl?: string;
}

const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/**
 * A model on Cloudflare's AI REST API (`/ai/v1/chat/completions`), the one endpoint for Workers AI
 * models and every model AI Gateway routes to.
 *
 * - Workers AI: `model: '@cf/moonshotai/kimi-k2.6'`.
 * - Through AI Gateway: `model: 'anthropic/claude-sonnet-4-5'`, `openai/gpt-5-mini`,
 *   `google-ai-studio/gemini-2.5-flash`, or a dynamic route, `dynamic/support`.
 *
 * Third-party models are billed through Unified Billing or the provider keys stored on the gateway,
 * so the Cloudflare API token is the only credential. Built on `fetch`, it runs on every runtime.
 */
export class CloudflareAiModel extends ChatCompletionsModel {
  readonly accountId: string;
  readonly #gatewayHeaders: Readonly<Record<string, string>>;
  readonly #sessionAffinity: boolean;

  constructor(options: CloudflareAiOptions) {
    if (typeof options.accountId !== 'string' || !ACCOUNT_ID.test(options.accountId)) {
      throw new TypeError('accountId must be a Cloudflare account id (32 hexadecimal characters).');
    }
    if (typeof options.apiToken !== 'string' || options.apiToken.trim() === '') {
      throw new TypeError('apiToken must be a non-empty string.');
    }
    const workersAi = typeof options.model === 'string' && options.model.startsWith('@cf/');
    super({
      ...options,
      provider: 'cloudflare',
      baseUrl:
        options.baseUrl ??
        `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/ai/v1`,
      apiKey: options.apiToken,
      compat: {
        // Workers AI models take the older `max_tokens` and their own reasoning switches.
        maxTokensField: workersAi ? 'max_tokens' : 'max_completion_tokens',
        reasoningEffort: !workersAi,
        ...options.compat,
      },
    });
    this.accountId = options.accountId;
    this.#gatewayHeaders = gatewayHeaders(options.gateway ?? {});
    this.#sessionAffinity = options.sessionAffinity ?? true;
  }

  protected override headers(request: ModelRequest): Headers {
    const headers = super.headers(request);
    for (const [name, value] of Object.entries(this.#gatewayHeaders)) headers.set(name, value);
    if (this.#sessionAffinity && request.cacheKey && request.cache !== false) {
      headers.set('x-session-affinity', request.cacheKey.slice(0, 128));
    }
    return headers;
  }
}

/** The `cf-aig-*` headers for gateway options, validated. */
export function gatewayHeaders(options: AiGatewayOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options.id !== undefined) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(options.id)) {
      throw new TypeError('gateway.id must be 1-64 letters, digits, hyphens or underscores.');
    }
    headers['cf-aig-gateway-id'] = options.id;
  }
  if (options.cacheTtl !== undefined) {
    headers['cf-aig-cache-ttl'] = String(requireInteger(options.cacheTtl, 'gateway.cacheTtl'));
  }
  if (options.skipCache !== undefined) headers['cf-aig-skip-cache'] = String(options.skipCache);
  if (options.cacheKey !== undefined) {
    if (options.cacheKey === '' || /[\r\n]/.test(options.cacheKey)) {
      throw new TypeError('gateway.cacheKey must be a non-empty single-line string.');
    }
    headers['cf-aig-cache-key'] = options.cacheKey;
  }
  if (options.collectLog !== undefined) headers['cf-aig-collect-log'] = String(options.collectLog);
  if (options.metadata !== undefined) {
    for (const [key, value] of Object.entries(options.metadata)) {
      if (!['string', 'number', 'boolean'].includes(typeof value)) {
        throw new TypeError(`gateway.metadata.${key} must be a string, number or boolean.`);
      }
    }
    headers['cf-aig-metadata'] = JSON.stringify(options.metadata);
  }
  if (options.requestTimeoutMs !== undefined) {
    headers['cf-aig-request-timeout'] = String(
      requireInteger(options.requestTimeoutMs, 'gateway.requestTimeoutMs', { min: 1 }),
    );
  }
  if (options.maxAttempts !== undefined) {
    headers['cf-aig-max-attempts'] = String(
      requireInteger(options.maxAttempts, 'gateway.maxAttempts', { min: 1, max: 5 }),
    );
  }
  if (options.retryDelayMs !== undefined) {
    headers['cf-aig-retry-delay'] = String(
      requireInteger(options.retryDelayMs, 'gateway.retryDelayMs', { max: 60_000 }),
    );
  }
  if (options.backoff !== undefined) {
    headers['cf-aig-backoff'] = requireOneOf(options.backoff, 'gateway.backoff', [
      'constant',
      'linear',
      'exponential',
    ]);
  }
  return headers;
}
