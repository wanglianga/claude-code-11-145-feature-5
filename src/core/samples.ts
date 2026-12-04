import type { CellAddr } from './address';

export interface SampleEntry {
  addr: CellAddr;
  raw: string;
}

export interface SampleWorkbook {
  id: string;
  name: string;
  description: string;
  entries: SampleEntry[];
}

const at = (col: number, row: number): CellAddr => ({ col, row }); // row 为 0 基

/** 报价单样表：数量 × 单价 = 小计，底部 SUM 汇总，改一个单价即可看到总额联动与来源。 */
export function buildQuoteSample(): SampleWorkbook {
  const entries: SampleEntry[] = [];
  const put = (col: number, row1: number, raw: string): void => {
    entries.push({ addr: at(col, row1 - 1), raw });
  };

  put(0, 1, '项目');
  put(1, 1, '数量');
  put(2, 1, '单价');
  put(3, 1, '小计');

  const items: [string, string, string][] = [
    ['钢制桥架 200x100', '120', '85.5'],
    ['阻燃电缆 ZR-YJV 4x25', '360', '42.8'],
    ['照明配电箱', '8', '1250'],
    ['LED 平板灯 600x600', '146', '79.9'],
    ['镀锌钢管 DN50', '480', '23.75'],
    ['微型断路器 16A', '120', '32.4'],
    ['人工费（米）', '2000', '15'],
    ['运输及措施费', '1', '6800'],
  ];
  items.forEach(([name, qty, price], i) => {
    const r = i + 2;
    put(0, r, name);
    put(1, r, qty);
    put(2, r, price);
    put(3, r, `=B${r}*C${r}`);
  });

  const last = items.length + 1; // 第 9 行
  put(0, last + 1, '合计（税前）');
  put(3, last + 1, `=SUM(D2:D${last})`);
  put(0, last + 2, '税率');
  put(3, last + 2, '0.09');
  put(0, last + 3, '税额');
  put(3, last + 3, `=D${last + 1}*D${last + 2}`);
  put(0, last + 4, '含税总额（点击本格查看来源与步骤）');
  put(3, last + 4, `=D${last + 1}+D${last + 3}`);

  return {
    id: 'sample-quote',
    name: '工程报价单样表',
    description:
      '8 个分项，小计为 数量×单价，税前合计为 SUM 矩形，税额与含税总额逐格引用；修改 C2 单价后 D 列与底部汇总一起更新。',
    entries,
  };
}

/** 分项样表：含空白、文本、跨段 SUM、错误演示与循环演示，覆盖空白/文本语义差异。 */
export function buildItemizedSample(): SampleWorkbook {
  const entries: SampleEntry[] = [];
  const put = (col: number, row1: number, raw: string): void => {
    entries.push({ addr: at(col, row1 - 1), raw });
  };

  put(0, 1, '分项编号');
  put(1, 1, '分项名称');
  put(2, 1, '一月');
  put(3, 1, '二月');
  put(4, 1, '三月');
  put(5, 1, '分项合计');

  const rows: [string, string, (string | null)[], string][] = [
    ['01', '土建', ['1200.5', '980.25', '1500'], ''],
    ['02', '机电', ['860', null, '1140.75'], ''], // 留一个空白：SUM 当 0
    ['03', '装饰', ['530.5', '720', '待核价'], ''], // 文本：SUM 报类型错误并带来源
    ['04', '弱电', ['410', '395.5', '602'], ''],
  ];
  rows.forEach(([code, name, vals], i) => {
    const r = i + 2;
    put(0, r, code);
    put(1, r, name);
    vals.forEach((v, j) => {
      if (v !== null) put(2 + j, r, v);
    });
    put(5, r, `=SUM(C${r}:E${r})`);
  });

  put(0, 7, '月度合计（空白按 0，文本会使对应列报错）');
  put(2, 7, '=SUM(C2:C5)');
  put(3, 7, '=SUM(D2:D5)');
  put(4, 7, '=SUM(E2:E5)');
  put(5, 7, '=SUM(F2:F5)');

  put(0, 9, '演示：自引用');
  put(2, 9, '=C9+1');
  put(0, 10, '演示：两格循环');
  put(2, 10, '=C11*2');
  put(3, 10, '=C10+3');
  put(0, 11, '（把 C10 改成普通数字即可解除环）');
  put(0, 12, '演示：除 0 可定位');
  put(2, 12, '=1/0');
  put(0, 13, '演示：普通算术读空白为 0');
  put(2, 13, '=Z99+1');
  put(0, 14, '精确性演示：0.1+0.2');
  put(2, 14, '=0.1+0.2');

  return {
    id: 'sample-itemized',
    name: '分项汇总与错误演示样表',
    description:
      '含空白格、文本格、跨段 SUM、自引用、两格循环、除 0 与 0.1+0.2 精确性演示；错误格仍可继续编辑，改式可解除循环。',
    entries,
  };
}

/**
 * 压测样表：B1:B40 放 40 个 SUM(A1:A1000)，逻辑订阅 40000 项、实际矩形 40 个。
 * A 列每 10 行放一个精确小数；可反复改 A500，并把某个 B 格的范围缩短观察索引重建。
 */
export function buildStressSample(): SampleWorkbook {
  const entries: SampleEntry[] = [];
  const put = (col: number, row1: number, raw: string): void => {
    entries.push({ addr: at(col, row1 - 1), raw });
  };

  for (let r = 1; r <= 1000; r++) {
    if (r % 10 === 0) put(0, r, (r / 10).toString());
  }
  put(0, 500, '7.25'); // 编辑者反复修改的输入格
  for (let r = 1; r <= 40; r++) {
    put(1, r, '=SUM(A1:A1000)');
  }
  put(3, 1, '逻辑订阅：40 个公式 × 1000 格 = 40000 条逐格边');
  put(3, 2, '实际矩形：40 个（反向点查询命中 A500 一次即可找出 40 个订阅者）');
  put(3, 3, '操作：反复编辑 A500，再把 B1 改为 =SUM(A1:A500) 观察范围重建计数');

  return {
    id: 'sample-stress',
    name: '40×SUM 长范围压测样表',
    description:
      'B1:B40 均为 SUM(A1:A1000)，验证矩形表示、反向点查询与增量重建；诊断面板显示逻辑边、实际矩形、反查访问与重建工作量。',
    entries,
  };
}

export const SAMPLE_WORKBOOKS: SampleWorkbook[] = [
  buildQuoteSample(),
  buildItemizedSample(),
  buildStressSample(),
];
