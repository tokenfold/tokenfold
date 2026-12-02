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
  readonly #used = new Set<string>();
  readonly #isTaken: (name: string) => boolean;

  constructor(isTaken: (name: string) => boolean = () => false) {
    this.#isTaken = isTaken;
  }

  name(server: string, tool: string): string {
    const base = `${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, '_');
    let name = base;
    if (name.length > MAX_NAME || this.#taken(name)) {
      const hash = fnv(`${server}\0${tool}`);
      name = `${base.slice(0, MAX_NAME - hash.length - 1)}_${hash}`;
      for (let n = 2; this.#taken(name); n++) {
        const suffix = `_${hash}${n}`;
        name = `${base.slice(0, MAX_NAME - suffix.length)}${suffix}`;
      }
    }
    this.#used.add(name);
    return name;
  }

  #taken(name: string): boolean {
    return this.#used.has(name) || this.#isTaken(name);
  }
}
