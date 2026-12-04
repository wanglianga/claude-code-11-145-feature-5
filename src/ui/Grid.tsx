import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CellAddr, Rect } from '../core/address';
import {
  columnName,
  MAX_COLS,
  MAX_ROWS,
} from '../core/address';
import type { WorkbookEngine } from '../core/engine';
import { toDisplayString } from '../core/rational';

const ROW_H = 26;
const COL_W = 112;
const HEAD_W = 46;
const HEAD_H = 28;
const OVERSCAN = 2;

export interface Selection {
  anchor: CellAddr;
  focus: CellAddr;
}

export function selectionRect(sel: Selection): Rect {
  return {
    top: Math.min(sel.anchor.row, sel.focus.row),
    left: Math.min(sel.anchor.col, sel.focus.col),
    bottom: Math.max(sel.anchor.row, sel.focus.row),
    right: Math.max(sel.anchor.col, sel.focus.col),
  };
}

interface GridProps {
  engine: WorkbookEngine;
  version: unknown;
  selection: Selection;
  onCellMouseDown: (addr: CellAddr) => void;
  onCellEnter: (addr: CellAddr) => void;
  onCommit: (addr: CellAddr, raw: string, move: 'down' | 'none') => void;
  editing: CellAddr | null;
  editorText: string;
  setEditorText: (s: string) => void;
  cancelEdit: () => void;
  precedentKeys: Set<string>;
  dependentKeys: Set<string>;
  sourceErrorKeys: Set<string>;
  showArrows: boolean;
  arrowRects: Rect[];
  onGridKey: (e: React.KeyboardEvent) => void;
}

function cellDisplay(engine: WorkbookEngine, addr: CellAddr): {
  text: string;
  cls: string;
  title: string;
} {
  const content = engine.getContent(addr);
  if (!content) return { text: '', cls: 'blank', title: '' };
  if (content.kind === 'number') {
    return {
      text: toDisplayString(content.value!),
      cls: 'num',
      title: `数值（精确 ${content.value!.num}/${content.value!.den}）`,
    };
  }
  if (content.kind === 'text') {
    return { text: content.raw, cls: 'text', title: '文本' };
  }
  const rt = engine.getRuntime(addr);
  if (rt.status === 'waiting') {
    return { text: '计算中…', cls: 'waiting', title: content.raw };
  }
  if (rt.status === 'error') {
    return {
      text: rt.failure?.label ?? '#错误!',
      cls: 'error',
      title: `${content.raw}\n${rt.failure?.detail ?? ''}\n来源：${rt.failure?.sources.join(', ') || '无'}`,
    };
  }
  return {
    text: rt.value ? toDisplayString(rt.value) : '',
    cls: 'formula-ok',
    title: `${content.raw}\n精确值：${rt.value ? `${rt.value.num}/${rt.value.den}` : ''}`,
  };
}

export function Grid(props: GridProps) {
  const {
    engine,
    selection,
    onCellMouseDown,
    onCellEnter,
    onCommit,
    editing,
    editorText,
    setEditorText,
    cancelEdit,
    precedentKeys,
    dependentKeys,
    sourceErrorKeys,
    showArrows,
    arrowRects,
    onGridKey,
  } = props;

  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ w: 800, h: 480, top: 0, left: 0 });
  const dragging = useRef(false);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () =>
      setViewport({
        w: el.clientWidth,
        h: el.clientHeight,
        top: el.scrollTop,
        left: el.scrollLeft,
      });
    update();
    el.addEventListener('scroll', update);
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
    };
  }, []);

  useEffect(() => {
    const up = () => (dragging.current = false);
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, []);

  // 编辑/焦点变化时滚动到可见
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const f = editing ?? selection.focus;
    const x = f.col * COL_W;
    const y = f.row * ROW_H;
    if (x < el.scrollLeft) el.scrollLeft = x;
    if (x + COL_W > el.scrollLeft + el.clientWidth - HEAD_W)
      el.scrollLeft = x + COL_W - el.clientWidth + HEAD_W;
    if (y < el.scrollTop) el.scrollTop = y;
    if (y + ROW_H > el.scrollTop + el.clientHeight - HEAD_H)
      el.scrollTop = y + ROW_H - el.clientHeight + HEAD_H;
  }, [selection.focus, editing]);

  const bodyH = MAX_ROWS * ROW_H;
  const bodyW = MAX_COLS * COL_W;
  const firstRow = Math.max(0, Math.floor(viewport.top / ROW_H) - OVERSCAN);
  const lastRow = Math.min(
    MAX_ROWS - 1,
    Math.ceil((viewport.top + viewport.h - HEAD_H) / ROW_H) + OVERSCAN,
  );
  const firstCol = Math.max(0, Math.floor(viewport.left / COL_W) - OVERSCAN);
  const lastCol = Math.min(
    MAX_COLS - 1,
    Math.ceil((viewport.left + viewport.w - HEAD_W) / COL_W) + OVERSCAN,
  );

  const sel = selectionRect(selection);
  const inSel = (r: number, c: number): boolean =>
    r >= sel.top && r <= sel.bottom && c >= sel.left && c <= sel.right;
  const key = (r: number, c: number): string => `${r}:${c}`;

  const rows: number[] = [];
  for (let r = firstRow; r <= lastRow; r++) rows.push(r);
  const cols: number[] = [];
  for (let c = firstCol; c <= lastCol; c++) cols.push(c);

  return (
    <div
      className="grid-scroll"
      ref={scrollRef}
      tabIndex={0}
      onKeyDown={onGridKey}
    >
      <div className="grid-inner" style={{ width: HEAD_W + bodyW, height: HEAD_H + bodyH }}>
        {/* 列头（吸顶） */}
        <div
          style={{
            position: 'sticky',
            top: 0,
            zIndex: 20,
            display: 'flex',
            height: HEAD_H,
            width: HEAD_W + bodyW,
          }}
        >
          <div
            className="grid-head-corner"
            style={{ position: 'sticky', left: 0, flex: 'none' }}
          />
          <div style={{ flex: 'none', width: firstCol * COL_W, height: HEAD_H }} />
          {cols.map((c) => (
            <div key={c} className="head-cell" style={{ position: 'relative', flex: 'none' }}>
              {columnName(c)}
            </div>
          ))}
        </div>

        {/* 表体 */}
        <div style={{ position: 'relative', width: HEAD_W + bodyW, height: bodyH }}>
          {rows.map((r) => (
            <div
              key={r}
              style={{
                position: 'absolute',
                top: r * ROW_H,
                left: 0,
                height: ROW_H,
                width: HEAD_W + bodyW,
                display: 'flex',
              }}
            >
              <div
                className="row-head"
                style={{
                  position: 'sticky',
                  left: 0,
                  zIndex: 15,
                  flex: 'none',
                  background:
                    r >= sel.top && r <= sel.bottom ? '#dbe7ff' : '#eef1f5',
                }}
              >
                {r + 1}
              </div>
              {cols.map((c) => {
                const addr: CellAddr = { row: r, col: c };
                const disp = cellDisplay(engine, addr);
                const isFocus =
                  selection.focus.row === r && selection.focus.col === c;
                const cls = [
                  'cell',
                  disp.cls,
                  inSel(r, c) ? 'in-selection' : '',
                  isFocus ? 'focus' : '',
                  precedentKeys.has(key(r, c)) ? 'precedent' : '',
                  dependentKeys.has(key(r, c)) ? 'dependent' : '',
                  sourceErrorKeys.has(key(r, c)) ? 'source-error' : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                return (
                  <div
                    key={c}
                    className={cls}
                    style={{ flex: 'none' }}
                    title={disp.title}
                    onMouseDown={() => {
                      dragging.current = true;
                      onCellMouseDown(addr);
                    }}
                    onMouseEnter={() => {
                      if (dragging.current) onCellEnter(addr);
                    }}
                    onDoubleClick={() => onCellMouseDown(addr)}
                  >
                    {editing && editing.row === r && editing.col === c ? null : disp.text}
                  </div>
                );
              })}
            </div>
          ))}

          {/* 依赖箭头与范围框 */}
          {showArrows && (
            <svg
              className="arrows"
              style={{ left: HEAD_W, top: 0 }}
              width={bodyW}
              height={bodyH}
            >
              {arrowRects.map((rect, i) => (
                <rect
                  key={i}
                  x={rect.left * COL_W + 2}
                  y={rect.top * ROW_H + 2}
                  width={(rect.right - rect.left + 1) * COL_W - 4}
                  height={(rect.bottom - rect.top + 1) * ROW_H - 4}
                  fill="rgba(37,99,235,0.08)"
                  stroke="#2563eb"
                  strokeWidth={1.5}
                  strokeDasharray="5 3"
                  rx={4}
                />
              ))}
              {[...precedentKeys].map((k) => {
                const [r, c] = k.split(':').map(Number);
                const fx = selection.focus.col * COL_W + COL_W / 2;
                const fy = selection.focus.row * ROW_H + ROW_H / 2;
                const px = c * COL_W + COL_W / 2;
                const py = r * ROW_H + ROW_H / 2;
                const inside = arrowRects.some(
                  (rc) => r >= rc.top && r <= rc.bottom && c >= rc.left && c <= rc.right,
                );
                if (inside) return null;
                return (
                  <line
                    key={k}
                    x1={px}
                    y1={py}
                    x2={fx}
                    y2={fy}
                    stroke="#15803d"
                    strokeWidth={1.5}
                    markerEnd="url(#arrow-head)"
                  />
                );
              })}
              <defs>
                <marker
                  id="arrow-head"
                  markerWidth="8"
                  markerHeight="8"
                  refX="7"
                  refY="4"
                  orient="auto"
                >
                  <path d="M0,0 L8,4 L0,8 Z" fill="#15803d" />
                </marker>
              </defs>
            </svg>
          )}

          {/* 单元格编辑器 */}
          {editing && (
            <input
              className="cell-editor"
              style={{
                left: HEAD_W + editing.col * COL_W,
                top: editing.row * ROW_H,
              }}
              value={editorText}
              autoFocus
              onChange={(e) => setEditorText(e.target.value)}
              onBlur={() => onCommit(editing, editorText, 'none')}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') {
                  e.preventDefault();
                  onCommit(editing, editorText, 'down');
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelEdit();
                } else if (e.key === 'Tab') {
                  e.preventDefault();
                  onCommit(editing, editorText, 'none');
                }
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
