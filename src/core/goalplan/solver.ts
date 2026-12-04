/**
 * 整数目标规划 —— 精确整数搜索。
 *
 * 方法：按变量声明顺序的 DFS 枚举有效整数域（锁定变量域退化为单点），
 * 每个前缀用**精确有理数区间**做可靠剪枝（任一约束/费用界的可达区间
 * 与目标不相交即剪枝）；叶节点用精确有理比较核验全部关系与费用界。
 *
 * 一次搜索同时得到两条词典序最优：
 *   - change-first（应用固定主准则）：(Σ|x_i-c_i|, 真实费用, x_声明顺序) 最小
 *   - cost-first（对照）：(真实费用, Σ|x_i-c_i|, x_声明顺序) 最小
 * 完全并列时由声明顺序的值向量升序裁决。
 *
 * 预算用尽时只返回已预览合规候选并明确 `exhaustive=false`；
 * 只有完整枚举（或经可靠剪枝覆盖全盒）后零候选才能诊断无解。
 */

import {
  cmpRational,
  type AffineExpr,
} from './affine';
import {
  evaluateAssignment,
  diagnoseInfeasible,
  findFractionalWitness,
  type FractionalWitness,
  type GoalModel,
  type InfeasibilityDiagnosis,
  type MarginLine,
} from './model';
import {
  add,
  isZero,
  makeRational,
  mul,
  toDisplayString,
  type Rational,
} from '../rational';

export interface Candidate {
  /** 各变量赋值，下标与变量声明顺序对齐（整数）。 */
  values: number[];
  /** 每个变量相对当前原计划的绝对改动。 */
  changes: number[];
  /** 总绝对改动（精确整数 bigint）。 */
  changeTotal: bigint;
  /** 真实费用（精确有理数，由原始公式仿射语义算出）。 */
  cost: Rational;
  /** 逐条约束/费用余量（精确）。 */
  lines: MarginLine[];
}

interface LiteCandidate {
  values: number[];
  changes: number[];
  changeTotal: bigint;
  cost: Rational;
}

export type StopReason = 'completed' | 'leaf-budget' | 'node-budget';

export interface SolveResult {
  exhaustive: boolean;
  budgetExhausted: boolean;
  stopReason: StopReason;
  boxSize: bigint;
  nodesVisited: number;
  leavesExamined: number;
  prunedByInterval: number;
  feasibleCount: number;
  budgetLeaves: number;
  budgetNodes: number;
  stoppedPath: number[] | null;
  bestChangeFirst: Candidate | null;
  bestCostFirst: Candidate | null;
  bestChangeFirstOptimal: boolean;
  bestCostFirstOptimal: boolean;
  /** 供列表点击的合规候选（按主准则排序后的前若干个，含两个最优）。 */
  candidates: Candidate[];
  optimalityBasis: string;
  fractionalWitness: FractionalWitness | null;
  diagnosis: InfeasibilityDiagnosis | null;
}

export interface SolveOptions {
  leafBudget?: number;
  /** 节点预算；默认随叶预算推导。 */
  nodeBudget?: number;
  /** 预览候选列表上限。 */
  previewCap?: number;
}

const DEFAULT_LEAF_BUDGET = 500_000;
const DEFAULT_PREVIEW_CAP = 200;

function ratInt(v: number): Rational {
  return makeRational(BigInt(v), 1n);
}

function cmpChangeFirst(a: LiteCandidate, b: LiteCandidate): number {
  if (a.changeTotal !== b.changeTotal) return a.changeTotal < b.changeTotal ? -1 : 1;
  const c = cmpRational(a.cost, b.cost);
  if (c !== 0) return c;
  for (let i = 0; i < a.values.length; i++) {
    if (a.values[i] !== b.values[i]) return a.values[i] < b.values[i] ? -1 : 1;
  }
  return 0;
}

function cmpCostFirst(a: LiteCandidate, b: LiteCandidate): number {
  const c = cmpRational(a.cost, b.cost);
  if (c !== 0) return c;
  if (a.changeTotal !== b.changeTotal) return a.changeTotal < b.changeTotal ? -1 : 1;
  for (let i = 0; i < a.values.length; i++) {
    if (a.values[i] !== b.values[i]) return a.values[i] < b.values[i] ? -1 : 1;
  }
  return 0;
}

interface Watch {
  expr: AffineExpr;
  target: Rational;
  relation: 'eq' | 'le' | 'ge' | 'cost-cap';
}

/** 叶节点紧凑精确核验：只算值与布尔，不构造展示对象。 */
function compactCheck(model: GoalModel, values: number[]): { ok: boolean; cost: Rational } {
  for (const cm of model.constraints) {
    const v = evalAffineIntLocal(cm.expr, values);
    const t = cm.target;
    if (cm.spec.relation === 'eq') {
      if (!(v.num === t.num && v.den === t.den)) return { ok: false, cost: { num: 0n, den: 1n } };
    } else if (cm.spec.relation === 'le') {
      if (cmpRational(v, t) > 0) return { ok: false, cost: { num: 0n, den: 1n } };
    } else if (cmpRational(v, t) < 0) {
      return { ok: false, cost: { num: 0n, den: 1n } };
    }
  }
  const cost = evalAffineIntLocal(model.cost.expr, values);
  if (cmpRational(cost, model.cost.cap) > 0) return { ok: false, cost };
  if (cost.num < 0n) return { ok: false, cost }; // 双保险：模型已证明域内非负
  return { ok: true, cost };
}

function evalAffineIntLocal(e: AffineExpr, values: number[]): Rational {
  let r = e.c;
  for (let i = 0; i < e.coef.length; i++) {
    r = add(r, mul(e.coef[i], ratInt(values[i])));
  }
  return r;
}

export function solveGoalModel(model: GoalModel, options: SolveOptions = {}): SolveResult {
  const leafBudget = options.leafBudget ?? DEFAULT_LEAF_BUDGET;
  const nodeBudget = options.nodeBudget ?? leafBudget * 4 + 200_000;
  const previewCap = options.previewCap ?? DEFAULT_PREVIEW_CAP;
  const n = model.vars.length;
  const lo = model.vars.map((v) => v.lo);
  const hi = model.vars.map((v) => v.hi);
  const current = model.vars.map((v) => v.currentInt);

  const boxSize = model.vars.reduce((acc, v) => acc * BigInt(v.hi - v.lo + 1), 1n);

  const watches: Watch[] = [
    ...model.constraints.map((cm) => ({
      expr: cm.expr,
      target: cm.target,
      relation: cm.spec.relation as RelationLike,
    })),
    { expr: model.cost.expr, target: model.cost.cap, relation: 'cost-cap' as const },
  ];

  const values = new Array<number>(n).fill(lo[0] ?? 0);
  let nodesVisited = 0;
  let leavesExamined = 0;
  let prunedByInterval = 0;
  let feasibleCount = 0;
  let budgetHit = false;
  let stopReason: StopReason = 'completed';
  let stoppedPath: number[] | null = null;

  let bestCF: LiteCandidate | null = null;
  let bestCost: LiteCandidate | null = null;
  const preview: LiteCandidate[] = [];
  const seenKeys = new Set<string>();

  /** 前缀 [0,k) 已赋值时，所有观察式在剩余域上的精确可达区间剪枝。 */
  const intervalFeasible = (k: number): boolean => {
    for (const w of watches) {
      let low = w.expr.c;
      let high = w.expr.c;
      for (let i = 0; i < k; i++) {
        const p = mul(w.expr.coef[i], ratInt(values[i]));
        low = add(low, p);
        high = add(high, p);
      }
      for (let i = k; i < n; i++) {
        const a = w.expr.coef[i];
        if (isZero(a)) continue;
        const pLo = mul(a, ratInt(lo[i]));
        const pHi = mul(a, ratInt(hi[i]));
        if (cmpRational(pLo, pHi) <= 0) {
          low = add(low, pLo);
          high = add(high, pHi);
        } else {
          low = add(low, pHi);
          high = add(high, pLo);
        }
      }
      if (w.relation === 'eq') {
        if (cmpRational(w.target, low) < 0 || cmpRational(w.target, high) > 0) return false;
      } else if (w.relation === 'le' || w.relation === 'cost-cap') {
        if (cmpRational(low, w.target) > 0) return false;
      } else if (cmpRational(high, w.target) < 0) {
        return false;
      }
    }
    return true;
  };

  const remember = (lite: LiteCandidate): void => {
    if (!bestCF || cmpChangeFirst(lite, bestCF) < 0) bestCF = lite;
    if (!bestCost || cmpCostFirst(lite, bestCost) < 0) bestCost = lite;
    const key = lite.values.join(',');
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      if (preview.length < previewCap) preview.push(lite);
    }
  };

  const dfs = (k: number): void => {
    if (budgetHit) return;
    nodesVisited++;
    if (nodesVisited > nodeBudget) {
      budgetHit = true;
      stopReason = 'node-budget';
      stoppedPath = values.slice(0, k);
      return;
    }

    if (k === n) {
      if (leavesExamined >= leafBudget) {
        budgetHit = true;
        stopReason = 'leaf-budget';
        stoppedPath = [...values];
        return;
      }
      leavesExamined++;
      const out = compactCheck(model, values);
      if (!out.ok) return;
      feasibleCount++;
      const changes = values.map((v, i) => Math.abs(v - current[i]));
      const changeTotal = changes.reduce((acc, d) => acc + BigInt(d), 0n);
      remember({ values: [...values], changes, changeTotal, cost: out.cost });
      return;
    }

    // 区间剪枝：必要条件，剪去的分支不可能含任何合规候选
    if (!intervalFeasible(k)) {
      prunedByInterval++;
      return;
    }

    for (let v = lo[k]; v <= hi[k]; v++) {
      values[k] = v;
      dfs(k + 1);
      if (budgetHit) return;
    }
  };

  dfs(0);

  const exhaustive = !budgetHit;
  const toCandidate = (lite: LiteCandidate): Candidate => {
    const full = evaluateAssignment(model, lite.values);
    return {
      values: [...lite.values],
      changes: [...lite.changes],
      changeTotal: lite.changeTotal,
      cost: full.cost,
      lines: full.lines,
    };
  };

  // 预览列表：按主准则排序，保留前若干；确保两个词典序最优都在列表中
  const sortedPreview = [...preview].sort(cmpChangeFirst);
  const candidateMap = new Map<string, Candidate>();
  const pushCandidate = (lite: LiteCandidate | null): void => {
    if (!lite) return;
    const key = lite.values.join(',');
    if (!candidateMap.has(key)) candidateMap.set(key, toCandidate(lite));
  };
  for (const lite of sortedPreview.slice(0, Math.min(60, sortedPreview.length))) pushCandidate(lite);
  pushCandidate(bestCF);
  pushCandidate(bestCost);
  const candidates = [...candidateMap.values()].sort((a, b) =>
    cmpChangeFirst(
      { values: a.values, changes: a.changes, changeTotal: a.changeTotal, cost: a.cost },
      { values: b.values, changes: b.changes, changeTotal: b.changeTotal, cost: b.cost },
    ),
  );

  const bestChangeFirst = bestCF ? toCandidate(bestCF) : null;
  const bestCostFirst = bestCost ? toCandidate(bestCost) : null;

  const fractionalWitness = findFractionalWitness(model);
  const diagnosis = exhaustive && feasibleCount === 0 ? diagnoseInfeasible(model) : null;

  const basis = buildBasisText({
    exhaustive,
    stopReason,
    boxSize,
    nodesVisited,
    leavesExamined,
    prunedByInterval,
    feasibleCount,
    leafBudget,
    nodeBudget,
    bestChangeFirst,
    bestCostFirst,
  });

  return {
    exhaustive,
    budgetExhausted: budgetHit,
    stopReason,
    boxSize,
    nodesVisited,
    leavesExamined,
    prunedByInterval,
    feasibleCount,
    budgetLeaves: leafBudget,
    budgetNodes: nodeBudget,
    stoppedPath,
    bestChangeFirst,
    bestCostFirst,
    bestChangeFirstOptimal: exhaustive && bestChangeFirst !== null,
    bestCostFirstOptimal: exhaustive && bestCostFirst !== null,
    candidates,
    optimalityBasis: basis,
    fractionalWitness,
    diagnosis,
  };
}

type RelationLike = 'eq' | 'le' | 'ge';

function buildBasisText(p: {
  exhaustive: boolean;
  stopReason: StopReason;
  boxSize: bigint;
  nodesVisited: number;
  leavesExamined: number;
  prunedByInterval: number;
  feasibleCount: number;
  leafBudget: number;
  nodeBudget: number;
  bestChangeFirst: Candidate | null;
  bestCostFirst: Candidate | null;
}): string {
  const vec = (c: Candidate | null): string =>
    c ? `(${c.values.join(', ')})，总改动 ${c.changeTotal.toString()}，费用 ${toDisplayString(c.cost)}（${c.cost.num}/${c.cost.den}）` : '无';
  if (p.exhaustive) {
    return (
      `最优性依据（穷尽枚举 + 可靠区间剪枝）：有效整数域笛卡尔积共 ${p.boxSize.toString()} 个组合，` +
      `DFS 按变量声明顺序、每格自下界向上界枚举；实际访问节点 ${p.nodesVisited} 个、完整赋值 ${p.leavesExamined} 个，` +
      `精确有理区间剪枝排除 ${p.prunedByInterval} 个不可能满足任一公式关系/费用界的前缀（区间条件是可行性的必要条件，剪枝不丢解）。` +
      `共核验出 ${p.feasibleCount} 个同时满足全部约束与费用界的合规候选。` +
      `主推荐（改动最小优先）按词典序 (总绝对改动, 真实费用, 声明顺序值向量) 取最小：${vec(p.bestChangeFirst)}，` +
      `全部组合均已检查或被可靠剪枝覆盖，故为全局最优。` +
      `节费对照（费用优先）：${vec(p.bestCostFirst)}，同为全局最优。`
    );
  }
  const budgetName = p.stopReason === 'leaf-budget' ? `叶节点预算 ${p.leafBudget}` : `节点预算 ${p.nodeBudget}`;
  return (
    `预算未尽全部搜索：触发${budgetName}后停止（已访问节点 ${p.nodesVisited}、完整赋值 ${p.leavesExamined}、区间剪枝 ${p.prunedByInterval}），` +
    `已预览合规候选 ${p.feasibleCount} 个。下列最佳候选仅是「已搜索范围内的最佳完整候选」，` +
    `不能标记为全局最优，也不能据此断言整数无解；可提高预算或缩小域后重新搜索。` +
    `当前已预览的改动优先最佳：${vec(p.bestChangeFirst)}；节费优先最佳：${vec(p.bestCostFirst)}。`
  );
}

// —— JSON 安全的证据/候选序列化（导出与导入复核使用） ——

export interface MarginLineData {
  id: string;
  addr: string;
  title: string;
  kind: 'constraint' | 'cost';
  relation: string;
  exprMath: string;
  valueExact: string;
  valueDisplay: string;
  targetExact: string;
  targetDisplay: string;
  deviationExact: string;
  slackExact: string;
  satisfied: boolean;
  text: string;
}

export function marginLineToData(l: MarginLine): MarginLineData {
  return {
    id: l.id,
    addr: l.addr,
    title: l.title,
    kind: l.kind,
    relation: l.relation,
    exprMath: l.exprMath,
    valueExact: `${l.value.num}/${l.value.den}`,
    valueDisplay: toDisplayString(l.value),
    targetExact: `${l.target.num}/${l.target.den}`,
    targetDisplay: toDisplayString(l.target),
    deviationExact: `${l.deviation.num}/${l.deviation.den}`,
    slackExact: `${l.slack.num}/${l.slack.den}`,
    satisfied: l.satisfied,
    text: l.text,
  };
}

export interface CandidateData {
  key: string;
  values: number[];
  changes: number[];
  changeTotal: string;
  costExact: string;
  costDisplay: string;
  lines: MarginLineData[];
}

export function candidateToData(c: Candidate): CandidateData {
  return {
    key: c.values.join(','),
    values: [...c.values],
    changes: [...c.changes],
    changeTotal: c.changeTotal.toString(),
    costExact: `${c.cost.num}/${c.cost.den}`,
    costDisplay: toDisplayString(c.cost),
    lines: c.lines.map(marginLineToData),
  };
}

export interface GoalEvidenceData {
  criterion: 'change-first';
  tieBreak: 'declaration-value-vector';
  searchedRange: {
    variables: { addr: string; name: string; current: number; lo: number; hi: number; locked: boolean; domainSize: string }[];
    boxSize: string;
    traversal: string;
  };
  counts: {
    nodesVisited: number;
    leavesExamined: number;
    prunedByInterval: number;
    feasibleCount: number;
    budgetLeaves: number;
    budgetNodes: number;
  };
  exhaustive: boolean;
  budgetExhausted: boolean;
  stopReason: StopReason;
  stoppedPath: number[] | null;
  optimalityBasis: string;
  bestChangeFirstKey: string | null;
  bestCostFirstKey: string | null;
  fractionalWitness: ReturnType<typeof fractionalWitnessToData>;
  diagnosis: DiagnosisData | null;
}

export type FractionalWitnessData = {
  pointExact: string[];
  pointDisplay: string[];
  satisfiesAll: boolean;
  equations: string[];
  note: string;
  checks: { addr: string; title: string; relation: string; ok: boolean; detail: string }[];
} | null;

export type DiagnosisData = {
  summary: string;
  currentViolations: MarginLineData[];
  intervalContradictions: {
    addr: string;
    title: string;
    relation: string;
    targetExact: string;
    rangeMinExact: string;
    rangeMaxExact: string;
    reason: string;
  }[];
} | null;

function fractionalWitnessToData(w: FractionalWitness | null): FractionalWitnessData {
  if (!w) return null;
  return {
    pointExact: w.point.map((r) => `${r.num}/${r.den}`),
    pointDisplay: w.pointDisplay,
    satisfiesAll: w.satisfiesAll,
    equations: w.equations,
    note: w.note,
    checks: w.checks,
  };
}

export function diagnosisToData(d: InfeasibilityDiagnosis | null): DiagnosisData {
  if (!d) return null;
  return {
    summary: d.summary,
    currentViolations: d.currentViolations.map(marginLineToData),
    intervalContradictions: d.intervalContradictions.map((c) => ({
      addr: c.addr,
      title: c.title,
      relation: c.relation,
      targetExact: `${c.target.num}/${c.target.den}`,
      rangeMinExact: `${c.rangeMin.num}/${c.rangeMin.den}`,
      rangeMaxExact: `${c.rangeMax.num}/${c.rangeMax.den}`,
      reason: c.reason,
    })),
  };
}

export function evidenceToData(model: GoalModel, r: SolveResult): GoalEvidenceData {
  return {
    criterion: 'change-first',
    tieBreak: 'declaration-value-vector',
    searchedRange: {
      variables: model.vars.map((v) => ({
        addr: v.label,
        name: v.name,
        current: v.currentInt,
        lo: v.lo,
        hi: v.hi,
        locked: v.locked,
        domainSize: String(v.hi - v.lo + 1),
      })),
      boxSize: r.boxSize.toString(),
      traversal: 'DFS 声明顺序，值自下界到上界升序；前缀精确有理区间剪枝；叶节点全约束精确核验',
    },
    counts: {
      nodesVisited: r.nodesVisited,
      leavesExamined: r.leavesExamined,
      prunedByInterval: r.prunedByInterval,
      feasibleCount: r.feasibleCount,
      budgetLeaves: r.budgetLeaves,
      budgetNodes: r.budgetNodes,
    },
    exhaustive: r.exhaustive,
    budgetExhausted: r.budgetExhausted,
    stopReason: r.stopReason,
    stoppedPath: r.stoppedPath,
    optimalityBasis: r.optimalityBasis,
    bestChangeFirstKey: r.bestChangeFirst ? r.bestChangeFirst.values.join(',') : null,
    bestCostFirstKey: r.bestCostFirst ? r.bestCostFirst.values.join(',') : null,
    fractionalWitness: fractionalWitnessToData(r.fractionalWitness),
    diagnosis: diagnosisToData(r.diagnosis),
  };
}
