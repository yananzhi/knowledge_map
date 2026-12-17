import { z } from "zod";
import { NoteAssetPathSchema } from "./notes.js";

/**
 * Share / export-import schemas.
 *
 * The export/import transport format is a ZIP archive (not JSON). Inside the
 * ZIP, the on-disk file structure is preserved:
 *   manifest.json                 — metadata (ShareZipManifest)
 *   nodes/{nodeId}/node.json      — structural node data (no mastery)
 *   nodes/{nodeId}/*.html         — page HTML files
 *
 * The manifest only carries metadata required to re-import the package into a
 * different tree (root id(s), data version for schema resolution, export time).
 */

/**
 * 包类型标记。
 * - `subtree`：现状的纯知识子树包（缺省值，旧包一律按它解析）
 * - `plan`：纯学习计划包（只有 plan.json，无 nodes/）
 * - `plan-with-pages`：计划 + 计划内页面（plan.json + nodes/，页面编号表见 page_ids）
 */
export const PlanPackageKind = z.enum(["subtree", "plan", "plan-with-pages"]);
export type PlanPackageKind = z.infer<typeof PlanPackageKind>;

/** V15 软链接导出模式（?link_mode=，默认 keep）。
 * - `keep`：link 原样进包（`link_target` 保留），导入走 §8.1 A–D；
 * - `materialize`：link 就地换成独立真节点（浅拷目标单节点页面，不拷子孙）；
 * - `skeleton`：link 退化为空知识节点（`link_target=null`，无页面，不留溯源）。
 * 包裹格式不变（CURRENT_FORMAT_VERSION 不升），纯货物处理差异。 */
export const LinkExportMode = z.enum(["keep", "materialize", "skeleton"]);
export type LinkExportMode = z.infer<typeof LinkExportMode>;

/** Read-only export preview; package_digest must be sent back to the export request. */
export const ShareExportPreviewSchema = z.object({
  root_id: z.string(),
  root_ids: z.array(z.string()).optional(),
  link_mode: LinkExportMode,
  package_digest: z.string().regex(/^[a-f0-9]{64}$/),
  node_count: z.number().int().nonnegative(),
  html_count: z.number().int().nonnegative(),
  note_count: z.number().int().nonnegative(),
  note_asset_count: z.number().int().nonnegative(),
  missing_note_assets: z.number().int().nonnegative(),
  external_note_images: z.number().int().nonnegative(),
  link_count: z.number().int().nonnegative(),
  materialized_count: z.number().int().nonnegative(),
  skeleton_count: z.number().int().nonnegative(),
  entry_count: z.number().int().nonnegative(),
  total_bytes: z.number().int().nonnegative(),
  plan_id: z.string().optional(),
  with_pages: z.boolean().optional(),
  page_count: z.number().int().nonnegative().optional(),
  dead_links: z.number().int().nonnegative().optional(),
  downgraded: z.boolean().optional(),
  note: z.string().optional(),
}).strict();
export type ShareExportPreview = z.infer<typeof ShareExportPreviewSchema>;

/** A note image entry actually packaged under one node's `assets/` directory. */
export const ShareNoteAssetEntrySchema = z.object({
  path: NoteAssetPathSchema.refine(
    (value) => /^\.\/assets\/[^/]+$/.test(value),
    "Share note assets must be one-level files under ./assets/",
  ),
  byte_length: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type ShareNoteAssetEntry = z.infer<typeof ShareNoteAssetEntrySchema>;

/**
 * One note's manifest entry (format v4+). `assets` lists only image files
 * present in the ZIP; references kept without bytes are counted separately.
 */
export const ShareNoteEntrySchema = z.object({
  node_id: z.string().min(1),
  markdown_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  markdown_bytes: z.number().int().nonnegative().optional(),
  assets: z.array(ShareNoteAssetEntrySchema),
  missing_asset_count: z.number().int().nonnegative(),
  external_image_count: z.number().int().nonnegative(),
}).strict();
export type ShareNoteEntry = z.infer<typeof ShareNoteEntrySchema>;

/** Metadata file inside the export ZIP (`manifest.json`). */
export const ShareZipManifestSchema = z.object({  /** ZIP format version (independent of node data version). Migrators key off this. */
  format_version: z.number().int().min(1).default(1),
  /** Data version at export time — used to pick the node.json schema on import. */
  data_version: z.number().int().min(1).default(1),
  /** Subtree mode: the exported node id. Full-map mode: the literal "root".
   *  Plan packages use a placeholder `plan:{planId}` so legacy root handling stays total. */
  root_id: z.string(),
  /** Top-level node ids in full-map mode (root_id === "root"). Absent in subtree mode. */
  root_ids: z.array(z.string()).optional(),
  /** Package kind — absent means `subtree` (every package written before v2). */
  kind: PlanPackageKind.default("subtree"),
  /** Plan id — required for every non-subtree package (enforced below). */
  plan_id: z.string().optional(),
  /** Exported page ids, in export order — required for `plan-with-pages` (may be empty). */
  page_ids: z.array(z.string()).optional(),
  exported_at: z.string().datetime(),
  /** Optional app version, for diagnostics only. */
  app_version: z.string().optional(),
  /** V15 link 处理模式（缺省=keep，老包兼容；format_version 不变）。 */
  link_mode: LinkExportMode.default("keep"),
  /** materialize 模式下被就地换成真节点的原 link id（导入侧仅做展示统计）。 */
  materialized_ids: z.array(z.string()).optional(),
  /** skeleton 模式下退化为空节点的原 link id（无溯源，仅计数）。 */
  skeleton_ids: z.array(z.string()).optional(),
  /** Format v4+: notes whose Markdown and image bytes travel in this package. */
  notes: z.array(ShareNoteEntrySchema).default([]),
}).superRefine((manifest, ctx) => {
  // 计划包必须能指名道姓地说出装的是哪个计划
  if (manifest.kind !== "subtree" && !manifest.plan_id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `无效计划包：kind=${manifest.kind} 时必须提供 plan_id`,
    });
  }
  // 含页面包必须给出页面编号表（允许空数组：结构上"声明了没有页面"与"忘了写"是两回事）
  if (manifest.kind === "plan-with-pages" && manifest.page_ids === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "无效计划包：kind=plan-with-pages 时必须提供 page_ids（可为空数组）",
    });
  }
  // root_id 与 kind 交叉校验：子树包不得挂计划占位，计划包必须指名自己的计划
  if (manifest.kind === "subtree" && manifest.root_id.startsWith("plan:")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `无效分享包：kind=subtree 时 root_id 不得为计划占位（得 ${manifest.root_id}）`,
    });
  }
  if (
    manifest.kind !== "subtree" &&
    manifest.plan_id !== undefined &&
    manifest.root_id !== `plan:${manifest.plan_id}`
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `无效计划包：root_id 应为 plan:${manifest.plan_id}（得 ${manifest.root_id}）`,
    });
  }
});


export type ShareZipManifest = z.infer<typeof ShareZipManifestSchema>;

/** Import preview result */
export const ImportPreviewSchema = z.object({
  root_id: z.string(),
  /** Top-level node IDs in full-map mode. Absent in subtree mode. */
  root_ids: z.array(z.string()).optional(),
  root_label: z.string(),
  node_count: z.number(),
  html_count: z.number(),
  conflicts: z.array(z.string()),
  proposed_id_map: z.record(z.string(), z.string()),
  /** V15：包内软链接数（keep 模式；materialize/skeleton 包为 0） */
  link_count: z.number().int().min(0).optional(),
  /** V15：导出时已展开为实体的引用数 */
  materialized_count: z.number().int().min(0).optional(),
  /** V15：导出时已去页成空节点的引用数 */
  skeleton_count: z.number().int().min(0).optional(),
  /** D8：包内笔记数及其实际图片/缺失图片/外链统计。 */
  note_count: z.number().int().min(0).optional(),
  note_asset_count: z.number().int().min(0).optional(),
  missing_note_assets: z.number().int().min(0).optional(),
  external_note_images: z.number().int().min(0).optional(),
  /** F06：本次预览的目标地图（V1 显式地址；旧布局/旧客户端可缺省）。 */
  target_map_id: z.string().optional(),
  target_map_name: z.string().optional(),
  /** F06：预览时选择的父节点（root 或节点 id）。 */
  parent_id: z.string().optional(),
  /** F06：ZIP 内容摘要；导入时服务端重算并比对。 */
  package_digest: z.string().optional(),
  /** F06：预览令牌与操作记录 ID；导入时回传。 */
  preview_token: z.string().optional(),
  operation_id: z.string().optional(),
  /** F06：旧包里被忽略的个人学习记录文件数 / 条目数。 */
  ignored_personal_files: z.number().int().min(0).optional(),
  ignored_personal_entries: z.number().int().min(0).optional(),
  /** F06：包内引用到包外节点的 id（去重；导入后这些引用会断开或保留原值）。 */
  external_refs: z.array(z.string()).optional(),
});

export type ImportPreview = z.infer<typeof ImportPreviewSchema>;

/** Fork/import result */
export const ForkResultSchema = z.object({
  id_map: z.record(z.string(), z.string()),
  imported_count: z.number(),
  html_count: z.number(),
  /** Labels of the top-level imported node(s), for user-facing messages. */
  root_labels: z.array(z.string()).optional(),
  /** V15：落盘的软链接数 */
  link_count: z.number().int().min(0).optional(),
  /** V15：目标缺失而置灰的孤儿 link 数（_orphan.json，补齐目标后自动恢复） */
  orphan_link_count: z.number().int().min(0).optional(),
  /** D8：实际导入的笔记/资源统计（与预览口径一致）。 */
  note_count: z.number().int().min(0).optional(),
  note_asset_count: z.number().int().min(0).optional(),
  missing_note_assets: z.number().int().min(0).optional(),
  external_note_images: z.number().int().min(0).optional(),
});

export type ForkResult = z.infer<typeof ForkResultSchema>;

// ---------------------------------------------------------------------------
// 学习计划包：导入预览与导入结果（设计 §3.1，Step 3/5 共用）
// ---------------------------------------------------------------------------

/**
 * 计划包导入预览。
 *
 * **所有计划字段都是 optional**：服务端只在计划包响应里带这些字段，
 * 子树包响应沿用老契约一个都不带（零回归）。消费端把 `kind` 缺省当 `subtree` 处理
 * （设计 §4.3「老包无 kind 即 subtree」）——用 optional 而不是 `.default("subtree")`，
 * 是因为这些 schema 描述的是**响应线格式**，写成必填会和真实报文对不上。
 *
 * `dead_links` 为“被置空的计划链接**条目数**”（非去重链接数）：同一页被两处引用、
 * 两处都变纯文本时计 2。与导入结果口径一致，预览与导入用同一 `idMap` 计算。
 */
export const PlanImportPreviewSchema = ImportPreviewSchema.extend({
  kind: PlanPackageKind.optional(),
  /** 计划目标（用户可读） */
  plan_goal: z.string().optional(),
  /** 计划当前状态（probing/active/…） */
  plan_status: z.string().optional(),
  /** 计划内概念条目数 */
  plan_concept_count: z.number().optional(),
  /** 计划内综合应用条目数 */
  plan_application_count: z.number().optional(),
  /** 计划内向外连接条目数 */
  plan_extension_count: z.number().optional(),
  /** 计划编号动作预判：`new-id` = 与进行中计划重名或 id 相撞，将新建编号 */
  plan_id_action: z.enum(["reuse-id", "new-id"]).optional(),
  /** 导入后将被置空的计划链接条目数（变纯文本），与导入结果 `dead_links` 同口径 */
  dead_links: z.number().int().min(0).default(0),
  /** 传入的 parent_id 不存在、导入将回退到根时为 true（预览预告，导入结果同名字段为准） */
  parent_fallback: z.boolean().optional(),
});

export type PlanImportPreview = z.infer<typeof PlanImportPreviewSchema>;

/**
 * 计划包导入结果（同上：计划字段一律 optional，子树包响应不带）。
 * 两个计数是**锁内实际数**（设计 C11：预览数仅供展示，结果数才作准）。
 */
export const PlanForkResultSchema = ForkResultSchema.extend({
  kind: PlanPackageKind.optional(),
  /** 最终落盘的计划编号（可能与包内不同——重名时新建） */
  plan_id: z.string().optional(),
  /** 最终落盘的计划目标（重名时会带日期后缀） */
  plan_goal: z.string().optional(),
  /** 含页面包的容器节点编号 */
  container_id: z.string().optional(),
  /** 父节点不存在而回退到根时为 true（前端据此告知用户） */
  parent_fallback: z.boolean().optional(),
  /** 包外/缺失而置为 undefined 的计划链接条目数（变纯文本） */
  dead_links: z.number().optional(),
  /** 因冲突改名（含 id_prefix）的页面数 */
  renamed_pages: z.number().optional(),
});

export type PlanForkResult = z.infer<typeof PlanForkResultSchema>;
