import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UserConfig } from '@commitlint/types';

// Commit format: type(scope): summary. The scope is required and names a package under packages/,
// taken from its package.json name without the `@tokenfold/` prefix, so the list follows the
// workspace without edits here.
const PACKAGES = 'packages';

// Changes that belong to no single package.
const EXTRA_SCOPES = ['repo', 'ci', 'deps', 'release', 'docs', 'examples', 'scripts', 'claude'];

function packageScopes(): string[] {
  const scopes: string[] = [];
  for (const dir of readdirSync(PACKAGES, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    try {
      const { name } = JSON.parse(readFileSync(join(PACKAGES, dir.name, 'package.json'), 'utf8'));
      if (typeof name === 'string') scopes.push(name.replace(/^@tokenfold\//, ''));
    } catch {
      // Not a package (no package.json).
    }
  }
  return scopes;
}

const config: UserConfig = {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'scope-empty': [2, 'never'],
    'scope-enum': [2, 'always', [...packageScopes(), ...EXTRA_SCOPES].sort()],
  },
};

export default config;
