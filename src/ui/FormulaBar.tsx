import { useEffect, useRef, useState } from 'react';
import type { CellAddr } from '../core/address';
import { formatAddr } from '../core/address';
import type { WorkbookEngine } from '../core/engine';

interface Props {
  engine: WorkbookEngine;
  version: unknown;
  focus: CellAddr;
  onCommit: (addr: CellAddr, raw: string) => void;
}

/** 公式栏：显示/编辑当前格原始输入（公式含 '='），与格内编辑器共用提交入口。 */
export function FormulaBar({ engine, version, focus, onCommit }: Props) {
  const [draft, setDraft] = useState(engine.getRaw(focus));
  const lastAddr = useRef(formatAddr(focus));
  const inputRef = useRef<HTMLInputElement>(null);
  void version;

  useEffect(() => {
    const label = formatAddr(focus);
    if (lastAddr.current !== label) {
      lastAddr.current = label;
      setDraft(engine.getRaw(focus));
    }
  }, [focus, engine]);

  return (
    <div className="formula-bar">
      <div className="addr-box">{formatAddr(focus)}</div>
      <span className="hint">fx</span>
      <input
        ref={inputRef}
        value={draft}
        spellCheck={false}
        placeholder="输入文本、十进制数字，或以 = 开头的公式"
        onChange={(e) => setDraft(e.target.value)}
        onFocus={() => setDraft(engine.getRaw(focus))}
        onBlur={() => {
          if (draft !== engine.getRaw(focus)) onCommit(focus, draft);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onCommit(focus, draft);
            inputRef.current?.blur();
          } else if (e.key === 'Escape') {
            setDraft(engine.getRaw(focus));
            inputRef.current?.blur();
          }
        }}
      />
    </div>
  );
}
