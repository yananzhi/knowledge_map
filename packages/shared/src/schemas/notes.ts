import { z } from "zod";
import { CHAT_IMAGE_MAX_BYTES, CHAT_MESSAGE_MAX_IMAGES, ChatImageMediaTypeSchema } from "./chat.js";

export const NoteScopeSchema = z.object({
  userId: z.string().min(1),
  mapId: z.string().min(1).nullable(),
}).strict();
export type NoteScope = z.infer<typeof NoteScopeSchema>;

export const NoteIdentitySchema = z.object({
  nodeId: z.string().min(1),
  noteUid: z.string().uuid(),
}).strict();
export type NoteIdentity = z.infer<typeof NoteIdentitySchema>;

export const NoteTargetSchema = NoteScopeSchema.extend(NoteIdentitySchema.shape).strict();
export type NoteTarget = z.infer<typeof NoteTargetSchema>;

export const NoteTargetKindSchema = z.enum(["existing", "new"]);
export const NoteTargetSourceSchema = z.enum(["selection", "caret", "page", "message", "reply"]);
export const NoteIntentSchema = z.enum([
  "replace-selection",
  "replace-ranges",
  "append",
  "rewrite",
  "create",
]);
export const NoteSelectionSchema = z.object({
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
}).strict().refine((selection) => selection.from <= selection.to, "selection.from must not exceed selection.to");
export type NoteSelection = z.infer<typeof NoteSelectionSchema>;

/**
 * The temporary note target attached to one chat turn. User/map ownership is
 * always taken from the real request; this object never carries credentials
 * or permissions.
 */
export const NoteChatTargetSchema = z.object({
  kind: NoteTargetKindSchema,
  nodeId: z.string().min(1).optional(),
  noteUid: z.string().uuid().optional(),
  revision: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),
  source: NoteTargetSourceSchema,
  intent: NoteIntentSchema,
  readOnly: z.boolean().default(false),
  selection: NoteSelectionSchema.optional(),
  /** 本次聊天请求的请求号；同一轮的工具建议会带上它用于恢复与关联。 */
  requestId: z.string().uuid(),
}).strict();
export type NoteChatTarget = z.infer<typeof NoteChatTargetSchema>;

export const NoteAssetPathSchema = z.string().min(1).max(1024).refine((value) => {
  if (value.startsWith("/") || value.includes("\\") || /^[a-zA-Z]:/.test(value) || value.includes("\0")) {
    return false;
  }
  const relative = value.startsWith("./") ? value.slice(2) : value;
  return relative.length > 0 && relative.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}, "Note asset path must stay relative to its note directory");

export const NoteManagedAssetPathSchema = z.string().regex(/^\.\/assets\/[a-f0-9]{64}\.(?:png|jpe?g|webp|gif)$/);

export const NoteAssetSchema = z.object({
  path: NoteAssetPathSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mediaType: ChatImageMediaTypeSchema,
  byteLength: z.number().int().nonnegative(),
  missing: z.boolean().default(false),
}).strict();
export type NoteAsset = z.infer<typeof NoteAssetSchema>;

export const NoteHistoryStateSchema = z.object({
  available: z.boolean(),
  lastCommit: z.string().nullable(),
  pending: z.boolean(),
}).strict();
export type NoteHistoryState = z.infer<typeof NoteHistoryStateSchema>;

/** Snapshot reads tolerate fields absent from earlier note responses. */
export const NoteSnapshotSchema = z.object({
  nodeId: z.string().min(1),
  noteUid: z.string().uuid(),
  label: z.string(),
  revision: z.string().min(1),
  markdown: z.string(),
  assets: z.array(NoteAssetSchema).default([]),
  canWrite: z.boolean().default(false),
  linkSourceId: z.string().nullable().default(null),
  savedAt: z.string().datetime().nullable().default(null),
  history: NoteHistoryStateSchema.default({ available: false, lastCommit: null, pending: true }),
}).strip();
export type NoteSnapshot = z.infer<typeof NoteSnapshotSchema>;

export const NoteCreateResultSchema = z.object({
  nodeId: z.string().min(1),
  noteUid: z.string().uuid(),
  label: z.string(),
  snapshot: NoteSnapshotSchema,
}).strict();
export type NoteCreateResult = z.infer<typeof NoteCreateResultSchema>;

export const NoteSaveResultSchema = z.object({
  requestId: z.string().uuid(),
  changed: z.boolean(),
  snapshot: NoteSnapshotSchema,
}).strict();
export type NoteSaveResult = z.infer<typeof NoteSaveResultSchema>;

export const NoteCreateRequestSchema = z.object({
  parentId: z.string().min(1),
  label: z.string().trim().min(1).max(160),
  requestId: z.string().uuid(),
}).strict();
export type NoteCreateRequest = z.infer<typeof NoteCreateRequestSchema>;

export const NoteSaveRequestSchema = z.object({
  requestId: z.string().uuid(),
  noteUid: z.string().uuid(),
  baseRevision: z.string().min(1),
  markdown: z.string(),
  uploadIds: z.array(z.string().uuid()).max(CHAT_MESSAGE_MAX_IMAGES).default([]),
  retainedMissingPaths: z.array(NoteAssetPathSchema).default([]),
}).strict();
export type NoteSaveRequest = z.infer<typeof NoteSaveRequestSchema>;

export const NoteSaveVersionRequestSchema = z.object({
  requestId: z.string().uuid(),
  noteUid: z.string().uuid(),
  baseRevision: z.string().min(1),
  message: z.string().trim().max(120).default(""),
}).strict();
export type NoteSaveVersionRequest = z.infer<typeof NoteSaveVersionRequestSchema>;

export const NoteRevisionSchema = z.object({
  nodeId: z.string().min(1),
  noteUid: z.string().uuid(),
  revision: z.string().min(1),
  changedAt: z.string().datetime().nullable(),
  history: NoteHistoryStateSchema,
}).strict();
export type NoteRevision = z.infer<typeof NoteRevisionSchema>;

export const NoteHistorySourceSchema = z.enum(["manual", "ai", "restore", "revert", "import", "scheduled", "protect"]);
export type NoteHistorySource = z.infer<typeof NoteHistorySourceSchema>;

export const NoteHistoryEntrySchema = z.object({
  commit: z.string().min(1),
  parentCommit: z.string().nullable(),
  source: NoteHistorySourceSchema,
  time: z.string().datetime(),
  summary: z.string(),
  requestId: z.string().uuid().nullable(),
  canRestore: z.boolean(),
}).strict();
export type NoteHistoryEntry = z.infer<typeof NoteHistoryEntrySchema>;

export const NoteSaveVersionResultSchema = z.object({
  entry: NoteHistoryEntrySchema,
  existing: z.boolean(),
}).strict();
export type NoteSaveVersionResult = z.infer<typeof NoteSaveVersionResultSchema>;

export const NoteHistoryPageSchema = z.object({
  entries: z.array(NoteHistoryEntrySchema),
  nextCursor: z.string().nullable(),
  current: NoteSnapshotSchema.optional(),
}).strict();
export type NoteHistoryPage = z.infer<typeof NoteHistoryPageSchema>;

export const NoteHistoryDetailSchema = z.object({
  nodeId: z.string().min(1),
  noteUid: z.string().uuid(),
  commit: z.string().min(1),
  parentCommit: z.string().nullable(),
  source: NoteHistorySourceSchema,
  time: z.string().datetime(),
  summary: z.string(),
  requestId: z.string().uuid().nullable(),
  markdown: z.string(),
  assets: z.array(NoteAssetSchema),
  canRestore: z.boolean(),
}).strict();
export type NoteHistoryDetail = z.infer<typeof NoteHistoryDetailSchema>;

export const NoteRestorePreviewRequestSchema = z.object({
  noteUid: z.string().uuid(),
  commit: z.string().min(1),
}).strict();
export type NoteRestorePreviewRequest = z.infer<typeof NoteRestorePreviewRequestSchema>;

export const NoteRestoreApplyRequestSchema = z.object({
  requestId: z.string().uuid(),
  noteUid: z.string().uuid(),
  baseRevision: z.string().min(1),
  commit: z.string().min(1),
  previewToken: z.string().min(1),
  message: z.string().trim().max(120).default(""),
}).strict();
export type NoteRestoreApplyRequest = z.infer<typeof NoteRestoreApplyRequestSchema>;

export const NoteRestoreRequestSchema = z.union([
  NoteRestoreApplyRequestSchema,
  NoteRestorePreviewRequestSchema,
]);
export type NoteRestoreRequest = z.infer<typeof NoteRestoreRequestSchema>;

export const NoteRestorePreviewSchema = z.object({
  status: z.literal("preview"),
  nodeId: z.string().min(1),
  noteUid: z.string().uuid(),
  commit: z.string().min(1),
  currentRevision: z.string().min(1),
  previewToken: z.string().min(1),
  markdown: z.string(),
  assets: z.array(NoteAssetSchema),
  source: NoteHistorySourceSchema,
  time: z.string().datetime(),
  summary: z.string(),
  changed: z.boolean(),
}).strict();
export type NoteRestorePreview = z.infer<typeof NoteRestorePreviewSchema>;

export const NoteRestoreResultSchema = z.object({
  status: z.enum(["applied", "unchanged"]),
  requestId: z.string().uuid(),
  snapshot: NoteSnapshotSchema,
  commit: z.string().nullable(),
  beforeCommit: z.string().nullable(),
  existing: z.boolean(),
}).strict();
export type NoteRestoreResult = z.infer<typeof NoteRestoreResultSchema>;

export const NoteOperationStatusSchema = z.enum(["pending", "applied", "unchanged", "failed", "unknown"]);
export type NoteOperationStatus = z.infer<typeof NoteOperationStatusSchema>;

export const NoteOperationSchema = z.object({
  requestId: z.string().uuid(),
  status: NoteOperationStatusSchema,
  target: NoteTargetSchema.optional(),
  revision: z.string().nullable().optional(),
  commit: z.string().nullable().optional(),
  errorCode: z.string().nullable().optional(),
}).strict();
export type NoteOperation = z.infer<typeof NoteOperationSchema>;

export const NoteProposalKindSchema = z.enum(["create", "change"]);
export const NoteProposalStatusSchema = z.enum([
  "pending", "ready", "needs_review", "blocked", "applying", "applied", "unchanged", "dismissed", "invalid",
]);
export const NoteProposalConflictSchema = z.object({
  id: z.string().min(1),
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  base: z.string(),
  current: z.string(),
  proposed: z.string(),
}).strict();
export type NoteProposalConflict = z.infer<typeof NoteProposalConflictSchema>;
export const NoteProposalSchema = z.object({
  proposalId: z.string().uuid(),
  kind: NoteProposalKindSchema,
  status: NoteProposalStatusSchema,
  target: NoteTargetSchema.optional(),
  baseRevision: z.string().nullable(),
  changeCount: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime().optional(),
  summary: z.string().optional(),
  title: z.string().min(1).max(160).optional(),
  parentId: z.string().min(1).optional(),
  parentLabel: z.string().min(1).optional(),
  resultRevision: z.string().nullable().optional(),
  resultCommit: z.string().nullable().optional(),
  beforeCommit: z.string().nullable().optional(),
  errorCode: z.string().nullable().optional(),
  conflicts: z.array(NoteProposalConflictSchema).optional(),
  previewToken: z.string().min(1).optional(),
  previewRevision: z.string().min(1).optional(),
}).strip();
export type NoteProposal = z.infer<typeof NoteProposalSchema>;

export const NoteProposalFromMessageTargetSchema = z.union([
  z.object({
    kind: z.literal("existing"),
    nodeId: z.string().min(1),
    noteUid: z.string().uuid(),
  }),
  z.object({
    kind: z.literal("new"),
    parentId: z.string().min(1),
    title: z.string().trim().min(1).max(160),
  }),
]);
export type NoteProposalFromMessageTarget = z.infer<typeof NoteProposalFromMessageTargetSchema>;

export const NoteProposalFromMessageRequestSchema = z.object({
  requestId: z.string().uuid(),
  sessionId: z.string().min(1).optional(),
  session_id: z.string().min(1).optional(),
  answerId: z.string().min(1).optional(),
  answer_id: z.string().min(1).optional(),
  selectedText: z.string().min(1).optional(),
  selected_text: z.string().min(1).optional(),
  mode: z.enum(["append", "replace"]).optional(),
  target: NoteProposalFromMessageTargetSchema,
}).strict().superRefine((value, ctx) => {
  if (!value.sessionId && !value.session_id) {
    ctx.addIssue({ code: "custom", path: ["sessionId"], message: "sessionId is required" });
  }
  if (!value.answerId && !value.answer_id) {
    ctx.addIssue({ code: "custom", path: ["answerId"], message: "answerId is required" });
  }
});
export type NoteProposalFromMessageRequest = z.infer<typeof NoteProposalFromMessageRequestSchema>;

export const NoteMergeChoiceSchema = z.enum(["keep_current", "take_proposal", "keep_both", "manual"]);
export type NoteMergeChoice = z.infer<typeof NoteMergeChoiceSchema>;
export const NoteMergeResolutionSchema = z.object({
  choice: NoteMergeChoiceSchema,
  markdown: z.string().optional(),
}).strict();
export type NoteMergeResolution = z.infer<typeof NoteMergeResolutionSchema>;

export const NoteProposalApplyRequestSchema = z.object({
  requestId: z.string().uuid(),
  noteUid: z.string().uuid().optional(),
  baseRevision: z.string().min(1).optional(),
  previewToken: z.string().min(1).optional(),
  resolutions: z.record(z.string(), NoteMergeResolutionSchema).optional(),
}).strict();
export type NoteProposalApplyRequest = z.infer<typeof NoteProposalApplyRequestSchema>;

export const NoteProposalApplyResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("needs_review"),
    proposalId: z.string().uuid(),
    currentRevision: z.string().min(1),
    previewToken: z.string().min(1),
    conflicts: z.array(NoteProposalConflictSchema),
  }).strict(),
  z.object({
    status: z.literal("applied"),
    proposalId: z.string().uuid(),
    requestId: z.string().uuid(),
    revision: z.string().min(1),
    commit: z.string().min(1),
    beforeCommit: z.string().nullable(),
    changeCount: z.number().int().nonnegative(),
    existing: z.boolean(),
    nodeId: z.string().min(1).optional(),
    noteUid: z.string().uuid().optional(),
  }).strict(),
  z.object({
    status: z.literal("unchanged"),
    proposalId: z.string().uuid(),
    requestId: z.string().uuid(),
    revision: z.string().min(1),
    commit: z.string().nullable(),
    changeCount: z.number().int().nonnegative(),
    existing: z.boolean(),
    nodeId: z.string().min(1).optional(),
    noteUid: z.string().uuid().optional(),
  }).strict(),
]);
export type NoteProposalApplyResult = z.infer<typeof NoteProposalApplyResultSchema>;

export const NoteImageStageRequestSchema = z.object({
  requestId: z.string().uuid(),
  noteUid: z.string().uuid(),
  fileName: z.string().min(1).max(255),
  mediaType: ChatImageMediaTypeSchema,
  base64: z.string().min(4).max(Math.ceil(CHAT_IMAGE_MAX_BYTES / 3) * 4),
}).strict();
export type NoteImageStageRequest = z.infer<typeof NoteImageStageRequestSchema>;

export const NoteImageCancelRequestSchema = z.object({ requestId: z.string().uuid(), noteUid: z.string().uuid() }).strict();
export type NoteImageCancelRequest = z.infer<typeof NoteImageCancelRequestSchema>;
export const NoteImageStageResultSchema = z.object({
  uploadId: z.string().uuid(),
  path: NoteManagedAssetPathSchema,
  sha256: NoteAssetSchema.shape.sha256,
  byteLength: z.number().int().nonnegative(),
}).strict();
export type NoteImageStageResult = z.infer<typeof NoteImageStageResultSchema>;

export const NoteErrorCodeSchema = z.enum([
  "INVALID_NOTE", "DUPLICATE_LABEL", "NOTE_READ_ONLY", "NOTE_NOT_FOUND", "NOTE_BODY_MISSING", "NOTE_ASSET_MISSING",
  "NOTE_RECOVERY_REQUIRED", "NOTE_IDENTITY_CHANGED", "NOTE_CONFLICT", "PREVIEW_STALE",
  "REQUEST_REUSED", "TOO_LARGE", "IMAGE_UNSUPPORTED", "MAP_BUSY", "HISTORY_UNAVAILABLE",
]);
export type NoteErrorCode = z.infer<typeof NoteErrorCodeSchema>;

export const NoteErrorSchema = z.object({
  code: NoteErrorCodeSchema,
  requestId: z.string().uuid().optional(),
  currentRevision: z.string().optional(),
  message: z.string(),
  suggestedLabel: z.string().optional(),
}).strip();
export type NoteError = z.infer<typeof NoteErrorSchema>;
