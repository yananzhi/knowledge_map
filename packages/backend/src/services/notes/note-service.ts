import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import {
  NoteCreateRequestSchema,
  NoteImageCancelRequestSchema,
  NoteImageStageRequestSchema,
  NoteProposalApplyRequestSchema,
  NoteRestoreApplyRequestSchema,
  NoteRestorePreviewRequestSchema,
  NoteSaveRequestSchema,
  NoteSaveVersionRequestSchema,
  NoteTargetSchema,
  type KnowledgeNode,
  type ChatImage,
  type NoteAsset,
  type NoteHistoryDetail,
  type NoteImageCancelRequest,
  type NoteImageStageRequest,
  type NoteImageStageResult,
  type NoteCreateRequest,
  type NoteOperation,
  type NoteProposal,
  type NoteProposalApplyRequest,
  type NoteProposalApplyResult,
  type NoteRevision,
  type NoteRestoreApplyRequest,
  type NoteRestorePreview,
  type NoteRestorePreviewRequest,
  type NoteRestoreRequest,
  type NoteRestoreResult,
  type NoteSaveRequest,
  type NoteSaveVersionRequest,
  type NoteHistoryPage,
  type NoteSaveVersionResult,
  type NoteScope,
  type NoteSnapshot,
  type NoteTarget,
} from "@knowledge-world/shared";
import { isLinkNode } from "@knowledge-world/shared";
import { isValidNodeId } from "../../agents/path-guard.js";
import type { GitCommitInfo, GitStateService } from "../git-state-service.js";
import { LockAcquireTimeoutError, MapService } from "../map-service.js";
import { logWarn } from "../logger.js";
import { computeNoteMarkdownHash, computeNoteRequestHash, computeNoteRevision, normalizeNoteMarkdown } from "./note-revision.js";
import {
  NoteAssets,
  NoteAssetsError,
  collectMarkdownImageReferences,
  noteImageMediaType,
  noteManagedAssetPath,
  sha256Hex,
  type NoteImageBytes,
} from "./note-assets.js";
import { NoteStore, NoteStoreError, type NoteBody, type StoredNoteOperation, type StoredNoteTransaction } from "./note-store.js";
import { NotePublish } from "./note-publish.js";
import { NoteRecovery } from "./note-recovery.js";
import { NoteHistoryService, NoteHistoryServiceError } from "./note-history.js";
import { NoteProposalStore, NoteProposalStoreError, type NoteProposalSource, type StoredNoteProposal } from "./note-proposal-store.js";
import { countNoteMarkdownChanges, mergeNoteMarkdown, type NoteMergeConflict } from "./note-merge.js";

const CHAT_ATTACHMENT_EXT: Record<ChatImage["mediaType"], string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function sanitizeMarkdownImageAlt(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ").replace(/[[\]]/g, " ").trim();
  return clean.slice(0, 200) || "image";
}

export class NoteServiceError extends Error {
  constructor(
    readonly code: "INVALID_NOTE" | "DUPLICATE_LABEL" | "NOTE_READ_ONLY" | "NOTE_NOT_FOUND" | "NOTE_BODY_MISSING" | "NOTE_ASSET_MISSING" | "NOTE_RECOVERY_REQUIRED" | "NOTE_IDENTITY_CHANGED" | "NOTE_CONFLICT" | "PREVIEW_STALE" | "REQUEST_REUSED" | "TOO_LARGE" | "IMAGE_UNSUPPORTED" | "MAP_BUSY" | "HISTORY_UNAVAILABLE",
    message: string,
    readonly status: number,
    readonly details: { requestId?: string; currentRevision?: string; suggestedLabel?: string } = {},
  ) {
    super(message);
    this.name = "NoteServiceError";
  }
}

export interface NoteCreateResult {
  readonly nodeId: string;
  readonly noteUid: string;
  readonly label: string;
  readonly snapshot: NoteSnapshot;
}

export interface NoteSaveResult {
  readonly requestId: string;
  readonly changed: boolean;
  readonly snapshot: NoteSnapshot;
}

export interface NoteAiEditResult {
  readonly revision: string;
  readonly commit: string;
  readonly beforeCommit: string | null;
  readonly changeCount: number;
  readonly snapshot: NoteSnapshot;
}

export interface NoteAiCreateResult {
  readonly nodeId: string;
  readonly noteUid: string;
  readonly label: string;
  readonly revision: string;
  readonly commit: string;
  readonly snapshot: NoteSnapshot;
}

export interface NoteServiceOptions {
  readonly mapService: MapService;
  readonly gitService: GitStateService;
  readonly store: NoteStore;
  readonly assets: NoteAssets;
  readonly dirKey: string;
  readonly mapDir: string;
  readonly scope: NoteScope;
  readonly canWrite: boolean;
  readonly now?: () => Date;
  readonly createNodeId?: () => string;
  readonly createNoteUid?: () => string;
}

const NOTE_BODY_MAX_BYTES = 20 * 1024 * 1024;
const LOCK_WAIT_MS = 10_000;

/** Note business rules for one immutable request scope. */
export class NoteService {
  private readonly now: () => Date;
  private readonly createNodeId: () => string;
  private readonly createNoteUid: () => string;
  private readonly notePublish: NotePublish;
  private readonly noteRecovery: NoteRecovery;
  private readonly noteHistory: NoteHistoryService;
  private readonly proposals: NoteProposalStore;

  constructor(private readonly options: NoteServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.createNodeId = options.createNodeId ?? randomNoteNodeId;
    this.createNoteUid = options.createNoteUid ?? randomUUID;
    this.notePublish = new NotePublish(options.store, options.assets);
    this.noteRecovery = new NoteRecovery(options.store, options.assets);
    this.proposals = new NoteProposalStore(options.mapDir, {
      userId: options.scope.userId,
      mapId: options.scope.mapId,
    });
    this.noteHistory = new NoteHistoryService({
      mapDir: options.mapDir,
      dirKey: options.dirKey,
      scope: options.scope,
      mapService: options.mapService,
      gitService: options.gitService,
      store: options.store,
      assets: options.assets,
    });
  }

  async createNote(input: NoteCreateRequest): Promise<NoteCreateResult> {
    const request = NoteCreateRequestSchema.parse(input);
    const label = request.label.trim();
    const payloadHash = computeNoteRequestHash(["create", this.options.scope.userId, this.options.scope.mapId, request.parentId, label]);
    return this.withMapLock(async () => {
      this.assertWritable(request.requestId);
      const previous = await this.readExistingOperation(request.requestId, payloadHash);
      if (previous) {
        if (previous.kind !== "create") throw this.error("REQUEST_REUSED", "requestId 已用于其他操作", 409, request.requestId);
        if (previous.status === "pending") return this.recoverCreate(previous);
        if (previous.kind !== "create" || !previous.snapshot) {
          throw this.error("NOTE_RECOVERY_REQUIRED", "笔记创建结果需要恢复核对", 503, request.requestId);
        }
        return createResult(previous.snapshot);
      }

      const map = await this.readMapForCreate(request.requestId);
      const parent = request.parentId === "root" ? null : map.nodes[request.parentId];
      if (request.parentId !== "root" && !parent) {
        throw this.error("NOTE_NOT_FOUND", "父节点不存在", 404, request.requestId);
      }
      if (parent && isLinkNode(parent)) {
        throw this.error("INVALID_NOTE", "不能在软链接节点下创建笔记", 400, request.requestId);
      }
      const children = parent ? parent.children : map.children.map((child) => child.id);
      const duplicate = children
        .map((id) => map.nodes[id])
        .find((node) => node && normalizeLabel(node.label) === normalizeLabel(label));
      if (duplicate) {
        throw this.error("DUPLICATE_LABEL", "同级已有同名节点，请确认建议名称后重试", 409, request.requestId, {
          suggestedLabel: suggestedLabel(label, children.map((id) => map.nodes[id]?.label ?? "")),
        });
      }

      const nodeId = await this.allocateNodeId(map.nodes);
      const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId, noteUid: this.createNoteUid() });
      const pending: StoredNoteOperation = {
        requestId: request.requestId,
        payloadHash,
        kind: "create",
        status: "pending",
        target,
        createdAt: this.now().toISOString(),
      };
      await this.options.store.writeOperation(pending);
      let creationAttempted = false;
      let bodyWritten = false;
      try {
        await this.prepareGitIgnoreBestEffort();
        const node: Omit<Partial<KnowledgeNode>, "link_target"> & {
          id: string;
          label: string;
          node_type: "page:note";
          note_uid: string;
        } = {
          id: target.nodeId,
          label,
          ...(request.parentId === "root" ? {} : { parent: request.parentId }),
          children: [],
          node_type: "page:note",
          note_uid: target.noteUid,
          html_files: [],
          primary_html_file: null,
        };
        creationAttempted = true;
        await this.options.mapService.addNoteNode(this.options.dirKey, request.parentId, node);
        await this.options.store.writeBody(target, "");
        bodyWritten = true;
        this.options.mapService.bumpRevision(this.options.dirKey);
        const snapshot = await this.makeSnapshot(target, label, "", [], null);
        await this.options.store.writeOperation({ ...pending, status: "applied", changed: true, snapshot });
        return createResult(snapshot);
      } catch (err) {
        if (creationAttempted && !bodyWritten) {
          const rolledBack = await this.rollbackPartialCreate(target);
          if (rolledBack) {
            await this.options.store.removeOperation(request.requestId).catch((cleanupError: unknown) => {
              logWarn("note-service: failed to remove operation record after rolling back note creation", {
                userId: this.options.scope.userId,
                mapId: this.options.scope.mapId,
                requestId: request.requestId,
                failure: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
              });
            });
          }
        }
        throw err;
      }
    });
  }

  async readNote(nodeId: string, expectedNoteUid?: string): Promise<NoteSnapshot> {
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400);
    return this.withReadAccess(async () => {
      const { target, note, sourceId } = await this.resolveNoteTarget(nodeId, expectedNoteUid);
      const body = await this.readBody(target);
      return this.makeSnapshot(target, note.label, body.markdown, body.assets, sourceId, body.savedAt);
    });
  }

  /** Resolve a note or soft link to its stable note target and identity. */
  private async resolveNoteTarget(
    nodeId: string,
    expectedNoteUid?: string,
  ): Promise<{ readonly target: NoteTarget; readonly note: KnowledgeNode; readonly sourceId: string | null }> {
    const requested = await this.readNode(nodeId);
    let sourceId: string | null = null;
    let note = requested;
    if (isLinkNode(requested)) {
      sourceId = requested.id;
      const targetId = requested.link_target;
      if (typeof targetId !== "string" || !isValidNodeId(targetId)) {
        throw this.error("NOTE_NOT_FOUND", "笔记引用目标无效", 404);
      }
      note = await this.readNode(targetId);
      if (isLinkNode(note)) throw this.error("NOTE_NOT_FOUND", "不支持引用另一个软链接", 404);
    }
    if (note.node_type !== "page:note" || typeof note.note_uid !== "string") {
      throw this.error("NOTE_NOT_FOUND", "目标不是 Markdown 笔记节点", 404);
    }
    if (expectedNoteUid && expectedNoteUid !== note.note_uid) {
      throw this.error("NOTE_IDENTITY_CHANGED", "笔记身份已变化，请重新打开目标", 409);
    }
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId: note.id, noteUid: note.note_uid });
    return { target, note, sourceId };
  }

  async stageImage(nodeId: string, input: NoteImageStageRequest): Promise<NoteImageStageResult> {
    const request = NoteImageStageRequestSchema.parse(input);
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400, request.requestId);
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId, noteUid: request.noteUid });
    return this.withMapLock(async () => {
      this.assertWritable(request.requestId);
      await this.requireWritableNote(target, request.requestId);
      try {
        return await this.options.assets.stage(target, request);
      } catch (error) {
        this.throwAssetError(error, request.requestId);
      }
    });
  }

  async cancelImage(nodeId: string, input: NoteImageCancelRequest, uploadId: string): Promise<void> {
    const request = NoteImageCancelRequestSchema.parse(input);
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400, request.requestId);
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId, noteUid: request.noteUid });
    const payloadHash = computeNoteRequestHash(["cancel-image", target.userId, target.mapId, target.nodeId, target.noteUid, uploadId]);
    return this.withMapLock(async () => {
      this.assertWritable(request.requestId);
      await this.requireWritableNote(target, request.requestId);
      const previous = await this.readExistingOperation(request.requestId, payloadHash);
      if (previous) {
        if (previous.kind !== "cancel") throw this.error("REQUEST_REUSED", "requestId 已用于其他操作", 409, request.requestId);
        if (previous.status === "pending") await this.recoverCancel(previous);
        return;
      }
      const pending: StoredNoteOperation = {
        requestId: request.requestId, payloadHash, kind: "cancel", status: "pending", target, uploadId,
        createdAt: this.now().toISOString(),
      };
      await this.options.store.writeOperation(pending);
      await this.recoverCancel(pending);
    });
  }

  async readAsset(nodeId: string, noteUid: string, fileName: string): Promise<NoteImageBytes> {
    const snapshot = await this.readNote(nodeId, noteUid);
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId: snapshot.nodeId, noteUid: snapshot.noteUid });
    try {
      return await this.options.assets.readReferencedAsset(target, snapshot.markdown, fileName);
    } catch (error) {
      this.throwAssetError(error);
    }
  }
  async readRevision(nodeId: string, noteUid: string): Promise<NoteRevision> {
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400);
    return this.withReadAccess(async () => {
      const { target } = await this.resolveNoteTarget(nodeId, noteUid);
      const body = await this.readBody(target);
      return {
        nodeId: target.nodeId,
        noteUid: target.noteUid,
        revision: await this.revision(target, body.markdown, body.assets),
        changedAt: body.savedAt,
        // Heartbeat only needs the content revision. Git log / scheduler state
        // is intentionally omitted so a 5s poll stays cheap and side-effect free.
        history: { available: false, lastCommit: null, pending: false },
      };
    });
  }

  async listHistory(nodeId: string, noteUid: string, cursor: string | null = null): Promise<NoteHistoryPage> {
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400);
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId, noteUid });
    return this.withReadAccess(async () => {
      await this.requireWritableNote(target, "");
      try {
        // History is the lazy entry point that reconciles the auto-commit
        // schedule with the manuscript on disk (plain note reads stay git-free).
        const body = await this.readBody(target);
        await this.noteHistory.reconcileSchedule(target, body.markdown, body.assets);
      } catch (error) {
        // Listing history still works when the manuscript cannot be read (for
        // example while recovering it); reconciliation is best effort.
        logWarn("note-service: history schedule reconciliation skipped", {
          nodeId: target.nodeId,
          noteUid: target.noteUid,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        return await this.noteHistory.listHistory(target, cursor);
      } catch (error) {
        this.throwHistoryError(error);
      }
    });
  }

  async readHistoryDetail(nodeId: string, noteUid: string, commit: string): Promise<NoteHistoryDetail> {
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400);
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId, noteUid });
    return this.withReadAccess(async () => {
      await this.requireWritableNote(target, "");
      try {
        return await this.noteHistory.readDetail(target, commit);
      } catch (error) {
        this.throwHistoryError(error);
      }
    });
  }

  async readHistoryAsset(
    nodeId: string,
    noteUid: string,
    commit: string,
    fileName: string,
  ): Promise<NoteImageBytes> {
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400);
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId, noteUid });
    return this.withReadAccess(async () => {
      await this.requireWritableNote(target, "");
      try {
        return await this.noteHistory.readHistoricalAsset(target, commit, fileName);
      } catch (error) {
        this.throwHistoryError(error);
      }
    });
  }

  async restoreNote(
    nodeId: string,
    input: NoteRestoreRequest,
  ): Promise<NoteRestorePreview | NoteRestoreResult> {
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400);
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId, noteUid: input.noteUid });
    if ("previewToken" in input) {
      const request = NoteRestoreApplyRequestSchema.parse(input);
      return this.withMapLock(() => this.applyRestore(target, request));
    }
    const request = NoteRestorePreviewRequestSchema.parse(input);
    return this.withReadAccess(() => this.previewRestore(target, request));
  }

  async saveVersion(nodeId: string, input: NoteSaveVersionRequest): Promise<NoteSaveVersionResult> {
    const request = NoteSaveVersionRequestSchema.parse(input);
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400, request.requestId);
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId, noteUid: request.noteUid });
    return this.withMapLock(async () => {
      this.assertWritable(request.requestId);
      await this.requireWritableNote(target, request.requestId);
      const body = await this.readBody(target, request.requestId);
      const currentRevision = await this.revision(target, body.markdown, body.assets);
      if (currentRevision !== request.baseRevision) {
        throw this.error("NOTE_CONFLICT", "笔记已有新内容，请重新载入后保存版本", 409, request.requestId, { currentRevision });
      }
      try {
        return await this.noteHistory.saveManualVersion(
          target,
          request.requestId,
          request.message,
          body.markdown,
          body.assets,
        );
      } catch (error) {
        this.throwHistoryError(error, request.requestId);
      }
    });
  }

  async saveNote(nodeId: string, input: NoteSaveRequest): Promise<NoteSaveResult> {
    const request = NoteSaveRequestSchema.parse(input);
    const markdown = normalizeNoteMarkdown(request.markdown);
    if (Buffer.byteLength(markdown, "utf8") > NOTE_BODY_MAX_BYTES) {
      throw this.error("TOO_LARGE", "笔记正文超过 20 MiB，请保留草稿并下载后再拆分", 413, request.requestId);
    }
    if (!isValidNodeId(nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400, request.requestId);
    const target = NoteTargetSchema.parse({ ...this.options.scope, nodeId, noteUid: request.noteUid });
    const payloadHash = computeNoteRequestHash([
      "save", target.userId, target.mapId, target.nodeId, target.noteUid,
      request.baseRevision,
      markdown,
      [...request.uploadIds].sort(),
      [...request.retainedMissingPaths].sort(),
    ]);

    return this.withMapLock(async () => {
      this.assertWritable(request.requestId);
      const previous = await this.readExistingOperation(request.requestId, payloadHash);
      if (previous) {
        if (previous.kind !== "save") throw this.error("REQUEST_REUSED", "requestId 已用于其他操作", 409, request.requestId);
        if (previous.status === "pending") return this.recoverSave(previous);
        if (!previous.snapshot) throw this.error("NOTE_RECOVERY_REQUIRED", "保存回执缺失，需要只读恢复", 503, request.requestId);
        return { requestId: request.requestId, changed: previous.changed === true, snapshot: previous.snapshot };
      }
      const note = await this.requireWritableNote(target, request.requestId);
      const body = await this.readBody(target, request.requestId);
      const currentRevision = await this.revision(target, body.markdown, body.assets);
      if (currentRevision !== request.baseRevision) {
        throw this.error("NOTE_CONFLICT", "这篇笔记已有更新，请比较两份内容", 409, request.requestId, { currentRevision });
      }
      if (body.markdown === markdown) {
        const snapshot = await this.makeSnapshot(target, note.label, body.markdown, body.assets, null, body.savedAt);
        const operation: StoredNoteOperation = {
          requestId: request.requestId, payloadHash, kind: "save", status: "unchanged", target,
          baseRevision: request.baseRevision, changed: false, snapshot, createdAt: this.now().toISOString(),
        };
        await this.options.store.writeOperation(operation);
        return { requestId: request.requestId, changed: false, snapshot };
      }

      const pending: StoredNoteOperation = {
        requestId: request.requestId, payloadHash, kind: "save", status: "pending", target,
        baseRevision: request.baseRevision,
        desiredMarkdown: markdown,
        uploadIds: request.uploadIds,
        retainedMissingPaths: request.retainedMissingPaths,
        createdAt: this.now().toISOString(),
      };
      await this.options.store.writeOperation(pending);
      let transaction: StoredNoteTransaction;
      try {
        transaction = await this.notePublish.prepare({
          requestId: request.requestId,
          target,
          baseRevision: request.baseRevision,
          beforeMarkdown: body.markdown,
          desiredMarkdown: markdown,
          uploadIds: request.uploadIds,
          retainedMissingPaths: request.retainedMissingPaths,
          createdAt: pending.createdAt,
        });
      } catch (error) {
        await this.markOperationFailed(pending, errorCodeFor(error));
        this.throwAssetError(error, request.requestId);
        throw error;
      }

      try {
        await this.notePublish.publish(
          transaction,
          markdown,
          request.retainedMissingPaths,
          () => this.options.store.writeBody(target, markdown),
        );
        const result = await this.completeSave(pending);
        await this.notePublish.finish(request.requestId);
        return result;
      } catch (error) {
        const recovered = await this.reconcileTransaction(transaction);
        if (recovered) return recovered;
        this.throwAssetError(error, request.requestId);
        throw error;
      }
    });
  }
  async getOperation(requestId: string): Promise<NoteOperation> {
    const operation = await this.readOperation(requestId);
    if (!operation) return { requestId, status: "unknown" };
    return {
      requestId,
      status: operation.status,
      target: operation.target,
      revision: operation.snapshot?.revision ?? null,
      commit: operation.commit ?? null,
      errorCode: operation.errorCode ?? null,
    };
  }

  /**
   * Directly apply an AI edit to an existing note and immediately create a Git
   * version (source "ai"). Used by agent edit tools and summary-to-note; no
   * proposal card / manual confirmation is involved.
   */
  async applyAiEdit(input: {
    readonly requestId: string;
    readonly nodeId: string;
    readonly noteUid: string;
    readonly baseRevision: string;
    readonly proposedMarkdown: string;
    readonly summary?: string;
    readonly commitSummary?: string;
  }): Promise<NoteAiEditResult> {
    return this.withMapLock(async () => {
      const proposal = await this.createChangeProposal({
        nodeId: input.nodeId,
        noteUid: input.noteUid,
        baseRevision: input.baseRevision,
        proposedMarkdown: input.proposedMarkdown,
        ...(input.summary ? { summary: input.summary } : {}),
        initialStatus: "ready",
      });
      try {
        const result = await this.applyProposalLocked(
          proposal.proposalId,
          {
            requestId: input.requestId,
            noteUid: input.noteUid,
            baseRevision: input.baseRevision,
          },
          input.commitSummary ? { commitSummary: input.commitSummary } : undefined,
        );
        if (result.status !== "applied" && result.status !== "unchanged") {
          throw this.error("NOTE_CONFLICT", "笔记内容已变化，请重新读取后再修改", 409, input.requestId, {
            currentRevision: result.currentRevision,
          });
        }
        const snapshot = await this.readNote(input.nodeId, input.noteUid);
        return {
          revision: result.revision,
          commit: result.commit ?? "",
          beforeCommit: result.status === "applied" ? result.beforeCommit : null,
          changeCount: result.changeCount,
          snapshot,
        };
      } finally {
        await this.proposals.remove(proposal.proposalId).catch((error: unknown) => {
          logWarn("note-service: failed to clean up ephemeral AI edit proposal", {
            userId: this.options.scope.userId,
            mapId: this.options.scope.mapId,
            requestId: input.requestId,
            proposalId: proposal.proposalId,
            failure: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });
  }

  /**
   * Directly create a Markdown note from an AI request and commit its first Git
   * version (source "ai").
   */
  async applyAiCreate(input: {
    readonly requestId: string;
    readonly parentId: string;
    readonly title: string;
    readonly markdown: string;
    readonly summary?: string;
    readonly source?: NoteProposalSource;
    readonly chatImages?: readonly { readonly image: ChatImage; readonly alt?: string }[];
  }): Promise<NoteAiCreateResult> {
    return this.withMapLock(async () => {
      // Ensure an existing repository before writing the new note so the
      // first commit records the AI-authored version (not an initial-import
      // snapshot that happens to include this note's files).
      await this.prepareGitIgnoreBestEffort();
      const proposal = await this.createNewNoteProposal({
        parentId: input.parentId,
        title: input.title,
        markdown: input.markdown,
        requestId: input.requestId,
        ...(input.summary ? { summary: input.summary } : {}),
        ...(input.source ? { source: input.source } : {}),
        ...(input.chatImages ? { chatImages: input.chatImages } : {}),
        initialStatus: "ready",
      });
      try {
        const result = await this.applyProposalLocked(proposal.proposalId, {
          requestId: input.requestId,
        });
        if ((result.status !== "applied" && result.status !== "unchanged") || !result.nodeId || !result.noteUid || !result.commit) {
          throw this.error("NOTE_RECOVERY_REQUIRED", "AI 新建笔记未能确认结果，请核对地图", 503, input.requestId);
        }
        const snapshot = await this.readNote(result.nodeId, result.noteUid);
        return {
          nodeId: result.nodeId,
          noteUid: result.noteUid,
          label: snapshot.label,
          revision: result.revision,
          commit: result.commit,
          snapshot,
        };
      } finally {
        await this.proposals.remove(proposal.proposalId).catch((error: unknown) => {
          logWarn("note-service: failed to clean up ephemeral AI create proposal", {
            userId: this.options.scope.userId,
            mapId: this.options.scope.mapId,
            requestId: input.requestId,
            proposalId: proposal.proposalId,
            failure: error instanceof Error ? error.message : String(error),
          });
        });
      }
    });
  }

  /**
   * Create a runtime-only AI proposal. Does not take the map write lock: the
   * chat turn already holds it while the proposal tool runs. The note is read
   * as of the caller's revision and no note file is written here.
   */
  async createChangeProposal(input: {
    readonly nodeId: string;
    readonly noteUid: string;
    readonly baseRevision: string;
    readonly proposedMarkdown: string;
    readonly summary?: string;
    readonly source?: NoteProposalSource;
    /** Internal: from-answer proposals can be born ready in one write. */
    readonly initialStatus?: "pending" | "ready";
  }): Promise<NoteProposal> {
    return this.withMapLock(async () => {
    if (!isValidNodeId(input.nodeId)) throw this.error("INVALID_NOTE", "节点 ID 无效", 400);
    if (!this.options.canWrite) throw this.error("NOTE_READ_ONLY", "当前地图为只读状态，不能生成原地修改建议", 403);
    const proposedMarkdown = normalizeNoteMarkdown(input.proposedMarkdown);
    if (Buffer.byteLength(proposedMarkdown, "utf8") > NOTE_BODY_MAX_BYTES) {
      throw this.error("TOO_LARGE", "笔记正文超过 20 MiB，不能生成修改建议", 413);
    }
    const snapshot = await this.readNote(input.nodeId, input.noteUid);
    if (snapshot.linkSourceId) {
      throw this.error("NOTE_READ_ONLY", "引用只读，不能生成原地修改建议", 409);
    }
    if (snapshot.revision !== input.baseRevision) {
      throw this.error("NOTE_CONFLICT", "笔记内容已变化，请重新读取后再生成建议", 409, undefined, {
        currentRevision: snapshot.revision,
      });
    }
    if (proposedMarkdown === snapshot.markdown) {
      throw this.error("INVALID_NOTE", "建议内容与当前稿相同，无需应用", 400);
    }
    const target = NoteTargetSchema.parse({
      ...this.options.scope,
      nodeId: snapshot.nodeId,
      noteUid: snapshot.noteUid,
    });
    await this.assertProposalAssets(target, snapshot.assets, proposedMarkdown).catch((error: unknown) => {
      this.throwAssetError(error);
    });
    const changeCount = countNoteMarkdownChanges(snapshot.markdown, proposedMarkdown);
    if (changeCount === 0) {
      throw this.error("INVALID_NOTE", "建议内容与当前稿相同，无需应用", 400);
    }
    const now = this.now().toISOString();
    const record: StoredNoteProposal = {
      proposalId: randomUUID(),
      kind: "change",
      status: input.initialStatus ?? "pending",
      scope: { userId: this.options.scope.userId, mapId: this.options.scope.mapId },
      target,
      baseRevision: snapshot.revision,
      baseMarkdown: snapshot.markdown,
      proposedMarkdown,
      changeCount,
      summary: input.summary?.trim() || "AI 修改",
      ...(input.source ? { source: input.source } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await this.writeProposal(record);
    return mapProposal(record);
    }, false);
  }

  async createNewNoteProposal(input: {
    readonly parentId: string;
    readonly title: string;
    readonly markdown: string;
    readonly requestId: string;
    readonly summary?: string;
    readonly source?: NoteProposalSource;
    readonly chatImages?: readonly { readonly image: ChatImage; readonly alt?: string }[];
    readonly initialStatus?: "pending" | "ready";
  }): Promise<NoteProposal> {
    return this.withMapLock(async () => {
    if (!this.options.canWrite) {
      throw this.error("NOTE_READ_ONLY", "当前地图为只读状态，不能生成新建建议", 403, input.requestId);
    }
    const title = input.title.trim();
    if (!title || title.length > 160) {
      throw this.error("INVALID_NOTE", "笔记标题必须为 1-160 个字符", 400, input.requestId);
    }
    let proposedMarkdown = normalizeNoteMarkdown(input.markdown);
    const attachments: Array<{
      imageId: string;
      path: string;
      mediaType: ChatImage["mediaType"];
      sha256: string;
      byteLength: number;
      alt?: string;
    }> = [];
    if (input.chatImages && input.chatImages.length > 0) {
      const seen = new Set<string>();
      const imageLines: string[] = [];
      for (const [index, entry] of input.chatImages.entries()) {
        if (seen.has(entry.image.id)) continue;
        seen.add(entry.image.id);
        const sourcePath = path.join(
          this.options.mapDir,
          "attachments",
          `${entry.image.id}.${CHAT_ATTACHMENT_EXT[entry.image.mediaType]}`,
        );
        let bytes: Buffer;
        try {
          bytes = await fse.readFile(sourcePath);
        } catch {
          throw this.error("NOTE_ASSET_MISSING", "聊天图片已不存在，不能用它生成新建建议", 409, input.requestId);
        }
        if (bytes.byteLength !== entry.image.bytes || noteImageMediaType(bytes) !== entry.image.mediaType) {
          throw this.error("IMAGE_UNSUPPORTED", "聊天图片字节与元信息不一致，不能写入新建建议", 400, input.requestId);
        }
        const sha256 = sha256Hex(bytes);
        const assetPath = noteManagedAssetPath(sha256, entry.image.mediaType);
        const alt = sanitizeMarkdownImageAlt(entry.alt ?? entry.image.name ?? `chat-image-${index + 1}`);
        attachments.push({
          imageId: entry.image.id,
          path: assetPath,
          mediaType: entry.image.mediaType,
          sha256,
          byteLength: bytes.byteLength,
          ...(alt ? { alt } : {}),
        });
        imageLines.push(`![${alt}](${assetPath})`);
      }
      if (imageLines.length > 0) {
        proposedMarkdown = `${proposedMarkdown.trimEnd()}\n\n${imageLines.join("\n")}\n`;
      }
    }
    if (Buffer.byteLength(proposedMarkdown, "utf8") > NOTE_BODY_MAX_BYTES) {
      throw this.error("TOO_LARGE", "笔记正文超过 20 MiB，不能生成新建建议", 413, input.requestId);
    }
    if (proposedMarkdown.trim().length === 0) {
      throw this.error("INVALID_NOTE", "新建建议需要非空正文", 400, input.requestId);
    }
    const map = await this.readMapForCreate(input.requestId);
    const parent = input.parentId === "root" ? null : map.nodes[input.parentId];
    if (input.parentId !== "root" && !parent) {
      throw this.error("NOTE_NOT_FOUND", "父节点不存在", 404, input.requestId);
    }
    if (parent && isLinkNode(parent)) {
      throw this.error("INVALID_NOTE", "不能在软链接节点下创建笔记", 400, input.requestId);
    }
    const children = parent ? parent.children : map.children.map((child) => child.id);
    const duplicate = children
      .map((id) => map.nodes[id])
      .find((node) => node && normalizeLabel(node.label) === normalizeLabel(title));
    if (duplicate) {
      throw this.error("DUPLICATE_LABEL", "同级已有同名节点，请确认建议名称后重试", 409, input.requestId, {
        suggestedLabel: suggestedLabel(title, children.map((id) => map.nodes[id]?.label ?? "")),
      });
    }
    const now = this.now().toISOString();
    const record: StoredNoteProposal = {
      proposalId: randomUUID(),
      kind: "create",
      status: input.initialStatus ?? "pending",
      scope: { userId: this.options.scope.userId, mapId: this.options.scope.mapId },
      baseRevision: null,
      baseMarkdown: "",
      proposedMarkdown,
      title,
      parentId: input.parentId,
      parentLabel: input.parentId === "root" ? map.label : parent?.label ?? input.parentId,
      changeCount: 1,
      summary: input.summary?.trim() || "AI 新建笔记",
      ...(input.source ? { source: input.source } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await this.writeProposal(record);
    return mapProposal(record);
    }, false);
  }

  async getProposal(proposalId: string): Promise<NoteProposal> {
    return mapProposal(await this.readProposal(proposalId));
  }

  /** Mark a pending proposal ready (serialized with dismiss/apply/other writers). */
  async markProposalReady(proposalId: string): Promise<NoteProposal> {
    return this.withMapLock(async () => {
      const proposal = await this.readProposal(proposalId);
      if (proposal.status !== "pending") return mapProposal(proposal);
      const updated: StoredNoteProposal = {
        ...proposal,
        status: "ready",
        updatedAt: this.now().toISOString(),
      };
      await this.writeProposal(updated);
      return mapProposal(updated);
    }, false);
  }

  async dismissProposal(proposalId: string): Promise<NoteProposal> {
    return this.withMapLock(async () => {
      const proposal = await this.readProposal(proposalId);
      if (proposal.status === "applying") {
        throw this.error("NOTE_CONFLICT", "建议正在应用，请先查询结果", 409);
      }
      if (proposal.status === "applied" || proposal.status === "unchanged" || proposal.status === "dismissed" || proposal.status === "invalid") {
        return mapProposal(proposal);
      }
      const updated: StoredNoteProposal = {
        ...proposal,
        status: "dismissed",
        updatedAt: this.now().toISOString(),
      };
      await this.writeProposal(updated);
      return mapProposal(updated);
    }, false);
  }

  async applyProposal(
    proposalId: string,
    input: NoteProposalApplyRequest,
  ): Promise<NoteProposalApplyResult> {
    const request = NoteProposalApplyRequestSchema.parse(input);
    return this.withMapLock(() => this.applyProposalLocked(proposalId, request));
  }

  private async applyProposalLocked(
    proposalId: string,
    request: NoteProposalApplyRequest,
    options?: { readonly commitSummary?: string },
  ): Promise<NoteProposalApplyResult> {
    this.assertWritable(request.requestId);
    const proposal = await this.readProposal(proposalId);
    if (proposal.kind === "create") {
      return this.applyCreateProposalLocked(proposal, request);
    }
    if (!proposal.target) {
      throw this.error("INVALID_NOTE", "只支持应用针对已有笔记的修改建议", 400, request.requestId);
    }
    if (!request.noteUid || !request.baseRevision) {
      throw this.error("INVALID_NOTE", "已有笔记建议必须提供 noteUid 和 baseRevision", 400, request.requestId);
    }
    if (proposal.target.noteUid !== request.noteUid) {
      throw this.error("NOTE_IDENTITY_CHANGED", "笔记身份已变化，不能应用旧建议", 409, request.requestId);
    }
    const payloadHash = proposalApplyPayloadHash({ ...this.options.scope, proposalId, request });
    const previous = await this.readExistingOperation(request.requestId, payloadHash);
    if (previous) {
      if (previous.kind !== "proposal") {
        throw this.error("REQUEST_REUSED", "requestId 已用于其他操作", 409, request.requestId);
      }
      if (previous.status === "pending") return this.recoverProposalApply(previous);
      if (previous.status === "failed") {
        await this.options.store.removeOperation(request.requestId);
      } else {
        return this.proposalResultFromOperation(proposal, previous, true);
      }
    }
    if (proposal.status === "dismissed" || proposal.status === "invalid") {
      throw this.error("NOTE_CONFLICT", "建议已失效或已放弃，不能再次应用", 409, request.requestId);
    }
    if (proposal.status === "pending") {
      throw this.error("NOTE_CONFLICT", "建议尚未就绪，请等待本轮聊天完成", 409, request.requestId);
    }
    if ((proposal.status === "applied" || proposal.status === "unchanged") && proposal.result) {
      return this.proposalResultFromResult(proposal, request.requestId, proposal.result, true);
    }

    let target = proposal.target;
    let snapshot: NoteSnapshot;
    try {
      snapshot = await this.readNote(target.nodeId, target.noteUid);
    } catch (error) {
      if (error instanceof NoteServiceError && error.code === "NOTE_NOT_FOUND") {
        const relocated = await this.findNoteNodeByUid(target.noteUid);
        if (!relocated) {
          const invalid: StoredNoteProposal = { ...proposal, status: "invalid", updatedAt: this.now().toISOString() };
          await this.writeProposal(invalid);
          throw error;
        }
        target = NoteTargetSchema.parse({ ...this.options.scope, nodeId: relocated.id, noteUid: target.noteUid });
        snapshot = await this.readNote(target.nodeId, target.noteUid);
      } else {
        throw error;
      }
    }
    if (snapshot.linkSourceId) {
      throw this.error("NOTE_READ_ONLY", "引用只读，不能应用修改", 409, request.requestId);
    }
    target = NoteTargetSchema.parse({
      ...this.options.scope,
      nodeId: snapshot.nodeId,
      noteUid: snapshot.noteUid,
    });
    const note = await this.requireWritableNote(target, request.requestId);
    const body = await this.readBody(target, request.requestId);
    const currentRevision = await this.revision(target, body.markdown, body.assets);
    if (currentRevision !== request.baseRevision) {
      throw this.error("PREVIEW_STALE", "笔记在预览后已有更新，请重新预览", 409, request.requestId, {
        currentRevision,
      });
    }

    const preview = mergeNoteMarkdown({
      base: proposal.baseMarkdown,
      current: body.markdown,
      proposed: proposal.proposedMarkdown,
    });
    let conflicts: readonly NoteMergeConflict[] = preview.status === "needs_review" ? preview.conflicts : [];
    if (conflicts.length > 0) {
      const previewToken = await this.proposalPreviewToken(target, proposal, currentRevision, conflicts);
      if (!request.resolutions || !request.previewToken) {
        await this.persistProposalReview(proposal, conflicts, previewToken, currentRevision);
        return {
          status: "needs_review",
          proposalId: proposal.proposalId,
          currentRevision,
          previewToken,
          conflicts: conflicts.map((conflict) => ({ ...conflict })),
        };
      }
      if (request.previewToken !== previewToken) {
        throw this.error("PREVIEW_STALE", "确认令牌已失效，请重新比较", 409, request.requestId, {
          currentRevision,
        });
      }
    }
    const merged = conflicts.length > 0
      ? mergeNoteMarkdown({
        base: proposal.baseMarkdown,
        current: body.markdown,
        proposed: proposal.proposedMarkdown,
        resolutions: request.resolutions,
      })
      : preview;
    if (merged.status !== "clean") {
      const remaining = merged.conflicts;
      const previewToken = await this.proposalPreviewToken(target, proposal, currentRevision, remaining);
      await this.persistProposalReview(proposal, remaining, previewToken, currentRevision);
      return {
        status: "needs_review",
        proposalId: proposal.proposalId,
        currentRevision,
        previewToken,
        conflicts: remaining.map((conflict) => ({ ...conflict })),
      };
    }
    const finalMarkdown = normalizeNoteMarkdown(merged.markdown);
    if (finalMarkdown === body.markdown) {
      const snapshotNow = await this.makeSnapshot(target, note.label, body.markdown, body.assets, null, body.savedAt);
      const operation: StoredNoteOperation = {
        requestId: request.requestId,
        payloadHash,
        kind: "proposal",
        status: "unchanged",
        target,
        proposalId: proposal.proposalId,
        baseRevision: request.baseRevision,
        desiredMarkdown: finalMarkdown,
        changed: false,
        snapshot: snapshotNow,
        createdAt: this.now().toISOString(),
      };
      await this.options.store.writeOperation(operation);
      await this.writeProposal({
        ...proposal,
        status: "unchanged",
        result: { revision: snapshotNow.revision, commit: null, beforeCommit: null },
        conflicts: undefined,
        previewToken: undefined,
        previewRevision: undefined,
        errorCode: undefined,
        updatedAt: this.now().toISOString(),
      });
      return {
        status: "unchanged",
        proposalId: proposal.proposalId,
        requestId: request.requestId,
        revision: snapshotNow.revision,
        commit: null,
        changeCount: proposal.changeCount,
        existing: false,
      };
    }
    try {
      await this.assertProposalAssets(target, body.assets, finalMarkdown);
    } catch (error) {
      await this.writeProposal({
        ...proposal,
        status: "blocked",
        errorCode: error instanceof NoteAssetsError ? errorCodeFor(error) : "IMAGE_UNSUPPORTED",
        updatedAt: this.now().toISOString(),
      });
      this.throwAssetError(error, request.requestId);
    }
    if (!(await this.options.gitService.isGitAvailable())) {
      await this.writeProposal({
        ...proposal,
        status: "blocked",
        errorCode: "HISTORY_UNAVAILABLE",
        updatedAt: this.now().toISOString(),
      });
      throw this.error("HISTORY_UNAVAILABLE", "Git 版本历史暂不可用，AI 建议未写入", 503, request.requestId);
    }

    const now = this.now().toISOString();
    const pending: StoredNoteOperation = {
      requestId: request.requestId,
      payloadHash,
      kind: "proposal",
      status: "pending",
      target,
      proposalId: proposal.proposalId,
      baseRevision: request.baseRevision,
      desiredMarkdown: finalMarkdown,
      createdAt: now,
    };
    await this.options.store.writeOperation(pending);
    const transaction: StoredNoteTransaction = {
      requestId: request.requestId,
      kind: "proposal",
      state: "prepared",
      target,
      beforeSha256: computeNoteMarkdownHash(body.markdown),
      desiredSha256: computeNoteMarkdownHash(finalMarkdown),
      baseRevision: request.baseRevision,
      uploadIds: [],
      retainedMissingPaths: [],
      candidateAssetPaths: [],
      createdAt: now,
    };
    try {
      await this.options.store.prepareTransaction(transaction, body.markdown);
    } catch (error) {
      await this.markOperationFailed(pending, "NOTE_RECOVERY_REQUIRED");
      throw error;
    }
    let beforeCommit: string | null = null;
    let createdCommit: string | null = null;
    try {
      await this.writeProposal({ ...proposal, status: "applying", errorCode: undefined, updatedAt: now });
      await this.options.gitService.withRepositoryWriteLock(this.options.dirKey, async (session) => {
        await session.ensureRepo();
        const protection = await this.noteHistory.protectCurrent(
          target,
          body.markdown,
          body.assets,
          "AI 修改前保护当前稿",
          session,
        );
        beforeCommit = protection.commit.fullHash;
        await this.options.store.writeOperation({ ...pending, beforeCommit: beforeCommit ?? undefined });
        await this.options.store.writeBody(target, finalMarkdown);
        await this.options.store.writeTransaction({ ...transaction, state: "published" });
        const finalAssets = await this.options.assets.readAssets(target, finalMarkdown);
        const commit = await this.noteHistory.commitRestore(
          target,
          request.requestId,
          finalMarkdown,
          finalAssets,
          beforeCommit,
          options?.commitSummary ?? `AI 修改 · ${note.label} · ${proposal.changeCount} 处`,
          session,
          "ai",
        );
        createdCommit = commit.fullHash;
      });
      if (!createdCommit) {
        throw this.error("NOTE_RECOVERY_REQUIRED", "AI 修改未形成可确认的 Git 版本", 503, request.requestId);
      }
      const saved = await this.readBody(target, request.requestId);
      const snapshotNow = await this.makeSnapshot(target, note.label, saved.markdown, saved.assets, null, saved.savedAt);
      await this.options.store.writeOperation({
        ...pending,
        status: "applied",
        desiredMarkdown: undefined,
        changed: true,
        snapshot: snapshotNow,
        commit: createdCommit ?? undefined,
        beforeCommit: beforeCommit ?? undefined,
      });
      await this.writeProposal({
        ...proposal,
        target,
        status: "applied",
        result: { revision: snapshotNow.revision, commit: createdCommit, beforeCommit },
        conflicts: undefined,
        previewToken: undefined,
        previewRevision: undefined,
        errorCode: undefined,
        updatedAt: this.now().toISOString(),
      });
      await this.options.store.removeTransaction(request.requestId);
      this.options.mapService.bumpRevision(this.options.dirKey);
      return {
        status: "applied",
        proposalId: proposal.proposalId,
        requestId: request.requestId,
        revision: snapshotNow.revision,
        commit: createdCommit,
        beforeCommit,
        changeCount: proposal.changeCount,
        existing: false,
      };
    } catch (error) {
      const recovered = await this.recoverFailedProposalApply(pending, transaction, proposal, error);
      if (recovered) return recovered;
      throw error;
    }
  }

  private async applyCreateProposalLocked(
    proposal: StoredNoteProposal,
    request: NoteProposalApplyRequest,
  ): Promise<NoteProposalApplyResult> {
    const payloadHash = proposalApplyPayloadHash({
      ...this.options.scope,
      proposalId: proposal.proposalId,
      request,
    });
    const previous = await this.readExistingOperation(request.requestId, payloadHash);
    if (previous) {
      if (previous.kind !== "proposal") {
        throw this.error("REQUEST_REUSED", "requestId 已用于其他操作", 409, request.requestId);
      }
      if (previous.status === "pending") return this.recoverProposalApply(previous);
      if (previous.status === "failed") {
        await this.options.store.removeOperation(request.requestId);
      } else {
        return this.proposalResultFromOperation(proposal, previous, true);
      }
    }
    if (proposal.status === "dismissed" || proposal.status === "invalid") {
      throw this.error("NOTE_CONFLICT", "建议已失效或已放弃，不能再次应用", 409, request.requestId);
    }
    if (proposal.status === "pending") {
      throw this.error("NOTE_CONFLICT", "建议尚未就绪，请等待本轮聊天完成", 409, request.requestId);
    }
    if ((proposal.status === "applied" || proposal.status === "unchanged") && proposal.result) {
      return this.proposalResultFromResult(proposal, request.requestId, proposal.result, true);
    }
    if (proposal.status === "applied" || proposal.status === "unchanged") {
      throw this.error("NOTE_RECOVERY_REQUIRED", "新建建议的结果回执不完整，需要核对", 503, request.requestId);
    }
    if (proposal.status === "applying" || proposal.status === "needs_review") {
      throw this.error("NOTE_CONFLICT", "新建建议当前状态不允许应用", 409, request.requestId);
    }
    const title = proposal.title;
    const parentId = proposal.parentId;
    const storedParentLabel = proposal.parentLabel;
    if (!title || !parentId || !storedParentLabel) {
      throw this.error("INVALID_NOTE", "新建建议缺少标题或父节点", 400, request.requestId);
    }

    const map = await this.readMapForCreate(request.requestId);
    const isRootParent = parentId === "root";
    const parent = isRootParent ? null : map.nodes[parentId];
    if (!isRootParent && !parent) {
      await this.invalidateCreateProposal(proposal, "NOTE_NOT_FOUND");
      throw this.error("NOTE_NOT_FOUND", "父节点已不存在，请重新选择父级并生成建议", 409, request.requestId);
    }
    if (parent && isLinkNode(parent)) {
      await this.invalidateCreateProposal(proposal, "INVALID_NOTE");
      throw this.error("INVALID_NOTE", "父节点已变为软链接，请重新选择父级", 409, request.requestId);
    }
    const parentLabel = isRootParent ? map.label : parent?.label ?? "";
    if (parentLabel !== storedParentLabel) {
      await this.invalidateCreateProposal(proposal, "NOTE_IDENTITY_CHANGED");
      throw this.error("NOTE_IDENTITY_CHANGED", "原父节点身份已变化，请重新选择父级并生成建议", 409, request.requestId);
    }
    const children = parent ? parent.children : map.children.map((child) => child.id);
    const duplicate = children
      .map((id) => map.nodes[id])
      .find((node) => node && normalizeLabel(node.label) === normalizeLabel(title));
    if (duplicate) {
      const suggested = suggestedLabel(title, children.map((id) => map.nodes[id]?.label ?? ""));
      await this.writeProposal({
        ...proposal,
        status: "blocked",
        errorCode: "DUPLICATE_LABEL",
        updatedAt: this.now().toISOString(),
      });
      throw this.error("DUPLICATE_LABEL", "同级已有同名节点，请重新生成建议", 409, request.requestId, {
        suggestedLabel: suggested,
      });
    }
    if (!(await this.options.gitService.isGitAvailable())) {
      await this.writeProposal({
        ...proposal,
        status: "blocked",
        errorCode: "HISTORY_UNAVAILABLE",
        updatedAt: this.now().toISOString(),
      });
      throw this.error("HISTORY_UNAVAILABLE", "Git 版本历史暂不可用，新建建议未写入", 503, request.requestId);
    }

    const nodeId = await this.allocateNodeId(map.nodes);
    const target = NoteTargetSchema.parse({
      ...this.options.scope,
      nodeId,
      noteUid: this.createNoteUid(),
    });
    let preparedAttachments: Array<{ readonly path: string; readonly bytes: Buffer }> = [];
    try {
      if (proposal.attachments && proposal.attachments.length > 0) {
        preparedAttachments = await this.prepareCreateProposalAttachments(
          target,
          proposal.attachments,
          proposal.proposedMarkdown,
        );
      } else {
        await this.assertProposalAssets(target, [], proposal.proposedMarkdown);
      }
    } catch (error) {
      await this.writeProposal({
        ...proposal,
        status: "blocked",
        errorCode: error instanceof NoteAssetsError ? errorCodeFor(error) : "IMAGE_UNSUPPORTED",
        updatedAt: this.now().toISOString(),
      });
      this.throwAssetError(error, request.requestId);
    }

    const pending: StoredNoteOperation = {
      requestId: request.requestId,
      payloadHash,
      kind: "proposal",
      status: "pending",
      target,
      proposalId: proposal.proposalId,
      desiredMarkdown: proposal.proposedMarkdown,
      createdAt: this.now().toISOString(),
    };
    await this.options.store.writeOperation(pending);
    try {
      const node: Omit<Partial<KnowledgeNode>, "link_target"> & {
        id: string;
        label: string;
        node_type: "page:note";
        note_uid: string;
      } = {
        id: target.nodeId,
        label: title,
        ...(isRootParent ? {} : { parent: parentId }),
        children: [],
        node_type: "page:note",
        note_uid: target.noteUid,
        html_files: [],
        primary_html_file: null,
      };
      await this.options.mapService.addNoteNode(this.options.dirKey, parentId, node);
      await this.options.store.writeBody(target, proposal.proposedMarkdown);
      for (const attachment of preparedAttachments) {
        const destination = path.join(
          this.options.mapDir,
          "nodes",
          target.nodeId,
          attachment.path.replace(/^\.\//, ""),
        );
        await fse.ensureDir(path.dirname(destination));
        await fse.writeFile(destination, attachment.bytes);
      }
      const commitAssets = preparedAttachments.length > 0
        ? await this.options.assets.readAssets(target, proposal.proposedMarkdown)
        : [];
      const commit = await this.commitCreatedNote(
        target,
        request.requestId,
        proposal.proposedMarkdown,
        title,
        commitAssets,
      );
      const saved = await this.readBody(target, request.requestId);
      const snapshot = await this.makeSnapshot(target, title, saved.markdown, saved.assets, null, saved.savedAt);
      await this.options.store.writeOperation({
        ...pending,
        status: "applied",
        desiredMarkdown: undefined,
        changed: true,
        snapshot,
        commit: commit.fullHash,
      });
      await this.writeProposal({
        ...proposal,
        target,
        status: "applied",
        result: { revision: snapshot.revision, commit: commit.fullHash, beforeCommit: null },
        errorCode: undefined,
        updatedAt: this.now().toISOString(),
      });
      this.options.mapService.bumpRevision(this.options.dirKey);
      return {
        status: "applied",
        proposalId: proposal.proposalId,
        requestId: request.requestId,
        revision: snapshot.revision,
        commit: commit.fullHash,
        beforeCommit: null,
        changeCount: proposal.changeCount,
        existing: false,
        nodeId: target.nodeId,
        noteUid: target.noteUid,
      };
    } catch (error) {
      return this.recoverProposalApply(pending);
    }
  }

  private async commitCreatedNote(
    target: NoteTarget,
    requestId: string,
    markdown: string,
    title: string,
    assets: readonly NoteAsset[],
  ): Promise<GitCommitInfo> {
    return this.options.gitService.withRepositoryWriteLock(this.options.dirKey, async (session) => {
      await session.ensureRepo();
      return this.noteHistory.commitNewNote(
        target,
        requestId,
        markdown,
        assets,
        `AI 新建 · ${title}`,
        session,
        ["map.json"],
      );
    });
  }

  private async invalidateCreateProposal(
    proposal: StoredNoteProposal,
    errorCode: string,
  ): Promise<void> {
    await this.writeProposal({
      ...proposal,
      status: "invalid",
      errorCode,
      updatedAt: this.now().toISOString(),
    });
  }

  private async persistProposalReview(
    proposal: StoredNoteProposal,
    conflicts: readonly NoteMergeConflict[],
    previewToken: string,
    currentRevision: string,
  ): Promise<void> {
    await this.writeProposal({
      ...proposal,
      status: "needs_review",
      conflicts: conflicts.map((conflict) => ({ ...conflict })),
      previewToken,
      previewRevision: currentRevision,
      errorCode: undefined,
      updatedAt: this.now().toISOString(),
    });
  }

  private proposalResultFromOperation(
    proposal: StoredNoteProposal,
    operation: StoredNoteOperation,
    existing: boolean,
  ): NoteProposalApplyResult {
    if (operation.kind !== "proposal" || !operation.snapshot) {
      throw this.error("NOTE_RECOVERY_REQUIRED", "AI 修改回执缺失，需要核对当前稿", 503, operation.requestId);
    }
    if (operation.status === "unchanged") {
      return {
        status: "unchanged",
        proposalId: proposal.proposalId,
        requestId: operation.requestId,
        revision: operation.snapshot.revision,
        commit: null,
        changeCount: proposal.changeCount,
        existing,
        ...(proposal.kind === "create"
          ? { nodeId: operation.target.nodeId, noteUid: operation.target.noteUid }
          : {}),
      };
    }
    if (operation.status === "applied" && operation.commit) {
      return {
        status: "applied",
        proposalId: proposal.proposalId,
        requestId: operation.requestId,
        revision: operation.snapshot.revision,
        commit: operation.commit,
        beforeCommit: operation.beforeCommit ?? null,
        changeCount: proposal.changeCount,
        existing,
        ...(proposal.kind === "create"
          ? { nodeId: operation.target.nodeId, noteUid: operation.target.noteUid }
          : {}),
      };
    }
    throw this.error("NOTE_RECOVERY_REQUIRED", "AI 修改回执状态不完整，需要核对当前稿", 503, operation.requestId);
  }

  private proposalResultFromResult(
    proposal: StoredNoteProposal,
    requestId: string,
    result: NonNullable<StoredNoteProposal["result"]>,
    existing: boolean,
  ): NoteProposalApplyResult {
    if (proposal.status === "applied") {
      if (!result.commit) {
        throw this.error("NOTE_RECOVERY_REQUIRED", "AI 修改结果缺少 Git 版本，需要核对当前稿", 503, requestId);
      }
      return {
        status: "applied",
        proposalId: proposal.proposalId,
        requestId,
        revision: result.revision,
        commit: result.commit,
        beforeCommit: result.beforeCommit,
        changeCount: proposal.changeCount,
        existing,
        ...(proposal.kind === "create" && proposal.target
          ? { nodeId: proposal.target.nodeId, noteUid: proposal.target.noteUid }
          : {}),
      };
    }
    return {
      status: "unchanged",
      proposalId: proposal.proposalId,
      requestId,
      revision: result.revision,
      commit: null,
      changeCount: proposal.changeCount,
      existing,
      ...(proposal.kind === "create" && proposal.target
        ? { nodeId: proposal.target.nodeId, noteUid: proposal.target.noteUid }
        : {}),
    };
  }

  private async proposalPreviewToken(
    target: NoteTarget,
    proposal: StoredNoteProposal,
    currentRevision: string,
    conflicts: readonly NoteMergeConflict[],
  ): Promise<string> {
    const generation = await this.options.store.getRevisionGeneration();
    const conflictDigest = computeNoteRequestHash(
      conflicts.map((conflict) => [conflict.id, conflict.from, conflict.to, conflict.current, conflict.proposed]),
    );
    const hash = computeNoteRequestHash([
      "proposal-preview",
      this.options.scope.userId,
      this.options.scope.mapId,
      proposal.proposalId,
      target.nodeId,
      target.noteUid,
      currentRevision,
      conflictDigest,
      generation,
    ]);
    return `sha256:${hash}`;
  }

  private async prepareCreateProposalAttachments(
    target: NoteTarget,
    attachments: NonNullable<StoredNoteProposal["attachments"]>,
    markdown: string,
  ): Promise<Array<{ readonly path: string; readonly bytes: Buffer }>> {
    const byPath = new Map(attachments.map((attachment) => [attachment.path, attachment] as const));
    const prepared: Array<{ readonly path: string; readonly bytes: Buffer }> = [];
    const seen = new Set<string>();
    for (const reference of collectMarkdownImageReferences(markdown)) {
      if (reference.kind === "external") continue;
      const attachment = byPath.get(reference.path);
      if (!attachment) {
        throw new NoteAssetsError("conflict", `新建建议引用了未获准的图片：${reference.path}`);
      }
      if (seen.has(attachment.path)) continue;
      seen.add(attachment.path);
      const sourcePath = path.join(
        this.options.mapDir,
        "attachments",
        `${attachment.imageId}.${CHAT_ATTACHMENT_EXT[attachment.mediaType]}`,
      );
      let bytes: Buffer;
      try {
        bytes = await fse.readFile(sourcePath);
      } catch {
        throw new NoteAssetsError("missing", `聊天图片已不存在：${attachment.path}`);
      }
      if (
        bytes.byteLength !== attachment.byteLength
        || sha256Hex(bytes) !== attachment.sha256
        || noteImageMediaType(bytes) !== attachment.mediaType
      ) {
        throw new NoteAssetsError("corrupt", `聊天图片摘要校验失败：${attachment.path}`);
      }
      prepared.push({ path: attachment.path, bytes });
    }
    return prepared;
  }

  private async assertProposalAssets(
    target: NoteTarget,
    currentAssets: readonly NoteAsset[],
    markdown: string,
  ): Promise<void> {
    const desired = await this.options.assets.readAssets(target, markdown);
    const available = new Map(
      currentAssets.filter((asset) => !asset.missing).map((asset) => [asset.path, asset] as const),
    );
    for (const asset of desired) {
      const existing = available.get(asset.path);
      if (
        asset.missing
        || !existing
        || existing.sha256 !== asset.sha256
        || existing.byteLength !== asset.byteLength
      ) {
        throw new NoteAssetsError("conflict", `AI 建议引用了当前笔记没有的图片：${asset.path}`);
      }
    }
  }

  private async findNoteNodeByUid(noteUid: string): Promise<KnowledgeNode | null> {
    const map = await this.options.mapService.readFullMap(this.options.dirKey);
    const found = Object.values(map.nodes).find(
      (node) => node.node_type === "page:note" && node.note_uid === noteUid && !node.is_link,
    );
    return found ?? null;
  }

  private async readProposal(proposalId: string): Promise<StoredNoteProposal> {
    try {
      const proposal = await this.proposals.read(proposalId);
      if (!proposal) throw this.error("NOTE_NOT_FOUND", "笔记修改建议不存在", 404);
      return proposal;
    } catch (error) {
      if (error instanceof NoteServiceError) throw error;
      if (error instanceof NoteProposalStoreError) {
        if (error.kind === "missing") throw this.error("NOTE_NOT_FOUND", "笔记修改建议不存在", 404);
        throw this.error("NOTE_RECOVERY_REQUIRED", "笔记修改建议记录损坏", 503);
      }
      throw error;
    }
  }

  private async writeProposal(proposal: StoredNoteProposal): Promise<void> {
    try {
      await this.proposals.write(proposal);
    } catch (error) {
      if (error instanceof NoteProposalStoreError) {
        throw this.error("NOTE_RECOVERY_REQUIRED", "笔记修改建议记录无法保存", 503);
      }
      throw error;
    }
  }

  private async recoverFailedProposalApply(
    operation: StoredNoteOperation,
    transaction: StoredNoteTransaction,
    proposal: StoredNoteProposal,
    error: unknown,
  ): Promise<NoteProposalApplyResult | null> {
    let commit = null;
    try {
      commit = await this.noteHistory.findCommitByOperation(operation.target, operation.requestId);
    } catch (lookupError) {
      logWarn("note-service: AI proposal commit lookup failed after an error", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        requestId: operation.requestId,
        proposalId: proposal.proposalId,
        failure: lookupError instanceof Error ? lookupError.message : String(lookupError),
      });
    }
    if (commit) {
      try {
        const saved = await this.readBody(operation.target, operation.requestId);
        const node = await this.readNode(operation.target.nodeId);
        const snapshot = await this.makeSnapshot(operation.target, node.label, saved.markdown, saved.assets, null, saved.savedAt);
        await this.options.store.writeOperation({
          ...operation,
          status: "applied",
          desiredMarkdown: undefined,
          changed: true,
          snapshot,
          commit: commit.fullHash,
        });
        await this.writeProposal({
          ...proposal,
          status: "applied",
          result: { revision: snapshot.revision, commit: commit.fullHash, beforeCommit: operation.beforeCommit ?? null },
          conflicts: undefined,
          previewToken: undefined,
          previewRevision: undefined,
          errorCode: undefined,
          updatedAt: this.now().toISOString(),
        });
        await this.options.store.removeTransaction(operation.requestId);
        this.options.mapService.bumpRevision(this.options.dirKey);
        return {
          status: "applied",
          proposalId: proposal.proposalId,
          requestId: operation.requestId,
          revision: snapshot.revision,
          commit: commit.fullHash,
          beforeCommit: operation.beforeCommit ?? null,
          changeCount: proposal.changeCount,
          existing: false,
        };
      } catch (recoveryError) {
        logWarn("note-service: AI proposal commit exists but the receipt could not be recorded", {
          userId: this.options.scope.userId,
          mapId: this.options.scope.mapId,
          requestId: operation.requestId,
          failure: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
        });
        throw this.error("NOTE_RECOVERY_REQUIRED", "AI 修改已进入历史，但回执无法确认，请重试查询", 503, operation.requestId);
      }
    }
    try {
      const current = await this.options.store.readBody(operation.target);
      const backup = await this.options.store.readTransactionBackup(operation.requestId);
      const currentHash = computeNoteMarkdownHash(current.markdown);
      if (currentHash === transaction.desiredSha256) {
        await this.options.store.writeBody(operation.target, backup);
      } else if (currentHash !== transaction.beforeSha256) {
        throw new Error("proposal recovery found a third manuscript");
      }
      await this.options.assets.removeUnreferencedCandidates(
        operation.target,
        transaction.candidateAssetPaths,
        backup,
      );
      await this.options.store.removeTransaction(operation.requestId);
    } catch (rollbackError) {
      logWarn("note-service: AI proposal could not be rolled back safely", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        requestId: operation.requestId,
        failure: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
      });
      throw this.error("NOTE_RECOVERY_REQUIRED", "AI 修改失败且无法确认原稿，已保留现场供恢复", 503, operation.requestId);
    }
    await this.markOperationFailed(operation, error instanceof NoteServiceError ? error.code : "NOTE_RECOVERY_REQUIRED");
    await this.writeProposal({
      ...proposal,
      status: "ready",
      errorCode: error instanceof NoteServiceError ? error.code : "NOTE_RECOVERY_REQUIRED",
      conflicts: undefined,
      previewToken: undefined,
      previewRevision: undefined,
      updatedAt: this.now().toISOString(),
    });
    return null;
  }

  private async recoverProposalApply(operation: StoredNoteOperation): Promise<NoteProposalApplyResult> {
    const proposal = operation.proposalId
      ? await this.readProposal(operation.proposalId).catch(() => null)
      : null;
    const transaction = await this.readTransactionSafely(operation.requestId);
    let commit = null;
    try {
      commit = await this.noteHistory.findCommitByOperation(operation.target, operation.requestId);
    } catch (error) {
      logWarn("note-service: AI proposal commit lookup failed during recovery", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        requestId: operation.requestId,
        failure: error instanceof Error ? error.message : String(error),
      });
    }
    if (commit) {
      const saved = await this.readBody(operation.target, operation.requestId);
      const node = await this.readNode(operation.target.nodeId);
      const snapshot = await this.makeSnapshot(operation.target, node.label, saved.markdown, saved.assets, null, saved.savedAt);
      await this.options.store.writeOperation({
        ...operation,
        status: "applied",
        desiredMarkdown: undefined,
        changed: true,
        snapshot,
        commit: commit.fullHash,
      });
      if (proposal) {
        await this.writeProposal({
          ...proposal,
          ...(proposal.kind === "create" ? { target: operation.target } : {}),
          status: "applied",
          result: { revision: snapshot.revision, commit: commit.fullHash, beforeCommit: operation.beforeCommit ?? null },
          conflicts: undefined,
          previewToken: undefined,
          previewRevision: undefined,
          errorCode: undefined,
          updatedAt: this.now().toISOString(),
        });
      }
      if (transaction) await this.options.store.removeTransaction(operation.requestId);
      return {
        status: "applied",
        proposalId: proposal?.proposalId ?? operation.proposalId ?? "",
        requestId: operation.requestId,
        revision: snapshot.revision,
        commit: commit.fullHash,
        beforeCommit: operation.beforeCommit ?? null,
        changeCount: proposal?.changeCount ?? 0,
        existing: false,
        ...(proposal?.kind === "create"
          ? { nodeId: operation.target.nodeId, noteUid: operation.target.noteUid }
          : {}),
      } as NoteProposalApplyResult;
    }
    if (proposal?.kind === "create") {
      const rolledBack = await this.rollbackPartialCreate(operation.target).catch(() => false);
      if (!rolledBack) {
        logWarn("note-service: AI create rollback could not be confirmed", {
          userId: this.options.scope.userId,
          mapId: this.options.scope.mapId,
          requestId: operation.requestId,
          proposalId: proposal.proposalId,
        });
        throw this.error(
          "NOTE_RECOVERY_REQUIRED",
          "AI 新建失败且无法确认回滚，已保留现场供核对",
          503,
          operation.requestId,
        );
      }
    }
    if (transaction) {
      const recovery = await this.noteRecovery.reconcile(transaction);
      const backup = await this.options.store.readTransactionBackup(operation.requestId);
      if (recovery.kind === "published") {
        await this.options.store.writeBody(operation.target, backup);
      }
      await this.options.assets.removeUnreferencedCandidates(
        operation.target,
        transaction.candidateAssetPaths,
        backup,
      );
      await this.options.store.removeTransaction(operation.requestId);
    }
    await this.markOperationFailed(operation, "NOTE_RECOVERY_REQUIRED");
    if (proposal) {
      await this.writeProposal({
        ...proposal,
        status: "ready",
        errorCode: "NOTE_RECOVERY_REQUIRED",
        conflicts: undefined,
        previewToken: undefined,
        previewRevision: undefined,
        updatedAt: this.now().toISOString(),
      });
    }
    throw this.error("HISTORY_UNAVAILABLE", "AI 建议未完成，已回到可重试状态", 503, operation.requestId);
  }

  private async completeSave(operation: StoredNoteOperation): Promise<NoteSaveResult> {
    if (operation.kind !== "save") {
      throw this.error("NOTE_RECOVERY_REQUIRED", "保存回执类型不匹配", 503, operation.requestId);
    }
    const note = await this.requireWritableNote(operation.target, operation.requestId);
    const body = await this.readBody(operation.target, operation.requestId);
    await this.noteHistory.recordSaved(operation.target, body.markdown, body.assets);
    const snapshot = await this.makeSnapshot(operation.target, note.label, body.markdown, body.assets, null, body.savedAt);
    const completed: StoredNoteOperation = {
      ...operation,
      status: "applied",
      desiredMarkdown: undefined,
      uploadIds: undefined,
      retainedMissingPaths: undefined,
      changed: true,
      errorCode: undefined,
      snapshot,
    };
    await this.options.store.writeOperation(completed);
    this.options.mapService.bumpRevision(this.options.dirKey);
    return { requestId: operation.requestId, changed: true, snapshot };
  }

  private async reconcileTransaction(transaction: StoredNoteTransaction): Promise<NoteSaveResult | null> {
    try {
      await this.requireWritableNote(transaction.target, transaction.requestId);
    } catch (error: unknown) {
      logWarn("note-service: preserving transaction for recovery because target identity is unavailable", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        nodeId: transaction.target.nodeId,
        requestId: transaction.requestId,
        failure: error instanceof Error ? error.message : String(error),
      });
      throw this.error(
        "NOTE_RECOVERY_REQUIRED",
        "\u7b14\u8bb0\u53d1\u5e03\u4e8b\u52a1\u65e0\u6cd5\u5b89\u5168\u6062\u590d\uff0c\u8bf7\u4fdd\u7559\u73b0\u573a\u5e76\u91cd\u8bd5\u6062\u590d",
        503,
        transaction.requestId,
      );
    }

    let result: Awaited<ReturnType<NoteRecovery["reconcile"]>>;
    try {
      result = await this.noteRecovery.reconcile(transaction);
    } catch (error: unknown) {
      logWarn("note-service: transaction reconciliation could not prove a safe outcome", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        nodeId: transaction.target.nodeId,
        requestId: transaction.requestId,
        failure: error instanceof Error ? error.message : String(error),
      });
      throw this.error(
        "NOTE_RECOVERY_REQUIRED",
        "笔记发布事务无法安全恢复，请保留现场并重试恢复",
        503,
        transaction.requestId,
      );
    }
    const operation = await this.readOperation(transaction.requestId);
    if (!operation || operation.kind !== "save") {
      throw this.error("NOTE_RECOVERY_REQUIRED", "笔记发布事务缺少对应保存回执", 503, transaction.requestId);
    }

    if (result.kind === "published") {
      let saved: NoteSaveResult;
      if (operation.status === "pending") {
        saved = await this.completeSave(operation);
      } else if (operation.status === "applied" && operation.snapshot?.markdown === result.markdown) {
        saved = { requestId: operation.requestId, changed: true, snapshot: operation.snapshot };
      } else {
        throw this.error("NOTE_RECOVERY_REQUIRED", "事务已发布但保存回执与正文不匹配", 503, transaction.requestId);
      }
      await this.notePublish.finish(transaction.requestId);
      return saved;
    }

    if (operation.status === "pending") {
      await this.markOperationFailed(operation, "NOTE_RECOVERY_REQUIRED");
    } else if (operation.status !== "failed") {
      throw this.error("NOTE_RECOVERY_REQUIRED", "事务显示已回退但保存回执显示成功", 503, transaction.requestId);
    }
    await this.notePublish.finish(transaction.requestId);
    return null;
  }

  private async markOperationFailed(operation: StoredNoteOperation, errorCode: string): Promise<void> {
    await this.options.store.writeOperation({
      ...operation,
      status: "failed",
      desiredMarkdown: undefined,
      uploadIds: undefined,
      retainedMissingPaths: undefined,
      changed: false,
      errorCode,
    });
  }

  private async recoverPendingOperations(): Promise<void> {
    const transactions = await this.options.store.listTransactions();
    for (const transaction of transactions) {
      await this.reconcileTransaction(transaction);
    }

    const operations = await this.options.store.listOperations();
    for (const operation of operations) {
      if (operation.status !== "pending") continue;
      try {
        if (operation.kind === "create") {
          await this.recoverCreate(operation);
        } else if (operation.kind === "save") {
          await this.recoverSave(operation);
        } else if (operation.kind === "restore") {
          await this.recoverRestore(operation);
        } else if (operation.kind === "proposal") {
          await this.recoverProposalApply(operation);
        } else {
          await this.recoverCancel(operation);
        }
      } catch (error) {
        const updated = await this.readOperation(operation.requestId);
        if (updated?.status === "failed") continue;
        throw error;
      }
    }
  }

  private async recoverCancel(operation: StoredNoteOperation): Promise<void> {
    if (operation.kind !== "cancel" || !operation.uploadId) {
      throw this.error("NOTE_RECOVERY_REQUIRED", "图片取消记录缺少恢复信息", 503, operation.requestId);
    }
    try {
      await this.options.assets.cancel(operation.target, operation.uploadId);
    } catch (error) {
      this.throwAssetError(error, operation.requestId);
    }
    await this.options.store.writeOperation({ ...operation, status: "applied" });
  }
  private async recoverCreate(operation: StoredNoteOperation): Promise<NoteCreateResult> {
    if (operation.kind !== "create") throw this.error("REQUEST_REUSED", "requestId 已用于其他操作", 409, operation.requestId);
    const map = await this.readMapForCreate(operation.requestId);
    const node = map.nodes[operation.target.nodeId];
    if (!node) {
      await this.markOperationFailed(operation, "NOTE_NOT_FOUND");
      throw this.error("NOTE_RECOVERY_REQUIRED", "创建目标已不存在，未自动重建节点", 503, operation.requestId);
    }
    if (node.node_type !== "page:note" || node.note_uid !== operation.target.noteUid) {
      await this.markOperationFailed(operation, "NOTE_IDENTITY_CHANGED");
      throw this.error("NOTE_RECOVERY_REQUIRED", "创建目标身份已变化，未修改现有节点", 503, operation.requestId);
    }
    if (!(await this.options.store.hasBody(operation.target))) {
      await this.options.store.writeBody(operation.target, "");
    }
    const body = await this.readBody(operation.target, operation.requestId);
    const snapshot = await this.makeSnapshot(operation.target, node.label, body.markdown, body.assets, null, body.savedAt);
    const { desiredMarkdown: _desiredMarkdown, ...base } = operation;
    const completed: StoredNoteOperation = { ...base, status: "applied", changed: true, snapshot };
    await this.options.store.writeOperation(completed);
    return createResult(snapshot);
  }

  private async recoverSave(operation: StoredNoteOperation): Promise<NoteSaveResult> {
    if (operation.kind !== "save" || operation.desiredMarkdown === undefined || operation.baseRevision === undefined) {
      throw this.error("NOTE_RECOVERY_REQUIRED", "保存事务缺少恢复信息，请从只读恢复入口处理", 503, operation.requestId);
    }
    await this.requireWritableNote(operation.target, operation.requestId);
    const body = await this.readBody(operation.target, operation.requestId);
    const desired = normalizeNoteMarkdown(operation.desiredMarkdown);
    const currentRevision = await this.revision(operation.target, body.markdown, body.assets);
    const retainedMissing = new Set(operation.retainedMissingPaths ?? []);
    const desiredAlreadyPublished = body.markdown === desired
      && body.assets.every((asset) => !asset.missing || retainedMissing.has(asset.path));
    if (desiredAlreadyPublished) return this.completeSave(operation);
    if (currentRevision !== operation.baseRevision) {
      await this.markOperationFailed(operation, "NOTE_CONFLICT");
      throw this.error("NOTE_CONFLICT", "保存结果需要与当前稿比较", 409, operation.requestId, { currentRevision });
    }

    let transaction: StoredNoteTransaction;
    try {
      transaction = await this.notePublish.prepare({
        requestId: operation.requestId,
        target: operation.target,
        baseRevision: operation.baseRevision,
        beforeMarkdown: body.markdown,
        desiredMarkdown: desired,
        uploadIds: operation.uploadIds ?? [],
        retainedMissingPaths: operation.retainedMissingPaths ?? [],
        createdAt: operation.createdAt,
      });
    } catch (error) {
      await this.markOperationFailed(operation, errorCodeFor(error));
      this.throwAssetError(error, operation.requestId);
      throw error;
    }

    try {
      await this.notePublish.publish(
        transaction,
        desired,
        operation.retainedMissingPaths ?? [],
        () => this.options.store.writeBody(operation.target, desired),
      );
      const result = await this.completeSave(operation);
      await this.notePublish.finish(operation.requestId);
      return result;
    } catch (error) {
      const recovered = await this.reconcileTransaction(transaction);
      if (recovered) return recovered;
      this.throwAssetError(error, operation.requestId);
      throw error;
    }
  }

  private async previewRestore(
    target: NoteTarget,
    request: NoteRestorePreviewRequest,
  ): Promise<NoteRestorePreview> {
    await this.requireWritableNote(target, "");
    let detail: NoteHistoryDetail;
    try {
      detail = await this.noteHistory.readDetail(target, request.commit);
    } catch (error) {
      this.throwHistoryError(error);
    }
    if (!detail.canRestore) {
      throw this.error("NOTE_RECOVERY_REQUIRED", "历史稿引用的图片缺失，不能直接恢复", 409);
    }
    try {
      await this.noteHistory.readHistoricalSnapshotAssets(target, detail.commit);
    } catch (error) {
      this.throwHistoryError(error);
    }
    try {
      await this.options.assets.candidateRestoreAssetPaths(target, detail.assets);
    } catch (error) {
      this.throwAssetError(error);
    }
    const body = await this.readBody(target);
    const currentRevision = await this.revision(target, body.markdown, body.assets);
    const previewToken = await this.restorePreviewToken(target, currentRevision, detail.commit);
    return {
      status: "preview",
      nodeId: target.nodeId,
      noteUid: target.noteUid,
      commit: detail.commit,
      currentRevision,
      previewToken,
      markdown: detail.markdown,
      assets: [...detail.assets],
      source: detail.source,
      time: detail.time,
      summary: detail.summary,
      changed: detail.markdown !== body.markdown || !sameAssetFacts(detail.assets, body.assets),
    };
  }

  private async applyRestore(
    target: NoteTarget,
    request: NoteRestoreApplyRequest,
  ): Promise<NoteRestoreResult> {
    this.assertWritable(request.requestId);
    const payloadHash = computeNoteRequestHash([
      "restore",
      target.userId,
      target.mapId,
      target.nodeId,
      target.noteUid,
      request.baseRevision,
      request.commit,
      request.previewToken,
      request.message,
    ]);
    const previous = await this.readExistingOperation(request.requestId, payloadHash);
    if (previous) {
      if (previous.kind !== "restore") throw this.error("REQUEST_REUSED", "requestId 已用于其他操作", 409, request.requestId);
      if (previous.status === "pending") return this.recoverRestore(previous);
      if (!previous.snapshot) {
        throw this.error("NOTE_RECOVERY_REQUIRED", "恢复回执缺失，需要核对当前稿", 503, request.requestId);
      }
      return {
        status: previous.status === "unchanged" ? "unchanged" : "applied",
        requestId: previous.requestId,
        snapshot: previous.snapshot,
        commit: previous.commit ?? null,
        beforeCommit: previous.beforeCommit ?? null,
        existing: true,
      };
    }

    const note = await this.requireWritableNote(target, request.requestId);
    const body = await this.readBody(target, request.requestId);
    const currentRevision = await this.revision(target, body.markdown, body.assets);
    if (currentRevision !== request.baseRevision) {
      throw this.error("PREVIEW_STALE", "笔记在预览后已有更新，请重新预览", 409, request.requestId, { currentRevision });
    }
    const expectedToken = await this.restorePreviewToken(target, currentRevision, request.commit);
    if (expectedToken !== request.previewToken) {
      throw this.error("PREVIEW_STALE", "预览令牌已失效或与当前稿不匹配，请重新预览", 409, request.requestId, { currentRevision });
    }
    let detail: NoteHistoryDetail;
    try {
      detail = await this.noteHistory.readDetail(target, request.commit);
    } catch (error) {
      this.throwHistoryError(error, request.requestId);
    }
    if (!detail.canRestore) {
      throw this.error("NOTE_RECOVERY_REQUIRED", "历史稿引用的图片缺失，不能直接恢复", 409, request.requestId);
    }
    if (!(await this.options.gitService.isGitAvailable())) {
      throw this.error("HISTORY_UNAVAILABLE", "Git 版本历史暂不可用，恢复未执行", 503, request.requestId);
    }
    let assetEntries: Array<{ readonly asset: NoteAsset; readonly bytes: Buffer }>;
    let candidatePaths: string[];
    try {
      assetEntries = await this.noteHistory.readHistoricalSnapshotAssets(target, detail.commit);
      candidatePaths = await this.options.assets.candidateRestoreAssetPaths(target, detail.assets);
    } catch (error) {
      if (error instanceof NoteAssetsError) this.throwAssetError(error, request.requestId);
      this.throwHistoryError(error, request.requestId);
    }
    if (detail.markdown === body.markdown && sameAssetFacts(detail.assets, body.assets)) {
      const snapshot = await this.makeSnapshot(target, note.label, body.markdown, body.assets, null, body.savedAt);
      await this.options.store.writeOperation({
        requestId: request.requestId,
        payloadHash,
        kind: "restore",
        status: "unchanged",
        target,
        baseRevision: request.baseRevision,
        targetCommit: detail.commit,
        changed: false,
        snapshot,
        createdAt: this.now().toISOString(),
      });
      return {
        status: "unchanged",
        requestId: request.requestId,
        snapshot,
        commit: null,
        beforeCommit: null,
        existing: false,
      };
    }

    const pending: StoredNoteOperation = {
      requestId: request.requestId,
      payloadHash,
      kind: "restore",
      status: "pending",
      target,
      baseRevision: request.baseRevision,
      targetCommit: detail.commit,
      desiredMarkdown: detail.markdown,
      createdAt: this.now().toISOString(),
    };
    await this.options.store.writeOperation(pending);
    const transaction: StoredNoteTransaction = {
      requestId: request.requestId,
      kind: "restore",
      state: "prepared",
      target,
      beforeSha256: computeNoteMarkdownHash(body.markdown),
      desiredSha256: computeNoteMarkdownHash(detail.markdown),
      baseRevision: request.baseRevision,
      uploadIds: [],
      retainedMissingPaths: [],
      candidateAssetPaths: candidatePaths,
      createdAt: pending.createdAt,
    };
    try {
      await this.options.store.prepareTransaction(transaction, body.markdown);
    } catch (error) {
      await this.markOperationFailed(pending, "NOTE_RECOVERY_REQUIRED");
      throw error;
    }

    let beforeCommit: string | null = null;
    let createdCommit: string | null = null;
    try {
      await this.options.gitService.withRepositoryWriteLock(this.options.dirKey, async (session) => {
        await session.ensureRepo();
        const protection = await this.noteHistory.protectCurrent(
          target,
          body.markdown,
          body.assets,
          "恢复前保护当前稿",
          session,
        );
        beforeCommit = protection.commit.fullHash;
        await this.options.assets.restoreHistoricalAssets(target, assetEntries);
        await this.options.store.writeBody(target, detail.markdown);
        await this.options.store.writeTransaction({ ...transaction, state: "published" });
        const commit = await this.noteHistory.commitRestore(
          target,
          request.requestId,
          detail.markdown,
          detail.assets,
          beforeCommit,
          request.message,
          session,
        );
        createdCommit = commit.fullHash;
      });
      const saved = await this.readBody(target, request.requestId);
      const snapshot = await this.makeSnapshot(target, note.label, saved.markdown, saved.assets, null, saved.savedAt);
      await this.options.store.writeOperation({
        ...pending,
        status: "applied",
        desiredMarkdown: undefined,
        changed: true,
        snapshot,
        commit: createdCommit ?? undefined,
        beforeCommit: beforeCommit ?? undefined,
      });
      await this.options.store.removeTransaction(request.requestId);
      this.options.mapService.bumpRevision(this.options.dirKey);
      return {
        status: "applied",
        requestId: request.requestId,
        snapshot,
        commit: createdCommit,
        beforeCommit,
        existing: false,
      };
    } catch (error) {
      const recovered = await this.recoverFailedRestore(pending, transaction, error);
      if (recovered) return recovered;
      throw error;
    }
  }

  private async recoverFailedRestore(
    operation: StoredNoteOperation,
    transaction: StoredNoteTransaction,
    error: unknown,
  ): Promise<NoteRestoreResult | null> {
    let commit = null;
    try {
      commit = await this.noteHistory.findCommitByOperation(operation.target, operation.requestId);
    } catch (lookupError) {
      logWarn("note-service: restore commit lookup failed after an error", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        requestId: operation.requestId,
        failure: lookupError instanceof Error ? lookupError.message : String(lookupError),
      });
    }
    if (commit) {
      try {
        const saved = await this.readBody(operation.target, operation.requestId);
        const node = await this.readNode(operation.target.nodeId);
        const snapshot = await this.makeSnapshot(operation.target, node.label, saved.markdown, saved.assets, null, saved.savedAt);
        await this.options.store.writeOperation({
          ...operation,
          status: "applied",
          desiredMarkdown: undefined,
          changed: true,
          snapshot,
          commit: commit.fullHash,
        });
        await this.options.store.removeTransaction(operation.requestId);
        this.options.mapService.bumpRevision(this.options.dirKey);
        return {
          status: "applied",
          requestId: operation.requestId,
          snapshot,
          commit: commit.fullHash,
          beforeCommit: operation.beforeCommit ?? null,
          existing: false,
        };
      } catch (recoveryError) {
        logWarn("note-service: restore result exists but the completed snapshot could not be recorded", {
          userId: this.options.scope.userId,
          mapId: this.options.scope.mapId,
          requestId: operation.requestId,
          failure: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
        });
        throw this.error("NOTE_RECOVERY_REQUIRED", "恢复已进入历史，但回执无法确认，请重试查询", 503, operation.requestId);
      }
    }

    try {
      const current = await this.options.store.readBody(operation.target);
      const currentHash = computeNoteMarkdownHash(current.markdown);
      if (currentHash === transaction.desiredSha256) {
        const backup = await this.options.store.readTransactionBackup(operation.requestId);
        await this.options.store.writeBody(operation.target, backup);
        await this.options.assets.removeUnreferencedCandidates(
          operation.target,
          transaction.candidateAssetPaths,
          backup,
        );
        await this.options.store.removeTransaction(operation.requestId);
      } else if (currentHash === transaction.beforeSha256) {
        await this.options.assets.removeUnreferencedCandidates(
          operation.target,
          transaction.candidateAssetPaths,
          current.markdown,
        );
        await this.options.store.removeTransaction(operation.requestId);
      } else {
        throw new Error("restore recovery found a third manuscript");
      }
    } catch (rollbackError) {
      logWarn("note-service: restore could not be rolled back safely", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        requestId: operation.requestId,
        failure: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
      });
      throw this.error(
        "NOTE_RECOVERY_REQUIRED",
        "恢复失败且无法确认原稿，已保留事务现场，请重试恢复",
        503,
        operation.requestId,
      );
    }
    await this.markOperationFailed(operation, error instanceof NoteServiceError ? error.code : "HISTORY_UNAVAILABLE");
    return null;
  }

  private async recoverRestore(operation: StoredNoteOperation): Promise<NoteRestoreResult> {
    if (operation.kind !== "restore" || !operation.targetCommit) {
      throw this.error("NOTE_RECOVERY_REQUIRED", "恢复记录缺少目标版本", 503, operation.requestId);
    }
    const transaction = await this.readTransactionSafely(operation.requestId);
    let commit = null;
    try {
      commit = await this.noteHistory.findCommitByOperation(operation.target, operation.requestId);
    } catch (error) {
      logWarn("note-service: restore commit lookup failed during recovery", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        requestId: operation.requestId,
        failure: error instanceof Error ? error.message : String(error),
      });
    }
    if (commit) {
      const saved = await this.readBody(operation.target, operation.requestId);
      const node = await this.readNode(operation.target.nodeId);
      const snapshot = await this.makeSnapshot(operation.target, node.label, saved.markdown, saved.assets, null, saved.savedAt);
      await this.options.store.writeOperation({
        ...operation,
        status: "applied",
        desiredMarkdown: undefined,
        changed: true,
        snapshot,
        commit: commit.fullHash,
      });
      if (transaction) await this.options.store.removeTransaction(operation.requestId);
      return {
        status: "applied",
        requestId: operation.requestId,
        snapshot,
        commit: commit.fullHash,
        beforeCommit: operation.beforeCommit ?? null,
        existing: false,
      };
    }
    if (transaction) {
      const recovery = await this.noteRecovery.reconcile(transaction);
      const backup = await this.options.store.readTransactionBackup(operation.requestId);
      if (recovery.kind === "published") {
        await this.options.store.writeBody(operation.target, backup);
      }
      await this.options.assets.removeUnreferencedCandidates(
        operation.target,
        transaction.candidateAssetPaths,
        backup,
      );
      await this.options.store.removeTransaction(operation.requestId);
      await this.markOperationFailed(operation, "HISTORY_UNAVAILABLE");
      throw this.error("HISTORY_UNAVAILABLE", "恢复未写入历史，已回到恢复前内容，请重新发起", 503, operation.requestId);
    }
    await this.markOperationFailed(operation, "NOTE_RECOVERY_REQUIRED");
    throw this.error("NOTE_RECOVERY_REQUIRED", "恢复记录缺少事务信息，请核对当前稿后再处理", 503, operation.requestId);
  }

  private async readTransactionSafely(requestId: string): Promise<StoredNoteTransaction | null> {
    try {
      return await this.options.store.readTransaction(requestId);
    } catch (error) {
      logWarn("note-service: note transaction record is unreadable", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        requestId,
        failure: error instanceof Error ? error.message : String(error),
      });
      throw this.error("NOTE_RECOVERY_REQUIRED", "笔记事务记录损坏，已保留现场供恢复", 503, requestId);
    }
  }

  private async restorePreviewToken(
    target: NoteTarget,
    baseRevision: string,
    commit: string,
  ): Promise<string> {
    const generation = await this.options.store.getRevisionGeneration();
    const hash = computeNoteRequestHash([
      "restore-preview",
      target.userId,
      target.mapId,
      target.nodeId,
      target.noteUid,
      baseRevision,
      commit,
      generation,
    ]);
    return `sha256:${hash}`;
  }

  private async readExistingOperation(requestId: string, payloadHash: string): Promise<StoredNoteOperation | null> {
    const operation = await this.options.store.readOperation(requestId).catch((err: unknown) => {
      if (err instanceof NoteStoreError) throw this.error("NOTE_RECOVERY_REQUIRED", "操作回执损坏，需要只读恢复", 503, requestId);
      throw err;
    });
    if (operation && operation.payloadHash !== payloadHash) {
      throw this.error("REQUEST_REUSED", "相同 requestId 不能用于不同内容", 409, requestId);
    }
    return operation;
  }

  private async readOperation(requestId: string): Promise<StoredNoteOperation | null> {
    try {
      return await this.options.store.readOperation(requestId);
    } catch (err) {
      if (err instanceof NoteStoreError) throw this.error("NOTE_RECOVERY_REQUIRED", "操作回执损坏，需要只读恢复", 503, requestId);
      throw err;
    }
  }

  private async readMapForCreate(requestId: string) {
    try {
      return await this.options.mapService.readFullMap(this.options.dirKey);
    } catch (error) {
      logWarn("note-service: map could not be read for note creation", {
        userId: this.options.scope.userId,
        mapId: this.options.scope.mapId,
        requestId,
        failure: error instanceof Error ? error.message : String(error),
      });
      throw this.error("NOTE_RECOVERY_REQUIRED", "地图暂不可安全读取，笔记创建已停止", 503, requestId);
    }
  }

  private async readNode(nodeId: string): Promise<KnowledgeNode> {
    try {
      return await this.options.mapService.readNodeForNote(this.options.dirKey, nodeId);
    } catch {
      throw this.error("NOTE_NOT_FOUND", "节点不存在或无法读取", 404);
    }
  }

  private async requireWritableNote(target: NoteTarget, requestId: string): Promise<KnowledgeNode> {
    const node = await this.readNode(target.nodeId);
    if (isLinkNode(node)) throw this.error("NOTE_READ_ONLY", "引用笔记不能写入，请打开原始笔记", 403, requestId);
    if (node.node_type !== "page:note" || node.note_uid !== target.noteUid) {
      throw this.error("NOTE_IDENTITY_CHANGED", "笔记身份已变化，请重新打开目标", 409, requestId);
    }
    return node;
  }

  private async readBody(target: NoteTarget, requestId?: string) {
    let body: NoteBody;
    try {
      body = await this.options.store.readBody(target);
    } catch (err) {
      if (err instanceof NoteStoreError && err.kind === "missing") {
        throw this.error("NOTE_BODY_MISSING", "笔记正文文件缺失，已进入只读恢复状态", 409, requestId);
      }
      if (err instanceof NoteStoreError) {
        throw this.error("NOTE_RECOVERY_REQUIRED", "笔记正文无法安全解码，已进入只读恢复状态", 503, requestId);
      }
      throw err;
    }
    let assets: NoteAsset[];
    try {
      assets = await this.options.assets.readAssets(target, body.markdown);
    } catch (error) {
      this.throwAssetError(error, requestId);
    }
    return { ...body, assets };
  }

  async makeSnapshot(
    target: NoteTarget,
    label: string,
    markdown: string,
    assets: readonly NoteAsset[],
    linkSourceId: string | null,
    savedAt?: string,
  ): Promise<NoteSnapshot> {
    return {
      nodeId: target.nodeId,
      noteUid: target.noteUid,
      label,
      revision: await this.revision(target, markdown, assets),
      markdown,
      assets: [...assets],
      canWrite: this.options.canWrite && linkSourceId === null,
      linkSourceId,
      savedAt: savedAt ?? this.now().toISOString(),
      // Snapshot reads stay git-free: history is loaded lazily through the
      // history endpoints, so the placeholder matches readRevision and no
      // client relies on a git query to answer a note read/save.
      history: { available: false, lastCommit: null, pending: false },
    };
  }

  private async revision(target: NoteTarget, markdown: string, assets: readonly NoteAsset[] = []): Promise<string> {
    const generation = await this.options.store.getRevisionGeneration();
    return computeNoteRevision({ target, markdown, assets, generation });
  }
  private throwAssetError(error: unknown, requestId?: string): never {
    if (!(error instanceof NoteAssetsError)) throw error;
    switch (error.kind) {
      case "invalid-path":
        throw this.error("INVALID_NOTE", error.message, 400, requestId);
      case "missing":
        throw this.error("NOTE_ASSET_MISSING", error.message, 409, requestId);
      case "unsupported":
        throw this.error("IMAGE_UNSUPPORTED", error.message, 415, requestId);
      case "corrupt":
        throw this.error("NOTE_RECOVERY_REQUIRED", error.message, 503, requestId);
      case "upload-not-found":
        throw this.error("NOTE_NOT_FOUND", error.message, 404, requestId);
      case "request-reused":
        throw this.error("REQUEST_REUSED", error.message, 409, requestId);
      case "conflict":
        throw this.error("NOTE_CONFLICT", error.message, 409, requestId);
    }
  }
  private assertWritable(requestId?: string): void {
    if (!this.options.canWrite) throw this.error("NOTE_READ_ONLY", "当前地图为只读状态", 403, requestId);
  }

  private async withMapLock<T>(fn: () => Promise<T>, recoverPending = true): Promise<T> {
    try {
      return await this.options.mapService.withWriteLockTimed(
        this.options.dirKey,
        async () => {
          if (recoverPending) await this.recoverPendingOperations();
          return fn();
        },
        { timeoutMs: LOCK_WAIT_MS },
      );
    } catch (err) {
      if (err instanceof LockAcquireTimeoutError) {
        throw this.error("MAP_BUSY", "地图正在处理其他操作，请稍后重试", 423);
      }
      throw err;
    }
  }

  /**
   * Reads do not need the map-wide write lock (chat turns hold it for minutes).
   * Body replacement is atomic and assets are content-addressed and never
   * overwritten/deleted, so a reader sees either the old or the new complete
   * manuscript. Only when a pending operation proves a crash/interruption must
   * the reader take the lock once to finish recovery.
   */
  private async withReadAccess<T>(fn: () => Promise<T>): Promise<T> {
    let hasPending = true;
    try {
      hasPending = await this.options.store.hasPendingOperations();
    } catch {
      // Unreadable records need recovery/error reporting under the lock.
      hasPending = true;
    }
    if (!hasPending) return fn();
    return this.withMapLock(async () => fn());
  }

  private throwHistoryError(error: unknown, requestId?: string): never {
    if (!(error instanceof NoteHistoryServiceError)) throw error;
    const status = error.code === "NOTE_CONFLICT" ? 409
      : error.code === "NOTE_NOT_FOUND" ? 404
        : error.code === "NOTE_READ_ONLY" ? 403 : 503;
    throw this.error(error.code, error.message, status, requestId);
  }

  private error(
    code: ConstructorParameters<typeof NoteServiceError>[0],
    message: string,
    status: number,
    requestId?: string,
    details: { currentRevision?: string; suggestedLabel?: string } = {},
  ): NoteServiceError {
    return new NoteServiceError(code, message, status, { ...details, ...(requestId ? { requestId } : {}) });
  }

  private async allocateNodeId(nodes: Record<string, unknown>): Promise<string> {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const nodeId = this.createNodeId();
      if (!isValidNodeId(nodeId) || nodeId === "root") continue;
      if (!(nodeId in nodes) && !(await this.options.store.nodeDirectoryExists(nodeId))) return nodeId;
    }
    throw this.error("NOTE_RECOVERY_REQUIRED", "暂时无法分配唯一笔记 ID，请重试", 503);
  }

  private async rollbackPartialCreate(target: NoteTarget): Promise<boolean> {
    const node = await this.options.mapService.readNode(this.options.dirKey, target.nodeId).catch(() => null);
    if (!node || node.node_type !== "page:note" || node.note_uid !== target.noteUid) return true;
    try {
      await this.options.mapService.batchPermanentDelete(this.options.dirKey, [target.nodeId], undefined, { force: true });
      return !(await this.options.store.nodeDirectoryExists(target.nodeId));
    } catch {
      return false;
    }
  }

  private async prepareGitIgnoreBestEffort(): Promise<void> {
    try {
      if (await this.options.gitService.isGitAvailable()) {
        await this.options.gitService.ensureRepo(this.options.dirKey);
      }
    } catch {
      // Manual notes remain usable when Git is unavailable; D4 exposes pending history state.
    }
  }
}

function createResult(snapshot: NoteSnapshot): NoteCreateResult {
  return { nodeId: snapshot.nodeId, noteUid: snapshot.noteUid, label: snapshot.label, snapshot };
}

function normalizeLabel(label: string): string {
  return label.normalize("NFKC").trim().toLocaleLowerCase();
}

function suggestedLabel(label: string, existing: readonly string[]): string {
  const existingLabels = new Set(existing.map(normalizeLabel));
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${label}（${suffix}）`;
    if (!existingLabels.has(normalizeLabel(candidate))) return candidate;
  }
  return `${label}（副本）`;
}

function randomNoteNodeId(): string {
  const letters = randomUUID().replaceAll("-", "").replace(/\d/g, (digit) => String.fromCharCode(97 + Number(digit)));
  return `note-${letters}`;
}

function errorCodeFor(error: unknown): string {
  if (!(error instanceof NoteAssetsError)) return "NOTE_RECOVERY_REQUIRED";
  switch (error.kind) {
    case "invalid-path":
      return "INVALID_NOTE";
    case "missing":
      return "NOTE_ASSET_MISSING";
    case "unsupported":
      return "IMAGE_UNSUPPORTED";
    case "corrupt":
      return "NOTE_RECOVERY_REQUIRED";
    case "upload-not-found":
      return "NOTE_NOT_FOUND";
    case "request-reused":
      return "REQUEST_REUSED";
    case "conflict":
      return "NOTE_CONFLICT";
  }
}

function sameAssetFacts(left: readonly NoteAsset[], right: readonly NoteAsset[]): boolean {
  if (left.length !== right.length) return false;
  const canonical = (assets: readonly NoteAsset[]): string => JSON.stringify(
    [...assets]
      .map((asset) => [asset.path, asset.sha256, asset.byteLength, asset.mediaType, asset.missing])
      .sort(([leftPath], [rightPath]) => String(leftPath).localeCompare(String(rightPath))),
  );
  return canonical(left) === canonical(right);
}

function proposalApplyPayloadHash(input: {
  readonly userId: string;
  readonly mapId: string | null;
  readonly proposalId: string;
  readonly request: NoteProposalApplyRequest;
}): string {
  const resolutions = input.request.resolutions
    ? Object.entries(input.request.resolutions)
      .sort(([leftId], [rightId]) => leftId.localeCompare(rightId))
      .map(([id, resolution]) => [id, resolution.choice, resolution.markdown ?? null])
    : null;
  return computeNoteRequestHash([
    "proposal-apply",
    input.userId,
    input.mapId,
    input.proposalId,
    input.request.noteUid,
    input.request.baseRevision,
    input.request.previewToken ?? null,
    resolutions,
  ]);
}

function mapProposal(proposal: StoredNoteProposal): NoteProposal {
  return {
    proposalId: proposal.proposalId,
    kind: proposal.kind,
    status: proposal.status,
    ...(proposal.target ? { target: proposal.target } : {}),
    baseRevision: proposal.baseRevision,
    changeCount: proposal.changeCount,
    createdAt: proposal.createdAt,
    updatedAt: proposal.updatedAt,
    summary: proposal.summary,
    ...(proposal.kind === "create" && proposal.title ? { title: proposal.title } : {}),
    ...(proposal.kind === "create" && proposal.parentId ? { parentId: proposal.parentId } : {}),
    ...(proposal.kind === "create" && proposal.parentLabel ? { parentLabel: proposal.parentLabel } : {}),
    ...(proposal.result
      ? {
          resultRevision: proposal.result.revision,
          resultCommit: proposal.result.commit,
          beforeCommit: proposal.result.beforeCommit,
        }
      : {}),
    ...(proposal.status === "needs_review" && proposal.conflicts
      ? { conflicts: proposal.conflicts }
      : {}),
    ...(proposal.status === "needs_review" && proposal.previewToken
      ? { previewToken: proposal.previewToken }
      : {}),
    ...(proposal.status === "needs_review" && proposal.previewRevision
      ? { previewRevision: proposal.previewRevision }
      : {}),
    errorCode: proposal.errorCode ?? null,
  };
}
