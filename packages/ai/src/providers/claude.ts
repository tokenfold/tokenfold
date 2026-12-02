// Claude's thinking settings by model family, shared by the Anthropic and Bedrock providers.
//
// Current Claude models think adaptively, with an effort level, and leave the thinking text out
// unless asked to summarize it. What "off" means differs by family: some cannot stop thinking, one
// stops between tool calls, the rest take `disabled`. Earlier models think with a token budget,
// and Claude 3 before 3.7 does not think at all.

import type { JsonObject } from '@tokenfold/util';
import type { ReasoningLevel } from '../types.ts';

interface Version {
  readonly family: string;
  readonly major: number;
  readonly minor: number;
}

/** The family and version in a Claude model id (`claude-opus-5-5`, `anthropic.claude-sonnet-4-5-…`). */
function version(model: string): Version | undefined {
  const match = /(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d)(?!\d))?/i.exec(model);
  if (!match) return undefined;
  return {
    family: match[1]!.toLowerCase(),
    major: Number(match[2]),
    minor: match[3] === undefined ? 0 : Number(match[3]),
  };
}

/** Whether `model` names a Claude model (an Anthropic id, a Bedrock id, profile or ARN). */
export function isClaude(model: string): boolean {
  return /claude/i.test(model);
}

/** Claude 4.6 and later: adaptive thinking with an effort level, never `budget_tokens`. */
export function isAdaptiveClaude(model: string): boolean {
  return /(opus|sonnet)-4-[6-9]|(opus|sonnet|haiku|fable|mythos)-[5-9]/i.test(model);
}

/** Claude models before adaptive thinking: `budget` (3.7, 4.0 to 4.5), `none` (older), else undefined. */
export function legacyClaude(model: string): 'budget' | 'none' | undefined {
  if (isAdaptiveClaude(model)) return undefined;
  if (
    /claude-3-7-|claude-(?:opus|sonnet|haiku)-4(?![0-9])|claude-(?:opus|sonnet|haiku)-4-[0-5]/i.test(
      model,
    )
  ) {
    return 'budget';
  }
  return /claude-(?:3-|2|instant)/i.test(model) ? 'none' : undefined;
}

const SUMMARIZED = { type: 'adaptive', display: 'summarized' } as const;

function offThinking(model: string): JsonObject {
  const v = version(model);
  if (v === undefined) return { ...SUMMARIZED };
  const at = v.major + v.minor / 10;
  if (v.family === 'sonnet' && at === 5.5) return { type: 'between_tools' };
  if (
    (v.family === 'haiku' && at === 5.5) ||
    ((v.family === 'opus' || v.family === 'sonnet') && at >= 4.6 && at <= 5)
  ) {
    return { type: 'disabled' };
  }
  // Models that cannot stop thinking, and any model newer than this table, summarize instead.
  return { ...SUMMARIZED };
}

/** `xhigh` came with Opus 4.7; the 4.6 models get the next level they have. */
function effort(model: string, level: Exclude<ReasoningLevel, 'off'>): string {
  if (level !== 'xhigh') return level;
  const v = version(model);
  return v !== undefined && v.major === 4 && v.minor === 6 ? 'max' : level;
}

const BUDGETS: Readonly<Record<Exclude<ReasoningLevel, 'off'>, number>> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 16384,
  max: 16384,
};

/**
 * The request fields that set Claude's thinking for a reasoning level. Without a level, adaptive
 * models are asked to summarize the thinking they do by default, so it is readable.
 */
export function claudeThinking(
  model: string,
  level: ReasoningLevel | undefined,
  maxTokens: number,
): JsonObject {
  if (level === undefined) return isAdaptiveClaude(model) ? { thinking: { ...SUMMARIZED } } : {};
  const legacy = legacyClaude(model);
  if (legacy !== undefined) {
    if (legacy === 'none' || level === 'off') return {};
    // The budget must leave room to answer and be at least 1024.
    const budget = Math.min(BUDGETS[level], maxTokens - 1024);
    return budget >= 1024 ? { thinking: { type: 'enabled', budget_tokens: budget } } : {};
  }
  if (level === 'off') return { thinking: offThinking(model), output_config: { effort: 'low' } };
  return { thinking: { ...SUMMARIZED }, output_config: { effort: effort(model, level) } };
}
