import type { Json, JsonObject } from '@tokenfold/util';
import { ProviderError } from './errors/provider-error.ts';
import type { ToolSpec } from './types.ts';

/**
 * Converts tool schemas to a provider's strict sampling dialect and back. `StrictSchemaTransform`
 * from `@tokenfold/schema` satisfies it; this package takes it as a dependency instead of importing
 * it, so models without strict tools carry no schema code.
 */
export interface StrictToolTransform {
  /** The strict copy of a schema. Throws when strict sampling cannot express it. */
  toStrict(schema: JsonObject): JsonObject;
  /** Arguments sampled against the strict copy, with the nulls standing for omitted properties removed. */
  fromStrict(value: Json, original: JsonObject): Json;
}

/** The schema to send for each tool of one request, and which went strict. */
export class StrictToolPlan {
  readonly #strict = new Map<string, JsonObject>();
  readonly #schemas = new Map<string, JsonObject>();

  constructor(
    provider: string,
    tools: readonly ToolSpec[],
    transform: StrictToolTransform | undefined,
    supported = true,
  ) {
    for (const tool of tools) {
      let schema = tool.parameters;
      if (tool.strict !== undefined) {
        if (transform === undefined || !supported) {
          if (tool.strict === 'require')
            throw unavailable(provider, tool.name, 'this model is not set up for strict tools');
        } else {
          try {
            schema = transform.toStrict(tool.parameters);
            this.#strict.set(tool.name, tool.parameters);
          } catch (cause) {
            if (tool.strict === 'require')
              throw unavailable(provider, tool.name, 'its schema has no strict form', cause);
          }
        }
      }
      this.#schemas.set(tool.name, schema);
    }
  }

  /** The schema to send for a tool. */
  schema(tool: ToolSpec): JsonObject {
    return this.#schemas.get(tool.name) ?? tool.parameters;
  }

  /** Whether the tool goes strict in this request. */
  isStrict(name: string): boolean {
    return this.#strict.has(name);
  }

  /** Whether any tool goes strict. */
  get any(): boolean {
    return this.#strict.size > 0;
  }

  /** A call's arguments as the tool's own schema expects them. */
  restore(name: string, args: JsonObject, transform: StrictToolTransform | undefined): JsonObject {
    const original = this.#strict.get(name);
    if (original === undefined || transform === undefined) return args;
    const restored = transform.fromStrict(args, original);
    return typeof restored === 'object' && restored !== null && !Array.isArray(restored)
      ? restored
      : args;
  }
}

function unavailable(provider: string, tool: string, why: string, cause?: unknown): ProviderError {
  return new ProviderError(
    provider,
    'strict_unavailable',
    `${provider}: tool ${tool} requires strict sampling, but ${why}.`,
    {
      ...(cause === undefined ? {} : { cause }),
    },
  );
}
