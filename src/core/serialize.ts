import type { CellAddr } from './address';
import { formatAddr, inBounds, parseAddr } from './address';
import type { WorkbookEngine } from './engine';
import { toDisplayString } from './rational';

export const PROJECT_FORMAT = 'local-formula-spreadsheet/project';
export const PROJECT_VERSION = 1;

export interface ProjectCell {
  addr: string;
  raw: string;
  kind: string;
  semanticKey: string;
}

export interface ProjectFile {
  format: string;
  version: number;
  sheet: { maxRows: number; maxCols: number };
  cells: ProjectCell[];
  exportedAt: string;
}

/** 导出工程 JSON：只保存原始输入与语义标识，不保存任何缓存计算结果。 */
export function exportProject(engine: WorkbookEngine, nowIso: string): ProjectFile {
  const cells: ProjectCell[] = [];
  for (const c of engine.allContents()) {
    cells.push({
      addr: formatAddr(c.addr),
      raw: c.raw,
      kind: c.kind,
      semanticKey: c.semanticKey,
    });
  }
  cells.sort((a, b) => a.addr.localeCompare(b.addr));
  return {
    format: PROJECT_FORMAT,
    version: PROJECT_VERSION,
    sheet: engine.bounds,
    cells,
    exportedAt: nowIso,
  };
}

export interface ParsedProject {
  entries: { addr: CellAddr; raw: string }[];
  warnings: string[];
}

/**
 * 解析工程 JSON 并做边界/格式校验。
 * 调用方随后用 replaceAll 重新解析、重建依赖并求值，不信任文件中的任何缓存。
 */
export function parseProject(json: unknown): ParsedProject {
  const warnings: string[] = [];
  if (typeof json !== 'object' || json === null) {
    throw new Error('工程文件不是 JSON 对象');
  }
  const obj = json as Record<string, unknown>;
  if (obj.format !== PROJECT_FORMAT) {
    throw new Error(`格式标识不符：期望 ${PROJECT_FORMAT}，实际为 ${String(obj.format)}`);
  }
  if (obj.version !== PROJECT_VERSION) {
    warnings.push(`版本号 ${String(obj.version)} 与当前 ${PROJECT_VERSION} 不同，按兼容方式导入`);
  }
  if (!Array.isArray(obj.cells)) throw new Error('工程文件缺少 cells 数组');
  const entries: { addr: CellAddr; raw: string }[] = [];
  const seen = new Set<string>();
  for (const item of obj.cells as Record<string, unknown>[]) {
    if (typeof item !== 'object' || item === null) {
      warnings.push('跳过一条非对象单元格记录');
      continue;
    }
    const addrText = String(item.addr ?? '');
    const raw = typeof item.raw === 'string' ? item.raw : String(item.raw ?? '');
    const addr = parseAddr(addrText);
    if (!addr || !inBounds(addr)) {
      warnings.push(`跳过越界或非法地址：${addrText}`);
      continue;
    }
    const key = formatAddr(addr);
    if (seen.has(key)) {
      warnings.push(`地址 ${key} 重复，保留最后一条`);
    }
    seen.add(key);
    entries.push({ addr, raw });
  }
  return { entries, warnings };
}

export interface ComputationReport {
  generatedAt: string;
  totalFormulaCells: number;
  evaluated: number;
  errors: number;
  waiting: number;
  items: ComputationReportItem[];
}

export interface ComputationReportItem {
  addr: string;
  formula: string;
  state: 'evaluated' | 'error' | 'waiting';
  display?: string;
  exact?: string;
  errorCode?: string;
  errorLabel?: string;
  errorDetail?: string;
  errorSources?: string[];
  steps?: { expr: string; result: string; exact: string; detail: string; sources: string[] }[];
}

/** 导出计算说明：已求值与错误严格分开，原公式始终保留。 */
export function buildComputationReport(engine: WorkbookEngine, nowIso: string): ComputationReport {
  const items: ComputationReportItem[] = [];
  let evaluated = 0;
  let errors = 0;
  let waiting = 0;
  let total = 0;
  for (const c of engine.allContents()) {
    if (c.kind !== 'formula') continue;
    total++;
    const rt = engine.getRuntime(c.addr);
    const addr = formatAddr(c.addr);
    if (rt.status === 'waiting') {
      waiting++;
      items.push({ addr, formula: c.raw, state: 'waiting' });
      continue;
    }
    if (rt.status === 'error') {
      errors++;
      items.push({
        addr,
        formula: c.raw,
        state: 'error',
        errorCode: rt.failure?.code,
        errorLabel: rt.failure?.label,
        errorDetail: rt.failure?.detail,
        errorSources: rt.failure?.sources,
        steps: rt.steps?.map((s) => ({ ...s })),
      });
      continue;
    }
    evaluated++;
    items.push({
      addr,
      formula: c.raw,
      state: 'evaluated',
      display: rt.value ? toDisplayString(rt.value) : '0',
      exact: rt.value ? `${rt.value.num}/${rt.value.den}` : '0/1',
      steps: rt.steps?.map((s) => ({ ...s })),
    });
  }
  items.sort((a, b) => a.addr.localeCompare(b.addr));
  return {
    generatedAt: nowIso,
    totalFormulaCells: total,
    evaluated,
    errors,
    waiting,
    items,
  };
}
