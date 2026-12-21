import type { NoteScope } from "@knowledge-world/shared";

/**
 * URL contract for the read-only standalone note page (`/note`).
 *
 * Kept in one module so the tab context-menu builder and the standalone page
 * parser cannot drift apart on query parameter names.
 */
export const NOTE_STANDALONE_PATH = "/note";

export interface NoteStandaloneLocation {
  readonly scope: NoteScope;
  readonly nodeId: string;
  readonly noteUid: string;
}

export function buildNoteStandaloneQuery(
  scope: NoteScope,
  nodeId: string,
  noteUid: string,
): string {
  const params = new URLSearchParams();
  params.set("user", scope.userId);
  if (scope.mapId !== null) params.set("map", scope.mapId);
  params.set("node", nodeId);
  params.set("uid", noteUid);
  return params.toString();
}

/** Build `/note?...`; `baseUrl` empty → relative URL (server mode), set → absolute (desktop). */
export function buildNoteStandaloneUrl(
  scope: NoteScope,
  nodeId: string,
  noteUid: string,
  baseUrl = "",
): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}${NOTE_STANDALONE_PATH}?${buildNoteStandaloneQuery(scope, nodeId, noteUid)}`;
}

/** Parse `/note` query params; missing required fields → null. */
export function parseNoteStandaloneParams(search: string): NoteStandaloneLocation | null {
  const params = new URLSearchParams(search);
  const userId = (params.get("user") ?? "").trim();
  const mapRaw = params.get("map");
  const mapId = mapRaw !== null && mapRaw.trim() !== "" ? mapRaw.trim() : null;
  const nodeId = (params.get("node") ?? "").trim();
  const noteUid = (params.get("uid") ?? "").trim();
  if (userId === "" || nodeId === "" || noteUid === "") return null;
  return { scope: { userId, mapId }, nodeId, noteUid };
}
