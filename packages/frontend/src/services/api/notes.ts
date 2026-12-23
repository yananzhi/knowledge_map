import {
  NoteCreateRequestSchema,
  NoteImageCancelRequestSchema,
  NoteImageStageRequestSchema,
  NoteImageStageResultSchema,
  NoteManagedAssetPathSchema,
  NoteCreateResultSchema,
  NoteHistoryDetailSchema,
  NoteHistoryPageSchema,
  NoteOperationSchema,
  NoteProposalApplyRequestSchema,
  NoteProposalApplyResultSchema,
  NoteProposalSchema,
  NoteRestoreApplyRequestSchema,
  NoteRestorePreviewSchema,
  NoteRestorePreviewRequestSchema,
  NoteRestoreResultSchema,
  NoteRevisionSchema,
  NoteSaveRequestSchema,
  NoteSaveResultSchema,
  NoteSaveVersionRequestSchema,
  NoteSaveVersionResultSchema,
  NoteScopeSchema,
  NoteSnapshotSchema,
  NoteSummaryFromMessageRequestSchema,
  NoteSummaryResultSchema,
  type NoteCreateRequest,
  type NoteImageStageRequest,
  type NoteImageStageResult,
  type NoteCreateResult,
  type NoteHistoryDetail,
  type NoteHistoryPage,
  type NoteOperation,
  type NoteProposalApplyRequest,
  type NoteProposalApplyResult,
  type NoteProposal,
  type NoteRestoreApplyRequest,
  type NoteRestorePreview,
  type NoteRestorePreviewRequest,
  type NoteRestoreResult,
  type NoteRevision,
  type NoteSaveRequest,
  type NoteSaveResult,
  type NoteSaveVersionRequest,
  type NoteSaveVersionResult,
  type NoteScope,
  type NoteSnapshot,
  type NoteSummaryFromMessageRequest,
  type NoteSummaryResult,
} from "@knowledge-world/shared";
import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

interface NoteApiErrorBody {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly error?: unknown;
  readonly suggestedLabel?: unknown;
  readonly currentRevision?: unknown;
}

export class NoteApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly suggestedLabel: string | null = null,
    readonly currentRevision: string | null = null,
  ) {
    super(message);
    this.name = "NoteApiError";
  }
}

function noteBase(scopeInput: NoteScope): string {
  const scope = NoteScopeSchema.parse(scopeInput);
  const userId = encodeURIComponent(scope.userId);
  if (scope.mapId === null) return `/api/map/${userId}`;
  return `/api/users/${userId}/maps/${encodeURIComponent(scope.mapId)}/map`;
}

function noteNodePath(scope: NoteScope, nodeId: string): string {
  return `${noteBase(scope)}/nodes/${encodeURIComponent(nodeId)}/note`;
}

function toNoteApiError(error: unknown): NoteApiError {
  if (error instanceof NoteApiError) return error;
  const raw = error instanceof Error ? error.message : String(error);
  const match = /Request failed:\s*(\d{3})\s*([\s\S]*)/.exec(raw);
  if (!match) return new NoteApiError(0, null, raw);
  const status = Number(match[1]);
  const body = match[2] ?? "";
  try {
    const parsed: NoteApiErrorBody = JSON.parse(body) as NoteApiErrorBody;
    const code = typeof parsed.code === "string" ? parsed.code : null;
    const message = typeof parsed.message === "string"
      ? parsed.message
      : typeof parsed.error === "string" ? parsed.error : body.trim() || raw;
    const suggestedLabel = typeof parsed.suggestedLabel === "string" ? parsed.suggestedLabel : null;
    const currentRevision = typeof parsed.currentRevision === "string" ? parsed.currentRevision : null;
    return new NoteApiError(status, code, message, suggestedLabel, currentRevision);
  } catch {
    return new NoteApiError(status, null, body.trim() || raw);
  }
}

async function requestParsed<T>(
  transport: Transport,
  channel: string,
  params: Record<string, unknown>,
  parse: (value: unknown) => T,
): Promise<T> {
  try {
    return parse(await transport.request(channel, params));
  } catch (error) {
    throw toNoteApiError(error);
  }
}

export async function apiCreateNote(
  scope: NoteScope,
  input: NoteCreateRequest,
  transport: Transport = defaultTransport(),
): Promise<NoteCreateResult> {
  const request = NoteCreateRequestSchema.parse(input);
  return requestParsed(transport, "notes:create", {
    _url: `${noteBase(scope)}/notes`,
    _method: "POST",
    ...request,
  }, (value) => NoteCreateResultSchema.parse(value));
}

export async function apiReadNote(
  scope: NoteScope,
  nodeId: string,
  expectedNoteUid?: string,
  transport: Transport = defaultTransport(),
): Promise<NoteSnapshot> {
  const query = expectedNoteUid === undefined ? "" : `?expectedNoteUid=${encodeURIComponent(expectedNoteUid)}`;
  return requestParsed(transport, "notes:read", {
    _url: `${noteNodePath(scope, nodeId)}${query}`,
  }, (value) => NoteSnapshotSchema.parse(value));
}

export async function apiReadNoteRevision(
  scope: NoteScope,
  nodeId: string,
  noteUid: string,
  transport: Transport = defaultTransport(),
): Promise<NoteRevision> {
  const query = new URLSearchParams({ noteUid });
  return requestParsed(transport, "notes:revision", {
    _url: `${noteNodePath(scope, nodeId)}/revision?${query.toString()}`,
  }, (value) => NoteRevisionSchema.parse(value));
}

export async function apiSaveNote(
  scope: NoteScope,
  nodeId: string,
  input: NoteSaveRequest,
  transport: Transport = defaultTransport(),
): Promise<NoteSaveResult> {
  const request = NoteSaveRequestSchema.parse(input);
  return requestParsed(transport, "notes:save", {
    _url: noteNodePath(scope, nodeId),
    _method: "PUT",
    ...request,
  }, (value) => NoteSaveResultSchema.parse(value));
}

export async function apiStageNoteImage(
  scope: NoteScope,
  nodeId: string,
  input: NoteImageStageRequest,
  transport: Transport = defaultTransport(),
): Promise<NoteImageStageResult> {
  const request = NoteImageStageRequestSchema.parse(input);
  return requestParsed(transport, "notes:stage-image", {
    _url: `${noteNodePath(scope, nodeId)}/uploads`,
    _method: "POST",
    ...request,
  }, (value) => NoteImageStageResultSchema.parse(value));
}

export async function apiCancelNoteImage(
  scope: NoteScope,
  nodeId: string,
  uploadId: string,
  noteUid: string,
  requestId: string,
  transport: Transport = defaultTransport(),
): Promise<void> {
  const request = NoteImageCancelRequestSchema.parse({ requestId, noteUid });
  await requestParsed(transport, "notes:cancel-image", {
    _url: `${noteNodePath(scope, nodeId)}/uploads/${encodeURIComponent(uploadId)}`,
    _method: "DELETE",
    ...request,
  }, (value) => {
    if (typeof value !== "object" || value === null || !("ok" in value) || value.ok !== true) {
      throw new Error("Invalid image cancellation response");
    }
    return undefined;
  });
}

export async function apiReadNoteAsset(
  scope: NoteScope,
  nodeId: string,
  noteUid: string,
  fileName: string,
  transport: Transport = defaultTransport(),
): Promise<Blob> {
  const path = `./assets/${fileName}`;
  if (!NoteManagedAssetPathSchema.safeParse(path).success) {
    throw new NoteApiError(400, "INVALID_NOTE", "Invalid note image path");
  }
  if (!transport.requestBlob) {
    throw new NoteApiError(501, "IMAGE_UNSUPPORTED", "This transport cannot read binary note images");
  }
  const query = new URLSearchParams({ noteUid });
  try {
    return await transport.requestBlob("notes:asset", {
      _url: `${noteNodePath(scope, nodeId)}/assets/${encodeURIComponent(fileName)}?${query.toString()}`,
    });
  } catch (error) {
    throw toNoteApiError(error);
  }
}
export async function apiGetNoteOperation(
  scope: NoteScope,
  requestId: string,
  transport: Transport = defaultTransport(),
): Promise<NoteOperation> {
  return requestParsed(transport, "notes:operation", {
    _url: `${noteBase(scope)}/notes/operations/${encodeURIComponent(requestId)}`,
  }, (value) => NoteOperationSchema.parse(value));
}

export async function apiGetNoteProposal(
  scope: NoteScope,
  proposalId: string,
  transport: Transport = defaultTransport(),
): Promise<NoteProposal> {
  return requestParsed(transport, "notes:proposal", {
    _url: `${noteBase(scope)}/notes/proposals/${encodeURIComponent(proposalId)}`,
  }, (value) => NoteProposalSchema.parse(value));
}

export async function apiApplyNoteProposal(
  scope: NoteScope,
  proposalId: string,
  input: NoteProposalApplyRequest,
  transport: Transport = defaultTransport(),
): Promise<NoteProposalApplyResult> {
  const request = NoteProposalApplyRequestSchema.parse(input);
  return requestParsed(transport, "notes:apply-proposal", {
    _url: `${noteBase(scope)}/notes/proposals/${encodeURIComponent(proposalId)}/apply`,
    _method: "POST",
    ...request,
  }, (value) => NoteProposalApplyResultSchema.parse(value));
}

export async function apiDismissNoteProposal(
  scope: NoteScope,
  proposalId: string,
  transport: Transport = defaultTransport(),
): Promise<NoteProposal> {
  return requestParsed(transport, "notes:dismiss-proposal", {
    _url: `${noteBase(scope)}/notes/proposals/${encodeURIComponent(proposalId)}/dismiss`,
    _method: "POST",
  }, (value) => NoteProposalSchema.parse(value));
}

export async function apiSummarizeNoteFromMessage(
  scope: NoteScope,
  input: NoteSummaryFromMessageRequest,
  transport: Transport = defaultTransport(),
): Promise<NoteSummaryResult> {
  const request = NoteSummaryFromMessageRequestSchema.parse(input);
  return requestParsed(transport, "notes:summarize-message", {
    _url: `${noteBase(scope)}/notes/summarize-message`,
    _method: "POST",
    ...request,
  }, (value) => NoteSummaryResultSchema.parse(value));
}

export async function apiReadNoteHistory(
  scope: NoteScope,
  nodeId: string,
  noteUid: string,
  cursor: string | null = null,
  transport: Transport = defaultTransport(),
): Promise<NoteHistoryPage> {
  const query = new URLSearchParams({ noteUid });
  if (cursor !== null) query.set("cursor", cursor);
  return requestParsed(transport, "notes:history", {
    _url: `${noteNodePath(scope, nodeId)}/history?${query.toString()}`,
  }, (value) => NoteHistoryPageSchema.parse(value));
}

export async function apiReadNoteHistoryDetail(
  scope: NoteScope,
  nodeId: string,
  noteUid: string,
  commit: string,
  transport: Transport = defaultTransport(),
): Promise<NoteHistoryDetail> {
  const query = new URLSearchParams({ noteUid });
  return requestParsed(transport, "notes:history-detail", {
    _url: `${noteNodePath(scope, nodeId)}/history/${encodeURIComponent(commit)}?${query.toString()}`,
  }, (value) => NoteHistoryDetailSchema.parse(value));
}

export async function apiReadNoteHistoryAsset(
  scope: NoteScope,
  nodeId: string,
  noteUid: string,
  commit: string,
  fileName: string,
  transport: Transport = defaultTransport(),
): Promise<Blob> {
  const path = `./assets/${fileName}`;
  if (!NoteManagedAssetPathSchema.safeParse(path).success) {
    throw new NoteApiError(400, "INVALID_NOTE", "Invalid note image path");
  }
  if (!transport.requestBlob) {
    throw new NoteApiError(501, "IMAGE_UNSUPPORTED", "This transport cannot read binary note images");
  }
  const query = new URLSearchParams({ noteUid, commit });
  try {
    return await transport.requestBlob("notes:history-asset", {
      _url: `${noteNodePath(scope, nodeId)}/assets/${encodeURIComponent(fileName)}?${query.toString()}`,
    });
  } catch (error) {
    throw toNoteApiError(error);
  }
}

export async function apiSaveNoteVersion(
  scope: NoteScope,
  nodeId: string,
  input: NoteSaveVersionRequest,
  transport: Transport = defaultTransport(),
): Promise<NoteSaveVersionResult> {
  const request = NoteSaveVersionRequestSchema.parse(input);
  return requestParsed(transport, "notes:save-version", {
    _url: `${noteNodePath(scope, nodeId)}/versions`,
    _method: "POST",
    ...request,
  }, (value) => NoteSaveVersionResultSchema.parse(value));
}

export async function apiPreviewNoteRestore(
  scope: NoteScope,
  nodeId: string,
  input: NoteRestorePreviewRequest,
  transport: Transport = defaultTransport(),
): Promise<NoteRestorePreview> {
  const request = NoteRestorePreviewRequestSchema.parse(input);
  return requestParsed(transport, "notes:restore-preview", {
    _url: `${noteNodePath(scope, nodeId)}/restore`,
    _method: "POST",
    ...request,
  }, (value) => NoteRestorePreviewSchema.parse(value));
}

export async function apiApplyNoteRestore(
  scope: NoteScope,
  nodeId: string,
  input: NoteRestoreApplyRequest,
  transport: Transport = defaultTransport(),
): Promise<NoteRestoreResult> {
  const request = NoteRestoreApplyRequestSchema.parse(input);
  return requestParsed(transport, "notes:restore-apply", {
    _url: `${noteNodePath(scope, nodeId)}/restore`,
    _method: "POST",
    ...request,
  }, (value) => NoteRestoreResultSchema.parse(value));
}
