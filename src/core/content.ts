import type { CellAddr, Rect } from './address';
import { addrKey, formatAddr, formatRect } from './address';
import type { AstNode } from './ast';
import { collectRefs, parseFormula } from './parser';
import { parseDecimal, type Rational } from './rational';

export type CellKind = 'blank' | 'text' | 'number' | 'formula';

export interface CellContent {
  readonly key: string;
  readonly addr: CellAddr;
  /** 用户的原始输入，原样保留；空白为 ''。 */
  readonly raw: string;
  readonly kind: CellKind;
  /** 数字字面量的精确值。 */
  readonly value?: Rational;
  /** 公式 AST（解析成功时）。 */
  readonly ast?: AstNode;
  /** 公式解析失败时的错误信息。 */
  readonly parseError?: string;
  /** 语法依赖：去重后的全部逐格依赖（含 SUM 矩形展开）。 */
  readonly depCells: CellAddr[];
  /** 语法依赖：保留的矩形（不展开存储，供反向点查询与箭头）。 */
  readonly depRanges: Rect[];
  /** 语义标识：值/结构相同则标识相同，与书写空格无关。 */
  readonly semanticKey: string;
}

function canonicalAst(node: AstNode): string {
  switch (node.kind) {
    case 'num': {
      const v = parseDecimal(node.raw)!;
      return `n(${v.num}/${v.den})`;
    }
    case 'ref':
      return `r(${formatAddr(node.addr)})`;
    case 'un':
      return `u(-,${canonicalAst(node.operand)})`;
    case 'bin':
      return `b(${node.op},${canonicalAst(node.left)},${canonicalAst(node.right)})`;
    case 'sum':
      return `s(${formatRect(node.rect)})`;
  }
}

/** 把一格原始输入分类并解析为内容记录；空白输入返回 kind='blank'。 */
export function buildContent(addr: CellAddr, raw: string): CellContent {
  const key = addrKey(addr);
  const trimmed = raw.trim();
  const base = { key, addr, raw, depCells: [] as CellAddr[], depRanges: [] as Rect[] };

  if (trimmed === '') {
    return { ...base, kind: 'blank', semanticKey: 'blank' };
  }

  if (trimmed.startsWith('=')) {
    try {
      const ast = parseFormula(trimmed);
      const { cells, ranges } = collectRefs(ast);
      const seen = new Set<string>();
      const depCells: CellAddr[] = [];
      for (const c of cells) {
        const k = addrKey(c);
        if (!seen.has(k)) {
          seen.add(k);
          depCells.push(c);
        }
      }
      depCells.sort((a, b) => addrKey(a).localeCompare(addrKey(b)));
      return {
        ...base,
        kind: 'formula',
        ast,
        depCells,
        depRanges: ranges,
        semanticKey: `f:${canonicalAst(ast)}`,
      };
    } catch (e) {
      const parseError = e instanceof Error ? e.message : String(e);
      return {
        ...base,
        kind: 'formula',
        parseError,
        semanticKey: `fe:${trimmed}`,
      };
    }
  }

  const num = parseDecimal(trimmed);
  if (num !== null) {
    return {
      ...base,
      kind: 'number',
      value: num,
      semanticKey: `n:${num.num}/${num.den}`,
    };
  }

  return { ...base, kind: 'text', semanticKey: `t:${raw}` };
}
