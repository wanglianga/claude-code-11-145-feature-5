import type { CellAddr, Rect } from '../core/address';
import { iterRect } from '../core/address';
import type { WorkbookEngine, Edit } from '../core/engine';
import { SAMPLE_WORKBOOKS } from '../core/samples';
import {
  buildComputationReport,
  exportProject,
  parseProject,
  type ProjectFile,
} from '../core/serialize';
import { idbList, idbLoad, idbSave, type StoredWorkbook } from '../core/storage';

export const CURRENT_WORKBOOK_ID = 'current-workbook';

export function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export async function saveWorkbook(
  engine: WorkbookEngine,
  name: string,
): Promise<StoredWorkbook> {
  const project: ProjectFile = exportProject(engine, new Date().toISOString());
  const record: StoredWorkbook = {
    id: CURRENT_WORKBOOK_ID,
    name,
    savedAt: new Date().toISOString(),
    project,
  };
  await idbSave(record);
  return record;
}

export async function listSaved(): Promise<StoredWorkbook[]> {
  return idbList();
}

/** 重开：只取原始输入，重新解析、重建依赖并求值，不信任任何缓存。 */
export async function reopenLatest(engine: WorkbookEngine): Promise<StoredWorkbook | null> {
  const all = await idbList();
  if (all.length === 0) return null;
  const record = all[0];
  const { entries } = parseProject(record.project);
  engine.replaceAll(entries);
  return record;
}

export async function openRecord(
  engine: WorkbookEngine,
  record: StoredWorkbook,
): Promise<void> {
  const { entries } = parseProject(record.project);
  engine.replaceAll(entries);
}

export function exportProjectFile(engine: WorkbookEngine): void {
  downloadJson(`workbook-${Date.now()}.json`, exportProject(engine, new Date().toISOString()));
}

export function exportReport(engine: WorkbookEngine): void {
  downloadJson(
    `computation-report-${Date.now()}.json`,
    buildComputationReport(engine, new Date().toISOString()),
  );
}

export async function importProjectFile(engine: WorkbookEngine, file: File): Promise<string[]> {
  const text = await file.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('文件不是合法 JSON');
  }
  const { entries, warnings } = parseProject(json);
  engine.replaceAll(entries);
  return warnings;
}

export function loadSample(engine: WorkbookEngine, sampleId: string): void {
  const sample = SAMPLE_WORKBOOKS.find((s) => s.id === sampleId);
  if (!sample) return;
  engine.replaceAll(sample.entries);
}

/** 矩形批量填值：一笔编辑形成完整新内容后统一重建与重算。 */
export function fillRange(engine: WorkbookEngine, rect: Rect, raw: string): number {
  const edits: Edit[] = [];
  for (const addr of iterRect(rect)) {
    const addrFixed: CellAddr = { row: addr.row, col: addr.col };
    edits.push({ addr: addrFixed, raw });
  }
  engine.applyEdits(edits);
  return edits.length;
}

export { idbLoad };
