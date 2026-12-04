import type { CellAddr } from '../core/address';
import { addrKey, formatAddr, keyToAddr, parseAddr } from '../core/address';
import type { WorkbookEngine } from '../core/engine';
import { toDisplayString } from '../core/rational';

interface Props {
  engine: WorkbookEngine;
  version: unknown;
  focus: CellAddr;
  onJump: (addr: CellAddr) => void;
}

/** 侧栏：格信息、求值步骤、依赖/来源链接、错误定位。 */
export function Inspector({ engine, version, focus, onJump }: Props) {
  void version;
  const content = engine.getContent(focus);
  const runtime = engine.getRuntime(focus);
  const precedents = engine.precedentsOf(focus);
  const dependents = engine.dependentsOf(focus);
  const ranges = engine.rangesOf(focus);
  const cycle = engine.cycleOf(focus);

  const statePill = (() => {
    if (!content || content.kind !== 'formula') return null;
    if (runtime.status === 'waiting')
      return <span className="pill wait">等待重算</span>;
    if (runtime.status === 'error')
      return <span className="pill err">{runtime.failure?.label ?? '错误'}</span>;
    return <span className="pill ok">已求值</span>;
  })();

  return (
    <div className="side-section">
      <h3>
        格检查器 — {formatAddr(focus)} {statePill}
      </h3>
      <dl className="kv">
        <dt>原始输入</dt>
        <dd>{content?.raw || '（空白）'}</dd>
        <dt>内容类型</dt>
        <dd>
          {content ? ({ blank: '空白', text: '文本', number: '数值', formula: '公式' } as const)[
            content.kind
          ] : '空白'}
        </dd>
        {content?.kind === 'number' && (
          <>
            <dt>精确值</dt>
            <dd>{`${content.value!.num}/${content.value!.den}`}</dd>
            <dt>显示值</dt>
            <dd>{toDisplayString(content.value!)}（不回写计算链）</dd>
          </>
        )}
        {content?.kind === 'formula' && runtime.status === 'ok' && (
          <>
            <dt>精确结果</dt>
            <dd>{`${runtime.value!.num}/${runtime.value!.den}`}</dd>
            <dt>显示结果</dt>
            <dd>{toDisplayString(runtime.value!)}</dd>
          </>
        )}
        {content?.semanticKey && (
          <>
            <dt>语义标识</dt>
            <dd style={{ wordBreak: 'break-all' }}>{content.semanticKey}</dd>
          </>
        )}
      </dl>

      {runtime.status === 'error' && (
        <div style={{ marginBottom: 10 }}>
          <strong style={{ color: 'var(--danger)' }}>{runtime.failure?.label}</strong>
          <div style={{ color: 'var(--muted)', margin: '4px 0' }}>{runtime.failure?.detail}</div>
          {runtime.failure?.sources?.length ? (
            <div className="link-list">
              <span style={{ color: 'var(--muted)' }}>来源：</span>
              {runtime.failure.sources.map((s) => {
                const addr = parseAddr(s);
                return (
                  <button key={s} disabled={!addr} onClick={() => addr && onJump(addr)}>
                    {s}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      )}

      {cycle && (
        <div style={{ marginBottom: 10, color: 'var(--danger)' }}>
          循环成员：{cycle.map((k) => formatAddr(keyToAddr(k))).join(' → ')}
        </div>
      )}

      {ranges.length > 0 && (
        <>
          <h3>矩形依赖（实际保存的范围）</h3>
          <div className="range-list">
            {ranges.map((r) => (
              <div key={r.label}>{r.label}</div>
            ))}
          </div>
        </>
      )}

      <h3>直接引用（前序 {precedents.length} 格）</h3>
      <div className="link-list">
        {precedents.length === 0 && <span style={{ color: 'var(--muted)' }}>无</span>}
        {precedents.map((a) => (
          <button key={addrKey(a)} onClick={() => onJump(a)}>
            {formatAddr(a)}
          </button>
        ))}
      </div>

      <h3>反向引用（依赖本格 {dependents.length} 格）</h3>
      <div className="link-list">
        {dependents.length === 0 && <span style={{ color: 'var(--muted)' }}>无</span>}
        {dependents.map((a) => (
          <button key={addrKey(a)} onClick={() => onJump(a)}>
            {formatAddr(a)}
          </button>
        ))}
      </div>

      {content?.kind === 'formula' && runtime.steps && runtime.steps.length > 0 && (
        <>
          <h3>求值步骤（计算链）</h3>
          <ol className="steps">
            {runtime.steps.map((step, i) => (
              <li key={i}>
                <span className="expr">{step.expr}</span>
                <span className="result">
                  {step.result} <small style={{ color: 'var(--muted)' }}>{step.exact}</small>
                </span>
                <div className="detail">{step.detail}</div>
              </li>
            ))}
          </ol>
        </>
      )}
    </div>
  );
}
