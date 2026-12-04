import type { CellAddr, Rect } from './address';
import { addrKey, formatAddr, keyToAddr, MAX_COLS, MAX_ROWS } from './address';
import type { CellContent } from './content';
import { buildContent } from './content';
import { DependencyGraph } from './graph';
import { EvalFailure, ERROR_CODE_TEXT, type EvalErrorCode } from './errors';
import { evaluate, type CellReader, type EvalStep } from './evaluator';
import type { Rational } from './rational';

export type CellStatus = 'ok' | 'error' | 'waiting';

export interface CellFailure {
  code: EvalErrorCode;
  label: string;
  detail: string;
  sources: string[];
}

export interface CellRuntime {
  status: CellStatus;
  value?: Rational;
  failure?: CellFailure;
  steps?: EvalStep[];
}

export interface Edit {
  addr: CellAddr;
  raw: string;
}

export interface Revisions {
  content: number;
  graph: number;
  task: number;
  display: number;
}

export interface Diagnostics {
  logicalEdges: number;
  actualRanges: number;
  edgeAdds: number;
  edgeRemoves: number;
  pointQueryVisits: number;
  rangeRebuilds: number;
  taskGenerations: number;
  staleDropped: number;
  waitingCells: number;
  lastEvalCount: number;
  lastDurationMs: number;
  errorsByCode: Record<EvalErrorCode, number>;
}

export interface RangeView {
  owner: string;
  rect: Rect;
  label: string;
}

const EMPTY_RUNTIME: CellRuntime = { status: 'ok' };

interface UndoEntry {
  before: Map<string, string>;
  after: Map<string, string>;
}

/**
 * 工作簿引擎：内容、依赖资格、重算任务、确认显示四套修订各自独立递增。
 * 一次批量编辑先形成完整新内容，再重建依赖、启动新一代重算，
 * 结果只按代次确认，旧任务晚到一律丢弃，绝不回填混合新旧值。
 */
export class WorkbookEngine {
  private contents = new Map<string, CellContent>();
  private runtime = new Map<string, CellRuntime>();
  private graph = new DependencyGraph();
  private revisions: Revisions = { content: 0, graph: 0, task: 0, display: 0 };
  private taskGen = 0;
  private staleDropped = 0;
  private lastEvalCount = 0;
  private lastDurationMs = 0;
  private pending: Promise<void> | null = null;
  private undoStack: UndoEntry[] = [];
  private redoStack: UndoEntry[] = [];
  private listeners = new Set<() => void>();
  private cycleMembers = new Map<string, string[]>();

  // —— 订阅（供 React useSyncExternalStore） ——
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  /** 稳定引用快照：只有真正发生修订时才换引用。 */
  getSnapshot = (): Revisions => this.revisions;

  private bump(kind: keyof Revisions): void {
    this.revisions = { ...this.revisions, [kind]: this.revisions[kind] + 1 };
  }

  private emit(): void {
    for (const cb of this.listeners) cb();
  }

  // —— 只读访问 ——
  getContent(addr: CellAddr): CellContent | undefined {
    return this.contents.get(addrKey(addr));
  }

  getRuntime(addr: CellAddr): CellRuntime {
    return this.runtime.get(addrKey(addr)) ?? EMPTY_RUNTIME;
  }

  getRaw(addr: CellAddr): string {
    return this.contents.get(addrKey(addr))?.raw ?? '';
  }

  *allContents(): IterableIterator<CellContent> {
    yield* this.contents.values();
  }

  get size(): number {
    return this.contents.size;
  }

  precedentsOf(addr: CellAddr): CellAddr[] {
    return [...this.graph.depsOf(addrKey(addr))].map(keyToAddr);
  }

  dependentsOf(addr: CellAddr): CellAddr[] {
    return [...this.graph.subscribersOf(addr)].map(keyToAddr);
  }

  rangesOf(addr: CellAddr): RangeView[] {
    const ok = addrKey(addr);
    return this.graph.rangesOf(ok).map((rect) => ({
      owner: ok,
      rect,
      label: `${formatAddr({ row: rect.top, col: rect.left })}:${formatAddr({
        row: rect.bottom,
        col: rect.right,
      })}`,
    }));
  }

  allRanges(): RangeView[] {
    return this.graph.allRanges.map(({ owner, rect }) => ({
      owner,
      rect,
      label: `${formatAddr({ row: rect.top, col: rect.left })}:${formatAddr({
        row: rect.bottom,
        col: rect.right,
      })}`,
    }));
  }

  cycleOf(addr: CellAddr): string[] | undefined {
    return this.cycleMembers.get(addrKey(addr));
  }

  getDiagnostics(): Diagnostics {
    const errorsByCode: Record<EvalErrorCode, number> = {
      PARSE: 0,
      CYCLE: 0,
      DEPENDENCY: 0,
      TYPE: 0,
      DIV0: 0,
    };
    let waitingCells = 0;
    for (const rt of this.runtime.values()) {
      if (rt.status === 'waiting') waitingCells++;
      else if (rt.failure) errorsByCode[rt.failure.code]++;
    }
    return {
      logicalEdges: this.graph.logicalEdgeCount,
      actualRanges: this.graph.allRanges.length,
      edgeAdds: this.graph.edgeAdds,
      edgeRemoves: this.graph.edgeRemoves,
      pointQueryVisits: this.graph.pointQueryVisits,
      rangeRebuilds: this.graph.rangeRebuilds,
      taskGenerations: this.taskGen,
      staleDropped: this.staleDropped,
      waitingCells,
      lastEvalCount: this.lastEvalCount,
      lastDurationMs: this.lastDurationMs,
      errorsByCode,
    };
  }

  // —— 编辑 ——

  /**
   * 原子批量编辑：先形成完整新内容，再逐属主增量重建依赖，
   * 然后启动新一代重算；受影响公式格立即进入 waiting。
   * 不逐格公布中间结果。
   */
  applyEdits(edits: Edit[], recordHistory = true): void {
    if (edits.length === 0) return;
    const before = new Map<string, string>();
    const after = new Map<string, string>();
    const editedKeys: string[] = [];

    // 1) 完整新内容（全部编辑先落地到一份草稿，再一次性提交）
    const next = new Map(this.contents);
    for (const edit of edits) {
      const key = addrKey(edit.addr);
      if (!editedKeys.includes(key)) editedKeys.push(key);
      if (!before.has(key)) before.set(key, this.contents.get(key)?.raw ?? '');
      after.set(key, edit.raw);
      const content = buildContent(edit.addr, edit.raw);
      if (content.kind === 'blank') next.delete(key);
      else next.set(key, content);
    }
    this.contents = next;
    this.bump('content');

    // 2) 增量重建受影响属主的依赖边与矩形索引
    for (const key of editedKeys) {
      const addr = keyToAddr(key);
      this.graph.rebuild(addr, this.contents.get(key));
    }
    this.bump('graph');

    if (recordHistory) {
      this.undoStack.push({ before, after });
      if (this.undoStack.length > 100) this.undoStack.shift();
      this.redoStack = [];
    }

    // 3) 受影响公式格先标 waiting，再启动新一代重算
    const affected = this.graph.reverseClosure(editedKeys);
    for (const key of affected) {
      const c = this.contents.get(key);
      if (c?.kind === 'formula' && !c.parseError) {
        this.runtime.set(key, { status: 'waiting' });
      }
    }
    this.bump('display');
    this.emit();

    this.scheduleRecalc();
  }

  undo(): boolean {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.redoStack.push(entry);
    this.reapply(entry.before);
    return true;
  }

  redo(): boolean {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.undoStack.push(entry);
    this.reapply(entry.after);
    return true;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  private reapply(rawMap: Map<string, string>): void {
    const edits: Edit[] = [...rawMap.entries()].map(([key, raw]) => ({
      addr: keyToAddr(key),
      raw,
    }));
    this.applyEdits(edits, false);
  }

  // —— 重算调度 —–

  private scheduleRecalc(): void {
    this.taskGen++;
    this.bump('task');
    const gen = this.taskGen;
    this.pending = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        if (gen !== this.taskGen) {
          this.staleDropped++;
          resolve();
          return;
        }
        this.runRecalc(gen);
        resolve();
      });
    });
  }

  /** 同步执行当前代重算（测试与导入需要确定性）。 */
  recalcNow(): void {
    this.taskGen++;
    this.bump('task');
    this.runRecalc(this.taskGen);
  }

  async whenIdle(): Promise<void> {
    while (this.pending) {
      const p = this.pending;
      await p;
      if (this.pending === p) {
        this.pending = null;
        return;
      }
    }
  }

  /**
   * 执行一代重算：
   * 全量公式节点做拓扑分类 → 循环 SCC / 依赖错误 → 拓扑序求值。
   * 代次不符则整代结果丢弃，绝不回填。
   */
  private runRecalc(gen: number): void {
    const started =
      typeof performance !== 'undefined' ? performance.now() : Date.now();
    const formulaKeys = [...this.contents.values()]
      .filter((c) => c.kind === 'formula')
      .map((c) => c.key);

    const { order, cycleNodes, dependencyNodes, cycleMembers } =
      this.graph.classify(formulaKeys);
    this.cycleMembers = cycleMembers;
    const structuralErrorKeys = new Set<string>([...cycleNodes, ...dependencyNodes]);
    for (const c of this.contents.values()) {
      if (c.parseError) structuralErrorKeys.add(c.key);
    }

    const nextRuntime = new Map<string, CellRuntime>();
    let evalCount = 0;

    const reader: CellReader = {
      self: { row: 0, col: 0 },
      kindOf: (addr) => this.contents.get(addrKey(addr))?.kind ?? 'blank',
      readNumber: (addr) => {
        const c = this.contents.get(addrKey(addr));
        if (!c || c.kind === 'blank') return { num: 0n, den: 1n };
        if (c.kind === 'number') return c.value!;
        if (c.kind === 'text') {
          throw new EvalFailure(
            'TYPE',
            `格 ${formatAddr(addr)} 是文本「${c.raw}」，不能作为数值读取`,
            [addr],
          );
        }
        // 公式格：只可能读到已确认的结果（拓扑序保证），错误则依赖失败
        const rt = nextRuntime.get(addrKey(addr));
        if (rt?.status === 'error') {
          throw new EvalFailure(
            'DEPENDENCY',
            `格 ${formatAddr(addr)} 处于错误状态（${rt.failure?.label ?? ''}），其结果不可用`,
            [addr],
          );
        }
        if (rt?.status === 'waiting' || !rt?.value) {
          throw new EvalFailure(
            'DEPENDENCY',
            `格 ${formatAddr(addr)} 尚未完成求值`,
            [addr],
          );
        }
        return rt.value;
      },
    };

    // 第一遍：结构性错误（解析失败、循环 SCC、依赖错误）先落定
    for (const key of formulaKeys) {
      const content = this.contents.get(key)!;
      if (content.parseError) {
        nextRuntime.set(key, {
          status: 'error',
          failure: {
            code: 'PARSE',
            label: ERROR_CODE_TEXT.PARSE,
            detail: content.parseError,
            sources: [],
          },
        });
        continue;
      }
      if (cycleNodes.has(key)) {
        nextRuntime.set(key, {
          status: 'error',
          failure: {
            code: 'CYCLE',
            label: ERROR_CODE_TEXT.CYCLE,
            detail: `位于循环 ${(cycleMembers.get(key) ?? [key]).map((k) => formatAddr(keyToAddr(k))).join(' → ')} 中；依赖环上的格不沿旧值计算`,
            sources: (cycleMembers.get(key) ?? [key]).map((k) => formatAddr(keyToAddr(k))),
          },
        });
        continue;
      }
      if (dependencyNodes.has(key)) {
        const sources = [...this.graph.depsOf(key)]
          .filter((d) => structuralErrorKeys.has(d))
          .map((k) => formatAddr(keyToAddr(k)));
        nextRuntime.set(key, {
          status: 'error',
          failure: {
            code: 'DEPENDENCY',
            label: ERROR_CODE_TEXT.DEPENDENCY,
            detail: `依赖的格存在循环或错误，本格不能求值`,
            sources,
          },
        });
        continue;
      }
    }

    // 第二遍：严格按拓扑序求值，保证读到的公式依赖都已在本代确认
    for (const key of order) {
      const content = this.contents.get(key);
      if (!content || content.kind !== 'formula' || content.parseError) continue;
      if (cycleNodes.has(key) || dependencyNodes.has(key)) continue;
      const addr = keyToAddr(key);
      const steps: EvalStep[] = [];
      try {
        reader.self = addr;
        const value = evaluate(content.ast!, content.raw.slice(1), reader, steps);
        nextRuntime.set(key, { status: 'ok', value, steps });
        evalCount++;
      } catch (e) {
        const f = e instanceof EvalFailure ? e : new EvalFailure('TYPE', String(e));
        nextRuntime.set(key, {
          status: 'error',
          steps,
          failure: {
            code: f.code,
            label: ERROR_CODE_TEXT[f.code],
            detail: f.detail,
            sources: f.sourceLabels(),
          },
        });
      }
    }

    const finished =
      typeof performance !== 'undefined' ? performance.now() : Date.now();

    // 代次闸：旧任务晚到，整代结果丢弃，不允许回填
    if (gen !== this.taskGen) {
      this.staleDropped++;
      return;
    }

    // 清除已消失公式格的旧运行态，合并新结果
    const merged = new Map<string, CellRuntime>();
    for (const [key, rt] of this.runtime) {
      if (this.contents.has(key)) merged.set(key, rt);
    }
    for (const [key, rt] of nextRuntime) merged.set(key, rt);
    this.runtime = merged;
    this.lastEvalCount = evalCount;
    this.lastDurationMs = finished - started;
    this.bump('display');
    this.emit();
  }

  // —— 整体替换（导入/样表） ——

  /** 从原始输入全量重建：重新解析、重建依赖并求值，不读取任何缓存结果。 */
  replaceAll(rawEntries: { addr: CellAddr; raw: string }[]): void {
    this.contents = new Map();
    this.runtime = new Map();
    this.graph.reset();
    this.undoStack = [];
    this.redoStack = [];
    const edits: Edit[] = [];
    for (const { addr, raw } of rawEntries) {
      if (raw.trim() === '') continue;
      const key = addrKey(addr);
      this.contents.set(key, buildContent(addr, raw));
      edits.push({ addr, raw });
    }
    this.bump('content');
    for (const c of this.contents.values()) {
      this.graph.rebuild(c.addr, c);
    }
    this.bump('graph');
    this.recalcNow();
  }

  clearAll(): void {
    this.replaceAll([]);
  }

  get bounds(): { maxRows: number; maxCols: number } {
    return { maxRows: MAX_ROWS, maxCols: MAX_COLS };
  }
}
