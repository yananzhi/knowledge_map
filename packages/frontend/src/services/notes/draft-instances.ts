import type { NoteDraftIdentity } from "./draft-store.js";

const ACTIVE_DRAFT_INSTANCE_PREFIX = "knowledge-world:note-editor-active:";
/** Missing heartbeats older than this are treated as a closed/crashed tab. */
export const ACTIVE_DRAFT_INSTANCE_TTL_MS = 15_000;
export const ACTIVE_DRAFT_INSTANCE_HEARTBEAT_MS = 4_000;

interface ActiveDraftIdentity extends NoteDraftIdentity {
  readonly updatedAt: number;
}

export function activeDraftInstanceKey(editorInstanceId: string): string {
  return `${ACTIVE_DRAFT_INSTANCE_PREFIX}${editorInstanceId}`;
}

function parseActiveRecord(raw: string | null): ActiveDraftIdentity | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveDraftIdentity>;
    if (
      typeof parsed.editorInstanceId !== "string"
      || typeof parsed.userId !== "string"
      || typeof parsed.noteUid !== "string"
      || typeof parsed.tabId !== "string"
      || typeof parsed.updatedAt !== "number"
      || (parsed.mapId !== null && typeof parsed.mapId !== "string")
    ) {
      return null;
    }
    return parsed as ActiveDraftIdentity;
  } catch {
    return null;
  }
}

/**
 * Mark this editor instance as alive in localStorage (shared by tabs/windows
 * of the same origin). Other openers use this to avoid presenting another
 * active window's draft as an orphan. pagehide/beforeunload remove the record
 * immediately on a normal close; the TTL covers crashed windows.
 */
export function registerActiveDraftInstance(identity: NoteDraftIdentity): () => void {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return () => {};
  const key = activeDraftInstanceKey(identity.editorInstanceId);
  const write = () => {
    try {
      const record: ActiveDraftIdentity = { ...identity, updatedAt: Date.now() };
      localStorage.setItem(key, JSON.stringify(record));
    } catch {
      // Local storage can be unavailable (private mode/quota); draft recovery is best-effort.
    }
  };
  write();
  const heartbeat = window.setInterval(write, ACTIVE_DRAFT_INSTANCE_HEARTBEAT_MS);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    window.clearInterval(heartbeat);
    window.removeEventListener("pagehide", cleanup);
    window.removeEventListener("beforeunload", cleanup);
    try {
      localStorage.removeItem(key);
    } catch {
      // Missing storage needs no surface; the TTL will age out the record.
    }
  };
  window.addEventListener("pagehide", cleanup);
  window.addEventListener("beforeunload", cleanup);
  return cleanup;
}

/** Editor instance IDs with a fresh heartbeat. Stale records are removed. */
export function getActiveDraftInstanceIds(now = Date.now()): Set<string> {
  const active = new Set<string>();
  if (typeof localStorage === "undefined") return active;
  try {
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(ACTIVE_DRAFT_INSTANCE_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      const record = parseActiveRecord(localStorage.getItem(key));
      if (!record || now - record.updatedAt > ACTIVE_DRAFT_INSTANCE_TTL_MS) {
        localStorage.removeItem(key);
        continue;
      }
      active.add(record.editorInstanceId);
    }
  } catch {
    return active;
  }
  return active;
}
