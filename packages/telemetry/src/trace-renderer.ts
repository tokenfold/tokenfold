import type { Batch, SpanRecord } from './types.ts';

interface TraceNode {
  readonly span: SpanRecord;
  readonly children: TraceNode[];
  rendered: boolean;
}

/** Renders a batch as indented text: spans under their parents, then metrics. */
export class TraceRenderer {
  render(batch: Batch): string {
    const lines: string[] = [];
    const nodes: TraceNode[] = [...batch.spans]
      .sort((a, b) => a.startMs - b.startMs)
      .map((span) => ({ span, children: [], rendered: false }));
    const byId = new Map<string, TraceNode>();
    for (const node of nodes) {
      const key = `${node.span.traceId}:${node.span.spanId}`;
      if (!byId.has(key)) byId.set(key, node);
    }
    const roots: TraceNode[] = [];
    for (const node of nodes) {
      const { traceId, parentSpanId } = node.span;
      const parent =
        parentSpanId === undefined ? undefined : byId.get(`${traceId}:${parentSpanId}`);
      (parent?.children ?? roots).push(node);
    }
    const visit = (root: TraceNode): void => {
      const stack = [{ node: root, depth: 0 }];
      while (stack.length > 0) {
        const { node, depth } = stack.pop()!;
        if (node.rendered) continue;
        node.rendered = true;
        const { span } = node;
        const status = span.status.code === 'error' ? ' ERROR' : '';
        const attributes = Object.entries(span.attributes)
          .map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : String(v)}`)
          .join(' ');
        lines.push(
          `${'  '.repeat(depth)}${span.name} ${span.endMs - span.startMs}ms${status}${attributes === '' ? '' : ` ${attributes}`}`,
        );
        for (let i = node.children.length - 1; i >= 0; i--)
          stack.push({ node: node.children[i]!, depth: Math.min(64, depth + 1) });
      }
    };
    for (const root of roots) visit(root);
    // Incomplete or inconsistent parentage can leave a component without a root.
    for (const node of nodes) if (!node.rendered) visit(node);
    for (const metric of batch.metrics) {
      const attributes = Object.entries(metric.attributes)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(' ');
      lines.push(
        `metric ${metric.name} count=${metric.count} sum=${metric.sum}${attributes === '' ? '' : ` ${attributes}`}`,
      );
    }
    if (batch.droppedSpans > 0) lines.push(`dropped ${batch.droppedSpans} span(s)`);
    if (batch.droppedMetrics > 0) lines.push(`dropped ${batch.droppedMetrics} measurement(s)`);
    return lines.join('\n');
  }
}
