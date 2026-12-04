/**
 * 整数目标规划 —— 规划模型：规格类型、从基础表构建精确有理模型、
 * 候选赋值的逐条约束余量、分数松弛见证与无解诊断。
 *
 * 所有比较都在 bigint 精确有理数上进行；整数可行性绝不靠浮点容差。
 */

import type { CellAddr } from '../address';
import { addrKey, formatAddr, inBounds } from '../address';
import {
  AffineExtractor,
  cmpRational,
  evalAffineInt,
  evalAffineRat,
  formatAffine,
  type AffineExpr,
  type AffineExtractResult,
  type AffineReject,
  type AffineSheetSource,
} from './affine';
import {
  add,
  isZero,
  makeRational,
  mul,
  parseDecimal,
  sub,
  toDisplayString,
  type Rational,
} from '../rational';

export type Relation = 'eq' | 'le' | 'ge';
export const RELATION_TEXT: Record<Relation, string> = {
  eq: '等式 =',
  le: '上界 ≤',
  ge: '下界 ≥',
};

/** 一个可选变量格（原数值输入格）。 */
export interface GoalVarSpec {
  addr: CellAddr;
  /** 声明顺序即完全并列时的值向量裁决顺序；名称仅用于展示。 */
  name: string;
  /** 有限整数下界（安全整数）。 */
  min: number;
  /** 有限整数上界（安全整数）。 */
  max: number;
  /** 锁定 = 把有效域缩为该格当前值。 */
  locked: boolean;
}

export interface GoalConstraintSpec {
  id: string;
  /** 选定的公式结果格。 */
  addr: CellAddr;
  relation: Relation;
  /** 目标/界值的十进制原文（按精确有理数解析）。 */
  targetText: string;
  name?: string;
}

export interface GoalCostSpec {
  /** 非负费用公式结果格。 */
  addr: CellAddr;
  /** 费用上限十进制原文。 */
  capText: string;
}

/**
 * 规划规格。主准则由应用固定为 change-first（先最小相对当前量的绝对改动，
 * 再最小真实费用），完全并列按变量声明顺序的值向量裁决；不向用户开放准则选择。
 */
export interface GoalSpec {
  variables: GoalVarSpec[];
  constraints: GoalConstraintSpec[];
  cost: GoalCostSpec;
  criterion: 'change-first';
  tieBreak: 'declaration-value-vector';
  /** 搜索叶节点预算（UI 可选档位）。 */
  leafBudget: number;
}

export interface GoalVariable extends GoalVarSpec {
  index: number;
  key: string;
  label: string;
  /** 基础表中该格当前精确值。 */
  current: Rational;
  /** 当前值的整数形式（已校验 den===1 且为安全整数）。 */
  currentInt: number;
  /** 有效整数域（锁定时 lo=hi=currentInt）。 */
  lo: number;
  hi: number;
}

export interface GoalConstraintModel {
  spec: GoalConstraintSpec;
  index: number;
  label: string;
  target: Rational;
  extract: AffineExtractResult & { ok: true };
  expr: AffineExpr;
  math: string;
}

export interface GoalCostModel {
  spec: GoalCostSpec;
  label: string;
  cap: Rational;
  extract: AffineExtractResult & { ok: true };
  expr: AffineExpr;
  math: string;
  /** 费用在有效整数域上的精确最小/最大值（仿射在盒端点取极值）。 */
  domainMin: Rational;
  domainMax: Rational;
}

export interface GoalModel {
  source: AffineSheetSource;
  vars: GoalVariable[];
  constraints: GoalConstraintModel[];
  cost: GoalCostModel;
  /** 变量标签（A1），与 coef 下标对齐。 */
  labels: string[];
}

export type GoalIssue =
  | { kind: 'SPEC'; message: string; addr?: CellAddr }
  | { kind: 'DOMAIN'; message: string; addr?: CellAddr }
  | { kind: 'AFFINE'; reject: AffineReject }
  | { kind: 'COST_NONNEG'; message: string; min: Rational; witness: number[] };

export class GoalBuildError extends Error {
  constructor(readonly issues: GoalIssue[]) {
    super(issues.map((i) => (i.kind === 'AFFINE' ? i.reject.message : i.message)).join('；'));
    this.name = 'GoalBuildError';
  }
}

const SAFE_MIN = Number.MIN_SAFE_INTEGER;
const SAFE_MAX = Number.MAX_SAFE_INTEGER;

function isSafeInt(v: number): boolean {
  return Number.isInteger(v) && v >= SAFE_MIN && v <= SAFE_MAX;
}

/**
 * 从基础表与规格构建模型：校验变量/域/当前值，逐格做仿射展开，
 * 校验费用在整个有效域上可证明非负。任何不满足都收集为 GoalIssue。
 */
export function buildGoalModel(source: AffineSheetSource, spec: GoalSpec): GoalModel {
  const issues: GoalIssue[] = [];

  if (spec.variables.length < 1 || spec.variables.length > 6) {
    throw new GoalBuildError([
      { kind: 'SPEC', message: `变量数量必须在 1..6 之间，当前为 ${spec.variables.length} 个` },
    ]);
  }
  if (spec.constraints.length < 1) {
    issues.push({ kind: 'SPEC', message: '至少需要选择一个公式结果作为约束（等式或上下界）' });
  }

  const varKeys = new Set<string>();
  const varLabels = new Map<string, string>();
  const vars: GoalVariable[] = [];

  spec.variables.forEach((vs, index) => {
    if (!inBounds(vs.addr)) {
      issues.push({ kind: 'SPEC', message: `变量地址越界：${formatAddr(vs.addr)}`, addr: vs.addr });
      return;
    }
    const key = addrKey(vs.addr);
    if (varKeys.has(key)) {
      issues.push({ kind: 'SPEC', message: `变量格重复：${formatAddr(vs.addr)}（每个原数值输入格只能选一次）`, addr: vs.addr });
      return;
    }
    if (!isSafeInt(vs.min) || !isSafeInt(vs.max)) {
      issues.push({ kind: 'DOMAIN', message: `${formatAddr(vs.addr)} 的上下界必须是安全整数`, addr: vs.addr });
      return;
    }
    if (vs.min > vs.max) {
      issues.push({ kind: 'DOMAIN', message: `${formatAddr(vs.addr)} 下界 ${vs.min} 大于上界 ${vs.max}`, addr: vs.addr });
      return;
    }
    const content = source.getContent(vs.addr);
    if (!content || content.kind !== 'number' || !content.value) {
      issues.push({
        kind: 'SPEC',
        message: `变量格 ${formatAddr(vs.addr)} 必须是基础表中的原数值输入格（当前内容：${content ? content.raw || '空白' : '不存在'}）`,
        addr: vs.addr,
      });
      return;
    }
    const cur = content.value;
    if (cur.den !== 1n) {
      issues.push({
        kind: 'DOMAIN',
        message: `变量格 ${formatAddr(vs.addr)} 当前值 ${cur.num}/${cur.den} 不是整数；订单数量模式要求原计划数量为整数`,
        addr: vs.addr,
      });
      return;
    }
    const currentInt = Number(cur.num);
    if (!isSafeInt(currentInt)) {
      issues.push({ kind: 'DOMAIN', message: `变量格 ${formatAddr(vs.addr)} 当前整数超出安全范围`, addr: vs.addr });
      return;
    }
    if (currentInt < vs.min || currentInt > vs.max) {
      issues.push({
        kind: 'DOMAIN',
        message: `变量格 ${formatAddr(vs.addr)} 当前量 ${currentInt} 不在声明整数域 [${vs.min}, ${vs.max}] 内；请调整界或先改原表`,
        addr: vs.addr,
      });
      return;
    }
    const lo = vs.locked ? currentInt : vs.min;
    const hi = vs.locked ? currentInt : vs.max;
    varKeys.add(key);
    varLabels.set(key, vs.name?.trim() || formatAddr(vs.addr));
    vars.push({
      ...vs,
      index,
      key,
      label: formatAddr(vs.addr),
      current: cur,
      currentInt,
      lo,
      hi,
    });
  });

  // 变量校验失败时索引可能不连续；直接抛出已有问题，避免后续错位
  if (issues.length > 0) throw new GoalBuildError(issues);

  const n = vars.length;
  const labels = vars.map((v) => v.label);
  const extractor = new AffineExtractor(source, varKeys, varLabels, n);

  const constraints: GoalConstraintModel[] = [];
  spec.constraints.forEach((cs, index) => {
    if (!inBounds(cs.addr)) {
      issues.push({ kind: 'SPEC', message: `约束格地址越界：${formatAddr(cs.addr)}`, addr: cs.addr });
      return;
    }
    const target = parseDecimal(cs.targetText);
    if (target === null) {
      issues.push({ kind: 'SPEC', message: `约束 ${formatAddr(cs.addr)} 的目标值「${cs.targetText}」不是精确十进制数`, addr: cs.addr });
      return;
    }
    const extracted = extractor.extract(cs.addr);
    if (!extracted.ok) {
      issues.push({ kind: 'AFFINE', reject: extracted.reject });
      return;
    }
    constraints.push({
      spec: cs,
      index,
      label: formatAddr(cs.addr),
      target,
      extract: extracted,
      expr: extracted.expr,
      math: formatAffine(extracted.expr, labels),
    });
  });

  if (!inBounds(spec.cost.addr)) {
    issues.push({ kind: 'SPEC', message: `费用格地址越界：${formatAddr(spec.cost.addr)}`, addr: spec.cost.addr });
  }
  const cap = parseDecimal(spec.cost.capText);
  if (cap === null) {
    issues.push({ kind: 'SPEC', message: `费用上限「${spec.cost.capText}」不是精确十进制数` });
  }
  const costExtracted = extractor.extract(spec.cost.addr);
  let cost: GoalCostModel | null = null;
  if (!costExtracted.ok) {
    issues.push({ kind: 'AFFINE', reject: costExtracted.reject });
  } else if (cap !== null) {
    const { min: domainMin, max: domainMax, witness } = affineBoxRange(costExtracted.expr, vars);
    if (cmpRational(domainMin, { num: 0n, den: 1n }) < 0) {
      issues.push({
        kind: 'COST_NONNEG',
        message: `费用公式 ${formatAddr(spec.cost.addr)} 在变量有效域内最小可达 ${toDisplayString(domainMin)}（精确 ${domainMin.num}/${domainMin.den}，赋值 ${witness.join(', ')}），不是非负费用公式；请改为各项系数非负或域内恒非负的费用式`,
        min: domainMin,
        witness,
      });
    }
    cost = {
      spec: spec.cost,
      label: formatAddr(spec.cost.addr),
      cap,
      extract: costExtracted,
      expr: costExtracted.expr,
      math: formatAffine(costExtracted.expr, labels),
      domainMin,
      domainMax,
    };
  }

  if (issues.length > 0) throw new GoalBuildError(issues);
  if (!cost) throw new GoalBuildError([{ kind: 'SPEC', message: '费用模型构建失败' }]);

  return { source, vars, constraints, cost, labels };
}

/** 仿射式在整数盒域上的精确最小/最大值及一个取到最小值的整数点。 */
export function affineBoxRange(
  e: AffineExpr,
  vars: GoalVariable[],
): { min: Rational; max: Rational; witness: number[]; maxWitness: number[] } {
  let min = e.c;
  let max = e.c;
  const witness = vars.map((v) => v.lo);
  const maxWitness = vars.map((v) => v.lo);
  for (let i = 0; i < vars.length; i++) {
    const a = e.coef[i] ?? { num: 0n, den: 1n };
    const loR = makeRational(BigInt(vars[i].lo), 1n);
    const hiR = makeRational(BigInt(vars[i].hi), 1n);
    const atLo = mul(a, loR);
    const atHi = mul(a, hiR);
    if (cmpRational(atLo, atHi) <= 0) {
      min = add(min, atLo);
      max = add(max, atHi);
      witness[i] = vars[i].lo;
      maxWitness[i] = vars[i].hi;
    } else {
      min = add(min, atHi);
      max = add(max, atLo);
      witness[i] = vars[i].hi;
      maxWitness[i] = vars[i].lo;
    }
  }
  return { min, max, witness, maxWitness };
}

export interface MarginLine {
  id: string;
  addr: string;
  title: string;
  kind: 'constraint' | 'cost';
  relation: Relation | 'cost-cap';
  exprMath: string;
  value: Rational;
  target: Rational;
  /** value - target（精确）。 */
  deviation: Rational;
  /** 满足时非负的余量：eq 为 |deviation|（仅展示），le/ge/cap 为方向余量。 */
  slack: Rational;
  satisfied: boolean;
  text: string;
}

function lineFor(
  id: string,
  addr: string,
  title: string,
  kind: 'constraint' | 'cost',
  relation: Relation | 'cost-cap',
  math: string,
  value: Rational,
  target: Rational,
): MarginLine {
  const deviation = subRat(value, target);
  let satisfied: boolean;
  let slack: Rational;
  if (relation === 'eq') {
    satisfied = isZero(deviation);
    slack = satisfied ? { num: 0n, den: 1n } : absRat(deviation);
  } else if (relation === 'le' || relation === 'cost-cap') {
    satisfied = cmpRational(value, target) <= 0;
    slack = subRat(target, value);
  } else {
    satisfied = cmpRational(value, target) >= 0;
    slack = subRat(value, target);
  }
  const opText =
    relation === 'eq' ? '=' : relation === 'le' ? '≤' : relation === 'ge' ? '≥' : '≤ 费用上限';
  const text = `${title} ${addr}：${math} = ${toDisplayString(value)}（精确 ${value.num}/${value.den}）；要求 ${opText} ${toDisplayString(target)}（${target.num}/${target.den}），${
    satisfied ? '满足' : '不满足'
  }，余量 ${toDisplayString(slack)}`;
  return { id, addr, title, kind, relation, exprMath: math, value, target, deviation, slack, satisfied, text };
}

function subRat(a: Rational, b: Rational): Rational {
  return sub(a, b);
}
function absRat(r: Rational): Rational {
  return r.num < 0n ? { num: -r.num, den: r.den } : r;
}

/** 计算一个整数赋值下全部约束与费用的精确值、余量与是否全部满足。 */
export function evaluateAssignment(
  model: GoalModel,
  values: number[],
): { cost: Rational; lines: MarginLine[]; allSatisfied: boolean } {
  const lines: MarginLine[] = [];
  for (const cm of model.constraints) {
    const value = evalAffineInt(cm.expr, values);
    lines.push(
      lineFor(
        cm.spec.id,
        cm.label,
        cm.spec.name?.trim() || '约束',
        'constraint',
        cm.spec.relation,
        cm.math,
        value,
        cm.target,
      ),
    );
  }
  const cost = evalAffineInt(model.cost.expr, values);
  lines.push(
    lineFor('cost-cap', model.cost.label, '费用', 'cost', 'cost-cap', model.cost.math, cost, model.cost.cap),
  );
  return { cost, lines, allSatisfied: lines.every((l) => l.satisfied) };
}

/** 当前原计划赋值（各变量 currentInt）的核验视图。 */
export function evaluateCurrentPlan(model: GoalModel): { cost: Rational; lines: MarginLine[]; allSatisfied: boolean } {
  return evaluateAssignment(
    model,
    model.vars.map((v) => v.currentInt),
  );
}

export interface FractionalCheck {
  addr: string;
  title: string;
  relation: string;
  ok: boolean;
  detail: string;
}

export interface FractionalWitness {
  /** 分数松弛下的一组有理赋值（与变量声明顺序对齐）。 */
  point: Rational[];
  pointDisplay: string[];
  /** 该点是否同时满足域、全部公式约束与费用上限。 */
  satisfiesAll: boolean;
  checks: FractionalCheck[];
  /** 用到的等式原文（数学串）。 */
  equations: string[];
  note: string;
}

/**
 * 求分数松弛见证：对等式约束做精确有理数 Gauss-Jordan 消元，
 * 自由变量依次取 0 / 域中点 / 下界 / 上界等策略，再用精确有理比较
 * 核验域与全部约束（含费用界）。用于展示“奇偶导致无整数解但有分数解”。
 * 不做通用 LP；找不到时返回 null（不臆造可行性）。
 */
export function findFractionalWitness(model: GoalModel): FractionalWitness | null {
  const eqRows = model.constraints.filter((c) => c.spec.relation === 'eq');
  if (eqRows.length === 0) return null;
  const n = model.vars.length;
  const rows = eqRows.map((c) => ({
    a: c.expr.coef.map((r) => r),
    b: c.target,
    math: c.math,
  }));

  const particular = gaussianParticular(rows, n);
  if (!particular) {
    return {
      point: [],
      pointDisplay: [],
      satisfiesAll: false,
      checks: [],
      equations: rows.map((r) => r.math),
      note: '等式约束在精确有理数上本身矛盾（如 2x=1 之外的矛盾方程组），连分数解都不存在。',
    };
  }

  // RREF 信息用于给自由变量赋值：重新做一次消元并记录主元列/行
  const rref = rrefMatrix(rows, n);
  const pivotCols = rref.pivotCols;
  const freeCols: number[] = [];
  for (let col = 0; col < n; col++) if (!pivotCols.includes(col)) freeCols.push(col);

  const strategies: Rational[][] = [];
  const zero = Array.from({ length: n }, () => ({ num: 0n, den: 1n }));
  strategies.push([...zero]);
  strategies.push(model.vars.map((v) => makeRational(BigInt(v.lo) + BigInt(v.hi), 2n)));
  strategies.push(model.vars.map((v) => makeRational(BigInt(v.lo), 1n)));
  strategies.push(model.vars.map((v) => makeRational(BigInt(v.hi), 1n)));
  // 自由变量的额外策略：中点已含；再试自由变量取 1（若在域内）
  if (freeCols.length > 0) {
    const one = [...zero];
    for (const f of freeCols) one[f] = { num: 1n, den: 1n };
    strategies.push(one);
  }

  for (const freeVals of strategies) {
    const x = solveWithFree(rref, freeVals, n);
    if (!x) continue;
    const witness = checkRationalPoint(model, x);
    if (witness.satisfiesAll) {
      return { ...witness, equations: rows.map((r) => r.math), note: buildFractionalNote(model, x) };
    }
  }
  // 所有策略都不满足全部约束：返回基础特解的核验结果用于说明
  const base = solveWithFree(rref, zero, n) ?? particular;
  const witness = checkRationalPoint(model, base);
  return { ...witness, equations: rows.map((r) => r.math), note: buildFractionalNote(model, base) };
}

function buildFractionalNote(model: GoalModel, x: Rational[]): string {
  const nonInt = model.vars
    .map((v, i) => ({ v, r: x[i] }))
    .filter(({ r }) => r.den !== 1n)
    .map(({ v, r }) => `${v.label}=${toDisplayString(r)}（精确 ${r.num}/${r.den}）`);
  if (nonInt.length === 0) return '找到的分数松弛点恰好都是整数；若整数搜索仍无解，请查看不等式/域诊断。';
  return `存在分数松弛解（${nonInt.join('、')} 为非整数），但订单数量必须取整；整数域上的精确枚举因此可能无解——这正是不能“先求小数解再四舍五入”的原因。`;
}

function checkRationalPoint(model: GoalModel, x: Rational[]): Omit<FractionalWitness, 'equations' | 'note'> {
  const checks: FractionalCheck[] = [];
  let allOk = true;
  model.vars.forEach((v, i) => {
    const r = x[i];
    const ok = cmpRational(r, makeRational(BigInt(v.lo), 1n)) >= 0 && cmpRational(r, makeRational(BigInt(v.hi), 1n)) <= 0;
    if (!ok) allOk = false;
    checks.push({
      addr: v.label,
      title: '变量域',
      relation: `[${v.lo}, ${v.hi}] 整数域（分数松弛允许有理数）`,
      ok,
      detail: `${v.label} = ${r.num}/${r.den}（显示 ${toDisplayString(r)}）${ok ? ' 在域内' : ' 超出有效域'}`,
    });
  });
  for (const cm of model.constraints) {
    const value = evalAffineRat(cm.expr, x);
    let ok = false;
    if (cm.spec.relation === 'eq') ok = isZero(subRat(value, cm.target));
    else if (cm.spec.relation === 'le') ok = cmpRational(value, cm.target) <= 0;
    else ok = cmpRational(value, cm.target) >= 0;
    if (!ok) allOk = false;
    checks.push({
      addr: cm.label,
      title: cm.spec.name?.trim() || '约束',
      relation: cm.spec.relation,
      ok,
      detail: `${cm.math} = ${value.num}/${value.den}（${toDisplayString(value)}） vs ${cm.target.num}/${cm.target.den}`,
    });
  }
  const cost = evalAffineRat(model.cost.expr, x);
  const costOk = cmpRational(cost, model.cost.cap) <= 0 && cmpRational(cost, { num: 0n, den: 1n }) >= 0;
  if (!costOk) allOk = false;
  checks.push({
    addr: model.cost.label,
    title: '费用',
    relation: 'cost-cap',
    ok: costOk,
    detail: `费用 = ${cost.num}/${cost.den}（${toDisplayString(cost)}），上限 ${model.cost.cap.num}/${model.cost.cap.den}`,
  });
  return {
    point: x,
    pointDisplay: x.map((r) => toDisplayString(r)),
    satisfiesAll: allOk,
    checks,
  };
}

interface RrefResult {
  matrix: Rational[][];
  pivotCols: number[];
}

function rrefMatrix(rows: { a: Rational[]; b: Rational }[], n: number): RrefResult {
  const m = rows.map((r) => [...r.a.map((x) => ({ ...x })), r.b]);
  const pivotCols: number[] = [];
  let prow = 0;
  for (let col = 0; col < n && prow < m.length; col++) {
    let sel = -1;
    for (let r = prow; r < m.length; r++) if (!isZero(m[r][col])) { sel = r; break; }
    if (sel === -1) continue;
    [m[prow], m[sel]] = [m[sel], m[prow]];
    const pv = m[prow][col];
    for (let j = col; j <= n; j++) {
      // 除以主元有理式 pv = pv.num/pv.den
      m[prow][j] = makeRational(m[prow][j].num * pv.den, m[prow][j].den * pv.num);
    }
    for (let r = 0; r < m.length; r++) {
      if (r === prow || isZero(m[r][col])) continue;
      const factor = m[r][col];
      for (let j = col; j <= n; j++) {
        // 消元：row_r <- row_r - factor * pivot_row（j=col 时把主元列消为 0）
        m[r][j] = sub(m[r][j], mul(factor, m[prow][j]));
      }
    }
    pivotCols.push(col);
    prow++;
  }
  return { matrix: m, pivotCols };
}

function gaussianParticular(rows: { a: Rational[]; b: Rational }[], n: number): Rational[] | null {
  const rref = rrefMatrix(rows, n);
  // 矛盾行：系数全 0 而右端非 0
  for (const row of rref.matrix) {
    let allZero = true;
    for (let j = 0; j < n; j++) if (!isZero(row[j])) { allZero = false; break; }
    if (allZero && !isZero(row[n])) return null;
  }
  return solveWithFree(rref, Array.from({ length: n }, () => ({ num: 0n, den: 1n })), n);
}

/** 给定自由变量赋值，按 RREF 回代求主元变量；矛盾或无法求则 null。 */
function solveWithFree(rref: RrefResult, freeVals: Rational[], n: number): Rational[] | null {
  const x = freeVals.map((r) => ({ ...r }));
  const { matrix, pivotCols } = rref;
  for (let j = 0; j < pivotCols.length; j++) {
    const col = pivotCols[j];
    const row = matrix[j];
    let val = row[n];
    for (let k = 0; k < n; k++) {
      if (k === col) continue;
      if (!isZero(row[k])) val = subRat(val, mul(row[k], x[k]));
    }
    x[col] = val;
  }
  return x;
}

export interface IntervalContradiction {
  addr: string;
  title: string;
  relation: Relation | 'cost-cap';
  target: Rational;
  rangeMin: Rational;
  rangeMax: Rational;
  reason: string;
}

export interface InfeasibilityDiagnosis {
  currentViolations: MarginLine[];
  intervalContradictions: IntervalContradiction[];
  summary: string;
}

/** 穷尽搜索仍无合规候选时的精确诊断：当前/锁定点违例 + 盒域区间矛盾。 */
export function diagnoseInfeasible(model: GoalModel): InfeasibilityDiagnosis {
  const current = evaluateCurrentPlan(model);
  const currentViolations = current.lines.filter((l) => !l.satisfied);
  const intervalContradictions: IntervalContradiction[] = [];

  const checkRange = (
    addr: string,
    title: string,
    relation: Relation | 'cost-cap',
    expr: AffineExpr,
    target: Rational,
  ): void => {
    const { min, max } = affineBoxRange(expr, model.vars);
    let reason = '';
    if (relation === 'eq') {
      if (cmpRational(target, min) < 0 || cmpRational(target, max) > 0) {
        reason = `等式目标 ${target.num}/${target.den} 落在该式有效域可达区间 [${min.num}/${min.den}, ${max.num}/${max.den}] 之外，整数盒内不可能相等`;
      }
    } else if (relation === 'le' || relation === 'cost-cap') {
      if (cmpRational(min, target) > 0) {
        reason = `该式在有效域上的最小值 ${min.num}/${min.den} 已大于界 ${target.num}/${target.den}，不可能满足 ≤`;
      }
    } else {
      if (cmpRational(max, target) < 0) {
        reason = `该式在有效域上的最大值 ${max.num}/${max.den} 仍小于界 ${target.num}/${target.den}，不可能满足 ≥`;
      }
    }
    if (reason) intervalContradictions.push({ addr, title, relation, target, rangeMin: min, rangeMax: max, reason });
  };

  for (const cm of model.constraints) {
    checkRange(cm.label, cm.spec.name?.trim() || '约束', cm.spec.relation, cm.expr, cm.target);
  }
  checkRange(model.cost.label, '费用', 'cost-cap', model.cost.expr, model.cost.cap);

  const locked = model.vars.filter((v) => v.locked);
  const parts: string[] = [];
  if (locked.length > 0) {
    parts.push(`已锁定变量 ${locked.map((v) => `${v.label}=${v.currentInt}`).join('、')}，其域被缩为单点`);
  }
  if (currentViolations.length > 0) {
    parts.push(`当前原计划有 ${currentViolations.length} 条关系不成立：${currentViolations.map((l) => `${l.addr}(${l.relation})`).join('、')}`);
  }
  if (intervalContradictions.length > 0) {
    parts.push(`区间分析发现 ${intervalContradictions.length} 条在整个整数域上都无解的矛盾`);
  }
  const summary =
    parts.join('；') || '整数域内未找到同时满足全部关系与费用界的赋值（可能是离散/奇偶矛盾）。';
  return { currentViolations, intervalContradictions, summary };
}
