/**
 * 隔离表复核：把候选赋值写入一份**全新的 WorkbookEngine**（冻结表快照），
 * 用应用真实的解析器/拓扑求值器重算全部原式，再与仿射提取器的精确预测
 * 逐格比对。候选是否成立不以线性提取器输出或最优标签为准。
 */

import type { CellAddr } from '../address';
import { formatAddr } from '../address';
import { WorkbookEngine } from '../engine';
import { cmpRational, evalAffineInt } from './affine';
import type { GoalModel } from './model';
import { toDisplayString, type Rational } from '../rational';

export interface SheetEntry {
  addr: CellAddr;
  raw: string;
}

export interface WatchedCheck {
  addr: string;
  title: string;
  kind: 'constraint' | 'cost';
  relation: string;
  formulaRaw: string;
  predictedExact: string;
  actualExact: string | null;
  actualDisplay: string;
  /** 仿射预测与隔离表真实求值是否精确一致。 */
  match: boolean;
  status: 'ok' | 'error' | 'waiting' | 'missing';
  errorLabel?: string;
  /** 以隔离表真实值按规格关系判定是否满足。 */
  relationSatisfied: boolean;
  detail: string;
}

export interface IsolatedCandidateCheck {
  values: number[];
  integerOk: boolean;
  domainOk: boolean;
  watched: WatchedCheck[];
  sheetErrors: { addr: string; code: string; label: string }[];
  /** 全部检查通过：整数、域、每条关系（真实重算且与提取一致）、费用界。 */
  ok: boolean;
  summary: string;
}

function ratText(r: Rational): string {
  return `${r.num}/${r.den}`;
}

/**
 * 在隔离引擎中重算候选：
 * 1) replaceAll 冻结表（重新解析/建图/求值，无缓存）；
 * 2) 一笔 applyEdits 写入全部变量整数 raw，recalcNow 同步重算整表；
 * 3) 读取每个约束格与费用格的真实运行值，与仿射预测精确比对；
 * 4) 汇总整表错误格。
 */
export function verifyCandidateOnIsolatedTable(
  entries: SheetEntry[],
  model: GoalModel,
  values: number[],
): IsolatedCandidateCheck {
  const integerOk = values.every((v) => Number.isInteger(v));
  const domainOk =
    integerOk &&
    model.vars.every((v, i) => {
      const x = values[i];
      return typeof x === 'number' && x >= v.lo && x <= v.hi;
    });

  // 非整数赋值（例如导入文件里混入的小数/取整近似数）直接判失败，
  // 绝不进入 BigInt 转换或把它当完成候选。
  if (!integerOk) {
    return {
      values: [...values],
      integerOk: false,
      domainOk: false,
      watched: [],
      sheetErrors: [],
      ok: false,
      summary: `候选赋值包含非整数：[${values.join(', ')}]；订单数量模式只接受整数变量，导入端不得把小数解或四舍五入近似数当完成。`,
    };
  }

  const isolated = new WorkbookEngine();
  isolated.replaceAll(entries.map((e) => ({ addr: { ...e.addr }, raw: e.raw })));

  if (integerOk) {
    const edits = model.vars.map((v, i) => ({ addr: { ...v.addr }, raw: String(values[i]) }));
    isolated.applyEdits(edits);
    isolated.recalcNow();
  }

  const watched: WatchedCheck[] = [];

  const checkWatched = (
    addr: CellAddr,
    title: string,
    kind: 'constraint' | 'cost',
    relation: WatchedCheck['relation'],
    expr: GoalModel['constraints'][number]['expr'] | GoalModel['cost']['expr'],
    target: Rational,
  ): void => {
    const content = isolated.getContent(addr);
    const rt = isolated.getRuntime(addr);
    const predicted = evalAffineInt(expr, values);
    const predictedExact = ratText(predicted);

    if (rt.status === 'error') {
      watched.push({
        addr: formatAddr(addr),
        title,
        kind,
        relation,
        formulaRaw: content?.raw ?? '',
        predictedExact,
        actualExact: null,
        actualDisplay: '错误',
        match: false,
        status: 'error',
        errorLabel: rt.failure?.label ?? '错误',
        relationSatisfied: false,
        detail: `隔离表重算该格为 ${rt.failure?.label ?? '错误'}：${rt.failure?.detail ?? ''}`,
      });
      return;
    }
    if (rt.status === 'waiting' || !rt.value) {
      watched.push({
        addr: formatAddr(addr),
        title,
        kind,
        relation,
        formulaRaw: content?.raw ?? '',
        predictedExact,
        actualExact: null,
        actualDisplay: '未完成',
        match: false,
        status: 'waiting',
        relationSatisfied: false,
        detail: '隔离表重算后该格仍未确认',
      });
      return;
    }

    const actual = rt.value;
    const match = actual.num === predicted.num && actual.den === predicted.den;
    let relationSatisfied: boolean;
    if (relation === 'eq') relationSatisfied = actual.num === target.num && actual.den === target.den;
    else if (relation === 'le' || relation === 'cost-cap') relationSatisfied = cmpRational(actual, target) <= 0;
    else relationSatisfied = cmpRational(actual, target) >= 0;

    watched.push({
      addr: formatAddr(addr),
      title,
      kind,
      relation,
      formulaRaw: content?.raw ?? '',
      predictedExact,
      actualExact: ratText(actual),
      actualDisplay: toDisplayString(actual),
      match,
      status: 'ok',
      relationSatisfied,
      detail: `隔离表原式重算 = ${ratText(actual)}（显示 ${toDisplayString(actual)}）；仿射提取预测 = ${predictedExact}；${
        match ? '精确一致' : '不一致！提取器与真实公式语义存在偏差'
      }；对目标 ${ratText(target)} 的关系判定：${relationSatisfied ? '满足' : '不满足'}`,
    });
  };

  for (const cm of model.constraints) {
    checkWatched(cm.spec.addr, cm.spec.name?.trim() || '约束', 'constraint', cm.spec.relation, cm.expr, cm.target);
  }
  checkWatched(model.cost.spec.addr, '费用', 'cost', 'cost-cap', model.cost.expr, model.cost.cap);

  const sheetErrors: { addr: string; code: string; label: string }[] = [];
  for (const c of isolated.allContents()) {
    if (c.kind !== 'formula') continue;
    const rt = isolated.getRuntime(c.addr);
    if (rt.status === 'error' && rt.failure) {
      sheetErrors.push({ addr: formatAddr(c.addr), code: rt.failure.code, label: rt.failure.label });
    }
  }

  const watchedOk = watched.every((w) => w.status === 'ok' && w.match && w.relationSatisfied);
  const ok = integerOk && domainOk && watchedOk;
  const summary = ok
    ? `隔离表重算通过：${values.length} 个变量均为整数且在域内，${watched.length} 个公式格的真实求值与仿射语义精确一致，全部关系与费用界成立；整表另有 ${sheetErrors.length} 个无关/既有错误格。`
    : `隔离表复核未通过：整数=${integerOk}，域=${domainOk}，观察格全部一致且满足=${watchedOk}；整表错误格 ${sheetErrors.length} 个。`;

  return { values: [...values], integerOk, domainOk, watched, sheetErrors, ok, summary };
}
