import type { Batch, SpanRecord } from './types.ts';

/** Renders a batch as indented text: spans under their parents, then metrics. */
export class TraceRenderer {
  render(batch: Batch): string {
    const lines: string[] = [];
    const ids = new Set(batch.spans.map((s) => s.spanId));
    const children = new Map<string, SpanRecord[]>();
    const roots: SpanRecord[] = [];
    for (const span of [...batch.spans].sort((a, b) => a.startMs - b.startMs)) {
      if (span.parentSpanId !== undefined && ids.has(span.parentSpanId)) {
        const list = children.get(span.parentSpanId) ?? [];
        list.push(span);
        children.set(span.parentSpanId, list);
      } else roots.push(span);
    }
    const visit = (span: SpanRecord, depth: number): void => {
      const status = span.status.code === 'error' ? ' ERROR' : '';
      const attributes = Object.entries(span.attributes)
        .map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : String(v)}`)
        .join(' ');
      lines.push(
        `${'  '.repeat(depth)}${span.name} ${span.endMs - span.startMs}ms${status}${attributes === '' ? '' : ` ${attributes}`}`,
      );
      if (depth < 64) for (const child of children.get(span.spanId) ?? []) visit(child, depth + 1);
    };
    for (const root of roots) visit(root, 0);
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
