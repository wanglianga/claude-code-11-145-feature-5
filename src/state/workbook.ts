import { useSyncExternalStore } from 'react';
import { WorkbookEngine } from '../core/engine';

/** 全局唯一工作簿引擎（纯前端、无网络调用）。 */
export const engine = new WorkbookEngine();

/** 订阅四套独立修订；任一修订变化都会触发重读。 */
export function useEngineVersion() {
  return useSyncExternalStore(engine.subscribe, engine.getSnapshot);
}
