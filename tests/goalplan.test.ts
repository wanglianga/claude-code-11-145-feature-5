import { describe, expect, it } from 'vitest';
import { parseAddr } from '../src/core/address';
import { WorkbookEngine } from '../src/core/engine';
import { exportProject } from '../src/core/serialize';
import {
  buildGoalModel,
  GoalBuildError,
  type GoalSpec,
} from '../src/core/goalplan/model';
import { solveGoalModel } from '../src/core/goalplan/solver';
import { verifyCandidateOnIsolatedTable } from '../src/core/goalplan/verify';
import {
  buildGoalPlanDocument,
  parseGoalPlanDocument,
  reverifyGoalPlanDocument,
  fingerprintEntries,
} from '../src/core/goalplan/document';
import {
  GOAL_SCENARIOS,
  GOAL_LAYOUT,
  getGoalScenario,
} from '../src/core/goalplan/scenarios';
import type { AffineReject } from '../src/core/goalplan/affine';

/** 从 buildGoalModel 抛出的错误中取出 AFFINE 拒绝（带类型收窄）。 */
function affineRejectOf(e: unknown): AffineReject {
  const ge = e as GoalBuildError;
  const issue = ge.issues.find((i): i is Extract<(typeof ge.issues)[number], { kind: 'AFFINE' }> => i.kind === 'AFFINE');
  if (!issue) throw new Error(`期望 AFFINE 问题，实际：${ge.message}`);
  return issue.reject;
}

const A = (label: string) => parseAddr(label)!;

function runScenario(id: string) {
  const scenario = getGoalScenario(id)!;
  const engine = new WorkbookEngine();
  engine.replaceAll(scenario.entries);
  const model = buildGoalModel(engine, scenario.spec);
  const result = solveGoalModel(model);
  return { scenario, engine, model, result };
}

/** 只装载场景表，不构建模型（用于预期构建被拒绝的场景）。 */
function loadScenario(id: string) {
  const scenario = getGoalScenario(id)!;
  const engine = new WorkbookEngine();
  engine.replaceAll(scenario.entries);
  return { scenario, engine };
}

function keyOf(values: number[]): string {
  return values.join(',');
}

describe('整数目标规划：题目标准示例', () => {
  it('改动优先得 (3,1) 改动1 费用7；节费优先得 (0,4) 改动7 费用4', () => {
    const { model, result } = runScenario('goal-example');
    expect(result.exhaustive).toBe(true);
    expect(result.budgetExhausted).toBe(false);
    expect(result.feasibleCount).toBe(5);

    expect(result.bestChangeFirst?.values).toEqual([3, 1]);
    expect(result.bestChangeFirst?.changeTotal).toBe(1n);
    expect(`${result.bestChangeFirst?.cost.num}/${result.bestChangeFirst?.cost.den}`).toBe('7/1');
    expect(result.bestChangeFirstOptimal).toBe(true);

    expect(result.bestCostFirst?.values).toEqual([0, 4]);
    expect(result.bestCostFirst?.changeTotal).toBe(7n);
    expect(`${result.bestCostFirst?.cost.num}/${result.bestCostFirst?.cost.den}`).toBe('4/1');
    expect(result.bestCostFirstOptimal).toBe(true);

    // 仿射语义确实从单元格公式算出，而不是题目硬编码
    expect(model.constraints[0].math).toBe('B3 + B4');
    expect(model.cost.math).toBe('2·B3 + B4');

    // 证据包含搜索范围、计数与最优性依据
    expect(result.optimalityBasis).toContain('穷尽');
    expect(result.boxSize).toBe(36n);
    expect(result.candidates.some((c) => keyOf(c.values) === '3,1')).toBe(true);
    expect(result.candidates.some((c) => keyOf(c.values) === '0,4')).toBe(true);
  });

  it('每个候选的逐条余量在精确有理数上全部满足', () => {
    const { result } = runScenario('goal-example');
    for (const c of result.candidates) {
      expect(c.lines.every((l) => l.satisfied)).toBe(true);
      const eq = c.lines.find((l) => l.addr === 'B6')!;
      expect(eq.relation).toBe('eq');
      expect(eq.deviation.num).toBe(0n);
    }
  });
});

describe('仿射提取：可证明性与定位', () => {
  it('有理常量乘变量、变量加减、沿依赖与 SUM 展开均接受', () => {
    const engine = new WorkbookEngine();
    engine.replaceAll([
      { addr: A('B1'), raw: '3' }, // x
      { addr: A('B2'), raw: '0' }, // y
      { addr: A('C1'), raw: '2' }, // 冻结数值，参与 SUM(B1:C1)
      { addr: A('D1'), raw: '=B1*2' }, // 依赖 x 的公式
      { addr: A('D2'), raw: '=B2+1' }, // 依赖 y 的公式
      { addr: A('B5'), raw: '=SUM(D1:D2)' }, // 沿公式依赖展开
      { addr: A('B6'), raw: '=SUM(B1:C1)' }, // 变量 + 冻结数值
      { addr: A('B7'), raw: '=B1/2' }, // 变量除以有理常量
      { addr: A('B8'), raw: '=B1+B2' }, // 费用
    ]);
    const spec: GoalSpec = {
      variables: [
        { addr: A('B1'), name: 'x', min: 0, max: 5, locked: false },
        { addr: A('B2'), name: 'y', min: 0, max: 5, locked: false },
      ],
      constraints: [
        { id: 'c1', addr: A('B5'), relation: 'eq', targetText: '7' },
        { id: 'c2', addr: A('B6'), relation: 'eq', targetText: '5' },
        { id: 'c3', addr: A('B7'), relation: 'eq', targetText: '1.5' },
      ],
      cost: { addr: A('B8'), capText: '10' },
      criterion: 'change-first',
      tieBreak: 'declaration-value-vector',
      leafBudget: 1000,
    };
    const model = buildGoalModel(engine, spec);
    expect(model.constraints[0].math).toBe('2·B1 + B2 + 1');
    expect(model.constraints[1].math).toBe('B1 + 2');
    expect(model.constraints[2].math).toBe('(1/2)·B1');
    expect(model.constraints[2].expr.coef[0].num).toBe(1n);
    expect(model.constraints[2].expr.coef[0].den).toBe(2n);

    // 当前原计划 (3,0) 本身满足全部关系 → 主推荐改动为 0
    const result = solveGoalModel(model);
    expect(result.exhaustive).toBe(true);
    expect(result.bestChangeFirst?.values).toEqual([3, 0]);
    expect(result.bestChangeFirst?.changeTotal).toBe(0n);
  });

  it('变量×变量拒绝并把位置定位到 * 运算符', () => {
    const { engine, scenario } = loadScenario('goal-mul');
    expect(() => buildGoalModel(engine, scenario.spec)).toThrow(GoalBuildError);
    try {
      buildGoalModel(engine, scenario.spec);
      throw new Error('应当抛出');
    } catch (e) {
      const reject = affineRejectOf(e);
      expect(reject.code).toBe('VAR_MULTIPLY');
      expect(reject.formulaAddr).toBe('B6');
      expect(reject.spanText).toBe('*');
      expect(reject.formulaRaw.slice(reject.start, reject.end)).toBe('*');
    }
  });

  it('变量作分母拒绝并定位到 /；经被引用公式时定位到该公式内运算', () => {
    const { engine, scenario } = loadScenario('goal-denom');
    try {
      buildGoalModel(engine, scenario.spec);
      throw new Error('应当抛出');
    } catch (e) {
      const reject = affineRejectOf(e);
      expect(reject.code).toBe('VAR_DENOMINATOR');
      expect(reject.formulaAddr).toBe('B6');
      expect(reject.spanText).toBe('/');
      expect(reject.formulaRaw.slice(reject.start, reject.end)).toBe('/');
    }

    // 间接：约束格 B6 只引用 D1，D1 内为 =B1/B2（B2 是变量）
    const wb = new WorkbookEngine();
    wb.replaceAll([
      { addr: A('B1'), raw: '3' },
      { addr: A('B2'), raw: '0' },
      { addr: A('D1'), raw: '=B1/B2' },
      { addr: A('B6'), raw: '=D1' },
      { addr: A('B7'), raw: '=B1' },
    ]);
    const spec: GoalSpec = {
      variables: [
        { addr: A('B1'), name: 'x', min: 0, max: 5, locked: false },
        { addr: A('B2'), name: 'y', min: 0, max: 5, locked: false },
      ],
      constraints: [{ id: 'c1', addr: A('B6'), relation: 'eq', targetText: '1' }],
      cost: { addr: A('B7'), capText: '10' },
      criterion: 'change-first',
      tieBreak: 'declaration-value-vector',
      leafBudget: 1000,
    };
    try {
      buildGoalModel(wb, spec);
      throw new Error('应当拒绝');
    } catch (e) {
      const reject = affineRejectOf(e);
      // 分母含变量优先于常量除零判定
      expect(reject.code).toBe('VAR_DENOMINATOR');
      expect(reject.formulaAddr).toBe('D1');
      expect(reject.spanText).toBe('/');
    }
  });

  it('文本叶与解析失败给出可定位拒绝', () => {
    const wb = new WorkbookEngine();
    wb.replaceAll([
      { addr: A('B1'), raw: '3' },
      { addr: A('B2'), raw: '待核价' },
      { addr: A('B6'), raw: '=B1+B2' },
      { addr: A('B7'), raw: '=B1' },
    ]);
    const spec: GoalSpec = {
      variables: [{ addr: A('B1'), name: 'x', min: 0, max: 5, locked: false }],
      constraints: [{ id: 'c1', addr: A('B6'), relation: 'eq', targetText: '4' }],
      cost: { addr: A('B7'), capText: '10' },
      criterion: 'change-first',
      tieBreak: 'declaration-value-vector',
      leafBudget: 1000,
    };
    expect(() => buildGoalModel(wb, spec)).toThrow(/文本/);
  });

  it('费用在域内可能为负时拒绝（非负费用公式证明）', () => {
    const wb = new WorkbookEngine();
    wb.replaceAll([
      { addr: A('B1'), raw: '3' },
      { addr: A('B6'), raw: '=B1+1' },
      { addr: A('B7'), raw: '=-B1' },
    ]);
    const spec: GoalSpec = {
      variables: [{ addr: A('B1'), name: 'x', min: 0, max: 5, locked: false }],
      constraints: [{ id: 'c1', addr: A('B6'), relation: 'eq', targetText: '4' }],
      cost: { addr: A('B7'), capText: '10' },
      criterion: 'change-first',
      tieBreak: 'declaration-value-vector',
      leafBudget: 1000,
    };
    try {
      buildGoalModel(wb, spec);
      throw new Error('应当拒绝');
    } catch (e) {
      const issue = (e as GoalBuildError).issues.find((i) => i.kind === 'COST_NONNEG');
      expect(issue).toBeDefined();
    }
  });
});

describe('关键情形：奇偶 / 锁冲突 / 同费多解 / 预算', () => {
  it('奇偶场景：穷尽后 0 整数解，但存在满足全部关系的分数见证', () => {
    const { result } = runScenario('goal-parity');
    expect(result.exhaustive).toBe(true);
    expect(result.feasibleCount).toBe(0);
    expect(result.bestChangeFirst).toBeNull();
    expect(result.diagnosis).not.toBeNull();
    const w = result.fractionalWitness!;
    expect(w).not.toBeNull();
    expect(w.satisfiesAll).toBe(true);
    const point = w.point.map((r) => `${r.num}/${r.den}`).sort();
    expect(point).toContain('3/2');
    expect(w.note).toContain('分数松弛');
  });

  it('锁值冲突：诊断出单点区间矛盾与当前违例', () => {
    const { result } = runScenario('goal-lock');
    expect(result.exhaustive).toBe(true);
    expect(result.feasibleCount).toBe(0);
    expect(result.diagnosis).not.toBeNull();
    expect(result.diagnosis!.intervalContradictions.length).toBeGreaterThanOrEqual(1);
    const c = result.diagnosis!.intervalContradictions.find((x) => x.addr === 'B6')!;
    expect(c.reason).toContain('[3/1, 3/1]');
    expect(result.diagnosis!.currentViolations.some((l) => l.addr === 'B6')).toBe(true);
  });

  it('同费多解：(3,1) 与 (4,0) 并列时按声明顺序值向量裁决', () => {
    const { result } = runScenario('goal-tie');
    expect(result.bestChangeFirst?.values).toEqual([3, 1]);
    const keys = result.candidates.map((c) => keyOf(c.values));
    expect(keys).toContain('4,0');
    const tie = result.candidates.find((c) => keyOf(c.values) === '4,0')!;
    expect(tie.changeTotal).toBe(1n);
    expect(`${tie.cost.num}/${tie.cost.den}`).toBe('8/1');
  });

  it('预算用尽只给预览且不宣称最优、不判无解', () => {
    const { model } = runScenario('goal-example');
    // DFS 升序：前 6 个叶为 (0,0)..(0,5)，其中第 5 个 (0,4) 合规
    const limited = solveGoalModel(model, { leafBudget: 6, nodeBudget: 10_000 });
    expect(limited.budgetExhausted).toBe(true);
    expect(limited.exhaustive).toBe(false);
    expect(limited.bestChangeFirstOptimal).toBe(false);
    expect(limited.bestCostFirstOptimal).toBe(false);
    expect(limited.diagnosis).toBeNull();
    expect(limited.optimalityBasis).toContain('不能标记为全局最优');
    expect(limited.feasibleCount).toBeGreaterThanOrEqual(1);
    expect(limited.bestChangeFirst?.values).toEqual([0, 4]);
  });
});

describe('隔离表重算与文档导入复核', () => {
  it('候选在全新引擎中重算全部原式，与仿射预测精确一致', () => {
    const { model, scenario } = runScenario('goal-example');
    const entries = scenario.entries;
    const good = verifyCandidateOnIsolatedTable(entries, model, [3, 1]);
    expect(good.ok).toBe(true);
    expect(good.integerOk).toBe(true);
    expect(good.domainOk).toBe(true);
    for (const w of good.watched) {
      expect(w.status).toBe('ok');
      expect(w.match).toBe(true);
      expect(w.relationSatisfied).toBe(true);
    }
    const wrong = verifyCandidateOnIsolatedTable(entries, model, [3, 0]);
    expect(wrong.ok).toBe(false);
    const eq = wrong.watched.find((w) => w.addr === 'B6')!;
    expect(eq.actualExact).toBe('3/1');
    expect(eq.predictedExact).toBe('3/1');
    expect(eq.match).toBe(true); // 提取器与真实公式仍一致
    expect(eq.relationSatisfied).toBe(false); // 但不满足 x+y=4
  });

  it('导出四段文档 → JSON 往返 → 导入端重新核验通过且最优可复现', () => {
    const { engine, model, result, scenario } = runScenario('goal-example');
    const frozenProject = exportProject(engine, '2026-12-04T00:00:00.000Z');
    const doc = buildGoalPlanDocument({
      spec: scenario.spec,
      model,
      result,
      frozenProject,
      nowIso: '2026-12-04T00:00:00.000Z',
    });
    const json = JSON.parse(JSON.stringify(doc)) as unknown;
    const parsed = parseGoalPlanDocument(json);
    expect(parsed.format).toBe('local-formula-spreadsheet/goal-plan');
    expect(parsed.spec.variables).toHaveLength(2);
    expect(parsed.frozenTable.cells.length).toBe(frozenProject.cells.length);
    expect(parsed.evidence?.exhaustive).toBe(true);
    expect(parsed.candidates.length).toBeGreaterThan(0);
    // 四节分离
    expect(parsed.spec).toBeTruthy();
    expect(parsed.frozenTable).toBeTruthy();
    expect(parsed.evidence).toBeTruthy();
    expect(parsed.applicationPlan).toBeNull();

    const report = reverifyGoalPlanDocument(parsed);
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.resolver?.bestChangeFirstKey).toBe('3,1');
    expect(report.resolver?.bestCostFirstKey).toBe('0,4');
    expect(report.candidateReports.every((r) => r.ok)).toBe(true);

    // 篡改一个候选为非整数（取整近似数/分数）必须被导入端拒绝
    const tampered = JSON.parse(JSON.stringify(parsed)) as ReturnType<typeof parseGoalPlanDocument>;
    tampered.candidates[0].values = [1.5, 1];
    const report2 = reverifyGoalPlanDocument(tampered);
    expect(report2.ok).toBe(false);
    expect(report2.errors.length).toBeGreaterThan(0);

    // 篡改最优标签但候选本身仍合规时，穷尽性复现会发现键不一致
    const relabeled = JSON.parse(JSON.stringify(parsed)) as ReturnType<typeof parseGoalPlanDocument>;
    relabeled.evidence!.bestChangeFirstKey = '0,4';
    const report3 = reverifyGoalPlanDocument(relabeled);
    expect(report3.ok).toBe(false);
  });

  it('指纹随原表变化而变化', () => {
    const e1 = [{ addr: A('B3'), raw: '3' }];
    const e2 = [{ addr: A('B3'), raw: '4' }];
    expect(fingerprintEntries(e1)).not.toBe(fingerprintEntries(e2));
  });
});

describe('场景清单完整性', () => {
  it('六个场景全部可构建；拒绝类场景产出对应 rejectCode', () => {
    expect(GOAL_SCENARIOS).toHaveLength(6);
    for (const s of GOAL_SCENARIOS) {
      const engine = new WorkbookEngine();
      engine.replaceAll(s.entries);
      if (s.expected.rejectCode) {
        expect(() => buildGoalModel(engine, s.spec)).toThrow(GoalBuildError);
      } else {
        const model = buildGoalModel(engine, s.spec);
        const result = solveGoalModel(model);
        if (s.expected.changeFirst) {
          expect(result.bestChangeFirst?.values).toEqual(s.expected.changeFirst);
        }
      }
    }
    expect(GOAL_LAYOUT.x).toEqual(A('B3'));
  });
});
