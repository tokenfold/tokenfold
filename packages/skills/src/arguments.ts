const ARGUMENT = /\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS\b|\$(\d+)\b/g;
const MAX_EXPANDED = 256 * 1024;
const MAX_ARGUMENT_TEXT = 32 * 1024;

/**
 * Splits arguments shell-style: whitespace separates; a quote opens quoting only at the start of an
 * argument and must be closed (otherwise it is literal); inside quotes, a backslash before the same
 * quote keeps it as text.
 */
export function splitArguments(text: string): string[] {
  const args: string[] = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index]!)) index++;
    if (index >= text.length) break;
    const quote = text[index];
    if (quote === '"' || quote === "'") {
      let value = '';
      let cursor = index + 1;
      let closed = false;
      while (cursor < text.length) {
        const char = text[cursor]!;
        if (char === '\\' && text[cursor + 1] === quote) {
          value += quote;
          cursor += 2;
          continue;
        }
        if (char === quote && (cursor + 1 >= text.length || /\s/.test(text[cursor + 1]!))) {
          closed = true;
          cursor++;
          break;
        }
        value += char;
        cursor++;
      }
      if (closed) {
        args.push(value);
        index = cursor;
        continue;
      }
    }
    let end = index;
    while (end < text.length && !/\s/.test(text[end]!)) end++;
    args.push(text.slice(index, end));
    index = end;
  }
  return args;
}

/**
 * Puts arguments where a skill's instructions ask: `$ARGUMENTS` is the whole text, `$ARGUMENTS[N]`
 * and `$N` the Nth argument from 0. Only `$ARGUMENTS` counts as asking (`$1` also appears in awk and
 * prices), so instructions without it get the arguments appended and never lose them. The result is
 * capped at 256 KiB, so repeated placeholders cannot expand without bound.
 */
export function withArguments(body: string, args: string): string {
  if (args.length > MAX_ARGUMENT_TEXT)
    throw new RangeError(`Skill arguments may be at most ${MAX_ARGUMENT_TEXT} characters.`);
  if (args === '') return body.replace(ARGUMENT, '').slice(0, MAX_EXPANDED);
  const parts = splitArguments(args);
  const source = /\$ARGUMENTS\b/.test(body) ? body : `${body}\n\nARGUMENTS: $ARGUMENTS`;
  let out = '';
  let last = 0;
  for (const match of source.matchAll(ARGUMENT)) {
    const index = match[1] ?? match[2];
    out +=
      source.slice(last, match.index) + (index === undefined ? args : (parts[Number(index)] ?? ''));
    last = match.index + match[0].length;
    if (out.length >= MAX_EXPANDED) return out.slice(0, MAX_EXPANDED);
  }
  return (out + source.slice(last)).slice(0, MAX_EXPANDED);
}
