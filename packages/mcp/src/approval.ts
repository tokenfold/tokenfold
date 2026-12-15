import {
  canonicalJson,
  type Digest,
  type Json,
  requireInteger,
  sha256,
  TokenfoldError,
} from '@tokenfold/util';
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

/** A stable digest of what a tool claims to be: its name, title, description, schemas and hints. */
export function toolDigest(tool: McpTool): Promise<Digest>;
export function toolDigest(tool: McpTool, signal?: AbortSignal): Promise<Digest>;
export async function toolDigest(
  tool: McpTool,
  signalOrIndex?: AbortSignal | number,
): Promise<Digest> {
  // Array.map passes the index when this function is used as a unary callback.
  const signal = typeof signalOrIndex === 'number' ? undefined : signalOrIndex;
  signal?.throwIfAborted();
  const fields: Record<string, Json> = {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema,
  };
  for (const key of ['title', 'outputSchema', 'annotations'] as const) {
    const value = tool[key];
    if (value !== undefined) fields[key] = value as Json;
  }
  return sha256(canonicalJson(fields), signal);
}

/**
 * Approvals kept in memory, per server and tool. Tools start unapproved. Approving records the
 * tool's digest; if the server later describes the tool differently (a new description could carry
 * new instructions), it is withheld as `changed` until approved again.
 */
export class ApprovalCatalog implements McpToolApproval {
  readonly maxEntries: number;
  readonly #entries = new Map<string, Digest | null>();

  #closed = false;

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = requireInteger(options.maxEntries ?? 10_000, 'maxEntries', { min: 1 });
  }

  /** Approves a tool as it is described now. */
  approve(server: string, tool: string, digest: Digest): void {
    this.#set(server, tool, digest);
  }

  /** Withholds a tool whatever its description. */
  disable(server: string, tool: string): void {
    this.#set(server, tool, null);
  }

  /** Forgets a tool, so it is unapproved again. */
  forget(server: string, tool: string): void {
    this.#requireOpen();
    this.#entries.delete(key(server, tool));
  }

  check(server: string, tool: McpTool, digest: Digest): true | { readonly denied: ApprovalDenial } {
    if (this.#closed) return { denied: 'disabled' };
    const entry = this.#entries.get(key(server, tool.name));
    if (entry === undefined) return { denied: 'unapproved' };
    if (entry === null) return { denied: 'disabled' };
    if (entry !== digest) return { denied: 'changed' };
    return true;
  }

  close(): void {
    this.#closed = true;
    this.#entries.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  #requireOpen(): void {
    if (this.#closed) throw new TokenfoldError('closed', 'The approval catalog is closed.');
  }

  #set(server: string, tool: string, digest: Digest | null): void {
    this.#requireOpen();
    const k = key(server, tool);
    if (!this.#entries.has(k) && this.#entries.size >= this.maxEntries)
      throw new RangeError(`The catalog holds at most ${this.maxEntries} tools.`);
    this.#entries.set(k, digest);
  }
}

function key(server: string, tool: string): string {
  return JSON.stringify([server, tool]);
}
