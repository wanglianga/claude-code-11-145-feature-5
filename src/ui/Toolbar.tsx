import { useRef } from 'react';
import type { WorkbookEngine } from '../core/engine';
import { SAMPLE_WORKBOOKS } from '../core/samples';
import type { StoredWorkbook } from '../core/storage';

interface Props {
  engine: WorkbookEngine;
  wbName: string;
  setWbName: (s: string) => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onFill: () => void;
  fillStart: string;
  setFillStart: (s: string) => void;
  fillEnd: string;
  setFillEnd: (s: string) => void;
  fillValue: string;
  setFillValue: (s: string) => void;
  showArrows: boolean;
  setShowArrows: (b: boolean) => void;
  onSample: (id: string) => void;
  onOpenGoalPlanner: () => void;
  onSave: () => void;
  onReopen: () => void;
  onImport: (file: File) => void;
  onExportProject: () => void;
  onExportReport: () => void;
  onClear: () => void;
  saved: StoredWorkbook[];
}

export function Toolbar(p: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <div className="toolbar">
      <div className="toolbar-group">
        <button onClick={p.onUndo} disabled={!p.canUndo} title="Ctrl+Z">
          撤销
        </button>
        <button onClick={p.onRedo} disabled={!p.canRedo} title="Ctrl+Y">
          重做
        </button>
      </div>

      <div className="toolbar-group">
        <label className="field">
          矩形
          <input
            className="fill-input"
            value={p.fillStart}
            placeholder="A1"
            onChange={(e) => p.setFillStart(e.target.value)}
          />
          至
          <input
            className="fill-input"
            value={p.fillEnd}
            placeholder="C10"
            onChange={(e) => p.setFillEnd(e.target.value)}
          />
        </label>
        <label className="field">
          填值
          <input
            className="fill-input"
            value={p.fillValue}
            placeholder="0 或 =SUM(...)"
            onChange={(e) => p.setFillValue(e.target.value)}
          />
        </label>
        <button className="primary" onClick={p.onFill}>
          矩形批量填值
        </button>
      </div>

      <div className="toolbar-group">
        <label className="field">
          样表
          <select defaultValue="" onChange={(e) => e.target.value && p.onSample(e.target.value)}>
            <option value="" disabled>
              选择可生成样表…
            </option>
            {SAMPLE_WORKBOOKS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <button onClick={() => p.setShowArrows(!p.showArrows)}>
          {p.showArrows ? '隐藏依赖箭头' : '显示依赖箭头'}
        </button>
      </div>

      <div className="toolbar-group">
        <button
          className="primary"
          onClick={p.onOpenGoalPlanner}
          title="整数目标规划：至多 6 个整数变量域、公式仿射展开、精确有理枚举与候选隔离复核"
        >
          整数目标规划
        </button>
      </div>

      <div className="toolbar-group">
        <input
          className="name-input"
          value={p.wbName}
          onChange={(e) => p.setWbName(e.target.value)}
          placeholder="工作簿名称"
        />
        <button className="primary" onClick={p.onSave}>
          保存到本地
        </button>
        <button onClick={p.onReopen} disabled={p.saved.length === 0}>
          重开已存
        </button>
        <button onClick={() => fileRef.current?.click()}>导入工程 JSON</button>
        <button onClick={p.onExportProject}>导出工程</button>
        <button onClick={p.onExportReport}>导出计算说明</button>
        <button onClick={p.onClear}>清空</button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) p.onImport(f);
            e.target.value = '';
          }}
        />
      </div>
    </div>
  );
}
