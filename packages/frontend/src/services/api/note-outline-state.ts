import type { NoteOutlineState, NoteOutlineStatePutBody } from "@knowledge-world/shared";
import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Note outline collapse state (backend process memory, per user + note)
// ---------------------------------------------------------------------------

export async function apiGetNoteOutlineState(
  userId: string,
  noteUid: string,
  transport: Transport = defaultTransport(),
): Promise<NoteOutlineState> {
  return transport.request("note-outline-state:get", {
    _url: `/api/note-outline-state/${encodeURIComponent(userId)}/${encodeURIComponent(noteUid)}`,
    userId,
    noteUid,
  }) as Promise<NoteOutlineState>;
}

export async function apiPutNoteOutlineState(
  userId: string,
  noteUid: string,
  body: NoteOutlineStatePutBody,
  transport: Transport = defaultTransport(),
): Promise<NoteOutlineState> {
  return transport.request("note-outline-state:put", {
    _url: `/api/note-outline-state/${encodeURIComponent(userId)}/${encodeURIComponent(noteUid)}`,
    _method: "PUT",
    userId,
    noteUid,
    ...body,
  }) as Promise<NoteOutlineState>;
}