/**
 * 整数目标规划 —— 规划文档（导出/导入）与导入端强制复核。
 *
 * 文档把四件东西**分开保存**为独立顶层节：
 *   spec            规格：原输入变量、整数域、锁定、约束、费用、固定主准则
 *   frozenTable     冻结表：规划所基于的整份工作簿工程 JSON（原始输入）
 *   semantics       公式语义：每个选中格展开后的精确有理仿射式与展开痕迹
 *   evidence        搜索证据：搜索范围、计数、最佳候选、最优性依据、分数见证/诊断
 *   candidates      候选 JSON：含逐条精确余量（导入时一律重新核验）
 *   applicationPlan  应用计划：确认写入的候选、写入前旧量、表指纹
 *
 * 导入时不信任任何“最优”标签或取整近似：用冻结表重建隔离引擎，
 * 重新构建模型、重新搜索，并对文件内每个候选在隔离表中重算全部原式。
 */

import type { CellAddr } from '../address';
import { formatAddr } from '../address';
import { WorkbookEngine } from '../engine';
import {
  parseProject,
  type ProjectFile,
} from '../serialize';
import {
  buildGoalModel,
  GoalBuildError,
  type GoalModel,
  type GoalSpec,
} from './model';
import {
  candidateToData,
  evidenceToData,
  solveGoalModel,
  type CandidateData,
  type GoalEvidenceData,
  type SolveResult,
} from './solver';
import { verifyCandidateOnIsolatedTable, type IsolatedCandidateCheck, type SheetEntry } from './verify';
import type { AffineReject } from './affine';

export const GOAL_PLAN_FORMAT = 'local-formula-spreadsheet/goal-plan';
export const GOAL_PLAN_VERSION = 1;

/** 表指纹：排序后的 `地址=原始输入` 精确签名（字符串全等比较，无哈希碰撞）。 */
export function fingerprintEntries(entries: SheetEntry[]): string {
  return entries
    .map((e) => `${formatAddr(e.addr)}=${e.raw}`)
    .sort()
    .join('\n');
}

export function fingerprintEngine(engine: WorkbookEngine): string {
  const entries: SheetEntry[] = [];
  for (const c of engine.allContents()) {
    entries.push({ addr: { ...c.addr }, raw: c.raw });
  }
  return fingerprintEntries(entries);
}

export interface SemanticSnapshot {
  id: string;
  addr: string;
  role: 'variable' | 'constraint' | 'cost';
  raw: string;
  ok: boolean;
  math?: string;
  exact?: string;
  trace?: string[];
  reject?: AffineReject;
}

export interface ApplicationPlanData {
  status: 'confirmed';
  confirmedAt: string;
  candidateKey: string;
  values: number[];
  changeTotal: string;
  costExact: string;
  fingerprint: string;
  before: { addr: string; raw: string }[];
  after: { addr: string; raw: string }[];
}

export interface GoalPlanDocument {
  format: typeof GOAL_PLAN_FORMAT;
  version: number;
  exportedAt: string;
  /** 节 1：规格。 */
  spec: GoalSpec;
  /** 公式语义（随规格分析得到）。 */
  semantics: SemanticSnapshot[];
  /** 节 2：冻结表（整份工程 JSON）。 */
  frozenTable: ProjectFile;
  /** 节 3：搜索证据。 */
  evidence: GoalEvidenceData | null;
  /** 候选（与证据同次搜索产出）。 */
  candidates: CandidateData[];
  /** 节 4：应用计划（确认后才有）。 */
  applicationPlan: ApplicationPlanData | null;
}

export interface BuildDocumentArgs {
  spec: GoalSpec;
  model: ReturnType<typeof buildGoalModel>;
  result: SolveResult;
  frozenProject: ProjectFile;
  nowIso: string;
  applicationPlan?: ApplicationPlanData | null;
}

/** 组装四段分离的规划文档。 */
export function buildGoalPlanDocument(args: BuildDocumentArgs): GoalPlanDocument {
  const { spec, model, result, frozenProject, nowIso } = args;
  const applicationPlan = args.applicationPlan ?? null;
  const semantics: SemanticSnapshot[] = [
    ...model.vars.map((v) => ({
      id: `var-${v.key}`,
      addr: v.label,
      role: 'variable' as const,
      raw: '',
      ok: true,
      math: v.name,
      exact: `${v.current.num}/${v.current.den}`,
      trace: [`当前原计划数量 ${v.currentInt}；有效整数域 [${v.lo}, ${v.hi}]${v.locked ? '（已锁定为当前值）' : ''}`],
    })),
    ...model.constraints.map((cm) => ({
      id: cm.spec.id,
      addr: cm.label,
      role: 'constraint' as const,
      raw: model.source.getContent(cm.spec.addr)?.raw ?? '',
      ok: true,
      math: cm.math,
      exact: `${cm.target.num}/${cm.target.den}`,
      trace: cm.extract.trace.map((t) => t.text),
    })),
    {
      id: 'cost',
      addr: model.cost.label,
      role: 'cost' as const,
      raw: model.source.getContent(model.cost.spec.addr)?.raw ?? '',
      ok: true,
      math: model.cost.math,
      exact: `cap ${model.cost.cap.num}/${model.cost.cap.den}；域内费用区间 ${model.cost.domainMin.num}/${model.cost.domainMin.den} .. ${model.cost.domainMax.num}/${model.cost.domainMax.den}`,
      trace: model.cost.extract.trace.map((t) => t.text),
    },
  ];

  return {
    format: GOAL_PLAN_FORMAT,
    version: GOAL_PLAN_VERSION,
    exportedAt: nowIso,
    spec,
    semantics,
    frozenTable: frozenProject,
    evidence: evidenceToData(model, result),
    candidates: result.candidates.map(candidateToData),
    applicationPlan,
  };
}

/** 结构解析：只做格式与基本形状校验；语义核验在 reverify 中重做。 */
export function parseGoalPlanDocument(json: unknown): GoalPlanDocument {
  if (typeof json !== 'object' || json === null) throw new Error('规划文件不是 JSON 对象');
  const obj = json as Record<string, unknown>;
  if (obj.format !== GOAL_PLAN_FORMAT) {
    throw new Error(`规划格式标识不符：期望 ${GOAL_PLAN_FORMAT}，实际为 ${String(obj.format)}`);
  }
  if (typeof obj.version !== 'number') throw new Error('规划文件缺少 version');
  const spec = obj.spec as GoalSpec | undefined;
  if (!spec || !Array.isArray(spec.variables) || spec.variables.length < 1 || spec.variables.length > 6) {
    throw new Error('规划规格缺少合法 variables（1..6 个）');
  }
  if (!Array.isArray(spec.constraints) || spec.constraints.length < 1) {
    throw new Error('规划规格缺少 constraints');
  }
  if (!spec.cost || typeof spec.cost.addr !== 'object' || !spec.cost.capText) {
    throw new Error('规划规格缺少 cost 或费用上限');
  }
  if (typeof obj.frozenTable !== 'object' || obj.frozenTable === null) {
    throw new Error('规划文件缺少 frozenTable 冻结表');
  }
  if (!Array.isArray(obj.candidates)) throw new Error('规划文件缺少 candidates 数组');
  return obj as unknown as GoalPlanDocument;
}

export interface CandidateReverifyReport {
  key: string;
  values: number[];
  ok: boolean;
  check: IsolatedCandidateCheck;
}

export interface GoalImportReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  candidateReports: CandidateReverifyReport[];
  resolver: {
    exhaustive: boolean;
    feasibleCount: number;
    bestChangeFirstKey: string | null;
    bestCostFirstKey: string | null;
    matchesDocumentBest: boolean;
  } | null;
  docBestChangeFirstKey: string | null;
  docBestCostFirstKey: string | null;
}

/**
 * 导入端强制复核：重建冻结表引擎与模型 → 重新精确搜索 →
 * 对文件内每个候选做隔离表原式重算。任一环节失败或候选不成立即 ok=false。
 */
export function reverifyGoalPlanDocument(doc: GoalPlanDocument): GoalImportReport {
  const errors: string[] = [];
  const warnings: string[] = [];

  let parsed;
  try {
    parsed = parseProject(doc.frozenTable);
  } catch (e) {
    return {
      ok: false,
      errors: [`冻结表无法解析：${(e as Error).message}`],
      warnings,
      candidateReports: [],
      resolver: null,
      docBestChangeFirstKey: doc.evidence?.bestChangeFirstKey ?? null,
      docBestCostFirstKey: doc.evidence?.bestCostFirstKey ?? null,
    };
  }
  warnings.push(...parsed.warnings);
  const entries: SheetEntry[] = parsed.entries;

  const isolated = new WorkbookEngine();
  isolated.replaceAll(entries.map((e) => ({ addr: { ...e.addr }, raw: e.raw })));

  let model;
  try {
    model = buildGoalModel(isolated, doc.spec);
  } catch (e) {
    const ge = e as GoalBuildError;
    errors.push(`规格/语义重建失败：${ge.message}`);
    return {
      ok: false,
      errors,
      warnings,
      candidateReports: [],
      resolver: null,
      docBestChangeFirstKey: doc.evidence?.bestChangeFirstKey ?? null,
      docBestCostFirstKey: doc.evidence?.bestCostFirstKey ?? null,
    };
  }

  // 独立重跑搜索（预算不小于文件规格，保证场景级结果可复现）
  const fresh = solveGoalModel(model, {
    leafBudget: Math.max(doc.spec.leafBudget ?? 500_000, 500_000),
    previewCap: 1000,
  });

  const candidateReports: CandidateReverifyReport[] = [];
  for (const c of doc.candidates) {
    if (!Array.isArray(c.values) || c.values.some((v) => typeof v !== 'number')) {
      candidateReports.push({
        key: c.key ?? '?',
        values: Array.isArray(c.values) ? c.values : [],
        ok: false,
        check: {
          values: Array.isArray(c.values) ? c.values : [],
          integerOk: false,
          domainOk: false,
          watched: [],
          sheetErrors: [],
          ok: false,
          summary: '候选 values 不是数值数组',
        },
      });
      errors.push(`候选 ${c.key ?? '?'} 的赋值不是数值数组`);
      continue;
    }
    if (c.values.some((v) => !Number.isInteger(v))) {
      const check = verifyCandidateOnIsolatedTable(entries, model, c.values);
      candidateReports.push({ key: c.key, values: c.values, ok: false, check });
      errors.push(`候选 ${c.key} 含非整数赋值 [${c.values.join(', ')}]，整数规划不予接受`);
      continue;
    }
    const check = verifyCandidateOnIsolatedTable(entries, model, c.values);
    candidateReports.push({ key: c.key, values: c.values, ok: check.ok, check });
    if (!check.ok) {
      errors.push(`候选 ${c.key} 未通过隔离表重算：${check.summary}`);
    }
  }

  const docCF = doc.evidence?.bestChangeFirstKey ?? null;
  const docCost = doc.evidence?.bestCostFirstKey ?? null;
  const freshCF = fresh.bestChangeFirst ? fresh.bestChangeFirst.values.join(',') : null;
  const freshCost = fresh.bestCostFirst ? fresh.bestCostFirst.values.join(',') : null;
  // 仅当文档声称穷尽时才要求最优键一致；预算文档只要求候选本身全部合规
  const matchesDocumentBest = doc.evidence?.exhaustive ? docCF === freshCF && docCost === freshCost : true;
  if (doc.evidence?.exhaustive && !matchesDocumentBest) {
    errors.push(
      `文档记录的最优候选（改动优先 ${docCF} / 费用优先 ${docCost}）与基于冻结表重新搜索的结果（${freshCF} / ${freshCost}）不一致`,
    );
  }

  const ok = errors.length === 0;
  return {
    ok,
    errors,
    warnings,
    candidateReports,
    resolver: {
      exhaustive: fresh.exhaustive,
      feasibleCount: fresh.feasibleCount,
      bestChangeFirstKey: freshCF,
      bestCostFirstKey: freshCost,
      matchesDocumentBest,
    },
    docBestChangeFirstKey: docCF,
    docBestCostFirstKey: docCost,
  };
}

/** 供 UI 确认写入前调用：对将写入的候选做一次当前表快照的隔离复核。 */
export function verifyCandidateAgainstLiveSnapshot(
  engine: WorkbookEngine,
  model: GoalModel,
  values: number[],
): IsolatedCandidateCheck {
  const entries: SheetEntry[] = [];
  for (const c of engine.allContents()) entries.push({ addr: { ...c.addr }, raw: c.raw });
  return verifyCandidateOnIsolatedTable(entries, model, values);
}

/** 把规划文档中的应用计划节转成确认写入所需的编辑与旧量记录。 */
export function planEditsFromDocument(doc: GoalPlanDocument): {
  edits: { addr: CellAddr; raw: string }[];
  before: { addr: string; raw: string }[];
  after: { addr: string; raw: string }[];
} {
  if (!doc.applicationPlan) throw new Error('文档中没有已确认的应用计划');
  const edits = doc.applicationPlan.values.map((v, i) => ({
    addr: doc.spec.variables[i].addr,
    raw: String(v),
  }));
  return {
    edits,
    before: doc.applicationPlan.before,
    after: doc.applicationPlan.after,
  };
}
