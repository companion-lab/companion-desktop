// Local assets for the browser-mode background: uploaded images and uploaded
// GLB stage models.
//
// The prefs object (background-prefs.ts) only stores a small id; the blob
// itself lives in IndexedDB so multi-megabyte files never hit the localStorage
// quota. Both windows share one origin, so the settings window and the main
// window see the same store.
//
// Every helper degrades to a no-op/null when IndexedDB is unavailable (SSR,
// tests, locked-down webviews) rather than throwing.

const DB_NAME = "companion-backgrounds";
/** v2 added the `models` store for GLB stages. */
const DB_VERSION = 2;
const IMAGE_STORE = "images";
const MODEL_STORE = "models";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of [IMAGE_STORE, MODEL_STORE]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    req.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
}

async function run<T>(
  storeName: string,
  mode: IDBTransactionMode,
  op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const req = op(tx.objectStore(storeName));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
    });
  } finally {
    db.close();
  }
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function putBlob(store: string, prefix: string, blob: Blob): Promise<string> {
  const id = newId(prefix);
  await run(store, "readwrite", (s) => s.put(blob, id));
  return id;
}

async function getBlob(store: string, id: string): Promise<Blob | null> {
  try {
    const value = await run<Blob | undefined>(store, "readonly", (s) => s.get(id));
    return value ?? null;
  } catch {
    return null;
  }
}

async function deleteBlob(store: string, id: string): Promise<void> {
  try {
    await run(store, "readwrite", (s) => s.delete(id));
  } catch {
    /* ignore */
  }
}

/** Object URL for a stored blob, or null when it is missing. The caller owns
 *  the URL and must revoke it when done. */
async function blobUrl(store: string, id: string): Promise<string | null> {
  const blob = await getBlob(store, id);
  return blob ? URL.createObjectURL(blob) : null;
}

// ── Background images ─────────────────────────────────────────────────────
export const putBackgroundImage = (blob: Blob) => putBlob(IMAGE_STORE, "bg", blob);
export const getBackgroundImage = (id: string) => getBlob(IMAGE_STORE, id);
export const deleteBackgroundImage = (id: string) => deleteBlob(IMAGE_STORE, id);
export const backgroundImageUrl = (id: string) => blobUrl(IMAGE_STORE, id);

// ── GLB stage models ──────────────────────────────────────────────────────
export const putBackgroundModel = (blob: Blob) => putBlob(MODEL_STORE, "glb", blob);
export const getBackgroundModel = (id: string) => getBlob(MODEL_STORE, id);
export const deleteBackgroundModel = (id: string) => deleteBlob(MODEL_STORE, id);
export const backgroundModelUrl = (id: string) => blobUrl(MODEL_STORE, id);
