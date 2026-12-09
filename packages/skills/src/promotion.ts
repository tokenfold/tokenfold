import { type Digest, isDigest, isJsonObject } from '@tokenfold/util';

/**
 * The fields of an `@tokenfold/evals` suite report (`tokenfold.evals.report.v1`) that promotion
 * reads. Matched structurally; this package does not depend on evals.
 */
export interface PromotionReport {
  readonly schema: 'tokenfold.evals.report.v1';
  readonly suite: string;
  /** Must be the digest of the skill version the suite ran. */
  readonly arm: string;
  readonly casesDigest: string;
  readonly trials: number;
  readonly passRate: number;
  readonly ci95: readonly [number, number];
}

/** A skill version and the eval report for it. The report is checked, so any value is accepted. */
export interface PromotionEvidence {
  readonly digest: Digest;
  readonly report: unknown;
}

export interface PromotionPolicy {
  /** Fewest trials the candidate's report must have. Defaults to 20. */
  readonly minTrials?: number;
  /** Lowest acceptable lower bound of the candidate's 95% interval, 0 to 1. Defaults to 0.8. */
  readonly minLowerBound?: number;
  /** How far the candidate's pass rate may fall below the current one's, 0 to 1. Defaults to 0. */
  readonly maxRegression?: number;
}

export interface PromotionReason {
  readonly code:
    | 'invalid_report'
    | 'wrong_version'
    | 'same_version'
    | 'too_few_trials'
    | 'below_threshold'
    | 'different_cases'
    | 'regression';
  readonly message: string;
}

export type PromotionDecision =
  | { readonly promote: true; readonly digest: Digest }
  | { readonly promote: false; readonly reasons: readonly PromotionReason[] };

/**
 * Decides from eval results whether a candidate skill version may replace the current one. Run the
 * suite with the skill's digest as its arm (`suite.run(subject, { arm: skill.digest })`), so a
 * report cannot vouch for another version. The candidate needs enough trials and a high enough
 * lower confidence bound; when there is a current version, both reports must come from the same
 * suite and cases, and the candidate must not regress. Fails closed: a malformed report refuses.
 */
export class SkillPromotion {
  readonly minTrials: number;
  readonly minLowerBound: number;
  readonly maxRegression: number;

  constructor(policy: PromotionPolicy = {}) {
    this.minTrials = policy.minTrials ?? 20;
    this.minLowerBound = policy.minLowerBound ?? 0.8;
    this.maxRegression = policy.maxRegression ?? 0;
    if (!Number.isSafeInteger(this.minTrials) || this.minTrials < 1)
      throw new RangeError('minTrials must be a positive integer.');
    for (const key of ['minLowerBound', 'maxRegression'] as const) {
      if (!isRate(this[key])) throw new RangeError(`${key} must be between 0 and 1.`);
    }
  }

  decide(candidate: PromotionEvidence, current?: PromotionEvidence): PromotionDecision {
    const reasons: PromotionReason[] = [];
    const refuse = (code: PromotionReason['code'], message: string): void => {
      reasons.push({ code, message });
    };
    const next = readReport(candidate, 'candidate', refuse);
    const base = current === undefined ? undefined : readReport(current, 'current', refuse);
    if (next === undefined || (current !== undefined && base === undefined))
      return { promote: false, reasons };
    if (base !== undefined && base.arm === next.arm)
      refuse('same_version', 'The candidate is the current version.');
    if (next.trials < this.minTrials)
      refuse(
        'too_few_trials',
        `The candidate ran ${next.trials} trials; ${this.minTrials} are needed.`,
      );
    if (next.ci95[0] < this.minLowerBound)
      refuse(
        'below_threshold',
        `The candidate's lower 95% bound is ${next.ci95[0]}; at least ${this.minLowerBound} is needed.`,
      );
    if (base !== undefined) {
      if (base.suite !== next.suite || base.casesDigest !== next.casesDigest)
        refuse('different_cases', 'The reports come from different suites or cases.');
      else if (next.passRate < base.passRate - this.maxRegression)
        refuse(
          'regression',
          `The candidate passes ${next.passRate}, below the current ${base.passRate}.`,
        );
    }
    return reasons.length === 0 ? { promote: true, digest: next.arm } : { promote: false, reasons };
  }
}

function isRate(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

/** The report, when it is well formed and names the evidence's digest as its arm. */
function readReport(
  evidence: PromotionEvidence,
  label: string,
  refuse: (code: PromotionReason['code'], message: string) => void,
): (PromotionReport & { arm: Digest }) | undefined {
  const invalid = (): undefined => {
    refuse('invalid_report', `The ${label} report is not a valid eval report.`);
    return undefined;
  };
  try {
    const digest = evidence?.digest;
    const r = evidence?.report;
    if (!isDigest(digest) || !isJsonObject(r)) return invalid();
    const { schema, suite, arm, casesDigest, trials, passRate, ci95 } = r;
    if (!Array.isArray(ci95) || ci95.length !== 2) return invalid();
    const lower = ci95[0];
    const upper = ci95[1];
    if (
      schema !== 'tokenfold.evals.report.v1' ||
      typeof suite !== 'string' ||
      suite.length === 0 ||
      suite.length > 200 ||
      typeof arm !== 'string' ||
      !isDigest(casesDigest) ||
      typeof trials !== 'number' ||
      !Number.isSafeInteger(trials) ||
      trials < 0 ||
      !isRate(passRate) ||
      !isRate(lower) ||
      !isRate(upper) ||
      lower > upper ||
      lower > passRate + Number.EPSILON ||
      upper < passRate - Number.EPSILON
    )
      return invalid();
    if (arm !== digest) {
      refuse('wrong_version', `The ${label} report is for a different version.`);
      return undefined;
    }
    return { schema, suite, arm: digest, casesDigest, trials, passRate, ci95: [lower, upper] };
  } catch {
    return invalid();
  }
}
