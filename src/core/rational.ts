/**
 * 精确十进制有理数：所有数值以 bigint 分子 / 正分母表示。
 * 显示层的小数只是渲染结果，绝不回写到计算链。
 */

export interface Rational {
  readonly num: bigint;
  readonly den: bigint; // 恒为正
}

const ZERO: Rational = { num: 0n, den: 1n };
const ONE: Rational = { num: 1n, den: 1n };

export function r0(): Rational {
  return ZERO;
}
export function r1(): Rational {
  return ONE;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

/** 约分并把符号固定到分子。 */
export function makeRational(num: bigint, den: bigint): Rational {
  if (den === 0n) throw new Error('rational: zero denominator');
  if (num === 0n) return ZERO;
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}

export function isZero(r: Rational): boolean {
  return r.num === 0n;
}

const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9';

/**
 * 解析十进制字面量：可选符号、整数/小数（至少一边有数字）、可选科学计数法。
 * 结果为精确分数，例如 0.1 -> 1/10。
 */
export function parseDecimal(text: string): Rational | null {
  const s = text.trim();
  if (s === '') return null;
  let i = 0;
  let sign = 1n;
  if (s[i] === '+' || s[i] === '-') {
    if (s[i] === '-') sign = -1n;
    i++;
  }
  let intDigits = '';
  while (i < s.length && isDigit(s[i])) intDigits += s[i++];
  let fracDigits = '';
  if (s[i] === '.') {
    i++;
    while (i < s.length && isDigit(s[i])) fracDigits += s[i++];
  }
  if (intDigits === '' && fracDigits === '') return null;
  let exp = 0;
  if (i < s.length && (s[i] === 'e' || s[i] === 'E')) {
    i++;
    let expSign = 1;
    if (s[i] === '+' || s[i] === '-') {
      if (s[i] === '-') expSign = -1;
      i++;
    }
    let expDigits = '';
    while (i < s.length && isDigit(s[i])) expDigits += s[i++];
    if (expDigits === '') return null;
    exp = expSign * parseInt(expDigits, 10);
  }
  if (i !== s.length) return null;

  const digits = (intDigits + fracDigits).replace(/^0+(?=\d)/, '');
  const num = (digits === '' ? 0n : BigInt(digits)) * sign;
  const denPow = fracDigits.length - exp;
  if (denPow >= 0) return makeRational(num, 10n ** BigInt(denPow));
  return makeRational(num * 10n ** BigInt(-denPow), 1n);
}

export function add(a: Rational, b: Rational): Rational {
  return makeRational(a.num * b.den + b.num * a.den, a.den * b.den);
}
export function sub(a: Rational, b: Rational): Rational {
  return makeRational(a.num * b.den - b.num * a.den, a.den * b.den);
}
export function mul(a: Rational, b: Rational): Rational {
  return makeRational(a.num * b.num, a.den * b.den);
}
export function div(a: Rational, b: Rational): Rational {
  if (b.num === 0n) {
    const err = new Error('#DIV/0! 除数为 0');
    err.name = 'DivByZero';
    throw err;
  }
  return makeRational(a.num * b.den, a.den * b.num);
}
export function negate(a: Rational): Rational {
  return { num: -a.num, den: a.den };
}

/**
 * 只用于显示：精确值转十进制字符串，最多 maxDecimals 位，超出部分四舍五入（一半远离零）。
 * 该结果不参与任何后续计算。
 */
export function toDisplayString(r: Rational, maxDecimals = 10): string {
  if (r.num === 0n) return '0';
  const negative = r.num < 0n;
  const num = negative ? -r.num : r.num;
  const intPart = num / r.den;
  let rem = num % r.den;
  let scaled = 0n;
  for (let i = 0; i < maxDecimals; i++) {
    rem *= 10n;
    scaled = scaled * 10n + rem / r.den;
    rem %= r.den;
  }
  rem *= 10n; // 多取一位用于四舍五入
  if (rem / r.den >= 5n) scaled += 1n;
  const scale = 10n ** BigInt(maxDecimals);
  const intFinal = intPart + scaled / scale;
  const fracFinal = scaled % scale;
  const frac = fracFinal
    .toString()
    .padStart(maxDecimals, '0')
    .replace(/0+$/, '');
  const body = frac === '' ? intFinal.toString() : `${intFinal}.${frac}`;
  return negative ? `-${body}` : body;
}

/** 精确相等判断（测试断言用）。 */
export function rationalEquals(a: Rational, b: Rational): boolean {
  return a.num === b.num && a.den === b.den;
}
