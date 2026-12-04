import type { ProjectFile } from './serialize';

/**
 * IndexedDB 持久化。所有写操作都保存工程 JSON（原始输入 + 语义标识），
 * 重开时由引擎重新解析、重建依赖并求值，不恢复任何缓存运行态。
 */

const DB_NAME = 'local-formula-spreadsheet';
const DB_VERSION = 1;
const STORE = 'workbooks';

export interface StoredWorkbook {
  id: string;
  name: string;
  savedAt: string;
  project: ProjectFile;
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

function tx<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbSave(record: StoredWorkbook): Promise<void> {
  const db = await openDB();
  try {
    await tx(db, 'readwrite', (store) => store.put(record));
  } finally {
    db.close();
  }
}

export async function idbLoad(id: string): Promise<StoredWorkbook | undefined> {
  const db = await openDB();
  try {
    return (await tx(db, 'readonly', (store) => store.get(id) as IDBRequest<
      StoredWorkbook | undefined
    >)) as StoredWorkbook | undefined;
  } finally {
    db.close();
  }
}

export async function idbList(): Promise<StoredWorkbook[]> {
  const db = await openDB();
  try {
    const all = (await tx(db, 'readonly', (store) => store.getAll() as IDBRequest<
      StoredWorkbook[]
    >)) as StoredWorkbook[];
    return all.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  } finally {
    db.close();
  }
}

export async function idbDelete(id: string): Promise<void> {
  const db = await openDB();
  try {
    await tx(db, 'readwrite', (store) => store.delete(id));
  } finally {
    db.close();
  }
}
