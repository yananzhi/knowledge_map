/**
 * Pure-function data migration layer.
 *
 * Each function transforms a raw JSON object for one version step.
 * No file system, no _version stamping — just field transformations.
 * Used by both IO migrators (disk) and ZIP import (in-memory).
 */

import {
  CURRENT_DATA_VERSION,
  LEGACY_NODE_STATUS_MAP,
  LLMConfigSchema,
  isThinkingLevelAllowed,
  normalizeThinkingModelKey,
  type ThinkingEffortLevel,
} from "@knowledge-world/shared";

// --- Pure-function node.json migration: per-version steps ---

/** Pure-function node.json migration: V1→V2 (status mapping, remove pages) */
export function upgradeNodeV1toV2(raw: Record<string, unknown>): Record<string, unknown> {
  const result = { ...raw };
  if (typeof result.status === "string" && result.status in LEGACY_NODE_STATUS_MAP) {
    result.status = LEGACY_NODE_STATUS_MAP[result.status as string];
  }
  if ("pages" in result) {
    delete result.pages;
  }
  return result;
}

/** Pure-function node.json migration: V2→V3 (no node.json structural change) */
export function upgradeNodeV2toV3(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** Pure-function node.json migration: V3→V4 (no node.json structural change) */
export function upgradeNodeV3toV4(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** Pure-function node.json migration: V4→V5 (no node.json structural change) */
export function upgradeNodeV4toV5(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** Pure-function node.json migration: V5→V6 (no node.json structural change) */
export function upgradeNodeV5toV6(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** Pure-function node.json migration: V6→V7 (no node.json structural change).
 *  The guidance.json→node.json.guidance merge happens in the IO migrator
 *  (migrateV6ToV7), which has filesystem access. The pure-function layer only
 *  transforms the node.json object itself, so it is a no-op here. */
export function upgradeNodeV6toV7(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** Pure-function node.json migration: V7→V8 (no node.json structural change).
 *  V8 adds `language` field to config.json; node.json is unchanged. */
export function upgradeNodeV7toV8(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** V8 → V9: node.json 无结构变化（self_check_mode 是 config 层字段，与 node 无关）。
 *  纯函数占位，仅用于 upgradeNodeDataToCurrent 的 migrator 链不断裂。 */
export function upgradeNodeV8toV9(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** V9 → V10: node.json 无结构变化（版本号对齐迁移）。
 *  纯函数占位，仅用于 upgradeNodeDataToCurrent 的 migrator 链不断裂。 */
export function upgradeNodeV9toV10(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** V10 → V11: node.json 无结构变化（v11 是 config.json 的 LLM protocol/proxy_url schema
 *  扩展 + 版本号对齐迁移）。纯函数占位，仅用于 migrator 链不断裂。 */
export function upgradeNodeV10toV11(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** V11 → V12: node.json 无结构变化（v12 是 config.json 的 LLM openai_store schema
 *  扩展 + 版本号对齐迁移）。纯函数占位，仅用于 migrator 链不断裂。 */
export function upgradeNodeV11toV12(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** V12 → V13: node.json 无结构变化（v13 删除 content_gen.batch_mode /
 *  guided_learning 旧开关字段 + 版本号对齐迁移，Phase6 平台化）。
 *  纯函数占位，仅用于 migrator 链不断裂。 */
export function upgradeNodeV12toV13(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** V13 → V14: node.json **新增字段** `primary_html_file`（显式页面绑定）。
 *
 *  ⚠️ 这里**只能 no-op**：纯 migrator 没有 fs，算不出"派生主文件"
 *  （= `pickPrimaryHtmlFile(磁盘顶层 html, nodeId)`）。
 *  存量回填必须在**节点写盘之后**由 `backfillPrimaryHtmlFile` 完成
 *  （`data-migrators.upgradeUserData` / `share-service.forkSubtree` 各调一次）。
 *  见 plan/tmp/2026-09-19-primary-binding-field-design.md §5 ②。 */
export function upgradeNodeV13toV14(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** V14 → V15: node.json **新增字段** `link_target`（软链接指针，见 plan/softlink）。
 *
 *  与 V13→V14 同理**只能 no-op**：缺字段时 `KnowledgeNodeSchema` 的
 *  `.default(null)` 在解析期自动补齐（真节点语义），无需字段级改写。
 *  纯函数链不断裂即可（`upgradeNodeDataToCurrent` 按版本逐跳调用）。 */
export function upgradeNodeV14toV15(raw: Record<string, unknown>): Record<string, unknown> {
  return raw;
}

/** V18 → V19: 题页统一为 page:quiz，移除 page:exercise。 */
export function upgradeNodeV18toV19(raw: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...raw, _version: 19 };
  if (next.node_type === "page:exercise") {
    next.node_type = "page:quiz";
  }
  return next;
}

/** node.json pure-function migration registry — keyed by source version */
const nodeDataMigrators: Record<number, (raw: Record<string, unknown>) => Record<string, unknown>> = {
  1: upgradeNodeV1toV2,
  2: upgradeNodeV2toV3,
  3: upgradeNodeV3toV4,
  4: upgradeNodeV4toV5,
  5: upgradeNodeV5toV6,
  6: upgradeNodeV6toV7,
  7: upgradeNodeV7toV8,
  8: upgradeNodeV8toV9,
  9: upgradeNodeV9toV10,
  10: upgradeNodeV10toV11,
  11: upgradeNodeV11toV12,
  12: upgradeNodeV12toV13,
  13: upgradeNodeV13toV14,
  14: upgradeNodeV14toV15,
  15: raw => ({ ...raw, _version: 16 }),
  // V16 to V17 adds a node type; legacy nodes gain no note-specific fields.
  16: raw => ({ ...raw, _version: 17 }),
  // V18 tree repair runs on the map as a whole. A ZIP node retains its V17 fields.
  17: raw => ({ ...raw, _version: 18 }),
  // V19 merges page:exercise into page:quiz.
  18: upgradeNodeV18toV19,
  19: raw => ({ ...raw, _version: 20 }),
};

/**
 * Upgrade a single node.json data object from `fromVersion` to CURRENT_DATA_VERSION
 * using pure-function migrations (no file system dependency).
 *
 * Used by ZIP import to migrate old-version node data in memory.
 * Also used internally by the IO migrators for field-level transformations.
 *
 * @param raw - Raw node.json object
 * @param fromVersion - Source data version
 * @returns Migrated object with _version = CURRENT_DATA_VERSION
 * @throws Error if fromVersion > CURRENT_DATA_VERSION or migrator is missing
 */
export function upgradeNodeDataToCurrent(
  raw: Record<string, unknown>,
  fromVersion: number,
): Record<string, unknown> {
  if (fromVersion > CURRENT_DATA_VERSION) {
    throw new Error(`cannot upgrade from future version ${fromVersion} (current: ${CURRENT_DATA_VERSION})`);
  }
  let result = { ...raw };
  let v = fromVersion;
  while (v < CURRENT_DATA_VERSION) {
    const migrator = nodeDataMigrators[v];
    if (!migrator) {
      throw new Error(`missing node data migrator for V${v}→V${v + 1}`);
    }
    result = migrator(result);
    v++;
  }
  result._version = CURRENT_DATA_VERSION;
  return result;
}

// --- Lazy single-object migrations (no _version stamping) ---

/**
 * Single-node lazy migration: applies field-level transformations to a raw
 * node.json object without touching _version. Used as a safety net in readNode
 * when eager migration hasn't reached a particular node yet.
 */
export function upgradeSingleNodeData(raw: Record<string, unknown>): Record<string, unknown> {
  const result = { ...raw };

  if (typeof result.status === "string" && result.status in LEGACY_NODE_STATUS_MAP) {
    result.status = LEGACY_NODE_STATUS_MAP[result.status as string];
  }

  // V19: 题页统一为 page:quiz（lazy 安全网：迁移尚未到达时的旧节点也能被当前读侧理解）。
  if (result.node_type === "page:exercise") {
    result.node_type = "page:quiz";
  }

  // V15：link_target 空串无意义（合法 id 不可能为空串，见 isLinkNode 判负规则），
  // 归一化为 null = 真节点，避免脏数据（手工包/旧导入）的 link 性质静默丢失。
  if (result.link_target === "") {
    result.link_target = null;
  }

  if ("pages" in result) {
    delete result.pages;
  }

  return result;
}

/**
 * Single-config lazy migration: applies field-level transformations to a raw
 * config.json object without touching _version.
 */
export function upgradeSingleConfigData(raw: Record<string, unknown>): Record<string, unknown> {
  const result = { ...raw };

  if (result.llm && !result.llms) {
    const oldLlm = LLMConfigSchema.safeParse(result.llm);
    if (oldLlm.success) {
      result.llms = { default: oldLlm.data };
      result.active_llm = "default";
      delete result.llm;
    }
  }

  // Migrate deprecated multi-step mode to single-file
  const contentGen = result.content_gen as Record<string, unknown> | undefined;
  if (contentGen?.intro_generation_mode === "multi-step") {
    contentGen.intro_generation_mode = "single-file";
  }

  // Add page_generation_style if missing (lazy migration; Zod .default("diagram")
  // already covers new configs and round-trips via safeParse, this only fills in
  // the field for old configs that pre-date the setting).
  if (contentGen && contentGen.page_generation_style === undefined) {
    contentGen.page_generation_style = "diagram";
  }

  // Add visual_review_mode if missing (lazy migration, 同 page_generation_style).
  // ⚠️ 这里的默认值必须与 `shared/src/schemas/config.ts` 的 zod `.default()` 同值（"auto"）。
  // 两处是独立的默认值来源，值不一致会导致"新配置 vs 老配置"行为分叉；
  // 该不变量由 `config.test.ts` 的"两条默认值路径同值"用例锁死。
  if (contentGen && contentGen.visual_review_mode === undefined) {
    contentGen.visual_review_mode = "auto";
  }

  // `visual_review_llm` 是**可选**字段：缺席即"自动选一个支持图片的模型"，
  // 不需要补默认值。这里只做类型清洗：非字符串一律丢掉（防止手改 config 塞进
  // 对象/数字后 zod 解析失败，进而让整份配置回落成默认值）。
  // 带空白的字符串要 trim：`"  muse  "` 会让按名查找失败，用户看到"模型不存在"
  // 但它明明存在（审查修复 A15）。
  //
  // 注：此处**刻意不记日志**——本模块是纯函数且被**每次读配置**调用
  // （config-service 的 readConfig/readRawConfig），在读取路径上打日志会
  // 每次读都刷一条。清洗本身是幂等的，静默是这里的正确选择。
  if (contentGen && contentGen.visual_review_llm !== undefined) {
    const raw = contentGen.visual_review_llm;
    if (typeof raw !== "string") {
      delete contentGen.visual_review_llm;
    } else if (raw !== raw.trim()) {
      contentGen.visual_review_llm = raw.trim();
    }
  }

  // Add privacyPolicyAccepted if missing (V5 migration)
  if (result.privacyPolicyAccepted === undefined) {
    result.privacyPolicyAccepted = false;
  }

  // Add language if missing (V8 migration)
  if (result.language === undefined) {
    result.language = "zh-CN";
  }

  // Phase6 (V13): drop retired switches. Old files may carry
  // content_gen.batch_mode / guided_learning (B4/C6 hidden fallbacks);
  // the switches are deleted from the schema, scrub them here (idempotent)
  // so stale `true` values can never linger on disk. Zod also strips
  // unknown keys on parse; this keeps the stored file clean.
  if (contentGen && typeof contentGen === "object") {
    if ("batch_mode" in contentGen) {
      delete (contentGen as Record<string, unknown>).batch_mode;
    }
    if ("guided_learning" in contentGen) {
      delete (contentGen as Record<string, unknown>).guided_learning;
    }
  }

  // thinking_effort 脏值清洗（2026-10）：手改 config 塞进非法档位/未知模型组合时，
  // zod superRefine 会让整份配置解析失败、回落成默认值。这里提前删掉非法值
  // （仅内存清洗，不写盘；下次 UI 保存时自然覆写）。合法值原样保留。
  // 注：cast 安全——isThinkingLevelAllowed 内部是档位表 .includes()，
  // 非 enum 字符串只会返回 false，不会误放行。协议按配置值传，
  // responses 下 GPT 的 max 合法（不删）。
  const llms = result.llms as Record<string, Record<string, unknown>> | undefined;
  if (llms && typeof llms === "object") {
    for (const llm of Object.values(llms)) {
      if (!llm || typeof llm !== "object" || llm.thinking_effort === undefined) continue;
      const effort = llm.thinking_effort;
      const model = llm.model;
      // SDK 上限迁移：deepseek 存量 max 就地译为 xhigh（@ai-sdk/openai chat
      // reasoningEffort 到 xhigh 为止，max 发出去客户端抛错；网关认 xhigh，
      // 行为最接近用户原意；UI 已不再提供 max）。注意放删除判断之前。
      // P0-1：按归一化 key 比对，网关前缀写法（deepseek/xxx）同样翻译。
      if (typeof model === "string" && normalizeThinkingModelKey(model) === "deepseek-v4.1-flash" && effort === "max") {
        llm.thinking_effort = "xhigh";
        continue;
      }
      if (
        typeof effort !== "string" ||
        typeof model !== "string" ||
        !isThinkingLevelAllowed(
          model,
          effort as ThinkingEffortLevel,
          typeof llm.protocol === "string" ? llm.protocol : undefined,
        )
      ) {
        delete llm.thinking_effort;
      }
    }
  }

  return result;
}
