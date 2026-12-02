const SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_PATH = 512;

/**
 * Why `path` cannot be a file inside a skill, or `undefined` when it can. Paths are relative and
 * `/`-separated; `..`, `.`, empty segments, backslashes, control characters and anything outside
 * letters, digits, `.`, `_` and `-` are refused, so no path can leave its skill.
 */
export function skillPathProblem(path: string): string | undefined {
  if (path === '') return 'is empty';
  if (path.length > MAX_PATH) return `is longer than ${MAX_PATH} characters`;
  if (path.startsWith('/')) return 'is absolute';
  if (path.includes('\\')) return 'uses a backslash';
  for (const segment of path.split('/')) {
    if (segment === '.' || segment === '..') return 'leaves its directory';
    if (!SEGMENT.test(segment)) return 'has an invalid segment';
  }
  return undefined;
}

/** `dir` without leading or trailing slashes; `''` is the root. Throws for an invalid directory. */
export function normalizeDir(dir: string): string {
  const trimmed = dir.replace(/^\/+|\/+$/g, '');
  if (trimmed === '') return '';
  const problem = skillPathProblem(trimmed);
  if (problem !== undefined)
    throw new TypeError(`Invalid skill directory ${JSON.stringify(dir)}: it ${problem}.`);
  return trimmed;
}

/** `dir` and `path` joined. */
export function joinPath(dir: string, path: string): string {
  return dir === '' ? path : `${dir}/${path}`;
}

/** The last segment of a directory. */
export function baseName(dir: string): string {
  return dir.slice(dir.lastIndexOf('/') + 1);
}
