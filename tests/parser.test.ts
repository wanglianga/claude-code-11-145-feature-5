import { describe, expect, it } from 'vitest';
import {
  columnName,
  formatAddr,
  formatRect,
  MAX_COLS,
  MAX_ROWS,
  parseAddr,
  parseRect,
  rectInBounds,
  rectSize,
} from '../src/core/address';
import { parseFormula } from '../src/core/parser';
import { FormulaParseError } from '../src/core/ast';

describe('A1 地址与边界', () => {
  it('列名双向转换覆盖 128 列', () => {
    expect(columnName(0)).toBe('A');
    expect(columnName(25)).toBe('Z');
    expect(columnName(26)).toBe('AA');
    expect(columnName(127)).toBe('DX');
    expect(parseAddr('A1')).toEqual({ row: 0, col: 0 });
    expect(parseAddr('DX2000')).toEqual({ row: 1999, col: 127 });
    expect(formatAddr({ row: 1999, col: 127 })).toBe('DX2000');
  });

  it('越界地址被拒绝', () => {
    expect(parseAddr('DY1')).toBeNull();
    expect(parseAddr('A2001')).toBeNull();
    expect(parseAddr('A0')).toBeNull();
    expect(MAX_ROWS).toBe(2000);
    expect(MAX_COLS).toBe(128);
  });

  it('矩形端点按坐标规范化且校验边界', () => {
    const r = parseRect('B5:A2')!;
    expect(r).toEqual({ top: 1, left: 0, bottom: 4, right: 1 });
    expect(rectSize(r)).toBe(8);
    expect(formatRect(r)).toBe('A2:B5');
    expect(rectInBounds(r)).toBe(true);
    expect(parseRect('A1:DY1')).toBeNull();
  });
});

describe('公式解析器', () => {
  it('支持括号、负号、四则运算与优先级', () => {
    const ast = parseFormula('=1+2*3');
    expect(ast.kind).toBe('bin');
    if (ast.kind === 'bin') expect(ast.op).toBe('+');
    expect(parseFormula('=-A1*(B2+-3)').kind).toBe('bin');
    expect(parseFormula('=((1+2))').kind).toBe('bin');
  });

  it('SUM 矩形解析并规范化', () => {
    const ast = parseFormula('=SUM(B5:A2)');
    expect(ast.kind).toBe('sum');
    if (ast.kind === 'sum') {
      expect(ast.rect.top).toBe(1);
      expect(ast.label).toBe('A2:B5');
    }
  });

  it('拒绝非法语法与越界矩形', () => {
    expect(() => parseFormula('=1+')).toThrow(FormulaParseError);
    expect(() => parseFormula('=(1+2')).toThrow(FormulaParseError);
    expect(() => parseFormula('=SUM(A1)')).toThrow(FormulaParseError);
    expect(() => parseFormula('=A1 A2')).toThrow(FormulaParseError);
    expect(() => parseFormula('=SUM(A1:A2001)')).toThrow(FormulaParseError);
    expect(() => parseFormula('=FOO(A1)')).toThrow(FormulaParseError);
  });
});
