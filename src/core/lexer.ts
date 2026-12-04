import { FormulaParseError } from './ast';

export type TokenType =
  | 'NUMBER'
  | 'REF'
  | 'SUM'
  | 'LPAREN'
  | 'RPAREN'
  | 'COMMA'
  | 'COLON'
  | 'PLUS'
  | 'MINUS'
  | 'STAR'
  | 'SLASH';

export interface Token {
  readonly type: TokenType;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9';
const isLetter = (ch: string): boolean =>
  (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');

/**
 * 公式词法分析（输入不含开头的 '='）。
 * 数字与引用的合法性在语法阶段进一步校验。
 */
export function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    const start = i;
    if (isDigit(ch) || (ch === '.' && isDigit(src[i + 1] ?? ''))) {
      while (i < n && (isDigit(src[i]) || src[i] === '.')) i++;
      // 科学计数法
      if (i < n && (src[i] === 'e' || src[i] === 'E')) {
        let j = i + 1;
        if (src[j] === '+' || src[j] === '-') j++;
        if (isDigit(src[j] ?? '')) {
          i = j;
          while (i < n && isDigit(src[i])) i++;
        }
      }
      tokens.push({ type: 'NUMBER', text: src.slice(start, i), start, end: i });
      continue;
    }
    if (isLetter(ch)) {
      let j = i;
      while (j < n && isLetter(src[j])) j++;
      const word = src.slice(i, j);
      let k = j;
      while (k < n && (src[k] === ' ' || src[k] === '\t')) k++;
      if (word.toUpperCase() === 'SUM' && src[k] === '(') {
        tokens.push({ type: 'SUM', text: word, start, end: j });
        i = j;
        continue;
      }
      // 引用：字母后必须紧跟数字
      let d = j;
      while (d < n && isDigit(src[d])) d++;
      if (d > j) {
        tokens.push({ type: 'REF', text: src.slice(i, d), start, end: d });
        i = d;
        continue;
      }
      throw new FormulaParseError(`无法识别的标识符 "${word}"`, start);
    }
    const single: Record<string, TokenType> = {
      '(': 'LPAREN',
      ')': 'RPAREN',
      ',': 'COMMA',
      ':': 'COLON',
      '+': 'PLUS',
      '-': 'MINUS',
      '*': 'STAR',
      '/': 'SLASH',
    };
    if (ch in single) {
      tokens.push({ type: single[ch], text: ch, start, end: i + 1 });
      i++;
      continue;
    }
    throw new FormulaParseError(`无法识别的字符 "${ch}"`, start);
  }
  return tokens;
}
