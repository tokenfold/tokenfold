interface Range {
  start: number;
  end: number;
}

interface ReadRange extends Range {
  path: string;
  version: string;
}

/** Offsets in the UTF-16 source, excluding line labels and truncation markers. */
export class ReadHistory {
  readonly #limit: number;
  #ranges: ReadRange[] = [];

  constructor(limit: number) {
    this.#limit = limit;
  }

  record(path: string, version: string, ranges: Range[]): void {
    this.#ranges = this.#ranges
      .filter((entry) => entry.path !== path || entry.version === version)
      .concat(ranges.map((range) => ({ path, version, ...range })))
      .slice(-this.#limit);
  }

  /** Checks matches in ascending source order, including ranges joined across reads. */
  coverage(path: string, version: string): (start: number, end: number) => boolean {
    const ranges = this.#ranges
      .filter((entry) => entry.path === path && entry.version === version)
      .sort((a, b) => a.start - b.start);
    let next = 0;
    let coveredEnd = 0;
    return (start, end) => {
      if (coveredEnd < start) coveredEnd = start;
      while (next < ranges.length && ranges[next]!.start <= coveredEnd) {
        coveredEnd = Math.max(coveredEnd, ranges[next++]!.end);
      }
      return end <= coveredEnd;
    };
  }
}

export function appendRange(ranges: Range[], start: number, end: number): void {
  if (start >= end) return;
  const previous = ranges.at(-1);
  if (previous?.end === start) previous.end = end;
  else ranges.push({ start, end });
}
