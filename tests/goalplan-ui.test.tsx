// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../src/ui/App';
import { engine } from '../src/state/workbook';
import { parseAddr } from '../src/core/address';

function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  class RO {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  (globalThis as unknown as { ResizeObserver: typeof RO }).ResizeObserver = RO;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1200 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 });
  window.confirm = () => true;
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function openPlanner(): Promise<void> {
  await act(async () => {
    root.render(<App />);
    await Promise.resolve();
  });
  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('整数目标规划'))!;
  expect(btn).toBeTruthy();
  await act(async () => {
    btn.click();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

function modal(): HTMLElement {
  const m = container.querySelector('.goal-modal');
  expect(m).toBeTruthy();
  return m as HTMLElement;
}

describe('整数目标规划 UI', () => {
  it('打开即按标准示例精确搜索：显示双准则答案与证据，确认前不改表', async () => {
    await openPlanner();
    const m = modal();
    const text = m.textContent ?? '';
    // 题目示例的两个答案都由程序从 B3/B4 公式与域算出
    expect(text).toContain('(3, 1)');
    expect(text).toContain('(0, 4)');
    expect(text).toContain('改动最小优先');
    expect(text).toContain('节费优先');
    expect(text).toContain('全局最优');
    expect(text).toContain('已穷尽全整数域');
    // 候选向量来自真实候选
    expect(text).toContain('B3=3');
    expect(text).toContain('B4=1');
    // 隔离表复核通过
    expect(m.querySelector('.goal-verify.ok')).toBeTruthy();
    expect(text).toContain('隔离表重算复核');
    expect(text).toContain('隔离表真实重算');

    // 确认前主表变量保持示例当前值 (3,0)
    expect(engine.getRaw(parseAddr('B4')!)).toBe('0');

    // 确认写入：单笔原子编辑
    const confirmBtn = [...m.querySelectorAll('button')].find((b) => b.textContent?.includes('确认写入表格'))!;
    expect(confirmBtn).toBeTruthy();
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
    });
    expect(engine.getRaw(parseAddr('B3')!)).toBe('3');
    expect(engine.getRaw(parseAddr('B4')!)).toBe('1');
    expect(container.textContent).toContain('已一次性写入 2 个变量格');
    // 撤销一次还原完整旧量（B4 回到 0）
    act(() => {
      engine.undo();
    });
    expect(engine.getRaw(parseAddr('B4')!)).toBe('0');
    expect(engine.getRaw(parseAddr('B3')!)).toBe('3');
  });

  it('切换奇偶场景：显示无整数解诊断与分数解见证', async () => {
    await openPlanner();
    const select = modal().querySelector('select') as HTMLSelectElement;
    await act(async () => {
      setNativeValue(select, 'goal-parity');
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = modal().textContent ?? '';
    expect(text).toContain('分数松弛见证');
    expect(text).toContain('3/2');
    expect(text).toContain('无解诊断');
    expect(text).toContain('2·B3 + 2·B4');
    expect(modal().querySelector('.goal-verify')).toBeNull(); // 无候选则无复核面板
  });

  it('切换分母含变量场景：拒绝并高亮定位到 / 运算', async () => {
    await openPlanner();
    const select = modal().querySelector('select') as HTMLSelectElement;
    await act(async () => {
      setNativeValue(select, 'goal-denom');
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
    const m = modal();
    const text = m.textContent ?? '';
    expect(text).toContain('分母含变量');
    expect(text).toContain('=B3/(B4+1)');
    const mark = m.querySelector('.goal-op-mark') as HTMLElement | null;
    expect(mark).toBeTruthy();
    expect(mark?.textContent).toBe('/');
    // 拒绝后没有搜索结果/确认栏
    expect(m.querySelector('.goal-confirm-btn')).toBeNull();
  });

  it('切换锁值冲突场景：报告锁点区间矛盾', async () => {
    await openPlanner();
    const select = modal().querySelector('select') as HTMLSelectElement;
    await act(async () => {
      setNativeValue(select, 'goal-lock');
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = modal().textContent ?? '';
    expect(text).toContain('锁值冲突');
    expect(text).toContain('无解诊断');
    expect(text).toContain('[3/1, 3/1]');
  });
});
