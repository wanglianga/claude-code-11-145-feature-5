import { describe, expect, it } from 'vitest';
import { parseAddr } from '../src/core/address';
import { WorkbookEngine } from '../src/core/engine';
import {
  buildComputationReport,
  exportProject,
  parseProject,
} from '../src/core/serialize';
import { buildStressSample } from '../src/core/samples';
import { toDisplayString } from '../src/core/rational';

const A = (label: string) => parseAddr(label)!;
const set = (label: string, raw: string) => ({ addr: A(label), raw });

async function settle(engine: WorkbookEngine): Promise<void> {
  await engine.whenIdle();
}

describe('精确求值与空白/文本语义', () => {
  it('格内 0.1+0.2 精确为 0.3', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '0.1'), set('A2', '0.2'), set('A3', '=A1+A2')]);
    await settle(wb);
    const rt = wb.getRuntime(A('A3'));
    expect(rt.status).toBe('ok');
    expect(rt.value?.num).toBe(3n);
    expect(rt.value?.den).toBe(10n);
    expect(toDisplayString(rt.value!)).toBe('0.3');
  });

  it('普通算术读空白为 0，SUM 空白也为 0', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('B1', '=A1+1'), set('B2', '=SUM(A1:A3)')]);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('1');
    expect(toDisplayString(wb.getRuntime(A('B2')).value!)).toBe('0');
  });

  it('文本被普通算术与 SUM 读取时返回带来源的类型错误', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      set('A2', '待核价'),
      set('B1', '=A2+1'),
      set('B2', '=SUM(A1:A3)'),
    ]);
    await settle(wb);
    const e1 = wb.getRuntime(A('B1'));
    expect(e1.status).toBe('error');
    expect(e1.failure?.code).toBe('TYPE');
    expect(e1.failure?.sources).toContain('A2');
    const e2 = wb.getRuntime(A('B2'));
    expect(e2.status).toBe('error');
    expect(e2.failure?.code).toBe('TYPE');
    expect(e2.failure?.sources).toContain('A2');
  });

  it('除 0 返回可定位错误', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('C1', '=1/(A1-A1)')]);
    await settle(wb);
    const rt = wb.getRuntime(A('C1'));
    expect(rt.status).toBe('error');
    expect(rt.failure?.code).toBe('DIV0');
    expect(rt.failure?.sources).toContain('C1');
  });
});

describe('循环与依赖错误', () => {
  it('自引用标循环错误，且不沿旧值算出数字', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('C1', '5')]);
    await settle(wb);
    wb.applyEdits([set('C1', '=C1+1')]);
    // 微任务落地前同步可见 waiting，绝不显示旧值 5
    expect(wb.getRuntime(A('C1')).status).toBe('waiting');
    await settle(wb);
    const rt = wb.getRuntime(A('C1'));
    expect(rt.status).toBe('error');
    expect(rt.failure?.code).toBe('CYCLE');
    expect(rt.value).toBeUndefined();
  });

  it('两格循环分别显示循环错误，下游显示依赖错误', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      set('C1', '=C2*2'),
      set('C2', '=C1+3'),
      set('D1', '=C1+1'),
    ]);
    await settle(wb);
    expect(wb.getRuntime(A('C1')).failure?.code).toBe('CYCLE');
    expect(wb.getRuntime(A('C2')).failure?.code).toBe('CYCLE');
    const dep = wb.getRuntime(A('D1'));
    expect(dep.failure?.code).toBe('DEPENDENCY');
    expect(dep.failure?.sources).toContain('C1');
  });

  it('改式解除环后恢复正常求值', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('C1', '=C2*2'), set('C2', '=C1+3'), set('D1', '=C1+1')]);
    await settle(wb);
    expect(wb.getRuntime(A('D1')).status).toBe('error');
    wb.applyEdits([set('C1', '5')]);
    await settle(wb);
    expect(wb.getRuntime(A('C2')).status).toBe('ok');
    expect(toDisplayString(wb.getRuntime(A('C2')).value!)).toBe('8');
    expect(toDisplayString(wb.getRuntime(A('D1')).value!)).toBe('6');
  });

  it('结果碰巧抵消不消除引用依赖', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '1'), set('A2', '-1'), set('B1', '=A1+A2')]);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('0');
    expect(wb.dependentsOf(A('A1')).map((c) => `${c.row}:${c.col}`)).toContain('0:1');
    wb.applyEdits([set('B1', '=A1-A1')]);
    await settle(wb);
    expect(wb.dependentsOf(A('A1')).length).toBeGreaterThan(0);
  });
});

describe('批量编辑、修订与撤销重做', () => {
  it('一笔批量编辑原子提交，四套修订各自递增', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '2'), set('A2', '3'), set('B1', '=A1*A2')]);
    const r1 = wb.getSnapshot();
    expect(r1.content).toBe(1);
    expect(r1.graph).toBe(1);
    expect(r1.task).toBe(1);
    expect(r1.display).toBeGreaterThanOrEqual(1);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('6');

    wb.applyEdits([set('A1', '4'), set('A2', '5')]);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('20');
  });

  it('撤销重做恢复内容与求值', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '2'), set('B1', '=A1*10')]);
    await settle(wb);
    wb.applyEdits([set('A1', '7')]);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('70');
    expect(wb.undo()).toBe(true);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('20');
    expect(wb.redo()).toBe(true);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('70');
  });

  it('连续编辑时旧任务晚到被丢弃，不回填且最终无 waiting', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('B1', '=A1+1')]);
    wb.applyEdits([set('A1', '1')]);
    wb.applyEdits([set('A1', '2')]);
    wb.applyEdits([set('A1', '3')]);
    await settle(wb);
    const diag = wb.getDiagnostics();
    expect(diag.staleDropped).toBeGreaterThan(0);
    expect(diag.waitingCells).toBe(0);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('4');
  });
});

describe('长范围矩形与反向点查询', () => {
  it('40 个 SUM(A1:A1000)：40000 逻辑边、40 实际矩形，求和真实正确', async () => {
    const wb = new WorkbookEngine();
    const sample = buildStressSample();
    wb.replaceAll(sample.entries);
    const diag = wb.getDiagnostics();
    expect(diag.logicalEdges).toBe(40000);
    expect(diag.actualRanges).toBe(40);
    for (let r = 1; r <= 40; r++) {
      expect(toDisplayString(wb.getRuntime(A(`B${r}`)).value!)).toBe('5007.25');
    }
    // 反查 A500 的订阅者应为 B1..B40
    const subs = wb.dependentsOf(A('A500'));
    expect(subs.length).toBe(40);

    const before = diag.pointQueryVisits;
    wb.applyEdits([set('A500', '8.25')]);
    await settle(wb);
    expect(wb.getDiagnostics().pointQueryVisits).toBeGreaterThan(before);
    for (let r = 1; r <= 40; r++) {
      expect(toDisplayString(wb.getRuntime(A(`B${r}`)).value!)).toBe('5008.25');
    }

    // 缩短 B1 范围：矩形仍 40 个，逻辑边减少 500
    wb.applyEdits([set('B1', '=SUM(A1:A500)')]);
    await settle(wb);
    const d2 = wb.getDiagnostics();
    expect(d2.actualRanges).toBe(40);
    expect(d2.logicalEdges).toBe(39500);
    expect(d2.rangeRebuilds).toBeGreaterThan(0);
    // A1:A500 = (1+..+50) - 50 + 8.25 = 1275 - 50 + 8.25
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('1233.25');
  });
});

describe('工程导出导入与计算说明', () => {
  it('导出只含原输入与语义标识，重新导入重建依赖求值', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      set('A1', '0.1'),
      set('A2', '0.2'),
      set('B1', '=A1+A2'),
      set('C1', '=C1+1'),
    ]);
    await settle(wb);
    const project = exportProject(wb, '2026-12-04T00:00:00.000Z');
    expect(JSON.stringify(project)).not.toContain('runtime');
    expect(project.cells.find((c) => c.addr === 'B1')?.raw).toBe('=A1+A2');
    expect(project.cells.find((c) => c.addr === 'B1')?.semanticKey).toMatch(/^f:/);

    const restored = new WorkbookEngine();
    const { entries } = parseProject(project);
    restored.replaceAll(entries);
    expect(toDisplayString(restored.getRuntime(A('B1')).value!)).toBe('0.3');
    expect(restored.getRuntime(A('C1')).failure?.code).toBe('CYCLE');
  });

  it('计算说明分清已求值与错误且不丢原公式', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('A1', '1'), set('B1', '=A1+2'), set('B2', '=1/0')]);
    await settle(wb);
    const report = buildComputationReport(wb, '2026-12-04T00:00:00.000Z');
    const ok = report.items.find((i) => i.addr === 'B1')!;
    expect(ok.state).toBe('evaluated');
    expect(ok.formula).toBe('=A1+2');
    expect(ok.exact).toBe('3/1');
    expect(ok.steps?.length).toBeGreaterThan(0);
    const bad = report.items.find((i) => i.addr === 'B2')!;
    expect(bad.state).toBe('error');
    expect(bad.errorCode).toBe('DIV0');
    expect(bad.formula).toBe('=1/0');
    expect(report.evaluated + report.errors).toBe(report.totalFormulaCells);
  });

  it('错误格允许继续编辑并恢复', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([set('B1', '=A1+1'), set('A1', '文本')]);
    await settle(wb);
    expect(wb.getRuntime(A('B1')).failure?.code).toBe('TYPE');
    wb.applyEdits([set('A1', '9')]);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('10');
  });

  it('运行期错误与语法错误沿依赖链传播为依赖错误，解除后恢复', async () => {
    const wb = new WorkbookEngine();
    wb.applyEdits([
      set('A1', '文本'),
      set('B1', '=A1+1'), // TYPE
      set('C1', '=B1*2'), // DEPENDENCY
      set('D1', '=C1+1'), // DEPENDENCY 传递
      set('E1', '=1+'), // PARSE
      set('F1', '=E1+1'), // 依赖语法错误格
    ]);
    await settle(wb);
    expect(wb.getRuntime(A('B1')).failure?.code).toBe('TYPE');
    expect(wb.getRuntime(A('C1')).failure?.code).toBe('DEPENDENCY');
    expect(wb.getRuntime(A('C1')).failure?.sources).toContain('B1');
    expect(wb.getRuntime(A('D1')).failure?.code).toBe('DEPENDENCY');
    expect(wb.getRuntime(A('E1')).failure?.code).toBe('PARSE');
    expect(wb.getRuntime(A('F1')).failure?.code).toBe('DEPENDENCY');
    wb.applyEdits([set('A1', '3'), set('E1', '10')]);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('4');
    expect(toDisplayString(wb.getRuntime(A('C1')).value!)).toBe('8');
    expect(toDisplayString(wb.getRuntime(A('D1')).value!)).toBe('9');
    expect(toDisplayString(wb.getRuntime(A('F1')).value!)).toBe('11');
  });

  it('矩形批量填值为一笔原子编辑', async () => {
    const wb = new WorkbookEngine();
    const edits = [];
    for (let r = 0; r < 5; r++) edits.push(set(`A${r + 1}`, '2'));
    wb.applyEdits(edits);
    wb.applyEdits([set('B1', '=SUM(A1:A5)')]);
    await settle(wb);
    expect(toDisplayString(wb.getRuntime(A('B1')).value!)).toBe('10');
    expect(wb.getSnapshot().content).toBe(2);
  });
});
