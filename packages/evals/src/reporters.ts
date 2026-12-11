import type { Comparison, SuiteReport } from './types.ts';

/** Renders a report or a comparison as text. */
export interface Reporter {
  render(value: SuiteReport | Comparison): string;
}

const pct = (n: number | null): string => (n === null ? '–' : `${(n * 100).toFixed(1)}%`);
const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\r\n|[\r\n]/g, ' ');

function isReport(value: SuiteReport | Comparison): value is SuiteReport {
  return (value as SuiteReport).schema === 'tokenfold.evals.report.v1';
}

/** A Markdown summary, for pull requests and chat. */
export class MarkdownReporter implements Reporter {
  render(value: SuiteReport | Comparison): string {
    return isReport(value) ? this.#report(value) : this.#comparison(value);
  }

  #report(r: SuiteReport): string {
    const lines = [
      `## ${cell(r.suite)} (${cell(r.arm)})`,
      '',
      `**${pct(r.passRate)}** passed (${r.results.filter((x) => x.passed).length} of ${r.trials} trials, ${r.cases} cases). 95% interval: ${pct(r.ci95[0])} to ${pct(r.ci95[1])}.`,
      '',
      '| Case | Passed | Trials | Notes |',
      '|---|---|---|---|',
    ];
    const byCase = new Map<string, { passed: number; trials: number; notes: Set<string> }>();
    for (const result of r.results) {
      const row = byCase.get(result.caseId) ?? { passed: 0, trials: 0, notes: new Set<string>() };
      row.trials++;
      if (result.passed) row.passed++;
      if (row.notes.size < 3) {
        if (result.error !== undefined) row.notes.add(`error: ${result.error}`);
        for (const s of result.scores) {
          if (row.notes.size === 3) break;
          if (!s.passed) row.notes.add(`${s.name}${s.detail ? `: ${s.detail}` : ''}`);
        }
      }
      byCase.set(result.caseId, row);
    }
    for (const [id, row] of byCase) {
      lines.push(
        `| ${cell(id)} | ${row.passed} | ${row.trials} | ${cell([...row.notes].join('; '))} |`,
      );
    }
    return `${lines.join('\n')}\n`;
  }

  #comparison(c: Comparison): string {
    const lines = [
      `## ${cell(c.treatment)} vs ${cell(c.control)}`,
      '',
      c.lift === null
        ? `**Lift withheld:** ${cell(c.blocked.slice(0, 3).join('; '))}.`
        : `**Lift: ${c.lift >= 0 ? '+' : ''}${(c.lift * 100).toFixed(1)} points.**`,
      ...(c.flags.length > 0 ? ['', `Flags: ${c.flags.join(', ')}.`] : []),
      ...(c.newlyFailing.length > 0
        ? ['', `Newly failing: ${c.newlyFailing.map(cell).join(', ')}.`]
        : []),
      ...(c.newlyPassing.length > 0
        ? ['', `Newly passing: ${c.newlyPassing.map(cell).join(', ')}.`]
        : []),
      '',
      `| Case | ${cell(c.control)} | ${cell(c.treatment)} | Delta | Flags |`,
      '|---|---|---|---|---|',
      ...c.cases.map(
        (x) =>
          `| ${cell(x.caseId)} | ${pct(x.control)} | ${pct(x.treatment)} | ${x.delta === null ? '–' : `${x.delta >= 0 ? '+' : ''}${(x.delta * 100).toFixed(1)}`} | ${x.flags.join(', ')} |`,
      ),
    ];
    return `${lines.join('\n')}\n`;
  }
}

/** Pretty-printed JSON, for storage and other tools. */
export class JsonReporter implements Reporter {
  render(value: SuiteReport | Comparison): string {
    return `${JSON.stringify(value, null, 2)}\n`;
  }
}
