/**
 * Where the audio of the samples is kept between visits. The autosaved song names its samples;
 * their audio is far too much for localStorage, so it lives in IndexedDB, by id.
 */
import type { SampleData } from '../model/samples';

export interface SampleStore {
  /** The audio kept under these ids: those of them it has. */
  load(ids: readonly string[]): Promise<Map<string, SampleData>>;
  /**
   * Keep the recordings `ids` name and no others: `audio` is added where it is not kept yet, and
   * what no id names is dropped.
   */
  keep(ids: readonly string[], audio: ReadonlyMap<string, SampleData>): Promise<void>;
}

const DB_NAME = 'syra';
const STORE = 'samples';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB could not be opened'));
  });
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
  });

const asData = (x: unknown): SampleData | null => {
  const o = x as { rate?: unknown; pcm?: unknown } | null;
  return o && typeof o.rate === 'number' && o.pcm instanceof Int16Array ? { rate: o.rate, pcm: o.pcm } : null;
};

/** The browser's IndexedDB as a SampleStore, or null where there is none. */
export function browserSampleStore(): SampleStore | null {
  try {
    if (typeof indexedDB === 'undefined' || !indexedDB) return null;
  } catch {
    return null; // access itself can throw (sandboxed frames)
  }
  let db: Promise<IDBDatabase> | null = null;
  const database = () => (db ??= open());
  return {
    async load(ids) {
      const out = new Map<string, SampleData>();
      if (ids.length === 0) return out;
      const tx = (await database()).transaction(STORE, 'readonly');
      const store = tx.objectStore(STORE);
      for (const id of ids) {
        const req = store.get(id);
        req.onsuccess = () => {
          const data = asData(req.result);
          if (data) out.set(id, data);
        };
      }
      await done(tx);
      return out;
    },
    async keep(ids, audio) {
      const tx = (await database()).transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const wanted = new Set(ids);
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        const kept = new Set(keys.result.map(String));
        for (const key of kept) if (!wanted.has(key)) store.delete(key);
        for (const id of wanted) {
          const data = audio.get(id);
          if (data && !kept.has(id)) store.put({ rate: data.rate, pcm: data.pcm }, id);
        }
      };
      await done(tx);
    },
  };
}

/** A SampleStore that lives as long as the page: for tests, and where there is no IndexedDB. */
export function memorySampleStore(kept = new Map<string, SampleData>()): SampleStore & { kept: Map<string, SampleData> } {
  return {
    kept,
    async load(ids) {
      const out = new Map<string, SampleData>();
      for (const id of ids) {
        const data = kept.get(id);
        if (data) out.set(id, data);
      }
      return out;
    },
    async keep(ids, audio) {
      const wanted = new Set(ids);
      for (const key of [...kept.keys()]) if (!wanted.has(key)) kept.delete(key);
      for (const id of wanted) {
        const data = audio.get(id);
        if (data && !kept.has(id)) kept.set(id, data);
      }
    },
  };
}
