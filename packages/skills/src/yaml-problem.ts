import { TokenfoldError } from '@tokenfold/util';

export class YamlProblem extends TokenfoldError {
  readonly line: number;

  constructor(code: string, message: string, line: number) {
    super(code, message);
    this.line = line;
  }
}
