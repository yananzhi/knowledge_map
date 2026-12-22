import fse from "fs-extra";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import archiver from "archiver";
import AdmZip from "adm-zip";
import { Writable } from "node:stream";
import {
  type ImportPreview,
  type ForkResult,
  type PlanImportPreview,
  type PlanForkResult,
  type PlanPackageKind,
  type ShareZipManifest,
  type ShareNoteEntry,
  type ShareExportPreview,
  type KnowledgeNode,
  type LearningPlan,
  type LinkExportMode,
  isLinkNode,
  CURRENT_DATA_VERSION,
  KnowledgeNodeSchema,
  LearningPlanSchema,
  CURRENT_PLAN_VERSION,
  type MapRoot,
  ID_SUFFIX_LIMIT,
} from "@knowledge-world/shared";
import { upgradeManifest, CURRENT_FORMAT_VERSION } from "./share-migrators.js";
import { upgradeNodeDataToCurrent } from "./data-migrators.js";
import { logWarn } from "./logger.js";
import { LearningPlanService, findInProgressGoalMatch } from "./learning-plan-service.js";
import { buildContainerOrder, collectPlanLinks } from "./share/plan-links.js";
import { containerLabel, deriveContainerId, rewritePlanLinks } from "./share/plan-import.js";
import type { MapService, ForkImportEntryPlan, ForkImportPlan } from "./map-service.js";
import { isDomainConcurrencyEnabled } from "./concurrency/mode.js";

import { sanitizeId, NODE_ID_RE } from "./node-id-utils.js";
import { remapHtmlUrls, remapExtraJsonIds } from "./share/remap.js";
import {
  remapExplicitPageNodeId,
  remapNotePackageLinks,
  scanMarkdownNodeLinks,
} from "./share/note-links.js";
import { scanHtmlNodeIds } from "./map-structure/references.js";
import { backfillPrimaryHtmlFileForNode } from "./map/primary-backfill.js";
import {
  NOTE_MARKDOWN_MAX_BYTES,
  NotePackageError,
  collectNotePackage,
  validateNotePackage,
  writeNotePackageToDirectory,
  type NotePackage,
  type NotePackageAsset,
} from "./notes/note-package.js";
import {
  collectMarkdownImageReferences,
  noteImageMediaType,
  noteMediaTypeFromPath,
  sha256Hex,
} from "./notes/note-assets.js";

// Re-export for backward compatibility (share-service.test.ts imports remapHtmlUrls).
export { remapHtmlUrls } from "./share/remap.js";

/** MapService surface used by ShareService (kept minimal / structural). */
export interface ShareMapService {
  /**
   * 用户数据根目录。缺省计划读取器用它拼 `learning-plan.json` 路径
   * （`LearningPlanService` 构造里读 `mapService.dataDir`）——若替身漏了它会运行期 `path.join(undefined)` 炸，
   * 故显式写进端口，而非藏在 `as unknown as MapService` 断言后面。
   */
  readonly dataDir: string;
  readFullMap(userId: string): Promise<{
    id: string;
    label: string;
    children: Array<{ id: string; label: string; ref: string }>;
    nodes: Record<string, KnowledgeNode & { has_html: boolean; html_file?: string; html_files: string[] }>;
  }>;
  readMap(userId: string): Promise<MapRoot>;
  writeMap(userId: string, data: MapRoot): Promise<void>;
  readNode(userId: string, nodeId: string): Promise<KnowledgeNode>;
  writeNode(userId: string, node: KnowledgeNode): Promise<void>;
  /** Optional trusted importer path used to create validated note nodes. */
  writeNodeForImport?(userId: string, node: KnowledgeNode): Promise<void>;
  /** 批量写页面文件并显式登记 html_files（导入是有意新增页面 ⇒ 传 allowBindingChange）。 */
  addHtmlFiles(
    userId: string,
    nodeId: string,
    files: ReadonlyArray<{ filename: string; content: string | Buffer }>,
    opts?: { allowBindingChange?: boolean },
  ): Promise<void>;
  nodeDir(userId: string, nodeId: string): string;
  withWriteLock<T>(userId: string, fn: () => Promise<T>): Promise<T>;
  applyForkImport?(userId: string, plan: ForkImportPlan): Promise<void>;
  bumpRevision(userId: string): void;
  /** V15：记录目标缺失的软链接（导入 C 情形置灰）。 */
  recordOrphanLink(userId: string, linkId: string, targetId: string): Promise<void>;
  /** V15：目标出现后清理其 link orphan 记录。 */
  clearResolvedLinkOrphansFor(userId: string, newIds: Set<string>): Promise<void>;
}

/** Extra JSON data files per node that must survive export/import alongside .html files. */
const EXTRA_NODE_JSON_FILES = ["wrongbook.json", "quiz-evaluation.json"] as const;
type ExtraNodeJsonFile = (typeof EXTRA_NODE_JSON_FILES)[number];

function resetNodeGuidanceJson(rawNodeJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawNodeJson);
  } catch {
    throw new Error("share-service: cannot export node.json with invalid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("share-service: cannot export node.json with invalid shape");
  }
  const node = parsed as Record<string, unknown>;
  if (node.guidance === null) return rawNodeJson;
  return JSON.stringify({ ...node, guidance: null }, null, 2);
}

/**
 * ZIP 解压上限（与 `page-import-routes.ts` 的 20MB 单文件 cap 对标）：
 * bodyLimit 只卡压缩后 50MB，解压膨胀无上限即 zip bomb 面敞开。
 */
export const ZIP_LIMITS = {
  /** 单个条目解压后上限 */
  maxSingleFileBytes: 20 * 1024 * 1024,
  /** 全包解压后总量上限 */
  maxTotalBytes: 100 * 1024 * 1024,
  /** 条目数上限 */
  maxEntries: 2000,
} as const;

/** 计划导出降级说明：选了含页面包，但过滤后没有任何页面可导。 */
export const PLAN_EXPORT_DOWNGRADE_NOTE = "downgraded-no-links";

/** ShareService 需要的学习计划面（结构化端口，便于单测注入替身）。 */
export interface ShareLearningPlanService {
  getPlan(userId: string, planId: string): Promise<LearningPlan | null>;
  /** 预览要按去重谓词预判是否改名 ⇒ 需要看到全量计划（含已完成/已放弃） */
  readAllPlans(userId: string): Promise<LearningPlan[]>;
  /** 阶段二：把改写后的计划插入计划服务（内部有自己的 per-user 串行队列） */
  importPlan(
    userId: string,
    plan: LearningPlan,
  ): Promise<{ id: string; action: "inserted" | "renamed-new"; goal: string }>;
}

export interface ShareServiceOptions {
  /** 学习计划读取器；缺省用真实 LearningPlanService。 */
  learningPlanService?: ShareLearningPlanService;
  /** 时钟注入（manifest.exported_at 可重复）；缺省真实当前时间。 */
  nowFn?: () => string;
}

/** 计划导出结果：包体 + 统计 + 降级说明（路由据此设置响应头与日志）。 */
export interface PlanExportResult {
  buffer: Buffer;
  /** 链向已删/不存在节点、被过滤掉的链接数 */
  deadLinks: number;
  /** 请求了含页面包但无页面可导 ⇒ 已自动降级为纯计划包 */
  downgraded: boolean;
  /** 降级原因（仅 downgraded 为 true 时有值） */
  note?: string;
  /** 实际进入包的页面数（纯计划包与降级包恒为 0） */
  pageCount: number;
}

/** One node's worth of parsed export/import data, in-memory. */
interface ParsedNodeEntry {
  /** Structural node.json content (no mastery fields). */
  node: KnowledgeNode;
  /** Relative filename → UTF-8 content, for each top-level .html in the node dir. */
  htmlFiles: Map<string, string>;
  /** Relative filename → raw JSON string, for extra data files (wrongbook.json, quiz-evaluation.json). */
  extraJsonFiles: Map<string, string>;
  /** Validated note body + packaged images (present for real note nodes). */
  note?: ParsedNoteEntry;
}

interface ParsedNoteEntry {
  readonly manifest: ShareNoteEntry;
  readonly notePackage: NotePackage;
  /** Byte-bearing assets from the ZIP, for writeNotePackageToDirectory. */
  readonly assets: ReadonlyMap<string, Buffer>;
}

interface ExportedNoteFiles {
  readonly manifest: ShareNoteEntry;
  readonly markdown: string;
  readonly assets: readonly { readonly path: string; readonly bytes: Buffer }[];
}

interface ResolvedExportEntry {
  readonly nodeId: string;
  readonly nodeJson: string;
  readonly htmlFiles: readonly { readonly filename: string; readonly content: string }[];
  readonly extraJsonFiles: readonly { readonly filename: string; readonly content: string }[];
  readonly noteFiles?: ExportedNoteFiles;
}

const SHARE_NOTE_ASSET_PATH = /^\.\/assets\/[^/]+$/;

function isRealNoteRecord(record: Record<string, unknown> | null): record is Record<string, unknown> {
  return record !== null && record.node_type === "page:note" && !isLinkNode(record as { link_target?: string | null });
}

function exportedNoteFiles(nodeId: string, notePackage: NotePackage): ExportedNoteFiles {
  try {
    validateNotePackage(notePackage, {
      isAllowedAssetPath: (assetPath) => SHARE_NOTE_ASSET_PATH.test(assetPath),
    });
  } catch (error) {
    throw new Error(
      `笔记导出失败：${nodeId}（${error instanceof NotePackageError ? error.message : String(error)}）`,
    );
  }
  const assets: Array<{ path: string; bytes: Buffer }> = [];
  const manifestAssets: ShareNoteEntry["assets"] = [];
  for (const entry of notePackage.assets) {
    if (entry.asset.missing) continue;
    if (!entry.bytes) throw new Error(`笔记导出失败：${nodeId} 的图片 ${entry.asset.path} 缺少字节`);
    assets.push({ path: entry.asset.path, bytes: entry.bytes });
    manifestAssets.push({
      path: entry.asset.path,
      byte_length: entry.asset.byteLength,
      sha256: entry.asset.sha256,
    });
  }
  return {
    manifest: {
      node_id: nodeId,
      markdown_sha256: notePackage.markdownSha256,
      markdown_bytes: notePackage.markdownBytes,
      assets: manifestAssets,
      missing_asset_count: notePackage.missingAssetCount,
      external_image_count: notePackage.externalImageCount,
    },
    markdown: notePackage.markdown,
    assets,
  };
}

function digestJsonValue(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Binary(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Stable content digest independent of ZIP compression/timestamps. */
function computeExportContentDigest(
  manifest: ShareZipManifest,
  entries: readonly ResolvedExportEntry[],
  extraFiles: Readonly<Record<string, string>> = {},
): string {
  const stableManifest: Record<string, unknown> = { ...manifest };
  delete stableManifest.exported_at;
  const nodes = [...entries]
    .sort((left, right) => left.nodeId.localeCompare(right.nodeId))
    .map((entry) => ({
      node_id: entry.nodeId,
      node_json_sha256: sha256Text(entry.nodeJson),
      html: entry.htmlFiles
        .map((file) => ({ name: file.filename, sha256: sha256Text(file.content) }))
        .sort((left, right) => left.name.localeCompare(right.name)),
      note: entry.noteFiles
        ? {
            manifest: entry.noteFiles.manifest,
            markdown_sha256: sha256Text(entry.noteFiles.markdown),
            assets: entry.noteFiles.assets
              .map((asset) => ({ path: asset.path, sha256: sha256Binary(asset.bytes) }))
              .sort((left, right) => left.path.localeCompare(right.path)),
          }
        : null,
    }));
  const extra = Object.entries(extraFiles)
    .map(([name, content]) => ({ name, sha256: sha256Text(content) }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return digestJsonValue({ manifest: stableManifest, nodes, extra });
}

function measureExportContents(
  manifest: ShareZipManifest,
  entries: readonly ResolvedExportEntry[],
  extraFiles: Readonly<Record<string, string>>,
): { entryCount: number; totalBytes: number; maxSingleBytes: number } {
  const sizes: number[] = [Buffer.byteLength(JSON.stringify(manifest, null, 2), "utf8")];
  for (const content of Object.values(extraFiles)) sizes.push(Buffer.byteLength(content, "utf8"));
  for (const entry of entries) {
    sizes.push(Buffer.byteLength(entry.nodeJson, "utf8"));
    for (const file of entry.htmlFiles) sizes.push(Buffer.byteLength(file.content, "utf8"));
    if (entry.noteFiles) {
      sizes.push(Buffer.byteLength(entry.noteFiles.markdown, "utf8"));
      for (const asset of entry.noteFiles.assets) sizes.push(asset.bytes.byteLength);
    }
  }
  return {
    entryCount: sizes.length,
    totalBytes: sizes.reduce((sum, size) => sum + size, 0),
    maxSingleBytes: sizes.reduce((max, size) => Math.max(max, size), 0),
  };
}

function ensureExportFitsImportLimits(
  manifest: ShareZipManifest,
  entries: readonly ResolvedExportEntry[],
  extraFiles: Readonly<Record<string, string>>,
): { entryCount: number; totalBytes: number } {
  const measured = measureExportContents(manifest, entries, extraFiles);
  if (measured.entryCount > ZIP_LIMITS.maxEntries) {
    throw new Error(`导出包条目过多（${measured.entryCount} > ${ZIP_LIMITS.maxEntries}），请拆分后导出`);
  }
  if (measured.maxSingleBytes > ZIP_LIMITS.maxSingleFileBytes) {
    throw new Error(
      `导出包存在超过 ${ZIP_LIMITS.maxSingleFileBytes} 字节的条目，当前版本无法重新导入，请拆分后导出`,
    );
  }
  if (measured.totalBytes > ZIP_LIMITS.maxTotalBytes) {
    throw new Error(
      `导出内容过大（${measured.totalBytes} > ${ZIP_LIMITS.maxTotalBytes} 字节），请拆分后导出`,
    );
  }
  return { entryCount: measured.entryCount, totalBytes: measured.totalBytes };
}

function summarizeExportPackage(
  manifest: ShareZipManifest,
  entries: readonly ResolvedExportEntry[],
  extraFiles: Readonly<Record<string, string>>,
  materializedIds: readonly string[],
  skeletonIds: readonly string[],
): ShareExportPreview {
  const measured = ensureExportFitsImportLimits(manifest, entries, extraFiles);
  let htmlCount = 0;
  let noteAssetCount = 0;
  let missingNoteAssets = 0;
  let externalNoteImages = 0;
  let linkCount = 0;
  for (const entry of entries) {
    htmlCount += entry.htmlFiles.length;
    if (entry.noteFiles) {
      noteAssetCount += entry.noteFiles.manifest.assets.length;
      missingNoteAssets += entry.noteFiles.manifest.missing_asset_count;
      externalNoteImages += entry.noteFiles.manifest.external_image_count;
    }
    try {
      const parsedNode: unknown = JSON.parse(entry.nodeJson);
      if (
        parsedNode !== null
        && typeof parsedNode === "object"
        && !Array.isArray(parsedNode)
        && isLinkNode(parsedNode as { link_target?: string | null })
      ) {
        linkCount += 1;
      }
    } catch {
      // Invalid node.json is reported by import; preview counts it as a node.
    }
  }
  return {
    root_id: manifest.root_id,
    ...(manifest.root_ids ? { root_ids: manifest.root_ids } : {}),
    link_mode: manifest.link_mode ?? "keep",
    package_digest: computeExportContentDigest(manifest, entries, extraFiles),
    node_count: entries.length,
    html_count: htmlCount,
    note_count: entries.filter((entry) => entry.noteFiles !== undefined).length,
    note_asset_count: noteAssetCount,
    missing_note_assets: missingNoteAssets,
    external_note_images: externalNoteImages,
    link_count: linkCount,
    materialized_count: materializedIds.length,
    skeleton_count: skeletonIds.length,
    entry_count: measured.entryCount,
    total_bytes: measured.totalBytes,
  };
}

/** A fully parsed share package, ready for preview or import. */
export interface ParsedSharePackage {
  manifest: ShareZipManifest;
  nodes: Map<string, ParsedNodeEntry>;
}

interface PackageF06Analysis {
  readonly personalFiles: number;
  readonly personalEntries: number;
  /** 包内引用到包外节点的 id（去重排序）。 */
  readonly externalRefs: string[];
}

/**
 * F06：统计旧包里的个人学习记录与包外引用。
 * 个人记录只用于预览提示；导入时一律忽略，不落目标图。
 */
function analyzePackageForF06(pkg: ParsedSharePackage): PackageF06Analysis {
  const packageIds = new Set(pkg.nodes.keys());
  // 包根在导入时会被改挂到目标父节点，它的源 parent 不算“断开引用”。
  const rootIds = new Set<string>([pkg.manifest.root_id, ...(pkg.manifest.root_ids ?? [])]);
  const external = new Set<string>();
  let personalFiles = 0;
  let personalEntries = 0;

  for (const entry of pkg.nodes.values()) {
    const node = entry.node;
    if (
      typeof node.parent === "string" &&
      node.parent.length > 0 &&
      !packageIds.has(node.parent) &&
      !rootIds.has(node.id)
    ) {
      external.add(node.parent);
    }
    for (const childId of node.children) {
      if (!packageIds.has(childId)) external.add(childId);
    }
    for (const relation of node.relations) {
      if (!packageIds.has(relation)) external.add(relation);
    }
    if (
      typeof node.link_target === "string" &&
      node.link_target.length > 0 &&
      !packageIds.has(node.link_target)
    ) {
      external.add(node.link_target);
    }
    for (const html of entry.htmlFiles.values()) {
      for (const targetId of scanHtmlNodeIds(html)) {
        if (!packageIds.has(targetId)) external.add(targetId);
      }
    }
    if (entry.note) {
      for (const targetId of scanMarkdownNodeLinks(entry.note.notePackage.markdown, packageIds).targetIds) {
        if (!packageIds.has(targetId)) external.add(targetId);
      }
    }
    for (const [filename, raw] of entry.extraJsonFiles) {
      if (filename !== "wrongbook.json" && filename !== "quiz-evaluation.json") continue;
      personalFiles++;
      if (filename === "wrongbook.json") {
        try {
          const parsed = JSON.parse(raw) as { entries?: unknown };
          personalEntries += Array.isArray(parsed.entries) ? parsed.entries.length : 1;
        } catch {
          personalEntries += 1;
        }
      } else {
        personalEntries += 1;
      }
    }
  }

  return { personalFiles, personalEntries, externalRefs: [...external].sort() };
}

/** A parsed learning-plan package: plan.json + (可选的) 计划内页面。 */
export interface ParsedPlanPackage {
  manifest: ShareZipManifest;
  plan: LearningPlan;
  nodes: Map<string, ParsedNodeEntry>;
}

/** ZIP 里逐 entry 解出来的原始内容（未做任何校验），两个 parse 入口共用。 */
interface RawZipEntries {
  manifestRaw: unknown;
  /** 顶层 `plan.json`（计划包才有） */
  planJsonRaw: Buffer | undefined;
  nodeJsonFiles: Map<string, Buffer>;
  htmlFiles: Map<string, Map<string, string>>;
  extraJsonFiles: Map<string, Map<string, string>>;
  noteMarkdownFiles: Map<string, Buffer>;
  noteAssetFiles: Map<string, Map<string, Buffer>>;
}

/**
 * 遍历 ZIP 的 entry，按路径归类（设计 §3.4：抽成共用内函数，避免 fork 两份 entry 解析）。
 * 只认 `manifest.json` / `plan.json` / `nodes/{id}/{node.json|*.html|extra json}`；
 * 其余（如 `viz/`、多层目录、任意杂项）一律忽略，不报错（设计 B07「多余目录照收」）。
 */
function readZipEntries(zipBuffer: Buffer): RawZipEntries {
  const zip = new AdmZip(zipBuffer);
  const raw: RawZipEntries = {
    manifestRaw: undefined,
    planJsonRaw: undefined,
    nodeJsonFiles: new Map(),
    htmlFiles: new Map(),
    extraJsonFiles: new Map(),
    noteMarkdownFiles: new Map(),
    noteAssetFiles: new Map(),
  };

  const entries = zip.getEntries();
  if (entries.length > ZIP_LIMITS.maxEntries) {
    throw new Error(
      `导入失败：压缩包条目过多（${entries.length} > ${ZIP_LIMITS.maxEntries}），请拆分后重试`,
    );
  }
  let totalBytes = 0;
  const seenEntryPaths = new Set<string>();
  for (const entry of entries) {
    const rawEntryPath = entry.entryName.replace(/\\/g, "/");
    const entryPath = entry.isDirectory ? rawEntryPath.replace(/\/+$/, "") : rawEntryPath;
    const pathSegments = entryPath.split("/");
    // Reject traversal, dot segments, repeated separators and absolute-ish
    // names before path normalization could hide a duplicate entity.
    if (
      entryPath.length === 0
      || pathSegments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
    ) {
      throw new Error(`导入失败：压缩包含非法路径 ${entry.entryName}`);
    }
    if (entry.isDirectory) continue;
    if (seenEntryPaths.has(entryPath)) {
      throw new Error(`导入失败：压缩包含重复路径 ${entryPath}`);
    }
    seenEntryPaths.add(entryPath);
    const buf = entry.getData();
    totalBytes += buf.length;
    if (buf.length > ZIP_LIMITS.maxSingleFileBytes) {
      throw new Error(
        `导入失败：压缩包条目 ${entry.entryName} 过大（${buf.length} 字节），请拆分后重试`,
      );
    }
    if (totalBytes > ZIP_LIMITS.maxTotalBytes) {
      throw new Error(
        `导入失败：压缩包解压后总量过大（>${ZIP_LIMITS.maxTotalBytes} 字节），请拆分后重试`,
      );
    }

    if (entryPath === "manifest.json") {
      raw.manifestRaw = JSON.parse(buf.toString("utf-8"));
      continue;
    }
    if (entryPath === "plan.json") {
      raw.planJsonRaw = buf;
      continue;
    }
    // Expect: nodes/{nodeId}/node.json  or  nodes/{nodeId}/{filename}.html  or  nodes/{nodeId}/{extra}.json
    const parts = entryPath.split("/").filter(Boolean);
    if (parts.length < 3 || parts[0] !== "nodes") continue;
    const nodeId = parts[1]!;
    const basename = parts.slice(2).join("/");
    if (parts.length === 3 && basename === "note.md") {
      raw.noteMarkdownFiles.set(nodeId, buf);
      continue;
    }
    if (parts[2] === "assets") {
      if (parts.length !== 4) {
        throw new Error(`导入失败：笔记图片路径必须位于单层 assets 目录：${entryPath}`);
      }
      if (!raw.noteAssetFiles.has(nodeId)) raw.noteAssetFiles.set(nodeId, new Map());
      raw.noteAssetFiles.get(nodeId)!.set(`./assets/${parts[3]!}`, buf);
      continue;
    }
    if (basename === "node.json") {
      raw.nodeJsonFiles.set(nodeId, buf);
      continue;
    }
    if (basename.endsWith(".html") && parts.length === 3) {
      if (!raw.htmlFiles.has(nodeId)) raw.htmlFiles.set(nodeId, new Map());
      raw.htmlFiles.get(nodeId)!.set(basename, buf.toString("utf-8"));
    } else if (EXTRA_NODE_JSON_FILES.includes(basename as ExtraNodeJsonFile) && parts.length === 3) {
      if (!raw.extraJsonFiles.has(nodeId)) raw.extraJsonFiles.set(nodeId, new Map());
      raw.extraJsonFiles.get(nodeId)!.set(basename, buf.toString("utf-8"));
    }
  }

  return raw;
}

/** 解析并升级 manifest（版本门已收口进 upgradeManifest：format 与 data 双门同位置，中文提示由路由 classifier 统一转）。 */
function parseManifestOrThrow(raw: RawZipEntries): ShareZipManifest {
  if (raw.manifestRaw === undefined) {
    throw new Error("invalid share package: missing manifest.json");
  }
  return upgradeManifest(raw.manifestRaw);
}

function buildParsedNoteEntry(
  nodeId: string,
  manifest: ShareNoteEntry,
  markdownBuffer: Buffer | undefined,
  rawAssets: ReadonlyMap<string, Buffer> | undefined,
): ParsedNoteEntry {
  if (!markdownBuffer) {
    throw new Error(`无效笔记包：清单声明的笔记 ${nodeId} 缺少 note.md`);
  }
  if (markdownBuffer.byteLength > NOTE_MARKDOWN_MAX_BYTES) {
    throw new Error(`无效笔记包：笔记 ${nodeId} 的 note.md 超过大小上限`);
  }
  let markdown: string;
  try {
    markdown = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(markdownBuffer);
  } catch {
    throw new Error(`无效笔记包：笔记 ${nodeId} 的 note.md 不是合法 UTF-8`);
  }
  if (
    sha256Hex(markdownBuffer) !== manifest.markdown_sha256
    || (manifest.markdown_bytes !== undefined && manifest.markdown_bytes !== markdownBuffer.byteLength)
  ) {
    throw new Error(`无效笔记包：笔记 ${nodeId} 的正文摘要或大小与清单不一致`);
  }

  let references: ReturnType<typeof collectMarkdownImageReferences>;
  try {
    references = collectMarkdownImageReferences(markdown);
  } catch (error) {
    throw new Error(
      `无效笔记包：笔记 ${nodeId} 的图片引用非法（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
  const externalImageCount = references.filter((reference) => reference.kind === "external").length;
  if (externalImageCount !== manifest.external_image_count) {
    throw new Error(`无效笔记包：笔记 ${nodeId} 的外链图片数与清单不一致`);
  }
  const referencedPaths = new Set<string>();
  for (const reference of references) {
    if (reference.kind === "relative") referencedPaths.add(reference.path);
  }

  const assetsByPath = new Map<string, Buffer>();
  for (const asset of manifest.assets) {
    if (assetsByPath.has(asset.path)) {
      throw new Error(`无效笔记包：笔记 ${nodeId} 的图片清单包含重复路径 ${asset.path}`);
    }
    const bytes = rawAssets?.get(asset.path);
    if (!bytes) {
      throw new Error(`无效笔记包：笔记 ${nodeId} 缺少清单声明的图片 ${asset.path}`);
    }
    if (bytes.byteLength !== asset.byte_length || sha256Hex(bytes) !== asset.sha256) {
      throw new Error(`无效笔记包：笔记 ${nodeId} 的图片摘要或字节数与清单不一致 ${asset.path}`);
    }
    assetsByPath.set(asset.path, bytes);
  }
  for (const rawPath of rawAssets?.keys() ?? []) {
    if (!assetsByPath.has(rawPath)) {
      throw new Error(`无效笔记包：笔记 ${nodeId} 含未列入清单的图片 ${rawPath}`);
    }
  }

  const noteAssets: NotePackageAsset[] = [];
  for (const asset of manifest.assets) {
    const bytes = assetsByPath.get(asset.path);
    if (!bytes) continue;
    let mediaType;
    try {
      mediaType = noteImageMediaType(bytes);
    } catch (error) {
      throw new Error(
        `无效笔记包：笔记 ${nodeId} 的图片格式不受支持 ${asset.path}（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
    noteAssets.push({
      asset: {
        path: asset.path,
        sha256: asset.sha256,
        mediaType,
        byteLength: asset.byte_length,
        missing: false,
      },
      bytes,
    });
  }

  const missingPaths = [...referencedPaths].filter((path) => !assetsByPath.has(path));
  if (missingPaths.length !== manifest.missing_asset_count) {
    throw new Error(`无效笔记包：笔记 ${nodeId} 的缺失图片数与清单不一致`);
  }
  for (const path of missingPaths) {
    let mediaType;
    try {
      mediaType = noteMediaTypeFromPath(path);
    } catch (error) {
      throw new Error(
        `无效笔记包：笔记 ${nodeId} 的缺失图片类型无法识别 ${path}（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
    noteAssets.push({
      asset: {
        path,
        sha256: "0".repeat(64),
        mediaType,
        byteLength: 0,
        missing: true,
      },
      bytes: null,
    });
  }

  const notePackage: NotePackage = {
    markdown,
    markdownSha256: manifest.markdown_sha256,
    markdownBytes: markdownBuffer.byteLength,
    assets: noteAssets,
    missingAssetCount: missingPaths.length,
    externalImageCount,
  };
  try {
    validateNotePackage(notePackage, {
      isAllowedAssetPath: (assetPath) => SHARE_NOTE_ASSET_PATH.test(assetPath),
    });
  } catch (error) {
    throw new Error(
      `无效笔记包：笔记 ${nodeId} 的正文与清单不一致（${error instanceof NotePackageError ? error.message : String(error)}）`,
    );
  }
  return { manifest, notePackage, assets: assetsByPath };
}

function isRealNoteNode(node: KnowledgeNode): boolean {
  return node.node_type === "page:note" && !isLinkNode(node);
}

interface NoteStats {
  readonly note_count: number;
  readonly note_asset_count: number;
  readonly missing_note_assets: number;
  readonly external_note_images: number;
}

function collectNoteStats(
  nodes: Iterable<ParsedNodeEntry>,
  allowedIds?: ReadonlySet<string>,
): NoteStats {
  let noteCount = 0;
  let noteAssetCount = 0;
  let missingNoteAssets = 0;
  let externalNoteImages = 0;
  for (const entry of nodes) {
    if (allowedIds && entry.note && !allowedIds.has(entry.note.manifest.node_id)) continue;
    if (!entry.note) continue;
    noteCount += 1;
    noteAssetCount += entry.note.assets.size;
    missingNoteAssets += entry.note.manifest.missing_asset_count;
    externalNoteImages += entry.note.manifest.external_image_count;
  }
  return {
    note_count: noteCount,
    note_asset_count: noteAssetCount,
    missing_note_assets: missingNoteAssets,
    external_note_images: externalNoteImages,
  };
}

async function writeImportedNode(
  mapService: ShareMapService,
  userId: string,
  node: KnowledgeNode,
): Promise<void> {
  if (mapService.writeNodeForImport) {
    await mapService.writeNodeForImport(userId, node);
  } else {
    await mapService.writeNode(userId, node);
  }
}

async function writeImportedNoteEntry(
  mapService: ShareMapService,
  userId: string,
  nodeId: string,
  entry: ParsedNodeEntry,
  idMap: ReadonlyMap<string, string>,
): Promise<void> {
  if (!entry.note) return;
  const notePackage = remapNotePackageLinks(entry.note.notePackage, idMap, {
    rewriteUrl: (url) => rewriteShareNoteLink(url, idMap, userId),
  }).notePackage;
  await writeNotePackageToDirectory(notePackage, mapService.nodeDir(userId, nodeId), {
    isAllowedAssetPath: (assetPath) => SHARE_NOTE_ASSET_PATH.test(assetPath),
  });
}

function rewriteShareNoteLink(
  url: string,
  idMap: ReadonlyMap<string, string>,
  userId: string,
): string {
  const legacy = remapHtmlUrls(url, new Map(idMap), userId);
  if (legacy !== url) return legacy;
  return remapExplicitPageNodeId(url, idMap);
}

export class ShareService {
  private readonly learningPlanService: ShareLearningPlanService;
  private readonly nowFn: () => string;

  constructor(private readonly mapService: ShareMapService, options: ShareServiceOptions = {}) {
    this.nowFn = options.nowFn ?? (() => new Date().toISOString());
    this.learningPlanService = options.learningPlanService ?? defaultPlanReader(mapService, this.nowFn);
  }

  /** Export a subtree starting at nodeId as a ZIP Buffer. nodeId === "root" exports all.
   *  V15 linkMode（默认 keep）：materialize 把包内 link 就地换成独立真节点（浅拷目标单节点页）；
   *  skeleton 把包内 link 退化为空节点（无 link_target/无页，不留溯源）。 */
  /**
   * Read-only preview computed from the same resolved entries and manifest as
   * the actual download. No ZIP is written and package_digest binds the confirm.
   */
  async previewExport(
    userId: string,
    nodeId: string,
    opts?: { linkMode?: LinkExportMode },
  ): Promise<ShareExportPreview> {
    const linkMode = opts?.linkMode ?? "keep";
    let manifest: ShareZipManifest;
    let nodeIds: string[];
    if (nodeId === "root") {
      const fullMap = await this.mapService.readFullMap(userId);
      nodeIds = Object.keys(fullMap.nodes);
      manifest = {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION,
        root_id: "root",
        root_ids: fullMap.children.map((c) => c.id),
        kind: "subtree",
        exported_at: this.nowFn(),
        link_mode: linkMode,
        notes: [],
      };
    } else {
      const fullMap = await this.mapService.readFullMap(userId);
      if (!fullMap.nodes[nodeId]) throw new Error(`node ${nodeId} not found`);
      nodeIds = collectSubtreeIds(fullMap.nodes, nodeId);
      manifest = {
        format_version: CURRENT_FORMAT_VERSION,
        data_version: CURRENT_DATA_VERSION,
        root_id: nodeId,
        kind: "subtree",
        exported_at: this.nowFn(),
        link_mode: linkMode,
        notes: [],
      };
    }
    const { entries, materializedIds, skeletonIds } = await this.resolveExportEntries(
      userId,
      nodeIds,
      linkMode,
    );
    if (materializedIds.length > 0) manifest.materialized_ids = materializedIds;
    if (skeletonIds.length > 0) manifest.skeleton_ids = skeletonIds;
    manifest.notes = entries.flatMap((entry) => entry.noteFiles ? [entry.noteFiles.manifest] : []);
    return summarizeExportPackage(manifest, entries, {}, materializedIds, skeletonIds);
  }

  async exportSubtree(
    userId: string,
    nodeId: string,
    opts?: { linkMode?: LinkExportMode; expectedDigest?: string },
  ): Promise<Buffer> {
    if (nodeId === "root") {
      return this.exportFullMap(userId, opts);
    }
    const fullMap = await this.mapService.readFullMap(userId);
    const allNodes = fullMap.nodes;
    if (!allNodes[nodeId]) {
      throw new Error(`node ${nodeId} not found`);
    }
    const linkMode = opts?.linkMode ?? "keep";
    const subtreeIds = collectSubtreeIds(allNodes, nodeId);
    const manifest: ShareZipManifest = {
      format_version: CURRENT_FORMAT_VERSION,
      data_version: CURRENT_DATA_VERSION,
      root_id: nodeId,
      kind: "subtree",
      exported_at: new Date().toISOString(),
      link_mode: linkMode,
      notes: [],
    };
    const { buffer } = await this.packZipResolved(
      userId,
      manifest,
      subtreeIds,
      {},
      linkMode,
      opts?.expectedDigest,
    );
    return buffer;
  }

  /** Export all nodes in the knowledge map as a ZIP Buffer. */
  async exportFullMap(
    userId: string,
    opts?: { linkMode?: LinkExportMode; expectedDigest?: string },
  ): Promise<Buffer> {
    const fullMap = await this.mapService.readFullMap(userId);
    const allIds = Object.keys(fullMap.nodes);
    const linkMode = opts?.linkMode ?? "keep";
    const manifest: ShareZipManifest = {
      format_version: CURRENT_FORMAT_VERSION,
      data_version: CURRENT_DATA_VERSION,
      root_id: "root",
      root_ids: fullMap.children.map((c) => c.id),
      kind: "subtree",
      exported_at: new Date().toISOString(),
      link_mode: linkMode,
      notes: [],
    };
    const { buffer } = await this.packZipResolved(
      userId,
      manifest,
      allIds,
      {},
      linkMode,
      opts?.expectedDigest,
    );
    return buffer;
  }

  /**
   * Export a learning plan as a ZIP (design §3.3).
   *
   * - `withPages === false`：纯计划包（`kind="plan"`，只装 `plan.json`，无 `nodes/`）
   * - `withPages === true` ：先按 `collectPlanLinks` 的顺序收集链接，再对照地图快照过滤掉
   *   已删节点（计入 `deadLinks`），`page_ids` 取过滤后的序列，复用 `packZip` 另加 `plan.json`
   * - 过滤后无页面 ⇒ 自动降级为纯计划包，返回值带 `note`（路由转成响应头 + 日志）
   * - `prebuild` 处于 `running` 时，包内 `plan.json` 去掉该字段（"生成中"占位不随包迁移），落盘数据不动
   */
  private async collectPlanExport(
    userId: string,
    planId: string,
    withPages: boolean,
  ): Promise<{
    manifest: ShareZipManifest;
    pageIds: string[];
    extraFiles: Record<string, string>;
    deadLinks: number;
    downgraded: boolean;
    note?: string;
  }> {
    const plan = await this.learningPlanService.getPlan(userId, planId);
    if (!plan) {
      throw new Error(`Plan not found: ${planId}`);
    }

    const exportedPlan = planForExport(plan);
    const extraFiles = { "plan.json": JSON.stringify(exportedPlan, null, 2) };
    const baseManifest = {
      format_version: CURRENT_FORMAT_VERSION,
      data_version: CURRENT_DATA_VERSION,
      // 占位 root id：计划包没有子树根，但保留 `plan:` 前缀让"这是计划包"在旧代码路径里可辨认
      root_id: `plan:${planId}`,
      plan_id: planId,
      exported_at: this.nowFn(),
      notes: [],
    };

    if (!withPages) {
      const manifest: ShareZipManifest = { ...baseManifest, kind: "plan", link_mode: "keep" };
      return { manifest, pageIds: [], extraFiles, deadLinks: 0, downgraded: false };
    }

    const collected = collectPlanLinks(plan);
    const fullMap = await this.mapService.readFullMap(userId);
    const existingIds = new Set(Object.keys(fullMap.nodes));
    // 快照过滤之后再复核一次 node.json 可读性：readFullMap 的快照与 packZip 的实际读盘之间有
    // 时间窗，期间节点被删/不可读时 packZip 会静默跳过，page_ids 却仍列着它就名实不符（TOCTOU 收口）。
    const candidateIds = collected.filter((id) => existingIds.has(id));
    const pageIds = await this.filterReadablePages(userId, candidateIds);
    const deadLinks = collected.length - pageIds.length;

    if (pageIds.length === 0) {
      // 零页面（计划没链接，或链接全指向已删节点）：产出纯计划包，别给用户一个空的 with-pages 包
      const manifest: ShareZipManifest = { ...baseManifest, kind: "plan", link_mode: "keep" };
      return {
        manifest,
        pageIds: [],
        extraFiles,
        deadLinks,
        downgraded: true,
        note: PLAN_EXPORT_DOWNGRADE_NOTE,
      };
    }

    const manifest: ShareZipManifest = {
      ...baseManifest,
      kind: "plan-with-pages",
      page_ids: pageIds,
      link_mode: "keep",
    };
    return { manifest, pageIds, extraFiles, deadLinks, downgraded: false };
  }

  async exportSubtreePlan(
    userId: string,
    planId: string,
    withPages: boolean,
    opts?: { expectedDigest?: string },
  ): Promise<PlanExportResult> {
    const collected = await this.collectPlanExport(userId, planId, withPages);
    const buffer = await this.packZip(
      userId,
      collected.manifest,
      collected.pageIds,
      collected.extraFiles,
      opts?.expectedDigest,
    );
    return {
      buffer,
      deadLinks: collected.deadLinks,
      downgraded: collected.downgraded,
      ...(collected.note ? { note: collected.note } : {}),
      pageCount: collected.pageIds.length,
    };
  }

  /** Read-only preview for a plan package; same manifest, plan.json, and pages as export. */
  async previewPlanExport(
    userId: string,
    planId: string,
    withPages: boolean,
  ): Promise<ShareExportPreview> {
    const collected = await this.collectPlanExport(userId, planId, withPages);
    const { entries, materializedIds, skeletonIds } = await this.resolveExportEntries(
      userId,
      collected.pageIds,
      "keep",
    );
    collected.manifest.notes = entries.flatMap((entry) => entry.noteFiles ? [entry.noteFiles.manifest] : []);
    const summary = summarizeExportPackage(
      collected.manifest,
      entries,
      collected.extraFiles,
      materializedIds,
      skeletonIds,
    );
    return {
      ...summary,
      plan_id: planId,
      with_pages: withPages,
      page_count: collected.pageIds.length,
      dead_links: collected.deadLinks,
      downgraded: collected.downgraded,
      ...(collected.note ? { note: collected.note } : {}),
    };
  }

  /**
   * 打包前确认 page_ids 中的每个节点 node.json 仍可读（与 `packZip` 的读法一致），
   * 且其首个 html 文件存在（`packZip` 读不到 html 会静默跳过，造成“有名无实”的包）。
   * 不可读者剔除（打包时也会被 `packZip` 跳过），调用方据此重算 `deadLinks`，保证 `page_ids` 与包内容一致。
   */
  private async filterReadablePages(userId: string, pageIds: string[]): Promise<string[]> {
    const readable: string[] = [];
    for (const nodeId of pageIds) {
      let raw: string;
      try {
        raw = await fse.readFile(path.join(this.mapService.nodeDir(userId, nodeId), "node.json"), "utf-8");
      } catch {
        logWarn("share-service: plan export — page node.json unreadable before packing, counted as dead link", {
          userId,
          nodeId,
        });
        continue;
      }
      let nodeRecord: Record<string, unknown> | null = null;
      try {
        const parsedRaw: unknown = JSON.parse(raw);
        if (parsedRaw !== null && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)) {
          nodeRecord = parsedRaw as Record<string, unknown>;
        }
      } catch {
        nodeRecord = null;
      }
      if (
        nodeRecord?.node_type === "page:note"
        && (nodeRecord.link_target === null || nodeRecord.link_target === undefined)
      ) {
        try {
          await collectNotePackage(this.mapService.nodeDir(userId, nodeId));
        } catch (error) {
          logWarn("share-service: plan export — note body unreadable before packing, counted as dead link", {
            userId,
            nodeId,
            err: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        readable.push(nodeId);
        continue;
      }
      // 首个 html 缺失同样剔除：packZip 只会打包读得到的 html，留名不留实即“名实不符”
      try {
        const firstHtml = (JSON.parse(raw) as { html_files?: unknown }).html_files;
        const first = Array.isArray(firstHtml) ? firstHtml[0] : undefined;
        if (typeof first === "string" && first.length > 0) {
          const exists = await fse.pathExists(path.join(this.mapService.nodeDir(userId, nodeId), first));
          if (!exists) {
            logWarn("share-service: plan export — page first html missing before packing, counted as dead link", {
              userId,
              nodeId,
              file: first,
            });
            continue;
          }
        }
      } catch {
        // node.json 坏到 parse 失败：packZip 原样打包，由导入侧报错；此处不提前剔除
      }
      readable.push(nodeId);
    }
    return readable;
  }

  /** Build a ZIP buffer from a manifest + the node ids to include (keep 语义；三模式走 packZipResolved）。 */
  private async packZip(
    userId: string,
    manifest: ShareZipManifest,
    nodeIds: string[],
    extraFiles: Record<string, string> = {},
    expectedDigest?: string,
  ): Promise<Buffer> {
    const { buffer } = await this.packZipResolved(
      userId,
      manifest,
      nodeIds,
      extraFiles,
      "keep",
      expectedDigest,
    );
    return buffer;
  }

  /** 先 resolve（含 link 变换 + manifest 注记）再装包。 */
  private async packZipResolved(
    userId: string,
    manifest: ShareZipManifest,
    nodeIds: string[],
    extraFiles: Record<string, string>,
    linkMode: LinkExportMode,
    expectedDigest?: string,
  ): Promise<{ buffer: Buffer; materializedIds: string[]; skeletonIds: string[] }> {
    const { entries, materializedIds, skeletonIds } = await this.resolveExportEntries(userId, nodeIds, linkMode);
    if (materializedIds.length > 0) manifest.materialized_ids = materializedIds;
    if (skeletonIds.length > 0) manifest.skeleton_ids = skeletonIds;
    manifest.notes = entries.flatMap((entry) => entry.noteFiles ? [entry.noteFiles.manifest] : []);
    ensureExportFitsImportLimits(manifest, entries, extraFiles);
    if (
      expectedDigest !== undefined
      && computeExportContentDigest(manifest, entries, extraFiles) !== expectedDigest
    ) {
      throw new Error("导出内容已变化，请重新预览后再导出");
    }

    const archive = archiver("zip", { zlib: { level: 6 } });
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk);
        cb();
      },
    });
    archive.pipe(sink);

    archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
    // 计划包在 nodes/ 之外多带一个 plan.json（放在节点之前，人工解包时一眼能看到包性质）
    for (const [name, content] of Object.entries(extraFiles)) {
      archive.append(content, { name });
    }

    for (const entry of entries) {
      archive.append(entry.nodeJson, { name: `nodes/${entry.nodeId}/node.json` });
      for (const f of entry.htmlFiles) {
        archive.append(f.content, { name: `nodes/${entry.nodeId}/${f.filename}` });
      }
      if (entry.noteFiles) {
        archive.append(entry.noteFiles.markdown, { name: `nodes/${entry.nodeId}/note.md` });
        for (const asset of entry.noteFiles.assets) {
          archive.append(asset.bytes, {
            name: `nodes/${entry.nodeId}/${asset.path.replace(/^\.\//, "")}`,
          });
        }
      }
      // F06：个人学习记录（wrongbook.json / quiz-evaluation.json）不随新导出进包。
    }

    await archive.finalize();
    // Wait for the sink stream to flush all chunks.
    await new Promise<void>((resolve) => {
      if (sink.writableEnded) resolve();
      else sink.on("finish", () => resolve());
    });
    return { buffer: Buffer.concat(chunks), materializedIds, skeletonIds };
  }

  /**
   * 按 linkMode 解析导出条目。
   * - keep：node.json 原文 + 顶层 html/extra 原样（现状行为）；
   * - 遇 link + materialize：就地换成独立真节点（id/parent 沿用 link，label 用 link 别名，
   *   children/relations 清空，link_target=null；拷目标**单节点**顶层 html+extra，
   *   页内 `{targetId→linkId}` 单条改写；目标不可读则回落 keep 并 warn）；
   * - 遇 link + skeleton：退化为空壳（link_target=null，无 html/extra，不留溯源）。
   */
  private async resolveExportEntries(
    userId: string,
    nodeIds: string[],
    linkMode: LinkExportMode,
  ): Promise<{
    entries: ResolvedExportEntry[];
    materializedIds: string[];
    skeletonIds: string[];
  }> {
    const entries: ResolvedExportEntry[] = [];
    const materializedIds: string[] = [];
    const skeletonIds: string[] = [];
    const makeNoteFiles = async (
      nodeId: string,
      sourceDir: string,
      remap?: { readonly idMap: ReadonlyMap<string, string>; readonly userId: string },
    ): Promise<ExportedNoteFiles> => {
      try {
        let notePackage = await collectNotePackage(sourceDir);
        if (remap) {
          notePackage = remapNotePackageLinks(notePackage, remap.idMap, {
            rewriteUrl: (url) => rewriteShareNoteLink(url, remap.idMap, remap.userId),
          }).notePackage;
        }
        return exportedNoteFiles(nodeId, notePackage);
      } catch (error) {
        if (error instanceof NotePackageError) {
          throw new Error(`笔记导出失败：${nodeId}（${error.message}）`);
        }
        throw error;
      }
    };

    const readTopFiles = async (
      nodeDir: string,
      nodeId: string,
      remap?: Map<string, string>,
    ): Promise<{ htmlFiles: Array<{ filename: string; content: string }>; extraJsonFiles: Array<{ filename: string; content: string }> }> => {
      const htmlFiles: Array<{ filename: string; content: string }> = [];
      const extraJsonFiles: Array<{ filename: string; content: string }> = [];
      let topFiles: string[];
      try {
        topFiles = await fse.readdir(nodeDir);
      } catch (err) {
        logWarn("share-service: export — node dir unreadable, exporting node.json only", { userId, nodeId, err: err instanceof Error ? err.message : String(err) });
        return { htmlFiles, extraJsonFiles };
      }
      for (const fname of topFiles) {
        if (fname.endsWith(".html")) {
          try {
            let content = await fse.readFile(path.join(nodeDir, fname), "utf-8");
            if (remap) content = remapHtmlUrls(content, remap, userId);
            htmlFiles.push({ filename: fname, content });
          } catch {
            logWarn("share-service: export skipping unreadable html file", { userId, nodeId, filename: fname });
          }
        } else if (EXTRA_NODE_JSON_FILES.includes(fname as ExtraNodeJsonFile)) {
          try {
            let content = await fse.readFile(path.join(nodeDir, fname), "utf-8");
            if (remap) content = remapExtraJsonIds(content, remap, fname);
            extraJsonFiles.push({ filename: fname, content });
          } catch {
            logWarn("share-service: export skipping unreadable extra json file", { userId, nodeId, filename: fname });
          }
        }
      }
      return { htmlFiles, extraJsonFiles };
    };

    for (const nodeId of nodeIds) {
      const nodeDir = this.mapService.nodeDir(userId, nodeId);
      // Clear learner-specific guidance before putting node.json in a shared package.
      const nodeJsonPath = path.join(nodeDir, "node.json");
      let rawNodeJson: string;
      try {
        rawNodeJson = await fse.readFile(nodeJsonPath, "utf-8");
      } catch {
        logWarn("share-service: export skipping unreadable node.json", { userId, nodeId });
        continue;
      }

      rawNodeJson = resetNodeGuidanceJson(rawNodeJson);
      let nodeRecord: Record<string, unknown> | null = null;
      try {
        const parsedRaw: unknown = JSON.parse(rawNodeJson);
        if (parsedRaw !== null && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)) {
          nodeRecord = parsedRaw as Record<string, unknown>;
        }
      } catch {
        nodeRecord = null;
      }

      if (linkMode === "keep") {
        const { htmlFiles, extraJsonFiles } = await readTopFiles(nodeDir, nodeId);
        const noteFiles = isRealNoteRecord(nodeRecord)
          ? await makeNoteFiles(nodeId, nodeDir)
          : undefined;
        entries.push({
          nodeId,
          nodeJson: rawNodeJson,
          htmlFiles,
          extraJsonFiles,
          ...(noteFiles ? { noteFiles } : {}),
        });
        continue;
      }

      let parsed: Record<string, unknown> | null = null;
      try {
        const p: unknown = JSON.parse(rawNodeJson);
        if (p !== null && typeof p === "object" && !Array.isArray(p)) parsed = p as Record<string, unknown>;
      } catch {
        parsed = null;
      }
      if (!parsed || !isLinkNode(parsed as { link_target?: string | null })) {
        // Non-link nodes keep their content; invalid JSON is rejected before reaching this branch.
        const { htmlFiles, extraJsonFiles } = await readTopFiles(nodeDir, nodeId);
        const noteFiles = isRealNoteRecord(parsed)
          ? await makeNoteFiles(nodeId, nodeDir)
          : undefined;
        entries.push({
          nodeId,
          nodeJson: rawNodeJson,
          htmlFiles,
          extraJsonFiles,
          ...(noteFiles ? { noteFiles } : {}),
        });
        continue;
      }

      if (linkMode === "skeleton") {
        const shell = { ...parsed, link_target: null };
        entries.push({ nodeId, nodeJson: JSON.stringify(shell, null, 2), htmlFiles: [], extraJsonFiles: [] });
        skeletonIds.push(nodeId);
        continue;
      }

      // materialize：浅拷目标单节点
      const targetId = parsed.link_target as string;
      let targetRaw: string;
      try {
        targetRaw = await fse.readFile(
          path.join(this.mapService.nodeDir(userId, targetId), "node.json"),
          "utf-8",
        );
      } catch {
        logWarn("share-service: export materialize — 目标不可读，回落 keep", { userId, nodeId, targetId });
        const { htmlFiles, extraJsonFiles } = await readTopFiles(nodeDir, nodeId);
        entries.push({ nodeId, nodeJson: rawNodeJson, htmlFiles, extraJsonFiles });
        continue;
      }
      let targetParsed: Record<string, unknown>;
      try {
        const p: unknown = JSON.parse(targetRaw);
        if (p === null || typeof p !== "object" || Array.isArray(p)) throw new Error("not an object");
        targetParsed = p as Record<string, unknown>;
      } catch {
        logWarn("share-service: export materialize — 目标 node.json 非法，回落 keep", { userId, nodeId, targetId });
        const { htmlFiles, extraJsonFiles } = await readTopFiles(nodeDir, nodeId);
        entries.push({ nodeId, nodeJson: rawNodeJson, htmlFiles, extraJsonFiles });
        continue;
      }
      if (isLinkNode(targetParsed as { link_target?: string | null })) {
        logWarn("share-service: export materialize — 目标自身是 link（脏数据），回落 keep", { userId, nodeId, targetId });
        const { htmlFiles, extraJsonFiles } = await readTopFiles(nodeDir, nodeId);
        entries.push({ nodeId, nodeJson: rawNodeJson, htmlFiles, extraJsonFiles });
        continue;
      }
      const singleMap = new Map([[targetId, nodeId]]);
      const targetIsNote = isRealNoteRecord(targetParsed);
      const targetDir = this.mapService.nodeDir(userId, targetId);
      const synthetic = {
        ...targetParsed,
        id: nodeId,
        label: (parsed.label as string | undefined) ?? targetParsed.label,
        parent: (parsed.parent as string | undefined) ?? targetParsed.parent,
        children: [],
        relations: [],
        link_target: null,
        guidance: null,
        ...(targetIsNote ? { note_uid: randomUUID() } : {}),
      };
      const { htmlFiles, extraJsonFiles } = await readTopFiles(
        targetDir,
        nodeId,
        singleMap,
      );
      const noteFiles = targetIsNote
        ? await makeNoteFiles(nodeId, targetDir, { idMap: singleMap, userId })
        : undefined;
      entries.push({
        nodeId,
        nodeJson: JSON.stringify(synthetic, null, 2),
        htmlFiles,
        extraJsonFiles,
        ...(noteFiles ? { noteFiles } : {}),
      });
      materializedIds.push(nodeId);
    }

    return { entries, materializedIds, skeletonIds };
  }

  /** Parse a ZIP buffer into a ParsedSharePackage (manifest + in-memory nodes). */
  async parsePackage(zipBuffer: Buffer): Promise<ParsedSharePackage> {
    const raw = readZipEntries(zipBuffer);
    const manifest = parseManifestOrThrow(raw);
    const nodes = this.buildNodeEntries(raw, manifest);

    if (nodes.size === 0) {
      throw new Error("invalid share package: contains no nodes");
    }

    return { manifest, nodes };
  }

  /**
   * Parse a learning-plan package (design §3.4).
   *
   * 与 `parsePackage` 的差别只有两点：**不要求有节点**（纯计划包合法地零节点），
   * 以及**要求 `plan.json`**。ZIP 遍历与节点组装复用同一份实现，不 fork 第二套 entry 解析。
   */
  async parsePlanPackage(zipBuffer: Buffer): Promise<ParsedPlanPackage> {
    const raw = readZipEntries(zipBuffer);
    const manifest = parseManifestOrThrow(raw);

    if (raw.planJsonRaw === undefined) {
      throw new Error("无效计划包：缺少 plan.json");
    }
    let planRaw: unknown;
    try {
      planRaw = JSON.parse(raw.planJsonRaw.toString("utf-8"));
    } catch {
      throw new Error("无效计划包：plan.json 不是合法 JSON");
    }
    // 计划版本门（与 manifest 双门同口径：英文原文抛，中文由路由 classifier 统一转）。
    // 节点侧有 upgradeNodeDataToCurrent 全链，计划侧暂无 migrator——未来版本直接拒。
    const planVersion: unknown =
      typeof planRaw === "object" && planRaw !== null && "_version" in planRaw
        ? (planRaw as { _version: unknown })._version
        : 1;
    if (typeof planVersion === "number" && planVersion > CURRENT_PLAN_VERSION) {
      throw new Error(
        `learning plan version ${planVersion} not supported, upgrade required (current: ${CURRENT_PLAN_VERSION})`,
      );
    }
    const plan = LearningPlanSchema.parse(planRaw) as LearningPlan;

    return { manifest, plan, nodes: this.buildNodeEntries(raw, manifest) };
  }

  /** 组装包内节点（数据版本迁移 + schema 校验），`parsePackage` 与 `parsePlanPackage` 共用。 */
  private buildNodeEntries(
    raw: RawZipEntries,
    manifest: ShareZipManifest,
  ): Map<string, ParsedNodeEntry> {
    const nodes = new Map<string, ParsedNodeEntry>();
    const manifestNotes = new Map<string, ShareNoteEntry>();
    for (const note of manifest.notes ?? []) {
      if (manifestNotes.has(note.node_id)) {
        throw new Error(`无效笔记包：笔记清单重复列出节点 ${note.node_id}`);
      }
      manifestNotes.set(note.node_id, note);
    }
    for (const [nodeId, buf] of raw.nodeJsonFiles) {
      const rawNode = JSON.parse(buf.toString("utf-8"));
      // Migrate old-version node data to current version (pure-function, in-memory).
      let rawToMigrate = rawNode as Record<string, unknown>;
      if (manifest.data_version < CURRENT_DATA_VERSION) {
        rawToMigrate = upgradeNodeDataToCurrent(rawNode, manifest.data_version);
      }
      const parsedNode = KnowledgeNodeSchema.parse(rawToMigrate) as KnowledgeNode;
      const node: KnowledgeNode = { ...parsedNode, guidance: null };
      const noteManifest = manifestNotes.get(nodeId);
      const isRealNoteNode = parsedNode.node_type === "page:note" && !isLinkNode(parsedNode);
      if (isRealNoteNode) {
        if (!noteManifest) {
          throw new Error(`无效笔记包：真笔记 ${nodeId} 未列入 notes 清单`);
        }
        const note = buildParsedNoteEntry(
          nodeId,
          noteManifest,
          raw.noteMarkdownFiles.get(nodeId),
          raw.noteAssetFiles.get(nodeId),
        );
        manifestNotes.delete(nodeId);
        nodes.set(nodeId, {
          node,
          htmlFiles: raw.htmlFiles.get(nodeId) ?? new Map(),
          extraJsonFiles: raw.extraJsonFiles.get(nodeId) ?? new Map(),
          note,
        });
        continue;
      }
      if (noteManifest) {
        throw new Error(`无效笔记包：清单中的节点 ${nodeId} 不是真笔记`);
      }
      if (raw.noteMarkdownFiles.has(nodeId) || raw.noteAssetFiles.has(nodeId)) {
        throw new Error(`无效笔记包：非笔记节点 ${nodeId} 不得携带 note.md 或笔记图片`);
      }
      nodes.set(nodeId, {
        node,
        htmlFiles: raw.htmlFiles.get(nodeId) ?? new Map(),
        extraJsonFiles: raw.extraJsonFiles.get(nodeId) ?? new Map(),
      });
    }
    for (const nodeId of raw.noteMarkdownFiles.keys()) {
      if (!nodes.has(nodeId)) throw new Error(`无效笔记包：note.md 没有对应的节点 ${nodeId}`);
    }
    for (const nodeId of raw.noteAssetFiles.keys()) {
      if (!nodes.has(nodeId)) throw new Error(`无效笔记包：笔记图片没有对应的节点 ${nodeId}`);
    }
    if (manifestNotes.size > 0) {
      throw new Error(`无效笔记包：清单声明了不存在的节点 ${[...manifestNotes.keys()].join("、")}`);
    }
    return nodes;
  }

  /**
   * 计划包导入预览（设计 §3.4）。**只读不写盘** —— 预览阶段落任何字节都是 bug：
   * 用户随时可能点取消，而地图/计划文件不该因为"看了一眼"而变化。
   *
   * 计数口径：`node_count` 取**实际会创建的页面数**（包内节点数），而不是清单里
   * `page_ids` 的声明数——声明可以多出来（设计 B06），预览数必须与导入数一致，
   * 否则"预览只是展示"就退化成"预览在骗人"。
   */
  async previewPlanImport(
    userId: string,
    zipBuffer: Buffer,
    opts?: { id_prefix?: string; parent_id?: string },
  ): Promise<PlanImportPreview> {
    const pkg = await this.parsePlanPackage(zipBuffer);
    const f06 = analyzePackageForF06(pkg);
    const fullMap = await this.mapService.readFullMap(userId);
    const existingIds = new Set(Object.keys(fullMap.nodes));

    const { effectiveKind, pageIds } = planPackagePageIds(pkg);
    // 与导入同序：容器编号先占位，再解页面编号，避免两边解出不同的冲突后缀
    const containerId = deriveContainerId(pkg.plan.goal_concept, pkg.plan.id, existingIds);
    existingIds.add(containerId);
    const idMap = resolveNodeIdMap(pageIds, existingIds, opts?.id_prefix);

    let htmlCount = 0;
    for (const entry of pkg.nodes.values()) htmlCount += entry.htmlFiles.size;

    const conflicts: string[] = [];
    for (const [originalId, newId] of idMap) {
      if (originalId !== newId) conflicts.push(originalId);
    }

    const plans = await this.learningPlanService.readAllPlans(userId);
    const willRename =
      findInProgressGoalMatch(plans, pkg.plan.goal, pkg.plan.goal_concept) !== undefined ||
      plans.some((p) => p.id === pkg.plan.id);

    // 与导入同一 idMap 同一改写函数计死链，保证预览所见即导入所得
    const { deadLinks } = rewritePlanLinks(pkg.plan, idMap);

    // 父节点预告：与导入同一快照判定（不存在即回退根），让用户在预览页就看到落点
    const previewParentId = opts?.parent_id;
    const previewParentFallback =
      previewParentId !== undefined && previewParentId !== "root" && !fullMap.nodes[previewParentId];
    const noteStats = collectNoteStats(pkg.nodes.values(), new Set(pageIds));

    return {
      root_id: containerId,
      root_label: containerLabel(pkg.plan),
      node_count: pageIds.length,
      html_count: htmlCount,
      conflicts,
      proposed_id_map: Object.fromEntries(idMap),
      kind: effectiveKind,
      plan_goal: pkg.plan.goal,
      plan_status: pkg.plan.status,
      plan_concept_count: pkg.plan.concepts.length,
      plan_application_count: pkg.plan.applications.length,
      plan_extension_count: pkg.plan.extensions.length,
      plan_id_action: willRename ? "new-id" : "reuse-id",
      dead_links: deadLinks,
      ...noteStats,
      parent_fallback: previewParentFallback || undefined,
      ignored_personal_files: f06.personalFiles,
      ignored_personal_entries: f06.personalEntries,
      external_refs: f06.externalRefs,
    };
  }

  /**
   * 导入计划包（设计 §3.4 两阶段提交）。
   *
   * 阶段一（地图写锁内）：定编号 → 建容器节点 → 逐页重建 → 挂到目标父节点。
   * 阶段二（计划服务串行队列内）：把**改写后**的计划插入计划服务。
   *
   * 两把锁**绝不嵌套**（设计 C2：map 锁与 plan 串行队列无统一顺序，反向嵌套必死锁），
   * 故阶段一完全结束后才进阶段二。阶段二失败**不回滚页面**——错误信息如实说明
   * "页面已导入、计划未写入"，用户可用纯计划包重试（设计 §2.6，不做跨文件事务）。
   */
  async importPlanPackage(
    userId: string,
    zipBuffer: Buffer,
    parentId: string,
    opts?: { id_prefix?: string },
  ): Promise<PlanForkResult> {
    // 解析在锁外（与 forkSubtree 同构：解析只碰 ZIP，不读地图状态）
    const pkg = await this.parsePlanPackage(zipBuffer);
    const { effectiveKind, pageIds } = planPackagePageIds(pkg);

    // 阶段一进度（失败时诚实告知用）：容器编号与已落盘页数
    const progress = { done: 0, total: pageIds.length, containerId: "", label: "" };
    let phase1: {
      containerId: string;
      label: string;
      idMap: Map<string, string>;
      htmlCount: number;
      parentFallback: boolean;
      renamedPages: number;
      linkSkipped: number;
      noteCount: number;
      noteAssetCount: number;
      missingNoteAssets: number;
      externalNoteImages: number;
    };
    try {
      phase1 = await this.mapService.withWriteLock(userId, async () => {
      const fullMap = await this.mapService.readFullMap(userId);
      const existingIds = new Set(Object.keys(fullMap.nodes));

      // 容器编号先占位再定页面：否则容器可能与某个页面解出同一个 id 而互撞（设计 D03）
      const containerId = deriveContainerId(pkg.plan.goal_concept, pkg.plan.id, existingIds);
      existingIds.add(containerId);
      const idMap = resolveNodeIdMap(pageIds, existingIds, opts?.id_prefix);

      const label = containerLabel(pkg.plan);
      progress.containerId = containerId;
      progress.label = label;
      const orderedPageIds = buildContainerOrder(pkg.plan, new Set(pageIds));
      const containerChildren = orderedPageIds
        .map((id) => idMap.get(id))
        .filter((id): id is string => id !== undefined);

      // 父节点不存在 ⇒ 回退根（设计 E03：回退要告知，不能静默把树挂到别处）
      let targetParentId = parentId;
      let parentFallback = false;
      if (targetParentId !== "root" && !fullMap.nodes[targetParentId]) {
        logWarn("share-service: plan import — parent node not found, falling back to root", {
          userId,
          parentId,
        });
        targetParentId = "root";
        parentFallback = true;
      }
      // V15: 软链接是叶子，不能把计划容器挂到其下
      if (targetParentId !== "root" && isLinkNode(fullMap.nodes[targetParentId])) {
        throw new Error(`share-service: 软链接「${fullMap.nodes[targetParentId].label}」是叶子，不能在其下导入`);
      }

      // 经 schema 构造：缺省字段（guidance / primary_html_file / _version …）由 schema 补齐，
      // 手写字面量会因为 optional 字段的形状差异被 TS 判成不兼容
      const containerNode = KnowledgeNodeSchema.parse({
        id: containerId,
        label,
        parent: targetParentId === "root" ? undefined : targetParentId,
        children: containerChildren,
        status: "unvisited",
        relations: [],
        tags: [],
        node_type: "knowledge",
        level: "general",
        html_files: [],
      }) as KnowledgeNode;
      await this.mapService.writeNode(userId, containerNode);

      let htmlCount = 0;
      let linkSkipped = 0;
      let noteCount = 0;
      let noteAssetCount = 0;
      let missingNoteAssets = 0;
      let externalNoteImages = 0;
      for (const originalId of orderedPageIds) {
        const entry = pkg.nodes.get(originalId);
        if (!entry) continue;
        // V15：计划包不运软链接（计划页是扁平页列表，link_target 无意义）——跳过并计 dead。
        if (isLinkNode(entry.node)) {
          logWarn("share-service: plan import — 跳过软链接节点（计划包不运 link）", { userId, nodeId: originalId });
          linkSkipped++;
          continue;
        }
        const newId = idMap.get(originalId) ?? originalId;

        const remappedBase = remapImportedPageNode(entry.node, originalId, idMap, containerId);
        const remapped = isRealNoteNode(remappedBase)
          ? { ...remappedBase, note_uid: randomUUID() }
          : remappedBase;
        await writeImportedNode(this.mapService, userId, remapped);
        await writeImportedNoteEntry(this.mapService, userId, newId, entry, idMap);
        if (entry.note) {
          noteCount++;
          noteAssetCount += entry.note.assets.size;
          missingNoteAssets += entry.note.manifest.missing_asset_count;
          externalNoteImages += entry.note.manifest.external_image_count;
        }

        // HTML 经 mapService.addHtmlFiles 写（持写锁 + 登记 html_files + 允许改绑定，
        // 与 forkSubtree 完全同路：导入是"有意新增页面"）
        if (entry.htmlFiles.size > 0) {
          const htmlEntries = [...entry.htmlFiles].map(([filename, content]) => ({
            filename,
            content: remapHtmlUrls(content, idMap, userId),
          }));
          await this.mapService.addHtmlFiles(userId, newId, htmlEntries, {
            allowBindingChange: true,
          });
          htmlCount += htmlEntries.length;
        }

        // F06：个人学习记录（wrongbook.json / quiz-evaluation.json）不随包导入。

        // V14 顺序不变量：先写文件再回填主页面（反了派生结果是 null）
        await backfillPrimaryHtmlFileForNode(this.mapService.nodeDir(userId, newId), newId);
        progress.done++;
      }

      // 挂载前复核父节点存在性（快照与挂载两读之间父可被并发删除）：不存在则回退根，
      // 与快照判定同日志口径，不直接 400（设计 E03）。
      if (targetParentId !== "root") {
        try {
          await this.mapService.readNode(userId, targetParentId);
        } catch {
          logWarn("share-service: plan import — parent node not found, falling back to root", {
            userId,
            parentId: targetParentId,
          });
          targetParentId = "root";
          parentFallback = true;
        }
      }

      // 挂容器：root 进 map.children，其余 push 进父节点 children
      if (targetParentId === "root") {
        const map = await this.mapService.readMap(userId);
        if (!map.children.some((c) => c.id === containerId)) {
          map.children.push({ id: containerId, label, ref: `nodes/${containerId}/node.json` });
          await this.mapService.writeMap(userId, map);
        }
      } else {
        const parent = await this.mapService.readNode(userId, targetParentId);
        if (!parent.children.includes(containerId)) {
          parent.children.push(containerId);
          await this.mapService.writeNode(userId, parent);
        }
      }

      return {
        containerId,
        label,
        idMap,
        htmlCount,
        parentFallback,
        renamedPages: [...idMap].filter(([original, resolved]) => original !== resolved).length,
        linkSkipped,
        noteCount,
        noteAssetCount,
        missingNoteAssets,
        externalNoteImages,
      };
      });
    } catch (err) {
      // 阶段一失败：容器/部分页面可能已落盘，不瞒着客户端；推 revision 让轮询客户端同步 dirt。
      // （阶段二失败另有专属诚实文案，此处只处理阶段一内爆。）
      this.mapService.bumpRevision(userId);
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `容器 ${progress.containerId || "未知"}「${progress.label || "未知"}」已部分写入（${progress.done}/${progress.total} 页），导入未完成：${detail}。可删除该容器后重试。`,
      );
    }

    // 阶段一已把容器与页面落盘 —— 地图确实变了，立即推 revision 让轮询客户端同步。
    // 放在阶段二之前：阶段二失败时页面仍在（不做跨文件事务），此时更不该瞒着客户端。
    this.mapService.bumpRevision(userId);

    // 阶段二：计划写入（自己的串行队列，不与地图锁嵌套）
    const rewritten = rewritePlanLinks(pkg.plan, phase1.idMap);
    let importedPlan: { id: string; action: "inserted" | "renamed-new"; goal: string };
    try {
      importedPlan = await this.learningPlanService.importPlan(userId, rewritten.plan);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `页面已导入（容器 ${phase1.containerId}「${phase1.label}」），但学习计划写入失败：${detail}。可重新导入纯计划包补齐计划。`,
      );
    }

    return {
      id_map: Object.fromEntries(phase1.idMap),
      imported_count: phase1.idMap.size + 1,
      html_count: phase1.htmlCount,
      root_labels: [phase1.label],
      kind: effectiveKind,
      plan_id: importedPlan.id,
      plan_goal: importedPlan.goal,
      container_id: phase1.containerId,
      parent_fallback: phase1.parentFallback,
      dead_links: rewritten.deadLinks + phase1.linkSkipped,
      renamed_pages: phase1.renamedPages,
      note_count: phase1.noteCount,
      note_asset_count: phase1.noteAssetCount,
      missing_note_assets: phase1.missingNoteAssets,
      external_note_images: phase1.externalNoteImages,
    };
  }

  async previewImport(
    userId: string,
    zipBuffer: Buffer,
    opts?: { id_prefix?: string; parent_id?: string },
  ): Promise<ImportPreview> {
    // parent_id 仅计划包预览消费（预告 parent_fallback）；子树预览忽略该键。
    void opts?.parent_id;
    const pkg = await this.parsePackage(zipBuffer);
    const f06 = analyzePackageForF06(pkg);
    const fullMap = await this.mapService.readFullMap(userId);
    const existingIds = new Set(Object.keys(fullMap.nodes));

    const idMap = resolveConflicts(pkg, existingIds, opts?.id_prefix);

    let htmlCount = 0;
    let linkCount = 0;
    for (const entry of pkg.nodes.values()) {
      htmlCount += entry.htmlFiles.size;
      if (isLinkNode(entry.node)) linkCount++;
    }

    const conflicts: string[] = [];
    for (const [originalId, newId] of idMap) {
      if (originalId !== newId) conflicts.push(originalId);
    }

    // V15：包内 link 计数 + 导出模式注记（materialize/skeleton 名单在 manifest 里）。
    const linkCounts = {
      link_count: linkCount,
      materialized_count: pkg.manifest.materialized_ids?.length ?? 0,
      skeleton_count: pkg.manifest.skeleton_ids?.length ?? 0,
    };
    const noteStats = collectNoteStats(pkg.nodes.values());

    const isFullMapMode = pkg.manifest.root_id === "root" && pkg.manifest.root_ids?.length;
    if (isFullMapMode) {
      const rootLabels = pkg.manifest.root_ids!
        .map((id) => pkg.nodes.get(id)?.node.label ?? id)
        .join("、");
      return {
        root_id: "root",
        root_ids: pkg.manifest.root_ids!.map((id) => idMap.get(id) ?? id),
        root_label: rootLabels,
        node_count: pkg.nodes.size,
        html_count: htmlCount,
        conflicts,
        proposed_id_map: Object.fromEntries(idMap),
        ...linkCounts,
        ...noteStats,
        ignored_personal_files: f06.personalFiles,
        ignored_personal_entries: f06.personalEntries,
        external_refs: f06.externalRefs,
      };
    }

    const rootEntry = pkg.nodes.get(pkg.manifest.root_id);
    return {
      root_id: idMap.get(pkg.manifest.root_id) ?? pkg.manifest.root_id,
      root_label: rootEntry?.node.label ?? pkg.manifest.root_id,
      node_count: pkg.nodes.size,
      html_count: htmlCount,
      conflicts,
      proposed_id_map: Object.fromEntries(idMap),
      ...linkCounts,
      ...noteStats,
      ignored_personal_files: f06.personalFiles,
      ignored_personal_entries: f06.personalEntries,
      external_refs: f06.externalRefs,
    };
  }

  async forkSubtree(
    userId: string,
    zipBuffer: Buffer,
    parentId: string,
    opts?: { id_prefix?: string },
  ): Promise<ForkResult> {
    const pkg = await this.parsePackage(zipBuffer);

    const isFullMapMode = pkg.manifest.root_id === "root" && pkg.manifest.root_ids?.length;
    const rootLevelIds = isFullMapMode ? pkg.manifest.root_ids! : [pkg.manifest.root_id];

    // readFullMap + resolveConflicts 必须在 withWriteLock 内，否则并发
    // cloneSubtree + forkSubtree 会基于同一快照各自生成 ID，撞同一后缀。
    // parsePackage 只解析 ZIP，不读 map 状态，可留锁外。
    const result = await this.mapService.withWriteLock(userId, async () => {
      const fullMap = await this.mapService.readFullMap(userId);
      const existingIds = new Set(Object.keys(fullMap.nodes));

      // V15: 软链接是叶子，不能把子树挂到其下（与 move/clone 同文案 400）。
      if (parentId !== "root") {
        const mountParent = fullMap.nodes[parentId];
        if (mountParent && isLinkNode(mountParent)) {
          throw new Error(`forkSubtree: 软链接「${mountParent.label}」是叶子，不能在其下导入`);
        }
      }

      const idMap = resolveConflicts(pkg, existingIds, opts?.id_prefix);

      let htmlCount = 0;
      let noteCount = 0;
      let noteAssetCount = 0;
      let missingNoteAssets = 0;
      let externalNoteImages = 0;
      const sortedIds = topologicalSort(pkg);

      const applyForkImport = this.mapService.applyForkImport;
      if (applyForkImport && isDomainConcurrencyEnabled()) {
        const planned: ForkImportEntryPlan[] = [];
        let htmlCount = 0;
        let noteCount = 0;
        let noteAssetCount = 0;
        let missingNoteAssets = 0;
        let externalNoteImages = 0;
        let linkCount = 0;
        const orphanLinks: Array<{ linkId: string; targetId: string }> = [];
        const newIds = new Set(idMap.values());
        for (const originalId of sortedIds) {
          const entry = pkg.nodes.get(originalId);
          if (!entry) continue;
          const newId = idMap.get(originalId) ?? originalId;
          if (entry.node.parent && !pkg.nodes.has(entry.node.parent)) {
            logWarn("share-service: forkSubtree — orphan parent outside package, node kept top-level", {
              userId,
              nodeId: originalId,
              parent: entry.node.parent,
            });
          }
          const isRootLevelNode = rootLevelIds.includes(originalId);
          const remappedBase = remapNode(
            entry.node,
            originalId,
            idMap,
            isRootLevelNode ? parentId : undefined,
          );
          remappedBase.status = "unvisited";
          const remappedNode = isRealNoteNode(remappedBase)
            ? { ...remappedBase, note_uid: randomUUID() }
            : remappedBase;
          const htmlEntries = [...entry.htmlFiles].map(([filename, content]) => ({
            filename,
            content: remapHtmlUrls(content, idMap, userId),
          }));
          htmlCount += htmlEntries.length;
          let notePackage: NotePackage | undefined;
          if (entry.note) {
            notePackage = remapNotePackageLinks(entry.note.notePackage, idMap, {
              rewriteUrl: (url) => rewriteShareNoteLink(url, idMap, userId),
            }).notePackage;
            noteCount++;
            noteAssetCount += entry.note.assets.size;
            missingNoteAssets += entry.note.manifest.missing_asset_count;
            externalNoteImages += entry.note.manifest.external_image_count;
          }
          if (isLinkNode(entry.node)) {
            linkCount++;
            const targetId =
              idMap.get(entry.node.link_target as string) ??
              (entry.node.link_target as string);
            if (!fullMap.nodes[targetId] && !newIds.has(targetId)) {
              logWarn("share-service: forkSubtree — link 目标缺失，记 orphan", {
                userId,
                linkId: newId,
                targetId,
              });
              orphanLinks.push({ linkId: newId, targetId });
            }
          }
          planned.push({
            id: newId,
            node: remappedNode,
            allowNoteCreation: isRealNoteNode(remappedNode),
            htmlFiles: htmlEntries,
            ...(notePackage ? { note: notePackage } : {}),
          });
        }
        const rootNewIds = rootLevelIds
          .map((originalId) => idMap.get(originalId))
          .filter((id): id is string => typeof id === "string");
        await applyForkImport.call(this.mapService, userId, {
          entries: planned,
          rootParentId: parentId,
          rootNewIds,
          orphanLinks,
          newIds,
        });
        return {
          id_map: Object.fromEntries(idMap),
          imported_count: pkg.nodes.size,
          html_count: htmlCount,
          link_count: linkCount,
          orphan_link_count: orphanLinks.length,
          note_count: noteCount,
          note_asset_count: noteAssetCount,
          missing_note_assets: missingNoteAssets,
          external_note_images: externalNoteImages,
        };
      }

      for (const originalId of sortedIds) {
        const entry = pkg.nodes.get(originalId);
        if (!entry) continue;
        const newId = idMap.get(originalId) ?? originalId;
        // 孤儿节点（parent 指向包外）：落盘保留但只挂自身层级，留日志备查
        if (entry.node.parent && !pkg.nodes.has(entry.node.parent)) {
          logWarn("share-service: forkSubtree — orphan parent outside package, node kept top-level", {
            userId,
            nodeId: originalId,
            parent: entry.node.parent,
          });
        }

        const isRootLevelNode = rootLevelIds.includes(originalId);
        const remappedBase = remapNode(entry.node, originalId, idMap, isRootLevelNode ? parentId : undefined);
        remappedBase.status = "unvisited";
        const remappedNode = isRealNoteNode(remappedBase)
          ? { ...remappedBase, note_uid: randomUUID() }
          : remappedBase;

        await writeImportedNode(this.mapService, userId, remappedNode);
        await writeImportedNoteEntry(this.mapService, userId, newId, entry, idMap);
        if (entry.note) {
          noteCount++;
          noteAssetCount += entry.note.assets.size;
          missingNoteAssets += entry.note.manifest.missing_asset_count;
          externalNoteImages += entry.note.manifest.external_image_count;
        }

        if (isRootLevelNode) {
          if (parentId === "root") {
            const map = await this.mapService.readMap(userId);
            if (!map.children.some((c) => c.id === newId)) {
              map.children.push({ id: newId, label: remappedNode.label, ref: `nodes/${newId}/node.json` });
              await this.mapService.writeMap(userId, map);
            }
          } else {
            const parent = await this.mapService.readNode(userId, parentId);
            if (!parent.children.includes(newId)) {
              parent.children.push(newId);
              await this.mapService.writeNode(userId, parent);
            }
          }
        }

        // Write HTML files, rewriting inter-node URLs.
        // 统一走 MapService.addHtmlFiles（§11 收口绕过路径）：由它持写锁、登记 html_files，
        // 并接受数据层绑定不变量；导入是"有意新增页面"，故显式声明 allowBindingChange。
        if (entry.htmlFiles.size > 0) {
          const htmlEntries = [...entry.htmlFiles].map(([filename, content]) => ({
            filename,
            content: remapHtmlUrls(content, idMap, userId),
          }));
          await this.mapService.addHtmlFiles(userId, newId, htmlEntries, {
            allowBindingChange: true,
          });
          htmlCount += htmlEntries.length;
        }

        // F06：个人学习记录（wrongbook.json / quiz-evaluation.json）不随包导入。

        // V14：旧包（≤13）的 node.json 没有 `primary_html_file` ⇒ **落盘之后**回填
        // （顺序关键：先写文件再回填，否则派生结果是 null）。回填 = 冻结"导入瞬间的显示页"，
        // 与导入前拥有者看到的页面一致。见 primary-binding-field-design §6「旧包导入路径」。
        await backfillPrimaryHtmlFileForNode(this.mapService.nodeDir(userId, newId), newId);
      }

      // V15 link 收口：统计落盘 link；目标不在本空间的记 orphan（置灰，补齐后自动恢复）。
      let linkCount = 0;
      let orphanLinkCount = 0;
      for (const [originalId, newId] of idMap) {
        const entry = pkg.nodes.get(originalId);
        if (!entry || !isLinkNode(entry.node)) continue;
        linkCount++;
        const targetId = idMap.get(entry.node.link_target as string) ?? (entry.node.link_target as string);
        try {
          await this.mapService.readNode(userId, targetId);
        } catch {
          logWarn("share-service: forkSubtree — link 目标缺失，记 orphan", { userId, linkId: newId, targetId });
          await this.mapService.recordOrphanLink(userId, newId, targetId);
          orphanLinkCount++;
        }
      }
      // 本包带来的新节点可能补齐了历史悬空 link 的目标 → 清理已解决的 orphan 记录
      await this.mapService.clearResolvedLinkOrphansFor(userId, new Set(idMap.values()));

      return {
        id_map: Object.fromEntries(idMap),
        imported_count: pkg.nodes.size,
        html_count: htmlCount,
        link_count: linkCount,
        orphan_link_count: orphanLinkCount,
        note_count: noteCount,
        note_asset_count: noteAssetCount,
        missing_note_assets: missingNoteAssets,
        external_note_images: externalNoteImages,
      };
    });

    // Collect labels of top-level imported nodes for user-facing messages
    const rootLabels: string[] = [];
    for (const rootId of rootLevelIds) {
      const entry = pkg.nodes.get(rootId);
      if (entry) rootLabels.push(entry.node.label);
    }

    // Import changed the map — bump revision so polling clients sync.
    this.mapService.bumpRevision(userId);

    return { ...result, root_labels: rootLabels };
  }
}

/**
 * 缺省计划读取器：真实 LearningPlanService。
 *
 * ShareService 只依赖 MapService 的结构子集（`ShareMapService`，便于测试替身），
 * 而 LearningPlanService 的构造参数是具体类 `MapService`——该类含私有字段即名义类型，
 * 结构上无法匹配，故在此集中断言一次；运行时传入的本来就是真实 MapService 实例。
 */
function defaultPlanReader(mapService: ShareMapService, nowFn?: () => string): ShareLearningPlanService {
  const service = new LearningPlanService(mapService as unknown as MapService, nowFn ? { nowFn } : undefined);
  return {
    getPlan: (userId, planId) => service.getPlan(userId, planId),
    readAllPlans: (userId) => service.readAllPlans(userId),
    importPlan: (userId, plan) => service.importPlan(userId, plan),
  };
}

/**
 * 导出用的计划副本。
 * `prebuild.status === "running"` 时去掉 prebuild：它指向本机正在跑的批量任务，
 * 换台机器就是永远挂着的"生成中"占位（设计 C13/F06）。**只改副本，不落盘。**
 */
function planForExport(plan: LearningPlan): LearningPlan {
  if (plan.prebuild?.status !== "running") return plan;
  const copy: LearningPlan = { ...plan };
  delete copy.prebuild;
  return copy;
}

/**
 * 计划包里"要导入哪些页面、包类型算哪一种"的唯一判定（预览与导入共用）。
 *
 * - 页面集合取**包内实际存在的节点**（设计 B06：清单里 `page_ids` 多声明的以实际为准）；
 * - `kind="plan-with-pages"` 但包里一个节点都没有 ⇒ 有效类型降级为 `plan`（设计 B05），
 *   否则前端会为一个没有页面的包渲染"容器放到哪"这种无意义的选择。
 */
function planPackagePageIds(pkg: ParsedPlanPackage): {
  effectiveKind: PlanPackageKind;
  pageIds: string[];
} {
  const pageIds = [...pkg.nodes.keys()];
  const declared = pkg.manifest.kind === "plan-with-pages" && pageIds.length === 0;
  return {
    effectiveKind: declared ? "plan" : pkg.manifest.kind,
    pageIds,
  };
}

/** 计划包在 ZIP 中的固定条目名（`readZipEntries` 与测试共用一处字面量） */
export const PLAN_JSON_ENTRY = "plan.json";

/** Collect a node and all its descendants */
function collectSubtreeIds(
  nodes: Record<string, KnowledgeNode>,
  rootId: string,
): string[] {
  const result: string[] = [rootId];
  const walk = (id: string) => {
    const node = nodes[id];
    if (!node) return;
    for (const childId of node.children) {
      result.push(childId);
      walk(childId);
    }
  };
  walk(rootId);
  return result;
}

/** Resolve ID conflicts: prefix + collision detection + suffix increment */
function resolveConflicts(
  pkg: ParsedSharePackage,
  existingIds: Set<string>,
  idPrefix?: string,
): Map<string, string> {
  return resolveNodeIdMap(pkg.nodes.keys(), existingIds, idPrefix);
}

/**
 * 为一组原始节点编号解出最终编号表：`id_prefix` 拼接 → `sanitizeId` → 冲突后缀 → 合法性校验。
 * `resolveConflicts`（子树导入）与计划包导入共用，保证两边的编号规则完全一致。
 *
 * **必须逐条顺序分配**，不能先把候选值丢给「按值建表」的解析器：
 * 包内两个不同 id 可能 sanitize 成同一个候选值（`"Page A"` 与 `"page-a"` 都变 `page-a`），
 * 按值建表会让它们塌成同一个最终 id，两个节点互相覆盖（设计 D03）。
 * 这里用 `used` 集合逐条推进，第 2 个同类候选自然拿到 `-n2`。
 */
function resolveNodeIdMap(
  originalIds: Iterable<string>,
  existingIds: Set<string>,
  idPrefix?: string,
): Map<string, string> {
  const used = new Set(existingIds);
  const idMap = new Map<string, string>();

  for (const originalId of originalIds) {
    const prefixed = idPrefix ? `${idPrefix}${originalId}` : originalId;
    const candidate = NODE_ID_RE.test(prefixed) ? prefixed : sanitizeId(prefixed);

    let resolved = candidate;
    if (used.has(resolved)) {
      let suffix = 2;
      while (used.has(`${resolved}-n${suffix}`)) {
        suffix++;
        if (suffix > ID_SUFFIX_LIMIT) {
          throw new Error(
            `导入失败：节点 ID "${originalId}" 的 -n2…-n${ID_SUFFIX_LIMIT} 已被占满，请更换 ID 前缀后重试`,
          );
        }
      }
      resolved = `${resolved}-n${suffix}`;
    }

    // Fail fast instead of writing invalid IDs to disk that will be rejected by the route layer.
    if (!NODE_ID_RE.test(resolved)) {
      throw new Error(
        `导入失败：节点 ID "${originalId}" 解析为 "${resolved}" 后不符合格式要求（仅允许小写字母和连字符，每段以字母开头），请修改 ID 前缀或联系开发者`,
      );
    }

    used.add(resolved);
    idMap.set(originalId, resolved);
  }

  return idMap;
}

/** Remap a node's internal references according to idMap */
/**
 * 重写计划包里一个页面节点（设计 §3.4）：
 * - `parent` 一律改挂容器（包内页-页的原 `children` 关系**丢弃**，容器顺序才是权威）；
 * - `children` 清空（顺序由容器的 `children` 表达）；
 * - `relations` 包内边保留、包外边剔除（与 forkSubtree 同语义：不静默留野指针）；
 * - `status` 归零为未访问（导入的是"待学"内容，不是别人学到一半的状态）。
 *
 * `originalId` 是 ZIP 目录名（`nodes/{id}/…`，也是 `id_map` 的键），**必须**用它查表而不是
 * `node.id`：包内 node.json 的 id 字段与目录名不一致时（手工/损坏包），按 `node.id` 查不到映射，
 * 会把节点写到与 html 不同的目录、容器 children 指向不存在的节点。
 */
function remapImportedPageNode(
  node: KnowledgeNode,
  originalId: string,
  idMap: Map<string, string>,
  containerId: string,
): KnowledgeNode {
  const remapped = { ...node };
  remapped.id = idMap.get(originalId) ?? originalId;
  remapped.parent = containerId;
  remapped.children = [];
  remapped.relations = node.relations
    .map((r) => idMap.get(r))
    .filter((r): r is string => r !== undefined);
  remapped.status = "unvisited";
  return remapped;
}

/** Remap a node's internal references according to idMap.
 * `originalId` 是 ZIP 目录名（`nodes/{id}/…`，也是 `id_map` 的键），必须用它查表而不是
 * `node.id`：包内 node.json 的 id 字段与目录名不一致时（手工/损坏包），按 `node.id` 查不到映射，
 * 会把节点写到与 html 不同的目录（与计划包 `remapImportedPageNode` 同理）。 */
function remapNode(
  node: KnowledgeNode,
  originalId: string,
  idMap: Map<string, string>,
  newParentId?: string,
): KnowledgeNode {
  const remapped = { ...node };
  remapped.id = idMap.get(originalId) ?? originalId;

  if (newParentId !== undefined) {
    remapped.parent = newParentId === "root" ? undefined : newParentId;
  } else if (node.parent) {
    remapped.parent = idMap.get(node.parent) ?? undefined;
  }

  remapped.children = node.children
    .map((c) => idMap.get(c))
    .filter((c): c is string => c !== undefined);

  // Remove relations that point outside the package
  remapped.relations = node.relations
    .map((r) => idMap.get(r))
    .filter((r): r is string => r !== undefined);

  // V15: link 永远是叶子 —— 脏包里 link 若带 children，直接清零（读侧/展示侧不再替它兜底）。
  if (isLinkNode(remapped)) {
    remapped.children = [];
  }

  // V15: link_target 同 rule —— 目标在包内跟新 id，目标在包外保持原值（不断链；
  // 缺 target 的落盘后由 forkSubtree 的 orphan 收口置灰，见 §8 C）。
  remapped.link_target =
    node.link_target == null ? null : (idMap.get(node.link_target) ?? node.link_target);

  return remapped;
}

/** Topological sort: parents before children.
 * 显式栈迭代（不用递归：极深 parent 链会 RangeError 爆栈，与 plan-links 同注释）。
 * 缺父节点直接跳过（孤儿照常落盘；forkSubtree 内另行 logWarn 留痕）。
 * 导出供单测锁定深链与成环语义。 */
export function topologicalSort(pkg: ParsedSharePackage): string[] {
  const ids = [...pkg.nodes.keys()];
  const result: string[] = [];
  const visited = new Set<string>();

  for (const root of ids) {
    if (visited.has(root)) continue;
    visited.add(root);
    const stack: Array<{ id: string; parentPushed: boolean }> = [{ id: root, parentPushed: false }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const entry = pkg.nodes.get(top.id);
      const parent = entry?.node.parent;
      if (!top.parentPushed && parent && pkg.nodes.has(parent) && !visited.has(parent)) {
        top.parentPushed = true;
        visited.add(parent);
        stack.push({ id: parent, parentPushed: false });
      } else {
        stack.pop();
        result.push(top.id);
      }
    }
  }

  return result;
}
