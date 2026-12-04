import type { CellAddr, Rect } from './address';
import { addrKey } from './address';
import type { CellContent } from './content';

/**
 * 依赖图（结构由开发者选定的方案：矩形 + 展开点查询索引并存）
 *
 * - outEdges / pointIndex：把每个矩形展开成逐格逻辑边保存，点改时 O(1) 反查订阅者；
 *   40 个 SUM(A1:A1000) 产生 40000 条逻辑边，诊断面板如实显示。
 * - ownerRanges / allRanges：同时保留矩形原貌，实际矩形数只有 40，
 *   缩短范围时只重建该属主的边与索引，而不是换个存储名称糊弄。
 * 访问与重建都计数，界面可展示反查访问量与重建工作量。
 */
export class DependencyGraph {
  /** 属主 -> 其依赖的全部格（去重的逐格逻辑边）。 */
  private outEdges = new Map<string, Set<string>>();
  /** 反向点查询索引：目标格 -> 依赖它的属主集合。 */
  private pointIndex = new Map<string, Set<string>>();
  /** 属主 -> 保留的矩形（不展开的结构表示）。 */
  private ownerRanges = new Map<string, Rect[]>();
  /** 全部矩形清单，供界面与诊断显示实际矩形。 */
  allRanges: { owner: string; rect: Rect }[] = [];

  // —— 工作量诊断 ——
  logicalEdgeCount = 0;
  edgeAdds = 0;
  edgeRemoves = 0;
  pointQueryVisits = 0;
  rangeRebuilds = 0;

  /** 重建一个属主格的全部依赖边（编辑/导入时调用）。 */
  rebuild(owner: CellAddr, content: CellContent | undefined): void {
    const ok = addrKey(owner);
    this.removeOwner(ok);
    if (!content || content.kind !== 'formula' || content.parseError) return;

    const targets = new Set<string>();
    for (const dep of content.depCells) {
      const dk = addrKey(dep);
      targets.add(dk);
      let set = this.pointIndex.get(dk);
      if (!set) {
        set = new Set();
        this.pointIndex.set(dk, set);
      }
      set.add(ok);
      this.edgeAdds++;
      this.logicalEdgeCount++;
    }
    this.outEdges.set(ok, targets);

    if (content.depRanges.length > 0) {
      this.ownerRanges.set(ok, content.depRanges.map((r) => ({ ...r })));
      for (const rect of content.depRanges) {
        this.allRanges.push({ owner: ok, rect: { ...rect } });
      }
      this.rangeRebuilds++;
    }
  }

  private removeOwner(ok: string): void {
    const old = this.outEdges.get(ok);
    if (old) {
      for (const dk of old) {
        const set = this.pointIndex.get(dk);
        if (set) {
          set.delete(ok);
          if (set.size === 0) this.pointIndex.delete(dk);
        }
        this.edgeRemoves++;
        this.logicalEdgeCount--;
      }
      this.outEdges.delete(ok);
    }
    const oldRanges = this.ownerRanges.get(ok);
    if (oldRanges) {
      this.allRanges = this.allRanges.filter((r) => r.owner !== ok);
      this.ownerRanges.delete(ok);
      this.rangeRebuilds++;
    }
  }

  /** 点查询：哪些格的公式引用了该点（订阅者反查）。 */
  subscribersOf(addr: CellAddr): ReadonlySet<string> {
    this.pointQueryVisits++;
    return this.pointIndex.get(addrKey(addr)) ?? EMPTY_SET;
  }

  /** 从若干起点沿反向索引求传递闭包（受影响格），逐边计数。 */
  reverseClosure(startKeys: Iterable<string>): Set<string> {
    const seen = new Set<string>();
    const stack: string[] = [];
    for (const k of startKeys) {
      if (!seen.has(k)) {
        seen.add(k);
        stack.push(k);
      }
    }
    while (stack.length > 0) {
      const cur = stack.pop()!;
      this.pointQueryVisits++;
      const subs = this.pointIndex.get(cur);
      if (!subs) continue;
      for (const owner of subs) {
        if (!seen.has(owner)) {
          seen.add(owner);
          stack.push(owner);
        }
      }
    }
    return seen;
  }

  rangesOf(owner: string): Rect[] {
    return this.ownerRanges.get(owner) ?? [];
  }

  depsOf(owner: string): ReadonlySet<string> {
    return this.outEdges.get(owner) ?? EMPTY_SET;
  }

  /**
   * Kahn 拓扑 + 残差 SCC 分类。
   * 返回可按序求值的节点列表，以及循环格、依赖错误格和每个循环的成员。
   */
  classify(nodes: Iterable<string>): {
    order: string[];
    cycleNodes: Set<string>;
    dependencyNodes: Set<string>;
    cycleMembers: Map<string, string[]>;
  } {
    const nodeSet = new Set(nodes);
    const indegree = new Map<string, number>();
    for (const n of nodeSet) indegree.set(n, 0);
    for (const [owner, targets] of this.outEdges) {
      if (!nodeSet.has(owner)) continue;
      let d = 0;
      for (const t of targets) if (nodeSet.has(t)) d++;
      indegree.set(owner, d);
    }
    const queue: string[] = [];
    for (const [n, d] of indegree) if (d === 0) queue.push(n);
    const order: string[] = [];
    let head = 0;
    while (head < queue.length) {
      const n = queue[head++];
      order.push(n);
      const subs = this.pointIndex.get(n);
      if (!subs) continue;
      for (const w of subs) {
        if (!nodeSet.has(w)) continue;
        const nd = (indegree.get(w) ?? 0) - 1;
        indegree.set(w, nd);
        if (nd === 0) queue.push(w);
      }
    }

    const ordered = new Set(order);
    const residual = new Set<string>();
    for (const n of nodeSet) if (!ordered.has(n)) residual.add(n);

    // 残差图上跑 Tarjan：大小 >1 或含自环的 SCC 为真循环，其余为依赖错误。
    const cycleNodes = new Set<string>();
    const dependencyNodes = new Set<string>();
    const cycleMembers = new Map<string, string[]>();
    const sccs = tarjan(residual, (u) => {
      const out: string[] = [];
      for (const t of this.outEdges.get(u) ?? []) if (residual.has(t)) out.push(t);
      return out;
    });
    for (const scc of sccs) {
      const isCycle =
        scc.length > 1 || [...(this.outEdges.get(scc[0]) ?? [])].includes(scc[0]);
      if (isCycle) {
        for (const n of scc) {
          cycleNodes.add(n);
          cycleMembers.set(n, scc.slice().sort());
        }
      } else {
        for (const n of scc) dependencyNodes.add(n);
      }
    }
    return { order, cycleNodes, dependencyNodes, cycleMembers };
  }

  reset(): void {
    this.outEdges.clear();
    this.pointIndex.clear();
    this.ownerRanges.clear();
    this.allRanges = [];
    this.logicalEdgeCount = 0;
    this.edgeAdds = 0;
    this.edgeRemoves = 0;
    this.pointQueryVisits = 0;
    this.rangeRebuilds = 0;
  }
}

const EMPTY_SET: ReadonlySet<string> = new Set();

/** Tarjan 强连通分量（迭代实现，避免深递归溢出）。 */
function tarjan(nodes: Set<string>, succ: (u: string) => Iterable<string>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  for (const start of nodes) {
    if (idx.has(start)) continue;
    // 帧：[节点, 下一后继下标]
    const work: [string, number][] = [[start, 0]];
    idx.set(start, index);
    low.set(start, index);
    index++;
    stack.push(start);
    onStack.add(start);

    while (work.length > 0) {
      const frame = work[work.length - 1];
      const [u, nextPos] = frame;
      const successors = [...succ(u)];
      if (nextPos < successors.length) {
        frame[1] = nextPos + 1;
        const v = successors[nextPos];
        if (!idx.has(v)) {
          idx.set(v, index);
          low.set(v, index);
          index++;
          stack.push(v);
          onStack.add(v);
          work.push([v, 0]);
        } else if (onStack.has(v)) {
          low.set(u, Math.min(low.get(u)!, idx.get(v)!));
        }
      } else {
        work.pop();
        if (low.get(u) === idx.get(u)) {
          const scc: string[] = [];
          while (true) {
            const w = stack.pop()!;
            onStack.delete(w);
            scc.push(w);
            if (w === u) break;
          }
          sccs.push(scc);
        }
        if (work.length > 0) {
          const parent = work[work.length - 1][0];
          low.set(parent, Math.min(low.get(parent)!, low.get(u)!));
        }
      }
    }
  }
  return sccs;
}
