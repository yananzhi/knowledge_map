import fse from "fs-extra";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { NoteSnapshotSchema, NoteTargetSchema, type NoteScope, type NoteSnapshot, type NoteTarget } from "@knowledge-world/shared";
import { isValidNodeId } from "../../agents/path-guard.js";
import { atomicRename } from "../concurrency/atomic-rename.js";

const RevisionGenerationSchema = z.object({ generation: z.string().uuid() }).strict();

const StoredOperationSchema = z.object({
  requestId: z.string().uuid(),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.enum(["create", "save", "cancel", "restore", "proposal"]),
  status: z.enum(["pending", "applied", "unchanged", "failed"]),
  target: NoteTargetSchema,
  baseRevision: z.string().optional(),
  targetCommit: z.string().optional(),
  proposalId: z.string().uuid().optional(),
  beforeCommit: z.string().optional(),
  desiredMarkdown: z.string().optional(),
  uploadIds: z.array(z.string().uuid()).optional(),
  uploadId: z.string().uuid().optional(),
  retainedMissingPaths: z.array(z.string().min(1)).optional(),
  changed: z.boolean().optional(),
  errorCode: z.string().optional(),
  commit: z.string().optional(),
  snapshot: NoteSnapshotSchema.optional(),
  createdAt: z.string().datetime(),
}).strict();

const StoredTransactionSchema = z.object({
  requestId: z.string().uuid(),
  kind: z.enum(["save", "restore", "proposal"]),
  state: z.enum(["prepared", "published"]),
  target: NoteTargetSchema,
  beforeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  desiredSha256: z.string().regex(/^[a-f0-9]{64}$/),
  baseRevision: z.string().min(1),
  uploadIds: z.array(z.string().uuid()),
  retainedMissingPaths: z.array(z.string().min(1)),
  candidateAssetPaths: z.array(z.string().min(1)),
  createdAt: z.string().datetime(),
}).strict();

export type StoredNoteOperation = z.infer<typeof StoredOperationSchema>;
export type StoredNoteTransaction = z.infer<typeof StoredTransactionSchema>;

export class NoteStoreError extends Error {
  constructor(readonly kind: "missing" | "invalid-utf8" | "corrupt", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NoteStoreError";
  }
}

export interface NoteBody {
  readonly markdown: string;
  readonly savedAt: string;
}

/**
 * Memoizes whether a map's operation directory has pending records, keyed by
 * the directory's mtime. Every operation mutation is published by atomic
 * rename (or remove), both of which bump the directory mtime, so a matching
 * signature means the records have not changed since the last scan.
 */
const PENDING_OPERATIONS_MEMO = new Map<string, { readonly signature: string; readonly pending: boolean }>();

/** File IO for one already-resolved map. Every public path method checks scope and identity. */
export class NoteStore {
  /** Resolved map directory. Routes pass this to services that schedule per-map work. */
  readonly mapDir: string;
  private readonly scope: NoteScope;

  constructor(dataDir: string, dirKey: string, scope: NoteScope) {
    if (!dirKey || dirKey.includes("..") || dirKey.includes("/") || dirKey.includes("\\")) {
      throw new Error("note-store: invalid map directory key");
    }
    this.mapDir = path.resolve(dataDir, dirKey);
    this.scope = NoteTargetSchema.pick({ userId: true, mapId: true }).parse(scope);
  }

  async readBody(target: NoteTarget): Promise<NoteBody> {
    const filePath = this.notePath(target);
    let bytes: Buffer;
    try {
      bytes = await fse.readFile(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new NoteStoreError("missing", "note body is missing", { cause: err });
      }
      throw err;
    }
    const markdown = bytes.toString("utf8");
    if (!Buffer.from(markdown, "utf8").equals(bytes)) {
      throw new NoteStoreError("invalid-utf8", "note body is not valid UTF-8");
    }
    const stat = await fse.stat(filePath);
    return { markdown, savedAt: stat.mtime.toISOString() };
  }

  async writeBody(target: NoteTarget, markdown: string): Promise<void> {
    const filePath = this.notePath(target);
    const nodeDir = path.dirname(filePath);
    await fse.ensureDir(nodeDir);
    await this.writeAtomic(filePath, Buffer.from(markdown, "utf8"));
  }

  async hasBody(target: NoteTarget): Promise<boolean> {
    return fse.pathExists(this.notePath(target));
  }

  async nodeDirectoryExists(nodeId: string): Promise<boolean> {
    if (!isValidNodeId(nodeId)) throw new Error("note-store: invalid node id");
    return fse.pathExists(path.join(this.mapDir, "nodes", nodeId));
  }

  async removeNodeDirectory(nodeId: string): Promise<void> {
    if (!isValidNodeId(nodeId)) throw new Error("note-store: invalid node id");
    await fse.remove(path.join(this.mapDir, "nodes", nodeId));
  }

  async getRevisionGeneration(): Promise<string> {
    const generationPath = this.revisionGenerationPath();
    let raw: unknown;
    try {
      raw = await fse.readJson(generationPath);
    } catch (error) {
      if (!isMissingError(error)) throw error;
      return this.writeNewRevisionGeneration(generationPath);
    }
    const parsed = RevisionGenerationSchema.safeParse(raw);
    if (parsed.success) return parsed.data.generation;
    return this.writeNewRevisionGeneration(generationPath);
  }

  async rotateRevisionGeneration(): Promise<string> {
    return this.writeNewRevisionGeneration(this.revisionGenerationPath());
  }
  async readOperation(requestId: string): Promise<StoredNoteOperation | null> {
    const operationPath = this.operationPath(requestId);
    try {
      const raw: unknown = await fse.readJson(operationPath);
      const operation = StoredOperationSchema.parse(raw);
      this.assertScope(operation.target);
      if (operation.requestId !== requestId) throw new Error("request id mismatch");
      return operation;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new NoteStoreError("corrupt", "note operation record is corrupt", { cause: err });
    }
  }

  async writeOperation(operation: StoredNoteOperation): Promise<void> {
    const parsed = StoredOperationSchema.parse(operation);
    this.assertScope(parsed.target);
    await this.writeAtomic(this.operationPath(parsed.requestId), Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, "utf8"));
  }

  async removeOperation(requestId: string): Promise<void> {
    await fse.remove(this.operationPath(requestId));
  }

  async listOperations(): Promise<StoredNoteOperation[]> {
    const directory = path.join(this.mapDir, ".kw-notes", "operations");
    let entries: string[];
    try {
      entries = await fse.readdir(directory);
    } catch (error) {
      if (isMissingError(error)) return [];
      throw error;
    }
    const operations: StoredNoteOperation[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const requestId = entry.slice(0, -5);
      if (!z.string().uuid().safeParse(requestId).success) {
        throw new NoteStoreError("corrupt", "note operation directory contains an invalid request id");
      }
      const operation = await this.readOperation(requestId);
      if (!operation) throw new NoteStoreError("corrupt", "note operation disappeared during recovery");
      operations.push(operation);
    }
    return operations;
  }

  /**
   * Whether any operation record is pending — or unreadable, in which case the
   * caller must take the map lock to recover/report. Read paths call this on
   * every request; the directory-mtime memo keeps it O(1) when records are
   * unchanged instead of re-parsing every historical operation.
   */
  async hasPendingOperations(): Promise<boolean> {
    const directory = path.join(this.mapDir, ".kw-notes", "operations");
    let signature: string;
    try {
      const info = await fse.stat(directory, { bigint: true });
      signature = info.mtimeNs.toString();
    } catch (error) {
      if (isMissingError(error)) return false;
      throw error;
    }
    const memo = PENDING_OPERATIONS_MEMO.get(directory);
    if (memo?.signature === signature) return memo.pending;

    let entries: string[];
    try {
      entries = await fse.readdir(directory);
    } catch (error) {
      if (isMissingError(error)) return false;
      throw error;
    }
    let pending = false;
    await Promise.all(entries
      .filter((entry) => entry.endsWith(".json"))
      .map(async (entry) => {
        const requestId = entry.slice(0, -5);
        if (!z.string().uuid().safeParse(requestId).success) {
          throw new NoteStoreError("corrupt", "note operation directory contains an invalid request id");
        }
        const operation = await this.readOperation(requestId);
        if (!operation) throw new NoteStoreError("corrupt", "note operation disappeared during recovery");
        if (operation.status === "pending") pending = true;
      }));
    PENDING_OPERATIONS_MEMO.set(directory, { signature, pending });
    return pending;
  }

  async prepareTransaction(transaction: StoredNoteTransaction, beforeMarkdown: string): Promise<void> {
    const parsed = StoredTransactionSchema.parse(transaction);
    this.assertScope(parsed.target);
    const directory = this.transactionDirectory(parsed.requestId);
    await fse.ensureDir(directory);
    try {
      await this.writeAtomic(path.join(directory, "before.md"), Buffer.from(beforeMarkdown, "utf8"));
      await this.writeTransaction(parsed);
    } catch (error) {
      await fse.remove(directory).catch(() => undefined);
      throw error;
    }
  }

  async readTransaction(requestId: string): Promise<StoredNoteTransaction | null> {
    try {
      const raw: unknown = await fse.readJson(this.transactionRecordPath(requestId));
      const transaction = StoredTransactionSchema.parse(raw);
      this.assertScope(transaction.target);
      if (transaction.requestId !== requestId) throw new Error("request id mismatch");
      return transaction;
    } catch (error) {
      if (isMissingError(error)) return null;
      throw new NoteStoreError("corrupt", "note transaction record is corrupt", { cause: error });
    }
  }

  async listTransactions(): Promise<StoredNoteTransaction[]> {
    const directory = path.join(this.mapDir, ".kw-notes", "transactions");
    let entries: string[];
    try {
      entries = await fse.readdir(directory);
    } catch (error) {
      if (isMissingError(error)) return [];
      throw error;
    }
    const transactions: StoredNoteTransaction[] = [];
    for (const entry of entries) {
      if (!z.string().uuid().safeParse(entry).success) {
        throw new NoteStoreError("corrupt", "note transaction directory contains an invalid request id");
      }
      const transaction = await this.readTransaction(entry);
      if (transaction) transactions.push(transaction);
    }
    return transactions;
  }

  async writeTransaction(transaction: StoredNoteTransaction): Promise<void> {
    const parsed = StoredTransactionSchema.parse(transaction);
    this.assertScope(parsed.target);
    await this.writeAtomic(
      this.transactionRecordPath(parsed.requestId),
      Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, "utf8"),
    );
  }

  async readTransactionBackup(requestId: string): Promise<string> {
    let bytes: Buffer;
    try {
      bytes = await fse.readFile(path.join(this.transactionDirectory(requestId), "before.md"));
    } catch (error) {
      throw new NoteStoreError("corrupt", "note transaction backup is missing", { cause: error });
    }
    const markdown = bytes.toString("utf8");
    if (!Buffer.from(markdown, "utf8").equals(bytes)) {
      throw new NoteStoreError("invalid-utf8", "note transaction backup is not valid UTF-8");
    }
    return markdown;
  }

  async removeTransaction(requestId: string): Promise<void> {
    await fse.remove(this.transactionDirectory(requestId));
  }

  private assertScope(target: NoteTarget): void {
    if (target.userId !== this.scope.userId || target.mapId !== this.scope.mapId) {
      throw new Error("note-store: target belongs to another map scope");
    }
  }

  private notePath(target: NoteTarget): string {
    NoteTargetSchema.parse(target);
    this.assertScope(target);
    if (!isValidNodeId(target.nodeId)) throw new Error("note-store: invalid node id");
    return path.join(this.mapDir, "nodes", target.nodeId, "note.md");
  }

  private revisionGenerationPath(): string {
    return path.join(this.mapDir, ".kw-notes", "history-state", "revision-generation.json");
  }

  private async writeNewRevisionGeneration(filePath: string): Promise<string> {
    const generation = randomUUID();
    await this.writeAtomic(filePath, Buffer.from(`${JSON.stringify({ generation }, null, 2)}\n`, "utf8"));
    return generation;
  }

  private operationPath(requestId: string): string {
    if (!z.string().uuid().safeParse(requestId).success) throw new Error("note-store: invalid request id");
    return path.join(this.mapDir, ".kw-notes", "operations", `${requestId}.json`);
  }

  private transactionDirectory(requestId: string): string {
    if (!z.string().uuid().safeParse(requestId).success) throw new Error("note-store: invalid transaction id");
    return path.join(this.mapDir, ".kw-notes", "transactions", requestId);
  }

  private transactionRecordPath(requestId: string): string {
    return path.join(this.transactionDirectory(requestId), "record.json");
  }

  private async writeAtomic(filePath: string, contents: Buffer): Promise<void> {
    const directory = path.dirname(filePath);
    await fse.ensureDir(directory);
    const temporaryPath = path.join(directory, `.note-tmp-${randomUUID()}`);
    try {
      await fse.writeFile(temporaryPath, contents, { flag: "wx" });
      await atomicRename(temporaryPath, filePath);
    } finally {
      await fse.remove(temporaryPath).catch(() => undefined);
    }
  }
}

function isMissingError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export function noteSnapshotStored(snapshot: NoteSnapshot): NoteSnapshot {
  return NoteSnapshotSchema.parse(snapshot);
}
