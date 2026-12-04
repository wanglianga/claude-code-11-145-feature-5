import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { parseAddr } from '../src/core/address';
import { WorkbookEngine } from '../src/core/engine';
import { exportProject, parseProject } from '../src/core/serialize';
import { idbList, idbLoad, idbSave } from '../src/core/storage';
import { toDisplayString } from '../src/core/rational';

const A = (label: string) => parseAddr(label)!;

describe('IndexedDB 持久化与刷新恢复', () => {
  it('保存后可列出并读取，重开走重新解析求值而非缓存', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      { addr: A('A1'), raw: '0.1' },
      { addr: A('A2'), raw: '0.2' },
      { addr: A('B1'), raw: '=A1+A2' },
      { addr: A('B2'), raw: '=SUM(A1:A2)*2' },
    ]);
    await wb.whenIdle();

    const project = exportProject(wb, '2026-12-04T00:00:00.000Z');
    await idbSave({
      id: 'current-workbook',
      name: '刷新恢复测试',
      savedAt: '2026-12-04T00:00:00.000Z',
      project,
    });

    const list = await idbList();
    expect(list.length).toBe(1);
    expect(list[0].name).toBe('刷新恢复测试');

    const rec = await idbLoad('current-workbook');
    expect(rec).toBeDefined();
    // 存的是原始输入，不含任何运行态字段
    expect(JSON.stringify(rec!.project)).not.toContain('"status"');
    expect(rec!.project.cells.map((c) => c.raw)).toContain('=A1+A2');

    // 模拟刷新：全新引擎，仅用保存的原始输入重建
    const reopened = new WorkbookEngine();
    const { entries } = parseProject(rec!.project);
    reopened.replaceAll(entries);
    expect(toDisplayString(reopened.getRuntime(A('B1')).value!)).toBe('0.3');
    expect(toDisplayString(reopened.getRuntime(A('B2')).value!)).toBe('0.6');
    // 重建出真实的逐格逻辑边，而不是只恢复描述
    expect(reopened.getDiagnostics().logicalEdges).toBeGreaterThan(0);
  });

  it('重复保存同一 id 为覆盖更新', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([{ addr: A('A1'), raw: '42' }]);
    const p1 = exportProject(wb, '2026-12-04T01:00:00.000Z');
    await idbSave({ id: 'k', name: 'n1', savedAt: 't1', project: p1 });
    const p2 = exportProject(wb, '2026-12-04T02:00:00.000Z');
    await idbSave({ id: 'k', name: 'n2', savedAt: 't2', project: p2 });
    const all = await idbList();
    expect(all.filter((r) => r.id === 'k').length).toBe(1);
    expect((await idbLoad('k'))!.name).toBe('n2');
  });
});
