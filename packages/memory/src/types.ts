export type MemoryKind = 'knowledge' | 'entity' | 'workflow';
export interface MemoryInput {
  readonly id: string;
  readonly kind: MemoryKind;
  readonly text: string;
}
export interface MemoryRecord extends MemoryInput {
  readonly expiresAt: number;
  readonly feedback: number;
}
export interface MemoryQuery {
  readonly text: string;
  readonly kind?: MemoryKind;
  readonly limit?: number;
  readonly minScore?: number;
}
export interface MemoryWriter {
  put(scope: string, value: MemoryInput, signal: AbortSignal, ttlMs?: number): Promise<void>;
}
export interface MemoryRetriever {
  search(scope: string, query: MemoryQuery, signal: AbortSignal): Promise<readonly MemoryRecord[]>;
}
export interface MemoryFeedback {
  rate(scope: string, id: string, useful: boolean, signal: AbortSignal): Promise<boolean>;
}
export interface MemoryStore extends MemoryWriter, MemoryRetriever, MemoryFeedback {
  get(scope: string, id: string, signal: AbortSignal): Promise<MemoryRecord | undefined>;
  forget(scope: string, id: string, signal: AbortSignal): Promise<boolean>;
}
export interface MemoryPolicy {
  allow(
    scope: string,
    operation: 'read' | 'write' | 'forget' | 'rate',
    signal: AbortSignal,
  ): Promise<boolean>;
}
