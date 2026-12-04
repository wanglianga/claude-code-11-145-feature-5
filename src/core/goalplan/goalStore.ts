/**
 * 整数目标规划的四段分开持久化（IndexedDB 独立库，避免与工作簿库版本冲突）。
 *
 * 规格 / 冻结表 / 搜索证据 / 应用计划分别作为四条记录保存，
 * 而不是混成一个缓存对象；读取时按节取回。
 */

import type { GoalPlanDocument } from './document';

const DB_NAME = 'local-formula-goal-planner';
const DB_VERSION = 1;
const STORE = 'goal-sections';

export type GoalSectionId = 'spec' | 'frozen-table' | 'evidence' | 'application';

export interface GoalSectionRecord {
  id: string;
  section: GoalSectionId;
  savedAt: string;
  data: unknown;
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const recordId = (section: GoalSectionId): string => `latest-${section}`;

/** 把文档的四个节分别写入四条记录（同一事务）。 */
export async function saveGoalSections(doc: GoalPlanDocument, nowIso: string): Promise<void> {
  const records: GoalSectionRecord[] = [
    { id: recordId('spec'), section: 'spec', savedAt: nowIso, data: doc.spec },
    { id: recordId('frozen-table'), section: 'frozen-table', savedAt: nowIso, data: doc.frozenTable },
    { id: recordId('evidence'), section: 'evidence', savedAt: nowIso, data: { evidence: doc.evidence, candidates: doc.candidates, semantics: doc.semantics } },
    { id: recordId('application'), section: 'application', savedAt: nowIso, data: doc.applicationPlan },
  ];
  const db = await openDB();
  try {
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(STORE, 'readwrite');
      const store = t.objectStore(STORE);
      for (const r of records) store.put(r);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export interface LoadedGoalSections {
  savedAt: string | null;
  spec: unknown | null;
  frozenTable: unknown | null;
  evidenceBundle: unknown | null;
  application: unknown | null;
}

export async function loadGoalSections(): Promise<LoadedGoalSections | null> {
  const db = await openDB();
  try {
    const all = (await tx(db, 'readonly', (store) => store.getAll() as IDBRequest<GoalSectionRecord[]>)) as GoalSectionRecord[];
    if (!all || all.length === 0) return null;
    const pick = (section: GoalSectionId): GoalSectionRecord | undefined =>
      all.find((r) => r.id === recordId(section));
    const times = all.map((r) => r.savedAt).sort();
    return {
      savedAt: times[times.length - 1] ?? null,
      spec: pick('spec')?.data ?? null,
      frozenTable: pick('frozen-table')?.data ?? null,
      evidenceBundle: pick('evidence')?.data ?? null,
      application: pick('application')?.data ?? null,
    };
  } finally {
    db.close();
  }
}

export async function clearGoalSections(): Promise<void> {
  const db = await openDB();
  try {
    await tx(db, 'readwrite', (store) => store.clear() as IDBRequest<undefined>);
  } finally {
    db.close();
  }
}
