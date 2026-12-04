import { useEffect, useMemo, useRef, useState } from 'react';
import type { CellAddr } from '../core/address';
import { formatAddr, parseAddr, inBounds } from '../core/address';
import type { Revisions, WorkbookEngine } from '../core/engine';
import { exportProject, parseProject } from '../core/serialize';
import { downloadJson } from '../state/actions';
import {
  buildGoalModel,
  GoalBuildError,
  RELATION_TEXT,
  type GoalIssue,
  type GoalModel,
  type GoalSpec,
  type GoalVarSpec,
  type Relation,
} from '../core/goalplan/model';
import {
  solveGoalModel,
  type Candidate,
  type SolveResult,
} from '../core/goalplan/solver';
import {
  verifyCandidateOnIsolatedTable,
  type IsolatedCandidateCheck,
  type SheetEntry,
} from '../core/goalplan/verify';
import {
  buildGoalPlanDocument,
  fingerprintEngine,
  parseGoalPlanDocument,
  reverifyGoalPlanDocument,
  verifyCandidateAgainstLiveSnapshot,
  type ApplicationPlanData,
  type GoalImportReport,
  type GoalPlanDocument,
} from '../core/goalplan/document';
import { saveGoalSections, loadGoalSections } from '../core/goalplan/goalStore';
import { GOAL_SCENARIOS, getGoalScenario } from '../core/goalplan/scenarios';
import type { AffineReject } from '../core/goalplan/affine';
import { toDisplayString } from '../core/rational';

// —— 编辑态（地址/数值都先以文本承载，提交时精确解析） ——

interface VarRow {
  id: string;
  addrText: string;
  name: string;
  minText: string;
  maxText: string;
  locked: boolean;
}
interface ConstraintRow {
  id: string;
  addrText: string;
  relation: Relation;
  targetText: string;
  name: string;
}
interface CostRow {
  addrText: string;
  capText: string;
}
interface PlannerDraft {
  vars: VarRow[];
  constraints: ConstraintRow[];
  cost: CostRow;
  leafBudget: number;
}

let rowSeq = 0;
const nextRowId = (): string => `row-${++rowSeq}`;

function cloneSpec(spec: GoalSpec): GoalSpec {
  return JSON.parse(JSON.stringify(spec)) as GoalSpec;
}

function specToDraft(spec: GoalSpec): PlannerDraft {
  return {
    vars: spec.variables.map((v) => ({
      id: nextRowId(),
      addrText: formatAddr(v.addr),
      name: v.name,
      minText: String(v.min),
      maxText: String(v.max),
      locked: v.locked,
    })),
    constraints: spec.constraints.map((c) => ({
      id: nextRowId(),
      addrText: formatAddr(c.addr),
      relation: c.relation,
      targetText: c.targetText,
      name: c.name ?? '',
    })),
    cost: { addrText: formatAddr(spec.cost.addr), capText: spec.cost.capText },
    leafBudget: spec.leafBudget,
  };
}

function draftToSpec(d: PlannerDraft): { spec?: GoalSpec; errors: string[] } {
  const errors: string[] = [];
  const variables: GoalVarSpec[] = [];
  d.vars.forEach((r, i) => {
    const addr = parseAddr(r.addrText.trim());
    if (!addr || !inBounds(addr)) {
      errors.push(`变量第 ${i + 1} 行地址「${r.addrText}」非法（应为 A1 形式且在 2000×128 内）`);
      return;
    }
    const min = Number(r.minText);
    const max = Number(r.maxText);
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) {
      errors.push(`变量 ${formatAddr(addr)} 的上下界「${r.minText} / ${r.maxText}」必须是安全整数`);
      return;
    }
    if (min > max) {
      errors.push(`变量 ${formatAddr(addr)} 下界 ${min} 大于上界 ${max}`);
      return;
    }
    variables.push({ addr, name: r.name.trim() || formatAddr(addr), min, max, locked: r.locked });
  });

  const constraints: GoalSpec['constraints'] = [];
  d.constraints.forEach((r, i) => {
    const addr = parseAddr(r.addrText.trim());
    if (!addr || !inBounds(addr)) {
      errors.push(`约束第 ${i + 1} 行公式格地址「${r.addrText}」非法`);
      return;
    }
    if (r.targetText.trim() === '') errors.push(`约束 ${formatAddr(addr)} 的目标值为空`);
    constraints.push({
      id: `c-${i + 1}`,
      addr,
      relation: r.relation,
      targetText: r.targetText.trim(),
      name: r.name.trim() || `约束${i + 1}`,
    });
  });

  const costAddr = parseAddr(d.cost.addrText.trim());
  if (!costAddr || !inBounds(costAddr)) errors.push(`费用格地址「${d.cost.addrText}」非法`);
  if (d.cost.capText.trim() === '') errors.push('费用上限为空');

  if (variables.length === 0) errors.push('至少需要 1 个变量格（最多 6 个）');
  if (variables.length > 6) errors.push('变量最多 6 个');
  if (constraints.length === 0) errors.push('至少需要 1 条公式约束');
  if (errors.length > 0) return { errors };
  return {
    spec: {
      variables,
      constraints,
      cost: { addr: costAddr!, capText: d.cost.capText.trim() },
      criterion: 'change-first',
      tieBreak: 'declaration-value-vector',
      leafBudget: d.leafBudget,
    },
    errors: [],
  };
}

interface GoalRun {
  draftSignature: string;
  fingerprint: string;
  spec: GoalSpec;
  model: GoalModel;
  result: SolveResult;
  frozenEntries: SheetEntry[];
  frozenProject: ReturnType<typeof exportProject>;
}

interface GoalPlannerProps {
  engine: WorkbookEngine;
  open: boolean;
  seed: { scenarioId: string; nonce: number } | null;
  version: Revisions;
  selectionFocus: CellAddr;
  onClose: () => void;
  onJump: (addr: CellAddr) => void;
  onNotify: (text: string, error?: boolean) => void;
}

/** 公式原文中定位运算符号的高亮片段。 */
function MarkedFormula({ reject }: { reject: AffineReject }) {
  const raw = reject.formulaRaw || reject.spanText;
  const s = Math.max(0, Math.min(reject.start, raw.length));
  const e = Math.max(s, Math.min(reject.end, raw.length));
  const marked = raw.slice(s, e) || reject.spanText;
  return (
    <code className="goal-formula-code">
      {raw.slice(0, s)}
      <mark className="goal-op-mark" title={reject.message}>{marked}</mark>
      {raw.slice(e)}
    </code>
  );
}

function RationalText({ num, den, display }: { num: bigint; den: bigint; display?: string }) {
  return (
    <span className="goal-rat" title={`精确有理数 ${num.toString()}/${den.toString()}`}>
      {display ?? toDisplayString({ num, den })}
      <small>（{num.toString()}/{den.toString()}）</small>
    </span>
  );
}

export function GoalPlanner(props: GoalPlannerProps) {
  const { engine, open, seed, version, selectionFocus, onClose, onJump, onNotify } = props;

  const [draft, setDraft] = useState<PlannerDraft>(() =>
    specToDraft(cloneSpec(getGoalScenario(seed?.scenarioId ?? 'goal-example')!.spec)),
  );
  const [run, setRun] = useState<GoalRun | null>(null);
  const [runIssues, setRunIssues] = useState<GoalIssue[] | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [appliedPlan, setAppliedPlan] = useState<ApplicationPlanData | null>(null);
  const [importReport, setImportReport] = useState<GoalImportReport | null>(null);
  const [importDoc, setImportDoc] = useState<GoalPlanDocument | null>(null);
  const [storeMsg, setStoreMsg] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const verifyRef = useRef<HTMLDivElement>(null);

  const focusLabel = formatAddr(selectionFocus);

  // Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const draftSignature = useMemo(() => JSON.stringify(draft), [draft]);
  const liveFingerprint = useMemo(() => fingerprintEngine(engine), [engine, version]);

  // 实时仿射分析：随草稿/表格修订联动，给出展开语义或可定位拒绝
  const analysis = useMemo(() => {
    const { spec, errors } = draftToSpec(draft);
    if (!spec) return { ok: false as const, issues: errors.map((m) => ({ kind: 'SPEC' as const, message: m })), spec: null };
    try {
      const model = buildGoalModel(engine, spec);
      return { ok: true as const, model, spec, issues: [] as GoalIssue[] };
    } catch (e) {
      const ge = e as GoalBuildError;
      return { ok: false as const, issues: ge.issues, spec };
    }
    // version 变化意味着基础表内容可能被编辑，需要重新展开
  }, [draft, engine, version]);

  const stale = run !== null && (liveFingerprint !== run.fingerprint || draftSignature !== run.draftSignature);

  const loadScenario = (id: string, autoRun = true): void => {
    const scenario = getGoalScenario(id);
    if (!scenario) return;
    engine.replaceAll(scenario.entries);
    const d = specToDraft(cloneSpec(scenario.spec));
    setDraft(d);
    setImportReport(null);
    setImportDoc(null);
    setAppliedPlan(null);
    setStoreMsg(null);
    if (autoRun) {
      void runWithDraft(d, scenario.spec);
    }
  };

  // 首次打开且带有 seed（工具栏按钮载入标准示例）时自动跑一次
  const seededRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const sid = seed?.scenarioId ?? 'goal-example';
    if (seededRef.current === `seed-${seed?.nonce ?? 0}-${sid}`) return;
    seededRef.current = `seed-${seed?.nonce ?? 0}-${sid}`;
    const scenario = getGoalScenario(sid);
    if (scenario) {
      engine.replaceAll(scenario.entries);
      const d = specToDraft(cloneSpec(scenario.spec));
      setDraft(d);
      void runWithDraft(d, scenario.spec);
    }
    // 仅在 open/seed 变化时执行
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, seed?.nonce]);

  function captureEntries(): SheetEntry[] {
    const entries: SheetEntry[] = [];
    for (const c of engine.allContents()) entries.push({ addr: { ...c.addr }, raw: c.raw });
    return entries;
  }

  function runWithDraft(d: PlannerDraft, presetSpec?: GoalSpec): boolean {
    const built = presetSpec ? { spec: presetSpec, errors: [] as string[] } : draftToSpec(d);
    if (!built.spec) {
      setRunIssues(built.errors.map((m) => ({ kind: 'SPEC' as const, message: m })));
      setRun(null);
      return false;
    }
    let model: GoalModel;
    try {
      model = buildGoalModel(engine, built.spec);
    } catch (e) {
      setRunIssues((e as GoalBuildError).issues);
      setRun(null);
      return false;
    }
    const result = solveGoalModel(model, { leafBudget: built.spec.leafBudget });
    const frozenEntries = captureEntries();
    const frozenProject = exportProject(engine, new Date().toISOString());
    const r: GoalRun = {
      draftSignature: JSON.stringify(d),
      fingerprint: fingerprintEntriesLocal(frozenEntries),
      spec: built.spec,
      model,
      result,
      frozenEntries,
      frozenProject,
    };
    setRun(r);
    setRunIssues(null);
    setAppliedPlan(null);
    setSelectedKey(
      result.bestChangeFirst?.values.join(',') ?? result.candidates[0]?.values.join(',') ?? null,
    );
    return true;
  }

  const handleRun = (): void => {
    runWithDraft(draft);
  };

  const selectedCandidate: Candidate | null = useMemo(() => {
    if (!run || !selectedKey) return null;
    return run.result.candidates.find((c) => c.values.join(',') === selectedKey) ?? null;
  }, [run, selectedKey]);

  const isolatedCheck: IsolatedCandidateCheck | null = useMemo(() => {
    if (!run || !selectedCandidate) return null;
    return verifyCandidateOnIsolatedTable(run.frozenEntries, run.model, selectedCandidate.values);
  }, [run, selectedCandidate]);

  const updateVar = (id: string, patch: Partial<VarRow>): void => {
    setDraft((d) => ({ ...d, vars: d.vars.map((v) => (v.id === id ? { ...v, ...patch } : v)) }));
  };
  const updateConstraint = (id: string, patch: Partial<ConstraintRow>): void => {
    setDraft((d) => ({ ...d, constraints: d.constraints.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
  };

  const addVar = (): void => {
    if (draft.vars.length >= 6) return;
    setDraft((d) => ({
      ...d,
      vars: [
        ...d.vars,
        { id: nextRowId(), addrText: focusLabel, name: `变量${d.vars.length + 1}`, minText: '0', maxText: '10', locked: false },
      ],
    }));
  };
  const addConstraint = (): void => {
    setDraft((d) => ({
      ...d,
      constraints: [
        ...d.constraints,
        { id: nextRowId(), addrText: focusLabel, relation: 'eq', targetText: '', name: `约束${d.constraints.length + 1}` },
      ],
    }));
  };
  const useFocusFor = (kind: 'var' | 'constraint' | 'cost', id?: string): void => {
    if (kind === 'var' && id) updateVar(id, { addrText: focusLabel });
    else if (kind === 'constraint' && id) updateConstraint(id, { addrText: focusLabel });
    else setDraft((d) => ({ ...d, cost: { ...d.cost, addrText: focusLabel } }));
  };

  const adoptDocument = (doc: GoalPlanDocument): void => {
    // 以冻结表重建主表，再按规格重新建模搜索（导入复核已在隔离引擎完成）
    const { entries } = parseProject(doc.frozenTable);
    engine.replaceAll(entries);
    const d = specToDraft(cloneSpec(doc.spec));
    setDraft(d);
    const ok = runWithDraft(d, cloneSpec(doc.spec));
    if (ok && doc.evidence?.bestChangeFirstKey) setSelectedKey(doc.evidence.bestChangeFirstKey);
  };

  const onImportFile = async (file: File): Promise<void> => {
    try {
      const text = await file.text();
      const doc = parseGoalPlanDocument(JSON.parse(text) as unknown);
      const report = reverifyGoalPlanDocument(doc);
      setImportReport(report);
      setImportDoc(doc);
      if (!report.ok) {
        onNotify('规划 JSON 导入复核未通过，详见报告；未改动当前表格', true);
        return;
      }
      adoptDocument(doc);
      onNotify(`导入复核通过：${report.candidateReports.length} 个候选全部在隔离表重算成立，已载入冻结表与搜索结果`);
    } catch (e) {
      setImportReport({
        ok: false,
        errors: [`导入失败：${(e as Error).message}`],
        warnings: [],
        candidateReports: [],
        resolver: null,
        docBestChangeFirstKey: null,
        docBestCostFirstKey: null,
      });
      onNotify(`规划 JSON 导入失败：${(e as Error).message}`, true);
    }
  };

  const buildCurrentDocument = (): GoalPlanDocument | null => {
    if (!run) return null;
    return buildGoalPlanDocument({
      spec: run.spec,
      model: run.model,
      result: run.result,
      frozenProject: run.frozenProject,
      nowIso: new Date().toISOString(),
      applicationPlan: appliedPlan,
    });
  };

  const onExport = (): void => {
    const doc = buildCurrentDocument();
    if (!doc) {
      onNotify('请先执行精确搜索，再导出规划 JSON', true);
      return;
    }
    try {
      downloadJson(`integer-goal-plan-${Date.now()}.json`, doc);
      onNotify('规划 JSON 已导出：含规格、冻结表、公式语义、搜索证据、准则与候选');
    } catch (e) {
      onNotify(`导出失败：${(e as Error).message}`, true);
    }
  };

  const onSaveSections = async (): Promise<void> => {
    const doc = buildCurrentDocument();
    if (!doc) {
      onNotify('请先执行精确搜索，再分开保存四段', true);
      return;
    }
    try {
      await saveGoalSections(doc, new Date().toISOString());
      setStoreMsg('已分四条记录保存到 IndexedDB 库 local-formula-goal-planner：spec / frozen-table / evidence / application');
      onNotify('规格、冻结表、搜索证据、应用计划已分开保存');
    } catch (e) {
      onNotify(`分段保存失败：${(e as Error).message}`, true);
    }
  };

  const onLoadSections = async (): Promise<void> => {
    try {
      const sec = await loadGoalSections();
      if (!sec || !sec.spec || !sec.frozenTable) {
        onNotify('没有找到已分开保存的规划段', true);
        return;
      }
      const bundle = (sec.evidenceBundle ?? {}) as { evidence?: GoalPlanDocument['evidence']; candidates?: GoalPlanDocument['candidates']; semantics?: GoalPlanDocument['semantics'] };
      const doc: GoalPlanDocument = {
        format: 'local-formula-spreadsheet/goal-plan',
        version: 1,
        exportedAt: sec.savedAt ?? new Date().toISOString(),
        spec: sec.spec as GoalSpec,
        semantics: bundle.semantics ?? [],
        frozenTable: sec.frozenTable as GoalPlanDocument['frozenTable'],
        evidence: bundle.evidence ?? null,
        candidates: bundle.candidates ?? [],
        applicationPlan: (sec.application as ApplicationPlanData | null) ?? null,
      };
      const report = reverifyGoalPlanDocument(doc);
      setImportReport(report);
      setImportDoc(doc);
      if (report.ok) {
        adoptDocument(doc);
        setStoreMsg(`已恢复 ${sec.savedAt ?? ''} 分开保存的规划，并通过导入端复核`);
        onNotify('已恢复分段存档并重新核验');
      } else {
        onNotify('分段存档复核未通过，未载入', true);
      }
    } catch (e) {
      onNotify(`恢复存档失败：${(e as Error).message}`, true);
    }
  };

  const onConfirm = (): void => {
    if (!run || !selectedCandidate) return;
    if (stale) {
      onNotify('源表或规格在搜索后发生变化，旧候选待重验；请重新搜索后再确认', true);
      return;
    }
    // 确认前对“当前主表快照”再做一次隔离重算，不只信点击时的冻结表复核
    const liveCheck = verifyCandidateAgainstLiveSnapshot(engine, run.model, selectedCandidate.values);
    if (!liveCheck.ok) {
      onNotify(`确认被拦截：当前表复核未通过（${liveCheck.summary}）`, true);
      return;
    }
    const before = run.spec.variables.map((v) => ({ addr: formatAddr(v.addr), raw: engine.getRaw(v.addr) }));
    const edits = run.spec.variables.map((v, i) => ({ addr: { ...v.addr }, raw: String(selectedCandidate.values[i]) }));
    // 一次 applyEdits = 一条撤销记录，Ctrl+Z 一次还原全部旧量
    engine.applyEdits(edits);
    const plan: ApplicationPlanData = {
      status: 'confirmed',
      confirmedAt: new Date().toISOString(),
      candidateKey: selectedCandidate.values.join(','),
      values: [...selectedCandidate.values],
      changeTotal: selectedCandidate.changeTotal.toString(),
      costExact: `${selectedCandidate.cost.num}/${selectedCandidate.cost.den}`,
      fingerprint: run.fingerprint,
      before,
      after: edits.map((e) => ({ addr: formatAddr(e.addr), raw: e.raw })),
    };
    setAppliedPlan(plan);
    onNotify(`已一次性写入 ${edits.length} 个变量格（候选 ${plan.candidateKey}）；Ctrl+Z 可一次还原完整旧量，取消/关闭不会改表`);
  };

  if (!open) return null;

  const result = run?.result ?? null;
  const issues = runIssues ?? (analysis.ok ? [] : analysis.issues);
  const affineRejects = issues.filter((i): i is Extract<AffineIssue, { kind: 'AFFINE' }> => i.kind === 'AFFINE');
  const otherIssues = issues.filter((i) => i.kind !== 'AFFINE');

  return (
    <div className="goal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="goal-modal" role="dialog" aria-modal="true" aria-label="整数目标规划">
        <div className="goal-header">
          <div>
            <h2>整数目标规划 <span className="goal-badge">精确有理数 · 整数枚举 · 主准则：改动最小优先</span></h2>
            <div className="goal-sub">
              变量为至多 6 个原数值输入格（有限整数域）；公式沿依赖与 SUM 展开为可证明仿射式；
              所有约束在 bigint 精确有理数上比较，不靠浮点容差。
            </div>
          </div>
          <button className="goal-close" onClick={onClose} title="关闭（不写入表格）">✕</button>
        </div>

        <div className="goal-body">
          {/* 场景与预算 */}
          <section className="goal-section">
            <h3>场景与搜索预算</h3>
            <div className="goal-row wrap">
              <label className="goal-field">
                内置情形
                <select
                  defaultValue=""
                  onChange={(e) => { if (e.target.value) loadScenario(e.target.value); e.target.value = ''; }}
                >
                  <option value="" disabled>选择场景（载入对应基础表并自动搜索）…</option>
                  {GOAL_SCENARIOS.map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </label>
              <button onClick={() => loadScenario('goal-example')}>载入标准示例</button>
              <button onClick={() => loadScenario('goal-parity')}>奇偶无解情形</button>
              <button onClick={() => loadScenario('goal-denom')}>分母含变量拒绝</button>
              <label className="goal-field">
                叶节点预算
                <select value={draft.leafBudget} onChange={(e) => setDraft((d) => ({ ...d, leafBudget: Number(e.target.value) }))}>
                  <option value={50000}>5 万</option>
                  <option value={500000}>50 万（默认）</option>
                  <option value={5000000}>500 万</option>
                </select>
              </label>
              <span className="goal-hint">预算用尽仅预览合规候选，不宣称最优、不判无解</span>
            </div>
          </section>

          {/* ① 变量域 */}
          <section className="goal-section">
            <h3>① 变量域（原数值输入格，1..6 个；锁定 = 域缩为当前值）</h3>
            <table className="goal-table">
              <thead>
                <tr><th>地址</th><th>名称</th><th>当前值</th><th>下界</th><th>上界</th><th>锁定</th><th>有效域</th><th></th></tr>
              </thead>
              <tbody>
                {draft.vars.map((v) => {
                  const addr = parseAddr(v.addrText.trim());
                  const cur = addr ? engine.getContent(addr) : undefined;
                  const curNum = cur?.kind === 'number' && cur.value ? cur.value : null;
                  const curText = curNum ? `${curNum.num}/${curNum.den}` : cur?.raw || '—';
                  const curIsInt = curNum !== null && curNum.den === 1n;
                  const lo = v.locked && curIsInt ? curNum!.num.toString() : v.minText;
                  const hi = v.locked && curIsInt ? curNum!.num.toString() : v.maxText;
                  return (
                    <tr key={v.id}>
                      <td>
                        <div className="goal-addr-cell">
                          <input value={v.addrText} onChange={(e) => updateVar(v.id, { addrText: e.target.value })} placeholder="B3" />
                          <button type="button" title={`用网格选区焦点 ${focusLabel}`} onClick={() => useFocusFor('var', v.id)}>用选中格</button>
                        </div>
                      </td>
                      <td><input value={v.name} onChange={(e) => updateVar(v.id, { name: e.target.value })} /></td>
                      <td className="goal-num">{curText}</td>
                      <td><input className="goal-int" value={v.minText} onChange={(e) => updateVar(v.id, { minText: e.target.value })} inputMode="numeric" /></td>
                      <td><input className="goal-int" value={v.maxText} onChange={(e) => updateVar(v.id, { maxText: e.target.value })} inputMode="numeric" /></td>
                      <td className="goal-center"><input type="checkbox" checked={v.locked} onChange={(e) => updateVar(v.id, { locked: e.target.checked })} /></td>
                      <td className="goal-num">{v.locked ? `[${lo}, ${hi}] 单点` : `[${v.minText}, ${v.maxText}]`}</td>
                      <td><button type="button" className="goal-del" onClick={() => setDraft((d) => ({ ...d, vars: d.vars.filter((x) => x.id !== v.id) }))}>删除</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <button onClick={addVar} disabled={draft.vars.length >= 6}>+ 添加变量（{draft.vars.length}/6）</button>
          </section>

          {/* ② 约束 */}
          <section className="goal-section">
            <h3>② 公式结果约束（选公式格作为等式或上下界；仅接受可证明仿射的表达式）</h3>
            {draft.constraints.map((c, i) => (
              <div key={c.id} className="goal-constraint-row">
                <input className="goal-addr-input" value={c.addrText} onChange={(e) => updateConstraint(c.id, { addrText: e.target.value })} placeholder="B6" />
                <button type="button" onClick={() => useFocusFor('constraint', c.id)}>用选中格</button>
                <select value={c.relation} onChange={(e) => updateConstraint(c.id, { relation: e.target.value as Relation })}>
                  <option value="eq">{RELATION_TEXT.eq}</option>
                  <option value="le">{RELATION_TEXT.le}</option>
                  <option value="ge">{RELATION_TEXT.ge}</option>
                </select>
                <input className="goal-target" value={c.targetText} onChange={(e) => updateConstraint(c.id, { targetText: e.target.value })} placeholder="目标值（十进制精确）" />
                <input className="goal-cname" value={c.name} onChange={(e) => updateConstraint(c.id, { name: e.target.value })} placeholder="约束名称" />
                <button type="button" className="goal-del" onClick={() => setDraft((d) => ({ ...d, constraints: d.constraints.filter((x) => x.id !== c.id) }))}>删除</button>
                <div className="goal-expand">
                  {analysis.ok && analysis.model.constraints[i] ? (
                    <>
                      <span className="goal-expand-ok">✓ 仿射展开：</span>
                      <code>{analysis.model.constraints[i].math}</code>
                      <details className="goal-trace"><summary>展开痕迹（{analysis.model.constraints[i].extract.trace.length} 条）</summary>
                        <ul>{analysis.model.constraints[i].extract.trace.map((t, j) => <li key={j}>{t.text}</li>)}</ul>
                      </details>
                    </>
                  ) : (
                    <span className="goal-expand-err">该约束暂未能展开（见下方问题定位）</span>
                  )}
                </div>
              </div>
            ))}
            <button onClick={addConstraint}>+ 添加约束</button>

            {/* 拒绝定位 */}
            {affineRejects.length > 0 && (
              <div className="goal-issue-box error">
                <strong>仿射性拒绝（已定位到运算，不以样本近似为线性）：</strong>
                {affineRejects.map((issue, i) => (
                  <div key={i} className="goal-reject-card">
                    <div>{issue.reject.message}</div>
                    <div className="goal-reject-loc">
                      格 <button onClick={() => { const a = parseAddr(issue.reject.formulaAddr); if (a) onJump(a); }}>{issue.reject.formulaAddr}</button>
                      ：<MarkedFormula reject={issue.reject} />
                    </div>
                    <div className="goal-hint">{issue.reject.detail}</div>
                    {issue.reject.involvedVars.length > 0 && <div className="goal-hint">涉及变量：{issue.reject.involvedVars.join('、')}</div>}
                  </div>
                ))}
              </div>
            )}
            {otherIssues.length > 0 && (
              <div className="goal-issue-box warn">
                <strong>规格/域问题：</strong>
                <ul>{otherIssues.map((issue, i) => <li key={i}>{issue.kind === 'COST_NONNEG' ? issue.message : issue.message}</li>)}</ul>
              </div>
            )}
          </section>

          {/* ③ 费用 */}
          <section className="goal-section">
            <h3>③ 非负费用公式与费用上限</h3>
            <div className="goal-row wrap">
              <input className="goal-addr-input" value={draft.cost.addrText} onChange={(e) => setDraft((d) => ({ ...d, cost: { ...d.cost, addrText: e.target.value } }))} placeholder="费用格 B7" />
              <button type="button" onClick={() => useFocusFor('cost')}>用选中格</button>
              <label className="goal-field">上限
                <input className="goal-target" value={draft.cost.capText} onChange={(e) => setDraft((d) => ({ ...d, cost: { ...d.cost, capText: e.target.value } }))} placeholder="8" />
              </label>
              {analysis.ok ? (
                <span className="goal-expand-ok">✓ 费用语义：<code>{analysis.model.cost.math}</code>；域内精确区间
                  <RationalText num={analysis.model.cost.domainMin.num} den={analysis.model.cost.domainMin.den} /> ~
                  <RationalText num={analysis.model.cost.domainMax.num} den={analysis.model.cost.domainMax.den} />
                  （最小值 ≥ 0，非负性可证明）</span>
              ) : (
                <span className="goal-expand-err">费用语义暂未通过分析</span>
              )}
            </div>
          </section>

          {/* 搜索 */}
          <section className="goal-section goal-run-bar">
            <button className="primary goal-run-btn" onClick={handleRun}>精确搜索整数候选</button>
            <span className="goal-hint">
              DFS 枚举有效整数域 + 精确有理区间剪枝；一次搜索同时给出「改动最小优先（主推荐）」与「费用优先（对照）」，
              完全并列按变量声明顺序值向量裁决。
            </span>
          </section>

          {/* 导入复核报告 */}
          {importReport && (
            <section className={`goal-section goal-report ${importReport.ok ? 'ok' : 'error'}`}>
              <h3>导入端强制复核报告 {importReport.ok ? '✓ 通过' : '✗ 未通过'}</h3>
              {importReport.errors.length > 0 && <ul>{importReport.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>}
              {importReport.warnings.length > 0 && <div className="goal-hint">提示：{importReport.warnings.join('；')}</div>}
              {importReport.resolver && (
                <div className="goal-hint">
                  冻结表重建后重新搜索：穷尽={String(importReport.resolver.exhaustive)}，合规候选 {importReport.resolver.feasibleCount} 个；
                  复现最优键 改动优先 {importReport.resolver.bestChangeFirstKey ?? '—'} / 费用优先 {importReport.resolver.bestCostFirstKey ?? '—'}；
                  与文档最优标签一致={String(importReport.resolver.matchesDocumentBest)}。
                  文档内 {importReport.candidateReports.length} 个候选已逐个在隔离表重算。
                </div>
              )}
              {importDoc && importReport.ok && <div className="goal-hint">已采用导入文档：规格、冻结表、证据与候选载入规划器；可点候选复核后确认写入。</div>}
            </section>
          )}

          {/* 证据 */}
          {run && result && (
            <section className="goal-section">
              <h3>搜索证据（已搜索范围 · 最佳完整候选 · 最优性依据）</h3>
              <div className="goal-badges">
                <span className={`goal-pill ${result.exhaustive ? 'ok' : 'warn'}`}>
                  {result.exhaustive ? '已穷尽全整数域' : `预算停止（${result.stopReason}）`}
                </span>
                <span className="goal-pill">笛卡尔积 {result.boxSize.toString()} 组合</span>
                <span className="goal-pill">访问节点 {result.nodesVisited}</span>
                <span className="goal-pill">完整赋值 {result.leavesExamined}</span>
                <span className="goal-pill">区间剪枝 {result.prunedByInterval}</span>
                <span className="goal-pill ok">合规候选 {result.feasibleCount}</span>
              </div>
              <div className="goal-range-table">
                <table className="goal-table compact">
                  <thead><tr><th>变量</th><th>当前</th><th>有效域</th><th>域大小</th><th>锁定</th></tr></thead>
                  <tbody>
                    {run.model.vars.map((v) => (
                      <tr key={v.key}>
                        <td>{v.label} {v.name}</td>
                        <td className="goal-num">{v.currentInt}</td>
                        <td className="goal-num">[{v.lo}, {v.hi}]</td>
                        <td className="goal-num">{v.hi - v.lo + 1}</td>
                        <td>{v.locked ? '是（缩为当前值）' : '否'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="goal-basis">{result.optimalityBasis}</p>
              {result.stoppedPath && (
                <p className="goal-hint">停止时搜索路径前缀：[{result.stoppedPath.join(', ')}]（DFS 声明顺序升序）</p>
              )}

              {result.feasibleCount === 0 && result.fractionalWitness && (
                <div className="goal-witness">
                  <h4>分数松弛见证（解释“有小数解但无整数解”）</h4>
                  <div>等式语义：{result.fractionalWitness.equations.join('；')}</div>
                  <div>
                    有理赋值：
                    {result.fractionalWitness.point.length > 0
                      ? result.fractionalWitness.point.map((r, i) => (
                          <span key={i} className="goal-rat-pill">{run.model.labels[i]}={toDisplayString(r)}（{r.num.toString()}/{r.den.toString()}）</span>
                        ))
                      : '无'}
                    {' '}——{result.fractionalWitness.satisfiesAll ? '该分数点满足域与全部约束/费用界' : '该分数点仅满足等式或部分关系'}
                  </div>
                  <div className="goal-hint">{result.fractionalWitness.note}</div>
                  <details><summary>逐项精确核验</summary>
                    <ul>{result.fractionalWitness.checks.map((c, i) => (
                      <li key={i} className={c.ok ? 'goal-ok-text' : 'goal-err-text'}>{c.ok ? '✓' : '✗'} {c.addr} {c.title}：{c.detail}</li>
                    ))}</ul>
                  </details>
                </div>
              )}

              {result.diagnosis && (
                <div className="goal-diagnosis">
                  <h4>无解诊断（穷尽后零合规候选）</h4>
                  <p>{result.diagnosis.summary}</p>
                  {result.diagnosis.intervalContradictions.length > 0 && (
                    <ul>
                      {result.diagnosis.intervalContradictions.map((c, i) => (
                        <li key={i} className="goal-err-text">{c.addr}（{c.relation}）：{c.reason}</li>
                      ))}
                    </ul>
                  )}
                  {result.diagnosis.currentViolations.length > 0 && (
                    <details open><summary>当前/锁定计划的违例逐项</summary>
                      <ul>{result.diagnosis.currentViolations.map((l, i) => <li key={i} className="goal-err-text">{l.text}</li>)}</ul>
                    </details>
                  )}
                </div>
              )}
            </section>
          )}

          {/* 推荐方案 */}
          {run && result && (result.bestChangeFirst || result.bestCostFirst) && (
            <section className="goal-section">
              <h3>推荐方案（两种准则都满足全部约束；主准则由应用固定，不把选择推给用户）</h3>
              <div className="goal-rec-grid">
                <RecCard
                  title="★ 主推荐：改动最小优先"
                  subtitle="先最小相对当前量的绝对改动，再最小真实费用；并列按声明顺序值向量"
                  candidate={result.bestChangeFirst}
                  optimal={result.bestChangeFirstOptimal}
                  selected={selectedKey === result.bestChangeFirst?.values.join(',')}
                  onSelect={() => result.bestChangeFirst && setSelectedKey(result.bestChangeFirst.values.join(','))}
                  model={run.model}
                  current={run.model.vars.map((v) => v.currentInt)}
                  badge="采用此候选"
                />
                <RecCard
                  title="对照：节费优先"
                  subtitle="先最小真实费用，再最小改动；用于解释推荐会改动多少原计划"
                  candidate={result.bestCostFirst}
                  optimal={result.bestCostFirstOptimal}
                  selected={selectedKey === result.bestCostFirst?.values.join(',')}
                  onSelect={() => result.bestCostFirst && setSelectedKey(result.bestCostFirst.values.join(','))}
                  model={run.model}
                  current={run.model.vars.map((v) => v.currentInt)}
                  badge="查看此候选"
                />
              </div>
            </section>
          )}

          {/* 候选清单 + 隔离复核 + 确认 */}
          {run && result && result.candidates.length > 0 && (
            <section className="goal-section" ref={verifyRef}>
              <h3>合规候选清单（点击行在隔离表重算全部原式）</h3>
              <div className="goal-cand-scroll">
                <table className="goal-table candidate-table">
                  <thead>
                    <tr><th>选</th><th>候选值（声明顺序）</th><th>逐项改动</th><th>总改动</th><th>真实费用</th><th>约束余量</th><th>标记</th></tr>
                  </thead>
                  <tbody>
                    {result.candidates.map((c) => {
                      const key = c.values.join(',');
                      const isSel = key === selectedKey;
                      const allOk = c.lines.every((l) => l.satisfied);
                      return (
                        <tr key={key} className={isSel ? 'selected' : ''} onClick={() => setSelectedKey(key)}>
                          <td className="goal-center"><input type="radio" name="goal-cand" checked={isSel} onChange={() => setSelectedKey(key)} /></td>
                          <td className="goal-num">{c.values.map((v, i) => <span key={i} className="goal-vec">{run.model.labels[i]}={v}</span>)}</td>
                          <td className="goal-num">{c.changes.map((d) => d).join(' / ')}</td>
                          <td className="goal-num"><b>{c.changeTotal.toString()}</b></td>
                          <td className="goal-num"><RationalText num={c.cost.num} den={c.cost.den} /></td>
                          <td>{allOk ? <span className="goal-ok-text">全部满足</span> : <span className="goal-err-text">有违例</span>}</td>
                          <td>
                            {result.bestChangeFirst?.values.join(',') === key && <span className="goal-tag primary">改动最优</span>}
                            {result.bestCostFirst?.values.join(',') === key && <span className="goal-tag">费用最优</span>}
                            {!result.exhaustive && <span className="goal-tag warn">预算内预览</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {selectedCandidate && isolatedCheck && (
                <div className={`goal-verify ${isolatedCheck.ok ? 'ok' : 'error'}`}>
                  <h4>隔离表重算复核 — 候选 ({selectedCandidate.values.join(', ')})</h4>
                  <p>{isolatedCheck.summary}</p>
                  <table className="goal-table compact">
                    <thead><tr><th>公式格</th><th>原公式</th><th>仿射预测（精确）</th><th>隔离表真实重算</th><th>一致</th><th>关系</th></tr></thead>
                    <tbody>
                      {isolatedCheck.watched.map((w) => (
                        <tr key={w.addr}>
                          <td>{w.addr}<br /><small>{w.title}</small></td>
                          <td><code>{w.formulaRaw}</code></td>
                          <td className="goal-num">{w.predictedExact}</td>
                          <td className="goal-num">{w.actualExact ?? w.status} {w.actualExact && <small>（{w.actualDisplay}）</small>}</td>
                          <td>{w.match ? <span className="goal-ok-text">✓</span> : <span className="goal-err-text">✗</span>}</td>
                          <td>{w.relationSatisfied ? <span className="goal-ok-text">满足</span> : <span className="goal-err-text">不满足</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {isolatedCheck.sheetErrors.length > 0 && (
                    <details><summary>隔离表内其他错误格（{isolatedCheck.sheetErrors.length}）</summary>
                      <ul>{isolatedCheck.sheetErrors.slice(0, 20).map((e, i) => <li key={i}>{e.addr} {e.label}</li>)}</ul>
                    </details>
                  )}
                  <details open>
                    <summary>该候选逐项余量（精确有理数）</summary>
                    <ul>
                      {selectedCandidate.lines.map((l) => (
                        <li key={l.id} className={l.satisfied ? 'goal-ok-text' : 'goal-err-text'}>{l.text}</li>
                      ))}
                    </ul>
                  </details>

                  <div className="goal-confirm-bar">
                    {appliedPlan && appliedPlan.candidateKey === selectedCandidate.values.join(',') ? (
                      <span className="goal-ok-text">
                        ✓ 已写入表格：{appliedPlan.before.map((b, i) => `${b.addr} ${b.raw || '空'}→${appliedPlan.after[i]?.raw}`).join('；')}。
                        可在主网格查看，Ctrl+Z 一次还原全部旧量；若要在新表基础上继续调整，请重新搜索。
                      </span>
                    ) : stale ? (
                      <span className="goal-err-text">⚠ 源表或规格在搜索后发生变化，旧候选待重验；请重新搜索后再确认。</span>
                    ) : (
                      <>
                        <span className="goal-hint">
                          将一次写入 {run.spec.variables.length} 个变量：
                          {run.spec.variables.map((v, i) => `${formatAddr(v.addr)} ${engine.getRaw(v.addr) || '空'}→${selectedCandidate.values[i]}`).join('；')}
                        </span>
                        <button
                          className="primary goal-confirm-btn"
                          disabled={!isolatedCheck.ok || stale}
                          onClick={onConfirm}
                        >
                          确认写入表格（一次写全部变量）
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}

          {storeMsg && <div className="goal-store-msg">{storeMsg}</div>}
        </div>

        <div className="goal-footer">
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onImportFile(f);
              e.target.value = '';
            }}
          />
          <button onClick={() => fileRef.current?.click()}>导入规划 JSON（强制复核）</button>
          <button onClick={onExport} disabled={!run}>导出规划 JSON</button>
          <button onClick={() => void onSaveSections()} disabled={!run}>分开保存四段到本地</button>
          <button onClick={() => void onLoadSections()}>恢复分段存档</button>
          <span className="goal-footer-spacer" />
          <span className="goal-hint">取消/关闭不改动表格；确认写入为单笔原子编辑，撤销一次还原完整旧量</span>
          <button className="primary" onClick={onClose}>完成</button>
        </div>
      </div>
    </div>
  );
}

function RecCard(props: {
  title: string;
  subtitle: string;
  candidate: Candidate | null;
  optimal: boolean;
  selected: boolean;
  onSelect: () => void;
  model: GoalModel;
  current: number[];
  badge: string;
}) {
  const { candidate, optimal, selected, onSelect, model, current, badge } = props;
  if (!candidate) {
    return (
      <div className="goal-rec-card empty">
        <h4>{props.title}</h4>
        <p className="goal-err-text">预算内未预览到合规候选（或域内无解且未穷尽）。</p>
      </div>
    );
  }
  return (
    <div
      className={`goal-rec-card ${selected ? 'selected' : ''}`}
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); } }}
    >
      <h4>{props.title} {optimal ? <span className="goal-tag ok">全局最优</span> : <span className="goal-tag warn">预算内最佳</span>}</h4>
      <p className="goal-rec-sub">{props.subtitle}</p>
      <table className="goal-table compact">
        <thead><tr><th>变量</th><th>原计划</th><th>推荐</th><th>改动</th></tr></thead>
        <tbody>
          {candidate.values.map((v, i) => (
            <tr key={i}>
              <td>{model.labels[i]}</td>
              <td className="goal-num">{current[i]}</td>
              <td className="goal-num"><b>{v}</b></td>
              <td className="goal-num">{v - current[i] === 0 ? '不变' : `${v - current[i] > 0 ? '+' : ''}${v - current[i]}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="goal-rec-metrics">
        <span>总绝对改动：<b>{candidate.changeTotal.toString()}</b></span>
        <span>真实费用：<RationalText num={candidate.cost.num} den={candidate.cost.den} /></span>
      </div>
      <div className="goal-rec-cta">{badge} →</div>
    </div>
  );
}

// 类型守卫辅助
type AffineIssue = Extract<GoalIssue, { kind: 'AFFINE' }>;
function fingerprintEntriesLocal(entries: SheetEntry[]): string {
  return entries.map((e) => `${formatAddr(e.addr)}=${e.raw}`).sort().join('\n');
}
