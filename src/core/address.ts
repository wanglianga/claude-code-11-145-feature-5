/**
 * A1 样式地址与矩形。表尺寸固定：最多 2000 行 × 128 列。
 * 行列均为 0 基内部坐标；A1 是 (row=0, col=0)。
 */

export const MAX_ROWS = 2000;
export const MAX_COLS = 128;

export interface CellAddr {
  readonly row: number; // 0..MAX_ROWS-1
  readonly col: number; // 0..MAX_COLS-1
}

export interface Rect {
  readonly top: number;
  readonly left: number;
  readonly bottom: number; // 含
  readonly right: number; // 含
}

export function inBounds(addr: CellAddr): boolean {
  return (
    Number.isInteger(addr.row) &&
    Number.isInteger(addr.col) &&
    addr.row >= 0 &&
    addr.row < MAX_ROWS &&
    addr.col >= 0 &&
    addr.col < MAX_COLS
  );
}

export function rectInBounds(r: Rect): boolean {
  return (
    Number.isInteger(r.top) &&
    Number.isInteger(r.left) &&
    Number.isInteger(r.bottom) &&
    Number.isInteger(r.right) &&
    r.top >= 0 &&
    r.left >= 0 &&
    r.bottom < MAX_ROWS &&
    r.right < MAX_COLS &&
    r.top <= r.bottom &&
    r.left <= r.right
  );
}

/** 列号 0 -> A，25 -> Z，26 -> AA …，最多 128 列（DX）。 */
export function columnName(col: number): string {
  if (!Number.isInteger(col) || col < 0) throw new Error(`bad column ${col}`);
  let n = col;
  let s = '';
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

export function parseColumnName(name: string): number | null {
  let col = 0;
  for (const ch of name) {
    if (ch < 'A' || ch > 'Z') return null;
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return col - 1;
}

/** (0,0) -> "A1"。 */
export function formatAddr(addr: CellAddr): string {
  return `${columnName(addr.col)}${addr.row + 1}`;
}

/** "A1" -> {row:0,col:0}；越界或非法返回 null。 */
export function parseAddr(text: string): CellAddr | null {
  const m = /^([A-Za-z]+)([0-9]+)$/.exec(text.trim());
  if (!m) return null;
  const col = parseColumnName(m[1].toUpperCase());
  if (col === null || col >= MAX_COLS) return null;
  const row = parseInt(m[2], 10) - 1;
  if (row < 0 || row >= MAX_ROWS) return null;
  return { row, col };
}

/** 解析 "A1:B2"，两端各自合法后按坐标规范化（与输入顺序无关）。 */
export function parseRect(text: string): Rect | null {
  const parts = text.trim().split(':');
  if (parts.length !== 2) return null;
  const a = parseAddr(parts[0]);
  const b = parseAddr(parts[1]);
  if (!a || !b) return null;
  return normalizeRect({
    top: Math.min(a.row, b.row),
    left: Math.min(a.col, b.col),
    bottom: Math.max(a.row, b.row),
    right: Math.max(a.col, b.col),
  });
}

export function normalizeRect(r: Rect): Rect {
  return {
    top: Math.min(r.top, r.bottom),
    left: Math.min(r.left, r.right),
    bottom: Math.max(r.top, r.bottom),
    right: Math.max(r.left, r.right),
  };
}

export function formatRect(r: Rect): string {
  return `${formatAddr({ row: r.top, col: r.left })}:${formatAddr({
    row: r.bottom,
    col: r.right,
  })}`;
}

export function rectSize(r: Rect): number {
  return (r.bottom - r.top + 1) * (r.right - r.left + 1);
}

export function* iterRect(r: Rect): Generator<CellAddr> {
  for (let row = r.top; row <= r.bottom; row++) {
    for (let col = r.left; col <= r.right; col++) {
      yield { row, col };
    }
  }
}

export function addrKey(addr: CellAddr): string {
  return `${addr.row}:${addr.col}`;
}

export function keyToAddr(key: string): CellAddr {
  const [row, col] = key.split(':').map(Number);
  return { row, col };
}

export function rectKey(r: Rect): string {
  return `${r.top}:${r.left}:${r.bottom}:${r.right}`;
}
