import type { CellAddr } from './address';
import { formatAddr } from './address';

export type EvalErrorCode = 'PARSE' | 'CYCLE' | 'DEPENDENCY' | 'TYPE' | 'DIV0';

export const ERROR_CODE_TEXT: Record<EvalErrorCode, string> = {
  PARSE: '#语法错误!',
  CYCLE: '#循环引用!',
  DEPENDENCY: '#依赖错误!',
  TYPE: '#类型错误!',
  DIV0: '#DIV/0!',
};

/** 求值期错误：带来源格，便于在网格与计算说明中定位。 */
export class EvalFailure extends Error {
  readonly code: EvalErrorCode;
  readonly sources: CellAddr[];
  readonly detail: string;

  constructor(code: EvalErrorCode, detail: string, sources: CellAddr[] = []) {
    super(`${ERROR_CODE_TEXT[code]} ${detail}`);
    this.name = 'EvalFailure';
    this.code = code;
    this.sources = sources;
    this.detail = detail;
  }

  sourceLabels(): string[] {
    return this.sources.map(formatAddr);
  }
}
