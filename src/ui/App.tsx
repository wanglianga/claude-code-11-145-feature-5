import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type CellAddr,
  addrKey,
  parseAddr,
  rectInBounds,
} from '../core/address';
import type { Rect } from '../core/address';
import {
  CURRENT_WORKBOOK_ID,
  exportProjectFile,
  exportReport,
  fillRange,
  importProjectFile,
  listSaved,
  loadSample,
  openRecord,
  saveWorkbook,
} from '../state/actions';
import type { StoredWorkbook } from '../core/storage';
import { engine, useEngineVersion } from '../state/workbook';
import { Grid, selectionRect, type Selection } from './Grid';
import { FormulaBar } from './FormulaBar';
import { Toolbar } from './Toolbar';
import { Inspector } from './Inspector';
import { DiagnosticsPanel } from './DiagnosticsPanel';
import { GoalPlanner } from './GoalPlanner';
import { getGoalScenario } from '../core/goalplan/scenarios';

interface Toast {
  text: string;
  error?: boolean;
}

const A1: CellAddr = { row: 0, col: 0 };

function clampAddr(a: CellAddr): CellAddr {
  return {
    row: Math.max(0, Math.min(1999, a.row)),
    col: Math.max(0, Math.min(127, a.col)),
  };
}

export function App() {
  const version = useEngineVersion();
  const [selection, setSelection] = useState<Selection>({ anchor: A1, focus: A1 });
  const [editing, setEditing] = useState<CellAddr | null>(null);
  const [editorText, setEditorText] = useState('');
  const [wbName, setWbName] = useState('未命名工作簿');
  const [saved, setSaved] = useState<StoredWorkbook[]>([]);
  const [toast, setToast] = useState<Toast | null>(null);
  const [showArrows, setShowArrows] = useState(true);
  const [fillStart, setFillStart] = useState('');
  const [fillEnd, setFillEnd] = useState('');
  const [fillValue, setFillValue] = useState('');
  const [plannerOpen, setPlannerOpen] = useState(false);
  const [plannerSeed, setPlannerSeed] = useState<{ scenarioId: string; nonce: number } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);

  const showToast = useCallback((text: string, error = false) => {
    setToast({ text, error });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  // 启动时从 IndexedDB 重开：只恢复原始输入并重新解析求值
  useEffect(() => {
    void (async () => {
      try {
        const all = await listSaved();
        setSaved(all);
        if (all.length > 0) {
          await openRecord(engine, all[0]);
          setWbName(all[0].name);
          showToast(`已从本地重开「${all[0].name}」，依赖已重建并重新求值`);
        }
      } catch (e) {
        showToast(`读取本地工作簿失败：${(e as Error).message}`, true);
      }
    })();
  }, [showToast]);

  const commitCell = useCallback(
    (addr: CellAddr, raw: string, move: 'down' | 'none' = 'none') => {
      // 幂等：blur 与 mousedown 可能先后触发，内容未变则不再产生编辑记录
      if (engine.getRaw(addr) === raw) {
        setEditing(null);
      } else {
        engine.applyEdits([{ addr, raw }]);
        setEditing(null);
      }
      if (move === 'down') {
        const next = clampAddr({ row: addr.row + 1, col: addr.col });
        setSelection({ anchor: next, focus: next });
      }
    },
    [],
  );

  const beginEdit = useCallback(
    (addr: CellAddr, initial?: string) => {
      setSelection({ anchor: addr, focus: addr });
      setEditing(addr);
      setEditorText(initial !== undefined ? initial : engine.getRaw(addr));
    },
    [],
  );

  const onCellMouseDown = useCallback(
    (addr: CellAddr) => {
      if (editing) {
        commitCell(editing, editorText);
      }
      setSelection({ anchor: addr, focus: addr });
    },
    [editing, editorText, commitCell],
  );

  const onCellEnter = useCallback((addr: CellAddr) => {
    setSelection((s) => ({ anchor: s.anchor, focus: addr }));
  }, []);

  const moveFocus = useCallback((drow: number, dcol: number) => {
    setSelection((s) => {
      const next = clampAddr({ row: s.focus.row + drow, col: s.focus.col + dcol });
      return { anchor: next, focus: next };
    });
  }, []);

  // 键盘导航与编辑入口
  const onGridKey = useCallback(
    (e: React.KeyboardEvent) => {
      if (editing) return;
      const f = selection.focus;
      switch (e.key) {
        case 'ArrowUp':
          e.preventDefault();
          moveFocus(-1, 0);
          break;
        case 'ArrowDown':
        case 'Enter':
          e.preventDefault();
          moveFocus(1, 0);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          moveFocus(0, -1);
          break;
        case 'ArrowRight':
        case 'Tab':
          e.preventDefault();
          moveFocus(0, 1);
          break;
        case 'z':
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            if (e.shiftKey) engine.redo();
            else engine.undo();
          }
          break;
        case 'y':
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            engine.redo();
          }
          break;
        case 'Delete':
        case 'Backspace': {
          e.preventDefault();
          const rect = selectionRect(selection);
          const edits = [];
          for (let r = rect.top; r <= rect.bottom; r++)
            for (let c = rect.left; c <= rect.right; c++)
              edits.push({ addr: { row: r, col: c }, raw: '' });
          engine.applyEdits(edits);
          break;
        }
        case 'F2':
          e.preventDefault();
          beginEdit(f);
          break;
        default:
          if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            beginEdit(f, e.key === '=' ? '=' : e.key);
          }
      }
    },
    [editing, selection, moveFocus, beginEdit],
  );

  // 依赖高亮集合与箭头矩形
  const { precedentKeys, dependentKeys, sourceErrorKeys, arrowRects } = useMemo(() => {
    const pre = new Set<string>();
    for (const a of engine.precedentsOf(selection.focus)) pre.add(addrKey(a));
    const dep = new Set<string>();
    for (const a of engine.dependentsOf(selection.focus)) dep.add(addrKey(a));
    const src = new Set<string>();
    const rt = engine.getRuntime(selection.focus);
    if (rt.status === 'error') {
      for (const s of rt.failure?.sources ?? []) {
        const a = parseAddr(s);
        if (a) src.add(addrKey(a));
      }
    }
    const rects: Rect[] = engine.rangesOf(selection.focus).map((r) => r.rect);
    return {
      precedentKeys: pre,
      dependentKeys: dep,
      sourceErrorKeys: src,
      arrowRects: rects,
    };
    // version 变化时重算
  }, [selection.focus, version]);

  const onFill = useCallback(() => {
    const a = parseAddr(fillStart);
    const b = parseAddr(fillEnd);
    if (!a || !b) {
      showToast('矩形端点非法，请输入如 A1 与 C10 的 A1 地址', true);
      return;
    }
    const rect = {
      top: Math.min(a.row, b.row),
      left: Math.min(a.col, b.col),
      bottom: Math.max(a.row, b.row),
      right: Math.max(a.col, b.col),
    };
    if (!rectInBounds(rect)) {
      showToast('矩形超出 2000 行 × 128 列边界', true);
      return;
    }
    const n = fillRange(engine, rect, fillValue);
    setFillStart('');
    setFillEnd('');
    setFillValue('');
    showToast(`已对 ${n} 格执行一笔原子批量填值`);
  }, [fillStart, fillEnd, fillValue, showToast]);

  const onSave = useCallback(async () => {
    try {
      await engine.whenIdle();
      const rec = await saveWorkbook(engine, wbName || '未命名工作簿');
      setSaved(await listSaved());
      showToast(`已保存到浏览器 IndexedDB（id=${rec.id}），仅存原始输入与语义标识`);
    } catch (e) {
      showToast(`保存失败：${(e as Error).message}`, true);
    }
  }, [wbName, showToast]);

  const onReopen = useCallback(async () => {
    try {
      const all = await listSaved();
      if (all.length === 0) return;
      await openRecord(engine, all[0]);
      setWbName(all[0].name);
      showToast('已重开：重新解析、重建依赖并求值，未使用任何缓存结果');
    } catch (e) {
      showToast(`重开失败：${(e as Error).message}`, true);
    }
  }, [showToast]);

  const onImport = useCallback(
    async (file: File) => {
      try {
        const warnings = await importProjectFile(engine, file);
        showToast(
          `导入完成并已重新求值${warnings.length ? `；提示：${warnings.join('；')}` : ''}`,
        );
      } catch (e) {
        showToast(`导入失败：${(e as Error).message}`, true);
      }
    },
    [showToast],
  );

  const onSample = useCallback(
    (id: string) => {
      loadSample(engine, id);
      setSelection({ anchor: A1, focus: A1 });
      showToast('样表已生成，可直接编辑或保存');
    },
    [showToast],
  );

  const onClear = useCallback(() => {
    if (!window.confirm('确认清空整张表？此操作可撤销。')) return;
    engine.clearAll();
    showToast('已清空');
  }, [showToast]);

  const jumpTo = useCallback((addr: CellAddr) => {
    setSelection({ anchor: addr, focus: addr });
  }, []);

  // 打开整数目标规划：先载入标准示例基础表，规划器挂载后按 seed 自动搜索
  const openGoalPlanner = useCallback(() => {
    const scenario = getGoalScenario('goal-example');
    if (scenario) engine.replaceAll(scenario.entries);
    setPlannerSeed({ scenarioId: 'goal-example', nonce: Date.now() });
    setPlannerOpen(true);
  }, []);

  const sel = selectionRect(selection);
  const diag = engine.getDiagnostics();

  return (
    <div className="app">
      <Toolbar
        engine={engine}
        wbName={wbName}
        setWbName={setWbName}
        onUndo={() => engine.undo()}
        onRedo={() => engine.redo()}
        canUndo={engine.canUndo}
        canRedo={engine.canRedo}
        onFill={onFill}
        fillStart={fillStart}
        setFillStart={setFillStart}
        fillEnd={fillEnd}
        setFillEnd={setFillEnd}
        fillValue={fillValue}
        setFillValue={setFillValue}
        showArrows={showArrows}
        setShowArrows={setShowArrows}
        onSample={onSample}
        onOpenGoalPlanner={openGoalPlanner}
        onSave={onSave}
        onReopen={onReopen}
        onImport={onImport}
        onExportProject={() => {
          exportProjectFile(engine);
          showToast('工程 JSON 已导出（含原输入与语义标识，不含缓存结果）');
        }}
        onExportReport={() => {
          exportReport(engine);
          showToast('计算说明已导出，已求值与错误分列且保留原公式');
        }}
        onClear={onClear}
        saved={saved}
      />

      <FormulaBar engine={engine} version={version} focus={selection.focus} onCommit={(a, raw) => commitCell(a, raw)} />

      <div className="main">
        <div className="sheet-area">
          <Grid
            engine={engine}
            version={version}
            selection={selection}
            onCellMouseDown={onCellMouseDown}
            onCellEnter={onCellEnter}
            onCommit={commitCell}
            editing={editing}
            editorText={editorText}
            setEditorText={setEditorText}
            cancelEdit={() => setEditing(null)}
            precedentKeys={precedentKeys}
            dependentKeys={dependentKeys}
            sourceErrorKeys={sourceErrorKeys}
            showArrows={showArrows}
            arrowRects={arrowRects}
            onGridKey={onGridKey}
          />
          <div className="status-bar">
            <span>
              选区 <b>{`R${sel.top + 1}C${sel.left + 1}:R${sel.bottom + 1}C${sel.right + 1}`}</b>
            </span>
            <span>
              非空格 <b>{engine.size}</b>
            </span>
            <span>
              逻辑边 <b>{diag.logicalEdges}</b> / 实际矩形 <b>{diag.actualRanges}</b>
            </span>
            <span>
              等待 <b>{diag.waitingCells}</b>
            </span>
            <span>本地存储 id：{CURRENT_WORKBOOK_ID}</span>
          </div>
        </div>

        <div className="side">
          <Inspector engine={engine} version={version} focus={selection.focus} onJump={jumpTo} />
          <DiagnosticsPanel engine={engine} version={version} />
        </div>
      </div>

      {toast && <div className={`toast${toast.error ? ' error' : ''}`}>{toast.text}</div>}

      {plannerOpen && (
        <GoalPlanner
          engine={engine}
          open={plannerOpen}
          seed={plannerSeed}
          version={version}
          selectionFocus={selection.focus}
          onClose={() => setPlannerOpen(false)}
          onJump={jumpTo}
          onNotify={showToast}
        />
      )}
    </div>
  );
}
