import { describe, expect, it } from 'vitest';
import {
  add,
  makeRational,
  parseDecimal,
  rationalEquals,
  toDisplayString,
} from '../src/core/rational';

describe('精确有理数', () => {
  it('0.1 + 0.2 精确等于 0.3', () => {
    const a = parseDecimal('0.1')!;
    const b = parseDecimal('0.2')!;
    const c = add(a, b);
    expect(rationalEquals(c, makeRational(3n, 10n))).toBe(true);
    expect(c.num).toBe(3n);
    expect(c.den).toBe(10n);
    expect(toDisplayString(c)).toBe('0.3');
  });

  it('常见二进制浮点误差场景全部精确', () => {
    const cases: [string, string, string][] = [
      ['0.1', '0.7', '0.8'],
      ['1.005', '2.005', '3.01'],
      ['100', '0.01', '100.01'],
      ['0.3', '-0.1', '0.2'],
    ];
    for (const [x, y, z] of cases) {
      const r = add(parseDecimal(x)!, parseDecimal(y)!);
      expect(toDisplayString(r)).toBe(z);
    }
  });

  it('显示四舍五入不改变精确值', () => {
    const third = makeRational(1n, 3n);
    expect(toDisplayString(third, 4)).toBe('0.3333');
    expect(third.num).toBe(1n);
    expect(third.den).toBe(3n);
  });

  it('解析科学计数法与各种十进制形式', () => {
    expect(parseDecimal('1e3')).toEqual(makeRational(1000n, 1n));
    expect(parseDecimal('1.5e-2')).toEqual(makeRational(15n, 1000n));
    expect(parseDecimal('.5')).toEqual(makeRational(1n, 2n));
    expect(parseDecimal('-0.25')!.num).toBe(-1n);
    expect(parseDecimal('abc')).toBeNull();
    expect(parseDecimal('1.2.3')).toBeNull();
  });
});
