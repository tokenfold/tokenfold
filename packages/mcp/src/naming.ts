import { requireInteger } from '@tokenfold/util';

const MAX_NAME = 64;

function fnv(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Names MCP tools for a model: `{server}__{tool}`, with characters outside `[A-Za-z0-9_-]` as `_`.
 * A name that is too long, or already taken, is shortened and given a hash of the original, so
 * every tool keeps a distinct, stable name. One namer per set of tools the model sees.
 */
export class ToolNamer {
  readonly #maxNames: number;
  readonly #used = new Set<string>();
  readonly #isTaken: (name: string) => boolean;

  constructor(isTaken: (name: string) => boolean = () => false, maxNames = 10_000) {
    this.#maxNames = requireInteger(maxNames, 'maxNames', { min: 1 });
    if (typeof isTaken !== 'function') throw new TypeError('isTaken must be a function.');
    this.#isTaken = isTaken;
  }

  name(server: string, tool: string): string {
    if (this.#used.size >= this.#maxNames) throw new RangeError('Tool name capacity reached.');
    const base = `${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_');
    let name = base;
    let hash: string | undefined;
    let attempt = 1;
    while (name.length > MAX_NAME || this.#used.has(name) || this.#isTaken(name)) {
      if (attempt > this.#maxNames) throw new RangeError('No available tool name.');
      hash ??= fnv(`${server}\0${tool}`);
      const suffix = `_${hash}${attempt === 1 ? '' : attempt}`;
      name = `${base.slice(0, MAX_NAME - suffix.length)}${suffix}`;
      attempt++;
    }
    this.#used.add(name);
    return name;
  }
}
