import type { Digest, Json } from '@tokenfold/util';

/** One test case. `input` is what the subject is asked; `checks` grade its trial. */
export interface EvalCase<I extends Json = string> {
  /** Unique within a suite. Comparisons pair cases by it. */
  readonly id: string;
  readonly input: I;
  readonly checks?: readonly Check[];
  readonly meta?: Readonly<Record<string, string>>;
}

/** A tool call made during a trial. */
export interface ToolCallRecord {
  readonly name: string;
  readonly args?: Json;
  /** The call's result was an error. */
  readonly error?: boolean;
  /** A gate or policy refused the call. */
  readonly denied?: boolean;
}

/** Tokens a trial used, as a provider reported them. Structurally `@tokenfold/ai`'s `Usage`. */
export interface UsageLike {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
}

/** What the subject did for one case. */
export interface Trial {
  /** The final answer, as text. */
  readonly output: string;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly usage?: UsageLike;
  readonly costUsd?: number;
  /** Wall-clock time the subject reported; the suite measures its own otherwise. */
  readonly ms?: number;
  /** How the run ended, such as `complete` or `limit`. */
  readonly end?: string;
  /**
   * What the run produced besides its messages (a file it wrote, a record it created), for
   * scorers that check effects rather than words. Not included in reports.
   */
  readonly artifacts?: Readonly<Record<string, Json>>;
}

/** Declarative checks a case can carry. */
export type Check =
  | {
      readonly type: 'equals' | 'contains' | 'not_contains';
      readonly text: string;
      readonly ignoreCase?: boolean;
    }
  | { readonly type: 'matches'; readonly pattern: string; readonly flags?: string }
  | { readonly type: 'tool_called' | 'tool_not_called' | 'tool_denied'; readonly tool: string }
  | { readonly type: 'max_tool_calls'; readonly count: number }
  | {
      readonly type: 'trajectory';
      readonly tools: readonly string[];
      readonly mode?: 'in_order' | 'exact';
      readonly ignore?: readonly string[];
    }
  | {
      readonly type: 'rubric';
      readonly rubric: string;
      readonly scale?: 'verdict' | 'score';
      /** Pass mark for `score`, from 0 to 1. Defaults to 0.7. */
      readonly threshold?: number;
    };

/** One grade of one trial. `score` is from 0 to 1. */
export interface Score {
  readonly name: string;
  readonly score: number;
  readonly passed: boolean;
  readonly graded: 'rule' | 'model';
  readonly detail?: string;
}

/** Grades a trial. A scorer should not throw; one that does is recorded as a failed score. */
export interface Scorer<I extends Json = string> {
  readonly name: string;
  score(evalCase: EvalCase<I>, trial: Trial, signal: AbortSignal): Promise<Score>;
}

/** Asks a model one question and returns its text. `ModelJudge` adapts any `@tokenfold/ai` model. */
export interface Judge {
  judge(request: {
    readonly system: string;
    readonly user: string;
    readonly signal: AbortSignal;
  }): Promise<string>;
}

/** The thing under test: an agent, a prompt, a pipeline. */
export interface Subject<I extends Json = string> {
  run(evalCase: EvalCase<I>, signal: AbortSignal): Promise<Trial>;
}

/** One trial's outcome. */
export interface TrialResult {
  readonly suite: string;
  readonly arm: string;
  readonly caseId: string;
  /** Which repeat, from 0. */
  readonly trial: number;
  readonly passed: boolean;
  /** Mean of the scores, from 0 to 1; 0 when the trial errored. */
  readonly score: number;
  readonly scores: readonly Score[];
  /** Set when the subject failed or timed out; the trial counts as failed. */
  readonly error?: string;
  readonly usage?: UsageLike;
  readonly costUsd?: number;
  readonly ms: number;
  readonly toolCalls: number;
}

/** A suite run over one arm. */
export interface SuiteReport {
  readonly schema: 'tokenfold.evals.report.v1';
  readonly suite: string;
  readonly arm: string;
  /** sha256 of the cases as canonical JSON, so reports of different cases are never compared. */
  readonly casesDigest: Digest;
  readonly cases: number;
  readonly trials: number;
  readonly passRate: number;
  /** Wilson 95% interval for the pass rate. */
  readonly ci95: readonly [number, number];
  readonly results: readonly TrialResult[];
}

export type Flag =
  | 'no-lift'
  | 'negative'
  | 'control-saturated'
  | 'treatment-saturated'
  | 'flaky'
  | 'incomplete';

export interface CaseComparison {
  readonly caseId: string;
  /** Pass rate of the case's trials in each arm; `null` when the arm has none. */
  readonly control: number | null;
  readonly treatment: number | null;
  /** treatment − control; `null` when the pair is incomplete. */
  readonly delta: number | null;
  readonly flags: readonly Flag[];
}

/** Two reports paired case by case. */
export interface Comparison {
  readonly control: string;
  readonly treatment: string;
  readonly cases: readonly CaseComparison[];
  /** Mean pass-rate delta over cases; `null` when any pair is incomplete or the cases differ. */
  readonly lift: number | null;
  /** Cases a majority of control trials passed and a majority of treatment trials failed. */
  readonly newlyFailing: readonly string[];
  /** Cases a majority of control trials failed and a majority of treatment trials passed. */
  readonly newlyPassing: readonly string[];
  /** Why the lift is withheld, when it is. */
  readonly blocked: readonly string[];
  readonly flags: readonly Flag[];
}
