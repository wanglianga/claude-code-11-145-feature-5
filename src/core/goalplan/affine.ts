/**
 * 整数目标规划 —— 仿射提取内核。
 *
 * 给定一张基础表（只读内容源）与至多 6 个变量输入格，把选定公式结果格
 * 沿语法依赖（单格引用、被引用公式、SUM 矩形逐格）**符号展开**为关于
 * 这些变量的精确有理仿射式：
 *
 *   f(x) = c + Σ a_i · x_i,  c, a_i ∈ ℚ（bigint 分数，全程精确）
 *
 * 这不是用几个样本做数值回归：是否仿射由 AST 代数规则可证明地判定——
 * 有理常量乘变量允许；两个含变量的仿射式相乘、或分母含变量，一律拒绝，
 * 并把位置定位到具体运算符号（`*` / `/`）。其他格（数值/空白/已展开的
 * 无变量公式）一律作为冻结有理常量。
 */

import type { CellAddr } from '../address';
import { addrKey, formatAddr } from '../address';
import type { AstNode, BinaryNode } from '../ast';
import type { CellContent } from '../content';
import {
  add,
  isZero,
  makeRational,
  mul,
  parseDecimal,
  sub,
  type Rational,
} from '../rational';

/** 关于 n 个变量的仿射式：coef[i] 为第 i 个声明顺序变量的精确系数。 */
export interface AffineExpr {
  readonly coef: Rational[];
  readonly c: Rational;
}

export type AffineRejectCode =
  | 'VAR_MULTIPLY'
  | 'VAR_DENOMINATOR'
  | 'ZERO_DENOMINATOR'
  | 'TEXT_LEAF'
  | 'CYCLE'
  | 'MISSING_CELL'
  | 'TEXT_CELL'
  | 'PARSE_ERROR';

export interface AffineReject {
  code: AffineRejectCode;
  /** 人类可读原因。 */
  message: string;
  /** 定位所在公式格（A1 文本）。 */
  formulaAddr: string;
  /** 该格原始输入（含开头 '='）。 */
  formulaRaw: string;
  /** 出错运算/片段在 formulaRaw 中的起止下标（含），供高亮。 */
  start: number;
  end: number;
  /** 被定位的运算符号或片段文本。 */
  spanText: string;
  detail?: string;
  /** 涉及的变量地址标签。 */
  involvedVars: string[];
}

export interface AffineTraceLine {
  kind: 'formula' | 'sum' | 'variable' | 'reject';
  text: string;
}

export type AffineExtractResult =
  | { ok: true; expr: AffineExpr; trace: AffineTraceLine[] }
  | { ok: false; reject: AffineReject };

/** 提取器只需要内容读取能力，WorkbookEngine 与隔离引擎均满足。 */
export interface AffineSheetSource {
  getContent(addr: CellAddr): CellContent | undefined;
}

export class AffineRejectError extends Error {
  constructor(readonly reject: AffineReject) {
    super(reject.message);
    this.name = 'AffineRejectError';
  }
}

export function zeroExpr(n: number): AffineExpr {
  return { coef: Array.from({ length: n }, () => ({ num: 0n, den: 1n })), c: { num: 0n, den: 1n } };
}

export function isConstantExpr(e: AffineExpr): boolean {
  return e.coef.every((a) => isZero(a));
}

export function addExpr(a: AffineExpr, b: AffineExpr): AffineExpr {
  return { coef: a.coef.map((ca, i) => add(ca, b.coef[i])), c: add(a.c, b.c) };
}

export function subExpr(a: AffineExpr, b: AffineExpr): AffineExpr {
  return { coef: a.coef.map((ca, i) => sub(ca, b.coef[i])), c: sub(a.c, b.c) };
}

/** 用有理常量 r 缩放整个仿射式（r 是冻结常量时的乘法/除法结果）。 */
export function scaleExpr(e: AffineExpr, r: Rational): AffineExpr {
  return { coef: e.coef.map((a) => mul(a, r)), c: mul(e.c, r) };
}

/** 变量 i 的单位仿射式 x_i。 */
export function variableExpr(n: number, index: number): AffineExpr {
  const e = zeroExpr(n);
  e.coef[index] = { num: 1n, den: 1n };
  return e;
}

export function evalAffineRat(e: AffineExpr, values: Rational[]): Rational {
  let r = e.c;
  for (let i = 0; i < e.coef.length; i++) {
    r = add(r, mul(e.coef[i], values[i] ?? { num: 0n, den: 1n }));
  }
  return r;
}

/** 整数赋值（number 安全整数）下的精确求值。 */
export function evalAffineInt(e: AffineExpr, values: number[]): Rational {
  return evalAffineRat(
    e,
    values.map((v) => makeRational(BigInt(v), 1n)),
  );
}

/** 把仿射式渲染成精确数学字符串，例如 `2·B3 + (1/2)·B4 - 3`。 */
export function formatAffine(e: AffineExpr, labels: string[]): string {
  const parts: string[] = [];
  const coefText = (r: Rational): string =>
    r.den === 1n ? r.num.toString() : `(${r.num}/${r.den})`;
  for (let i = 0; i < e.coef.length; i++) {
    const a = e.coef[i];
    if (isZero(a)) continue;
    const lab = labels[i] ?? `x${i + 1}`;
    if (a.den === 1n && a.num === 1n) parts.push(`+ ${lab}`);
    else if (a.den === 1n && a.num === -1n) parts.push(`- ${lab}`);
    else if (a.num > 0n) parts.push(`+ ${coefText(a)}·${lab}`);
    else parts.push(`- ${coefText({ num: -a.num, den: a.den })}·${lab}`);
  }
  if (!isZero(e.c)) {
    if (e.c.num > 0n) parts.push(`+ ${coefText(e.c)}`);
    else parts.push(`- ${coefText({ num: -e.c.num, den: e.c.den })}`);
  }
  if (parts.length === 0) return '0';
  let s = parts[0].replace(/^\+ /, '');
  for (let i = 1; i < parts.length; i++) s += ` ${parts[i]}`;
  return s;
}

function rationalCmp(a: Rational, b: Rational): number {
  const lhs = a.num * b.den;
  const rhs = b.num * a.den;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

/**
 * 仿射提取器。每个目标格独立调用；内部对被引用公式格做记忆化，
 * 并以 visiting 集合检测展开环（引擎层也有循环检测，这里保证
 * 符号展开本身必然终止且能定位环）。
 */
export class AffineExtractor {
  private cache = new Map<string, AffineExtractResult>();
  private visiting = new Set<string>();

  constructor(
    private readonly source: AffineSheetSource,
    private readonly varKeys: ReadonlySet<string>,
    private readonly varLabels: ReadonlyMap<string, string>,
    private readonly n: number,
  ) {}

  extract(addr: CellAddr): AffineExtractResult {
    const key = addrKey(addr);
    const cached = this.cache.get(key);
    if (cached) return cached;
    const content = this.source.getContent(addr);
    if (!content) {
      const reject = this.makeReject(
        {
          code: 'MISSING_CELL',
          message: `目标格 ${formatAddr(addr)} 在基础表中不存在（空白且无内容），无法展开`,
          formulaAddr: formatAddr(addr),
          formulaRaw: '',
          start: 0,
          end: 0,
          spanText: formatAddr(addr),
          involvedVars: [],
        },
      );
      const res: AffineExtractResult = { ok: false, reject };
      this.cache.set(key, res);
      return res;
    }
    if (content.kind === 'blank') {
      const res: AffineExtractResult = {
        ok: true,
        expr: zeroExpr(this.n),
        trace: [{ kind: 'formula', text: `格 ${content.addr ? formatAddr(content.addr) : formatAddr(addr)} 为空白，按冻结常量 0 处理` }],
      };
      this.cache.set(key, res);
      return res;
    }
    if (content.kind === 'text') {
      const reject = this.makeReject({
        code: 'TEXT_CELL',
        message: `目标格 ${formatAddr(addr)} 是文本「${content.raw}」，不是公式/数值结果，无法作为数值约束`,
        formulaAddr: formatAddr(addr),
        formulaRaw: content.raw,
        start: 0,
        end: content.raw.length,
        spanText: content.raw,
        involvedVars: [],
      });
      const res: AffineExtractResult = { ok: false, reject };
      this.cache.set(key, res);
      return res;
    }
    if (content.kind === 'number') {
      return this.cacheLeafNumber(content);
    }
    // formula
    if (content.parseError || !content.ast) {
      const reject = this.makeReject({
        code: 'PARSE_ERROR',
        message: `公式格 ${formatAddr(addr)} 本身解析失败：${content.parseError ?? '无 AST'}`,
        formulaAddr: formatAddr(addr),
        formulaRaw: content.raw,
        start: 0,
        end: content.raw.length,
        spanText: content.raw,
        detail: content.parseError,
        involvedVars: [],
      });
      const res: AffineExtractResult = { ok: false, reject };
      this.cache.set(key, res);
      return res;
    }

    this.visiting.add(key);
    try {
      const { expr, trace } = this.expandNode(content.ast, content);
      const res: AffineExtractResult = {
        ok: true,
        expr,
        trace: [
          {
            kind: 'formula',
            text: `展开目标公式 ${formatAddr(addr)}：${content.raw}（引用与 SUM 沿依赖内联，其他格冻结为有理常量）`,
          },
          ...trace,
        ],
      };
      this.cache.set(key, res);
      return res;
    } catch (e) {
      const reject =
        e instanceof AffineRejectError
          ? e.reject
          : this.makeReject({
              code: 'PARSE_ERROR',
              message: `展开 ${formatAddr(addr)} 时发生意外错误：${(e as Error).message}`,
              formulaAddr: formatAddr(addr),
              formulaRaw: content.raw,
              start: 0,
              end: content.raw.length,
              spanText: content.raw,
              involvedVars: [],
            });
      const res: AffineExtractResult = { ok: false, reject };
      this.cache.set(key, res);
      return res;
    } finally {
      this.visiting.delete(key);
    }
  }

  private cacheLeafNumber(content: CellContent): AffineExtractResult {
    const key = content.key;
    const label = formatAddr(content.addr);
    if (this.varKeys.has(key)) {
      const idx = this.varIndexOf(key);
      const res: AffineExtractResult = {
        ok: true,
        expr: variableExpr(this.n, idx),
        trace: [{ kind: 'variable', text: `变量格 ${label} 作为 x${idx + 1}（${this.varLabels.get(key) ?? label}）` }],
      };
      this.cache.set(key, res);
      return res;
    }
    const res: AffineExtractResult = {
      ok: true,
      expr: { coef: Array.from({ length: this.n }, () => ({ num: 0n, den: 1n })), c: content.value! },
      trace: [{ kind: 'variable', text: `数值格 ${label} = ${content.value!.num}/${content.value!.den} 为冻结常量` }],
    };
    this.cache.set(key, res);
    return res;
  }

  private varIndexOf(key: string): number {
    let i = 0;
    for (const k of this.varKeys) {
      if (k === key) return i;
      i++;
    }
    return 0;
  }

  private makeReject(partial: Omit<AffineReject, 'involvedVars'> & { involvedVars?: string[] }): AffineReject {
    return { involvedVars: [], ...partial };
  }

  /** 定位二元运算符号在完整 raw（含 '='）中的跨度。 */
  private opSpan(host: CellContent, node: BinaryNode): { start: number; end: number; text: string } {
    const body = host.raw.startsWith('=') ? host.raw.slice(1) : host.raw;
    const fallbackStart = node.start + 1;
    const fallbackEnd = node.end + 1;
    const gap = body.slice(node.left.end, node.right.start);
    const rel = gap.indexOf(node.op);
    if (rel >= 0) {
      const bodyStart = node.left.end + rel;
      return { start: bodyStart + 1, end: bodyStart + 1, text: node.op };
    }
    return { start: fallbackStart, end: fallbackEnd, text: body.slice(node.start, node.end).replace(/\s+/g, ' ') };
  }

  private varsInExpr(e: AffineExpr): string[] {
    const out: string[] = [];
    e.coef.forEach((a, i) => {
      if (!isZero(a)) {
        const key = [...this.varKeys][i];
        out.push(this.varLabels.get(key) ?? key);
      }
    });
    return out;
  }

  private rejectAt(
    host: CellContent,
    node: BinaryNode,
    code: AffineRejectCode,
    message: string,
    detail: string,
    involved: string[],
  ): AffineRejectError {
    const span = this.opSpan(host, node);
    return new AffineRejectError({
      code,
      message,
      formulaAddr: formatAddr(host.addr),
      formulaRaw: host.raw,
      start: span.start,
      end: span.end + 1,
      spanText: span.text,
      detail,
      involvedVars: [...new Set(involved)],
    });
  }

  /** 展开一个 AST 节点；遇到不可仿射结构抛 AffineRejectError。 */
  private expandNode(node: AstNode, host: CellContent): { expr: AffineExpr; trace: AffineTraceLine[] } {
    switch (node.kind) {
      case 'num': {
        const v = parseDecimal(node.raw)!;
        return { expr: { coef: zeroExpr(this.n).coef, c: v }, trace: [] };
      }
      case 'un': {
        const inner = this.expandNode(node.operand, host);
        return {
          expr: { coef: inner.expr.coef.map((a) => ({ num: -a.num, den: a.den })), c: { num: -inner.expr.c.num, den: inner.expr.c.den } },
          trace: inner.trace,
        };
      }
      case 'ref':
        return this.expandRef(node.addr, host, node);
      case 'sum':
        return this.expandSum(node.rect, node.label, host, node.start, node.end);
      case 'bin':
        return this.expandBin(node, host);
      default: {
        const unknown = node as AstNode & { kind: string };
        throw new AffineRejectError({
          code: 'PARSE_ERROR',
          message: `不支持的 AST 节点类型 ${unknown.kind}`,
          formulaAddr: formatAddr(host.addr),
          formulaRaw: host.raw,
          start: 0,
          end: host.raw.length,
          spanText: '',
          involvedVars: [],
        });
      }
    }
  }

  /** 展开二元运算：仿射加减；常量缩放乘法；变量相乘/变量作分母定位拒绝。 */
  private expandBin(node: BinaryNode, host: CellContent): { expr: AffineExpr; trace: AffineTraceLine[] } {
    const L = this.expandNode(node.left, host);
    const R = this.expandNode(node.right, host);
    const trace = [...L.trace, ...R.trace];
    switch (node.op) {
      case '+':
        return { expr: addExpr(L.expr, R.expr), trace };
      case '-':
        return { expr: subExpr(L.expr, R.expr), trace };
      case '*': {
        const lConst = isConstantExpr(L.expr);
        const rConst = isConstantExpr(R.expr);
        if (lConst && rConst) {
          return { expr: { coef: zeroExpr(this.n).coef, c: mul(L.expr.c, R.expr.c) }, trace };
        }
        if (lConst) return { expr: scaleExpr(R.expr, L.expr.c), trace };
        if (rConst) return { expr: scaleExpr(L.expr, R.expr.c), trace };
        throw this.rejectAt(
          host,
          node,
          'VAR_MULTIPLY',
          `拒绝展开：乘法运算「${node.op}」两侧都含变量（${this.varsInExpr(L.expr).join('、')} 与 ${this.varsInExpr(R.expr).join('、')}），结果不是对变量可证明的仿射式`,
          '本模式只接受「有理常量 × 变量」与变量的加减；两个变量（或两个含变量的子式）相乘属于二次项，整数规划的线性约束模型不成立。',
          [...this.varsInExpr(L.expr), ...this.varsInExpr(R.expr)],
        );
      }
      case '/': {
        if (!isConstantExpr(R.expr)) {
          throw this.rejectAt(
            host,
            node,
            'VAR_DENOMINATOR',
            `拒绝展开：除法「${node.op}」的分母含变量（${this.varsInExpr(R.expr).join('、')}），不是可证明的仿射式`,
            '变量作分母会产生分式/非线性约束；本模式要求所有约束与费用都是变量的精确有理仿射式。请把分母改为冻结常量格，或改写公式。',
            this.varsInExpr(R.expr),
          );
        }
        if (R.expr.c.num === 0n) {
          throw this.rejectAt(
            host,
            node,
            'ZERO_DENOMINATOR',
            `拒绝展开：除法「${node.op}」的分母是冻结常量 0，该公式在基础表中即为 #DIV/0!`,
            '常量分母为 0 时表达式无定义，不能建立约束。',
            [],
          );
        }
        return {
          expr: scaleExpr(L.expr, makeRational(R.expr.c.den, R.expr.c.num)),
          trace,
        };
      }
      default:
        throw new AffineRejectError({
          code: 'PARSE_ERROR',
          message: `不支持的二元运算符 ${String((node as { op: string }).op)}`,
          formulaAddr: formatAddr(host.addr),
          formulaRaw: host.raw,
          start: node.start + 1,
          end: node.end + 1,
          spanText: '',
          involvedVars: [],
        });
    }
  }

  /** 展开单格引用：变量叶 / 冻结数值叶 / 递归展开被引用公式。 */
  private expandRef(
    addr: CellAddr,
    host: CellContent,
    refNode: { start: number; end: number; label: string },
  ): { expr: AffineExpr; trace: AffineTraceLine[] } {
    const key = addrKey(addr);
    const cached = this.cache.get(key);
    if (cached) {
      if (cached.ok) return { expr: cached.expr, trace: cached.trace };
      throw new AffineRejectError(cached.reject);
    }
    if (this.visiting.has(key)) {
      const reject: AffineReject = {
        code: 'CYCLE',
        message: `拒绝展开：引用 ${refNode.label} 回到正在展开的公式格 ${formatAddr(host.addr)}，依赖链存在循环`,
        formulaAddr: formatAddr(host.addr),
        formulaRaw: host.raw,
        start: refNode.start + 1,
        end: refNode.end + 1,
        spanText: refNode.label,
        detail: '仿射展开要求依赖链无环；循环引用格在原表中也是 #循环引用!。',
        involvedVars: [],
      };
      const res: AffineExtractResult = { ok: false, reject };
      this.cache.set(key, res);
      throw new AffineRejectError(reject);
    }

    const content = this.source.getContent(addr);
    if (!content || content.kind === 'blank') {
      const expr = zeroExpr(this.n);
      return {
        expr,
        trace: [{ kind: 'variable', text: `引用 ${refNode.label}：空白格按冻结常量 0` }],
      };
    }
    if (content.kind === 'text') {
      const reject: AffineReject = {
        code: 'TEXT_LEAF',
        message: `拒绝展开：引用格 ${formatAddr(addr)} 是文本「${content.raw}」，不能进入数值仿射式`,
        formulaAddr: formatAddr(host.addr),
        formulaRaw: host.raw,
        start: refNode.start + 1,
        end: refNode.end + 1,
        spanText: refNode.label,
        detail: `文本格 ${formatAddr(addr)} 的原始内容为 ${content.raw}；SUM/算术读取文本在原引擎中会报 #类型错误!。`,
        involvedVars: [],
      };
      const res: AffineExtractResult = { ok: false, reject };
      this.cache.set(key, res);
      throw new AffineRejectError(reject);
    }
    if (content.kind === 'number') {
      const r = this.cacheLeafNumber(content);
      if (r.ok) return { expr: r.expr, trace: r.trace };
      throw new AffineRejectError(r.reject);
    }
    // 被引用的公式格：递归内联展开（记忆化）
    if (content.parseError || !content.ast) {
      const reject: AffineReject = {
        code: 'PARSE_ERROR',
        message: `引用的公式格 ${formatAddr(addr)} 解析失败：${content.parseError ?? '无 AST'}`,
        formulaAddr: formatAddr(addr),
        formulaRaw: content.raw,
        start: 0,
        end: content.raw.length,
        spanText: content.raw,
        involvedVars: [],
      };
      const res: AffineExtractResult = { ok: false, reject };
      this.cache.set(key, res);
      throw new AffineRejectError(reject);
    }
    this.visiting.add(key);
    try {
      const inner = this.expandNode(content.ast, content);
      const res: AffineExtractResult = {
        ok: true,
        expr: inner.expr,
        trace: [
          { kind: 'formula', text: `沿依赖内联公式 ${formatAddr(addr)}：${content.raw}` },
          ...inner.trace,
        ],
      };
      this.cache.set(key, res);
      return { expr: res.expr, trace: res.trace };
    } catch (e) {
      const reject = e instanceof AffineRejectError ? e.reject : ({
        code: 'PARSE_ERROR',
        message: `展开引用公式 ${formatAddr(addr)} 失败：${(e as Error).message}`,
        formulaAddr: formatAddr(addr),
        formulaRaw: content.raw,
        start: 0,
        end: content.raw.length,
        spanText: content.raw,
        involvedVars: [],
      } satisfies AffineReject);
      const res: AffineExtractResult = { ok: false, reject };
      this.cache.set(key, res);
      throw new AffineRejectError(reject);
    } finally {
      this.visiting.delete(key);
    }
  }

  /** SUM 矩形逐格真实展开：每个格按其内容（数值/空白/公式）并入仿射式。 */
  private expandSum(
    rect: { top: number; left: number; bottom: number; right: number },
    label: string,
    host: CellContent,
    nodeStart: number,
    nodeEnd: number,
  ): { expr: AffineExpr; trace: AffineTraceLine[] } {
    let acc = zeroExpr(this.n);
    const trace: AffineTraceLine[] = [];
    let varCells = 0;
    let formulaCells = 0;
    let textCell: string | null = null;
    for (let row = rect.top; row <= rect.bottom; row++) {
      for (let col = rect.left; col <= rect.right; col++) {
        const addr: CellAddr = { row, col };
        const key = addrKey(addr);
        const content = this.source.getContent(addr);
        if (!content || content.kind === 'blank') continue;
        if (content.kind === 'text') {
          textCell = formatAddr(addr);
          break;
        }
        if (this.varKeys.has(key)) varCells++;
        if (content.kind === 'formula') formulaCells++;
        const part = this.expandRef(addr, host, {
          start: nodeStart,
          end: nodeEnd,
          label,
        });
        acc = addExpr(acc, part.expr);
        trace.push(...part.trace);
      }
      if (textCell) break;
    }
    if (textCell) {
      const reject: AffineReject = {
        code: 'TEXT_LEAF',
        message: `拒绝展开：SUM(${label}) 矩形内 ${textCell} 是文本，求和不能得到纯数值仿射式`,
        formulaAddr: formatAddr(host.addr),
        formulaRaw: host.raw,
        start: nodeStart + 1,
        end: nodeEnd + 1,
        spanText: `SUM(${label})`,
        detail: 'SUM 逐格读取真实内容；文本格在原引擎中会使整个 SUM 报 #类型错误!。',
        involvedVars: [],
      };
      throw new AffineRejectError(reject);
    }
    trace.unshift({
      kind: 'sum',
      text: `SUM(${label}) 沿矩形逐格展开并求和：${(rect.bottom - rect.top + 1) * (rect.right - rect.left + 1)} 格，其中变量格 ${varCells} 个、公式格 ${formulaCells} 个，空白按 0`,
    });
    return { expr: acc, trace };
  }
}

/** 两个精确有理数比较（导出给求解器使用）。 */
export function cmpRational(a: Rational, b: Rational): number {
  return rationalCmp(a, b);
}
