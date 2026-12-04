/**
 * 整数目标规划内置场景：每张场景都是一张可直接生成的基础表 + 一份预选规格，
 * 覆盖题目要求的全部关键情形：
 *   1. 标准示例：x,y∈[0,5]、当前(3,0)、x+y=4、费用 2x+y≤8
 *      → 改动优先 (3,1) 改动1 费用7；节费优先 (0,4) 改动7 费用4
 *   2. 奇偶矛盾：2x+2y=3 无整数解但有分数解
 *   3. 锁值冲突：锁定 (3,0) 与 x+y=4 矛盾
 *   4. 分母含变量：=B3/(B4+1) 必须被仿射提取拒绝并定位到 '/'
 *   5. 费用相同多解：2x+2y 在 x+y=4 下恒为 8，向量裁决选出 (3,1)
 *   6. 两变量相乘：=B3*B4 必须被拒绝并定位到 '*'
 */

import type { CellAddr } from '../address';
import type { SampleEntry } from '../samples';
import type { GoalSpec, GoalVarSpec } from './model';

const at = (col: number, row1: number): CellAddr => ({ col, row: row1 - 1 });

/** 规划区固定布局：B3/B4 为变量当前值，B6 为约束结果格，B7 为费用格。 */
export const GOAL_LAYOUT = {
  x: at(1, 3), // B3
  y: at(1, 4), // B4
  constraint: at(1, 6), // B6
  cost: at(1, 7), // B7
};

export interface GoalScenario {
  id: string;
  name: string;
  description: string;
  /** 生成到主工作簿的基础表原始输入。 */
  entries: SampleEntry[];
  /** 打开规划器时预填的规格（用户仍可修改后重新搜索）。 */
  spec: GoalSpec;
  /** 预期结论，供界面与测试对照。 */
  expected: {
    exhaustive: boolean;
    feasibleCountMin?: number;
    changeFirst?: number[];
    changeFirstChange?: string;
    changeFirstCost?: string;
    costFirst?: number[];
    costFirstChange?: string;
    costFirstCost?: string;
    rejectCode?: string;
    fractional?: boolean;
    lockConflict?: boolean;
    tieAdjudication?: string;
  };
}

function xVar(locked = false): GoalVarSpec {
  return { addr: GOAL_LAYOUT.x, name: 'x 物料甲', min: 0, max: 5, locked };
}
function yVar(locked = false): GoalVarSpec {
  return { addr: GOAL_LAYOUT.y, name: 'y 物料乙', min: 0, max: 5, locked };
}

function makeSpec(opts: {
  target: string;
  cap: string;
  variables?: GoalVarSpec[];
  constraintName?: string;
}): GoalSpec {
  return {
    variables: opts.variables ?? [xVar(), yVar()],
    constraints: [
      {
        id: 'c1',
        addr: GOAL_LAYOUT.constraint,
        relation: 'eq',
        targetText: opts.target,
        name: opts.constraintName ?? '总量关系',
      },
    ],
    cost: { addr: GOAL_LAYOUT.cost, capText: opts.cap },
    criterion: 'change-first',
    tieBreak: 'declaration-value-vector',
    leafBudget: 500_000,
  };
}

/** 写规划区表头与两个变量行（C/D 列为声明域文档，E 列锁定状态文档）。 */
function baseLayout(
  entries: SampleEntry[],
  title: string,
  xCur: string,
  yCur: string,
  lockX = false,
  lockY = false,
): void {
  const put = (col: number, row1: number, raw: string): void => {
    entries.push({ addr: at(col, row1), raw });
  };
  put(0, 1, title);
  put(0, 2, '变量');
  put(1, 2, '当前值');
  put(2, 2, '下界');
  put(3, 2, '上界');
  put(4, 2, '锁定');
  put(0, 3, 'x（物料甲采购量，整数）');
  put(1, 3, xCur);
  put(2, 3, '0');
  put(3, 3, '5');
  put(4, 3, lockX ? '锁定' : '否');
  put(0, 4, 'y（物料乙采购量，整数）');
  put(1, 4, yCur);
  put(2, 4, '0');
  put(3, 4, '5');
  put(4, 4, lockY ? '锁定' : '否');
}

function note(entries: SampleEntry[], row1: number, text: string): void {
  entries.push({ addr: at(0, row1), raw: text });
}

function buildExample(): GoalScenario {
  const entries: SampleEntry[] = [];
  baseLayout(entries, '整数目标规划示例：订单数量取整后的总额调整（基于本表公式精确求解）', '3', '0');
  entries.push({ addr: at(0, 6), raw: '约束：x + y = 4（B6 公式结果，等式）' });
  entries.push({ addr: GOAL_LAYOUT.constraint, raw: '=B3+B4' });
  entries.push({ addr: at(0, 7), raw: '费用：2x + y，费用上限 8（B7）' });
  entries.push({ addr: GOAL_LAYOUT.cost, raw: '=2*B3+B4' });
  note(entries, 9, '少改优先（主推荐）：(3,1)，改动 1（y 0→1），费用 7');
  note(entries, 10, '节费优先（对照）：(0,4)，改动 7，费用 4');
  note(entries, 11, '注意：不能把 x+y=4 的小数解四舍五入；所有候选都在精确有理数上核验');
  return {
    id: 'goal-example',
    name: '整数规划示例：x+y=4 / 费用 2x+y≤8',
    description: '题目标准示例：当前 (3,0)，两变量 0..5；改动优先得 (3,1) 改动1费用7，节费优先得 (0,4) 改动7费用4。',
    entries,
    spec: makeSpec({ target: '4', cap: '8' }),
    expected: {
      exhaustive: true,
      feasibleCountMin: 5,
      changeFirst: [3, 1],
      changeFirstChange: '1',
      changeFirstCost: '7/1',
      costFirst: [0, 4],
      costFirstChange: '7',
      costFirstCost: '4/1',
    },
  };
}

function buildParity(): GoalScenario {
  const entries: SampleEntry[] = [];
  baseLayout(entries, '奇偶矛盾示例：等式左边恒为偶数，目标为奇数 → 无整数解但有分数解', '1', '0');
  entries.push({ addr: at(0, 6), raw: '约束：2x + 2y = 3（B6；奇偶矛盾）' });
  entries.push({ addr: GOAL_LAYOUT.constraint, raw: '=2*B3+2*B4' });
  entries.push({ addr: at(0, 7), raw: '费用：x + y，上限 10（B7，恒非负）' });
  entries.push({ addr: GOAL_LAYOUT.cost, raw: '=B3+B4' });
  note(entries, 9, '分数松弛解存在：x=3/2, y=0（或 x=y=3/4），但 x、y 必须是整数');
  note(entries, 10, '精确枚举穷尽 36 个整数组合后合规候选为 0；应用展示分数见证与无解诊断');
  return {
    id: 'goal-parity',
    name: '奇偶无解：2x+2y=3（有分数解）',
    description: '系数 2 导致奇偶矛盾：整数域 0..5 内无解，精确有理 Gauss 消元给出分数解 (3/2, 0)。',
    entries,
    spec: makeSpec({ target: '3', cap: '10', constraintName: '奇偶总量' }),
    expected: { exhaustive: true, feasibleCountMin: 0, fractional: true },
  };
}

function buildLockConflict(): GoalScenario {
  const entries: SampleEntry[] = [];
  baseLayout(entries, '锁值冲突示例：把 x、y 都锁定为当前计划 (3,0)，再要求 x+y=4', '3', '0', true, true);
  entries.push({ addr: at(0, 6), raw: '约束：x + y = 4（B6）；锁定后有效域退化为单点 (3,0)' });
  entries.push({ addr: GOAL_LAYOUT.constraint, raw: '=B3+B4' });
  entries.push({ addr: at(0, 7), raw: '费用：2x + y，上限 8（B7）' });
  entries.push({ addr: GOAL_LAYOUT.cost, raw: '=2*B3+B4' });
  note(entries, 9, '冲突：锁定点 B6=3 ≠ 4；区间诊断指出单点可达区间 [3,3] 不含目标 4');
  return {
    id: 'goal-lock',
    name: '锁值冲突：锁定 (3,0) 与 x+y=4',
    description: '锁定两个输入相当于把域缩为当前值；锁定点不满足等式且无自由度，搜索穷尽后报告锁值冲突。',
    entries,
    spec: makeSpec({ target: '4', cap: '8', variables: [xVar(true), yVar(true)] }),
    expected: { exhaustive: true, feasibleCountMin: 0, lockConflict: true },
  };
}

function buildDenominator(): GoalScenario {
  const entries: SampleEntry[] = [];
  baseLayout(entries, '拒绝示例：分母含变量 y —— 仿射提取必须在 “/” 运算处定位并拒绝', '3', '0');
  entries.push({ addr: at(0, 6), raw: '约束：x / (y + 1) = 3（B6；分母 y+1 含变量，不是仿射式）' });
  entries.push({ addr: GOAL_LAYOUT.constraint, raw: '=B3/(B4+1)' });
  entries.push({ addr: at(0, 7), raw: '费用：x + y，上限 10（B7）' });
  entries.push({ addr: GOAL_LAYOUT.cost, raw: '=B3+B4' });
  note(entries, 9, '当前值下分母 y+1=1，原表可求值为 3；但符号展开证明该式对变量非线性，规划器拒绝并高亮 “/”');
  return {
    id: 'goal-denom',
    name: '分母含变量：=B3/(B4+1) 拒绝并定位',
    description: '变量作分母属于被禁结构；提取器返回 VAR_DENOMINATOR 拒绝，位置精确定位到除法运算符。',
    entries,
    spec: makeSpec({ target: '3', cap: '10' }),
    expected: { exhaustive: false, rejectCode: 'VAR_DENOMINATOR' },
  };
}

function buildTie(): GoalScenario {
  const entries: SampleEntry[] = [];
  baseLayout(entries, '费用相同多解示例：费用 2x+2y 在 x+y=4 下恒为 8，按声明顺序值向量裁决', '3', '0');
  entries.push({ addr: at(0, 6), raw: '约束：x + y = 4（B6）' });
  entries.push({ addr: GOAL_LAYOUT.constraint, raw: '=B3+B4' });
  entries.push({ addr: at(0, 7), raw: '费用：2x + 2y（B7；所有可行解费用都等于 8），上限 10' });
  entries.push({ addr: GOAL_LAYOUT.cost, raw: '=2*B3+2*B4' });
  note(entries, 9, '改动最小并列：(3,1) 与 (4,0) 都是改动 1、费用 8；值向量按 x 声明顺序升序裁决 → (3,1)');
  note(entries, 10, '候选列表保留全部同费多解，证据记录裁决规则，不把任意一个当唯一最优');
  return {
    id: 'goal-tie',
    name: '同费多解：2x+2y 恒为 8 + 向量裁决',
    description: '五个等式解费用相同；改动最小的两个 (3,1)/(4,0) 再次并列，由声明顺序值向量裁决为 (3,1)。',
    entries,
    spec: makeSpec({ target: '4', cap: '10' }),
    expected: {
      exhaustive: true,
      feasibleCountMin: 5,
      changeFirst: [3, 1],
      changeFirstChange: '1',
      changeFirstCost: '8/1',
      costFirst: [3, 1],
      costFirstChange: '1',
      costFirstCost: '8/1',
      tieAdjudication: '(3,1) < (4,0) by declaration vector',
    },
  };
}

function buildMultiply(): GoalScenario {
  const entries: SampleEntry[] = [];
  baseLayout(entries, '拒绝示例：两个变量相乘 x*y —— 仿射提取必须在 “*” 运算处定位并拒绝', '3', '0');
  entries.push({ addr: at(0, 6), raw: '约束：x * y = 0（B6；两侧都含变量，属二次项）' });
  entries.push({ addr: GOAL_LAYOUT.constraint, raw: '=B3*B4' });
  entries.push({ addr: at(0, 7), raw: '费用：x + y，上限 10（B7）' });
  entries.push({ addr: GOAL_LAYOUT.cost, raw: '=B3+B4' });
  note(entries, 9, '有理常量乘变量允许（如 2*B3）；变量×变量拒绝并高亮 “*”，不以样本近似为线性');
  return {
    id: 'goal-mul',
    name: '变量相乘：=B3*B4 拒绝并定位',
    description: '两个含变量的仿射式相乘不可证明为仿射；提取器返回 VAR_MULTIPLY 拒绝，位置精确定位到乘法运算符。',
    entries,
    spec: makeSpec({ target: '0', cap: '10' }),
    expected: { exhaustive: false, rejectCode: 'VAR_MULTIPLY' },
  };
}

export const GOAL_SCENARIOS: GoalScenario[] = [
  buildExample(),
  buildParity(),
  buildLockConflict(),
  buildDenominator(),
  buildTie(),
  buildMultiply(),
];

export function getGoalScenario(id: string): GoalScenario | undefined {
  return GOAL_SCENARIOS.find((s) => s.id === id);
}
