import { FunctionTool, type Tool, type ToolResult } from '@tokenfold/agent';
import { type Workspace, WorkspaceError } from '@tokenfold/runtime';
import { type Schema, SchemaCompiler, s } from '@tokenfold/schema';
import type { Json } from '@tokenfold/util';

function failure(text: string): ToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

function sessionTool<T extends Json>(
  workspace: Workspace,
  name: string,
  purpose: string,
  schema: Schema<T>,
  empty: T,
): Tool {
  const path = `${name}.json`;
  const validator = new SchemaCompiler().compile(schema);
  return new FunctionTool({
    name,
    description:
      purpose +
      ' Call with {} to read. To replace, send value and the last returned version. Omit version on creation.',
    input: s.object({
      value: s.optional(schema),
      version: s.optional(s.nullable(s.string())),
    }),
    traits: { sequential: true },
    run: async ({ value, version }, { signal }) => {
      signal.throwIfAborted();
      if (value !== undefined) {
        try {
          const saved = await workspace.write(path, JSON.stringify(value), {
            expectedVersion: version ?? null,
            signal,
          });
          return JSON.stringify({ version: saved.version, value });
        } catch (error) {
          if (
            error instanceof WorkspaceError &&
            (error.code === 'conflict' || error.code === 'exists')
          )
            return failure('The saved value changed. Read it again before replacing it.');
          throw error;
        }
      }

      const before = await workspace.stat(path, signal);
      if (!before) return JSON.stringify({ version: null, value: empty });
      const raw = await workspace.read(path, { maxBytes: 64 * 1024, signal });
      const after = await workspace.stat(path, signal);
      if (before.version !== after?.version)
        return failure('The saved value changed. Read it again.');
      let stored: unknown;
      try {
        stored = JSON.parse(raw);
      } catch {
        return failure('The stored value is invalid.');
      }
      if (!validator.is(stored)) return failure('The stored value is invalid.');
      return JSON.stringify({ version: before.version, value: stored });
    },
  });
}

export function sessionTools(workspace: Workspace): Tool[] {
  const todos = s.array(
    s.object({
      text: s.string({ minLength: 1, maxLength: 200 }),
      status: s.enum(['pending', 'in_progress', 'done']),
    }),
    { maxItems: 32 },
  );
  return [
    sessionTool(workspace, 'todo', 'Track tasks in this conversation.', todos, []),
    sessionTool(
      workspace,
      'context_notes',
      'Keep working notes for this conversation.',
      s.string({ maxLength: 8000 }),
      '',
    ),
  ];
}
