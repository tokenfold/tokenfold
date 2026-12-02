import type { CaseComparison, Comparison, Flag, SuiteReport, TrialResult } from './types.ts';

interface CaseTally {
  passes: number;
  trials: number;
  errors: number;
}

function tally(results: readonly TrialResult[]): Map<string, CaseTally> {
  const byCase = new Map<string, CaseTally>();
  for (const r of results) {
    const t = byCase.get(r.caseId) ?? { passes: 0, trials: 0, errors: 0 };
    t.trials++;
    if (r.passed) t.passes++;
    if (r.error !== undefined) t.errors++;
    byCase.set(r.caseId, t);
  }
  return byCase;
}

const rate = (t: CaseTally | undefined): number | null =>
  t === undefined || t.trials === 0 ? null : t.passes / t.trials;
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
    const c = tally(control.results);
    const t = tally(treatment.results);
    const ids = [...new Set([...c.keys(), ...t.keys()])].sort();
    const cases: CaseComparison[] = [];
    const newlyFailing: string[] = [];
    const newlyPassing: string[] = [];
    let complete = 0;
    let sum = 0;
    let controlAll = true;
    let treatmentAll = true;
    for (const id of ids) {
      const ct = c.get(id);
      const tt = t.get(id);
      const cr = rate(ct);
      const tr = rate(tt);
      const flags: Flag[] = [];
      const incomplete =
        ct === undefined ||
        tt === undefined ||
        ct.trials !== tt.trials ||
        ct.errors > 0 ||
        tt.errors > 0;
      if (incomplete) {
        flags.push('incomplete');
        blocked.push(`case ${id} is incomplete`);
      }
      if (flaky(cr) || flaky(tr)) flags.push('flaky');
      const delta = incomplete || cr === null || tr === null ? null : tr - cr;
      if (delta !== null) {
        if (delta < 0) flags.push('negative');
        complete++;
        sum += delta;
        if (cr !== 1) controlAll = false;
        if (tr !== 1) treatmentAll = false;
      }
      if (cr !== null && tr !== null) {
        if (cr >= 0.5 && tr < 0.5) newlyFailing.push(id);
        if (cr < 0.5 && tr >= 0.5) newlyPassing.push(id);
      }
      cases.push({ caseId: id, control: cr, treatment: tr, delta, flags });
    }
    const lift = blocked.length > 0 || complete === 0 ? null : sum / complete;
    const flags = new Set<Flag>();
    if (blocked.length > 0) flags.add('incomplete');
    if (lift !== null && lift === 0) flags.add('no-lift');
    if (lift !== null && lift < 0) flags.add('negative');
    if (complete > 0 && controlAll) flags.add('control-saturated');
    if (complete > 0 && treatmentAll) flags.add('treatment-saturated');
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
