import type { BaseModelOptions } from '../base-model.ts';
import { type ChatCompletionsCompat, ChatCompletionsModel } from './chat-completions.ts';

export {
  type ChatCompletionsCompat,
  ChatCompletionsModel,
  type ChatCompletionsOptions,
  wireMessages,
} from './chat-completions.ts';

export interface OpenAIChatOptions extends BaseModelOptions {
  apiKey: string;
  /** Defaults to `https://api.openai.com/v1`. */
  baseUrl?: string;
  compat?: ChatCompletionsCompat;
}

/** OpenAI's own Chat Completions endpoint, with storage off and prompt-cache keys on. */
export class OpenAIChatModel extends ChatCompletionsModel {
  constructor(options: OpenAIChatOptions) {
    if (typeof options.apiKey !== 'string' || options.apiKey === '') {
      throw new TypeError('apiKey must be a non-empty string.');
    }
    super({
      ...options,
      provider: 'openai',
      baseUrl: options.baseUrl ?? 'https://api.openai.com/v1',
      compat: { disableStorage: true, promptCacheKey: true, ...options.compat },
    });
  }
}
