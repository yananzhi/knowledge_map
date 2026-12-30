import { createHash, randomUUID } from "node:crypto";
import fse from "fs-extra";
import path from "node:path";
import { unified } from "unified";
import remarkParse from "remark-parse";
import { z } from "zod";
import {
  CHAT_IMAGE_MAX_BYTES,
  NoteAssetPathSchema,
  NoteAssetSchema,
  NoteTargetSchema,
  type ChatImageMediaType,
  type NoteAsset,
  type NoteImageStageRequest,
  type NoteImageStageResult,
  type NoteScope,
  type NoteTarget,
} from "@knowledge-world/shared";
import { atomicRename } from "../concurrency/atomic-rename.js";
import { isValidNodeId } from "../../agents/path-guard.js";

const StageRecordSchema = z.object({
  uploadId: z.string().uuid(),
  requestId: z.string().uuid(),
  payloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  target: NoteTargetSchema,
  fileName: z.string().min(1).max(255),
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  mediaType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  byteLength: z.number().int().positive().max(CHAT_IMAGE_MAX_BYTES),
}).strict();

type StageRecord = z.infer<typeof StageRecordSchema>;

export class NoteAssetsError extends Error {
  constructor(
    readonly kind: "invalid-path" | "missing" | "unsupported" | "corrupt" | "upload-not-found" | "request-reused" | "conflict",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "NoteAssetsError";
  }
}

export interface NoteImageBytes {
  readonly bytes: Buffer;
  readonly mediaType: ChatImageMediaType;
}

export interface NoteAssetsOptions {
  readonly dataDir: string;
  readonly dirKey: string;
  readonly scope: NoteScope;
}

/** Scoped image staging, Markdown path resolution, and content-addressed publication. */
export class NoteAssets {
  private readonly mapDir: string;
  constructor(private readonly options: NoteAssetsOptions) {
    if (!options.dirKey || options.dirKey.includes("..") || options.dirKey.includes("/") || options.dirKey.includes("\\")) {
      throw new Error("note-assets: invalid map directory key");
    }
    this.mapDir = path.resolve(options.dataDir, options.dirKey);
  }

  async stage(targetInput: NoteTarget, request: NoteImageStageRequest): Promise<NoteImageStageResult> {
    const target = this.validateTarget(targetInput);
    const bytes = decodeBase64(request.base64);
    const detected = detectImageType(bytes);
    if (bytes.byteLength === 0 || bytes.byteLength > CHAT_IMAGE_MAX_BYTES) {
      throw new NoteAssetsError("unsupported", "图片大小必须在 1 至 20 MiB 之间");
    }
    if (detected !== request.mediaType) {
      throw new NoteAssetsError("unsupported", "图片真实格式与声明类型不一致");
    }

    const sha256 = sha256Bytes(bytes);
    const assetPath = managedAssetPath(sha256, detected);
    const payloadHash = sha256Bytes(Buffer.from(JSON.stringify([
      target.userId, target.mapId, target.nodeId, target.noteUid, request.fileName, detected, sha256,
    ]), "utf8"));
    const uploadId = request.requestId;
    const stageDir = this.stageDir(target);
    await this.ensureSafeDirectory(stageDir);
    const recordPath = this.stageRecordPath(target, uploadId);
    const bytesPath = this.stageBytesPath(target, uploadId);
    const existing = await this.readStageRecord(target, uploadId);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new NoteAssetsError("request-reused", "相同 requestId 已用于不同图片");
      }
      if (!(await fse.pathExists(bytesPath))) {
        throw new NoteAssetsError("corrupt", "图片暂存记录存在但字节缺失");
      }
      return stageResult(existing);
    }

    const record: StageRecord = {
      uploadId,
      requestId: request.requestId,
      payloadHash,
      target,
      fileName: path.basename(request.fileName.replaceAll("\\", "/")) || "image",
      path: assetPath,
      sha256,
      mediaType: detected,
      byteLength: bytes.byteLength,
    };
    await this.writeAtomic(bytesPath, bytes);
    try {
      await this.writeAtomic(recordPath, Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8"));
    } catch (error) {
      await fse.remove(bytesPath).catch(() => undefined);
      throw error;
    }
    return stageResult(record);
  }

  async cancel(targetInput: NoteTarget, uploadId: string): Promise<void> {
    const target = this.validateTarget(targetInput);
    if (!z.string().uuid().safeParse(uploadId).success) {
      throw new NoteAssetsError("upload-not-found", "上传标识无效");
    }
    const record = await this.readStageRecord(target, uploadId);
    if (!record) return;
    if (!sameTarget(record.target, target)) {
      throw new NoteAssetsError("upload-not-found", "图片暂存不属于此笔记");
    }
    await Promise.all([
      fse.remove(this.stageBytesPath(target, uploadId)),
      fse.remove(this.stageRecordPath(target, uploadId)),
    ]);
  }

  async publish(
    targetInput: NoteTarget,
    markdown: string,
    uploadIds: readonly string[],
    retainedMissingPaths: readonly string[],
    writeMarkdown: () => Promise<void>,
  ): Promise<NoteAsset[]> {
    const target = this.validateTarget(targetInput);
    const staged = new Map<string, StageRecord>();
    for (const uploadId of new Set(uploadIds)) {
      const record = await this.readStageRecord(target, uploadId);
      if (record) {
        if (!sameTarget(record.target, target)) throw new NoteAssetsError("upload-not-found", "图片暂存不属于此笔记");
        staged.set(record.path, record);
      }
    }

    const resolved = await this.resolveAssets(target, markdown, new Set(retainedMissingPaths), staged);
    const nodeDir = this.nodeDir(target);
    const createdPaths: string[] = [];
    try {
      for (const item of resolved) {
        if (item.missing || !item.stagedRecord || item.sourceBytes === null) continue;
        const destination = this.resolveRelativePath(nodeDir, item.asset.path);
        await this.ensureSafePath(nodeDir, destination);
        if (await fse.pathExists(destination)) {
          const existingBytes = await fse.readFile(destination);
          if (sha256Bytes(existingBytes) !== item.asset.sha256) {
            throw new NoteAssetsError("corrupt", "同名受管图片的内容摘要不匹配");
          }
          continue;
        }
        await this.writeAtomic(destination, item.sourceBytes);
        createdPaths.push(destination);
      }
      await writeMarkdown();
    } catch (error) {
      // A crash may happen after the atomic Markdown rename. Keep newly published
      // immutable images so recovery can safely finish the same request.
      const bodyPath = path.join(nodeDir, "note.md");
      const currentMarkdown = await fse.readFile(bodyPath, "utf8").catch(() => null);
      if (currentMarkdown !== markdown) {
        await Promise.all(createdPaths.map((filePath) => fse.remove(filePath).catch(() => undefined)));
      }
      throw error;
    }

    await Promise.all([...new Set(uploadIds)].map((uploadId) => this.cancel(target, uploadId)));
    return resolved.map(({ asset }) => asset);
  }

  async candidateNewAssetPaths(
    targetInput: NoteTarget,
    markdown: string,
    uploadIds: readonly string[],
    retainedMissingPaths: readonly string[],
  ): Promise<string[]> {
    const target = this.validateTarget(targetInput);
    const stagedByPath = new Map<string, StageRecord>();
    for (const uploadId of new Set(uploadIds)) {
      const record = await this.readStageRecord(target, uploadId);
      if (record) stagedByPath.set(record.path, record);
    }
    const resolved = await this.resolveAssets(target, markdown, new Set(retainedMissingPaths), stagedByPath);
    const nodeDir = this.nodeDir(target);
    const candidates = new Set<string>();
    for (const item of resolved) {
      if (item.missing || !item.stagedRecord || item.sourceBytes === null) continue;
      const destination = this.resolveRelativePath(nodeDir, item.asset.path);
      await this.ensureSafePath(nodeDir, destination);
      if (!(await fse.pathExists(destination))) candidates.add(item.asset.path);
    }
    return [...candidates].sort();
  }

  async verifyCandidateAssets(
    targetInput: NoteTarget,
    markdown: string,
    candidateAssetPaths: readonly string[],
    retainedMissingPaths: readonly string[],
  ): Promise<NoteAsset[]> {
    const target = this.validateTarget(targetInput);
    const assets = await this.readAssets(target, markdown);
    const retained = new Set(retainedMissingPaths);
    if (assets.some((asset) => asset.missing && !retained.has(asset.path))) {
      throw new NoteAssetsError("corrupt", "已发布正文引用的图片缺失且未获准保留");
    }
    const candidates = new Set(candidateAssetPaths);
    if (assets.some((asset) => candidates.has(asset.path) && asset.missing)) {
      throw new NoteAssetsError("corrupt", "已发布正文引用的事务图片缺失");
    }
    return assets;
  }

  /**
   * Images a restore must create. An existing path with different bytes is a
   * conflict: restoring must never overwrite a current image in place. Images
   * already present with identical bytes are reused.
   */
  async candidateRestoreAssetPaths(targetInput: NoteTarget, assets: readonly NoteAsset[]): Promise<string[]> {
    const target = this.validateTarget(targetInput);
    const nodeDir = this.nodeDir(target);
    const candidates: string[] = [];
    for (const asset of assets) {
      if (asset.missing) {
        throw new NoteAssetsError("missing", `历史稿引用的图片缺失：${asset.path}`);
      }
      const destination = this.resolveRelativePath(nodeDir, asset.path);
      await this.ensureSafePath(nodeDir, destination, true);
      if (await fse.pathExists(destination)) {
        const bytes = await fse.readFile(destination);
        if (sha256Bytes(bytes) !== asset.sha256 || detectImageType(bytes) !== asset.mediaType) {
          throw new NoteAssetsError("conflict", `当前稿已有不同内容的图片：${asset.path}`);
        }
        continue;
      }
      candidates.push(asset.path);
    }
    return [...new Set(candidates)].sort();
  }

  async removeUnreferencedCandidates(
    targetInput: NoteTarget,
    candidateAssetPaths: readonly string[],
    protectedMarkdown: string,
  ): Promise<void> {
    const target = this.validateTarget(targetInput);
    const protectedPaths = new Set(
      collectMarkdownImageReferences(protectedMarkdown)
        .filter((reference): reference is { kind: "relative"; path: string } => reference.kind === "relative")
        .map((reference) => reference.path),
    );
    const nodeDir = this.nodeDir(target);
    for (const assetPath of new Set(candidateAssetPaths)) {
      if (!isManagedAssetPath(assetPath) || protectedPaths.has(assetPath)) continue;
      const destination = this.resolveRelativePath(nodeDir, assetPath);
      await this.ensureSafePath(nodeDir, destination, true);
      let bytes: Buffer;
      try {
        bytes = await fse.readFile(destination);
      } catch (error) {
        if (isMissingError(error)) continue;
        throw error;
      }
      const match = /^\.\/assets\/([a-f0-9]{64})\./.exec(assetPath);
      if (!match || sha256Bytes(bytes) !== match[1]) {
        throw new NoteAssetsError("corrupt", "事务图片摘要不匹配，已保留文件供恢复检查");
      }
      await fse.remove(destination);
    }
  }

  async readAssets(targetInput: NoteTarget, markdown: string): Promise<NoteAsset[]> {
    const target = this.validateTarget(targetInput);
    const resolved = await this.resolveAssets(target, markdown, new Set(), new Map(), true);
    return resolved.map(({ asset }) => asset);
  }

  async readHistoricalAssets(
    markdown: string,
    readAssetBytes: (assetPath: string) => Promise<Buffer | null>,
  ): Promise<NoteAsset[]> {
    const assets: NoteAsset[] = [];
    for (const reference of collectMarkdownImageReferences(markdown)) {
      if (reference.kind === "external") continue;
      const parsedPath = NoteAssetPathSchema.safeParse(reference.path);
      if (!parsedPath.success) throw new NoteAssetsError("invalid-path", "历史笔记图片路径无效");
      const bytes = await readAssetBytes(reference.path);
      if (bytes === null) {
        assets.push(NoteAssetSchema.parse({
          path: reference.path,
          sha256: "0".repeat(64),
          mediaType: mediaTypeFromPath(reference.path),
          byteLength: 0,
          missing: true,
        }));
        continue;
      }
      if (bytes.byteLength === 0 || bytes.byteLength > CHAT_IMAGE_MAX_BYTES) {
        throw new NoteAssetsError("unsupported", "历史笔记图片大小无效：" + reference.path);
      }
      const mediaType = detectImageType(bytes);
      const sha256 = sha256Bytes(bytes);
      if (isManagedAssetPath(reference.path) && reference.path !== managedAssetPath(sha256, mediaType)) {
        throw new NoteAssetsError("corrupt", "历史受管图片路径与真实摘要不一致");
      }
      assets.push(NoteAssetSchema.parse({
        path: reference.path,
        sha256,
        mediaType,
        byteLength: bytes.byteLength,
        missing: false,
      }));
    }
    return deduplicateAssets(assets.map((asset) => ({ asset }))).map(({ asset }) => asset);
  }

  async restoreHistoricalAssets(
    targetInput: NoteTarget,
    entries: readonly { readonly asset: NoteAsset; readonly bytes: Buffer }[],
  ): Promise<void> {
    const target = this.validateTarget(targetInput);
    const nodeDir = this.nodeDir(target);
    for (const entry of entries) {
      const asset = NoteAssetSchema.parse(entry.asset);
      if (asset.missing || entry.bytes.byteLength !== asset.byteLength || sha256Bytes(entry.bytes) !== asset.sha256) {
        throw new NoteAssetsError("corrupt", "历史图片摘要校验失败，未恢复笔记");
      }
      if (detectImageType(entry.bytes) !== asset.mediaType) {
        throw new NoteAssetsError("corrupt", "历史图片格式校验失败，未恢复笔记");
      }
      if (isManagedAssetPath(asset.path) && asset.path !== managedAssetPath(asset.sha256, asset.mediaType)) {
        throw new NoteAssetsError("corrupt", "历史受管图片文件名与摘要不一致");
      }
      const destination = this.resolveRelativePath(nodeDir, asset.path);
      await this.ensureSafePath(nodeDir, destination, true);
      await this.writeAtomic(destination, entry.bytes);
    }
  }

  async readReferencedAsset(
    targetInput: NoteTarget,
    markdown: string,
    fileName: string,
  ): Promise<NoteImageBytes> {
    const target = this.validateTarget(targetInput);
    if (!/^[a-f0-9]{64}\.(?:png|jpe?g|webp|gif)$/.test(fileName)) {
      throw new NoteAssetsError("invalid-path", "图片名称无效");
    }
    const assetPath = `./assets/${fileName}`;
    const assets = await this.readAssets(target, markdown);
    const asset = assets.find((candidate) => candidate.path === assetPath);
    if (!asset) throw new NoteAssetsError("missing", "图片不属于当前笔记版本");
    if (asset.missing) throw new NoteAssetsError("missing", "笔记图片文件缺失");
    const filePath = this.resolveRelativePath(this.nodeDir(target), assetPath);
    await this.ensureSafePath(this.nodeDir(target), filePath);
    const bytes = await fse.readFile(filePath);
    if (sha256Bytes(bytes) !== asset.sha256 || detectImageType(bytes) !== asset.mediaType) {
      throw new NoteAssetsError("corrupt", "笔记图片摘要或格式校验失败");
    }
    return { bytes, mediaType: asset.mediaType };
  }

  private async resolveAssets(
    target: NoteTarget,
    markdown: string,
    retainedMissingPaths: ReadonlySet<string>,
    stagedByPath: ReadonlyMap<string, StageRecord>,
    allowMissingReferences = false,
  ): Promise<Array<{ asset: NoteAsset; stagedRecord: StageRecord | null; sourceBytes: Buffer | null; missing: boolean }>> {
    const references = collectMarkdownImageReferences(markdown);
    const nodeDir = this.nodeDir(target);
    const assets: Array<{ asset: NoteAsset; stagedRecord: StageRecord | null; sourceBytes: Buffer | null; missing: boolean }> = [];
    for (const reference of references) {
      if (reference.kind === "external") continue;
      const stagedRecord = stagedByPath.get(reference.path) ?? null;
      const filePath = this.resolveRelativePath(nodeDir, reference.path);
      await this.ensureSafePath(nodeDir, filePath, true);
      let bytes: Buffer | null = null;
      if (stagedRecord) {
        bytes = await fse.readFile(this.stageBytesPath(target, stagedRecord.uploadId)).catch((error: unknown) => {
          throw new NoteAssetsError("corrupt", "图片暂存字节无法读取", { cause: error });
        });
      } else {
        bytes = await fse.readFile(filePath).catch((error: unknown) => {
          if (isMissingError(error)) return null;
          throw error;
        });
      }
      if (bytes === null) {
        if (!allowMissingReferences && !retainedMissingPaths.has(reference.path)) {
          throw new NoteAssetsError("missing", `笔记图片缺失：${reference.path}`);
        }
        assets.push({
          asset: {
            path: reference.path,
            sha256: "0".repeat(64),
            mediaType: mediaTypeFromPath(reference.path),
            byteLength: 0,
            missing: true,
          },
          stagedRecord: null,
          sourceBytes: null,
          missing: true,
        });
        continue;
      }
      if (bytes.byteLength === 0 || bytes.byteLength > CHAT_IMAGE_MAX_BYTES) {
        throw new NoteAssetsError("unsupported", `图片大小无效：${reference.path}`);
      }
      const mediaType = detectImageType(bytes);
      const sha256 = sha256Bytes(bytes);
      if (isManagedAssetPath(reference.path)) {
        const expected = managedAssetPath(sha256, mediaType);
        if (reference.path !== expected) throw new NoteAssetsError("corrupt", "受管图片路径与真实摘要不一致");
      }
      assets.push({
        asset: { path: reference.path, sha256, mediaType, byteLength: bytes.byteLength, missing: false },
        stagedRecord,
        sourceBytes: stagedRecord ? bytes : null,
        missing: false,
      });
    }
    return deduplicateAssets(assets);
  }

  private validateTarget(input: NoteTarget): NoteTarget {
    const target = NoteTargetSchema.parse(input);
    if (!isValidNodeId(target.nodeId)) throw new NoteAssetsError("invalid-path", "笔记节点 ID 无效");
    if (target.userId !== this.options.scope.userId || target.mapId !== this.options.scope.mapId) {
      throw new NoteAssetsError("invalid-path", "笔记图片作用域不匹配");
    }
    return target;
  }

  private nodeDir(target: NoteTarget): string {
    return path.join(this.mapDir, "nodes", target.nodeId);
  }

  private stageDir(target: NoteTarget): string {
    return path.join(this.mapDir, ".kw-notes", "staging", target.nodeId, target.noteUid);
  }

  private stageRecordPath(target: NoteTarget, uploadId: string): string {
    return path.join(this.stageDir(target), `${uploadId}.json`);
  }

  private stageBytesPath(target: NoteTarget, uploadId: string): string {
    return path.join(this.stageDir(target), `${uploadId}.bin`);
  }

  private async readStageRecord(target: NoteTarget, uploadId: string): Promise<StageRecord | null> {
    if (!z.string().uuid().safeParse(uploadId).success) throw new NoteAssetsError("upload-not-found", "上传标识无效");
    try {
      const raw: unknown = await fse.readJson(this.stageRecordPath(target, uploadId));
      const record = StageRecordSchema.parse(raw);
      if (!sameTarget(record.target, target) || record.uploadId !== uploadId) {
        throw new NoteAssetsError("upload-not-found", "图片暂存不属于此笔记");
      }
      return record;
    } catch (error) {
      if (isMissingError(error)) return null;
      if (error instanceof NoteAssetsError) throw error;
      throw new NoteAssetsError("corrupt", "图片暂存记录损坏", { cause: error });
    }
  }

  private resolveRelativePath(noteDir: string, relativePath: string): string {
    const parsed = NoteAssetPathSchema.safeParse(relativePath);
    if (!parsed.success) throw new NoteAssetsError("invalid-path", "笔记图片路径无效");
    const segments = relativePath.startsWith("./") ? relativePath.slice(2).split("/") : relativePath.split("/");
    const resolved = path.resolve(noteDir, ...segments);
    const relative = path.relative(noteDir, resolved);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new NoteAssetsError("invalid-path", "笔记图片路径越界");
    }
    return resolved;
  }

  private async ensureSafeDirectory(directory: string): Promise<void> {
    await fse.ensureDir(directory);
    const mapReal = await fse.realpath(this.mapDir);
    const directoryReal = await fse.realpath(directory);
    if (!isWithin(mapReal, directoryReal)) throw new NoteAssetsError("invalid-path", "图片暂存目录越出地图");
    await this.rejectSymlinkComponents(path.dirname(directory), directory);
  }

  private async ensureSafePath(noteDir: string, filePath: string, allowMissing = false): Promise<void> {
    const mapReal = await fse.realpath(this.mapDir).catch((error: unknown) => {
      if (isMissingError(error)) throw new NoteAssetsError("missing", "地图目录缺失", { cause: error });
      throw error;
    });
    const nodeReal = await fse.realpath(noteDir).catch((error: unknown) => {
      if (allowMissing && isMissingError(error)) return null;
      if (isMissingError(error)) throw new NoteAssetsError("missing", "笔记目录缺失", { cause: error });
      throw error;
    });
    if (nodeReal !== null && !isWithin(mapReal, nodeReal)) throw new NoteAssetsError("invalid-path", "笔记目录越出地图");
    if (nodeReal !== null) await this.rejectSymlinkComponents(noteDir, filePath);
    else {
      const parent = path.dirname(filePath);
      await fse.ensureDir(parent);
      await this.rejectSymlinkComponents(noteDir, filePath);
    }
  }

  private async rejectSymlinkComponents(root: string, target: string): Promise<void> {
    const relative = path.relative(root, target);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new NoteAssetsError("invalid-path", "笔记资源路径越界");
    }
    let current = root;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        const stat = await fse.lstat(current);
        if (stat.isSymbolicLink()) throw new NoteAssetsError("invalid-path", "笔记资源不能经过符号链接");
      } catch (error) {
        if (isMissingError(error)) return;
        throw error;
      }
    }
  }

  private async writeAtomic(filePath: string, contents: Buffer): Promise<void> {
    const directory = path.dirname(filePath);
    await fse.ensureDir(directory);
    const temporaryPath = path.join(directory, `.note-asset-tmp-${randomUUID()}`);
    try {
      await fse.writeFile(temporaryPath, contents, { flag: "wx" });
      await atomicRename(temporaryPath, filePath);
    } finally {
      await fse.remove(temporaryPath).catch(() => undefined);
    }
  }
}

export function collectMarkdownImageReferences(markdown: string): Array<{ kind: "external" } | { kind: "relative"; path: string }> {
  // Both inline images (`![alt](url)`) and reference images (`![alt][id]`) must
  // start with `![`; skip the mdast parse for image-less notes.
  if (!markdown.includes("![")) return [];
  const tree: unknown = unified().use(remarkParse).parse(markdown);
  const definitions = new Map<string, string>();
  const collectDefinitions = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.type === "definition" && typeof node.identifier === "string" && typeof node.url === "string") {
      const identifier = normalizeReferenceIdentifier(node.identifier);
      if (!definitions.has(identifier)) definitions.set(identifier, node.url);
    }
    if (Array.isArray(node.children)) node.children.forEach(collectDefinitions);
  };
  collectDefinitions(tree);

  const references: Array<{ kind: "external" } | { kind: "relative"; path: string }> = [];
  const collectImages = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.type === "image" && typeof node.url === "string") {
      const reference = parseImageUrl(node.url);
      if (reference) references.push(reference);
    } else if (node.type === "imageReference" && typeof node.identifier === "string") {
      const url = definitions.get(normalizeReferenceIdentifier(node.identifier));
      if (url !== undefined) {
        const reference = parseImageUrl(url);
        if (reference) references.push(reference);
      }
    }
    if (Array.isArray(node.children)) node.children.forEach(collectImages);
  };
  collectImages(tree);
  return references;
}

function normalizeReferenceIdentifier(identifier: string): string {
  return identifier.trim().replace(/\s+/g, " ").toLowerCase();
}

function parseImageUrl(url: string): { kind: "external" } | { kind: "relative"; path: string } | null {
  if (/^https?:\/\//i.test(url) || url.startsWith("//")) return { kind: "external" };
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) throw new NoteAssetsError("invalid-path", "不支持此图片 URL 协议");
  const pathPart = url.split(/[?#]/, 1)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch (error) {
    throw new NoteAssetsError("invalid-path", "图片 URL 编码无效", { cause: error });
  }
  if (decoded.includes("\\") || decoded.includes("\0") || decoded.startsWith("/") || /^[a-z]:/i.test(decoded)) {
    throw new NoteAssetsError("invalid-path", "图片 URL 必须是笔记目录内的相对路径");
  }
  const trimmed = decoded.startsWith("./") ? decoded.slice(2) : decoded;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new NoteAssetsError("invalid-path", "图片 URL 包含非法目录片段");
  }
  const normalized = `./${segments.join("/")}`;
  if (!NoteAssetPathSchema.safeParse(normalized).success) throw new NoteAssetsError("invalid-path", "图片 URL 超过允许范围");
  return { kind: "relative", path: normalized };
}

function detectImageType(bytes: Buffer): ChatImageMediaType {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 6 && (bytes.toString("ascii", 0, 6) === "GIF87a" || bytes.toString("ascii", 0, 6) === "GIF89a")) return "image/gif";
  throw new NoteAssetsError("unsupported", "图片内容不是受支持的 PNG、JPEG、WebP 或 GIF");
}

function decodeBase64(value: string): Buffer {
  if (value.length === 0 || value.length % 4 !== 0) {
    throw new NoteAssetsError("unsupported", "\u56fe\u7247 base64 \u7f16\u7801\u65e0\u6548");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new NoteAssetsError("unsupported", "\u56fe\u7247 base64 \u7f16\u7801\u65e0\u6548");
  }
  return bytes;
}

function managedAssetPath(sha256: string, mediaType: ChatImageMediaType): string {
  const extension: Record<ChatImageMediaType, string> = {
    "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  };
  return `./assets/${sha256}.${extension[mediaType]}`;
}

function mediaTypeFromPath(assetPath: string): ChatImageMediaType {
  const extension = path.posix.extname(assetPath).toLowerCase();
  if (extension === ".png") return "image/png";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  if (extension === ".gif") return "image/gif";
  throw new NoteAssetsError("unsupported", "缺失图片的扩展名无法识别");
}

function isManagedAssetPath(assetPath: string): boolean {
  return /^\.\/assets\/[a-f0-9]{64}\.(?:png|jpe?g|webp|gif)$/.test(assetPath);
}

// Shared helpers for note-package and other controlled copy paths. These keep
// image sniffing, managed names and digests identical across all callers.
export function noteImageMediaType(bytes: Buffer): ChatImageMediaType {
  return detectImageType(bytes);
}

export function noteMediaTypeFromPath(assetPath: string): ChatImageMediaType {
  return mediaTypeFromPath(assetPath);
}

export function noteManagedAssetPath(sha256: string, mediaType: ChatImageMediaType): string {
  return managedAssetPath(sha256, mediaType);
}

export function isManagedNoteAssetPath(assetPath: string): boolean {
  return isManagedAssetPath(assetPath);
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stageResult(record: StageRecord): NoteImageStageResult {
  return { uploadId: record.uploadId, path: record.path, sha256: record.sha256, byteLength: record.byteLength };
}

function deduplicateAssets<T extends { asset: NoteAsset }>(items: T[]): T[] {
  const byPath = new Map<string, T>();
  for (const item of items) byPath.set(item.asset.path, item);
  return [...byPath.values()].sort((left, right) => left.asset.path.localeCompare(right.asset.path));
}

function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sameTarget(left: NoteTarget, right: NoteTarget): boolean {
  return left.userId === right.userId && left.mapId === right.mapId && left.nodeId === right.nodeId && left.noteUid === right.noteUid;
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
