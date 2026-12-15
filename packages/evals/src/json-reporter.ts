import type { Reporter } from './reporters.ts';
import type { Comparison, SuiteReport } from './types.ts';

/** Pretty-printed JSON, for storage and other tools. */
export class JsonReporter implements Reporter {
  render(value: SuiteReport | Comparison): string {
    return `${JSON.stringify(value, null, 2)}\n`;
  }
}
