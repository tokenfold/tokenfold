import type { CaseComparison, Comparison, Flag, SuiteReport } from './types.ts';

interface CaseTally {
  passes: number;
  trials: number;
  errors: number;
  valid: boolean;
  rounds: Set<number>;
}

function tally(report: SuiteReport): Map<string, CaseTally> {
  const byCase = new Map<string, CaseTally>();
  for (const r of report.results) {
    const t = byCase.get(r.caseId) ?? {
      passes: 0,
      trials: 0,
      errors: 0,
      valid: true,
      rounds: new Set<number>(),
    };
    t.trials++;
    t.rounds.add(r.trial);
    if (r.arm !== report.arm || r.suite !== report.suite || typeof r.passed !== 'boolean')
      t.valid = false;
    if (r.passed === true && r.error === undefined) t.passes++;
    if (r.error !== undefined) t.errors++;
    byCase.set(r.caseId, t);
  }
  return byCase;
}

function completeRepeats(t: CaseTally, expected: number): boolean {
  if (!t.valid || t.errors > 0 || t.trials !== expected || t.rounds.size !== t.trials) return false;
  for (const round of t.rounds) {
    if (!Number.isInteger(round) || round < 0 || round >= t.trials) return false;
  }
  return true;
}

const rate = (t: CaseTally | undefined): number | null =>
  t === undefined || !t.valid || t.trials === 0 ? null : t.passes / t.trials;
const flaky = (r: number | null): boolean => r !== null && r > 0 && r < 1;

/**
 * Pairs two reports case by case: A/B arms of one suite, or a baseline run against a candidate.
 * The headline lift is withheld (`null`) when the reports cover different cases, or any pair is
 * incomplete (a case missing from an arm, unequal trial counts, or a trial that errored), because
 * a partial comparison overstates what it shows.
 */
export class Comparator {
  compare(control: SuiteReport, treatment: SuiteReport): Comparison {
    const blocked: string[] = [];
    if (control.suite !== treatment.suite)
      blocked.push(`different suites: ${control.suite} and ${treatment.suite}`);
    if (control.casesDigest !== treatment.casesDigest)
      blocked.push('the reports ran different cases');
    const sameCases = blocked.length === 0;
    const c = tally(control);
    const t = tally(treatment);
    for (const [report, tallies] of [
      [control, c],
      [treatment, t],
    ] as const) {
      if (
        report.trials !== report.results.length ||
        report.cases !== tallies.size ||
        tallies.size === 0
      )
        blocked.push(`incomplete result counts for arm ${report.arm}`);
    }
    let expected = 0;
    for (const arm of [c, t])
      for (const entry of arm.values()) expected = Math.max(expected, entry.trials);
    const ids = [...new Set([...c.keys(), ...t.keys()])].sort();
    const cases: CaseComparison[] = [];
    const newlyFailing: string[] = [];
    const newlyPassing: string[] = [];
    let pairedTrials = 0;
    let passDifference = 0;
    let controlAll = true;
    let treatmentAll = true;
    for (const id of ids) {
      const ct = c.get(id);
      const tt = t.get(id);
      const cr = rate(ct);
      const tr = rate(tt);
      const flags: Flag[] = [];
      const incomplete =
        !sameCases ||
        ct === undefined ||
        tt === undefined ||
        ct.trials !== tt.trials ||
        !completeRepeats(ct, expected) ||
        !completeRepeats(tt, expected);
      if (incomplete) {
        flags.push('incomplete');
        blocked.push(`case ${id} is incomplete`);
      }
      if (flaky(cr) || flaky(tr)) flags.push('flaky');
      let delta: number | null = null;
      if (!incomplete && cr !== null && tr !== null) {
        const difference = tt.passes - ct.passes;
        delta = difference / ct.trials;
        passDifference += difference;
        pairedTrials += ct.trials;
        if (difference < 0) flags.push('negative');
        if (cr !== 1) controlAll = false;
        if (tr !== 1) treatmentAll = false;
        if (cr > 0.5 && tr < 0.5) newlyFailing.push(id);
        if (cr < 0.5 && tr > 0.5) newlyPassing.push(id);
      }
      cases.push({ caseId: id, control: cr, treatment: tr, delta, flags });
    }
    const lift = blocked.length > 0 || pairedTrials === 0 ? null : passDifference / pairedTrials;
    const flags = new Set<Flag>();
    if (blocked.length > 0) flags.add('incomplete');
    if (lift !== null && lift === 0) flags.add('no-lift');
    if (lift !== null && lift < 0) flags.add('negative');
    if (lift !== null && controlAll) flags.add('control-saturated');
    if (lift !== null && treatmentAll) flags.add('treatment-saturated');
    if (cases.some((x) => x.flags.includes('flaky'))) flags.add('flaky');
    return {
      control: control.arm,
      treatment: treatment.arm,
      cases,
      lift,
      newlyFailing,
      newlyPassing,
      blocked,
      flags: [...flags],
    };
  }
}
