import { canonicalJson, type Digest, type Json, requireInteger, sha256 } from '@tokenfold/util';
import type { McpTool } from './types.ts';

/** Why a tool is withheld from the model. */
export type ApprovalDenial = 'disabled' | 'unapproved' | 'changed';

/**
 * Decides which MCP tools the model may see and call. Checked when tools are listed and again at
 * each call, so a tool disabled or changed after listing is refused. Fails closed: a check that
 * throws withholds the tool.
 */
export interface McpToolApproval {
  check(server: string, tool: McpTool, digest: Digest): true | { readonly denied: ApprovalDenial };
}

/** A stable digest of what a tool claims to be: its name, description, schemas and hints. */
export async function toolDigest(tool: McpTool): Promise<Digest> {
  return sha256(
    canonicalJson({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
      ...(tool.annotations === undefined
        ? {}
        : { annotations: tool.annotations as unknown as Json }),
    }),
  );
}

interface Entry {
  readonly digest: Digest | undefined;
  readonly enabled: boolean;
}

/**
 * Approvals kept in memory, per server and tool. Tools start unapproved. Approving records the
 * tool's digest; if the server later describes the tool differently (a new description could carry
 * new instructions), it is withheld as `changed` until approved again.
 */
export class ApprovalCatalog implements McpToolApproval {
  readonly maxEntries: number;
  readonly #entries = new Map<string, Entry>();

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = requireInteger(options.maxEntries ?? 10_000, 'maxEntries', { min: 1 });
  }

  /** Approves a tool as it is described now. */
  approve(server: string, tool: string, digest: Digest): void {
    this.#set(server, tool, { digest, enabled: true });
  }

  /** Withholds a tool whatever its description. */
  disable(server: string, tool: string): void {
    this.#set(server, tool, { digest: undefined, enabled: false });
  }

  /** Forgets a tool, so it is unapproved again. */
  forget(server: string, tool: string): void {
    this.#entries.delete(key(server, tool));
  }

  check(server: string, tool: McpTool, digest: Digest): true | { readonly denied: ApprovalDenial } {
    const entry = this.#entries.get(key(server, tool.name));
    if (entry === undefined) return { denied: 'unapproved' };
    if (!entry.enabled) return { denied: 'disabled' };
    if (entry.digest !== digest) return { denied: 'changed' };
    return true;
  }

  #set(server: string, tool: string, entry: Entry): void {
    const k = key(server, tool);
    this.#entries.delete(k);
    if (this.#entries.size >= this.maxEntries)
      throw new RangeError(`The catalog holds at most ${this.maxEntries} tools.`);
    this.#entries.set(k, entry);
  }
}

function key(server: string, tool: string): string {
  return JSON.stringify([server, tool]);
}
