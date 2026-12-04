import type { WorkbookEngine } from '../core/engine';

interface Props {
  engine: WorkbookEngine;
  version: unknown;
}

/** 诊断面板：四套修订、逻辑边/实际矩形、反查访问、重建、任务代次与等待。 */
export function DiagnosticsPanel({ engine, version }: Props) {
  void version;
  const d = engine.getDiagnostics();
  const revs = engine.getSnapshot();
  return (
    <div className="side-section">
      <h3>引擎诊断（真实工作量，非存储名称）</h3>
      <dl className="diag-grid">
        <dt>内容修订</dt>
        <dd>{revs.content}</dd>
        <dt>依赖修订</dt>
        <dd>{revs.graph}</dd>
        <dt>任务修订</dt>
        <dd>{revs.task}</dd>
        <dt>显示修订</dt>
        <dd>{revs.display}</dd>
        <dt>逻辑订阅边</dt>
        <dd>{d.logicalEdges}</dd>
        <dt>实际矩形</dt>
        <dd>{d.actualRanges}</dd>
        <dt>累计建边</dt>
        <dd>{d.edgeAdds}</dd>
        <dt>累计删边</dt>
        <dd>{d.edgeRemoves}</dd>
        <dt>反查访问</dt>
        <dd>{d.pointQueryVisits}</dd>
        <dt>矩形重建</dt>
        <dd>{d.rangeRebuilds}</dd>
        <dt>任务代次</dt>
        <dd>{d.taskGenerations}</dd>
        <dt>丢弃旧任务</dt>
        <dd>{d.staleDropped}</dd>
        <dt>等待中格</dt>
        <dd>{d.waitingCells}</dd>
        <dt>上代求值数</dt>
        <dd>{d.lastEvalCount}</dd>
        <dt>上代耗时</dt>
        <dd>{d.lastDurationMs.toFixed(2)} ms</dd>
      </dl>
      <div style={{ marginTop: 8, color: 'var(--muted)', lineHeight: 1.6 }}>
        错误统计：语法 {d.errorsByCode.PARSE} · 循环 {d.errorsByCode.CYCLE} · 依赖{' '}
        {d.errorsByCode.DEPENDENCY} · 类型 {d.errorsByCode.TYPE} · 除 0 {d.errorsByCode.DIV0}
      </div>
    </div>
  );
}
