import type { Json, JsonObject } from '@tokenfold/util';

/** Protocol revisions this client speaks, newest first. */
export const PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
]);

/** Revisions with a per-request envelope and no session (`server/discover` instead of `initialize`). */
export const MODERN_VERSIONS: readonly string[] = Object.freeze(['2026-07-28']);

/** Revisions with the `initialize` handshake and an optional session. */
export const LEGACY_VERSIONS: readonly string[] = Object.freeze(['2025-11-25', '2025-06-18']);

/** Envelope `_meta` keys of the modern revision. */
export const META_KEYS: {
  readonly protocolVersion: string;
  readonly clientInfo: string;
  readonly clientCapabilities: string;
  readonly serverInfo: string;
} = Object.freeze({
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
});

export type RequestId = string | number;

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: RequestId;
  readonly method: string;
  readonly params?: JsonObject;
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: JsonObject;
}

export interface JsonRpcResult {
  readonly jsonrpc: '2.0';
  readonly id: RequestId;
  readonly result: JsonObject;
}

export interface JsonRpcError {
  readonly jsonrpc: '2.0';
  readonly id: RequestId | null;
  readonly error: { readonly code: number; readonly message: string; readonly data?: Json };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResult | JsonRpcError;

/** Hints a server gives about a tool. Claims, not guarantees: trust them only for servers you trust. */
export interface ToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

/** A tool as an MCP server lists it. */
export interface McpTool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: JsonObject;
  readonly outputSchema?: JsonObject;
  readonly annotations?: ToolAnnotations;
}

/** One block of a tool result. Unknown block types are kept as they came. */
export type McpContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'audio'; readonly data: string; readonly mimeType: string }
  | { readonly type: 'resource'; readonly resource: JsonObject }
  | { readonly type: 'resource_link'; readonly uri: string; readonly name?: string }
  | { readonly type: string; readonly [key: string]: Json | undefined };

export interface CallToolResult {
  readonly content: readonly McpContent[];
  readonly structuredContent?: JsonObject;
  readonly isError?: boolean;
}

/** What a connection established. */
export interface ServerHello {
  readonly protocolVersion: string;
  /** `modern`: per-request envelope, no session. `legacy`: `initialize` handshake. */
  readonly era: 'modern' | 'legacy';
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly capabilities: JsonObject;
  readonly instructions?: string;
}

export interface ClientInfo {
  readonly name: string;
  readonly version: string;
}

/** A resource as an MCP server lists it. */
export interface McpResource {
  readonly uri: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
  /** Size in bytes, as the server reports it. */
  readonly size?: number;
}

/** A parameterized resource (an RFC 6570 URI template) as an MCP server lists it. */
export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

/** One part of a read resource: text, or binary data in base64. */
export type McpResourceContents =
  | {
      readonly type: 'text';
      readonly uri: string;
      readonly mimeType?: string;
      readonly text: string;
    }
  | {
      readonly type: 'blob';
      readonly uri: string;
      readonly mimeType?: string;
      readonly blob: string;
    };

export interface McpPromptArgument {
  readonly name: string;
  readonly description?: string;
  readonly required?: boolean;
}

/** A prompt template as an MCP server lists it. */
export interface McpPrompt {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly arguments?: readonly McpPromptArgument[];
}

export interface McpPromptMessage {
  readonly role: 'user' | 'assistant';
  readonly content: McpContent;
}

/** A prompt as the server filled it in. */
export interface GetPromptResult {
  readonly description?: string;
  readonly messages: readonly McpPromptMessage[];
}
