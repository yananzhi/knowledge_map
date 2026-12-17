const DB_NAME = "knowledge-world-note-drafts";
const DB_VERSION = 1;
const STORE_NAME = "drafts";

export interface NoteDraftIdentity {
  readonly userId: string;
  readonly mapId: string | null;
  readonly noteUid: string;
  readonly tabId: string;
  readonly editorInstanceId: string;
}

export interface NoteDraftRecord extends NoteDraftIdentity {
  readonly key: string;
  readonly baseRevision: string;
  readonly baseMarkdown: string;
  readonly currentMarkdown: string;
  readonly seq: number;
  readonly updatedAt: string;
}

export function noteDraftKey(identity: NoteDraftIdentity): string {
  return `${identity.userId}\0${identity.mapId ?? ""}\0${identity.noteUid}\0${identity.tabId}\0${identity.editorInstanceId}`;
}

function isDraftStorageAvailable(): boolean {
  return typeof indexedDB !== "undefined";
}

function openDraftDb(): Promise<IDBDatabase | null> {
  if (!isDraftStorageAvailable()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "key" });
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function readAll(db: IDBDatabase): Promise<NoteDraftRecord[]> {
  return new Promise((resolve, reject) => {
    try {
      const transaction = db.transaction(STORE_NAME, "readonly");
      const request = transaction.objectStore(STORE_NAME).getAll();
      request.onsuccess = () => resolve(request.result as NoteDraftRecord[]);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB read failed"));
    } catch (error) {
      reject(error);
    }
  });
}

/** Read drafts for one note owned by the current editor instance. */
export async function readNoteDraft(identity: NoteDraftIdentity): Promise<NoteDraftRecord | null> {
  const db = await openDraftDb();
  if (!db) return null;
  try {
    const all = await readAll(db);
    const key = noteDraftKey(identity);
    return all.find((record) => record.key === key) ?? null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function listNoteDraftsForInstance(identity: Omit<NoteDraftIdentity, "tabId" | "editorInstanceId"> & { readonly editorInstanceId: string }): Promise<NoteDraftRecord[]> {
  const db = await openDraftDb();
  if (!db) return [];
  try {
    const all = await readAll(db);
    return all.filter((record) => (
      record.userId === identity.userId
      && record.mapId === identity.mapId
      && record.noteUid === identity.noteUid
      && record.editorInstanceId === identity.editorInstanceId
    ));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/**
 * Enumerate drafts for one note across tabs/windows. A recently closed tab
 * leaves its draft behind under its old tab/editor identity; the next opener
 * needs this list to recover it. Callers decide whether another instance is
 * still active and show the device time before loading.
 */
export async function listNoteDraftsForNote(
  identity: Pick<NoteDraftIdentity, "userId" | "mapId" | "noteUid">,
): Promise<NoteDraftRecord[]> {
  const db = await openDraftDb();
  if (!db) return [];
  try {
    const all = await readAll(db);
    return all
      .filter((record) => (
        record.userId === identity.userId
        && record.mapId === identity.mapId
        && record.noteUid === identity.noteUid
      ))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.seq - left.seq);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export async function writeNoteDraft(record: NoteDraftRecord): Promise<boolean> {
  const db = await openDraftDb();
  if (!db) return false;
  try {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    const existing = await requestResult<NoteDraftRecord | undefined>(store.get(record.key));
    if (existing && existing.seq > record.seq) {
      transaction.abort();
      return true;
    }
    store.put(record);
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB write failed"));
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB write aborted"));
    });
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

export async function deleteNoteDraft(key: string): Promise<void> {
  const db = await openDraftDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      try {
        const transaction = db.transaction(STORE_NAME, "readwrite");
        transaction.objectStore(STORE_NAME).delete(key);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => resolve();
        transaction.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  } finally {
    db.close();
  }
}

/** Drafts are private to a user/map/note. Logout or note deletion can remove them. */
export async function deleteNoteDraftsForNote(identity: Pick<NoteDraftIdentity, "userId" | "mapId" | "noteUid">): Promise<void> {
  const db = await openDraftDb();
  if (!db) return;
  try {
    const all = await readAll(db);
    const keys = all
      .filter((record) => (
        record.userId === identity.userId
        && record.mapId === identity.mapId
        && record.noteUid === identity.noteUid
      ))
      .map((record) => record.key);
    if (keys.length === 0) return;
    await new Promise<void>((resolve) => {
      const transaction = db.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      for (const key of keys) store.delete(key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => resolve();
      transaction.onabort = () => resolve();
    });
  } catch {
    // A missing draft store must not prevent the user from working.
  } finally {
    db.close();
  }
}
