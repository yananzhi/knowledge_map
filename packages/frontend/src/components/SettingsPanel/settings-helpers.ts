import type { BuildInfo } from "../../services/api/index.js";

/**
 * Format the ISO-8601 build timestamp into the browser's local timezone with a
 * full date+time string (e.g. "2026/7/13 11:46:59"). Falls back to the raw
 * string for non-timestamp values like "unknown" or "dev" (build-info.ts
 * fallbacks) or any value Date can't parse — so the panel never shows
 * "Invalid Date".
 *
 * The backend keeps buildTime as ISO 8601 (UTC, with the literal T/Z markers)
 * for unambiguous cross-timezone parsing; only the display layer localizes it.
 *
 * Extracted from SettingsPanel.tsx — pure function, no state.
 */
export function formatBuildTime(buildTime: string): string {
  const parsed = new Date(buildTime);
  if (Number.isNaN(parsed.getTime())) {
    return buildTime;
  }
  return parsed.toLocaleString();
}

/** Re-exported for the AboutSection sub-component. */
export type { BuildInfo };

/**
 * 模型候选与输入查询的匹配档位,数值越小越靠前:
 * 0 完全相等 > 1 前缀 > 2 分隔符(-_./:)后边界 > 3 任意子串 > 4 不匹配。
 */
type ModelMatchTier = 0 | 1 | 2 | 3 | 4;

const MODEL_NAME_SEPARATORS = "-_./:";

function modelMatchTier(modelId: string, query: string): ModelMatchTier {
  const lower = modelId.toLowerCase();
  if (lower === query) return 0;
  if (lower.startsWith(query)) return 1;
  // 任一出现位置的前一个字符是分隔符 → 边界匹配(如 "chat" ↔ "deepseek-chat")
  let from = 0;
  while (true) {
    const idx = lower.indexOf(query, from);
    if (idx < 0) break;
    if (idx > 0 && MODEL_NAME_SEPARATORS.includes(lower[idx - 1])) return 2;
    from = idx + 1;
  }
  if (lower.includes(query)) return 3;
  return 4;
}

/**
 * 按 query 对模型候选排序:最优匹配置顶,不匹配的保留在末尾 —— 只排序,不过滤。
 * 同档位内保持原有相对顺序(显式下标 tiebreak,不依赖引擎 sort 稳定性);
 * 空/纯空白查询原样返回原列表。比较全程 toLowerCase + 字面 indexOf,
 * query 含正则元字符(如 "gpt-4.1")也按字面匹配,不会抛异常。
 */
export function rankModelsByQuery(models: string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return models;
  return models
    .map((id, index) => ({ id, index, tier: modelMatchTier(id, q) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map((entry) => entry.id);
}
