import { parseAddr, parseRect, rectInBounds, formatRect } from './address';
import type { AstNode, BinaryOp } from './ast';
import { FormulaParseError } from './ast';
import { tokenize } from './lexer';
import type { Token } from './lexer';
import { parseDecimal } from './rational';

/**
 * 递归下降解析：
 *   expr   := term (('+'|'-') term)*
 *   term   := factor (('*'|'/') factor)*
 *   factor := '-' factor | primary
 *   primary:= NUMBER | REF | SUM '(' REF ':' REF ')' | '(' expr ')'
 * 所有地址与矩形在解析期完成越界校验与坐标规范化。
 */
class Parser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): AstNode {
    if (this.tokens.length === 0) {
      throw new FormulaParseError('公式内容为空', 0);
    }
    const node = this.parseExpr();
    if (this.pos < this.tokens.length) {
      const t = this.tokens[this.pos];
      throw new FormulaParseError(`意外的记号 "${t.text}"`, t.start);
    }
    return node;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private parseExpr(): AstNode {
    let left = this.parseTerm();
    while (true) {
      const t = this.peek();
      if (!t || (t.type !== 'PLUS' && t.type !== 'MINUS')) break;
      this.pos++;
      const right = this.parseTerm();
      const op: BinaryOp = t.type === 'PLUS' ? '+' : '-';
      left = { kind: 'bin', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseTerm(): AstNode {
    let left = this.parseFactor();
    while (true) {
      const t = this.peek();
      if (!t || (t.type !== 'STAR' && t.type !== 'SLASH')) break;
      this.pos++;
      const right = this.parseFactor();
      const op: BinaryOp = t.type === 'STAR' ? '*' : '/';
      left = { kind: 'bin', op, left, right, start: left.start, end: right.end };
    }
    return left;
  }

  private parseFactor(): AstNode {
    const t = this.peek();
    if (!t) throw new FormulaParseError('公式在此突然结束', this.tokens.at(-1)?.end ?? 0);
    if (t.type === 'MINUS') {
      this.pos++;
      const operand = this.parseFactor();
      return { kind: 'un', op: '-', operand, start: t.start, end: operand.end };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): AstNode {
    const t = this.peek();
    if (!t) throw new FormulaParseError('公式在此突然结束', 0);

    if (t.type === 'NUMBER') {
      this.pos++;
      if (parseDecimal(t.text) === null) {
        throw new FormulaParseError(`非法数字 "${t.text}"`, t.start);
      }
      return { kind: 'num', raw: t.text, start: t.start, end: t.end };
    }

    if (t.type === 'REF') {
      this.pos++;
      const addr = parseAddr(t.text);
      if (!addr) throw new FormulaParseError(`非法或越界引用 "${t.text}"`, t.start);
      return { kind: 'ref', addr, label: t.text.toUpperCase(), start: t.start, end: t.end };
    }

    if (t.type === 'SUM') {
      this.pos++;
      return this.parseSum(t);
    }

    if (t.type === 'LPAREN') {
      this.pos++;
      const inner = this.parseExpr();
      const close = this.peek();
      if (!close || close.type !== 'RPAREN') {
        throw new FormulaParseError('缺少右括号 ")"', t.start);
      }
      this.pos++;
      return { ...inner, start: t.start, end: close.end };
    }

    throw new FormulaParseError(`意外的记号 "${t.text}"`, t.start);
  }

  private parseSum(sumToken: Token): AstNode {
    const lp = this.peek();
    if (!lp || lp.type !== 'LPAREN') {
      throw new FormulaParseError('SUM 后缺少 "("', sumToken.start);
    }
    this.pos++;
    const a = this.peek();
    if (!a || a.type !== 'REF') {
      throw new FormulaParseError('SUM 内必须是 A1:B2 形式的矩形', lp.start);
    }
    this.pos++;
    const colon = this.peek();
    if (!colon || colon.type !== 'COLON') {
      throw new FormulaParseError('SUM 内缺少 ":" 矩形分隔符', a.end);
    }
    this.pos++;
    const b = this.peek();
    if (!b || b.type !== 'REF') {
      throw new FormulaParseError('SUM 矩形缺少结束地址', colon.end);
    }
    this.pos++;
    const close = this.peek();
    if (!close || close.type !== 'RPAREN') {
      throw new FormulaParseError('SUM 缺少右括号 ")"', b.end);
    }
    this.pos++;
    const rect = parseRect(`${a.text}:${b.text}`);
    if (!rect || !rectInBounds(rect)) {
      throw new FormulaParseError(
        `SUM 矩形 "${a.text}:${b.text}" 非法或超出 2000 行 × 128 列边界`,
        a.start,
      );
    }
    return {
      kind: 'sum',
      rect,
      label: formatRect(rect),
      start: sumToken.start,
      end: close.end,
    };
  }
}

/** 解析完整公式输入（含开头 '='），返回 AST；语法/越界错误抛 FormulaParseError。 */
export function parseFormula(input: string): AstNode {
  const body = input.startsWith('=') ? input.slice(1) : input;
  const tokens = tokenize(body);
  return new Parser(tokens).parse();
}

/** 收集 AST 内全部引用（单格 + SUM 矩形内每一格），用于建立语法依赖。 */
export function collectRefs(ast: AstNode): {
  cells: { row: number; col: number }[];
  ranges: { top: number; left: number; bottom: number; right: number }[];
} {
  const cells: { row: number; col: number }[] = [];
  const ranges: { top: number; left: number; bottom: number; right: number }[] = [];
  const walk = (node: AstNode): void => {
    switch (node.kind) {
      case 'num':
        return;
      case 'ref':
        cells.push(node.addr);
        return;
      case 'un':
        walk(node.operand);
        return;
      case 'bin':
        walk(node.left);
        walk(node.right);
        return;
      case 'sum':
        ranges.push(node.rect);
        for (let r = node.rect.top; r <= node.rect.bottom; r++) {
          for (let c = node.rect.left; c <= node.rect.right; c++) {
            cells.push({ row: r, col: c });
          }
        }
        return;
    }
  };
  walk(ast);
  return { cells, ranges };
}
