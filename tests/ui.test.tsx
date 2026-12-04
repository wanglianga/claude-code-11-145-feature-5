// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../src/ui/App';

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
  // jsdom 默认布局尺寸为 0，给虚拟网格一个真实视口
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

describe('App 挂载冒烟', () => {
  it('渲染工具栏与诊断面板，加载报价样表后出现数据', async () => {
    await act(async () => {
      root.render(<App />);
    });
    expect(container.textContent).toContain('矩形批量填值');
    expect(container.textContent).toContain('引擎诊断');
    expect(container.textContent).toContain('逻辑订阅边');

    const select = container.querySelector('select') as HTMLSelectElement;
    await act(async () => {
      setNativeValue(select, 'sample-quote');
      await Promise.resolve();
    });

    // 视口足够大，底部汇总行也被虚拟网格渲染
    expect(container.textContent).toContain('项目');
    expect(container.textContent).toContain('含税总额');

    // 压测样表：40000 逻辑边诊断应出现
    await act(async () => {
      setNativeValue(select, 'sample-stress');
      await Promise.resolve();
    });
    expect(container.textContent).toContain('40000');
    expect(container.textContent).toContain('实际矩形');
  });

  it('通过矩形填值按钮执行一笔批量编辑并出现结果', async () => {
    await act(async () => {
      root.render(<App />);
    });
    const inputs = container.querySelectorAll('input.fill-input') as NodeListOf<HTMLInputElement>;
    const [start, end, value] = inputs;
    await act(async () => {
      setNativeValue(start, 'A1');
      setNativeValue(end, 'A3');
      setNativeValue(value, '0.1');
    });
    const buttons = [...container.querySelectorAll('button')] as HTMLButtonElement[];
    const fillBtn = buttons.find((b) => b.textContent === '矩形批量填值')!;
    await act(async () => {
      fillBtn.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('已对 3 格');
  });
});
