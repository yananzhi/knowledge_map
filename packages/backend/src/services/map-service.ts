import fse from "fs-extra";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { wouldCreateCycle } from "../agents/path-guard.js";
import { resolveIdConflicts, NODE_ID_RE } from "./node-id-utils.js";
import { isAbsoluteAnyPlatform } from "../path-safety.js";
import { WriteLock, type LockHolder, type MapWriteLock } from "./concurrency/write-lock.js";
import { atomicRename } from "./concurrency/atomic-rename.js";

// Re-exported for backward compatibility (routes/tests import these from map-service).
export { LockAcquireTimeoutError } from "./concurrency/write-lock.js";
export type { LockHolder, MapWriteLock } from "./concurrency/write-lock.js";
import {
  MapRootSchema,
  KnowledgeNodeSchema,
  MasterySchema,
  MasteryV3Schema,
  resolveMasterySchema,
  TrashSchema,
  InboxSchema,
  OrphanSchema,
  QuizEvaluationFileSchema,
  WrongBookFileSchema,
  NodeGuidanceSchema,
  getNodeFallback,
  isLinkNode,
  CURRENT_DATA_VERSION,
  resolveNodeSchema,
  type MapRoot,
  type KnowledgeNode,
  type Mastery,
  type MasteryV3,
  type Trash,
  type TrashEntry,
  type Inbox,
  type OrphanEntry,
  type Orphan as OrphanType,
  type QuizEvaluationFile,
  type WrongBookFile,
  type WrongBookEntry,
  type WrongRecord,
  type NodeGuidance,
  type GuidanceWord,
  type NodeGuidanceGeneratedFor,
} from "@knowledge-world/shared";
import { upgradeSingleNodeData, upgradeSingleConfigData } from "./data-migrators.js";
import { logWarn } from "./logger.js";
import { remapHtmlUrls, remapExtraJsonIds } from "./share/remap.js";
import { collectNotePackage, writeNotePackageToDirectory } from "./notes/note-package.js";
import { cleanupNoteRuntimeForDeletedNodes } from "./notes/note-delete-cleanup.js";

/** Lock types and the write-lock primitive live in ./concurrency/write-lock.js.
 *  MapService composes a WriteLock and delegates; see {@link writeLock}. */

// HTML discovery + tree helpers live in ./map/*.js. Re-exported here for backward
// compatibility (agents/tools.ts, tests import them from map-service).
export { findHtmlFile, findHtmlFiles, findPrimaryHtmlFile, pickPrimaryHtmlFile, pickBoundOrDerivedPrimary, isBoundPrimaryStale } from "./map/html-files.js";
import { findHtmlFiles, findPrimaryHtmlFile, pickPrimaryHtmlFile, pickBoundOrDerivedPrimary, isBoundPrimaryStale } from "./map/html-files.js";
import { planAdopt, planAdoptBinding, PageAdoptError, type AdoptPageResult } from "./map/html-adopt.js";
export { PageAdoptError, type AdoptPageResult, type AdoptRejectReason } from "./map/html-adopt.js";
export {
  resolveHtmlWriteTarget,
  BindingChangeError,
  describeHtmlWriteOutcome,
} from "./map/html-target.js";
export type { HtmlWriteTarget } from "./map/html-target.js";
import { BindingChangeError } from "./map/html-target.js";
import {
  archiveDirOf,
  findArchivedHtmlFiles,
  planArchive,
  PrimaryPageArchiveError,
  type ArchivePageResult,
} from "./map/html-archive.js";
export {
  HTML_ARCHIVE_DIR,
  findArchivedHtmlFiles,
  planArchive,
  PrimaryPageArchiveError,
  type ArchivePageResult,
} from "./map/html-archive.js";
import { collectSubtreeIds, topologicalSortForClone } from "./map/tree-utils.js";

const TRASH_CAP = 50;
const TRASH_EXPIRY_DAYS = 30;
const INBOX_CAP = 10;

/** MapService objects for one data directory must share the same write lock.
 *  Agent tools create short-lived service instances, so an instance-local lock
 *  would allow concurrent agents to overwrite each other's tree updates. */
const WRITE_LOCKS_BY_DATA_DIR = new Map<string, WriteLock>();

function writeLockForDataDir(dataDir: string): WriteLock {
  const key = path.resolve(dataDir);
  let lock = WRITE_LOCKS_BY_DATA_DIR.get(key);
  if (!lock) {
    lock = new WriteLock();
    WRITE_LOCKS_BY_DATA_DIR.set(key, lock);
  }
  return lock;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface DataVersionState {
  readonly detectedVersion: number;
  readonly migrationFailed: boolean;
}

const DEFAULT_DATA_VERSION_STATE: DataVersionState = {
  detectedVersion: CURRENT_DATA_VERSION,
  migrationFailed: false,
};

const DEFAULT_SUBJECTS = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
  { id: "english", label: "英语" },
  { id: "science", label: "科学" },
  { id: "general", label: "通识" },
  { id: "profession", label: "专业知识" },
];

/** 指向某真节点的软链接引用信息（删除前提示 + 连带删除用）。 */
export interface ReferrerInfo {
  linkId: string;
  parentId: string;
  parentLabel: string;
  linkLabel: string;
}

/** 删真节点时有引用者且未传 force：携带 referrers 供调用方二次确认。 */
export class HasReferrersError extends Error {
  readonly code = "HAS_REFERRERS" as const;
  constructor(readonly referrers: ReferrerInfo[]) {
    super(`删除被拒：${referrers.length} 个前置引用指向该节点，确认连带删除请带 force 重试`);
    this.name = "HasReferrersError";
  }
}

/**
 * 在已读入的地图快照里反查 nodeId 的父（按各节点 `children` 索引）。
 *
 * 为什么需要：`node.parent` 只有 moveNode 写，addNode 不写（F8），
 * 于是「LLM 建页后移动」时 `node.parent` 为空，旧父的 children 摘不掉。
 * children 树才是前端画树的唯一依据，故以它为准。
 * 地图根的子节点索引在 map.json（不在任何节点的 children 里），此处不返回 "root"。
 */
function findParentInSnapshot(
  snapshot: { nodes: Record<string, { children: string[] }> },
  nodeId: string,
): string | undefined {
  for (const [parentId, node] of Object.entries(snapshot.nodes)) {
    if (parentId !== nodeId && node.children.includes(nodeId)) return parentId;
  }
  return undefined;
}

export class MapService {
  /** Per-user FIFO write lock (concurrency primitive). Delegated to from
   *  {@link withWriteLock}/{@link withWriteLockTimed}/{@link getLockHolder}/
   *  {@link snapshotLocks}. See concurrency/write-lock.ts for the full design. */
  private readonly writeLock: WriteLock;
  /** Version state is scoped by the resolved map directory key (`userId` here). */
  private readonly dataVersionStates = new Map<string, DataVersionState>();
  private _lastDataVersionState: DataVersionState = DEFAULT_DATA_VERSION_STATE;

  /** In-memory content revision counter per user, for frontend sync polling.
   *  Bumped at logical-operation boundaries (chat turn end, direct REST write,
   *  share import) — NOT on every writeNode/writeMap, so polling clients don't
   *  see a half-built tree mid-turn. Intentionally NOT persisted: on backend
   *  restart it resets to 0, and any frontend that cached a value > 0 will see
   *  the mismatch and refresh once (correct, since data may have changed). This
   *  avoids touching the on-disk data schema (no CURRENT_DATA_VERSION bump). */
  private readonly mapRevisions = new Map<string, number>();

  /** The root data directory (exposed so routes can access it for non-MapService operations) */
  readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.writeLock = writeLockForDataDir(dataDir);
  }

  /** Get the data version detected by the most recently accessed map. */
  get detectedDataVersion(): number {
    return this._lastDataVersionState.detectedVersion;
  }

  /** Get migration status for the most recently accessed map. */
  get migrationFailed(): boolean {
    return this._lastDataVersionState.migrationFailed;
  }

  /** Current content revision for a user (default 0). In-memory only. */
  getRevision(userId: string): number {
    return this.mapRevisions.get(userId) ?? 0;
  }

  /** Bump the content revision for a user by 1 and return the new value.
   *  Called at logical-operation boundaries after map data has changed. */
  bumpRevision(userId: string): number {
    const next = (this.mapRevisions.get(userId) ?? 0) + 1;
    this.mapRevisions.set(userId, next);
    return next;
  }

  /** Resolve the most recently accessed version for legacy diagnostics and tests. */
  private get effectiveDataVersion(): number {
    const state = this._lastDataVersionState;
    return state.migrationFailed ? state.detectedVersion : CURRENT_DATA_VERSION;
  }

  private effectiveDataVersionFor(userId: string): number {
    const state = this.dataVersionStates.get(userId) ?? DEFAULT_DATA_VERSION_STATE;
    this._lastDataVersionState = state;
    return state.migrationFailed ? state.detectedVersion : CURRENT_DATA_VERSION;
  }

  private migrationFailedFor(userId: string): boolean {
    const state = this.dataVersionStates.get(userId) ?? DEFAULT_DATA_VERSION_STATE;
    this._lastDataVersionState = state;
    return state.migrationFailed;
  }

  private rememberDataVersionState(userId: string, raw: unknown): DataVersionState {
    const state: DataVersionState = {
      detectedVersion: isRecord(raw) && typeof raw._version === "number" ? raw._version : 1,
      migrationFailed: isRecord(raw) && raw._migration_failed === true,
    };
    this.dataVersionStates.set(userId, state);
    this._lastDataVersionState = state;
    return state;
  }

  private async ensureDataVersionState(userId: string): Promise<DataVersionState> {
    const known = this.dataVersionStates.get(userId);
    if (known) {
      this._lastDataVersionState = known;
      return known;
    }
    const mapPath = this.mapPath(userId);
    if (!(await fse.pathExists(mapPath))) {
      this.dataVersionStates.set(userId, DEFAULT_DATA_VERSION_STATE);
      this._lastDataVersionState = DEFAULT_DATA_VERSION_STATE;
      return DEFAULT_DATA_VERSION_STATE;
    }
    const raw: unknown = await fse.readJson(mapPath);
    return this.rememberDataVersionState(userId, raw);
  }

  /** Serialize write operations for a given user. Delegates to {@link writeLock}.
   *  Reentrant within the same async context; waits forever for the lock. */
  async withWriteLock<T>(userId: string, fn: () => Promise<T>, holderId?: string): Promise<T> {
    return this.writeLock.withWriteLock(userId, fn, holderId);
  }

  /** Same as {@link withWriteLock} but with a bounded wait; rejects with
   *  {@link LockAcquireTimeoutError} on timeout. Delegates to {@link writeLock}.
   *  Optional `signal`: aborting it while queued rejects with AbortError
   *  immediately (application-layer abort channel — see write-lock.ts). */
  async withWriteLockTimed<T>(
    userId: string,
    fn: () => Promise<T>,
    opts: { timeoutMs?: number; holderId?: string; onWait?: (holder: LockHolder | null) => void; signal?: AbortSignal } = {},
  ): Promise<T> {
    return this.writeLock.withWriteLockTimed(userId, fn, opts);
  }

  /** Who currently holds the write lock for this user (if anyone). Delegates to
   *  {@link writeLock}. */
  getLockHolder(userId: string): LockHolder | null {
    return this.writeLock.getLockHolder(userId);
  }

  /** Read-only snapshot of every user's write-lock state, for the debug
   *  dashboard. Delegates to {@link writeLock}. */
  snapshotLocks(): Array<{
    userId: string;
    holding: boolean;
    holderSessionId: string | null;
    acquiredAt: number | null;
    queueLength: number;
  }> {
    return this.writeLock.snapshotLocks();
  }


  private userDir(userId: string): string {
    return path.join(this.dataDir, userId);
  }

  private mapPath(userId: string): string {
    return path.join(this.userDir(userId), "map.json");
  }

  private nodesDir(userId: string): string {
    return path.join(this.userDir(userId), "nodes");
  }

  nodeDir(userId: string, nodeId: string): string {
    return path.join(this.nodesDir(userId), nodeId);
  }

  private nodePath(userId: string, nodeId: string): string {
    return path.join(this.nodeDir(userId, nodeId), "node.json");
  }

  private async cleanupNoteRuntime(userId: string, nodeIds: readonly string[]): Promise<void> {
    try {
      await cleanupNoteRuntimeForDeletedNodes(path.join(this.dataDir, userId), nodeIds);
    } catch (error) {
      logWarn("map-service: cleanup note runtime after delete failed", {
        userId,
        nodeIds,
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private masteryPath(userId: string, nodeId: string): string {
    return path.join(this.nodeDir(userId, nodeId), "mastery.json");
  }

  private trashPath(userId: string): string {
    return path.join(this.nodesDir(userId), "_trash.json");
  }

  private trashDir(userId: string): string {
    return path.join(this.nodesDir(userId), "_trash");
  }

  private inboxPath(userId: string): string {
    return path.join(this.nodesDir(userId), "_inbox.json");
  }

  private orphanPath(userId: string): string {
    return path.join(this.nodesDir(userId), "_orphan.json");
  }

  async readMap(userId: string): Promise<MapRoot> {
    const raw: unknown = await fse.readJson(this.mapPath(userId));
    this.rememberDataVersionState(userId, raw);
    return MapRootSchema.parse(raw);
  }

  async writeMap(userId: string, data: MapRoot): Promise<void> {
    const state = await this.ensureDataVersionState(userId);
    const effectiveDataVersion = state.migrationFailed ? state.detectedVersion : CURRENT_DATA_VERSION;
    const parsed = MapRootSchema.parse({
      ...data,
      _version: effectiveDataVersion,
      _migration_failed: state.migrationFailed ? true : undefined,
    });
    await fse.ensureDir(this.userDir(userId));
    await fse.writeJson(this.mapPath(userId), parsed, { spaces: 2 });
  }

  async readNode(userId: string, nodeId: string): Promise<KnowledgeNode> {
    const state = await this.ensureDataVersionState(userId);
    const effectiveDataVersion = state.migrationFailed ? state.detectedVersion : CURRENT_DATA_VERSION;
    const rawNode = await fse.readJson(this.nodePath(userId, nodeId));
    // Use version-aware schema for parsing (falls back to old schema if migration failed)
    const schema = resolveNodeSchema(effectiveDataVersion);
    // When migration failed, read raw data with old-version schema — no normalization
    // When migration succeeded but individual node wasn't migrated yet, normalize first
    const nodeToParse = state.migrationFailed ? rawNode : upgradeSingleNodeData(rawNode);
    const nodeData = schema.parse(nodeToParse) as KnowledgeNode;

    // Use version-aware mastery schema
    const masterySchema = resolveMasterySchema(effectiveDataVersion);
    let masteryData: Mastery = MasterySchema.parse({});
    try {
      const rawMastery = await fse.readJson(this.masteryPath(userId, nodeId));
      masteryData = masterySchema.parse(rawMastery) as Mastery;
    } catch (err) {
      // mastery.json missing or unparseable — fall back to empty mastery (non-critical)
      logWarn("map-service: readNode — mastery.json unreadable, using empty mastery", { userId, nodeId, err: err instanceof Error ? err.message : String(err) });
    }
    return { ...nodeData, ...masteryData };
  }

  async writeNode(userId: string, node: KnowledgeNode): Promise<void> {
    await this.writeNodeInternal(userId, node, false);
  }

  /**
   * Trusted import path: the caller (package importer) has already validated
   * note manifest/body bytes and assigned a fresh note_uid.
   */
  async writeNodeForImport(userId: string, node: KnowledgeNode): Promise<void> {
    await this.writeNodeInternal(userId, node, true);
  }

  private async writeNodeInternal(
    userId: string,
    node: KnowledgeNode,
    allowNoteCreation: boolean,
  ): Promise<void> {
    const state = await this.ensureDataVersionState(userId);
    const effectiveDataVersion = state.migrationFailed ? state.detectedVersion : CURRENT_DATA_VERSION;
    const nodePath = this.nodePath(userId, node.id);
    let noteUid = node.note_uid;
    if (await fse.pathExists(nodePath)) {
      const existingRaw: unknown = await fse.readJson(nodePath);
      if (isRecord(existingRaw) && existingRaw.node_type === "page:note") {
        if (node.node_type !== "page:note" || typeof existingRaw.note_uid !== "string") {
          throw new Error(`map-service: note identity for "${node.id}" cannot be changed`);
        }
        if (noteUid !== undefined && noteUid !== existingRaw.note_uid) {
          throw new Error(`map-service: note_uid for "${node.id}" is immutable`);
        }
        noteUid = existingRaw.note_uid;
      } else if (node.node_type === "page:note") {
        throw new Error(`map-service: an existing non-note node "${node.id}" cannot become a note`);
      }
    } else if (node.node_type === "page:note" && !allowNoteCreation) {
      throw new Error("map-service: notes must be created through addNoteNode");
    }
    const nodeForWrite = node.node_type === "page:note" ? { ...node, note_uid: noteUid } : node;
    // Split mastery fields by version: V3 includes quiz_count, last_quiz_at, concepts
    const { mastery, last_topic, first_learn, last_review,
            quiz_count, last_quiz_at, concepts, guidance, ...nodeData } = nodeForWrite as KnowledgeNode & Partial<MasteryV3>;
    const schema = resolveNodeSchema(effectiveDataVersion);

    // V7+: guidance is embedded in node.json. When a caller constructs a node object
    // without going through readNode (so `guidance` is undefined), preserve the
    // existing on-disk guidance instead of letting the schema default (null) wipe it.
    let guidanceToWrite: NodeGuidance | null | undefined = guidance;
    if (effectiveDataVersion >= 7 && guidanceToWrite === undefined) {
      try {
        const existingRaw = await fse.readJson(this.nodePath(userId, node.id)) as { guidance?: NodeGuidance | null };
        guidanceToWrite = existingRaw.guidance ?? null;
      } catch (err) {
        // existing node.json unreadable — default guidance to null (non-critical)
        logWarn("map-service: writeNode — existing node.json unreadable, guidance defaults to null", { userId, nodeId: node.id, err: err instanceof Error ? err.message : String(err) });
        guidanceToWrite = null;
      }
    }

    const parsed = schema.parse({
      ...nodeData,
      ...(effectiveDataVersion >= 7 ? { guidance: guidanceToWrite ?? null } : {}),
      _version: effectiveDataVersion,
    }) as KnowledgeNode;
    await fse.ensureDir(this.nodeDir(userId, parsed.id));
    // 原子发布：同目录 tmp 写完后 rename 覆盖（与 TaskBatch §6 同模式）。
    // 根因：直写 writeJson 时并发读会抓到半截 JSON（C7 变体A 高负载 flaky 红）。
    // mastery.json 读侧有 fail-open 兜底（不可读→空 mastery），只原子化 node.json。
    const nodeDir = this.nodeDir(userId, parsed.id);
    const tmpPath = path.join(
      nodeDir,
      `node.json.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    );
    try {
      await fse.writeJson(tmpPath, parsed, { spaces: 2 });
      await atomicRename(tmpPath, this.nodePath(userId, parsed.id));
    } finally {
      // 发布失败残留 tmp：尽力清（不清也无害：目录扫描只认 .html/node.json）。
      await fse.remove(tmpPath).catch(() => {});
    }

    // Use version-aware mastery schema for writing
    const masterySchema = resolveMasterySchema(effectiveDataVersion);
    const masteryObj: Record<string, unknown> = {
      mastery, last_topic, first_learn, last_review,
      _version: effectiveDataVersion,
    };
    if (effectiveDataVersion >= 3) {
      masteryObj.quiz_count = quiz_count ?? 0;
      masteryObj.last_quiz_at = last_quiz_at;
      masteryObj.concepts = concepts ?? [];
    }
    await fse.writeJson(
      this.masteryPath(userId, parsed.id),
      masterySchema.parse(masteryObj),
      { spaces: 2 }
    );
  }

  /** Load the full tree: root + all nodes resolved recursively, with has_html/html_files runtime field */
  async readFullMap(userId: string): Promise<MapRoot & { nodes: Record<string, KnowledgeNode & {
    has_html: boolean;
    has_note: boolean;
    html_file?: string;
    html_files: string[];
    is_link: boolean;
    target_label?: string;
    note_source_id?: string;
  }> }> {
    let root: MapRoot;
    try {
      root = await this.readMap(userId);
    } catch {
      logWarn("map-service: map.json not found, initializing default template", { userId });
      await this.initUser(userId, DEFAULT_SUBJECTS);
      root = await this.readMap(userId);
    }
    const nodes: Record<string, KnowledgeNode & {
      has_html: boolean;
      has_note: boolean;
      html_file?: string;
      html_files: string[];
      is_link: boolean;
      target_label?: string;
      note_source_id?: string;
    }> = {};
    const visited = new Set<string>();

    const loadNode = async (nodeId: string) => {
      if (visited.has(nodeId)) return;
      visited.add(nodeId);
      try {
        const node = await this.readNode(userId, nodeId);
        const nodeDir = this.nodeDir(userId, nodeId);
        const htmlFiles = await findHtmlFiles(nodeDir);
        // 「用户看到哪一页」唯一事实来源：V14 起 `primary_html_file` 优先，缺失/失效回落派生
        const primary = pickBoundOrDerivedPrimary(node, htmlFiles, nodeId);
        if (isBoundPrimaryStale(node, htmlFiles)) {
          logWarn("map-service: primary_html_file 指向不存在的文件，已回落派生显示页", {
            userId,
            nodeId,
            bound: node.primary_html_file,
            derived: primary,
          });
        } else if (
          (node._version ?? 0) >= CURRENT_DATA_VERSION &&
          node.primary_html_file === null &&
          htmlFiles.length > 0
        ) {
          // 半迁移状态（写盘成功但回填没跑到）：读侧仍能工作，但要可搜索
          logWarn("map-service: 节点已有页面但 primary_html_file 仍为 null（半迁移状态）", {
            userId,
            nodeId,
            htmlFiles,
          });
        }
        nodes[nodeId] = {
          ...node,
          has_html: htmlFiles.length > 0,
          has_note: node.node_type === "page:note",
          html_file: primary ?? undefined,
          html_files: htmlFiles,
          is_link: false,
          ...(node.node_type === "page:note" ? { note_source_id: node.id } : {}),
        };
        for (const childId of node.children) {
          await loadNode(childId);
        }
      } catch {
        logWarn("map-service: readFullMap skipping unreadable node", { userId, nodeId });
      }
    };

    for (const child of root.children) {
      await loadNode(child.id);
    }

    // V15 软链接代理（读侧派生，不写盘）：link 的页面/进度取自 target，
    // label 保留自身别名（另给 target_label 供 UI 显示"→目标"）。
    for (const [id, n] of Object.entries(nodes)) {
      if (!isLinkNode(n)) continue;
      const targetId = n.link_target as unknown as string;
      const target = nodes[targetId];
      if (target && !isLinkNode(target)) {
        n.has_html = target.has_html;
        n.has_note = target.has_note;
        n.html_file = target.html_file;
        n.html_files = [...target.html_files];
        n.note_uid = target.has_note ? target.note_uid : undefined;
        n.note_source_id = target.has_note ? (target.note_source_id ?? target.id) : undefined;
        n.status = target.status;
        n.mastery = target.mastery;
        n.last_topic = target.last_topic;
        n.first_learn = target.first_learn;
        n.last_review = target.last_review;
        n.is_link = true;
        n.target_label = target.label;
      } else {
        // 孤儿 link（目标缺失）：不可开页，前端置灰；删它不提示，可恢复（目标补齐后自动恢复）
        logWarn("map-service: readFullMap link_target 缺失或非法，link 置空代理", {
          userId,
          nodeId: id,
          link_target: targetId,
        });
        n.has_html = false;
        n.has_note = false;
        n.html_file = undefined;
        n.html_files = [];
        n.note_uid = undefined;
        n.note_source_id = undefined;
        n.is_link = true;
      }
    }
    return { ...root, nodes };
  }

  /** Compute map statistics: node count, page count, and status distribution.
   *  Reuses readFullMap to avoid an additional disk read. */
  async getStats(userId: string): Promise<{
    nodeCount: number;
    pageCount: number;
    nodesByStatus: Record<string, number>;
  }> {
    const fullMap = await this.readFullMap(userId);
    const nodes = Object.values(fullMap.nodes);

    const nodesByStatus: Record<string, number> = {};
    let pageCount = 0;

    for (const node of nodes) {
      const status = node.status;
      nodesByStatus[status] = (nodesByStatus[status] ?? 0) + 1;
      if (node.has_html) pageCount++;
    }

    return {
      nodeCount: nodes.length,
      pageCount,
      nodesByStatus,
    };
  }

  /** Add a new node to the tree: create node folder + update parent's children.
   *  Accepts Partial<KnowledgeNode> so callers don't need to include `guidance`
   *  (new nodes never have guidance yet — it's filled in as null here). */
  async addNode(
    userId: string,
    parentId: string,
    node: Omit<Partial<KnowledgeNode>, "link_target"> & { id: string; label: string },
  ): Promise<void> {
    if (node.node_type === "page:note" || node.note_uid !== undefined) {
      throw new Error("map-service: notes must be created through addNoteNode");
    }
    await this.addNodeInternal(userId, parentId, node);
  }

  /** Create note metadata through the dedicated note service boundary. */
  async addNoteNode(
    userId: string,
    parentId: string,
    node: Omit<Partial<KnowledgeNode>, "link_target"> & {
      id: string;
      label: string;
      node_type: "page:note";
      note_uid: string;
    },
  ): Promise<void> {
    await this.readMap(userId);
    if (this.migrationFailedFor(userId) || this.effectiveDataVersionFor(userId) < 17) {
      throw new Error("map-service: note nodes require a successfully migrated V17 map");
    }
    if (!NODE_ID_RE.test(node.id) || node.id === "root") {
      throw new Error(`map-service: invalid note node id "${node.id}"`);
    }
    await this.addNodeInternal(userId, parentId, node, { rejectExisting: true, allowNoteCreation: true });
  }

  private async addNodeInternal(
    userId: string,
    parentId: string,
    node: Omit<Partial<KnowledgeNode>, "link_target"> & { id: string; label: string },
    options: { rejectExisting?: boolean; allowNoteCreation?: boolean } = {},
  ): Promise<void> {
    await this.ensureDataVersionState(userId);
    if (node.id === "root") {
      throw new Error(`map-service: addNode refuses reserved id "root"`);
    }
    if ((node as { link_target?: unknown }).link_target != null) {
      throw new Error("map-service: addNode does not accept link_target; use addLinkNode");
    }

    const fullNode: KnowledgeNode = {
      ...node,
      status: node.status ?? "unvisited",
      children: node.children ?? [],
      relations: node.relations ?? [],
      level: node.level ?? "general",
      tags: node.tags ?? [],
      node_type: node.node_type ?? "knowledge",
      html_files: node.html_files ?? [],
      primary_html_file: node.primary_html_file ?? null,
      link_target: null,
      guidance: node.guidance ?? null,
      _version: node._version ?? this.effectiveDataVersionFor(userId),
    };

    await this.withWriteLock(userId, async () => {
      if (options.rejectExisting && await fse.pathExists(this.nodeDir(userId, node.id))) {
        throw new Error(`map-service: node id "${node.id}" already exists`);
      }
      let parent: KnowledgeNode | undefined;
      if (parentId !== "root") {
        try {
          parent = await this.readNode(userId, parentId);
        } catch (err) {
          throw new Error(`map-service: parent node "${parentId}" does not exist`, { cause: err });
        }
        if (parent && isLinkNode(parent)) {
          throw new Error(`map-service: soft-link "${parent.label}" is a leaf and cannot contain nodes`);
        }
      }

      await this.writeNodeInternal(userId, fullNode, options.allowNoteCreation === true);
      if (parentId === "root") {
        const map = await this.readMap(userId);
        if (!map.children.some((child) => child.id === node.id)) {
          map.children.push({ id: node.id, label: node.label, ref: `nodes/${node.id}/node.json` });
        }
        await this.writeMap(userId, map);
      } else if (parent) {
        if (!parent.children.includes(node.id)) parent.children.push(node.id);
        await this.writeNode(userId, parent);
      }
      await this.clearResolvedLinkOrphansFor(userId, new Set([node.id]));
    });
  }

  /** Write an HTML file to a node directory and update the html_files list in node.json.
   *
   *  不变量（bug: `update_node` 隐式新建页面导致绑定漂移）：一次写入**不得改变**
   *  `findPrimaryHtmlFile()` 的结果 —— 即"用户看到的页面"。数据显示页面是读时派生的
   *  （`{nodeId}.html` 优先，否则字母序第一），所以新增一个会成为展示页的文件必须在
   *  调用点显式声明（例如合并时把整合页写成 `{merged_node_id}.html`）。
   *
   *  检查在建页**之前**完成：被拒绝的写入不落盘、不留半个文件。 */
  async addHtmlFile(
    userId: string,
    nodeId: string,
    filename: string,
    content: string,
    opts: { allowBindingChange?: boolean } = {},
  ): Promise<void> {
    await this.addHtmlFiles(userId, nodeId, [{ filename, content }], opts);
  }

  /** 批量写入页面文件（同一把写锁内完成）。
   *  `html_files` **只登记本次写入的文件名**，不做目录重扫 —— 目录里的历史孤儿页
   *  不会被"升格"为页面（`findHtmlFiles` 重扫会把任何 html 都当成页面，与本次事故同型）。 */
  async addHtmlFiles(
    userId: string,
    nodeId: string,
    files: ReadonlyArray<{ filename: string; content: string | Buffer }>,
    opts: { allowBindingChange?: boolean } = {},
  ): Promise<void> {
    if (files.length === 0) return;
    await this.withWriteLock(userId, async () => {
      // V15 link 无独立页面：直接拒绝（提示去真节点编辑），不落盘、不留半个文件
      const target = await this.readNode(userId, nodeId).catch(() => null);
      if (target?.node_type === "page:note") {
        throw new Error(`map-service: note node "${nodeId}" cannot receive HTML pages`);
      }
      if (target && isLinkNode(target)) {
        throw new Error(`map-service: 软链接「${target.label}」无独立页面，请去真节点「${target.link_target}」编辑`);
      }
      const nodeDir = this.nodeDir(userId, nodeId);
      await fse.ensureDir(nodeDir);

      if (!opts.allowBindingChange) {
        const diskFiles = await findHtmlFiles(nodeDir);
        const currentPrimary = pickPrimaryHtmlFile(diskFiles, nodeId);
        const nextFiles = [...new Set([...diskFiles, ...files.map((f) => f.filename)])].sort();
        const nextPrimary = pickPrimaryHtmlFile(nextFiles, nodeId);
        if (currentPrimary !== null && nextPrimary !== null && currentPrimary !== nextPrimary) {
          throw new BindingChangeError({ nodeId, before: currentPrimary, after: nextPrimary });
        }
      }

      for (const file of files) {
        // 纵深防御：`..` 段或绝对路径一律拒绝（读侧过滤 + NODE_ID_RE 本应已挡住，
        // 此处是最后一道写盘逃逸闸；agents/path-guard 是工具层全套，此处只做导入写盘最小判定，
        // 避免 services → agents 的层间循环依赖）。
        // 绝对路径判定必须**跨平台**（`C:\x.html` 在 macOS 上不是绝对路径，会漏判被写进盘内）——
        // 见 ../path-safety.ts。
        if (file.filename.split(/[/\\]/).includes("..") || isAbsoluteAnyPlatform(file.filename)) {
          throw new Error(`拒绝写入非法文件名 "${file.filename}"`);
        }
        await fse.writeFile(path.join(nodeDir, file.filename), file.content);
      }

      const node = await this.readNode(userId, nodeId);
      for (const file of files) {
        if (!node.html_files.includes(file.filename)) {
          node.html_files.push(file.filename);
        }
      }
      await this.writeNode(userId, node);
    });
  }

  /**
   * 把一个**顶层**页面移入 `nodes/{id}/archive/` 并从 `html_files` 摘除。
   *
   * 语义（plan/tmp/2026-09-19-html-archive-design.md §4.3）：
   *  · **默认拒绝归档"当前展示页"**（抛 `PrimaryPageArchiveError`）——归档的意义是清理，
   *    不是换页；要换页请先用 `update_node` + `switch_display_page` 把新页写到顶层；
   *  · **幂等**：源不在顶层且 `archive/` 已有同名 ⇒ `{ archived: false, skipReason: "already-archived" }`；
   *    源既不在顶层也不在 archive ⇒ `skipReason: "source-missing"`（不抛，便于迁移脚本跳过）；
   *  · 目标名唯一化：`archive/` 已有同名 ⇒ `{base}-{n}.html`，两份都保留；
   *  · **写后断言 fail-closed**：归档完成后若顶层主文件与归档前不一致（且未显式允许），
   *    把文件移回原位并抛错；
   *  · `allowBindingChange: true` 时才允许改变展示页（含把唯一页面归档掉 ⇒ 节点变成无页面），并 `logWarn` 留痕。
   */
  async archiveHtmlFile(
    userId: string,
    nodeId: string,
    filename: string,
    opts: { allowBindingChange?: boolean } = {},
  ): Promise<ArchivePageResult> {
    const [result] = await this.archiveHtmlFiles(userId, nodeId, [filename], opts);
    return result;
  }

  /** 批量归档（同一把写锁内完成；任一步失败则把已移动的文件**全部移回**再抛错）。 */
  async archiveHtmlFiles(
    userId: string,
    nodeId: string,
    filenames: readonly string[],
    opts: { allowBindingChange?: boolean } = {},
  ): Promise<ArchivePageResult[]> {
    return this.withWriteLock(userId, async () => {
      // V15 link 无独立页面：归档无意义，直接拒绝
      const target = await this.readNode(userId, nodeId).catch(() => null);
      if (target?.node_type === "page:note") {
        throw new Error(`map-service: note node "${nodeId}" cannot archive HTML pages`);
      }
      if (target && isLinkNode(target)) {
        throw new Error(`map-service: 软链接「${target.label}」无独立页面，无需归档`);
      }
      const nodeDir = this.nodeDir(userId, nodeId);
      const diskFiles0 = await findHtmlFiles(nodeDir);
      // 展示页必须按**真实规则**判定（有效绑定优先，失效/缺席回落派生），否则守卫双向出错：
      // 误拒"归档备份页"、放过"归档真展示页"（见 html-archive.ts 的 planArchive 注释）。
      // node.json 读不到时降级为派生规则（历史迁移脚本对半成品目录的容忍语义不变）。
      let boundPrimary: string | null = null;
      try {
        boundPrimary = (await this.readNode(userId, nodeId)).primary_html_file ?? null;
      } catch {
        logWarn("map-service: archiveHtmlFiles — node.json 不可读，展示页按派生规则判定", { userId, nodeId });
      }
      const primaryBefore = pickBoundOrDerivedPrimary({ primary_html_file: boundPrimary }, diskFiles0, nodeId);

      let working = [...diskFiles0];
      const usedNames = new Set(await findArchivedHtmlFiles(nodeDir));
      const results: ArchivePageResult[] = [];
      const moved: Array<{ from: string; to: string; filename: string }> = [];

      try {
        for (const filename of filenames) {
          const plan = planArchive(working, nodeId, filename, [...usedNames], boundPrimary);
          if (!plan.isTopLevel) {
            // 幂等 / 源缺失：不抛错，交给调用方决定怎么汇报
            results.push({
              nodeId,
              filename,
              archived: false,
              skipReason: plan.alreadyArchived ? "already-archived" : "source-missing",
              htmlFiles: [...working],
              primaryBefore,
              primaryAfter: primaryBefore,
            });
            continue;
          }
          if (plan.bindingChanges && !opts.allowBindingChange) {
            throw new PrimaryPageArchiveError({
              nodeId,
              filename,
              currentPrimary: plan.currentPrimary,
              nextPrimary: plan.nextPrimary,
            });
          }

          await fse.ensureDir(archiveDirOf(nodeDir));
          let destName = filename;
          if (usedNames.has(destName)) {
            const base = filename.replace(/\.html$/i, "");
            let idx = 2;
            while (usedNames.has(`${base}-${idx}.html`)) idx++;
            destName = `${base}-${idx}.html`;
          }
          const from = path.join(nodeDir, filename);
          const to = path.join(archiveDirOf(nodeDir), destName);
          await fse.move(from, to); // 同卷 rename：原子性最好
          usedNames.add(destName);
          moved.push({ from, to, filename });
          working = working.filter((f) => f !== filename);
          results.push({
            nodeId,
            filename,
            archived: true,
            htmlFiles: [...working],
            primaryBefore: plan.currentPrimary,
            primaryAfter: plan.nextPrimary,
          });
        }

        // 写后断言（fail-closed）：防"并发 / 未来规则分歧"导致展示页被顺手换掉
        const primaryAfter = pickBoundOrDerivedPrimary(
          { primary_html_file: boundPrimary },
          await findHtmlFiles(nodeDir),
          nodeId,
        );
        if (!opts.allowBindingChange && primaryAfter !== primaryBefore) {
          throw new Error(
            `archive post-check failed: primary page changed ${primaryBefore ?? "null"} → ${primaryAfter ?? "null"}`,
          );
        }

        if (moved.length > 0) {
          const node = await this.readNode(userId, nodeId);
          const archivedNames = moved.map((m) => m.filename);
          // 只摘被归档的条目，不做磁盘重扫（重扫会把历史孤儿"升格"为页面）
          node.html_files = node.html_files.filter((f) => !archivedNames.includes(f));
          await this.writeNode(userId, node);
        }

        if (opts.allowBindingChange && moved.length > 0 && primaryAfter !== primaryBefore) {
          logWarn("map-service: 归档改变了展示页", {
            userId,
            nodeId,
            filenames: moved.map((m) => m.filename),
            before: primaryBefore,
            after: primaryAfter,
          });
        }

        return results.map((r) => (r.archived ? { ...r, primaryAfter } : r));
      } catch (err) {
        // 回滚：把已移动的文件移回顶层（尽力而为，逐个留痕）
        for (const m of [...moved].reverse()) {
          try {
            await fse.move(m.to, m.from);
          } catch (rollbackErr) {
            logWarn("map-service: 归档回滚失败（文件需人工处理）", {
              userId,
              nodeId,
              from: m.from,
              to: m.to,
              err: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
            });
          }
        }
        throw err;
      }
    });
  }

  /**
   * 认领磁盘顶层的**孤儿页面**（A4 的无损修复分支，与 `archiveHtmlFiles` 的丢弃分支对称）。
   *
   * 语义：
   *  · 把"磁盘有、`html_files` 没登记"的文件登记进 `html_files`（只登记，不重扫目录——
   *    重扫会把其它历史孤儿一起"升格"）；
   *  · **认领永不换页**：只有当被认领文件就是当前展示页时才把 `primary_html_file` 显式写成它
   *    （读侧本来就回落显示它 ⇒ 用户看到的页面不变）。`setPrimary:true` 而展示页不在认领清单里
   *    ⇒ 抛 `PageAdoptError(primary-not-adopted)`；
   *  · **全有或全无**：先全校验（存在 / 未登记 / 名字可被路由服务）再动手，任一不合格整批拒绝，
   *    避免"一半登记一半没登记"的新中间态；
   *  · **写后断言 fail-closed**：展示页变了就把 node.json 原样写回并抛错（node.json 是唯一被改的东西）。
   */
  async adoptHtmlFiles(
    userId: string,
    nodeId: string,
    filenames: readonly string[],
    opts: { setPrimary?: boolean } = {},
  ): Promise<AdoptPageResult> {
    return this.withWriteLock(userId, async () => {
      const nodeDir = this.nodeDir(userId, nodeId);
      const nodeBefore = await this.readNode(userId, nodeId);
      if (nodeBefore.node_type === "page:note") {
        throw new Error(`map-service: note node "${nodeId}" cannot adopt HTML pages`);
      }
      if (isLinkNode(nodeBefore)) {
        throw new Error(`map-service: soft link "${nodeBefore.label}" has no independent HTML page`);
      }
      const registeredBefore = [...(nodeBefore.html_files ?? [])];
      const boundBefore = nodeBefore.primary_html_file ?? null;
      const diskFiles0 = await findHtmlFiles(nodeDir);

      for (const filename of filenames) {
        const plan = planAdopt({
          files: diskFiles0,
          nodeId,
          filename,
          registered: registeredBefore,
          boundPrimary: boundBefore,
        });
        if (!plan.onDisk) throw new PageAdoptError({ nodeId, filename, reason: "source-missing" });
        if (plan.alreadyRegistered) throw new PageAdoptError({ nodeId, filename, reason: "already-registered" });
        if (!plan.reachableName) throw new PageAdoptError({ nodeId, filename, reason: "unreachable-name" });
      }

      const toAdopt = [...new Set(filenames)].sort();
      const decision = planAdoptBinding({
        files: diskFiles0,
        nodeId,
        adopted: toAdopt,
        boundPrimary: boundBefore,
        setPrimary: opts.setPrimary,
      });
      if (decision.refused) {
        throw new PageAdoptError({ nodeId, filename: toAdopt[0] ?? "", reason: "primary-not-adopted" });
      }

      const displayBefore = pickBoundOrDerivedPrimary({ primary_html_file: boundBefore }, diskFiles0, nodeId);
      const htmlFilesAfter = [...registeredBefore, ...toAdopt.filter((f) => !registeredBefore.includes(f))];
      await this.writeNode(userId, {
        ...nodeBefore,
        html_files: htmlFilesAfter,
        ...(decision.writeBinding ? { primary_html_file: decision.nextPrimary } : {}),
      });

      const displayAfter = pickBoundOrDerivedPrimary(
        { primary_html_file: decision.writeBinding ? decision.nextPrimary : boundBefore },
        await findHtmlFiles(nodeDir),
        nodeId,
      );
      if (displayAfter !== displayBefore) {
        await this.writeNode(userId, nodeBefore);
        throw new Error(
          `adopt post-check failed: primary page changed ${displayBefore ?? "null"} → ${displayAfter ?? "null"}`,
        );
      }
      return {
        nodeId,
        filenames: toAdopt,
        htmlFiles: htmlFilesAfter,
        primaryBefore: displayBefore,
        primaryAfter: displayAfter,
        bindingWritten: decision.writeBinding,
      };
    });
  }

  /** Update node status and timestamps */
  async updateNodeStatus(userId: string, nodeId: string, status: KnowledgeNode["status"]): Promise<KnowledgeNode> {
    await this.withWriteLock(userId, async () => {
      const node = await this.readNode(userId, nodeId);
      node.status = status;
      if (status === "need_review" || status === "mastered") {
        node.last_review = new Date().toISOString();
      }
      await this.writeNode(userId, node);
    });
    return this.readNode(userId, nodeId);
  }

  /** Rename a node's label (display name) without changing its id.
   *  Non-root nodes only need node.json updated (parent.children stores ids, not labels).
   *  Root-level nodes also have a label copy in map.json's children entries, which is synced. */
  async renameNodeLabel(userId: string, nodeId: string, newLabel: string): Promise<void> {
    await this.withWriteLock(userId, async () => {
      const fullMap = await this.readFullMap(userId);
      if (!fullMap.nodes[nodeId]) throw new Error(`node "${nodeId}" not found`);
      const node = await this.readNode(userId, nodeId);
      node.label = newLabel;
      await this.writeNode(userId, node);

      // Root-level nodes appear in map.json children with { id, label, ref } — sync the label.
      if (!node.parent) {
        const map = await this.readMap(userId);
        const entry = map.children.find((c) => c.id === nodeId);
        if (entry && entry.label !== newLabel) {
          entry.label = newLabel;
          await this.writeMap(userId, map);
        }
      }
    });
  }

  /** Change a node's id (and optionally its label atomically).
   *
   *  This is a relink operation with the same blast radius as moveNode/cloneSubtree:
   *  node directory is moved, parent.children / map.json entries / direct children's
   *  parent field / relations references / html-file URLs / wrongbook & quiz-evaluation
   *  id references are all rewritten. Reuses the cloneSubtree remap helpers.
   *
   *  Throws if oldId is missing, newId is illegal (NODE_ID_RE) or already taken. */
  async renameNodeId(
    userId: string,
    oldId: string,
    newId: string,
    newLabel?: string,
  ): Promise<{ oldId: string; newId: string }> {
    if (!NODE_ID_RE.test(newId)) {
      throw new Error(`illegal new node id "${newId}" (must match /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/)`);
    }
    if (oldId === newId) {
      // Nothing to relink; still apply label if provided.
      if (newLabel !== undefined) await this.renameNodeLabel(userId, oldId, newLabel);
      return { oldId, newId };
    }

    return this.withWriteLock(userId, async () => {
      const fullMap = await this.readFullMap(userId);
      const allNodes = fullMap.nodes;
      const node = allNodes[oldId];
      if (!node) throw new Error(`node "${oldId}" not found`);
      if (allNodes[newId]) throw new Error(`new node id "${newId}" already exists`);

      const oldDir = this.nodeDir(userId, oldId);
      const newDir = this.nodeDir(userId, newId);
      const idMap = new Map<string, string>([[oldId, newId]]);

      // 1. Move the whole node directory (html files, wrongbook.json, quiz-evaluation.json,
      //    mastery.json all travel with it). A leftover orphan directory at newDir (e.g. from
      //    a prior crashed edit or a map.json rollback that left files on disk) would make
      //    fse.move fail with "dest already exists" — remove such orphans first. A live node
      //    at newId was already rejected by the allNodes[newId] check above.
      if (await fse.pathExists(newDir)) {
        await fse.remove(newDir);
      }
      await fse.move(oldDir, newDir, { overwrite: false });

      // 2. Update the moved node.json: id (and label if provided).
      const movedNode = await this.readNode(userId, newId);
      movedNode.id = newId;
      if (newLabel !== undefined) movedNode.label = newLabel;
      await this.writeNode(userId, movedNode);

      // 3. Parent linkage: update parent.children and/or map.json root entry.
      // `node.parent` 只有 moveNode 会写（addNode 不写，见 moveNode 的 F8 注释）——
      // 只看该字段会把"无 parent 字段的普通子节点"误判成一级节点，旧父的 children
      // 永远不改，改名后节点从整图消失。改以 children 树反查为准，声明字段仅作补充
      // （覆盖"声明了但树里没有"的历史脏数据；读不到的父节点跳过并记日志）。
      const treeParentIds = new Set<string>();
      for (const [id, n] of Object.entries(allNodes)) {
        if (id === oldId) continue;
        if (Array.isArray(n.children) && n.children.includes(oldId)) treeParentIds.add(id);
      }
      if (movedNode.parent) treeParentIds.add(movedNode.parent);
      const map = await this.readMap(userId);
      const rootEntry = map.children.find((c) => c.id === oldId);
      if (rootEntry) {
        rootEntry.id = newId;
        rootEntry.ref = `nodes/${newId}/node.json`;
        if (newLabel !== undefined) rootEntry.label = newLabel;
        await this.writeMap(userId, map);
      }
      for (const pid of treeParentIds) {
        try {
          const parent = await this.readNode(userId, pid);
          if (parent.children.includes(oldId)) {
            parent.children = parent.children.map((c) => (c === oldId ? newId : c));
            await this.writeNode(userId, parent);
          }
        } catch {
          logWarn("map-service: renameNodeId skipping missing parent", { userId, oldId, parentId: pid });
        }
      }

      // 4. Direct children: their parent field points at oldId → rewrite to newId.
      for (const childId of movedNode.children) {
        try {
          const child = await this.readNode(userId, childId);
          if (child.parent === oldId) {
            child.parent = newId;
            await this.writeNode(userId, child);
          }
        } catch {
          logWarn("map-service: renameNodeId skipping missing child", { userId, oldId, childId });
        }
      }

      // 5. Relations: any node referencing oldId in relations[].rewrite to newId.
      for (const id of Object.keys(allNodes)) {
        if (id === oldId) continue;
        const n = allNodes[id];
        if (Array.isArray(n.relations) && n.relations.includes(oldId)) {
          const refreshed = await this.readNode(userId, id);
          refreshed.relations = refreshed.relations.map((r) => (r === oldId ? newId : r));
          await this.writeNode(userId, refreshed);
        }
      }

      // 5b. V15 link 指针：指向 oldId 的 link 跟着改指 newId（否则改名即制造悬空引用）。
      for (const [id, n] of Object.entries(allNodes)) {
        if (id === oldId) continue;
        if (isLinkNode(n) && n.link_target === oldId) {
          try {
            const linkNode = await this.readNode(userId, id);
            linkNode.link_target = newId;
            await this.writeNode(userId, linkNode);
          } catch {
            logWarn("map-service: renameNodeId skipping unreadable link", { userId, oldId, linkId: id });
          }
        }
      }

      // 6. HTML files: rewrite /api/pages/{userId}/{oldId}/ URLs to newId.
      for (const htmlFile of movedNode.html_files) {
        try {
          const filePath = path.join(newDir, htmlFile);
          const content = await fse.readFile(filePath, "utf-8");
          const remapped = remapHtmlUrls(content, idMap, userId);
          if (remapped !== content) {
            await fse.writeFile(filePath, remapped, "utf-8");
          }
        } catch {
          logWarn("map-service: renameNodeId skipping unreadable html", { userId, oldId, htmlFile });
        }
      }

      // 7. wrongbook.json / quiz-evaluation.json: remap id references inside.
      for (const jsonFile of ["wrongbook.json", "quiz-evaluation.json"] as const) {
        try {
          const jsonPath = path.join(newDir, jsonFile);
          if (await fse.pathExists(jsonPath)) {
            const raw = await fse.readFile(jsonPath, "utf-8");
            const remapped = remapExtraJsonIds(raw, idMap);
            await fse.writeFile(jsonPath, remapped, "utf-8");
          }
        } catch {
          logWarn("map-service: renameNodeId skipping unreadable extra json", { userId, oldId, jsonFile });
        }
      }

      return { oldId, newId };
    });
  }

  /** Move a node to a new parent. Reuses cycle detection from path-guard.
   *  Returns { oldParentId } for caller reference.
   *  @param holderId  Optional lock-holder identifier (e.g. "rest-edit" or a
   *    sessionId) recorded while the lock is held, surfaced via getLockHolder
   *    so a queued operation can show "X is modifying". */
  async moveNode(userId: string, nodeId: string, newParentId: string, holderId?: string): Promise<{ oldParentId?: string }> {
    return this.withWriteLock(userId, async () => {
      const node = await this.readNode(userId, nodeId);
      const fullMap = await this.readFullMap(userId);

      // Validate new parent exists (unless "root")
      if (newParentId !== "root" && !fullMap.nodes[newParentId]) {
        throw new Error(`new parent node "${newParentId}" not found`);
      }
      // V15: 软链接是叶子，不能在其下挂节点（link 自身可被移动）
      if (newParentId !== "root" && isLinkNode(fullMap.nodes[newParentId])) {
        throw new Error(`软链接「${fullMap.nodes[newParentId].label}」是叶子，不能在其下挂节点`);
      }
      // Cycle detection: moving a node under its own descendant would create a loop
      if (wouldCreateCycle(nodeId, newParentId, fullMap.nodes)) {
        throw new Error("move would create a cycle");
      }

      // 原父判定：`node.parent` 只有 moveNode 会写（addNode 不写，见 F8），
      // 因此「addNode 建出来的节点再 moveNode」时该字段为空 —— 旧父的 children 不会被摘除，
      // 节点同时留在新旧父的 children 里（前端画两遍，数量守恒被破坏）。
      // 以 children 树为准找出真实旧父；两个来源不一致时都清理（自愈历史脏数据）。
      const declaredParentId = node.parent;
      const treeParentId = findParentInSnapshot(fullMap, nodeId);
      const oldParentId = treeParentId ?? declaredParentId;
      const staleParentIds = [declaredParentId, treeParentId].filter(
        (p, i, arr): p is string => !!p && p !== "root" && p !== newParentId && arr.indexOf(p) === i,
      );

      // Update node's parent
      node.parent = newParentId === "root" ? undefined : newParentId;
      await this.writeNode(userId, node);

      // Add to new parent's children
      if (newParentId === "root") {
        const map = await this.readMap(userId);
        if (!map.children.some((c) => c.id === nodeId)) {
          map.children.push({ id: node.id, label: node.label, ref: `nodes/${node.id}/node.json` });
          await this.writeMap(userId, map);
        }
      } else {
        const newParent = await this.readNode(userId, newParentId);
        if (!newParent.children.includes(nodeId)) {
          newParent.children.push(nodeId);
          await this.writeNode(userId, newParent);
        }
      }

      // Remove from old parent's children.
      // 一级节点的判定：parent 缺失，或历史/导入数据把它写成字面量 "root"。
      // 若把 "root" 当成真实节点 id，readNode 会抛错并被下面的 catch 吞掉，
      // map.json 的顶层索引就永远不清理 —— 节点会同时出现在一级和真实父节点
      // 下，前端 buildTree 把它画两次。
      for (const staleParentId of staleParentIds) {
        try {
          const oldParent = await this.readNode(userId, staleParentId);
          oldParent.children = oldParent.children.filter((c) => c !== nodeId);
          await this.writeNode(userId, oldParent);
        } catch {
          logWarn("map-service: moveNode old parent missing", { userId, nodeId, oldParentId: staleParentId });
        }
      }
      if (!declaredParentId || declaredParentId === "root") {
        // Was root-level: remove from map.json
        try {
          const map = await this.readMap(userId);
          map.children = map.children.filter((c) => c.id !== nodeId);
          await this.writeMap(userId, map);
        } catch {
          logWarn("map-service: moveNode failed to update map.json for old parent", { userId, nodeId });
        }
      }

      return { oldParentId };
    }, holderId);
  }

  /**
   * 重排某父节点下的子节点顺序（**只重排，不增删**）。
   *
   * `desiredOrder` 必须是当前 `children` 的**置换**：长度相同、集合相同、无重复。
   * 不满足即抛错（fail-fast）——顺序修正永远不该"顺手"改变成员集合，
   * 增删子节点走 addNode / moveNode / deleteNode。
   *
   * 幂等：顺序已一致时不写盘，返回 false。
   * 边界：只支持真实节点父；地图根（"root"）的子节点索引在 map.json，不在此处理。
   */
  async reorderChildren(userId: string, parentId: string, desiredOrder: readonly string[]): Promise<boolean> {
    if (parentId === "root") {
      throw new Error("reorderChildren: 不支持地图根（root 的子节点索引在 map.json）");
    }
    if (new Set(desiredOrder).size !== desiredOrder.length) {
      throw new Error(`reorderChildren: desiredOrder 含重复 id（parent=${parentId}）`);
    }
    return this.withWriteLock(userId, async () => {
      const parent = await this.readNode(userId, parentId);
      const current = parent.children;
      const sameSet =
        current.length === desiredOrder.length && current.every((c) => desiredOrder.includes(c));
      if (!sameSet) {
        throw new Error(
          `reorderChildren: desiredOrder 不是当前 children 的置换（parent=${parentId}）` +
            ` current=[${current.join(" ")}] desired=[${desiredOrder.join(" ")}]`,
        );
      }
      if (current.every((c, i) => c === desiredOrder[i])) return false;
      parent.children = [...desiredOrder];
      await this.writeNode(userId, parent);
      return true;
    });
  }

  /** Deep-clone a subtree under a new parent.
   *  Returns { idMap, clonedCount, htmlCount } for caller reference.
   *  Cloned nodes have status=unvisited, mastery cleared.
   *  @param holderId  Optional lock-holder id surfaced via getLockHolder. */
  async cloneSubtree(
    userId: string,
    sourceNodeId: string,
    targetParentId: string,
    holderId?: string,
  ): Promise<{ idMap: Record<string, string>; clonedCount: number; htmlCount: number }> {
    return this.withWriteLock(userId, async () => {
      const fullMap = await this.readFullMap(userId);
      const allNodes = fullMap.nodes;

      if (!allNodes[sourceNodeId]) {
        throw new Error(`source node "${sourceNodeId}" not found`);
      }

      // Validate target parent exists (unless "root")
      if (targetParentId !== "root" && !allNodes[targetParentId]) {
        throw new Error(`target parent node "${targetParentId}" not found`);
      }
      // V15: 软链接是叶子，不能粘贴/克隆到其下
      if (targetParentId !== "root" && isLinkNode(allNodes[targetParentId])) {
        throw new Error(`软链接「${allNodes[targetParentId].label}」是叶子，不能在其下粘贴`);
      }

      // Cycle detection: target cannot be inside source subtree
      const subtreeIds = collectSubtreeIds(allNodes, sourceNodeId);
      if (targetParentId !== "root" && subtreeIds.includes(targetParentId)) {
        throw new Error("target parent is inside the source subtree (would create cycle)");
      }

      // Generate new IDs (resolve conflicts with existing, using alphabetic suffixes)
      const existingIds = new Set(Object.keys(allNodes));
      const idMap = resolveIdConflicts(subtreeIds, existingIds);

      // Topological sort: clone parents before children
      const sortedIds = topologicalSortForClone(allNodes, sourceNodeId);

      let clonedCount = 0;
      let htmlCount = 0;
      const createdDirs: string[] = [];

      try {
        for (const originalId of sortedIds) {
          const newId = idMap.get(originalId)!;
          const sourceNode = allNodes[originalId];
          const sourceDir = this.nodeDir(userId, originalId);
          const targetDir = this.nodeDir(userId, newId);
          if (!(await fse.pathExists(targetDir))) createdDirs.push(targetDir);
          const isRealNote = sourceNode.node_type === "page:note" && !isLinkNode(sourceNode);
          if (isRealNote && !sourceNode.note_uid) {
            throw new Error(`note node "${originalId}" has no note_uid and cannot be cloned`);
          }
          const nextNoteUid = isRealNote ? randomUUID() : undefined;

          // Build cloned node — reset status, remap internal references.
          // V15: link 的 link_target 同 rule：目标在子树内→跟新 id，目标在外→保持原值（不断链）
          const clonedNode: KnowledgeNode = {
            ...KnowledgeNodeSchema.parse(sourceNode),
            id: newId,
            parent: (originalId === sourceNodeId)
              ? (targetParentId === "root" ? undefined : targetParentId)
              : (sourceNode.parent ? (idMap.get(sourceNode.parent) ?? sourceNode.parent) : undefined),
            children: sourceNode.children.map((c) => idMap.get(c) ?? c),
            status: "unvisited",
            relations: sourceNode.relations
              .map((r) => idMap.get(r) ?? r)
              .filter((r): r is string => r !== undefined),
            link_target: sourceNode.link_target
              ? (idMap.get(sourceNode.link_target) ?? sourceNode.link_target)
              : null,
            ...(nextNoteUid ? { note_uid: nextNoteUid } : {}),
            _version: CURRENT_DATA_VERSION,
          };

          await this.writeNodeInternal(userId, clonedNode, isRealNote);

          if (isRealNote) {
            // Reuse the shared note package for markdown, referenced images,
            // digests and path validation; every real clone gets a new UID.
            const notePackage = await collectNotePackage(sourceDir);
            await writeNotePackageToDirectory(notePackage, targetDir);
          }

          // Copy HTML files with URL remapping
          for (const htmlFile of sourceNode.html_files) {
            try {
              const content = await fse.readFile(path.join(sourceDir, htmlFile), "utf-8");
              const remapped = remapHtmlUrls(content, idMap, userId);
              await fse.ensureDir(targetDir);
              await fse.writeFile(path.join(targetDir, htmlFile), remapped, "utf-8");
              htmlCount++;
            } catch {
              logWarn("map-service: cloneSubtree skipping unreadable html", { userId, originalId, htmlFile });
            }
          }

          // NOTE: viz/ directory not copied — multi-file viz pattern is being deprecated.
          // All new HTML pages are single-file; existing viz/ files remain in place
          // but are not replicated on clone.

          // Copy extra JSON data files (wrongbook.json, quiz-evaluation.json) with ID remapping
          const extraJsonFiles = ["wrongbook.json", "quiz-evaluation.json"] as const;
          for (const jsonFile of extraJsonFiles) {
            try {
              const sourcePath = path.join(sourceDir, jsonFile);
              if (await fse.pathExists(sourcePath)) {
                const raw = await fse.readFile(sourcePath, "utf-8");
                const remapped = remapExtraJsonIds(raw, idMap);
                await fse.ensureDir(targetDir);
                await fse.writeFile(path.join(targetDir, jsonFile), remapped, "utf-8");
              }
            } catch {
              logWarn("map-service: cloneSubtree skipping unreadable extra json", { userId, originalId, jsonFile });
            }
          }

          // Write fresh mastery.json (empty)
          await fse.ensureDir(targetDir);
          await fse.writeJson(path.join(targetDir, "mastery.json"), { _version: CURRENT_DATA_VERSION }, { spaces: 2 });

          clonedCount++;
        }

        // Attach cloned root to target parent
        const newRootId = idMap.get(sourceNodeId)!;
        if (targetParentId === "root") {
          const map = await this.readMap(userId);
          const rootClonedNode = await this.readNode(userId, newRootId);
          if (!map.children.some((c) => c.id === newRootId)) {
            map.children.push({ id: newRootId, label: rootClonedNode.label, ref: `nodes/${newRootId}/node.json` });
            await this.writeMap(userId, map);
          }
        } else {
          const targetParent = await this.readNode(userId, targetParentId);
          if (!targetParent.children.includes(newRootId)) {
            targetParent.children.push(newRootId);
            await this.writeNode(userId, targetParent);
          }
        }

        return { idMap: Object.fromEntries(idMap), clonedCount, htmlCount };
      } catch (error) {
        for (const directory of createdDirs.reverse()) {
          await fse.remove(directory).catch((cleanupError: unknown) => {
            logWarn("map-service: cloneSubtree could not remove partial node directory", {
              userId,
              directory,
              err: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            });
          });
        }
        throw error;
      }
    }, holderId);
  }

  // --- Quiz evaluation operations ---

  private quizEvalPath(userId: string, nodeId: string): string {
    return path.join(this.nodeDir(userId, nodeId), "quiz-evaluation.json");
  }

  /** Read quiz-evaluation.json from an exam node. Returns null if not found. */
  async readQuizEvaluation(userId: string, nodeId: string): Promise<QuizEvaluationFile | null> {
    const filePath = this.quizEvalPath(userId, nodeId);
    try {
      if (!(await fse.pathExists(filePath))) return null;
      const raw = await fse.readJson(filePath);
      return QuizEvaluationFileSchema.parse(raw);
    } catch {
      logWarn("map-service: readQuizEvaluation failed", { userId, nodeId });
      return null;
    }
  }

  /** Write quiz-evaluation.json to an exam node */
  async writeQuizEvaluation(userId: string, nodeId: string, data: QuizEvaluationFile): Promise<void> {
    await this.withWriteLock(userId, async () => {
      const parsed = QuizEvaluationFileSchema.parse(data);
      await fse.ensureDir(this.nodeDir(userId, nodeId));
      await fse.writeJson(this.quizEvalPath(userId, nodeId), parsed, { spaces: 2 });
    });
  }

  // --- Wrongbook operations ---

  private wrongbookPath(userId: string, nodeId: string): string {
    return path.join(this.nodeDir(userId, nodeId), "wrongbook.json");
  }

  /** Read wrongbook.json from a wrongbook node. Returns null if not found. */
  async readWrongbook(userId: string, nodeId: string): Promise<WrongBookFile | null> {
    const filePath = this.wrongbookPath(userId, nodeId);
    try {
      if (!(await fse.pathExists(filePath))) return null;
      const raw = await fse.readJson(filePath);
      return WrongBookFileSchema.parse(raw);
    } catch {
      logWarn("map-service: readWrongbook failed", { userId, nodeId });
      return null;
    }
  }

  /** Write wrongbook.json to a wrongbook node */
  async writeWrongbook(userId: string, nodeId: string, data: WrongBookFile): Promise<void> {
    await this.withWriteLock(userId, async () => {
      const parsed = WrongBookFileSchema.parse(data);
      await fse.ensureDir(this.nodeDir(userId, nodeId));
      await fse.writeJson(this.wrongbookPath(userId, nodeId), parsed, { spaces: 2 });
    });
  }

  // --- Node guidance operations (V7+: embedded in node.json) ---

  /** Read guidance from the embedded node.json guidance field. Returns null if absent. */
  async readGuidance(userId: string, nodeId: string): Promise<NodeGuidance | null> {
    try {
      const node = await this.readNode(userId, nodeId);
      return node.guidance ?? null;
    } catch {
      logWarn("map-service: readGuidance failed", { userId, nodeId });
      return null;
    }
  }

  /** Write guidance into the embedded node.json guidance field (V7+).
   *  Runs inside the write lock as a read-modify-write so the rest of node.json
   *  is preserved. The write lock is reentrant, so nesting into writeNode is safe. */
  async writeGuidance(userId: string, nodeId: string, data: NodeGuidance): Promise<void> {
    const parsed = NodeGuidanceSchema.parse(data);
    await this.withWriteLock(userId, async () => {
      const node = await this.readNode(userId, nodeId);
      await this.writeNode(userId, { ...node, guidance: parsed });
    });
  }

  /** In-flight guidance generation locks (per userId/nodeId) */
  private guidanceGenLocks = new Map<string, Promise<NodeGuidance>>();

  /** Compute child node status distribution for a list of child IDs */
  async computeChildStatusDistribution(
    userId: string, childIds: string[],
  ): Promise<{ unvisited: number; need_review: number; mastered: number }> {
    const result = { unvisited: 0, need_review: 0, mastered: 0 };
    for (const childId of childIds) {
      try {
        const child = await this.readNode(userId, childId);
        if (child.status in result) {
          result[child.status as keyof typeof result]++;
        }
      } catch (err) {
        // skip unreadable children
        logWarn("map-service: computeChildStatusDistribution skipping unreadable child", { userId, childId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return result;
  }

  /** Read weak concepts from quiz-evaluation.json of child quiz nodes */
  async readWeakConcepts(userId: string, nodeId: string): Promise<string[]> {
    const node = await this.readNode(userId, nodeId);
    const concepts: string[] = [];
    for (const childId of node.children) {
      try {
        const child = await this.readNode(userId, childId);
        if (child.node_type === "page:quiz") {
          const evalData = await this.readQuizEvaluation(userId, childId);
          if (evalData?.evaluation?.weak_points) {
            concepts.push(...evalData.evaluation.weak_points.map((wp) => wp.concept));
          }
        }
      } catch (err) {
        logWarn("map-service: readWeakConcepts skipping unreadable child", { userId, nodeId, childId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return [...new Set(concepts)];
  }

  /** Read the latest quiz score from child quiz nodes */
  async readLatestScore(userId: string, nodeId: string): Promise<number | null> {
    const node = await this.readNode(userId, nodeId);
    let latestScore: number | null = null;
    let latestTime = "";
    for (const childId of node.children) {
      try {
        const child = await this.readNode(userId, childId);
        if (child.node_type === "page:quiz") {
          const evalData = await this.readQuizEvaluation(userId, childId);
          if (evalData?.evaluation?.score !== undefined && evalData.taken_at > latestTime) {
            latestScore = evalData.evaluation.score;
            latestTime = evalData.taken_at;
          }
        }
      } catch (err) {
        logWarn("map-service: readLatestScore skipping unreadable child", { userId, nodeId, childId, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return latestScore;
  }

  /** Check if guidance needs regeneration by comparing generated_for snapshot
   *  with current node state. */
  needsRegeneration(
    guidance: NodeGuidance | null,
    currentNode: KnowledgeNode,
    childStatusDistribution: { unvisited: number; need_review: number; mastered: number },
    weakConcepts: string[],
    latestScore: number | null,
  ): boolean {
    if (!guidance) return true;
    if (guidance.words.length === 0) return true;

    const gf = guidance.generated_for;

    if (gf.status !== currentNode.status) return true;
    if (gf.mastery !== (currentNode.mastery ?? null)) return true;
    if (gf.child_count !== currentNode.children.length) return true;
    if (gf.child_status_distribution.unvisited !== childStatusDistribution.unvisited) return true;
    if (gf.child_status_distribution.need_review !== childStatusDistribution.need_review) return true;
    if (gf.child_status_distribution.mastered !== childStatusDistribution.mastered) return true;
    if (gf.latest_score !== latestScore) return true;
    if (gf.node_type !== currentNode.node_type) return true;

    // weak_concepts comparison (sorted, order-independent)
    const sortedNew = [...weakConcepts].sort();
    const sortedOld = [...gf.weak_concepts].sort();
    if (sortedNew.join(",") !== sortedOld.join(",")) return true;

    return false;
  }

  /** Get or generate node guidance. If guidance.json exists and is up-to-date,
   *  returns cached data. Otherwise, generates via LLM and persists.
   *  Uses a generation lock per userId/nodeId to prevent duplicate LLM calls. */
  async getOrGenerateGuidance(
    userId: string,
    nodeId: string,
    generateFn: (input: import("../agents/generate-node-guidance.js").NodeGuidanceInput) => Promise<import("../agents/generate-node-guidance.js").NodeGuidanceResult>,
  ): Promise<{ guidance: NodeGuidance; isFallback: boolean; regenerated: boolean }> {
    const lockKey = `${userId}/${nodeId}`;

    // If there's an in-flight generation for this node, wait for it
    if (this.guidanceGenLocks.has(lockKey)) {
      const guidance = await this.guidanceGenLocks.get(lockKey)!;
      return { guidance, isFallback: false, regenerated: true };
    }

    // Collect current node state for comparison (guidance is now embedded in the node)
    const currentNode = await this.readNode(userId, nodeId);
    const existing = currentNode.guidance ?? null;
    const childDist = await this.computeChildStatusDistribution(userId, currentNode.children);
    const weakConcepts = await this.readWeakConcepts(userId, nodeId);
    const latestScore = await this.readLatestScore(userId, nodeId);

    if (!this.needsRegeneration(existing, currentNode, childDist, weakConcepts, latestScore)) {
      return { guidance: existing!, isFallback: false, regenerated: false };
    }

    // Need to generate — lock this node
    const genPromise = (async () => {
      const input: import("../agents/generate-node-guidance.js").NodeGuidanceInput = {
        label: currentNode.label,
        node_type: currentNode.node_type,
        status: currentNode.status,
        mastery: currentNode.mastery ?? null,
        last_topic: currentNode.last_topic ?? null,
        children: currentNode.children,
        child_status_distribution: childDist,
        weak_concepts: weakConcepts,
        latest_score: latestScore,
      };

      const result = await generateFn(input);

      const generatedFor: NodeGuidanceGeneratedFor = {
        status: currentNode.status,
        mastery: currentNode.mastery ?? null,
        last_topic: currentNode.last_topic ?? null,
        child_count: currentNode.children.length,
        child_status_distribution: childDist,
        weak_concepts: weakConcepts,
        latest_score: latestScore,
        node_type: currentNode.node_type,
      };

      const guidance: NodeGuidance = {
        words: result.words,
        generated_at: new Date().toISOString(),
        generated_for: generatedFor,
      };
      await this.writeGuidance(userId, nodeId, guidance);
      return guidance;
    })();

    this.guidanceGenLocks.set(lockKey, genPromise);

    try {
      const guidance = await genPromise;
      // Check if result matches fallback content
      const fallback = getNodeFallback(currentNode.status);
      const isFallback = guidance.words.every((w) =>
        fallback.some((f) => f.text === w.text && f.message === w.message),
      );
      return { guidance, isFallback, regenerated: true };
    } finally {
      this.guidanceGenLocks.delete(lockKey);
    }
  }

  /** Find an existing page:wrongbook child node starting from a knowledge node,
   *  walking up the ancestor chain. Returns the wrongbook node ID or null. */
  async findWrongbookChild(userId: string, knowledgeNodeId: string): Promise<string | null> {
    let currentId: string | undefined = knowledgeNodeId;

    while (currentId) {
      try {
        const node = await this.readNode(userId, currentId);
        for (const childId of node.children) {
          try {
            const child = await this.readNode(userId, childId);
            if (child.node_type === "page:wrongbook") {
              return childId;
            }
          } catch {
            logWarn("map-service: findWrongbookChild skipping unreadable child", { userId, childId });
          }
        }
        currentId = node.parent;
      } catch {
        logWarn("map-service: findWrongbookChild failed to read node", { userId, nodeId: currentId });
        return null;
      }
    }

    return null;
  }

  /** Determine the mount target for a new wrongbook node using the Phase 1 deterministic rule:
   *  Walk ancestors to find the first non-root knowledge node with >= 2 children.
   *  If none found, fall back to the root's direct child (first-level subject node). */
  async findMountTarget(userId: string, knowledgeNodeId: string): Promise<string> {
    let currentId: string | undefined = knowledgeNodeId;

    while (currentId) {
      try {
        const node = await this.readNode(userId, currentId);
        // Found a non-root node with >= 2 children → suitable mount point
        if (node.children.length >= 2 && node.parent !== undefined) {
          return currentId;
        }
        // Reached a root-level node (parent undefined) → this is the fallback
        if (node.parent === undefined) {
          return currentId;
        }
        currentId = node.parent;
      } catch {
        logWarn("map-service: findMountTarget failed to read node", { userId, nodeId: currentId });
        return currentId; // fallback: return current as best effort
      }
    }

    // Should not reach here, but return the original ID as ultimate fallback
    return knowledgeNodeId;
  }

  /** Create a page:wrongbook child node under the given parent.
   *  Node ID format: {parentNodeId}-wrongbook, then -wb-alt, -wb-alt-b, -wb-alt-c, etc.
   *  All IDs comply with NODE_ID_RE (lowercase letters and hyphens, each segment starts with letter).
   *  Throws if all candidate IDs are occupied.
   *  Returns the new wrongbook node ID. */
  async createWrongbookNode(userId: string, parentNodeId: string): Promise<string> {
    const parent = await this.readNode(userId, parentNodeId);

    // Build candidate suffix list: -wrongbook, -wb-alt, -wb-alt-b, -wb-alt-c, ... (-wb-alt-z)
    const suffixes: string[] = ["-wrongbook", "-wb-alt"];
    for (let i = 1; i < 26; i++) { // b=1..z=25 → 25 more suffixes, total 27 candidates
      suffixes.push(`-wb-alt-${String.fromCharCode(97 + i)}`);
    }

    let wrongbookId = "";
    for (const suffix of suffixes) {
      const candidateId = `${parentNodeId}${suffix}`;
      try {
        const existing = await this.readNode(userId, candidateId);
        // If an existing page:wrongbook is already here, return its ID (idempotent)
        if (existing.node_type === "page:wrongbook" && existing.parent === parentNodeId) {
          return candidateId;
        }
        // Candidate occupied by a non-wrongbook node — try next suffix
      } catch {
        // Node doesn't exist — candidate is available
        wrongbookId = candidateId;
        break;
      }
    }

    if (!wrongbookId) {
      throw new Error(
        `createWrongbookNode: all candidate IDs under "${parentNodeId}" are occupied ` +
        `(tried ${suffixes.length} suffixes)`
      );
    }

    const wrongbookNode: KnowledgeNode = {
      id: wrongbookId,
      label: `${parent.label}错题本`,
      parent: parentNodeId,
      status: "unvisited",
      children: [],
      node_type: "page:wrongbook",
      html_files: [],
      tags: [],
      relations: [],
      level: "general",
      guidance: null,
      primary_html_file: null,
      link_target: null,
      _version: this.effectiveDataVersionFor(userId),
    };

    await this.addNode(userId, parentNodeId, wrongbookNode);

    // Initialize empty wrongbook.json
    await this.writeWrongbook(userId, wrongbookId, {
      _version: 1,
      parent_node_id: parentNodeId,
      entries: [],
    });

    return wrongbookId;
  }

  // --- Trash operations ---

  async readTrash(userId: string): Promise<Trash> {
    try {
      const raw = await fse.readJson(this.trashPath(userId));
      return TrashSchema.parse(raw);
    } catch {
      return TrashSchema.parse({});
    }
  }

  private async writeTrash(userId: string, trash: Trash): Promise<void> {
    const parsed = TrashSchema.parse(trash);
    await fse.ensureDir(this.nodesDir(userId));
    await fse.writeJson(this.trashPath(userId), parsed, { spaces: 2 });
  }

  /** Move a node to trash: move entire folder + update parent */
  async moveToTrash(userId: string, nodeId: string): Promise<boolean> {
    const nodeDir = this.nodeDir(userId, nodeId);
    if (!(await fse.pathExists(nodeDir))) {
      return false;
    }

    // Read node data before moving
    let node: KnowledgeNode;
    try {
      node = await this.readNode(userId, nodeId);
    } catch {
      return false;
    }

    // Move entire node folder to _trash/
    await fse.ensureDir(this.trashDir(userId));
    await fse.move(nodeDir, path.join(this.trashDir(userId), nodeId), { overwrite: true });

    // Update parent's children
    if (node.parent) {
      try {
        const parent = await this.readNode(userId, node.parent);
        parent.children = parent.children.filter((c) => c !== nodeId);
        await this.writeNode(userId, parent);
      } catch {
        logWarn("map-service: moveToTrash parent missing", { userId, nodeId, parent: node.parent });
      }
    } else {
      // Root-level node: remove from map.json
      try {
        const map = await this.readMap(userId);
        map.children = map.children.filter((c) => c.id !== nodeId);
        await this.writeMap(userId, map);
      } catch {
        logWarn("map-service: moveToTrash failed to update map.json", { userId, nodeId });
      }
    }

    // Record in _trash.json (metadata only, no full snapshot)
    const trash = await this.readTrash(userId);
    const entry: TrashEntry = {
      id: node.id,
      label: node.label,
      deleted_at: new Date().toISOString(),
    };
    trash.entries.unshift(entry);

    await this.enforceTrashLimits(trash);
    await this.writeTrash(userId, trash);
    await this.cleanupNoteRuntime(userId, [nodeId]);
    return true;
  }

  /** Idempotently finish moveToTrash's metadata/tree steps after its directory move committed. */
  async ensureNodeTrashed(userId: string, nodeId: string): Promise<void> {
    await this.ensureDataVersionState(userId);
    const trashNodeDir = path.join(this.trashDir(userId), nodeId);
    const nodeFile = path.join(trashNodeDir, "node.json");
    const raw: unknown = await fse.readJson(nodeFile);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`map-service: ensureNodeTrashed 节点 ${nodeId} 数据无效`);
    }
    const effectiveDataVersion = this.effectiveDataVersionFor(userId);
    const schema = resolveNodeSchema(effectiveDataVersion);
    const nodeData = this.migrationFailedFor(userId) ? raw : upgradeSingleNodeData(raw as Record<string, unknown>);
    const node = schema.parse(nodeData) as KnowledgeNode;

    if (node.parent) {
      const parent = await this.readNode(userId, node.parent).catch(() => null);
      if (parent?.children.includes(nodeId)) {
        parent.children = parent.children.filter((childId) => childId !== nodeId);
        await this.writeNode(userId, parent);
      }
    } else {
      const map = await this.readMap(userId);
      if (map.children.some((child) => child.id === nodeId)) {
        map.children = map.children.filter((child) => child.id !== nodeId);
        await this.writeMap(userId, map);
      }
    }

    const trash = await this.readTrash(userId);
    if (!trash.entries.some((entry) => entry.id === nodeId)) {
      trash.entries.unshift({ id: node.id, label: node.label, deleted_at: new Date().toISOString() });
      await this.enforceTrashLimits(trash);
      await this.writeTrash(userId, trash);
    }
  }

  /** Restore a node from trash: move folder back + rebuild parent references */
  async restoreFromTrash(userId: string, nodeId: string): Promise<boolean> {
    const trash = await this.readTrash(userId);
    const entryIdx = trash.entries.findIndex((e) => e.id === nodeId);
    if (entryIdx === -1) return false;

    const entry = trash.entries[entryIdx];

    // Move folder back from _trash/ to nodes/
    const trashNodeDir = path.join(this.trashDir(userId), nodeId);
    if (!(await fse.pathExists(trashNodeDir))) {
      return false;
    }
    await fse.move(trashNodeDir, this.nodeDir(userId, nodeId), { overwrite: true });

    // Read node to find parent
    let node: KnowledgeNode;
    try {
      node = await this.readNode(userId, nodeId);
    } catch {
      logWarn("map-service: restoreFromTrash failed to read restored node", { userId, nodeId });
      return false;
    }

    // Rebuild parent references
    if (node.parent) {
      try {
        const parent = await this.readNode(userId, node.parent);
        if (!parent.children.includes(nodeId)) {
          parent.children.push(nodeId);
        }
        await this.writeNode(userId, parent);
      } catch {
        logWarn("map-service: restoreFromTrash parent missing", { userId, nodeId, parent: node.parent });
      }
    } else {
      try {
        const map = await this.readMap(userId);
        if (!map.children.some((c) => c.id === nodeId)) {
          map.children.push({ id: node.id, label: node.label, ref: `nodes/${node.id}/node.json` });
        }
        await this.writeMap(userId, map);
      } catch {
        logWarn("map-service: restoreFromTrash failed to update map.json", { userId, nodeId });
      }
    }

    trash.entries.splice(entryIdx, 1);
    await this.writeTrash(userId, trash);
    return true;
  }

  /** 从回收站彻底删除：真节点连带同在 trash 的 link 一并清盘；link 只清自身。 */
  async permanentDelete(userId: string, nodeId: string): Promise<boolean> {
    const trash = await this.readTrash(userId);
    const entryIdx = trash.entries.findIndex((e) => e.id === nodeId);
    if (entryIdx === -1) return false;

    const trashNodeDir = path.join(this.trashDir(userId), nodeId);
    await fse.remove(trashNodeDir);

    trash.entries.splice(entryIdx, 1);
    await this.writeTrash(userId, trash);
    return true;
  }

  // --- Soft links (V15, 见 plan/softlink) ---

  /** 查出所有指向 targetId 的软链接（删除前提示 + 连带删除用）。只算树上节点。 */
  async findReferrers(userId: string, targetId: string): Promise<ReferrerInfo[]> {
    const fullMap = await this.readFullMap(userId);
    const result: ReferrerInfo[] = [];
    for (const [id, n] of Object.entries(fullMap.nodes)) {
      if (!isLinkNode(n) || n.link_target !== targetId) continue;
      const parentId = n.parent ?? "root";
      const parentLabel = parentId === "root" ? fullMap.label : (fullMap.nodes[parentId]?.label ?? parentId);
      result.push({ linkId: id, parentId, parentLabel, linkLabel: n.label });
    }
    return result;
  }

  /** 新建软链接节点：独立 id/parent，`link_target` 指向已存在的真节点。
   *  link 永远是叶子（node_type 固定 knowledge，无页面、无独立进度）。
   *  id 缺省时服务端派生（`{target}-link`，冲突按 `-n2` 递增，与导入冲突后缀同方案）。
   *  返回最终落盘的 linkId。 */
  async addLinkNode(
    userId: string,
    parentId: string,
    link: { id?: string; label: string; link_target: string; children?: string[] },
  ): Promise<{ linkId: string }> {
    if (link.id === "root") {
      throw new Error(`map-service: addLinkNode 拒绝保留 id "root"（与地图根冲突）`);
    }
    // 迁移失败回滚态（effective < 15）写盘会按旧 shape 剥掉 link_target ⇒ 直接拒绝，避免静默建出坏 link
    await this.ensureDataVersionState(userId);
    const effectiveDataVersion = this.effectiveDataVersionFor(userId);
    if (effectiveDataVersion < 15) {
      throw new Error(
        `map-service: addLinkNode 需要数据版本 V15（当前 ${effectiveDataVersion}，疑似迁移失败回滚态，先恢复数据）`,
      );
    }
    if (!link.link_target) {
      throw new Error(`map-service: addLinkNode 缺少 link_target（必须指向已存在的真节点）`);
    }
    if (link.id === link.link_target) {
      throw new Error(`map-service: addLinkNode 不允许自指（${link.id}）`);
    }
    if (link.children && link.children.length > 0) {
      throw new Error(`map-service: addLinkNode 软链接永远是叶子，不能带 children`);
    }
    return this.withWriteLock(userId, async () => {
      let linkId = link.id;
      if (!linkId) {
        const base = `${link.link_target}-link`;
        linkId = base;
        let n = 2;
        while (await fse.pathExists(this.nodeDir(userId, linkId))) {
          linkId = `${base}-n${n++}`;
        }
      } else if (await fse.pathExists(this.nodeDir(userId, linkId))) {
        throw new Error(`map-service: addLinkNode id "${linkId}" 已存在`);
      }
      // 目标必须存在且是真节点（不允许 link-to-link）
      let target: KnowledgeNode;
      try {
        target = await this.readNode(userId, link.link_target);
      } catch {
        throw new Error(`map-service: addLinkNode 目标真节点 "${link.link_target}" 不存在`);
      }
      if (isLinkNode(target)) {
        throw new Error(`map-service: addLinkNode 不允许 link-to-link（目标 "${link.link_target}" 自身是软链接）`);
      }
      // 父必须存在且非 link（link 下不能挂节点）
      if (parentId !== "root") {
        let parent: KnowledgeNode;
        try {
          parent = await this.readNode(userId, parentId);
        } catch {
          throw new Error(`map-service: addLinkNode 父节点 "${parentId}" 不存在`);
        }
        if (isLinkNode(parent)) {
          throw new Error(`map-service: addLinkNode 软链接是叶子，不能在 link "${parentId}" 下建节点`);
        }
      }

      const fullNode: KnowledgeNode = {
        id: linkId,
        label: link.label,
        parent: parentId === "root" ? undefined : parentId,
        children: [],
        status: "unvisited",
        relations: [],
        level: "general",
        tags: [],
        node_type: "knowledge",
        html_files: [],
        primary_html_file: null,
        guidance: null,
        link_target: link.link_target,
        _version: effectiveDataVersion,
      };
      await this.writeNode(userId, fullNode);

      if (parentId === "root") {
        const map = await this.readMap(userId);
        if (!map.children.some((c) => c.id === linkId)) {
          map.children.push({ id: linkId, label: link.label, ref: `nodes/${linkId}/node.json` });
        }
        await this.writeMap(userId, map);
      } else {
        const parent = await this.readNode(userId, parentId);
        if (!parent.children.includes(linkId)) {
          parent.children.push(linkId);
        }
        await this.writeNode(userId, parent);
      }
      return { linkId };
    });
  }

  /** 删除单个节点（进回收站，可恢复）：
   *  - link：只摘自身，绝不碰 target（不变量）；
   *  - 真节点：有引用者时默认抛 HasReferrersError（dry-run，树不写盘）；
   *    `force: true` = 连带当前全部引用；`force: [linkIds]` = 名单制（必须覆盖当前全部
   *    引用，否则抛差量 409 —— 干跑→确认→重试的间隙里树可能变了，名单对不上就重确认，
   *    绝不多删未经确认的引用）；
   *  - 真节点有子节点时拒绝（子树删除走 batchPermanentDelete）。
   *  同一写锁内原子完成。 */
  async deleteNode(userId: string, nodeId: string, opts?: { force?: boolean | string[] }): Promise<{ trashed: string[] }> {
    return this.withWriteLock(userId, async () => {
      const node = await this.readNode(userId, nodeId).catch(() => null);
      if (!node) {
        throw new Error(`map-service: deleteNode 节点 "${nodeId}" 不存在`);
      }
      if (isLinkNode(node)) {
        await this.moveToTrash(userId, nodeId);
        return { trashed: [nodeId] };
      }
      if (node.children.length > 0) {
        throw new Error(`map-service: deleteNode 节点「${node.label}」有子节点，请先处理子节点或走批量删除`);
      }
      const refs = await this.findReferrers(userId, nodeId);
      let toTrash: string[];
      if (refs.length === 0) {
        toTrash = [];
      } else if (opts?.force === true) {
        toTrash = refs.map((r) => r.linkId);
      } else if (Array.isArray(opts?.force)) {
        const confirmed = new Set(opts.force);
        const unconfirmed = refs.filter((r) => !confirmed.has(r.linkId));
        if (unconfirmed.length > 0) {
          throw new HasReferrersError(unconfirmed);
        }
        toTrash = refs.map((r) => r.linkId);
      } else {
        throw new HasReferrersError(refs);
      }
      for (const linkId of toTrash) {
        await this.moveToTrash(userId, linkId);
      }
      await this.moveToTrash(userId, nodeId);
      return { trashed: [nodeId, ...toTrash] };
    });
  }

  /** 从回收站恢复：link 要求 target 仍存在（否则拒绝回树）；真节点连带其同在 trash 的 link 一并回来
   *  （link 的父已不在则跳过该 link，记 warn，并在返回的 skipped 中列出 —— 调用方不得报"完全成功"）。
   *  返回 { restored, skipped }：restored=false 仅当自身恢复失败；skipped 非空 = 部分恢复。 */
  async restoreNode(userId: string, nodeId: string): Promise<{ restored: boolean; skipped: string[] }> {
    return this.withWriteLock(userId, async () => {
      const trashNodePath = path.join(this.trashDir(userId), nodeId, "node.json");
      let trashNode: KnowledgeNode;
      try {
        trashNode = (await fse.readJson(trashNodePath)) as KnowledgeNode;
      } catch {
        return { restored: false, skipped: [] };
      }
      if (isLinkNode(trashNode)) {
        const targetId = trashNode.link_target as unknown as string;
        const target = await this.readNode(userId, targetId).catch(() => null);
        if (!target || isLinkNode(target)) {
          throw new Error(
            `map-service: restoreNode 软链接「${trashNode.label}」的目标 "${targetId}" 已不存在，请重建目标或丢弃该 link`,
          );
        }
        return { restored: await this.restoreFromTrash(userId, nodeId), skipped: [] };
      }
      const ok = await this.restoreFromTrash(userId, nodeId);
      if (!ok) return { restored: false, skipped: [] };
      // 真节点回来后，其 link 们（一并进 trash 的）也捞回来
      const skipped: string[] = [];
      let trashEntries: string[] = [];
      try {
        trashEntries = (await fse.readdir(this.trashDir(userId))).filter((n) => n !== nodeId);
      } catch {
        trashEntries = [];
      }
      for (const entry of trashEntries) {
        try {
          const raw = (await fse.readJson(path.join(this.trashDir(userId), entry, "node.json"))) as KnowledgeNode;
          if (!isLinkNode(raw) || (raw.link_target as unknown as string) !== nodeId) continue;
          if (raw.parent) {
            const parentAlive = await this.readNode(userId, raw.parent).catch(() => null);
            if (!parentAlive) {
              logWarn("map-service: restoreNode link 的父已不在，本次跳过该 link", { userId, linkId: entry });
              skipped.push(entry);
              continue;
            }
          }
          try {
            await this.restoreFromTrash(userId, entry);
          } catch {
            logWarn("map-service: restoreNode 回捞 link 失败，已跳过", { userId, linkId: entry });
            skipped.push(entry);
          }
        } catch {
          logWarn("map-service: restoreNode 回捞 link 失败，已跳过", { userId, linkId: entry });
          skipped.push(entry);
        }
      }
      return { restored: true, skipped };
    });
  }

  /** 从回收站彻底删除：真节点连带同在 trash 的 link 一并清盘；link 只清自身。 */
  async permanentDeleteNode(userId: string, nodeId: string): Promise<{ deleted: string[] }> {
    return this.withWriteLock(userId, async () => {
      const trashNodePath = path.join(this.trashDir(userId), nodeId, "node.json");
      let trashNode: KnowledgeNode | null = null;
      try {
        trashNode = (await fse.readJson(trashNodePath)) as KnowledgeNode;
      } catch {
        trashNode = null;
      }
      const deleted: string[] = [];
      if (trashNode && !isLinkNode(trashNode)) {
        let trashEntries: string[] = [];
        try {
          trashEntries = await fse.readdir(this.trashDir(userId));
        } catch {
          trashEntries = [];
        }
        for (const entry of trashEntries) {
          if (entry === nodeId) continue;
          try {
            const raw = (await fse.readJson(path.join(this.trashDir(userId), entry, "node.json"))) as KnowledgeNode;
            if (isLinkNode(raw) && (raw.link_target as unknown as string) === nodeId) {
              if (await this.permanentDelete(userId, entry)) deleted.push(entry);
            }
          } catch {
            logWarn("map-service: permanentDeleteNode 清理 link 失败，已跳过", { userId, linkId: entry });
          }
        }
      }
      if (await this.permanentDelete(userId, nodeId)) deleted.push(nodeId);
      return { deleted };
    });
  }

  /** Enforce trash capacity and expiry */
  private async enforceTrashLimits(trash: Trash): Promise<void> {
    const now = Date.now();
    const expiryMs = TRASH_EXPIRY_DAYS * 24 * 60 * 60 * 1000;

    trash.entries = trash.entries.filter((e) => {
      const age = now - new Date(e.deleted_at).getTime();
      return age < expiryMs;
    });

    if (trash.entries.length > TRASH_CAP) {
      trash.entries = trash.entries.slice(0, TRASH_CAP);
    }
  }

  // --- Inbox operations ---

  async readInbox(userId: string): Promise<Inbox> {
    try {
      const raw = await fse.readJson(this.inboxPath(userId));
      return InboxSchema.parse(raw);
    } catch {
      return InboxSchema.parse({});
    }
  }

  private async writeInbox(userId: string, inbox: Inbox): Promise<void> {
    const parsed = InboxSchema.parse(inbox);
    await fse.ensureDir(this.nodesDir(userId));
    await fse.writeJson(this.inboxPath(userId), parsed, { spaces: 2 });
  }

  /** Add a node to inbox (staging area) */
  async addToInbox(userId: string, node: KnowledgeNode): Promise<boolean> {
    const inbox = await this.readInbox(userId);
    if (inbox.entries.length >= INBOX_CAP) return false;
    // Store only node.json schema fields in inbox (no pages/mastery)
    inbox.entries.push(KnowledgeNodeSchema.parse(node));
    await this.writeInbox(userId, inbox);
    return true;
  }

  /** Move a node from inbox to the knowledge tree */
  async moveFromInbox(userId: string, nodeId: string, parentId: string): Promise<boolean> {
    const inbox = await this.readInbox(userId);
    const entryIdx = inbox.entries.findIndex((e) => e.id === nodeId);
    if (entryIdx === -1) return false;

    const inboxEntry = inbox.entries[entryIdx];
    const node: KnowledgeNode = {
      ...inboxEntry,
      parent: parentId === "root" ? undefined : parentId,
      mastery: undefined,
      last_topic: undefined,
      first_learn: undefined,
      last_review: undefined,
    };
    inbox.entries.splice(entryIdx, 1);
    await this.writeInbox(userId, inbox);

    await this.addNode(userId, parentId, node);
    return true;
  }

  // --- Orphan detection ---

  async readOrphan(userId: string): Promise<OrphanType> {
    try {
      const raw = await fse.readJson(this.orphanPath(userId));
      return OrphanSchema.parse(raw);
    } catch {
      return OrphanSchema.parse({});
    }
  }

  private async writeOrphan(userId: string, orphan: OrphanType): Promise<void> {
    const parsed = OrphanSchema.parse(orphan);
    await fse.ensureDir(this.nodesDir(userId));
    await fse.writeJson(this.orphanPath(userId), parsed, { spaces: 2 });
  }

  /** V15：记录目标缺失的软链接（导入 C 情形）。幂等（同 id 不重复记）。 */
  async recordOrphanLink(userId: string, linkId: string, targetId: string): Promise<void> {
    const orphan = await this.readOrphan(userId);
    if (orphan.entries.some((e) => e.id === linkId)) return;
    orphan.entries.push({
      id: linkId,
      reason: `link_target missing: ${targetId}`,
      detected_at: new Date().toISOString(),
    });
    await this.writeOrphan(userId, orphan);
  }

  /** V15：目标出现后清理其 link orphan 记录（新建/导入补齐即自动恢复，_orphan.json 不留残留）。
   *  条目按 reason 中的 targetId 匹配，与 link 是否仍存在无关（link 已删的条目同样是垃圾，一并清）。 */
  async clearResolvedLinkOrphansFor(userId: string, newIds: Set<string>): Promise<void> {
    if (newIds.size === 0) return;
    const orphan = await this.readOrphan(userId);
    if (orphan.entries.length === 0) return;
    const kept = orphan.entries.filter((e) => {
      const m = /^link_target missing: (.+)$/.exec(e.reason ?? "");
      return !(m && newIds.has(m[1]));
    });
    if (kept.length !== orphan.entries.length) {
      await this.writeOrphan(userId, { ...orphan, entries: kept });
    }
  }

  /** Detect orphan nodes (parent references non-existent node) and record in _orphan.json */
  async detectOrphans(userId: string): Promise<OrphanEntry[]> {
    const nodesDir = this.nodesDir(userId);
    const allNodeIds: string[] = [];
    try {
      const entries = await fse.readdir(nodesDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith("_")) {
          // Check if it contains a node.json (is a valid node folder)
          const nodeFile = path.join(nodesDir, entry.name, "node.json");
          if (await fse.pathExists(nodeFile)) {
            allNodeIds.push(entry.name);
          }
        }
      }
    } catch {
      return [];
    }

    const allNodes: Record<string, KnowledgeNode> = {};
    for (const id of allNodeIds) {
      try {
        allNodes[id] = await this.readNode(userId, id);
      } catch {
        logWarn("map-service: detectOrphans skipping unreadable node", { userId, nodeId: id });
      }
    }

    const allNodeIdsSet = new Set(Object.keys(allNodes));
    const orphans: OrphanEntry[] = [];

    for (const [id, node] of Object.entries(allNodes)) {
      if (node.parent && !allNodeIdsSet.has(node.parent)) {
        orphans.push({
          id,
          reason: `parent '${node.parent}' does not exist`,
          detected_at: new Date().toISOString(),
        });
      }
    }

    // V15 link 孤儿对账（与 parent 扫描合并写盘，单写者）：
    // 目标仍缺失的 link 记入（保留原 detected_at）；目标已补齐的不再记录（= 自动恢复的落盘面）。
    const prevOrphan = await this.readOrphan(userId);
    const prevDetectedAt = new Map<string, string>();
    for (const e of prevOrphan.entries) {
      const m = /^link_target missing: (.+)$/.exec(e.reason ?? "");
      if (m) prevDetectedAt.set(`${e.id}\0${m[1]}`, e.detected_at);
    }
    for (const [id, node] of Object.entries(allNodes)) {
      if (!isLinkNode(node)) continue;
      const targetId = node.link_target as string;
      if (allNodeIdsSet.has(targetId)) continue;
      orphans.push({
        id,
        reason: `link_target missing: ${targetId}`,
        detected_at: prevDetectedAt.get(`${id}\0${targetId}`) ?? new Date().toISOString(),
      });
    }

    await this.writeOrphan(userId, { entries: orphans });
    return orphans;
  }

  /** Collect all descendant node IDs recursively (depth-first) */
  private getDescendantIds(nodes: Record<string, KnowledgeNode>, nodeId: string): string[] {
    const node = nodes[nodeId];
    if (!node) return [];
    const result: string[] = [];
    const walk = (id: string) => {
      const n = nodes[id];
      if (!n) return;
      for (const childId of n.children) {
        result.push(childId);
        walk(childId);
      }
    };
    walk(nodeId);
    return result;
  }

  /** Permanently delete multiple nodes and their descendants (bypass trash).
   *  Nodes are removed from disk, parent references and relations are cleaned up.
   *  Must be called under withWriteLock.
   *  V15: 子树**外**指向删除集内节点的 link 视为引用者——默认抛 HasReferrersError，
   *  `force: true` 一并永久删除；`force: [linkIds]` 名单制（必须覆盖当前全部外部引用者，
   *  否则抛差量 409）。子树内的 link 随子树走，无需特殊处理。
   *  @param holderId  Optional lock-holder id surfaced via getLockHolder. */
  async batchPermanentDelete(
    userId: string,
    explicitNodeIds: string[],
    holderId?: string,
    opts?: { force?: boolean | string[] },
  ): Promise<{ deletedCount: number; explicitCount: number; cascadeCount: number; deletedIds: string[] }> {
    return this.withWriteLock(userId, async () => {
      const fullMap = await this.readFullMap(userId);
      const allNodes = fullMap.nodes;

      // Compute full deletion set: explicit + all descendants
      const allDeleteIds = new Set<string>();
      for (const nodeId of explicitNodeIds) {
        if (!allNodes[nodeId]) continue;
        allDeleteIds.add(nodeId);
        for (const descId of this.getDescendantIds(allNodes, nodeId)) {
          allDeleteIds.add(descId);
        }
      }

      // V15: 外部引用者（子树外指进来的 link）
      const externalReferrers: ReferrerInfo[] = [];
      for (const [id, n] of Object.entries(allNodes)) {
        if (allDeleteIds.has(id) || !isLinkNode(n)) continue;
        if (allDeleteIds.has(n.link_target as unknown as string)) {
          const parentId = n.parent ?? "root";
          externalReferrers.push({
            linkId: id,
            parentId,
            parentLabel: parentId === "root" ? fullMap.label : (allNodes[parentId]?.label ?? parentId),
            linkLabel: n.label,
          });
        }
      }
      if (externalReferrers.length > 0) {
        if (opts?.force === true) {
          for (const r of externalReferrers) allDeleteIds.add(r.linkId);
        } else if (Array.isArray(opts?.force)) {
          const confirmed = new Set(opts.force);
          const unconfirmed = externalReferrers.filter((r) => !confirmed.has(r.linkId));
          if (unconfirmed.length > 0) throw new HasReferrersError(unconfirmed);
          for (const r of externalReferrers) allDeleteIds.add(r.linkId);
        } else {
          throw new HasReferrersError(externalReferrers);
        }
      }

      const explicitSet = new Set(explicitNodeIds);
      const cascadeCount = [...allDeleteIds].filter((id) => !explicitSet.has(id)).length;

      if (allDeleteIds.size === 0) {
        return { deletedCount: 0, explicitCount: 0, cascadeCount: 0, deletedIds: [] };
      }

      // Sort bottom-up: deeper nodes first so parents still have correct children when we remove them
      const depthMap = new Map<string, number>();
      const computeDepth = (id: string): number => {
        if (depthMap.has(id)) return depthMap.get(id)!;
        const node = allNodes[id];
        if (!node || !node.parent || !allNodes[node.parent]) {
          depthMap.set(id, 0);
          return 0;
        }
        const d = computeDepth(node.parent) + 1;
        depthMap.set(id, d);
        return d;
      };
      for (const id of allDeleteIds) {
        computeDepth(id);
      }
      const sortedIds = [...allDeleteIds].sort((a, b) => (depthMap.get(b) ?? 0) - (depthMap.get(a) ?? 0));

      // Delete node directories from disk
      for (const nodeId of sortedIds) {
        const dir = this.nodeDir(userId, nodeId);
        if (await fse.pathExists(dir)) {
          await fse.remove(dir);
        }
      }

      // Update surviving parents' children arrays
      for (const nodeId of allDeleteIds) {
        const node = allNodes[nodeId];
        if (!node || !node.parent) continue;
        // Only update parent if parent is NOT also being deleted
        if (allDeleteIds.has(node.parent)) continue;
        try {
          const parent = await this.readNode(userId, node.parent);
          parent.children = parent.children.filter((c) => c !== nodeId);
          await this.writeNode(userId, parent);
        } catch {
          logWarn("map-service: batchPermanentDelete failed to update surviving parent", { userId, nodeId, parent: node.parent });
        }
      }

      // Update map.json: remove root-level deleted nodes
      try {
        const map = await this.readMap(userId);
        map.children = map.children.filter((c) => !allDeleteIds.has(c.id));
        await this.writeMap(userId, map);
      } catch {
        logWarn("map-service: batchPermanentDelete failed to update map.json", { userId });
      }

      // Clean up relations references in surviving nodes
      const survivingNodeIds = Object.keys(allNodes).filter((id) => !allDeleteIds.has(id));
      for (const survivorId of survivingNodeIds) {
        try {
          const node = await this.readNode(userId, survivorId);
          const before = node.relations.length;
          node.relations = node.relations.filter((r) => !allDeleteIds.has(r));
          if (node.relations.length !== before) {
            await this.writeNode(userId, node);
          }
        } catch {
          logWarn("map-service: batchPermanentDelete failed to clean relations for surviving node", { userId, survivorId });
        }
      }

      await this.cleanupNoteRuntime(userId, [...allDeleteIds]);

      return {
        deletedCount: allDeleteIds.size,
        explicitCount: explicitNodeIds.filter((id) => allDeleteIds.has(id)).length,
        cascadeCount,
        deletedIds: [...allDeleteIds],
      };
    }, holderId);
  }

  /** Initialize a new user's data directory with the default map structure */
  async initUser(userId: string, subjects: { id: string; label: string }[]): Promise<void> {
    await fse.ensureDir(this.nodesDir(userId));

    for (const subject of subjects) {
      const nodeDir = this.nodeDir(userId, subject.id);
      await fse.ensureDir(nodeDir);
      await fse.writeJson(
        this.nodePath(userId, subject.id),
        KnowledgeNodeSchema.parse({
          id: subject.id,
          label: subject.label,
          status: "unvisited",
          children: [],
          relations: [],
          level: "general",
          tags: [],
        }),
        { spaces: 2 }
      );
      await fse.writeJson(this.masteryPath(userId, subject.id), {}, { spaces: 2 });
    }

    // Create map.json
    const map: MapRoot = {
      id: "root",
      label: "知识地图",
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      children: subjects.map((s) => ({
        id: s.id,
        label: s.label,
        ref: `nodes/${s.id}/node.json`,
      })),
    };
    await this.writeMap(userId, map);

    // Initialize special files
    await this.writeTrash(userId, { entries: [] });
    await this.writeInbox(userId, { entries: [] });
    await this.writeOrphan(userId, { entries: [] });
  }
}

// --- Clone helper functions live in ./map/tree-utils.js (collectSubtreeIds,
//     topologicalSortForClone) — pure tree traversals, imported above. ---
