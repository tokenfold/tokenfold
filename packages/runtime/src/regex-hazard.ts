/**
 * Why a regular expression could take exponential time on a short line, or `undefined` when it has
 * neither hazard this checks for: a backreference (`\1`, `\k<name>`), or a nested quantifier (a
 * group that holds a quantifier and is itself repeated by `*`, `+` or `{n,}`/`{n,m}` with m > 1).
 * Overlapping alternatives inside a repeated group, such as `(a|ab)*`, are not detected.
 */
export function regexHazard(pattern: string): 'backreference' | 'nested quantifier' | undefined {
  // Per open group: whether it holds a quantifier.
  const groups: boolean[] = [];
  let closedQuantified = false;
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i]!;
    const afterGroup = closedQuantified;
    closedQuantified = false;
    if (char === '\\') {
      const next = pattern[i + 1] ?? '';
      if (/[1-9]/.test(next) || (next === 'k' && pattern[i + 2] === '<')) return 'backreference';
      // `\p{…}` and `\u{…}` carry braces that are not quantifiers.
      if ((next === 'p' || next === 'P' || next === 'u') && pattern[i + 2] === '{') {
        const end = pattern.indexOf('}', i + 3);
        i = end < 0 ? pattern.length : end + 1;
      } else i += 2;
      continue;
    }
    if (char === '[') {
      for (i++; i < pattern.length && pattern[i] !== ']'; i++) if (pattern[i] === '\\') i++;
      i++;
      continue;
    }
    if (char === '(') {
      groups.push(false);
      i++;
      if (pattern[i] === '?') {
        const kind = pattern[i + 1];
        if (kind === '<' && pattern[i + 2] !== '=' && pattern[i + 2] !== '!') {
          const end = pattern.indexOf('>', i);
          i = end < 0 ? pattern.length : end + 1;
        } else i += kind === '<' ? 3 : 2;
      }
      continue;
    }
    if (char === ')') {
      const quantified = groups.pop() ?? false;
      if (quantified && groups.length > 0) groups[groups.length - 1] = true;
      closedQuantified = quantified;
      i++;
      continue;
    }
    const brace = char === '{' ? /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i, i + 40)) : null;
    if (char === '*' || char === '+' || char === '?' || brace !== null) {
      const max = brace === null ? undefined : brace[2] === undefined ? brace[1] : brace[3];
      const repeats =
        char === '*' || char === '+' || (brace !== null && (max === '' || Number(max) > 1));
      if (afterGroup && repeats) return 'nested quantifier';
      if (groups.length > 0) groups[groups.length - 1] = true;
      i += brace === null ? 1 : brace[0].length;
      if (pattern[i] === '?') i++;
      continue;
    }
    i++;
  }
  return undefined;
}
