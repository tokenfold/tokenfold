/**
 * A compiled `pattern` that refuses input longer than `maxInputLength` code units instead of
 * running the regular expression on it, so even a slow pattern has a bounded cost.
 */
export class BoundedPattern {
  readonly source: string;
  readonly maxInputLength: number;
  readonly #re: RegExp;

  constructor(re: RegExp, maxInputLength: number) {
    this.source = re.source;
    this.maxInputLength = maxInputLength;
    this.#re = re;
  }

  /** Whether `input` is short enough to test. */
  fits(input: string): boolean {
    return input.length <= this.maxInputLength;
  }

  /** Whether `input` fits and matches. */
  test(input: string): boolean {
    return input.length <= this.maxInputLength && this.#re.test(input);
  }
}
