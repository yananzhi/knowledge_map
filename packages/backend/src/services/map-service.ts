import fse from "fs-extra";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { wouldCreateCycle } from "../agents/path-guard.js";
import { resolveIdConflicts, NODE_ID_RE } from "./node-id-utils.js";
import { isAbsoluteAnyPlatform } from "../path-safety.js";
import {
  LockAcquireTimeoutError,
  WriteLock,
  abortError,
  type LockHolder,
  type MapWriteLock,
} from "./concurrency/write-lock.js";
import { atomicRename } from "./concurrency/atomic-rename.js";
import { MapBusyError, MapIsolatedError } from "./concurrency/errors.js";
import { runFileTransaction, type TransactionHooks } from "./concurrency/journal.js";
import { defaultLockManager, hasHeld, INTERACTIVE_LOCK_TIMEOUT_MS } from "./concurrency/lock-manager.js";
import { isDomainConcurrencyEnabled } from "./concurrency/mode.js";
import { assertTurnMapGenerationCurrent } from "./concurrency/map-generation.js";
import {
  bumpMapIncarnation,
  bumpMapRevision,
  bumpNodeIncarnation,
  captureReadState,
  getMapIncarnation,
  getMapIsolation,
  getMapRevision,
  getNodeIncarnation,
  isMapIsolated,
  isStableRead,
} from "./concurrency/runtime-state.js";
import { makeLockKey, resolvePhysicalPath, toScopeKey, type LockKey } from "./concurrency/scope-key.js";
import { computeNodeDomainsFromDisk } from "./map/domains.js";
import type { NodeObservationSnapshot } from "./map/observation-tokens.js";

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
import { collectNotePackage, validateNotePackage, writeNotePackageToDirectory, type NotePackage } from "./notes/note-package.js";
import { cleanupNoteRuntimeForDeletedNodes } from "./notes/note-delete-cleanup.js";

/** Lock types and the write-lock primitive live in ./concurrency/write-lock.js.
 *  MapService composes a WriteLock and delegates; see {@link writeLock}. */

/**
 * Domain-mode holder diagnostics shared across MapService instances/aliases.
 * Keyed by canonical physical map dir (same key the map gate uses). The
 * legacy WriteLock holder map is not consulted in domain mode because the
 * legacy lock is bypassed there.
 */
const domainWriteHolders = new Map<string, LockHolder>();

/** Domain-mode per-map write diagnostics (holder + pending acquire count) for
 *  snapshotLocks and queue-length UI parity with the retired legacy lock. */
const domainWriteStates = new Map<string, {
  userId: string;
  holding: boolean;
  holder: LockHolder | null;
  pending: number;
}>();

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

/** Extract declared top-level keys from a Zod object schema (best effort). */
function schemaShapeKeys(schema: unknown): Set<string> {
  if (typeof schema === "object" && schema !== null && "shape" in schema) {
    const shape = (schema as { shape?: unknown }).shape;
    if (typeof shape === "object" && shape !== null) {
      return new Set(Object.keys(shape as Record<string, unknown>));
    }
  }
  return new Set();
}

function unknownObjectFields(
  existing: unknown,
  schemaKeys: ReadonlySet<string>,
): Record<string, unknown> {
  if (!isRecordLike(existing)) return {};
  const unknown: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existing)) {
    if (!schemaKeys.has(key)) unknown[key] = value;
  }
  return unknown;
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

/** Raised when guidance generation could not commit because its basis changed twice. */
export class GuidanceStaleError extends Error {
  readonly code = "GUIDANCE_STALE" as const;
  constructor(userId: string, nodeId: string) {
    super(`map-service: guidance basis for "${nodeId}" (user ${userId}) changed before commit`);
    this.name = "GuidanceStaleError";
  }
}

/** Raised when a domain-mode read targets a user whose map has not been initialized. */
export interface ForkImportEntryPlan {
  readonly id: string;
  readonly node: KnowledgeNode;
  readonly allowNoteCreation: boolean;
  readonly htmlFiles: ReadonlyArray<{ filename: string; content: string }>;
  readonly note?: NotePackage;
}

export interface ForkImportPlan {
  readonly entries: readonly ForkImportEntryPlan[];
  readonly rootParentId: string;
  readonly rootNewIds: readonly string[];
  readonly orphanLinks: ReadonlyArray<{ linkId: string; targetId: string }>;
  readonly newIds: ReadonlySet<string>;
}

export class MapNotInitializedError extends Error {
  readonly code = "MAP_NOT_INITIALIZED" as const;
  constructor(readonly userId: string) {
    super(`map-service: map for user "${userId}" is not initialized`);
    this.name = "MapNotInitializedError";
  }
}

/** Raised inside the protected write critical section when expected_revision is stale. */
export class RevisionConflictError extends Error {
  readonly code = "REVISION_CONFLICT" as const;
  constructor(
    readonly currentRevision: number,
    readonly expectedRevision: number,
  ) {
    super(`revision conflict: expected ${expectedRevision}, current ${currentRevision}`);
    this.name = "RevisionConflictError";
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

export interface MapServiceOptions {
  /** Test-only transaction hooks (crash injection); production leaves unset. */
  readonly transactionHooks?: TransactionHooks;
}

export class MapService {
  /** Per-user FIFO write lock (concurrency primitive). Delegated to from
   *  {@link withWriteLock}/{@link withWriteLockTimed}/{@link getLockHolder}/
   *  {@link snapshotLocks}. See concurrency/write-lock.ts for the full design. */
  private readonly writeLock: WriteLock;
  /** Version state is scoped by the resolved map directory key (`userId` here). */
  private readonly dataVersionStates = new Map<string, DataVersionState>();
  private _lastDataVersionState: DataVersionState = DEFAULT_DATA_VERSION_STATE;

  /** Content revisions live in the shared per-physical-map runtime registry
   *  (concurrency/runtime-state.ts), keyed by the canonical map directory, so
   *  multiple MapService instances on the same data directory observe one
   *  counter (design §3.1/§3.3, T07). Intentionally NOT persisted: resets on
   *  backend restart; clients refresh once when the counter moves. */

  /** The root data directory (exposed so routes can access it for non-MapService operations) */
  readonly dataDir: string;
  private readonly transactionHooks: TransactionHooks | undefined;

  constructor(dataDir: string, options: MapServiceOptions = {}) {
    this.dataDir = dataDir;
    this.writeLock = writeLockForDataDir(dataDir);
    this.transactionHooks = options.transactionHooks;
  }

  /** Get the data version detected by the most recently accessed map. */
  get detectedDataVersion(): number {
    return this._lastDataVersionState.detectedVersion;
  }

  /** Get migration status for the most recently accessed map. */
  get migrationFailed(): boolean {
    return this._lastDataVersionState.migrationFailed;
  }

  /** Current content revision for a user (default 0). Shared across instances
   *  bound to the same physical map directory; in-memory only. */
  getRevision(userId: string): number {
    return getMapRevision(this.userDir(userId));
  }

  /** Bump the content revision for a user by 1 and return the new value.
   *  Called at logical-operation boundaries after map data has changed. */
  bumpRevision(userId: string): number {
    return bumpMapRevision(this.userDir(userId));
  }

  /** Current map identity generation (incremented by whole-map revert). */
  getMapIncarnation(userId: string): number {
    return getMapIncarnation(this.userDir(userId));
  }

  /** Bump map identity generation after a whole-map revert/rollback. */
  bumpMapIncarnation(userId: string): number {
    return bumpMapIncarnation(this.userDir(userId));
  }

  /** Reject reads/writes for maps isolated after an unrecoverable transaction. */
  private assertMapUsable(userId: string, operation: string): void {
    const mapDir = this.userDir(userId);
    if (!isMapIsolated(mapDir)) return;
    const record = getMapIsolation(mapDir);
    throw new MapIsolatedError(
      `map-service: ${operation} rejected — map "${mapDir}" is isolated (operation ${record?.txId ?? "unknown"}: ${record?.reason ?? "unknown"})`,
      { operationId: record?.txId ?? null },
    );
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

  /** Canonical per-map gate key shared by all MapService instances/aliases. */
  private mapGateKey(userId: string): LockKey {
    return makeLockKey("gate", toScopeKey(resolvePhysicalPath(this.userDir(userId))), "");
  }

  /** Coordinator gate acquisition (shared reads / exclusive writes), reentrant
   *  inside an already-held transaction context. */
  private async withMapGate<T>(
    userId: string,
    mode: "shared" | "exclusive",
    fn: () => Promise<T>,
    opts: { timeoutMs?: number; signal?: AbortSignal; label?: string } = {},
  ): Promise<T> {
    // Compat mode (stages 0–3 default): legacy whole-turn/user lock stays the
    // only outer serializer; the coordinator gate is opt-in via domain mode so
    // existing contracts (e.g. note reads not waiting for a chat turn lock)
    // remain unchanged. Stage 4 flips the default and retires the legacy layer.
    if (!isDomainConcurrencyEnabled()) {
      return await fn();
    }
    return defaultLockManager.withLocks(
      [{ key: this.mapGateKey(userId), mode }],
      {
        timeoutMs: opts.timeoutMs ?? INTERACTIVE_LOCK_TIMEOUT_MS,
        signal: opts.signal,
        label: opts.label ?? "map-service",
      },
      async () => await fn(),
    );
  }

  /** Protected stable read (design §3.3): shared gate + publish vector check,
   *  retry once, then fall back to the exclusive gate. Compat mode keeps the
   *  legacy unlocked read path. */
  private async protectedRead<T>(
    userId: string,
    fn: () => Promise<T>,
    label = "protected-read",
  ): Promise<T> {
    if (!isDomainConcurrencyEnabled()) return await fn();
    const mapDir = this.userDir(userId);
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = captureReadState([mapDir]);
      const value = await this.withMapGate(userId, "shared", fn, { label });
      const after = captureReadState([mapDir]);
      if (isStableRead(before, after)) return value;
    }
    return this.withMapGate(userId, "exclusive", fn, { label: `${label}:exclusive` });
  }

  /**
   * Public stable-read boundary for routes that read raw files outside the
   * typed MapService API (e.g. static page serving). In domain mode this
   * waits for in-flight publications and validates publish state; compat mode
   * keeps the legacy unlocked read.
   */
  async withStableRead<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    this.assertMapUsable(userId, "stableRead");
    return this.protectedRead(userId, fn, "route-stable-read");
  }

  private translateGateBusy(userId: string, err: unknown): never {
    if (err instanceof MapBusyError) {
      if (err.reason === "aborted") throw abortError("write lock wait aborted by abort signal");
      throw new LockAcquireTimeoutError(userId, err.waitedMs, this.getLockHolder(userId));
    }
    throw err;
  }

  private domainHolderKey(userId: string): string {
    return toScopeKey(resolvePhysicalPath(this.userDir(userId)));
  }

  private domainWriteState(userId: string): {
    userId: string;
    holding: boolean;
    holder: LockHolder | null;
    pending: number;
  } {
    const key = this.domainHolderKey(userId);
    let state = domainWriteStates.get(key);
    if (!state) {
      state = { userId, holding: false, holder: null, pending: 0 };
      domainWriteStates.set(key, state);
    }
    state.userId = userId;
    return state;
  }

  /** Serialize write operations for a given user. Delegates to {@link writeLock}
   *  for dual-track legacy serialization, then takes the coordinator's exclusive
   *  per-map gate around the callback (design §3.1 legacy < gate ordering).
   *  Reentrant within the same async context. */
  async withWriteLock<T>(userId: string, fn: () => Promise<T>, holderId?: string): Promise<T> {
    if (isDomainConcurrencyEnabled()) {
      assertTurnMapGenerationCurrent(userId, getMapIncarnation(this.userDir(userId)));
      const gateKey = this.mapGateKey(userId);
      if (hasHeld([gateKey], "exclusive")) return await fn();
      const writeState = this.domainWriteState(userId);
      writeState.pending++;
      let acquired = false;
      try {
        return await this.withMapGate(
          userId,
          "exclusive",
          async () => {
            acquired = true;
            writeState.pending = Math.max(0, writeState.pending - 1);
            const holderKey = this.domainHolderKey(userId);
            writeState.holding = true;
            if (holderId) {
              const holder = { sessionId: holderId, acquiredAt: Date.now() };
              writeState.holder = holder;
              domainWriteHolders.set(holderKey, holder);
            }
            try {
              return await fn();
            } finally {
              writeState.holding = false;
              writeState.holder = null;
              if (holderId) {
                const current = domainWriteHolders.get(holderKey);
                if (current?.sessionId === holderId) domainWriteHolders.delete(holderKey);
              }
            }
          },
          { label: holderId ? `write:${holderId}` : "write" },
        );
      } catch (err) {
        this.translateGateBusy(userId, err);
      } finally {
        if (!acquired) writeState.pending = Math.max(0, writeState.pending - 1);
      }
    }
    return this.writeLock.withWriteLock(
      userId,
      async () => {
        assertTurnMapGenerationCurrent(userId, getMapIncarnation(this.userDir(userId)));
        try {
          return await this.withMapGate(userId, "exclusive", fn, {
            label: holderId ? `write:${holderId}` : "write",
          });
        } catch (err) {
          this.translateGateBusy(userId, err);
        }
      },
      holderId,
    );
  }

  /** Same as {@link withWriteLock} but with a bounded wait; rejects with
   *  {@link LockAcquireTimeoutError} on timeout. Optional `signal`: aborting it
   *  while queued rejects with AbortError immediately (application-layer abort
   *  channel — see write-lock.ts). */
  async withWriteLockTimed<T>(
    userId: string,
    fn: () => Promise<T>,
    opts: { timeoutMs?: number; holderId?: string; onWait?: (holder: LockHolder | null) => void; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (isDomainConcurrencyEnabled()) {
      assertTurnMapGenerationCurrent(userId, getMapIncarnation(this.userDir(userId)));
      const gateKey = this.mapGateKey(userId);
      if (hasHeld([gateKey], "exclusive")) return await fn();
      const writeState = this.domainWriteState(userId);
      writeState.pending++;
      let acquired = false;
      try {
        return await this.withMapGate(
          userId,
          "exclusive",
          async () => {
            acquired = true;
            writeState.pending = Math.max(0, writeState.pending - 1);
            const holderKey = this.domainHolderKey(userId);
            writeState.holding = true;
            if (opts.holderId) {
              const holder = {
                sessionId: opts.holderId,
                acquiredAt: Date.now(),
              };
              writeState.holder = holder;
              domainWriteHolders.set(holderKey, holder);
            }
            try {
              return await fn();
            } finally {
              writeState.holding = false;
              writeState.holder = null;
              if (opts.holderId) {
                const current = domainWriteHolders.get(holderKey);
                if (current?.sessionId === opts.holderId) domainWriteHolders.delete(holderKey);
              }
            }
          },
          {
            timeoutMs: Math.min(opts.timeoutMs ?? INTERACTIVE_LOCK_TIMEOUT_MS, INTERACTIVE_LOCK_TIMEOUT_MS),
            signal: opts.signal,
            label: opts.holderId ? `turn:${opts.holderId}` : "write-timed",
          },
        );
      } catch (err) {
        if (err instanceof MapBusyError) {
          if (err.reason === "aborted") {
            throw abortError("write lock wait aborted by abort signal");
          }
          const timeoutMs = Math.min(
            opts.timeoutMs ?? INTERACTIVE_LOCK_TIMEOUT_MS,
            INTERACTIVE_LOCK_TIMEOUT_MS,
          );
          throw new LockAcquireTimeoutError(userId, timeoutMs, this.getLockHolder(userId));
        }
        this.translateGateBusy(userId, err);
      } finally {
        if (!acquired) writeState.pending = Math.max(0, writeState.pending - 1);
      }
    }
    return this.writeLock.withWriteLockTimed(
      userId,
      async () => {
        assertTurnMapGenerationCurrent(userId, getMapIncarnation(this.userDir(userId)));
        try {
          return await this.withMapGate(userId, "exclusive", fn, {
            timeoutMs: Math.min(opts.timeoutMs ?? INTERACTIVE_LOCK_TIMEOUT_MS, INTERACTIVE_LOCK_TIMEOUT_MS),
            signal: opts.signal,
            label: opts.holderId ? `turn:${opts.holderId}` : "write-timed",
          });
        } catch (err) {
          this.translateGateBusy(userId, err);
        }
      },
      opts,
    );
  }

  /**
   * Protected revisioned write: expected_revision check, business write and
   * revision bump all run inside one legacy+gate exclusive critical section
   * (design T07/I7). Invalid/non-numeric expected_revision skips the check to
   * preserve the existing REST/MCP compatibility contract.
   */
  async withRevisionedWrite<T>(
    userId: string,
    opts: {
      expectedRevision?: unknown;
      holderId?: string;
      bumpRevision?: boolean;
      signal?: AbortSignal;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    const run = async () => {
      let expected: number | null = null;
      if (opts.expectedRevision !== undefined && opts.expectedRevision !== null) {
        const parsed =
          typeof opts.expectedRevision === "number"
            ? opts.expectedRevision
            : Number(opts.expectedRevision);
        if (Number.isFinite(parsed)) expected = parsed;
      }
      if (expected !== null) {
        const current = this.getRevision(userId);
        if (current !== expected) {
          logWarn("map-service: optimistic revision conflict", { userId, expected, current });
          throw new RevisionConflictError(current, expected);
        }
      }
      const value = await fn();
      if (opts.bumpRevision !== false) this.bumpRevision(userId);
      return value;
    };
    if (opts.signal) {
      return this.withWriteLockTimed(userId, run, {
        holderId: opts.holderId ?? "revisioned-write",
        signal: opts.signal,
      });
    }
    return this.withWriteLock(userId, run, opts.holderId ?? "revisioned-write");
  }

  /** Who currently holds the write lock for this user (if anyone). Delegates to
   *  {@link writeLock}. */
  getLockHolder(userId: string): LockHolder | null {
    if (isDomainConcurrencyEnabled()) {
      return domainWriteHolders.get(this.domainHolderKey(userId)) ?? null;
    }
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
    if (isDomainConcurrencyEnabled()) {
      const dataDirPrefix = `${toScopeKey(resolvePhysicalPath(this.dataDir))}${path.sep}`;
      const out: Array<{
        userId: string;
        holding: boolean;
        holderSessionId: string | null;
        acquiredAt: number | null;
        queueLength: number;
      }> = [];
      for (const [key, state] of domainWriteStates) {
        if (!key.startsWith(dataDirPrefix) && key !== toScopeKey(resolvePhysicalPath(this.dataDir))) {
          continue;
        }
        out.push({
          userId: state.userId,
          holding: state.holding,
          holderSessionId: state.holder?.sessionId ?? null,
          acquiredAt: state.holder?.acquiredAt ?? null,
          queueLength: state.pending,
        });
      }
      return out;
    }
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

  /** Atomic single-file JSON publish preserving fs-extra's `spaces: 2` byte format. */
  private async writeJsonFileAtomic(target: string, value: unknown): Promise<void> {
    const dir = path.dirname(target);
    await fse.ensureDir(dir);
    const tmp = path.join(
      dir,
      `.${path.basename(target)}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    );
    try {
      await fse.writeJson(tmp, value, { spaces: 2 });
      await atomicRename(tmp, target);
    } finally {
      await fse.remove(tmp).catch(() => undefined);
    }
  }

  /** Verify the live node directory exists before writing node-scoped accessory
   *  files. Compat mode keeps the legacy create-on-write behavior (stages 0-3);
   *  domain mode enforces I4: accessory writes never resurrect a missing live dir. */
  private async requireLiveNode(
    userId: string,
    nodeId: string,
    operation: string,
  ): Promise<KnowledgeNode | null> {
    try {
      return await this.readNode(userId, nodeId);
    } catch (err) {
      if (err instanceof MapIsolatedError) throw err;
      if (!isDomainConcurrencyEnabled()) return null;
      throw new Error(`map-service: ${operation} node "${nodeId}" does not exist`, { cause: err });
    }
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
    this.assertMapUsable(userId, "readMap");
    return this.withMapGate(userId, "shared", async () => await this.readMapUnlocked(userId));
  }

  private async readMapUnlocked(userId: string): Promise<MapRoot> {
    const raw: unknown = await fse.readJson(this.mapPath(userId));
    this.rememberDataVersionState(userId, raw);
    return MapRootSchema.parse(raw);
  }

  private async prepareMapWrite(
    userId: string,
    data: MapRoot,
  ): Promise<{ path: string; value: MapRoot; content: string }> {
    const state = await this.ensureDataVersionState(userId);
    const effectiveDataVersion = state.migrationFailed ? state.detectedVersion : CURRENT_DATA_VERSION;
    const parsed = MapRootSchema.parse({
      ...data,
      _version: effectiveDataVersion,
      _migration_failed: state.migrationFailed ? true : undefined,
    });
    return {
      path: this.mapPath(userId),
      value: parsed,
      content: JSON.stringify(parsed, null, 2),
    };
  }

  async writeMap(userId: string, data: MapRoot): Promise<void> {
    this.assertMapUsable(userId, "writeMap");
    await this.withWriteLock(userId, async () => {
      const prepared = await this.prepareMapWrite(userId, data);
      await this.writeJsonFileAtomic(prepared.path, prepared.value);
    }, "writeMap");
  }

  async readNode(userId: string, nodeId: string): Promise<KnowledgeNode> {
    this.assertMapUsable(userId, "readNode");
    return this.withMapGate(userId, "shared", async () => await this.readNodeUnlocked(userId, nodeId));
  }

  /**
   * Lock-free node metadata read for note endpoints. Note bodies live outside
   * the map lock tree and node.json is replaced atomically; reads must not
   * block behind a long map write (or fail with MAP_BUSY). In compat mode
   * readNode is already gate-free, so behavior is unchanged.
   */
  async readNodeForNote(userId: string, nodeId: string): Promise<KnowledgeNode> {
    this.assertMapUsable(userId, "readNodeForNote");
    if (!isDomainConcurrencyEnabled()) {
      return this.readNode(userId, nodeId);
    }
    return this.readNodeUnlocked(userId, nodeId);
  }

  private async readNodeUnlocked(userId: string, nodeId: string): Promise<KnowledgeNode> {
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

  /** Domain mode: publish node.json + mastery.json as one journal transaction. */
  private async writeNodeTransactional(
    userId: string,
    node: KnowledgeNode,
    allowNoteCreation: boolean,
    label: string,
  ): Promise<void> {
    const prep = await this.prepareNodeWrite(userId, node, allowNoteCreation);
    await runFileTransaction({
      dataDir: this.dataDir,
      mapDirs: [this.userDir(userId)],
      gateMode: "exclusive",
      bumpRevision: false,
      label,
      hooks: this.transactionHooks,
      prepare: async (builder) => {
        await builder.mkdir(path.dirname(prep.nodePath));
        await builder.write(prep.nodePath, prep.nodeContent);
        await builder.write(prep.masteryPath, prep.masteryContent);
      },
    });
  }

  async writeNode(userId: string, node: KnowledgeNode): Promise<void> {
    await this.withWriteLock(userId, async () => {
      if (isDomainConcurrencyEnabled()) {
        await this.writeNodeTransactional(userId, node, false, `map-service:writeNode:${userId}:${node.id}`);
        return;
      }
      await this.writeNodeInternal(userId, node, false);
    }, "writeNode");
  }

  /**
   * Trusted import path: the caller (package importer) has already validated
   * note manifest/body bytes and assigned a fresh note_uid.
   */
  async writeNodeForImport(userId: string, node: KnowledgeNode): Promise<void> {
    await this.withWriteLock(userId, async () => {
      if (isDomainConcurrencyEnabled()) {
        await this.writeNodeTransactional(
          userId,
          node,
          true,
          `map-service:writeNodeForImport:${userId}:${node.id}`,
        );
        return;
      }
      await this.writeNodeInternal(userId, node, true);
    }, "writeNodeForImport");
  }

  /**
   * Write an auxiliary file inside an existing live node directory under the
   * map write lock. Prevents delete/crash races from resurrecting a node
   * directory (I4) and replaces scattered direct fse.writeJson calls from
   * agent flow / plan tools. Paths are confined to the node directory and the
   * write is atomic (tmp in same directory + atomicRename).
   */
  async writeNodeAuxFile(
    userId: string,
    nodeId: string,
    relPath: string,
    content: string,
    opts: { label?: string } = {},
  ): Promise<void> {
    await this.withWriteLock(userId, async () => {
      this.assertMapUsable(userId, "writeNodeAuxFile");
      const nodeDir = this.nodeDir(userId, nodeId);
      if (!(await fse.pathExists(path.join(nodeDir, "node.json")))) {
        throw new Error(`map-service: writeNodeAuxFile 节点 "${nodeId}" 不存在，拒绝写入辅助文件`);
      }
      const target = this.resolveNodeAuxPath(nodeDir, relPath);
      const parentDir = path.dirname(target);
      await fse.ensureDir(parentDir);
      const tmpPath = path.join(
        parentDir,
        `.${path.basename(target)}.aux-${process.pid}-${Date.now()}`,
      );
      try {
        await fse.writeFile(tmpPath, content, "utf-8");
        await atomicRename(tmpPath, target);
      } catch (err) {
        await fse.remove(tmpPath).catch(() => undefined);
        throw err;
      }
    }, opts.label ?? "writeNodeAuxFile");
  }

  /**
   * Remove an auxiliary file only if the node directory is still live. Missing
   * nodes/files are a no-op (never resurrect the node directory).
   */
  async removeNodeAuxFile(
    userId: string,
    nodeId: string,
    relPath: string,
    opts: { label?: string } = {},
  ): Promise<boolean> {
    return await this.withWriteLock(userId, async () => {
      this.assertMapUsable(userId, "removeNodeAuxFile");
      const nodeDir = this.nodeDir(userId, nodeId);
      if (!(await fse.pathExists(path.join(nodeDir, "node.json")))) return false;
      const target = this.resolveNodeAuxPath(nodeDir, relPath);
      if (!(await fse.pathExists(target))) return false;
      await fse.remove(target);
      return true;
    }, opts.label ?? "removeNodeAuxFile");
  }

  private resolveNodeAuxPath(nodeDir: string, relPath: string): string {
    const segments = relPath.split(/[\\/]+/);
    if (
      relPath.length === 0 ||
      relPath.startsWith("/") ||
      relPath.startsWith("\\") ||
      segments.some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      throw new Error(`map-service: illegal auxiliary node path "${relPath}"`);
    }
    const target = path.resolve(nodeDir, ...segments);
    const rel = path.relative(path.resolve(nodeDir), target);
    if (rel.startsWith("..") || path.isAbsolute(rel) || rel === "") {
      throw new Error(`map-service: auxiliary node path escapes node directory "${relPath}"`);
    }
    return target;
  }

  /** Purely plan the node/mastery file contents for a write (no disk writes). */
  private async prepareNodeWrite(
    userId: string,
    node: KnowledgeNode,
    allowNoteCreation: boolean,
    existingRawOverride?: { node?: unknown; mastery?: unknown },
  ): Promise<{
    nodePath: string;
    masteryPath: string;
    nodeValue: object;
    masteryValue: object;
    nodeContent: string;
    masteryContent: string;
  }> {
    this.assertMapUsable(userId, "writeNode");
    const state = await this.ensureDataVersionState(userId);
    const effectiveDataVersion = state.migrationFailed ? state.detectedVersion : CURRENT_DATA_VERSION;
    const nodePath = this.nodePath(userId, node.id);
    const targetPathExisted = existingRawOverride
      ? existingRawOverride.node !== undefined
      : await fse.pathExists(nodePath);
    const existingNodeRaw: unknown = existingRawOverride
      ? existingRawOverride.node
      : targetPathExisted
        ? await fse.readJson(nodePath)
        : undefined;
    let noteUid = node.note_uid;
    if (targetPathExisted) {
      if (isRecord(existingNodeRaw) && existingNodeRaw.node_type === "page:note") {
        if (node.node_type !== "page:note" || typeof existingNodeRaw.note_uid !== "string") {
          throw new Error(`map-service: note identity for "${node.id}" cannot be changed`);
        }
        if (noteUid !== undefined && noteUid !== existingNodeRaw.note_uid) {
          throw new Error(`map-service: note_uid for "${node.id}" is immutable`);
        }
        noteUid = existingNodeRaw.note_uid;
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
      if (isRecord(existingNodeRaw)) {
        guidanceToWrite = (existingNodeRaw.guidance as NodeGuidance | null | undefined) ?? null;
      } else if (targetPathExisted) {
        guidanceToWrite = null;
      } else {
        try {
          const existingRaw = await fse.readJson(this.nodePath(userId, node.id)) as { guidance?: NodeGuidance | null };
          guidanceToWrite = existingRaw.guidance ?? null;
        } catch (err) {
          // existing node.json unreadable — default guidance to null (non-critical)
          logWarn("map-service: writeNode — existing node.json unreadable, guidance defaults to null", { userId, nodeId: node.id, err: err instanceof Error ? err.message : String(err) });
          guidanceToWrite = null;
        }
      }
    }

    const parsed = schema.parse({
      ...nodeData,
      ...(effectiveDataVersion >= 7 ? { guidance: guidanceToWrite ?? null } : {}),
      _version: effectiveDataVersion,
    }) as KnowledgeNode;
    // Domain mode preserves unknown raw content fields across writes (design
    // §3.2 C(X) includes unknown content fields; schema output is not a reason
    // to drop data written by a newer/older reader).
    let unknownNodeFields: Record<string, unknown> = {};
    const masterySchema = resolveMasterySchema(effectiveDataVersion);
    let unknownMasteryFields: Record<string, unknown> = {};
    if (isDomainConcurrencyEnabled()) {
      try {
        const rawExistingNode: unknown = existingRawOverride
          ? existingRawOverride.node
          : await fse.readJson(this.nodePath(userId, parsed.id));
        unknownNodeFields = unknownObjectFields(rawExistingNode, schemaShapeKeys(schema));
      } catch {
        // new node or unreadable existing: no unknown fields to preserve
      }
      try {
        const rawExistingMastery: unknown = existingRawOverride
          ? existingRawOverride.mastery
          : await fse.readJson(this.masteryPath(userId, parsed.id));
        unknownMasteryFields = unknownObjectFields(
          rawExistingMastery,
          schemaShapeKeys(masterySchema),
        );
      } catch {
        // mastery absent/unreadable: read side treats it as empty
      }
    }

    // Use version-aware mastery schema for writing
    const masteryObj: Record<string, unknown> = {
      mastery, last_topic, first_learn, last_review,
      _version: effectiveDataVersion,
    };
    if (effectiveDataVersion >= 3) {
      masteryObj.quiz_count = quiz_count ?? 0;
      masteryObj.last_quiz_at = last_quiz_at;
      masteryObj.concepts = concepts ?? [];
    }
    const nodeValue = { ...unknownNodeFields, ...parsed };
    const masteryValue = { ...unknownMasteryFields, ...masterySchema.parse(masteryObj) };
    return {
      nodePath: this.nodePath(userId, parsed.id),
      masteryPath: this.masteryPath(userId, parsed.id),
      nodeValue,
      masteryValue,
      nodeContent: JSON.stringify(nodeValue, null, 2),
      masteryContent: JSON.stringify(masteryValue, null, 2),
    };
  }

  private async writeNodeInternal(
    userId: string,
    node: KnowledgeNode,
    allowNoteCreation: boolean,
  ): Promise<void> {
    const prepared = await this.prepareNodeWrite(userId, node, allowNoteCreation);
    const nodeDir = path.dirname(prepared.nodePath);
    await fse.ensureDir(nodeDir);
    // 原子发布：同目录 tmp 写完后 rename 覆盖（与 TaskBatch §6 同模式）。
    // 根因：直写 writeJson 时并发读会抓到半截 JSON（C7 变体A 高负载 flaky 红）。
    const tmpPath = path.join(
      nodeDir,
      `node.json.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`,
    );
    try {
      await fse.writeFile(tmpPath, prepared.nodeContent, "utf-8");
      await atomicRename(tmpPath, prepared.nodePath);
    } finally {
      // 发布失败残留 tmp：尽力清（不清也无害：目录扫描只认 .html/node.json）。
      await fse.remove(tmpPath).catch(() => {});
    }
    await this.writeJsonFileAtomic(prepared.masteryPath, prepared.masteryValue);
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
    this.assertMapUsable(userId, "readFullMap");
    try {
      return await this.protectedRead(
        userId,
        async () => await this.readFullMapUnlocked(userId),
        "readFullMap",
      );
    } catch (err) {
      if (err instanceof MapIsolatedError || err instanceof MapBusyError) throw err;
      // Domain mode: readFullMap is a pure read; missing or unreadable maps
      // are reported to the caller (routes initialize at their own boundary).
      if (isDomainConcurrencyEnabled()) {
        if (!(await fse.pathExists(this.mapPath(userId)))) {
          throw new MapNotInitializedError(userId);
        }
        throw err;
      }
      logWarn("map-service: map.json not found, initializing default template", { userId });
      await this.ensureUserInitialized(userId);
      return await this.protectedRead(
        userId,
        async () => await this.readFullMapUnlocked(userId),
        "readFullMap:init",
      );
    }
  }

  /**
   * Stable read boundary for tool reads: take the parsed node and its raw
   * semantic domain snapshot inside the same protected read (same gate, same
   * generation/bytes), so a tool response can never be observed against a
   * newer state than the data it returned (design §3.2/§3.3).
   */
  async getNodeWithObservation(
    userId: string,
    nodeId: string,
  ): Promise<{ node: KnowledgeNode; observation: NodeObservationSnapshot }> {
    this.assertMapUsable(userId, "getNodeWithObservation");
    return this.protectedRead(
      userId,
      async () => {
        const mapDir = this.userDir(userId);
        const physicalMapDir = resolvePhysicalPath(mapDir);
        const node = await this.readNodeUnlocked(userId, nodeId);
        const tokens = await computeNodeDomainsFromDisk(this.nodeDir(userId, nodeId));
        return {
          node,
          observation: {
            mapKey: toScopeKey(physicalMapDir),
            nodeId,
            mapIncarnation: getMapIncarnation(mapDir),
            nodeIncarnation: getNodeIncarnation(mapDir, nodeId),
            content: tokens.content,
            structure: tokens.structure,
          },
        };
      },
      "getNodeWithObservation",
    );
  }

  /**
   * Explicit idempotent map initialization entry (request boundary). Under the
   * write lock, re-check whether a concurrent first caller already created the
   * map before overwriting it (concurrent first opens must initialize once).
   */
  async ensureUserInitialized(userId: string, subjects = DEFAULT_SUBJECTS): Promise<void> {
    this.assertMapUsable(userId, "ensureUserInitialized");
    if (await fse.pathExists(this.mapPath(userId))) return;
    await this.withWriteLock(
      userId,
      async () => {
        if (await fse.pathExists(this.mapPath(userId))) return;
        await this.initUser(userId, subjects);
      },
      "ensureUserInitialized",
    );
  }

  /**
   * Read the raw semantic domain snapshot for one node under a protected read
   * (C/S digests + map/node identity generations). Used by observation reads
   * and tool pre-write validation (design §3.2).
   */
  async getNodeObservation(userId: string, nodeId: string): Promise<NodeObservationSnapshot> {
    this.assertMapUsable(userId, "getNodeObservation");
    return this.protectedRead(
      userId,
      async () => {
        const mapDir = this.userDir(userId);
        const physicalMapDir = resolvePhysicalPath(mapDir);
        const tokens = await computeNodeDomainsFromDisk(this.nodeDir(userId, nodeId));
        return {
          mapKey: toScopeKey(physicalMapDir),
          nodeId,
          mapIncarnation: getMapIncarnation(mapDir),
          nodeIncarnation: getNodeIncarnation(mapDir, nodeId),
          content: tokens.content,
          structure: tokens.structure,
        };
      },
      "getNodeObservation",
    );
  }

  private async readFullMapUnlocked(userId: string): Promise<MapRoot & { nodes: Record<string, KnowledgeNode & {
    has_html: boolean;
    has_note: boolean;
    html_file?: string;
    html_files: string[];
    is_link: boolean;
    target_label?: string;
    note_source_id?: string;
  }> }> {
    const root = await this.readMap(userId);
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
    options: {
      /** Additional files published in the same transaction (e.g. idempotency receipt). */
      extraWrites?: ReadonlyArray<{ path: string; content: string | Buffer }>;
    } = {},
  ): Promise<void> {
    if (node.node_type === "page:note" || node.note_uid !== undefined) {
      throw new Error("map-service: notes must be created through addNoteNode");
    }
    await this.addNodeInternal(userId, parentId, node, {
      extraWrites: options.extraWrites,
    });
  }

  /**
   * MCP batch addition: add a topologically ordered list of new nodes plus
   * their initial HTML pages. Domain mode plans and publishes every node,
   * parent children update, root map entry and page file as one journal
   * transaction (T09); compat keeps the legacy per-item addNode/addHtmlFile.
   */
  async addBatchNodesWithHtml(
    userId: string,
    items: ReadonlyArray<{
      parentId: string;
      nodeId: string;
      label: string;
      status?: KnowledgeNode["status"];
      filename: string;
      content: string;
    }>,
    options: {
      /** Additional files published in the same transaction (e.g. idempotency receipt). */
      extraWrites?: ReadonlyArray<{ path: string; content: string | Buffer }>;
    } = {},
  ): Promise<void> {
    if (items.length === 0) return;
    await this.withWriteLock(
      userId,
      async () => {
        if (!isDomainConcurrencyEnabled()) {
          for (const item of items) {
            await this.addNode(userId, item.parentId, {
              id: item.nodeId,
              label: item.label,
              ...(item.status ? { status: item.status } : {}),
            });
            await this.addHtmlFile(userId, item.nodeId, item.filename, item.content);
          }
          for (const extra of options.extraWrites ?? []) {
            await fse.ensureDir(path.dirname(extra.path));
            await fse.writeFile(extra.path, extra.content);
          }
          return;
        }
        const newNodes = new Map<string, KnowledgeNode>();
        const existingParents = new Map<string, KnowledgeNode>();
        const dirtyParents = new Set<string>();
        let mapSnapshot: MapRoot | undefined;
        let mapDirty = false;
        const version = this.effectiveDataVersionFor(userId);

        for (const item of items) {
          if (item.nodeId === "root") {
            throw new Error(`map-service: addNode refuses reserved id "root"`);
          }
          if (newNodes.has(item.nodeId)) {
            throw new Error(`map-service: duplicate batch node id "${item.nodeId}"`);
          }
          if (await fse.pathExists(this.nodeDir(userId, item.nodeId))) {
            throw new Error(`map-service: node id "${item.nodeId}" already exists`);
          }
          let parent: KnowledgeNode | undefined;
          if (item.parentId !== "root") {
            parent = newNodes.get(item.parentId);
            if (!parent) {
              parent = existingParents.get(item.parentId);
              if (!parent) {
                try {
                  parent = await this.readNode(userId, item.parentId);
                } catch (err) {
                  if (err instanceof MapIsolatedError) throw err;
                  throw new Error(`map-service: parent node "${item.parentId}" does not exist`, {
                    cause: err,
                  });
                }
                if (isLinkNode(parent)) {
                  throw new Error(
                    `map-service: soft-link "${parent.label}" is a leaf and cannot contain nodes`,
                  );
                }
                existingParents.set(item.parentId, parent);
              }
            }
          }
          const node: KnowledgeNode = {
            id: item.nodeId,
            label: item.label,
            ...(item.parentId === "root" ? {} : { parent: item.parentId }),
            status: item.status ?? "unvisited",
            children: [],
            relations: [],
            level: "general",
            tags: [],
            node_type: "knowledge",
            html_files: [item.filename],
            primary_html_file: null,
            link_target: null,
            guidance: null,
            _version: version,
          };
          newNodes.set(item.nodeId, node);
          if (parent) {
            if (!parent.children.includes(item.nodeId)) parent.children.push(item.nodeId);
            if (!newNodes.has(parent.id)) dirtyParents.add(parent.id);
          } else {
            if (!mapSnapshot) mapSnapshot = await this.readMap(userId);
            mapSnapshot.children.push({
              id: item.nodeId,
              label: item.label,
              ref: `nodes/${item.nodeId}/node.json`,
            });
            mapDirty = true;
          }
        }

        const steps: Array<{ path: string; content: string | Buffer }> = [];
        for (const item of items) {
          const node = newNodes.get(item.nodeId)!;
          const prep = await this.prepareNodeWrite(userId, node, false);
          steps.push(
            { path: prep.nodePath, content: prep.nodeContent },
            { path: prep.masteryPath, content: prep.masteryContent },
            { path: path.join(this.nodeDir(userId, item.nodeId), item.filename), content: item.content },
          );
        }
        for (const parentId of [...dirtyParents].sort()) {
          const parent = existingParents.get(parentId);
          if (!parent) continue;
          const prep = await this.prepareNodeWrite(userId, parent, false);
          steps.push(
            { path: prep.nodePath, content: prep.nodeContent },
            { path: prep.masteryPath, content: prep.masteryContent },
          );
        }
        if (mapDirty && mapSnapshot) {
          const preparedMap = await this.prepareMapWrite(userId, mapSnapshot);
          steps.push({ path: preparedMap.path, content: preparedMap.content });
        }
        for (const extra of options.extraWrites ?? []) {
          steps.push({ path: extra.path, content: extra.content });
        }

        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:addBatchNodesWithHtml:${userId}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            const madeDirs = new Set<string>();
            const ensureBuilderDir = async (dir: string): Promise<void> => {
              if (madeDirs.has(dir)) return;
              madeDirs.add(dir);
              await builder.mkdir(dir);
            };
            for (const item of items) {
              await ensureBuilderDir(this.nodeDir(userId, item.nodeId));
            }
            for (const step of steps) {
              await ensureBuilderDir(path.dirname(step.path));
              await builder.write(step.path, step.content);
            }
          },
        });
        for (const newId of newNodes.keys()) {
          bumpNodeIncarnation(this.userDir(userId), newId);
        }
      },
      "addBatchNodesWithHtml",
    );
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
    options: {
      rejectExisting?: boolean;
      allowNoteCreation?: boolean;
      /** Additional files to publish in the same transaction (inbox index etc.). */
      extraWrites?: ReadonlyArray<{ path: string; content: string | Buffer }>;
    } = {},
  ): Promise<void> {
    await this.ensureDataVersionState(userId);
    if (node.id === "root") {
      throw new Error(`map-service: addNode refuses reserved id "root"`);
    }
    if ((node as { link_target?: unknown }).link_target != null) {
      throw new Error("map-service: addNode does not accept link_target; use addLinkNode");
    }

    const existedBefore = await fse.pathExists(this.nodeDir(userId, node.id));
    const fullNode: KnowledgeNode = {
      ...node,
      // I1: non-root nodes mirror their actual parent in node.json; root-level
      // nodes omit the field. Existing callers often omitted `parent` (F8).
      ...(parentId === "root" ? {} : { parent: parentId }),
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
          if (err instanceof MapIsolatedError) throw err;
          throw new Error(`map-service: parent node "${parentId}" does not exist`, { cause: err });
        }
        if (parent && isLinkNode(parent)) {
          throw new Error(`map-service: soft-link "${parent.label}" is a leaf and cannot contain nodes`);
        }
      }

      if (isDomainConcurrencyEnabled()) {
        // One journal transaction publishes node + mastery + parent/root index
        // + resolved orphan cleanup atomically (T09 composite operation).
        const nodePrep = await this.prepareNodeWrite(
          userId,
          fullNode,
          options.allowNoteCreation === true,
        );
        const steps: Array<{ path: string; content: string | Buffer }> = [
          { path: nodePrep.nodePath, content: nodePrep.nodeContent },
          { path: nodePrep.masteryPath, content: nodePrep.masteryContent },
        ];
        if (parentId === "root") {
          const map = await this.readMap(userId);
          if (!map.children.some((child) => child.id === node.id)) {
            map.children.push({ id: node.id, label: node.label, ref: `nodes/${node.id}/node.json` });
          }
          steps.push({ path: this.mapPath(userId), content: JSON.stringify(map, null, 2) });
        } else if (parent) {
          if (!parent.children.includes(node.id)) parent.children.push(node.id);
          const parentPrep = await this.prepareNodeWrite(userId, parent, false);
          steps.push(
            { path: parentPrep.nodePath, content: parentPrep.nodeContent },
            { path: parentPrep.masteryPath, content: parentPrep.masteryContent },
          );
        }
        const orphan = await this.readOrphan(userId);
        const kept = orphan.entries.filter((entry) => {
          const resolved = /^link_target missing: (.+)$/.exec(entry.reason ?? "");
          return !(resolved && resolved[1] === node.id);
        });
        if (kept.length !== orphan.entries.length) {
          steps.push({
            path: this.orphanPath(userId),
            content: JSON.stringify({ ...orphan, entries: kept }, null, 2),
          });
        }
        for (const extra of options.extraWrites ?? []) {
          steps.push({ path: extra.path, content: extra.content });
        }
        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:addNode:${userId}:${node.id}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            await builder.mkdir(this.nodeDir(userId, node.id));
            for (const step of steps) {
              await builder.write(step.path, step.content);
            }
          },
        });
        if (!existedBefore) bumpNodeIncarnation(this.userDir(userId), node.id);
        return;
      }
      await this.writeNodeInternal(userId, fullNode, options.allowNoteCreation === true);
      // New node / re-created same ID gets a fresh identity generation.
      if (!existedBefore) bumpNodeIncarnation(this.userDir(userId), node.id);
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
      for (const extra of options.extraWrites ?? []) {
        await fse.ensureDir(path.dirname(extra.path));
        await fse.writeFile(extra.path, extra.content);
      }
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
    nodeOverride?: KnowledgeNode,
  ): Promise<void> {
    await this.addHtmlFiles(userId, nodeId, [{ filename, content }], opts, nodeOverride);
  }

  /**
   * Update a node's metadata and add/overwrite its HTML page in one journal
   * transaction (domain mode). Compat writes metadata then calls addHtmlFile.
   */
  async writeNodeAndAddHtmlFile(
    userId: string,
    node: KnowledgeNode,
    filename: string,
    content: string,
    opts: { allowBindingChange?: boolean } = {},
  ): Promise<void> {
    if (!isDomainConcurrencyEnabled()) {
      await this.writeNode(userId, node);
      await this.addHtmlFile(userId, node.id, filename, content, opts);
      return;
    }
    await this.addHtmlFiles(userId, node.id, [{ filename, content }], opts, node);
  }

  /** 批量写入页面文件（同一把写锁内完成）。
   *  `html_files` **只登记本次写入的文件名**，不做目录重扫 —— 目录里的历史孤儿页
   *  不会被"升格"为页面（`findHtmlFiles` 重扫会把任何 html 都当成页面，与本次事故同型）。 */
  async addHtmlFiles(
    userId: string,
    nodeId: string,
    files: ReadonlyArray<{ filename: string; content: string | Buffer }>,
    opts: { allowBindingChange?: boolean } = {},
    nodeOverride?: KnowledgeNode,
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
      const domain = isDomainConcurrencyEnabled();
      if (domain && !target) {
        throw new Error(`map-service: addHtmlFiles node "${nodeId}" does not exist`);
      }
      const nodeDir = this.nodeDir(userId, nodeId);
      if (!domain) await fse.ensureDir(nodeDir);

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
      }

      if (domain) {
        const fileMap = new Map<string, string | Buffer>();
        for (const file of files) fileMap.set(file.filename, file.content);
        const node = nodeOverride ?? await this.readNode(userId, nodeId);
        for (const filename of fileMap.keys()) {
          if (!node.html_files.includes(filename)) node.html_files.push(filename);
        }
        const prep = await this.prepareNodeWrite(userId, node, false);
        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:addHtmlFiles:${userId}:${nodeId}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            for (const [filename, content] of fileMap) {
              const targetPath = path.join(nodeDir, filename);
              await builder.mkdir(path.dirname(targetPath));
              await builder.write(targetPath, content);
            }
            await builder.write(prep.nodePath, prep.nodeContent);
            await builder.write(prep.masteryPath, prep.masteryContent);
          },
        });
        return;
      }

      for (const file of files) {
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

      const domain = isDomainConcurrencyEnabled();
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

          if (!domain) await fse.ensureDir(archiveDirOf(nodeDir));
          let destName = filename;
          if (usedNames.has(destName)) {
            const base = filename.replace(/\.html$/i, "");
            let idx = 2;
            while (usedNames.has(`${base}-${idx}.html`)) idx++;
            destName = `${base}-${idx}.html`;
          }
          const from = path.join(nodeDir, filename);
          const to = path.join(archiveDirOf(nodeDir), destName);
          if (!domain) await fse.move(from, to); // 同卷 rename：原子性最好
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
        const primaryAfter = domain
          ? pickBoundOrDerivedPrimary({ primary_html_file: boundPrimary }, working, nodeId)
          : pickBoundOrDerivedPrimary(
              { primary_html_file: boundPrimary },
              await findHtmlFiles(nodeDir),
              nodeId,
            );
        if (!opts.allowBindingChange && primaryAfter !== primaryBefore) {
          throw new Error(
            `archive post-check failed: primary page changed ${primaryBefore ?? "null"} → ${primaryAfter ?? "null"}`,
          );
        }

        if (domain) {
          if (moved.length > 0) {
            const node = await this.readNode(userId, nodeId);
            const archivedNames = moved.map((m) => m.filename);
            node.html_files = node.html_files.filter((f) => !archivedNames.includes(f));
            const prep = await this.prepareNodeWrite(userId, node, false);
            await runFileTransaction({
              dataDir: this.dataDir,
              mapDirs: [this.userDir(userId)],
              gateMode: "exclusive",
              bumpRevision: false,
              label: `map-service:archiveHtmlFiles:${userId}:${nodeId}`,
              hooks: this.transactionHooks,
              prepare: async (builder) => {
                await builder.mkdir(archiveDirOf(nodeDir));
                for (const move of moved) {
                  await builder.rename(move.from, move.to);
                }
                await builder.write(prep.nodePath, prep.nodeContent);
                await builder.write(prep.masteryPath, prep.masteryContent);
              },
            });
          }
        } else if (moved.length > 0) {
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
        // 回滚：把已移动的文件移回顶层（尽力而为，逐个留痕）；domain 事务未提交前无移动
        if (!domain) for (const m of [...moved].reverse()) {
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
      const nextNode = {
        ...nodeBefore,
        html_files: htmlFilesAfter,
        ...(decision.writeBinding ? { primary_html_file: decision.nextPrimary } : {}),
      };
      if (isDomainConcurrencyEnabled()) {
        // Domain mode: evaluate the display-page assertion before writing so
        // a divergence rejects with zero visible change (no transient node
        // write followed by a rollback write).
        const displayAfter = pickBoundOrDerivedPrimary(
          { primary_html_file: decision.writeBinding ? decision.nextPrimary : boundBefore },
          diskFiles0,
          nodeId,
        );
        if (displayAfter !== displayBefore) {
          throw new Error(
            `adopt post-check failed: primary page changed ${displayBefore ?? "null"} → ${displayAfter ?? "null"}`,
          );
        }
        await this.writeNode(userId, nextNode);
        return {
          nodeId,
          filenames: toAdopt,
          htmlFiles: htmlFilesAfter,
          primaryBefore: displayBefore,
          primaryAfter: displayAfter,
          bindingWritten: decision.writeBinding,
        };
      }
      await this.writeNode(userId, nextNode);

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

  /**
   * Patch raw mastery.json fields under the map write lock (no node.json
   * rewrite, no ensureDir on a missing node dir in domain mode). Unknown raw
   * mastery fields are preserved; domain mode refuses malformed mastery.json.
   */
  async updateMasteryFields(
    userId: string,
    nodeId: string,
    patch: { mastery?: string; last_topic?: string; last_review?: string },
    opts: { createIfMissing?: boolean } = {},
  ): Promise<boolean> {
    this.assertMapUsable(userId, "updateMastery");
    return this.withWriteLock(
      userId,
      async () => {
        const node = await this.requireLiveNode(userId, nodeId, "updateMastery");
        if (!node) return false;
        const masteryPath = this.masteryPath(userId, nodeId);
        let mastery: Record<string, unknown> = {};
        try {
          const raw: unknown = await fse.readJson(masteryPath);
          if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            throw new Error("mastery.json is not a JSON object");
          }
          mastery = raw as Record<string, unknown>;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            if (opts.createIfMissing === false) return false;
          } else if (isDomainConcurrencyEnabled()) {
            throw err;
          } else {
            logWarn("map-service: updateMasteryFields resetting unreadable mastery", {
              userId,
              nodeId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (patch.mastery !== undefined) mastery.mastery = patch.mastery;
        if (patch.last_topic !== undefined) mastery.last_topic = patch.last_topic;
        if (patch.last_review !== undefined) mastery.last_review = patch.last_review;
        mastery._version = CURRENT_DATA_VERSION;
        await this.writeJsonFileAtomic(masteryPath, mastery);
        return true;
      },
      "updateMastery",
    );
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

      if (isDomainConcurrencyEnabled() && !(await fse.pathExists(newDir))) {
        const sourceNode = await this.readNode(userId, oldId);
        const rawOldNode: unknown = await fse.readJson(this.nodePath(userId, oldId));
        let rawOldMastery: unknown;
        try {
          rawOldMastery = await fse.readJson(this.masteryPath(userId, oldId));
        } catch {
          rawOldMastery = undefined;
        }
        const movedNode: KnowledgeNode = {
          ...sourceNode,
          id: newId,
          ...(newLabel !== undefined ? { label: newLabel } : {}),
          children: [...sourceNode.children],
          relations: [...sourceNode.relations],
        };
        const movedPrep = await this.prepareNodeWrite(userId, movedNode, true, {
          node: rawOldNode,
          mastery: rawOldMastery,
        });

        // Content overrides for files inside the moved directory.
        const overrides = new Map<string, string | Buffer>();
        overrides.set("node.json", movedPrep.nodeContent);
        overrides.set("mastery.json", movedPrep.masteryContent);
        for (const htmlFile of movedNode.html_files) {
          const rel = htmlFile.split(/[\\/]/).join("/");
          try {
            const content = await fse.readFile(path.join(oldDir, ...rel.split("/")), "utf-8");
            const remapped = remapHtmlUrls(content, idMap, userId);
            if (remapped !== content) overrides.set(rel, remapped);
          } catch {
            logWarn("map-service: renameNodeId skipping unreadable html", { userId, oldId, htmlFile });
          }
        }
        for (const jsonFile of ["wrongbook.json", "quiz-evaluation.json"] as const) {
          try {
            const oldPath = path.join(oldDir, jsonFile);
            if (!(await fse.pathExists(oldPath))) continue;
            const raw = await fse.readFile(oldPath, "utf-8");
            const remapped = remapExtraJsonIds(raw, idMap);
            if (remapped !== raw) overrides.set(jsonFile, remapped);
          } catch {
            logWarn("map-service: renameNodeId skipping unreadable extra json", { userId, oldId, jsonFile });
          }
        }

        // Build mutable copies of every other affected node (readNode keeps mastery fields).
        const mutated = new Map<string, KnowledgeNode>();
        const getMutable = async (id: string): Promise<KnowledgeNode | undefined> => {
          const existing = mutated.get(id);
          if (existing) return existing;
          try {
            const source = await this.readNode(userId, id);
            const copy: KnowledgeNode = {
              ...source,
              children: [...source.children],
              relations: [...source.relations],
            };
            mutated.set(id, copy);
            return copy;
          } catch {
            return undefined;
          }
        };

        const writes = new Map<string, string | Buffer>();
        const map = await this.readMap(userId);
        const rootEntry = map.children.find((c) => c.id === oldId);
        if (rootEntry) {
          rootEntry.id = newId;
          rootEntry.ref = `nodes/${newId}/node.json`;
          if (newLabel !== undefined) rootEntry.label = newLabel;
          const mapPrep = await this.prepareMapWrite(userId, map);
          writes.set(mapPrep.path, mapPrep.content);
        }

        const treeParentIds = new Set<string>();
        for (const [id, n] of Object.entries(allNodes)) {
          if (id === oldId) continue;
          if (Array.isArray(n.children) && n.children.includes(oldId)) treeParentIds.add(id);
        }
        if (sourceNode.parent) treeParentIds.add(sourceNode.parent);
        for (const pid of treeParentIds) {
          const existing = mutated.get(pid) ?? allNodes[pid];
          if (!existing) {
            logWarn("map-service: renameNodeId skipping missing parent", { userId, oldId, parentId: pid });
            continue;
          }
          if (existing.children.includes(oldId)) {
            const parent = await getMutable(pid);
            if (parent) {
              parent.children = parent.children.map((c) => (c === oldId ? newId : c));
            }
          }
        }

        for (const childId of sourceNode.children) {
          const existing = mutated.get(childId) ?? allNodes[childId];
          if (!existing) {
            logWarn("map-service: renameNodeId skipping missing child", { userId, oldId, childId });
            continue;
          }
          if (existing.parent === oldId) {
            const child = await getMutable(childId);
            if (child) child.parent = newId;
          }
        }

        for (const id of Object.keys(allNodes)) {
          if (id === oldId) continue;
          const n = allNodes[id];
          const hasRel = Array.isArray(n.relations) && n.relations.includes(oldId);
          const hasLink = isLinkNode(n) && n.link_target === oldId;
          if (!hasRel && !hasLink) continue;
          const neighbor = await getMutable(id);
          if (!neighbor) {
            logWarn("map-service: renameNodeId skipping unreadable neighbor", { userId, oldId, id });
            continue;
          }
          if (neighbor.relations.includes(oldId)) {
            neighbor.relations = neighbor.relations.map((r) => (r === oldId ? newId : r));
          }
          if (isLinkNode(neighbor) && neighbor.link_target === oldId) {
            neighbor.link_target = newId;
          }
        }

        for (const [id, changed] of mutated) {
          if (id === oldId || id === newId) continue;
          const prep = await this.prepareNodeWrite(userId, changed, false);
          writes.set(prep.nodePath, prep.nodeContent);
          writes.set(prep.masteryPath, prep.masteryContent);
        }

        // Snapshot the old directory tree and plan new-dir copies (never write into
        // a freshly renamed directory: every new target must start absent).
        const dirs: string[] = [];
        const files: Array<{ rel: string; content: string | Buffer }> = [];
        const consumed = new Set<string>();
        const walk = async (absDir: string, relDir: string): Promise<void> => {
          const entries = await fse.readdir(absDir, { withFileTypes: true });
          entries.sort((a, b) => a.name.localeCompare(b.name));
          for (const entry of entries) {
            const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
            const abs = path.join(absDir, entry.name);
            if (entry.isDirectory()) {
              dirs.push(rel);
              await walk(abs, rel);
            } else if (entry.isFile()) {
              const override = overrides.get(rel);
              const content = override !== undefined ? override : await fse.readFile(abs);
              if (override !== undefined) consumed.add(rel);
              files.push({ rel, content });
            } else {
              logWarn("map-service: renameNodeId skipping unsupported entry", {
                userId,
                oldId,
                rel,
              });
            }
          }
        };
        await walk(oldDir, "");
        for (const [rel, content] of overrides) {
          if (!consumed.has(rel)) files.push({ rel, content });
        }

        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:renameNodeId:${userId}:${oldId}->${newId}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            await builder.mkdir(newDir);
            for (const rel of dirs) {
              await builder.mkdir(path.join(newDir, ...rel.split("/")));
            }
            for (const file of files) {
              await builder.write(path.join(newDir, ...file.rel.split("/")), file.content);
            }
            for (const [target, content] of writes) {
              await builder.write(target, content);
            }
            await builder.delete(oldDir);
          },
        });
        bumpNodeIncarnation(this.userDir(userId), oldId);
        bumpNodeIncarnation(this.userDir(userId), newId);
        return { oldId, newId };
      }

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

      // 8. Identity generations: old ID is retired, new ID is freshly born.
      bumpNodeIncarnation(this.userDir(userId), oldId);
      bumpNodeIncarnation(this.userDir(userId), newId);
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

      if (isDomainConcurrencyEnabled()) {
        // Plan every affected file first, then publish node + new/old parent
        // children + map.json root index as one journal transaction (T09).
        const writes = new Map<string, string>();
        const addPreparedNode = async (n: KnowledgeNode): Promise<void> => {
          const prep = await this.prepareNodeWrite(userId, n, false);
          writes.set(prep.nodePath, prep.nodeContent);
          writes.set(prep.masteryPath, prep.masteryContent);
        };
        node.parent = newParentId === "root" ? undefined : newParentId;
        await addPreparedNode(node);

        const parentCache = new Map<string, KnowledgeNode>();
        const dirtyParents = new Set<string>();
        const getParentForWrite = async (parentId: string): Promise<KnowledgeNode | null> => {
          const cached = parentCache.get(parentId);
          if (cached) return cached;
          try {
            const loaded = await this.readNode(userId, parentId);
            parentCache.set(parentId, loaded);
            return loaded;
          } catch {
            return null;
          }
        };

        let mapDirty = false;
        let mapSnapshot: MapRoot | undefined;
        const getMapSnapshot = async (): Promise<MapRoot> => {
          if (!mapSnapshot) mapSnapshot = await this.readMap(userId);
          return mapSnapshot;
        };

        // Apply root/new-parent additions, then old-parent removals on the same
        // in-memory state so both root index operations collapse into one write.
        if (newParentId === "root") {
          const map = await getMapSnapshot();
          if (!map.children.some((c) => c.id === nodeId)) {
            map.children.push({ id: node.id, label: node.label, ref: `nodes/${node.id}/node.json` });
            mapDirty = true;
          }
        } else {
          const newParent = await getParentForWrite(newParentId);
          if (newParent && !newParent.children.includes(nodeId)) {
            newParent.children.push(nodeId);
            dirtyParents.add(newParentId);
          }
        }
        for (const staleParentId of staleParentIds) {
          const oldParent = await getParentForWrite(staleParentId);
          if (!oldParent) {
            logWarn("map-service: moveNode old parent missing", { userId, nodeId, oldParentId: staleParentId });
            continue;
          }
          if (oldParent.children.includes(nodeId)) {
            oldParent.children = oldParent.children.filter((c) => c !== nodeId);
            dirtyParents.add(staleParentId);
          }
        }
        if (!declaredParentId || declaredParentId === "root") {
          const map = await getMapSnapshot();
          if (map.children.some((c) => c.id === nodeId)) {
            map.children = map.children.filter((c) => c.id !== nodeId);
            mapDirty = true;
          }
        }
        for (const parentId of [...dirtyParents].sort()) {
          const parent = parentCache.get(parentId);
          if (parent) await addPreparedNode(parent);
        }
        if (mapDirty) {
          const preparedMap = await this.prepareMapWrite(userId, await getMapSnapshot());
          writes.set(preparedMap.path, preparedMap.content);
        }
        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:moveNode:${userId}:${nodeId}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            for (const [targetPath, content] of writes) {
              await builder.mkdir(path.dirname(targetPath));
              await builder.write(targetPath, content);
            }
          },
        });
        return { oldParentId };
      }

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
    options: {
      /** Additional files published in the same clone transaction (e.g. receipt). */
      extraWrites?: (result: {
        idMap: Record<string, string>;
        clonedCount: number;
        htmlCount: number;
      }) => ReadonlyArray<{ path: string; content: string | Buffer }>;
    } = {},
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

      if (isDomainConcurrencyEnabled()) {
        const writes = new Map<string, string | Buffer>();
        const clonedRootTargets = new Set<string>();
        let rootClonedNode: KnowledgeNode | undefined;
        let htmlCount = 0;
        for (const originalId of sortedIds) {
          const newId = idMap.get(originalId)!;
          const sourceNode = await this.readNode(userId, originalId);
          const sourceDir = this.nodeDir(userId, originalId);
          const targetDir = this.nodeDir(userId, newId);
          clonedRootTargets.add(targetDir);
          const isRealNote = sourceNode.node_type === "page:note" && !isLinkNode(sourceNode);
          if (isRealNote && !sourceNode.note_uid) {
            throw new Error(`note node "${originalId}" has no note_uid and cannot be cloned`);
          }
          const nextNoteUid = isRealNote ? randomUUID() : undefined;
          const clonedNode: KnowledgeNode = {
            ...KnowledgeNodeSchema.parse(sourceNode),
            id: newId,
            parent: originalId === sourceNodeId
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
          if (originalId === sourceNodeId) rootClonedNode = clonedNode;
          const prep = await this.prepareNodeWrite(userId, clonedNode, isRealNote);
          writes.set(prep.nodePath, prep.nodeContent);
          writes.set(prep.masteryPath, prep.masteryContent);

          if (isRealNote) {
            const notePackage = await collectNotePackage(sourceDir);
            const validated = validateNotePackage(notePackage);
            writes.set(path.join(targetDir, "note.md"), validated.bodyBytes);
            for (const entry of validated.assetsToWrite) {
              const rel = entry.path.startsWith("./") ? entry.path.slice(2) : entry.path;
              writes.set(path.join(targetDir, ...rel.split("/")), entry.bytes);
            }
          }

          for (const htmlFile of sourceNode.html_files) {
            try {
              const content = await fse.readFile(path.join(sourceDir, htmlFile), "utf-8");
              const remapped = remapHtmlUrls(content, idMap, userId);
              writes.set(path.join(targetDir, ...htmlFile.split(/[\\/]/)), remapped);
              htmlCount++;
            } catch {
              logWarn("map-service: cloneSubtree skipping unreadable html", {
                userId,
                originalId,
                htmlFile,
              });
            }
          }

          for (const jsonFile of ["wrongbook.json", "quiz-evaluation.json"] as const) {
            try {
              const sourcePath = path.join(sourceDir, jsonFile);
              if (await fse.pathExists(sourcePath)) {
                const raw = await fse.readFile(sourcePath, "utf-8");
                writes.set(path.join(targetDir, jsonFile), remapExtraJsonIds(raw, idMap));
              }
            } catch {
              logWarn("map-service: cloneSubtree skipping unreadable extra json", {
                userId,
                originalId,
                jsonFile,
              });
            }
          }
        }

        const newRootId = idMap.get(sourceNodeId)!;
        if (targetParentId === "root") {
          const map = await this.readMap(userId);
          if (!map.children.some((c) => c.id === newRootId)) {
            map.children.push({
              id: newRootId,
              label: rootClonedNode?.label ?? newRootId,
              ref: `nodes/${newRootId}/node.json`,
            });
          }
          const mapPrep = await this.prepareMapWrite(userId, map);
          writes.set(mapPrep.path, mapPrep.content);
        } else {
          const targetParent = await this.readNode(userId, targetParentId);
          if (!targetParent.children.includes(newRootId)) {
            targetParent.children.push(newRootId);
            const parentPrep = await this.prepareNodeWrite(userId, targetParent, false);
            writes.set(parentPrep.nodePath, parentPrep.nodeContent);
            writes.set(parentPrep.masteryPath, parentPrep.masteryContent);
          }
        }

        const plannedResult = {
          idMap: Object.fromEntries(idMap),
          clonedCount: sortedIds.length,
          htmlCount,
        };
        for (const extra of options.extraWrites?.(plannedResult) ?? []) {
          writes.set(extra.path, extra.content);
        }

        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:cloneSubtree:${userId}:${sourceNodeId}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            const dirsToCreate = new Set<string>();
            for (const target of writes.keys()) {
              for (const rootDir of clonedRootTargets) {
                const prefix = rootDir + path.sep;
                if (!target.startsWith(prefix)) continue;
                dirsToCreate.add(rootDir);
                let current = path.dirname(target);
                while (current.length > rootDir.length) {
                  dirsToCreate.add(current);
                  current = path.dirname(current);
                }
              }
            }
            for (const dir of [...dirsToCreate].sort((a, b) => a.length - b.length)) {
              await builder.mkdir(dir);
            }
            for (const [target, content] of writes) {
              await builder.write(target, content);
            }
          },
        });
        for (const newId of idMap.values()) {
          bumpNodeIncarnation(this.userDir(userId), newId);
        }
        return plannedResult;
      }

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

        const compatResult = {
          idMap: Object.fromEntries(idMap),
          clonedCount,
          htmlCount,
        };
        for (const extra of options.extraWrites?.(compatResult) ?? []) {
          await fse.ensureDir(path.dirname(extra.path));
          await fse.writeFile(extra.path, extra.content);
        }
        for (const newId of idMap.values()) {
          bumpNodeIncarnation(this.userDir(userId), newId);
        }
        return compatResult;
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
    this.assertMapUsable(userId, "readQuizEvaluation");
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
  async writeQuizEvaluation(
    userId: string,
    nodeId: string,
    data: QuizEvaluationFile,
    parentUpdate?: { nodeId: string; node: KnowledgeNode },
  ): Promise<void> {
    this.assertMapUsable(userId, "writeQuizEvaluation");
    await this.withWriteLock(userId, async () => {
      const node = await this.requireLiveNode(userId, nodeId, "writeQuizEvaluation");
      if (node && isLinkNode(node)) {
        throw new Error(`map-service: 软链接「${node.label}」无独立页面，不能写入 quiz-evaluation.json`);
      }
      const parsed = QuizEvaluationFileSchema.parse(data);
      if (isDomainConcurrencyEnabled() && parentUpdate) {
        // Evaluation file + parent mastery write in one journal transaction.
        const parentPrep = await this.prepareNodeWrite(userId, parentUpdate.node, false);
        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:quizEvaluation:${userId}:${nodeId}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            await builder.mkdir(this.nodeDir(userId, nodeId));
            await builder.write(
              this.quizEvalPath(userId, nodeId),
              JSON.stringify(parsed, null, 2),
            );
            await builder.mkdir(path.dirname(parentPrep.nodePath));
            await builder.write(parentPrep.nodePath, parentPrep.nodeContent);
            await builder.write(parentPrep.masteryPath, parentPrep.masteryContent);
          },
        });
        return;
      }
      await this.writeJsonFileAtomic(this.quizEvalPath(userId, nodeId), parsed);
      if (parentUpdate) await this.writeNode(userId, parentUpdate.node);
    }, "writeQuizEvaluation");
  }

  // --- Wrongbook operations ---

  private wrongbookPath(userId: string, nodeId: string): string {
    return path.join(this.nodeDir(userId, nodeId), "wrongbook.json");
  }

  /** Read wrongbook.json from a wrongbook node. Returns null if not found. */
  async readWrongbook(userId: string, nodeId: string): Promise<WrongBookFile | null> {
    this.assertMapUsable(userId, "readWrongbook");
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
    this.assertMapUsable(userId, "writeWrongbook");
    await this.withWriteLock(userId, async () => {
      const node = await this.requireLiveNode(userId, nodeId, "writeWrongbook");
      if (node && isLinkNode(node)) {
        throw new Error(`map-service: 软链接「${node.label}」无独立页面，不能写入 wrongbook.json`);
      }
      const parsed = WrongBookFileSchema.parse(data);
      await this.writeJsonFileAtomic(this.wrongbookPath(userId, nodeId), parsed);
    }, "writeWrongbook");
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
  private async collectGuidanceBasis(
    userId: string,
    nodeId: string,
  ): Promise<{
    node: KnowledgeNode;
    input: import("../agents/generate-node-guidance.js").NodeGuidanceInput;
    mapIncarnation: number;
    nodeIncarnation: number;
  }> {
    return this.withMapGate(userId, "shared", async () => {
      const node = await this.readNode(userId, nodeId);
      const childDist = await this.computeChildStatusDistribution(userId, node.children);
      const weakConcepts = await this.readWeakConcepts(userId, nodeId);
      const latestScore = await this.readLatestScore(userId, nodeId);
      const input: import("../agents/generate-node-guidance.js").NodeGuidanceInput = {
        label: node.label,
        node_type: node.node_type,
        status: node.status,
        mastery: node.mastery ?? null,
        last_topic: node.last_topic ?? null,
        children: [...node.children],
        child_status_distribution: childDist,
        weak_concepts: weakConcepts,
        latest_score: latestScore,
      };
      const mapDir = this.userDir(userId);
      return {
        node,
        input,
        mapIncarnation: getMapIncarnation(mapDir),
        nodeIncarnation: getNodeIncarnation(mapDir, nodeId),
      };
    });
  }

  /**
   * Re-check the exact generation basis (semantic inputs + map/node incarnation)
   * under the exclusive write lock right before persisting; a changed basis
   * discards the LLM result instead of writing stale guidance (design §5).
   */
  private async tryCommitGuidance(
    userId: string,
    nodeId: string,
    basis: {
      input: import("../agents/generate-node-guidance.js").NodeGuidanceInput;
      mapIncarnation: number;
      nodeIncarnation: number;
    },
    result: { words: GuidanceWord[] },
  ): Promise<{ committed: boolean; guidance?: NodeGuidance }> {
    return this.withWriteLock(
      userId,
      async () => {
        const mapDir = this.userDir(userId);
        if (
          getMapIncarnation(mapDir) !== basis.mapIncarnation ||
          getNodeIncarnation(mapDir, nodeId) !== basis.nodeIncarnation
        ) {
          return { committed: false };
        }
        let fresh: Awaited<ReturnType<MapService["collectGuidanceBasis"]>>;
        try {
          fresh = await this.collectGuidanceBasis(userId, nodeId);
        } catch (err) {
          logWarn("map-service: guidance commit could not re-read basis; discarding", {
            userId,
            nodeId,
            err: err instanceof Error ? err.message : String(err),
          });
          return { committed: false };
        }
        if (JSON.stringify(fresh.input) !== JSON.stringify(basis.input)) {
          return { committed: false };
        }
        const generatedFor: NodeGuidanceGeneratedFor = {
          status: fresh.input.status,
          mastery: fresh.input.mastery,
          last_topic: fresh.input.last_topic,
          child_count: fresh.input.children.length,
          child_status_distribution: fresh.input.child_status_distribution,
          weak_concepts: fresh.input.weak_concepts,
          latest_score: fresh.input.latest_score,
          node_type: fresh.input.node_type,
        };
        const guidance: NodeGuidance = {
          words: result.words,
          generated_at: new Date().toISOString(),
          generated_for: generatedFor,
        };
        await this.writeGuidance(userId, nodeId, guidance);
        return { committed: true, guidance };
      },
      "guidance-commit",
    );
  }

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
    const initial = await this.collectGuidanceBasis(userId, nodeId);
    const existing = initial.node.guidance ?? null;

    if (
      !this.needsRegeneration(
        existing,
        initial.node,
        initial.input.child_status_distribution,
        initial.input.weak_concepts,
        initial.input.latest_score,
      )
    ) {
      return { guidance: existing!, isFallback: false, regenerated: false };
    }

    // Need to generate — lock this node
    const inner = (async (): Promise<{ guidance: NodeGuidance; status: KnowledgeNode["status"] }> => {
      let basis = initial;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          basis = await this.collectGuidanceBasis(userId, nodeId);
          const cached = basis.node.guidance ?? null;
          if (
            !this.needsRegeneration(
              cached,
              basis.node,
              basis.input.child_status_distribution,
              basis.input.weak_concepts,
              basis.input.latest_score,
            )
          ) {
            return { guidance: cached!, status: basis.node.status };
          }
        }
        const result = await generateFn(basis.input);
        const commit = await this.tryCommitGuidance(userId, nodeId, basis, result);
        if (commit.committed && commit.guidance) {
          return { guidance: commit.guidance, status: basis.node.status };
        }
        logWarn("map-service: guidance generation basis changed before commit; discarding", {
          userId,
          nodeId,
          attempt,
        });
      }
      throw new GuidanceStaleError(userId, nodeId);
    })();

    const tracked = inner.then((entry) => entry.guidance);
    // Mark the tracked promise as handled when no concurrent caller observes it,
    // so a stale-basis rejection does not surface as an unhandledRejection.
    void tracked.catch(() => undefined);
    this.guidanceGenLocks.set(lockKey, tracked);

    try {
      const { guidance, status } = await inner;
      // Check if result matches fallback content
      const fallback = getNodeFallback(status);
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
    return this.withWriteLock(userId, async () => await this.createWrongbookNodeImpl(userId, parentNodeId), "createWrongbookNode");
  }

  private async createWrongbookNodeImpl(userId: string, parentNodeId: string): Promise<string> {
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

    const initialWrongbook = WrongBookFileSchema.parse({
      _version: 1,
      parent_node_id: parentNodeId,
      entries: [],
    });
    if (isDomainConcurrencyEnabled()) {
      // Create wrongbook node + initial wrongbook.json atomically.
      await this.addNodeInternal(userId, parentNodeId, wrongbookNode, {
        extraWrites: [
          {
            path: this.wrongbookPath(userId, wrongbookId),
            content: JSON.stringify(initialWrongbook, null, 2),
          },
        ],
      });
      return wrongbookId;
    }
    await this.addNode(userId, parentNodeId, wrongbookNode);

    // Initialize empty wrongbook.json
    await this.writeWrongbook(userId, wrongbookId, initialWrongbook);

    return wrongbookId;
  }

  // --- Trash operations ---

  async readTrash(userId: string): Promise<Trash> {
    this.assertMapUsable(userId, "readTrash");
    try {
      const raw = await fse.readJson(this.trashPath(userId));
      return TrashSchema.parse(raw);
    } catch {
      return TrashSchema.parse({});
    }
  }

  private async writeTrash(userId: string, trash: Trash): Promise<void> {
    this.assertMapUsable(userId, "writeTrash");
    const parsed = TrashSchema.parse(trash);
    await this.writeJsonFileAtomic(this.trashPath(userId), parsed);
  }

  /** Move a node to trash: move entire folder + update parent */
  async moveToTrash(userId: string, nodeId: string): Promise<boolean> {
    return this.withWriteLock(userId, async () => await this.moveToTrashImpl(userId, nodeId), "moveToTrash");
  }

  private async moveToTrashImpl(userId: string, nodeId: string): Promise<boolean> {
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

    const trashTarget = path.join(this.trashDir(userId), nodeId);
    if (isDomainConcurrencyEnabled() && !(await fse.pathExists(trashTarget))) {
      // Plan node dir rename + parent/root index + trash index as one journal
      // transaction (T09; a crash leaves either the old or the new state).
      const steps: Array<{ path: string; content: string }> = [];
      if (node.parent) {
        try {
          const parent = await this.readNode(userId, node.parent);
          parent.children = parent.children.filter((c) => c !== nodeId);
          const prep = await this.prepareNodeWrite(userId, parent, false);
          steps.push(
            { path: prep.nodePath, content: prep.nodeContent },
            { path: prep.masteryPath, content: prep.masteryContent },
          );
        } catch {
          logWarn("map-service: moveToTrash parent missing", { userId, nodeId, parent: node.parent });
        }
      } else {
        try {
          const map = await this.readMap(userId);
          map.children = map.children.filter((c) => c.id !== nodeId);
          const prep = await this.prepareMapWrite(userId, map);
          steps.push({ path: prep.path, content: prep.content });
        } catch {
          logWarn("map-service: moveToTrash failed to update map.json", { userId, nodeId });
        }
      }
      const trash = await this.readTrash(userId);
      trash.entries.unshift({
        id: node.id,
        label: node.label,
        deleted_at: new Date().toISOString(),
      } as TrashEntry);
      await this.enforceTrashLimits(trash);
      steps.push({
        path: this.trashPath(userId),
        content: JSON.stringify(TrashSchema.parse(trash), null, 2),
      });
      await runFileTransaction({
        dataDir: this.dataDir,
        mapDirs: [this.userDir(userId)],
        gateMode: "exclusive",
        bumpRevision: false,
        label: `map-service:moveToTrash:${userId}:${nodeId}`,
        hooks: this.transactionHooks,
        prepare: async (builder) => {
          await builder.mkdir(this.trashDir(userId));
          await builder.rename(nodeDir, trashTarget);
          for (const step of steps) {
            await builder.mkdir(path.dirname(step.path));
            await builder.write(step.path, step.content);
          }
        },
      });
      bumpNodeIncarnation(this.userDir(userId), nodeId);
      await this.cleanupNoteRuntime(userId, [nodeId]);
      return true;
    }

    // Move entire node folder to _trash/
    await fse.ensureDir(this.trashDir(userId));
    await fse.move(nodeDir, trashTarget, { overwrite: true });
    bumpNodeIncarnation(this.userDir(userId), nodeId);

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
    this.assertMapUsable(userId, "ensureNodeTrashed");
    await this.withWriteLock(userId, async () => await this.ensureNodeTrashedImpl(userId, nodeId), "ensureNodeTrashed");
  }

  private async ensureNodeTrashedImpl(userId: string, nodeId: string): Promise<void> {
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
    bumpNodeIncarnation(this.userDir(userId), nodeId);
  }

  /** Restore a node from trash: move folder back + rebuild parent references */
  async restoreFromTrash(userId: string, nodeId: string): Promise<boolean> {
    return this.withWriteLock(userId, async () => await this.restoreFromTrashImpl(userId, nodeId), "restoreFromTrash");
  }

  private async restoreFromTrashImpl(userId: string, nodeId: string): Promise<boolean> {
    const trash = await this.readTrash(userId);
    const entryIdx = trash.entries.findIndex((e) => e.id === nodeId);
    if (entryIdx === -1) return false;

    const entry = trash.entries[entryIdx];

    // Move folder back from _trash/ to nodes/
    const trashNodeDir = path.join(this.trashDir(userId), nodeId);
    if (!(await fse.pathExists(trashNodeDir))) {
      return false;
    }
    const liveNodeDir = this.nodeDir(userId, nodeId);
    if (isDomainConcurrencyEnabled() && !(await fse.pathExists(liveNodeDir))) {
      const effectiveDataVersion = this.effectiveDataVersionFor(userId);
      let node: KnowledgeNode;
      try {
        const raw: unknown = await fse.readJson(path.join(trashNodeDir, "node.json"));
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          throw new Error("trash node.json is not an object");
        }
        const schema = resolveNodeSchema(effectiveDataVersion);
        const nodeData = this.migrationFailedFor(userId)
          ? raw
          : upgradeSingleNodeData(raw as Record<string, unknown>);
        node = schema.parse(nodeData) as KnowledgeNode;
      } catch {
        logWarn("map-service: restoreFromTrash failed to read restored node", { userId, nodeId });
        return false;
      }
      const steps: Array<{ path: string; content: string }> = [];
      if (node.parent) {
        try {
          const parent = await this.readNode(userId, node.parent);
          if (!parent.children.includes(nodeId)) parent.children.push(nodeId);
          const prep = await this.prepareNodeWrite(userId, parent, false);
          steps.push(
            { path: prep.nodePath, content: prep.nodeContent },
            { path: prep.masteryPath, content: prep.masteryContent },
          );
        } catch {
          logWarn("map-service: restoreFromTrash parent missing", { userId, nodeId, parent: node.parent });
        }
      } else {
        try {
          const map = await this.readMap(userId);
          if (!map.children.some((c) => c.id === nodeId)) {
            map.children.push({ id: node.id, label: node.label, ref: `nodes/${node.id}/node.json` });
          }
          const prep = await this.prepareMapWrite(userId, map);
          steps.push({ path: prep.path, content: prep.content });
        } catch {
          logWarn("map-service: restoreFromTrash failed to update map.json", { userId, nodeId });
        }
      }
      const nextTrash = {
        ...trash,
        entries: trash.entries.filter((_, index) => index !== entryIdx),
      };
      steps.push({
        path: this.trashPath(userId),
        content: JSON.stringify(TrashSchema.parse(nextTrash), null, 2),
      });
      await runFileTransaction({
        dataDir: this.dataDir,
        mapDirs: [this.userDir(userId)],
        gateMode: "exclusive",
        bumpRevision: false,
        label: `map-service:restoreFromTrash:${userId}:${nodeId}`,
        hooks: this.transactionHooks,
        prepare: async (builder) => {
          await builder.mkdir(path.dirname(liveNodeDir));
          await builder.rename(trashNodeDir, liveNodeDir);
          for (const step of steps) {
            await builder.mkdir(path.dirname(step.path));
            await builder.write(step.path, step.content);
          }
        },
      });
      bumpNodeIncarnation(this.userDir(userId), nodeId);
      return true;
    }
    await fse.move(trashNodeDir, liveNodeDir, { overwrite: true });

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
    bumpNodeIncarnation(this.userDir(userId), nodeId);
    return true;
  }

  /** 从回收站彻底删除：真节点连带同在 trash 的 link 一并清盘；link 只清自身。 */
  async permanentDelete(userId: string, nodeId: string): Promise<boolean> {
    return this.withWriteLock(userId, async () => await this.permanentDeleteImpl(userId, nodeId), "permanentDelete");
  }

  private async permanentDeleteImpl(userId: string, nodeId: string): Promise<boolean> {
    const trash = await this.readTrash(userId);
    const entryIdx = trash.entries.findIndex((e) => e.id === nodeId);
    if (entryIdx === -1) return false;

    const trashNodeDir = path.join(this.trashDir(userId), nodeId);
    const nextTrash = {
      ...trash,
      entries: trash.entries.filter((_, index) => index !== entryIdx),
    };
    if (isDomainConcurrencyEnabled()) {
      await runFileTransaction({
        dataDir: this.dataDir,
        mapDirs: [this.userDir(userId)],
        gateMode: "exclusive",
        bumpRevision: false,
        label: `map-service:permanentDelete:${userId}:${nodeId}`,
        hooks: this.transactionHooks,
        prepare: async (builder) => {
          await builder.delete(trashNodeDir);
          await builder.write(
            this.trashPath(userId),
            JSON.stringify(TrashSchema.parse(nextTrash), null, 2),
          );
        },
      });
      bumpNodeIncarnation(this.userDir(userId), nodeId);
      return true;
    }
    await fse.remove(trashNodeDir);

    await this.writeTrash(userId, nextTrash);
    bumpNodeIncarnation(this.userDir(userId), nodeId);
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
  /**
   * Create an intermediate node under parentId, move the listed direct
   * children under it, and optionally write the new node's HTML page in one
   * journal transaction (domain mode). Compat keeps the legacy public writes.
   */
  /**
   * combine_pages shape 2 (in-node): write the merged page and archive every
   * other top-level page in one journal transaction (domain mode). Compat
   * keeps addHtmlFile then archiveHtmlFiles under the same write lock.
   */
  async combineNodePages(
    userId: string,
    nodeId: string,
    filename: string,
    content: string,
  ): Promise<{ archived: string[]; topFilesCount: number }> {
    if (filename.split(/[/\\]/).includes("..") || isAbsoluteAnyPlatform(filename)) {
      throw new Error(`拒绝写入非法文件名 "${filename}"`);
    }
    return this.withWriteLock(userId, async () => {
      const node = await this.readNode(userId, nodeId);
      if (node.node_type === "page:note") {
        throw new Error(`map-service: note node "${nodeId}" cannot combine HTML pages`);
      }
      if (isLinkNode(node)) {
        throw new Error(`map-service: soft link "${node.label}" has no independent HTML page`);
      }
      const nodeDir = this.nodeDir(userId, nodeId);
      const topFiles = await findHtmlFiles(nodeDir);
      if (topFiles.length < 2) {
        throw new Error(
          `节点「${nodeId}」当前只有 ${topFiles.length} 个页面，不需要合页（节点内合一只用于多页节点）`,
        );
      }
      const stale = topFiles.filter((f) => f !== filename);
      if (!isDomainConcurrencyEnabled()) {
        await this.addHtmlFile(userId, nodeId, filename, content, {
          allowBindingChange: true,
        });
        const results =
          stale.length > 0 ? await this.archiveHtmlFiles(userId, nodeId, stale) : [];
        return {
          archived: results.filter((r) => r.archived).map((r) => r.filename),
          topFilesCount: topFiles.length,
        };
      }

      const filesAfterWrite = [...new Set([...topFiles, filename])].sort();
      const boundPrimary = node.primary_html_file ?? null;
      const primaryBefore = pickBoundOrDerivedPrimary(
        { primary_html_file: boundPrimary },
        filesAfterWrite,
        nodeId,
      );
      let working = [...filesAfterWrite];
      const usedNames = new Set(await findArchivedHtmlFiles(nodeDir));
      const moved: Array<{ from: string; to: string; filename: string }> = [];
      const archived: string[] = [];
      for (const staleFile of stale) {
        const plan = planArchive(working, nodeId, staleFile, [...usedNames], boundPrimary);
        if (!plan.isTopLevel) continue;
        if (plan.bindingChanges) {
          throw new PrimaryPageArchiveError({
            nodeId,
            filename: staleFile,
            currentPrimary: plan.currentPrimary,
            nextPrimary: plan.nextPrimary,
          });
        }
        let destName = staleFile;
        if (usedNames.has(destName)) {
          const base = staleFile.replace(/\.html$/i, "");
          let idx = 2;
          while (usedNames.has(`${base}-${idx}.html`)) idx++;
          destName = `${base}-${idx}.html`;
        }
        usedNames.add(destName);
        moved.push({
          from: path.join(nodeDir, staleFile),
          to: path.join(archiveDirOf(nodeDir), destName),
          filename: staleFile,
        });
        working = working.filter((f) => f !== staleFile);
        archived.push(staleFile);
      }
      const primaryAfter = pickBoundOrDerivedPrimary(
        { primary_html_file: boundPrimary },
        working,
        nodeId,
      );
      if (primaryAfter !== primaryBefore) {
        throw new Error(
          `archive post-check failed: primary page changed ${primaryBefore ?? "null"} → ${primaryAfter ?? "null"}`,
        );
      }
      const htmlFiles = [...node.html_files];
      if (!htmlFiles.includes(filename)) htmlFiles.push(filename);
      const nextNode: KnowledgeNode = {
        ...node,
        html_files: htmlFiles.filter((f) => !archived.includes(f)),
      };
      const prep = await this.prepareNodeWrite(userId, nextNode, false);
      await runFileTransaction({
        dataDir: this.dataDir,
        mapDirs: [this.userDir(userId)],
        gateMode: "exclusive",
        bumpRevision: false,
        label: `map-service:combineNodePages:${userId}:${nodeId}`,
        hooks: this.transactionHooks,
        prepare: async (builder) => {
          await builder.mkdir(archiveDirOf(nodeDir));
          for (const move of moved) {
            await builder.rename(move.from, move.to);
          }
          await builder.write(path.join(nodeDir, filename), content);
          await builder.write(prep.nodePath, prep.nodeContent);
          await builder.write(prep.masteryPath, prep.masteryContent);
        },
      });
      return { archived, topFilesCount: topFiles.length };
    }, "combineNodePages");
  }

  /**
   * Merge sibling source nodes into a new node and move sources to trash.
   * `copySourcePages` mirrors merge_nodes (all top-level source pages are
   * copied with unique names); `newPage` mirrors combine_pages shape 1 (the
   * caller supplies the merged page). Domain mode plans node creation, page
   * writes, child reparenting, link relinking, parent children update, source
   * dir renames and trash index as one journal transaction.
   */
  /**
   * Fork-import a parsed share package in one journal transaction (domain).
   * The caller (ShareService) has already resolved conflicting IDs and remapped
   * node/HTML/note contents while holding the map write lock.
   */
  async applyForkImport(userId: string, plan: ForkImportPlan): Promise<void> {
    await this.withWriteLock(userId, async () => {
      const writes = new Map<string, string | Buffer>();
      const nodeDirs = new Set<string>();
      for (const entry of plan.entries) {
        const nodeDir = this.nodeDir(userId, entry.id);
        nodeDirs.add(nodeDir);
        const htmlNames = entry.htmlFiles
          .map((f) => f.filename)
          .filter((name) => name.endsWith(".html"));
        const htmlFiles = [...entry.node.html_files];
        for (const file of entry.htmlFiles) {
          if (!htmlFiles.includes(file.filename)) htmlFiles.push(file.filename);
        }
        let primary = entry.node.primary_html_file;
        if (!primary && htmlNames.length > 0) {
          primary = pickPrimaryHtmlFile([...htmlNames].sort(), entry.id);
        }
        const nodeForWrite: KnowledgeNode = {
          ...entry.node,
          html_files: htmlFiles,
          primary_html_file: primary ?? null,
        };
        const prep = await this.prepareNodeWrite(
          userId,
          nodeForWrite,
          entry.allowNoteCreation,
        );
        writes.set(prep.nodePath, prep.nodeContent);
        writes.set(prep.masteryPath, prep.masteryContent);
        if (entry.note) {
          const validated = validateNotePackage(entry.note);
          writes.set(path.join(nodeDir, "note.md"), validated.bodyBytes);
          for (const asset of validated.assetsToWrite) {
            const rel = asset.path.startsWith("./") ? asset.path.slice(2) : asset.path;
            writes.set(path.join(nodeDir, ...rel.split("/")), asset.bytes);
          }
        }
        for (const file of entry.htmlFiles) {
          if (
            file.filename.split(/[/\\]/).includes("..") ||
            isAbsoluteAnyPlatform(file.filename)
          ) {
            throw new Error(`拒绝写入非法文件名 "${file.filename}"`);
          }
          writes.set(path.join(nodeDir, ...file.filename.split(/[\\/]/)), file.content);
        }
      }

      if (plan.rootParentId === "root") {
        const map = await this.readMap(userId);
        const entriesById = new Map(plan.entries.map((entry) => [entry.id, entry.node]));
        for (const newId of plan.rootNewIds) {
          if (!map.children.some((c) => c.id === newId)) {
            map.children.push({
              id: newId,
              label: entriesById.get(newId)?.label ?? newId,
              ref: `nodes/${newId}/node.json`,
            });
          }
        }
        const mapPrep = await this.prepareMapWrite(userId, map);
        writes.set(mapPrep.path, mapPrep.content);
      } else {
        const parent = await this.readNode(userId, plan.rootParentId);
        if (isLinkNode(parent)) {
          throw new Error(
            `forkSubtree: 软链接「${parent.label}」是叶子，不能在其下导入`,
          );
        }
        for (const newId of plan.rootNewIds) {
          if (!parent.children.includes(newId)) parent.children.push(newId);
        }
        const prep = await this.prepareNodeWrite(userId, parent, false);
        writes.set(prep.nodePath, prep.nodeContent);
        writes.set(prep.masteryPath, prep.masteryContent);
      }

      const orphan = await this.readOrphan(userId);
      const orphanEntries = [...orphan.entries];
      for (const link of plan.orphanLinks) {
        if (orphanEntries.some((e) => e.id === link.linkId)) continue;
        orphanEntries.push({
          id: link.linkId,
          reason: `link_target missing: ${link.targetId}`,
          detected_at: new Date().toISOString(),
        });
      }
      const kept = orphanEntries.filter((e) => {
        const m = /^link_target missing: (.+)$/.exec(e.reason ?? "");
        return !(m && plan.newIds.has(m[1]));
      });
      if (kept.length !== orphan.entries.length) {
        writes.set(
          this.orphanPath(userId),
          JSON.stringify(OrphanSchema.parse({ ...orphan, entries: kept }), null, 2),
        );
      }

      await runFileTransaction({
        dataDir: this.dataDir,
        mapDirs: [this.userDir(userId)],
        gateMode: "exclusive",
        bumpRevision: false,
        label: `map-service:applyForkImport:${userId}`,
        hooks: this.transactionHooks,
        prepare: async (builder) => {
          for (const dir of nodeDirs) {
            await builder.mkdir(dir);
          }
          const subDirs = new Set<string>();
          for (const target of writes.keys()) {
            for (const nodeDir of nodeDirs) {
              const prefix = nodeDir + path.sep;
              if (!target.startsWith(prefix)) continue;
              let dir = path.dirname(target);
              while (dir.length > nodeDir.length) {
                subDirs.add(dir);
                dir = path.dirname(dir);
              }
            }
          }
          for (const dir of [...subDirs].sort((a, b) => a.length - b.length)) {
            await builder.mkdir(dir);
          }
          for (const [target, content] of writes) {
            await builder.write(target, content);
          }
        },
      });
      for (const newId of plan.newIds) {
        bumpNodeIncarnation(this.userDir(userId), newId);
      }
    }, "applyForkImport");
  }

  async mergeNodes(
    userId: string,
    req: {
      nodeIds: readonly string[];
      mergedNodeId: string;
      mergedNodeLabel: string;
      copySourcePages: boolean;
      newPage?: { filename: string; content: string };
    },
  ): Promise<{
    copied: string[];
    renamed: Array<{ from: string; to: string }>;
    sourceCount: number;
    parentId: string;
  }> {
    if (req.nodeIds.length < 2) {
      throw new Error("合并至少需要两个源节点");
    }
    if (!NODE_ID_RE.test(req.mergedNodeId) || req.mergedNodeId === "root") {
      throw new Error(`illegal node id "${req.mergedNodeId}"`);
    }
    if (req.newPage) {
      const filename = req.newPage.filename;
      if (filename.split(/[/\\]/).includes("..") || isAbsoluteAnyPlatform(filename)) {
        throw new Error(`拒绝写入非法文件名 "${filename}"`);
      }
    }
    await this.ensureDataVersionState(userId);
    return this.withWriteLock(userId, async () => {
      const sourceNodes: KnowledgeNode[] = [];
      for (const nid of req.nodeIds) {
        try {
          sourceNodes.push(await this.readNode(userId, nid));
        } catch {
          throw new Error(`源节点「${nid}」不存在`);
        }
      }
      const parentId = sourceNodes[0].parent;
      if (!parentId) throw new Error("根级学科节点不能合并");
      for (const n of sourceNodes) {
        if (n.parent !== parentId) {
          throw new Error(
            `节点「${n.id}」的父节点与其他不同，只能合并同一父节点下的兄弟节点`,
          );
        }
      }
      let mergedNodeExists = false;
      try {
        await this.readNode(userId, req.mergedNodeId);
        mergedNodeExists = true;
      } catch {
        // Expected: the merged node does not exist yet. An orphan directory
        // without node.json is allowed (its files are not promoted).
      }
      if (mergedNodeExists) {
        throw new Error(`节点「${req.mergedNodeId}」已存在`);
      }

      const mergedChildren: string[] = [];
      const mergedTags: string[] = [];
      const mergedRelations: string[] = [];
      for (const n of sourceNodes) {
        for (const c of n.children) if (!mergedChildren.includes(c)) mergedChildren.push(c);
        for (const t of n.tags) if (!mergedTags.includes(t)) mergedTags.push(t);
        for (const r of n.relations) if (!mergedRelations.includes(r)) mergedRelations.push(r);
      }
      const sourceNodeType = sourceNodes[0].node_type ?? "knowledge";
      const mergedNodeType = sourceNodes.every(
        (n) => (n.node_type ?? "knowledge") === sourceNodeType,
      )
        ? sourceNodeType
        : "knowledge";

      // Copy source top-level pages (merge_nodes semantics).
      const copied: string[] = [];
      const renamed: Array<{ from: string; to: string }> = [];
      const pageFiles: Array<{ filename: string; content: Buffer }> = [];
      if (req.copySourcePages) {
        const newDir = this.nodeDir(userId, req.mergedNodeId);
        const usedNames = new Set<string>(
          (await fse.pathExists(newDir)) ? await findHtmlFiles(newDir) : [],
        );
        for (const n of sourceNodes) {
          const srcDir = this.nodeDir(userId, n.id);
          const htmlFiles = await findHtmlFiles(srcDir);
          for (const hf of htmlFiles) {
            let targetName = hf;
            if (usedNames.has(targetName)) {
              const base = hf.replace(/\.html$/i, "");
              let idx = 2;
              while (usedNames.has(`${base}-${idx}.html`)) idx++;
              targetName = `${base}-${idx}.html`;
              renamed.push({ from: `${n.id}/${hf}`, to: targetName });
            }
            usedNames.add(targetName);
            pageFiles.push({
              filename: targetName,
              content: await fse.readFile(path.join(srcDir, hf)),
            });
            copied.push(targetName);
          }
        }
      }

      const newNode: KnowledgeNode = {
        id: req.mergedNodeId,
        label: req.mergedNodeLabel,
        parent: parentId,
        status: "unvisited",
        children: [...mergedChildren],
        relations: [...mergedRelations],
        level: sourceNodes[0].level,
        grade: sourceNodes[0].grade,
        tags: [...mergedTags],
        node_type: mergedNodeType,
        html_files: req.copySourcePages
          ? [...copied]
          : req.newPage
            ? [req.newPage.filename]
            : [],
        primary_html_file: null,
        link_target: null,
        guidance: null,
        _version: this.effectiveDataVersionFor(userId),
      };

      const sourceIds = sourceNodes.map((n) => n.id);
      const trashTargets = sourceIds.map((id) => path.join(this.trashDir(userId), id));
      const canUseTransaction =
        isDomainConcurrencyEnabled() &&
        !(await Promise.all(trashTargets.map((target) => fse.pathExists(target)))).some(Boolean);

      if (canUseTransaction) {
        const mutated = new Map<string, KnowledgeNode>();
        const getMutable = async (id: string): Promise<KnowledgeNode | undefined> => {
          const existing = mutated.get(id);
          if (existing) return existing;
          try {
            const source = await this.readNode(userId, id);
            const copy: KnowledgeNode = {
              ...source,
              children: [...source.children],
              relations: [...source.relations],
            };
            mutated.set(id, copy);
            return copy;
          } catch {
            return undefined;
          }
        };
        for (const childId of mergedChildren) {
          const child = mutated.get(childId) ?? (await getMutable(childId));
          if (!child) {
            logWarn("map-service: mergeNodes child missing (skipped)", {
              userId,
              childId,
              mergedNodeId: req.mergedNodeId,
            });
            continue;
          }
          if (child.parent !== req.mergedNodeId) child.parent = req.mergedNodeId;
        }
        const linkIds = new Set<string>();
        for (const source of sourceNodes) {
          let referrers: Array<{ linkId: string }> = [];
          try {
            referrers = await this.findReferrers(userId, source.id);
          } catch (err) {
            logWarn("map-service: mergeNodes referrer lookup failed", {
              userId,
              sourceId: source.id,
              err: err instanceof Error ? err.message : String(err),
            });
            continue;
          }
          for (const ref of referrers) {
            if (sourceIds.includes(ref.linkId)) continue;
            linkIds.add(ref.linkId);
          }
        }
        for (const linkId of linkIds) {
          const link = await getMutable(linkId);
          if (!link || !isLinkNode(link)) continue;
          link.link_target = req.mergedNodeId;
        }
        const parent = await this.readNode(userId, parentId);
        parent.children = parent.children.filter((c) => !sourceIds.includes(c));
        if (!parent.children.includes(req.mergedNodeId)) {
          parent.children.push(req.mergedNodeId);
        }
        const parentPrep = await this.prepareNodeWrite(userId, parent, false);

        const trash = await this.readTrash(userId);
        const deletedAt = new Date().toISOString();
        for (const n of sourceNodes) {
          trash.entries.unshift({ id: n.id, label: n.label, deleted_at: deletedAt } as TrashEntry);
        }
        await this.enforceTrashLimits(trash);

        const newPrep = await this.prepareNodeWrite(userId, newNode, false);
        const newDir = this.nodeDir(userId, req.mergedNodeId);
        const steps: Array<{ path: string; content: string | Buffer }> = [
          { path: newPrep.nodePath, content: newPrep.nodeContent },
          { path: newPrep.masteryPath, content: newPrep.masteryContent },
        ];
        for (const page of pageFiles) {
          steps.push({ path: path.join(newDir, page.filename), content: page.content });
        }
        if (req.newPage) {
          steps.push({
            path: path.join(newDir, req.newPage.filename),
            content: req.newPage.content,
          });
        }
        for (const [id, changed] of mutated) {
          if (sourceIds.includes(id)) continue;
          const prep = await this.prepareNodeWrite(userId, changed, false);
          steps.push(
            { path: prep.nodePath, content: prep.nodeContent },
            { path: prep.masteryPath, content: prep.masteryContent },
          );
        }
        steps.push(
          { path: parentPrep.nodePath, content: parentPrep.nodeContent },
          { path: parentPrep.masteryPath, content: parentPrep.masteryContent },
          {
            path: this.trashPath(userId),
            content: JSON.stringify(TrashSchema.parse(trash), null, 2),
          },
        );

        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:mergeNodes:${userId}:${req.mergedNodeId}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            await builder.mkdir(this.trashDir(userId));
            for (let i = 0; i < sourceNodes.length; i++) {
              const source = sourceNodes[i]!;
              await builder.rename(
                this.nodeDir(userId, source.id),
                trashTargets[i]!,
              );
            }
            await builder.mkdir(newDir);
            const pageDirs = new Set<string>();
            for (const page of pageFiles) {
              const dir = path.dirname(path.join(newDir, page.filename));
              if (dir !== newDir) pageDirs.add(dir);
            }
            if (req.newPage) {
              const dir = path.dirname(path.join(newDir, req.newPage.filename));
              if (dir !== newDir) pageDirs.add(dir);
            }
            for (const dir of [...pageDirs].sort((a, b) => a.length - b.length)) {
              await builder.mkdir(dir);
            }
            for (const step of steps) {
              await builder.write(step.path, step.content);
            }
          },
        });
        bumpNodeIncarnation(this.userDir(userId), req.mergedNodeId);
        for (const id of sourceIds) bumpNodeIncarnation(this.userDir(userId), id);
        if (sourceIds.length > 0) await this.cleanupNoteRuntime(userId, sourceIds);
        return {
          copied,
          renamed,
          sourceCount: sourceNodes.length,
          parentId,
        };
      }

      // Compat or trash-target collision fallback: legacy ordered writes.
      const addNodeFields: KnowledgeNode = { ...newNode, html_files: [] };
      await this.addNode(userId, parentId, addNodeFields);
      if (req.copySourcePages && pageFiles.length > 0) {
        await this.addHtmlFiles(userId, req.mergedNodeId, pageFiles, {
          allowBindingChange: true,
        });
      } else if (req.newPage) {
        await this.addHtmlFile(
          userId,
          req.mergedNodeId,
          req.newPage.filename,
          req.newPage.content,
          { allowBindingChange: true },
        );
      }
      for (const childId of mergedChildren) {
        try {
          const child = await this.readNode(userId, childId);
          child.parent = req.mergedNodeId;
          await this.writeNode(userId, child);
        } catch (err) {
          logWarn("map-service: mergeNodes child reparent skipped", {
            userId,
            childId,
            merged_node_id: req.mergedNodeId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      for (const source of sourceNodes) {
        try {
          const referrers = await this.findReferrers(userId, source.id);
          for (const r of referrers) {
            try {
              const link = await this.readNode(userId, r.linkId);
              link.link_target = req.mergedNodeId;
              await this.writeNode(userId, link);
            } catch (err) {
              logWarn("map-service: mergeNodes link relink skipped", {
                userId,
                linkId: r.linkId,
                merged_node_id: req.mergedNodeId,
                err: err instanceof Error ? err.message : String(err),
              });
            }
          }
        } catch (err) {
          logWarn("map-service: mergeNodes link relink lookup failed", {
            userId,
            sourceId: source.id,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      for (const source of sourceNodes) {
        await this.moveToTrashImpl(userId, source.id);
      }
      return {
        copied,
        renamed,
        sourceCount: sourceNodes.length,
        parentId,
      };
    }, "mergeNodes");
  }

  async addIntermediateNode(
    userId: string,
    parentId: string,
    input: {
      id: string;
      label: string;
      childIds: readonly string[];
      html?: { filename: string; content: string };
    },
  ): Promise<void> {
    if (!NODE_ID_RE.test(input.id) || input.id === "root") {
      throw new Error(`illegal node id "${input.id}"`);
    }
    await this.ensureDataVersionState(userId);
    await this.withWriteLock(userId, async () => {
      let parent: KnowledgeNode;
      try {
        parent = await this.readNode(userId, parentId);
      } catch {
        throw new Error(`父节点「${parentId}」不存在`);
      }
      if (isLinkNode(parent)) {
        throw new Error(`软链接「${parent.label}」是叶子，不能在其下建节点`);
      }
      for (const cid of input.childIds) {
        if (!parent.children.includes(cid)) {
          throw new Error(`「${cid}」不是「${parentId}」的子节点`);
        }
      }
      if (await fse.pathExists(this.nodeDir(userId, input.id))) {
        throw new Error(`节点「${input.id}」已存在`);
      }
      if (input.html) {
        const filename = input.html.filename;
        if (
          filename.split(/[/\\]/).includes("..") ||
          isAbsoluteAnyPlatform(filename)
        ) {
          throw new Error(`拒绝写入非法文件名 "${filename}"`);
        }
      }

      const newNode: KnowledgeNode = {
        id: input.id,
        label: input.label,
        parent: parentId,
        children: [...input.childIds],
        status: "unvisited",
        relations: [],
        level: parent.level,
        grade: parent.grade,
        tags: [],
        node_type: "knowledge",
        html_files: input.html ? [input.html.filename] : [],
        primary_html_file: null,
        link_target: null,
        guidance: null,
        _version: this.effectiveDataVersionFor(userId),
      };

      if (!isDomainConcurrencyEnabled()) {
        const addNodeInput: KnowledgeNode = { ...newNode, html_files: [] };
        await this.addNode(userId, parentId, addNodeInput);
        if (input.html) {
          await this.addHtmlFile(
            userId,
            input.id,
            input.html.filename,
            input.html.content,
          );
        }
        const childNodes: KnowledgeNode[] = [];
        for (const cid of input.childIds) {
          try {
            const child = await this.readNode(userId, cid);
            child.parent = input.id;
            childNodes.push(child);
          } catch (err) {
            logWarn("map-service: addIntermediateNode child missing (skipped)", {
              userId,
              childId: cid,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        for (const child of childNodes) await this.writeNode(userId, child);
        const latestParent = await this.readNode(userId, parentId);
        latestParent.children = latestParent.children.filter(
          (c) => !input.childIds.includes(c),
        );
        if (!latestParent.children.includes(input.id)) {
          latestParent.children.push(input.id);
        }
        await this.writeNode(userId, latestParent);
        bumpNodeIncarnation(this.userDir(userId), input.id);
        return;
      }

      const childPrepList: Array<{
        nodePath: string;
        nodeContent: string;
        masteryPath: string;
        masteryContent: string;
      }> = [];
      for (const cid of input.childIds) {
        let child: KnowledgeNode;
        try {
          child = await this.readNode(userId, cid);
        } catch (err) {
          logWarn("map-service: addIntermediateNode child missing (skipped)", {
            userId,
            childId: cid,
            err: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        child.parent = input.id;
        childPrepList.push(await this.prepareNodeWrite(userId, child, false));
      }
      const newPrep = await this.prepareNodeWrite(userId, newNode, false);
      parent.children = parent.children.filter((c) => !input.childIds.includes(c));
      if (!parent.children.includes(input.id)) parent.children.push(input.id);
      const parentPrep = await this.prepareNodeWrite(userId, parent, false);

      const nodeDir = this.nodeDir(userId, input.id);
      const steps: Array<{ path: string; content: string | Buffer }> = [
        { path: newPrep.nodePath, content: newPrep.nodeContent },
        { path: newPrep.masteryPath, content: newPrep.masteryContent },
      ];
      if (input.html) {
        steps.push({
          path: path.join(nodeDir, input.html.filename),
          content: input.html.content,
        });
      }
      steps.push(
        { path: parentPrep.nodePath, content: parentPrep.nodeContent },
        { path: parentPrep.masteryPath, content: parentPrep.masteryContent },
      );
      for (const prep of childPrepList) {
        steps.push(
          { path: prep.nodePath, content: prep.nodeContent },
          { path: prep.masteryPath, content: prep.masteryContent },
        );
      }
      await runFileTransaction({
        dataDir: this.dataDir,
        mapDirs: [this.userDir(userId)],
        gateMode: "exclusive",
        bumpRevision: false,
        label: `map-service:addIntermediateNode:${userId}:${input.id}`,
        hooks: this.transactionHooks,
        prepare: async (builder) => {
          await builder.mkdir(nodeDir);
          for (const step of steps) {
            await builder.write(step.path, step.content);
          }
        },
      });
      bumpNodeIncarnation(this.userDir(userId), input.id);
    }, "addIntermediateNode");
  }

  async addLinkNode(
    userId: string,
    parentId: string,
    link: { id?: string; label: string; link_target: string; children?: string[] },
    options: {
      /** Additional files published in the same transaction (e.g. idempotency receipt). */
      extraWrites?: ReadonlyArray<{ path: string; content: string | Buffer }>;
    } = {},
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

      if (isDomainConcurrencyEnabled()) {
        const nodePrep = await this.prepareNodeWrite(userId, fullNode, false);
        const steps: Array<{ path: string; content: string | Buffer }> = [
          { path: nodePrep.nodePath, content: nodePrep.nodeContent },
          { path: nodePrep.masteryPath, content: nodePrep.masteryContent },
        ];
        if (parentId === "root") {
          const map = await this.readMap(userId);
          if (!map.children.some((c) => c.id === linkId)) {
            map.children.push({ id: linkId, label: link.label, ref: `nodes/${linkId}/node.json` });
          }
          const mapPrep = await this.prepareMapWrite(userId, map);
          steps.push({ path: mapPrep.path, content: mapPrep.content });
        } else {
          const parent = await this.readNode(userId, parentId);
          if (!parent.children.includes(linkId)) {
            parent.children.push(linkId);
          }
          const parentPrep = await this.prepareNodeWrite(userId, parent, false);
          steps.push(
            { path: parentPrep.nodePath, content: parentPrep.nodeContent },
            { path: parentPrep.masteryPath, content: parentPrep.masteryContent },
          );
        }
        for (const extra of options.extraWrites ?? []) {
          steps.push({ path: extra.path, content: extra.content });
        }
        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:addLinkNode:${userId}:${linkId}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            await builder.mkdir(this.nodeDir(userId, linkId));
            for (const step of steps) {
              await builder.write(step.path, step.content);
            }
          },
        });
        bumpNodeIncarnation(this.userDir(userId), linkId);
        return { linkId };
      }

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
      for (const extra of options.extraWrites ?? []) {
        await fse.ensureDir(path.dirname(extra.path));
        await fse.writeFile(extra.path, extra.content);
      }
      bumpNodeIncarnation(this.userDir(userId), linkId);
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
      if (isDomainConcurrencyEnabled()) {
        const linkNodes: KnowledgeNode[] = [];
        let canUseSingleTransaction = true;
        for (const linkId of toTrash) {
          const linkNode = await this.readNode(userId, linkId).catch(() => null);
          if (
            !linkNode ||
            !(await fse.pathExists(this.nodeDir(userId, linkId))) ||
            (await fse.pathExists(path.join(this.trashDir(userId), linkId)))
          ) {
            canUseSingleTransaction = false;
            break;
          }
          linkNodes.push(linkNode);
        }
        if (
          canUseSingleTransaction &&
          (await fse.pathExists(path.join(this.trashDir(userId), nodeId)))
        ) {
          canUseSingleTransaction = false;
        }
        if (canUseSingleTransaction) {
          // Plan all directory renames + parent/map child removals + trash index
          // as one journal transaction (T06/T09 cascade delete atomicity).
          const now = new Date().toISOString();
          const trash = await this.readTrash(userId);
          for (const linkNode of linkNodes) {
            trash.entries.unshift({ id: linkNode.id, label: linkNode.label, deleted_at: now });
          }
          trash.entries.unshift({ id: node.id, label: node.label, deleted_at: now });
          await this.enforceTrashLimits(trash);

          const steps: Array<{ path: string; content: string }> = [];
          const parentCache = new Map<string, KnowledgeNode>();
          const dirtyParents = new Set<string>();
          let mapSnapshot: MapRoot | undefined;
          let mapDirty = false;
          const trashItems = [...linkNodes, node];
          for (const item of trashItems) {
            if (item.parent) {
              let parent = parentCache.get(item.parent);
              if (!parent) {
                parent = await this.readNode(userId, item.parent).catch(() => null) ?? undefined;
                if (parent) parentCache.set(item.parent, parent);
              }
              if (!parent) {
                logWarn("map-service: deleteNode cascade parent missing", {
                  userId,
                  nodeId: item.id,
                  parent: item.parent,
                });
                continue;
              }
              if (parent.children.includes(item.id)) {
                parent.children = parent.children.filter((childId) => childId !== item.id);
                dirtyParents.add(item.parent);
              }
            } else {
              if (!mapSnapshot) mapSnapshot = await this.readMap(userId);
              if (mapSnapshot.children.some((entry) => entry.id === item.id)) {
                mapSnapshot.children = mapSnapshot.children.filter((entry) => entry.id !== item.id);
                mapDirty = true;
              }
            }
          }
          for (const parentId of [...dirtyParents].sort()) {
            const parent = parentCache.get(parentId);
            if (!parent) continue;
            const prep = await this.prepareNodeWrite(userId, parent, false);
            steps.push(
              { path: prep.nodePath, content: prep.nodeContent },
              { path: prep.masteryPath, content: prep.masteryContent },
            );
          }
          if (mapDirty && mapSnapshot) {
            const preparedMap = await this.prepareMapWrite(userId, mapSnapshot);
            steps.push({ path: preparedMap.path, content: preparedMap.content });
          }
          steps.push({
            path: this.trashPath(userId),
            content: JSON.stringify(TrashSchema.parse(trash), null, 2),
          });
          const renameIds = [...toTrash, nodeId];
          await runFileTransaction({
            dataDir: this.dataDir,
            mapDirs: [this.userDir(userId)],
            gateMode: "exclusive",
            bumpRevision: false,
            label: `map-service:deleteNode:${userId}:${nodeId}`,
            hooks: this.transactionHooks,
            prepare: async (builder) => {
              await builder.mkdir(this.trashDir(userId));
              for (const idToTrash of renameIds) {
                await builder.rename(
                  this.nodeDir(userId, idToTrash),
                  path.join(this.trashDir(userId), idToTrash),
                );
              }
              for (const step of steps) {
                await builder.mkdir(path.dirname(step.path));
                await builder.write(step.path, step.content);
              }
            },
          });
          for (const idToTrash of renameIds) {
            bumpNodeIncarnation(this.userDir(userId), idToTrash);
          }
          await this.cleanupNoteRuntime(userId, renameIds);
          return { trashed: [nodeId, ...toTrash] };
        }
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
    this.assertMapUsable(userId, "readInbox");
    try {
      const raw = await fse.readJson(this.inboxPath(userId));
      return InboxSchema.parse(raw);
    } catch {
      return InboxSchema.parse({});
    }
  }

  private async writeInbox(userId: string, inbox: Inbox): Promise<void> {
    this.assertMapUsable(userId, "writeInbox");
    const parsed = InboxSchema.parse(inbox);
    await this.writeJsonFileAtomic(this.inboxPath(userId), parsed);
  }

  /** Add a node to inbox (staging area) */
  async addToInbox(userId: string, node: KnowledgeNode): Promise<boolean> {
    return this.withWriteLock(userId, async () => await this.addToInboxImpl(userId, node), "addToInbox");
  }

  private async addToInboxImpl(userId: string, node: KnowledgeNode): Promise<boolean> {
    const inbox = await this.readInbox(userId);
    if (inbox.entries.length >= INBOX_CAP) return false;
    // Store only node.json schema fields in inbox (no pages/mastery)
    inbox.entries.push(KnowledgeNodeSchema.parse(node));
    await this.writeInbox(userId, inbox);
    return true;
  }

  /** Move a node from inbox to the knowledge tree */
  async moveFromInbox(userId: string, nodeId: string, parentId: string): Promise<boolean> {
    return this.withWriteLock(userId, async () => await this.moveFromInboxImpl(userId, nodeId, parentId), "moveFromInbox");
  }

  private async moveFromInboxImpl(userId: string, nodeId: string, parentId: string): Promise<boolean> {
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
    if (isDomainConcurrencyEnabled()) {
      const inboxContent = JSON.stringify(InboxSchema.parse(inbox), null, 2);
      await this.addNodeInternal(userId, parentId, node, {
        extraWrites: [{ path: this.inboxPath(userId), content: inboxContent }],
      });
      return true;
    }
    await this.writeInbox(userId, inbox);

    await this.addNode(userId, parentId, node);
    return true;
  }

  // --- Orphan detection ---

  async readOrphan(userId: string): Promise<OrphanType> {
    this.assertMapUsable(userId, "readOrphan");
    try {
      const raw = await fse.readJson(this.orphanPath(userId));
      return OrphanSchema.parse(raw);
    } catch {
      return OrphanSchema.parse({});
    }
  }

  private async writeOrphan(userId: string, orphan: OrphanType): Promise<void> {
    this.assertMapUsable(userId, "writeOrphan");
    const parsed = OrphanSchema.parse(orphan);
    await this.writeJsonFileAtomic(this.orphanPath(userId), parsed);
  }

  /** V15：记录目标缺失的软链接（导入 C 情形）。幂等（同 id 不重复记）。 */
  async recordOrphanLink(userId: string, linkId: string, targetId: string): Promise<void> {
    await this.withWriteLock(userId, async () => await this.recordOrphanLinkImpl(userId, linkId, targetId), "recordOrphanLink");
  }

  private async recordOrphanLinkImpl(userId: string, linkId: string, targetId: string): Promise<void> {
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
    await this.withWriteLock(userId, async () => await this.clearResolvedLinkOrphansForImpl(userId, newIds), "clearResolvedLinkOrphansFor");
  }

  private async clearResolvedLinkOrphansForImpl(userId: string, newIds: Set<string>): Promise<void> {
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
    return this.withWriteLock(userId, async () => await this.detectOrphansImpl(userId), "detectOrphans");
  }

  private async detectOrphansImpl(userId: string): Promise<OrphanEntry[]> {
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

      if (isDomainConcurrencyEnabled()) {
        const mutated = new Map<string, KnowledgeNode>();
        const getMutable = async (id: string): Promise<KnowledgeNode | undefined> => {
          const existing = mutated.get(id);
          if (existing) return existing;
          try {
            const source = await this.readNode(userId, id);
            const copy: KnowledgeNode = {
              ...source,
              children: [...source.children],
              relations: [...source.relations],
            };
            mutated.set(id, copy);
            return copy;
          } catch {
            return undefined;
          }
        };

        for (const nodeId of allDeleteIds) {
          const node = allNodes[nodeId];
          if (!node || !node.parent) continue;
          if (allDeleteIds.has(node.parent)) continue;
          const parent = await getMutable(node.parent);
          if (!parent) {
            logWarn("map-service: batchPermanentDelete failed to update surviving parent", {
              userId,
              nodeId,
              parent: node.parent,
            });
            continue;
          }
          parent.children = parent.children.filter((c) => !allDeleteIds.has(c));
        }

        const survivingNodeIds = Object.keys(allNodes).filter((id) => !allDeleteIds.has(id));
        for (const survivorId of survivingNodeIds) {
          const existing = mutated.get(survivorId) ?? allNodes[survivorId];
          if (!existing) continue;
          if (!existing.relations.some((r) => allDeleteIds.has(r))) continue;
          const node = await getMutable(survivorId);
          if (!node) {
            logWarn("map-service: batchPermanentDelete failed to clean relations for surviving node", {
              userId,
              survivorId,
            });
            continue;
          }
          node.relations = node.relations.filter((r) => !allDeleteIds.has(r));
        }

        const writes = new Map<string, string | Buffer>();
        for (const [id, node] of mutated) {
          const prep = await this.prepareNodeWrite(userId, node, false);
          writes.set(prep.nodePath, prep.nodeContent);
          writes.set(prep.masteryPath, prep.masteryContent);
          void id;
        }
        try {
          const map = await this.readMap(userId);
          map.children = map.children.filter((c) => !allDeleteIds.has(c.id));
          const mapPrep = await this.prepareMapWrite(userId, map);
          writes.set(mapPrep.path, mapPrep.content);
        } catch {
          logWarn("map-service: batchPermanentDelete failed to update map.json", { userId });
        }

        await runFileTransaction({
          dataDir: this.dataDir,
          mapDirs: [this.userDir(userId)],
          gateMode: "exclusive",
          bumpRevision: false,
          label: `map-service:batchPermanentDelete:${userId}`,
          hooks: this.transactionHooks,
          prepare: async (builder) => {
            for (const nodeId of sortedIds) {
              const dir = this.nodeDir(userId, nodeId);
              if (await fse.pathExists(dir)) {
                await builder.delete(dir);
              }
            }
            for (const [target, content] of writes) {
              await builder.write(target, content);
            }
          },
        });
        await this.cleanupNoteRuntime(userId, [...allDeleteIds]);
        for (const deletedId of allDeleteIds) {
          bumpNodeIncarnation(this.userDir(userId), deletedId);
        }
        return {
          deletedCount: allDeleteIds.size,
          explicitCount: explicitNodeIds.filter((id) => allDeleteIds.has(id)).length,
          cascadeCount,
          deletedIds: [...allDeleteIds],
        };
      }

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
      for (const deletedId of allDeleteIds) {
        bumpNodeIncarnation(this.userDir(userId), deletedId);
      }

      return {
        deletedCount: allDeleteIds.size,
        explicitCount: explicitNodeIds.filter((id) => allDeleteIds.has(id)).length,
        cascadeCount,
        deletedIds: [...allDeleteIds],
      };
    }, holderId);
  }

  /** Initialize a new user's data directory with the default map structure.
   *  Stage 1: initialization goes through the coordinator as one exclusive
   *  transaction (multiple files published under a single DECIDED/DONE), while
   *  remaining under the legacy user lock for dual-track serialization. */
  async initUser(userId: string, subjects: { id: string; label: string }[]): Promise<void> {
    this.assertMapUsable(userId, "initUser");
    await this.withWriteLock(userId, async () => {
      const state = await this.ensureDataVersionState(userId);
      const effectiveDataVersion = state.migrationFailed ? state.detectedVersion : CURRENT_DATA_VERSION;
      const nodeWrites: Array<{ dir: string; nodeContent: string; masteryContent: string }> = [];
      for (const subject of subjects) {
        const parsedNode = KnowledgeNodeSchema.parse({
          id: subject.id,
          label: subject.label,
          status: "unvisited",
          children: [],
          relations: [],
          level: "general",
          tags: [],
        });
        nodeWrites.push({
          dir: this.nodeDir(userId, subject.id),
          nodeContent: JSON.stringify(parsedNode, null, 2),
          masteryContent: JSON.stringify({}, null, 2),
        });
      }

      const parsedMap = MapRootSchema.parse({
        id: "root",
        label: "知识地图",
        _version: effectiveDataVersion,
        _migration_failed: state.migrationFailed ? true : undefined,
        children: subjects.map((s) => ({
          id: s.id,
          label: s.label,
          ref: `nodes/${s.id}/node.json`,
        })),
      });
      const trash = TrashSchema.parse({ entries: [] });
      const inbox = InboxSchema.parse({ entries: [] });
      const orphan = OrphanSchema.parse({ entries: [] });

      await runFileTransaction({
        dataDir: this.dataDir,
        mapDirs: [this.userDir(userId)],
        gateMode: "exclusive",
        bumpRevision: false,
        label: `map-service:initUser:${userId}`,
        prepare: async (builder) => {
          await builder.mkdir(this.nodesDir(userId));
          for (const item of nodeWrites) {
            await builder.mkdir(item.dir);
            await builder.write(path.join(item.dir, "node.json"), item.nodeContent);
            await builder.write(path.join(item.dir, "mastery.json"), item.masteryContent);
          }
          await builder.write(this.mapPath(userId), JSON.stringify(parsedMap, null, 2));
          await builder.write(this.trashPath(userId), JSON.stringify(trash, null, 2));
          await builder.write(this.inboxPath(userId), JSON.stringify(inbox, null, 2));
          await builder.write(this.orphanPath(userId), JSON.stringify(orphan, null, 2));
        },
      });
    });
  }
}

// --- Clone helper functions live in ./map/tree-utils.js (collectSubtreeIds,
//     topologicalSortForClone) — pure tree traversals, imported above. ---
