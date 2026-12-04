import type { CellAddr } from './address';
import { formatAddr, iterRect, rectSize } from './address';
import type { AstNode } from './ast';
import type { CellKind } from './content';
import { EvalFailure } from './errors';
import {
  add,
  div,
  mul,
  negate,
  parseDecimal,
  sub,
  toDisplayString,
  type Rational,
} from './rational';

export interface EvalStep {
  /** 子表达式，例如 "A1+1"、"SUM(A1:A3)"。 */
  readonly expr: string;
  /** 该步结果的显示小数（仅展示）。 */
  readonly result: string;
  /** 精确分数。 */
  readonly exact: string;
  /** 人类可读说明。 */
  readonly detail: string;
  readonly sources: string[];
}

export interface CellReader {
  /** 取格的精确数值；空白按 0；文本抛 TYPE；错误格抛 DEPENDENCY。 */
  readNumber(addr: CellAddr): Rational;
  /** 取格内容类型，用于区分空白与数值 0。 */
  kindOf(addr: CellAddr): CellKind;
  /** 当前求值的宿主格（用于除 0 等错误定位）。 */
  self: CellAddr;
}

const OP_TEXT = { '+': '加', '-': '减', '*': '乘', '/': '除' } as const;

const fractionText = (r: Rational): string => `${r.num}/${r.den}`;

/**
 * 对一棵 AST 求值。调用方必须保证依赖已按拓扑序求值且无循环/依赖错误；
 * 运行期仍可能产生类型错误与除 0 错误，均以 EvalFailure 抛出并带来源。
 * 每一步求值都写入 steps，供界面展示计算链。
 */
export function evaluate(
  ast: AstNode,
  srcBody: string,
  reader: CellReader,
  steps: EvalStep[],
): Rational {
  const slice = (node: AstNode): string =>
    srcBody.slice(node.start, node.end).replace(/\s+/g, ' ');

  const evalNode = (node: AstNode): Rational => {
    switch (node.kind) {
      case 'num': {
        const v = parseDecimal(node.raw)!;
        steps.push({
          expr: slice(node),
          result: toDisplayString(v),
          exact: fractionText(v),
          detail: `十进制字面量精确表示为 ${fractionText(v)}，显示小数不回写计算链`,
          sources: [],
        });
        return v;
      }
      case 'ref': {
        const blank = reader.kindOf(node.addr) === 'blank';
        const v = reader.readNumber(node.addr);
        steps.push({
          expr: node.label,
          result: toDisplayString(v),
          exact: fractionText(v),
          detail: blank
            ? `读取单格 ${node.label}：该格为空白，普通算术读空白按 0 处理`
            : `读取单格 ${node.label}：精确值 ${fractionText(v)}`,
          sources: [node.label],
        });
        return v;
      }
      case 'un': {
        const v = evalNode(node.operand);
        const r = negate(v);
        steps.push({
          expr: slice(node),
          result: toDisplayString(r),
          exact: fractionText(r),
          detail: `负号：对 ${fractionText(v)} 取负，得 ${fractionText(r)}`,
          sources: [],
        });
        return r;
      }
      case 'bin': {
        const lv = evalNode(node.left);
        const rv = evalNode(node.right);
        let r: Rational;
        switch (node.op) {
          case '+':
            r = add(lv, rv);
            break;
          case '-':
            r = sub(lv, rv);
            break;
          case '*':
            r = mul(lv, rv);
            break;
          case '/':
            if (rv.num === 0n) {
              throw new EvalFailure(
                'DIV0',
                `除数 ${slice(node.right)} 求值为 0，除法无法进行`,
                [reader.self],
              );
            }
            r = div(lv, rv);
            break;
        }
        steps.push({
          expr: slice(node),
          result: toDisplayString(r),
          exact: fractionText(r),
          detail: `${OP_TEXT[node.op]}法：${fractionText(lv)} ${node.op} ${fractionText(rv)} = ${fractionText(r)}`,
          sources: [],
        });
        return r;
      }
      case 'sum': {
        const contributions: { label: string; value: Rational }[] = [];
        let blankCount = 0;
        let acc: Rational = { num: 0n, den: 1n };
        for (const addr of iterRect(node.rect)) {
          if (reader.kindOf(addr) === 'blank') blankCount++;
          const v = reader.readNumber(addr);
          acc = add(acc, v);
          if (v.num !== 0n) contributions.push({ label: formatAddr(addr), value: v });
        }
        const shown = contributions.slice(0, 20);
        const extra = contributions.length - shown.length;
        steps.push({
          expr: `SUM(${node.label})`,
          result: toDisplayString(acc),
          exact: fractionText(acc),
          detail:
            `矩形 ${node.label} 共 ${rectSize(node.rect)} 格逐格真实读取并求和：` +
            `空白 ${blankCount} 格按 0 处理，非零贡献 ${contributions.length} 格` +
            (shown.length
              ? `（${shown.map((c) => `${c.label}=${toDisplayString(c.value)}`).join('、')}${extra > 0 ? `，另 ${extra} 格略` : ''}）`
              : '（全部为 0 或空白）') +
            `；结果精确值 ${fractionText(acc)}`,
          sources: [],
        });
        return acc;
      }
    }
  };

  return evalNode(ast);
}
