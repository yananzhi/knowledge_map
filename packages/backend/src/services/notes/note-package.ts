import fse from "fs-extra";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import {
  CHAT_IMAGE_MAX_BYTES,
  NoteAssetPathSchema,
  type ChatImageMediaType,
  type NoteAsset,
} from "@knowledge-world/shared";
import { atomicRename } from "../concurrency/atomic-rename.js";
import {
  collectMarkdownImageReferences,
  isManagedNoteAssetPath,
  noteImageMediaType,
  noteManagedAssetPath,
  noteMediaTypeFromPath,
  sha256Hex,
  NoteAssetsError,
} from "./note-assets.js";

/** Single-entry ceiling shared with the ZIP limits and note image policy. */
export const NOTE_MARKDOWN_MAX_BYTES = 20 * 1024 * 1024;
const MISSING_SHA256 = "0".repeat(64);

export type NotePackageErrorKind =
  | "missing-body"
  | "unreadable-body"
  | "body-too-large"
  | "invalid-utf8"
  | "invalid-path"
  | "asset-too-large"
  | "unsupported-asset"
  | "corrupt-asset"
  | "package-mismatch";

export class NotePackageError extends Error {
  constructor(
    readonly kind: NotePackageErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "NotePackageError";
  }
}

export interface NotePackageAsset {
  readonly asset: NoteAsset;
  readonly bytes: Buffer | null;
}

export interface NotePackage {
  readonly markdown: string;
  readonly markdownSha256: string;
  readonly markdownBytes: number;
  readonly assets: readonly NotePackageAsset[];
  readonly missingAssetCount: number;
  readonly externalImageCount: number;
}

export interface NotePackageOptions {
  readonly maxMarkdownBytes?: number;
  readonly isAllowedAssetPath?: (assetPath: string) => boolean;
}

function isMissingFsError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  const code = error.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function validateRelativePath(assetPath: string): string {
  const parsed = NoteAssetPathSchema.safeParse(assetPath);
  if (!parsed.success) {
    throw new NotePackageError("invalid-path", `笔记资源路径无效：${assetPath}`);
  }
  return parsed.data;
}

function resolveContainedPath(rootDir: string, relativePath: string): string {
  const validated = validateRelativePath(relativePath);
  const segments = validated.startsWith("./") ? validated.slice(2).split("/") : validated.split("/");
  const resolved = path.resolve(rootDir, ...segments);
  const relative = path.relative(rootDir, resolved);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new NotePackageError("invalid-path", `笔记资源路径越界：${relativePath}`);
  }
  return resolved;
}

async function rejectSymlinkComponents(rootDir: string, filePath: string): Promise<void> {
  const relative = path.relative(rootDir, filePath);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new NotePackageError("invalid-path", "笔记资源路径越界");
  }
  let current = rootDir;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await fse.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new NotePackageError("invalid-path", "笔记资源路径不能经过符号链接");
      }
    } catch (error) {
      if (isMissingFsError(error)) return;
      throw error;
    }
  }
}

function decodeMarkdown(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    throw new NotePackageError("invalid-utf8", "笔记正文不是合法 UTF-8", { cause: error });
  }
}

function collectReferences(markdown: string): ReturnType<typeof collectMarkdownImageReferences> {
  try {
    return collectMarkdownImageReferences(markdown);
  } catch (error) {
    if (error instanceof NoteAssetsError) {
      throw new NotePackageError("invalid-path", error.message, { cause: error });
    }
    throw error;
  }
}

async function readBodyBytes(rootDir: string, maxMarkdownBytes: number): Promise<Buffer> {
  const bodyPath = resolveContainedPath(rootDir, "note.md");
  await rejectSymlinkComponents(rootDir, bodyPath);
  let bytes: Buffer;
  try {
    bytes = await fse.readFile(bodyPath);
  } catch (error) {
    if (isMissingFsError(error)) {
      throw new NotePackageError("missing-body", "笔记正文 note.md 缺失", { cause: error });
    }
    throw new NotePackageError("unreadable-body", "笔记正文 note.md 无法读取", { cause: error });
  }
  if (bytes.byteLength > maxMarkdownBytes) {
    throw new NotePackageError("body-too-large", "笔记正文超过单文件大小上限");
  }
  return bytes;
}

async function collectAsset(rootDir: string, assetPath: string): Promise<NotePackageAsset> {
  const filePath = resolveContainedPath(rootDir, assetPath);
  await rejectSymlinkComponents(rootDir, filePath);
  let bytes: Buffer | null = null;
  try {
    bytes = await fse.readFile(filePath);
  } catch (error) {
    if (!isMissingFsError(error)) {
      throw new NotePackageError("corrupt-asset", `笔记图片无法读取：${assetPath}`, { cause: error });
    }
  }
  if (bytes === null) {
    let mediaType: ChatImageMediaType;
    try {
      mediaType = noteMediaTypeFromPath(assetPath);
    } catch (error) {
      throw new NotePackageError("unsupported-asset", `缺失图片类型无法识别：${assetPath}`, { cause: error });
    }
    return {
      asset: { path: assetPath, sha256: MISSING_SHA256, mediaType, byteLength: 0, missing: true },
      bytes: null,
    };
  }
  if (bytes.byteLength === 0 || bytes.byteLength > CHAT_IMAGE_MAX_BYTES) {
    throw new NotePackageError("asset-too-large", `笔记图片大小无效：${assetPath}`);
  }
  let mediaType: ChatImageMediaType;
  try {
    mediaType = noteImageMediaType(bytes);
  } catch (error) {
    throw new NotePackageError("unsupported-asset", `笔记图片格式不受支持：${assetPath}`, { cause: error });
  }
  const sha256 = sha256Hex(bytes);
  if (isManagedNoteAssetPath(assetPath) && assetPath !== noteManagedAssetPath(sha256, mediaType)) {
    throw new NotePackageError("corrupt-asset", `受管图片路径与真实摘要不一致：${assetPath}`);
  }
  return {
    asset: { path: assetPath, sha256, mediaType, byteLength: bytes.byteLength, missing: false },
    bytes,
  };
}

/**
 * Collect one note's Markdown and every referenced image. Local image files
 * are verified with the same size, media-type, digest and managed-path rules
 * as NoteAssets; a genuinely missing local reference is recorded as missing.
 */
export async function collectNotePackage(
  nodeDir: string,
  options: NotePackageOptions = {},
): Promise<NotePackage> {
  const rootDir = await fse.realpath(nodeDir).catch((error: unknown) => {
    if (isMissingFsError(error)) {
      throw new NotePackageError("missing-body", "笔记节点目录不存在", { cause: error });
    }
    throw new NotePackageError("unreadable-body", "笔记节点目录无法读取", { cause: error });
  });
  const maxMarkdownBytes = options.maxMarkdownBytes ?? NOTE_MARKDOWN_MAX_BYTES;
  const bodyBytes = await readBodyBytes(rootDir, maxMarkdownBytes);
  const markdown = decodeMarkdown(bodyBytes);

  const references = collectReferences(markdown);
  let externalImageCount = 0;
  const assetsByPath = new Map<string, NotePackageAsset>();
  for (const reference of references) {
    if (reference.kind === "external") {
      externalImageCount += 1;
      continue;
    }
    const assetPath = validateRelativePath(reference.path);
    if (assetsByPath.has(assetPath)) continue;
    assetsByPath.set(assetPath, await collectAsset(rootDir, assetPath));
  }
  const assets = [...assetsByPath.values()];
  return {
    markdown,
    markdownSha256: sha256Hex(bodyBytes),
    markdownBytes: bodyBytes.byteLength,
    assets,
    missingAssetCount: assets.filter((entry) => entry.asset.missing).length,
    externalImageCount,
  };
}

/** Stable content digest used by previews and undo comparisons. */
export function computeNotePackageDigest(notePackage: NotePackage): string {
  return sha256Hex(JSON.stringify({
    markdown: notePackage.markdownSha256,
    assets: notePackage.assets.map(({ asset }) => [
      asset.path,
      asset.missing ? "missing" : asset.sha256,
      asset.byteLength,
      asset.mediaType,
    ]),
    external: notePackage.externalImageCount,
  }));
}

async function writeAtomic(rootDir: string, relativePath: string, contents: Buffer): Promise<void> {
  const destination = resolveContainedPath(rootDir, relativePath);
  await rejectSymlinkComponents(rootDir, destination);
  const directory = path.dirname(destination);
  await fse.ensureDir(directory);
  await rejectSymlinkComponents(rootDir, destination);
  const temporaryPath = path.join(directory, `.kw-note-package-tmp-${randomUUID()}`);
  try {
    await fse.writeFile(temporaryPath, contents, { flag: "wx" });
    await rejectSymlinkComponents(rootDir, temporaryPath);
    await atomicRename(temporaryPath, destination);
  } finally {
    await fse.remove(temporaryPath).catch(() => undefined);
  }
}

export interface ValidatedNotePackage {
  readonly bodyBytes: Buffer;
  readonly assetsToWrite: readonly { readonly path: string; readonly bytes: Buffer }[];
}

/**
 * Verify a package's Markdown bytes, references, image bytes/digests and
 * manifest consistency without touching the filesystem.
 */
export function validateNotePackage(
  notePackage: NotePackage,
  options: NotePackageOptions = {},
): ValidatedNotePackage {
  const maxMarkdownBytes = options.maxMarkdownBytes ?? NOTE_MARKDOWN_MAX_BYTES;
  const bodyBytes = Buffer.from(notePackage.markdown, "utf8");
  if (
    bodyBytes.byteLength !== notePackage.markdownBytes
    || sha256Hex(bodyBytes) !== notePackage.markdownSha256
    || bodyBytes.byteLength > maxMarkdownBytes
  ) {
    throw new NotePackageError("package-mismatch", "笔记正文摘要或大小与包清单不一致");
  }

  const references = new Set<string>();
  for (const reference of collectReferences(notePackage.markdown)) {
    if (reference.kind === "relative") references.add(validateRelativePath(reference.path));
  }
  const seen = new Set<string>();
  const assetsToWrite: Array<{ path: string; bytes: Buffer }> = [];
  for (const entry of notePackage.assets) {
    const assetPath = validateRelativePath(entry.asset.path);
    if (seen.has(assetPath)) {
      throw new NotePackageError("package-mismatch", `笔记图片条目重复：${assetPath}`);
    }
    seen.add(assetPath);
    if (!references.has(assetPath)) {
      throw new NotePackageError("package-mismatch", `笔记图片条目未被正文引用：${assetPath}`);
    }
    if (options.isAllowedAssetPath && !options.isAllowedAssetPath(assetPath)) {
      throw new NotePackageError("package-mismatch", `笔记图片路径不在允许的包目录内：${assetPath}`);
    }
    if (entry.asset.missing) {
      if (entry.bytes !== null || entry.asset.byteLength !== 0 || entry.asset.sha256 !== MISSING_SHA256) {
        throw new NotePackageError("package-mismatch", `缺失图片条目形状不一致：${assetPath}`);
      }
      continue;
    }
    if (entry.bytes === null || entry.bytes.byteLength === 0 || entry.bytes.byteLength > CHAT_IMAGE_MAX_BYTES) {
      throw new NotePackageError("package-mismatch", `笔记图片字节缺失或大小无效：${assetPath}`);
    }
    if (
      entry.bytes.byteLength !== entry.asset.byteLength
      || sha256Hex(entry.bytes) !== entry.asset.sha256
    ) {
      throw new NotePackageError("package-mismatch", `笔记图片摘要与包清单不一致：${assetPath}`);
    }
    let mediaType: ChatImageMediaType;
    try {
      mediaType = noteImageMediaType(entry.bytes);
    } catch (error) {
      throw new NotePackageError("package-mismatch", `笔记图片格式不受支持：${assetPath}`, { cause: error });
    }
    if (mediaType !== entry.asset.mediaType) {
      throw new NotePackageError("package-mismatch", `笔记图片格式与包清单不一致：${assetPath}`);
    }
    if (isManagedNoteAssetPath(assetPath) && assetPath !== noteManagedAssetPath(entry.asset.sha256, mediaType)) {
      throw new NotePackageError("package-mismatch", `受管图片路径与包清单摘要不一致：${assetPath}`);
    }
    assetsToWrite.push({ path: assetPath, bytes: entry.bytes });
  }
  for (const reference of references) {
    if (!seen.has(reference)) {
      throw new NotePackageError("package-mismatch", `笔记正文引用了未列入清单的图片：${reference}`);
    }
  }
  return { bodyBytes, assetsToWrite };
}

/**
 * Write a previously collected/parsed note package into an empty staging node
 * directory. The package is re-verified before any file is written so a
 * tampered manifest cannot publish bytes that disagree with their digest.
 */
export async function writeNotePackageToDirectory(
  notePackage: NotePackage,
  destinationNodeDir: string,
  options: NotePackageOptions = {},
): Promise<void> {
  const { bodyBytes, assetsToWrite } = validateNotePackage(notePackage, options);
  await fse.ensureDir(destinationNodeDir);
  const rootDir = await fse.realpath(destinationNodeDir);
  for (const entry of assetsToWrite) {
    resolveContainedPath(rootDir, entry.path);
    await writeAtomic(rootDir, entry.path, entry.bytes);
  }
  await writeAtomic(rootDir, "note.md", bodyBytes);
}
