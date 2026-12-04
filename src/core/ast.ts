import type { CellAddr, Rect } from './address';

export type BinaryOp = '+' | '-' | '*' | '/';

export interface AstNodeBase {
  readonly start: number; // 在等号之后源码中的起始下标
  readonly end: number; //  exclusive
}

export interface NumberNode extends AstNodeBase {
  readonly kind: 'num';
  readonly raw: string;
}

export interface RefNode extends AstNodeBase {
  readonly kind: 'ref';
  readonly addr: CellAddr;
  readonly label: string;
}

export interface UnaryNode extends AstNodeBase {
  readonly kind: 'un';
  readonly op: '-';
  readonly operand: AstNode;
}

export interface BinaryNode extends AstNodeBase {
  readonly kind: 'bin';
  readonly op: BinaryOp;
  readonly left: AstNode;
  readonly right: AstNode;
}

export interface SumNode extends AstNodeBase {
  readonly kind: 'sum';
  readonly rect: Rect;
  readonly label: string;
}

export type AstNode = NumberNode | RefNode | UnaryNode | BinaryNode | SumNode;

export class FormulaParseError extends Error {
  readonly position: number;
  constructor(message: string, position: number) {
    super(`${message}（位置 ${position}）`);
    this.name = 'FormulaParseError';
    this.position = position;
  }
}
