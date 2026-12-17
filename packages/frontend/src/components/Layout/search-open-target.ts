/**
 * search-open-target.ts — 内容搜索命中的"该打开哪一页"判定（纯函数，无 React / 无 IO）。
 *
 * 背景（bug md §2.8-A）：内容搜索的每条结果都带 `htmlFile`（后端按文件建索引），
 * 但前端点击时把它丢掉了 ⇒ 只高亮节点；用户随后从地图打开节点拿到的是**显示页**，
 * 于是"搜到 A 页、打开的是 B 页"。
 *
 * 本模块只负责"命中文件能不能打开、不能打开该退到哪"的判定，便于表驱动单测；
 * `useLayoutState.handleSearchContentSelect` 负责把判定结果落到 UI（打开 tab / 提示）。
 *
 * ⚠️ `isValidRootPageFileName` 必须与后端 `packages/backend/src/routes/pages.ts:8` 的
 * `ROOT_FILE_NAME_REGEX` 保持一致（两边都只校验**单层文件名**）。改一处要改另一处。
 */
import type { ContentSearchResult } from "../../services/api/index.js";
import { rewriteLegacyApiUrlForMap } from "../../services/map-scope.js";

/** 节点在"能不能打开某页"这件事上的最小视图（来自 `getNodesForSearch()` 的地图快照）。 */
export interface SearchTargetNodeView {
  label?: string;
  has_note?: boolean;
  html_file?: string;
  html_files?: string[];
}

/** 与 `packages/backend/src/routes/pages.ts:8` 的 `ROOT_FILE_NAME_REGEX` 一致（单层文件名，恰好一个点）。 */
const ROOT_FILE_NAME_REGEX = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/;

export function isValidRootPageFileName(name: string): boolean {
  return ROOT_FILE_NAME_REGEX.test(name);
}

export type SearchOpenDecision =
  | { kind: "open-hit"; htmlFile: string }
  | {
      kind: "confirm-hit";
      htmlFile: string;
      reason: "not-in-snapshot" | "invalid-name" | "unknown-snapshot";
    }
  | { kind: "fallback-display"; displayFile: string; requested: string }
  | { kind: "no-page"; requested: string; nodeGone: boolean };

/**
 * BE-2 判定表（严格按此顺序）：
 *   #6 节点已从地图消失        → no-page(nodeGone)
 *   #2 htmlFile === 显示页     → open-hit
 *   #1 htmlFile 在 html_files  → open-hit
 *   #3 名字不合法 / 不在快照 / 快照缺字段 → confirm-hit（交上层做一次异步确认）
 * 说明：#1 故意排在"名字合法性"之前 —— 历史上有过双后缀文件（`.html.html`）**仍被写进
 * `html_files`** 的情况，那种文件由确认步骤去兜（而不是在这里直接判成不可用）。
 */
export function resolveSearchOpenTarget(input: {
  node: SearchTargetNodeView | undefined;
  htmlFile: string;
}): SearchOpenDecision {
  const { node, htmlFile } = input;

  if (!node) return { kind: "no-page", requested: htmlFile, nodeGone: true };

  if (node.html_file && node.html_file === htmlFile) {
    return { kind: "open-hit", htmlFile };
  }

  if (Array.isArray(node.html_files)) {
    if (node.html_files.includes(htmlFile)) return { kind: "open-hit", htmlFile };
    return { kind: "confirm-hit", htmlFile, reason: "not-in-snapshot" };
  }

  // html_files 字段缺失 / 非数组（旧载荷、历史预览树）——不轻易降级，交给确认步骤
  if (!isValidRootPageFileName(htmlFile)) {
    return { kind: "confirm-hit", htmlFile, reason: "invalid-name" };
  }
  return { kind: "confirm-hit", htmlFile, reason: "unknown-snapshot" };
}

/**
 * 把一次异步确认的结果吸收回判定（纯）：
 *   · 请求失败/超时 → fail-open 直接打开命中文件（宁可看到 404，也不要打开**错误的**页）
 *   · 确认存在      → 打开命中文件
 *   · 确认不存在    → 有显示页则退到显示页 + 提示；否则只提示
 */
export function applyConfirmResult(
  decision: Extract<SearchOpenDecision, { kind: "confirm-hit" }>,
  confirm: { ok: boolean; version: string | null },
  node: SearchTargetNodeView | undefined,
): SearchOpenDecision {
  if (!confirm.ok) return { kind: "open-hit", htmlFile: decision.htmlFile };
  if (confirm.version !== null) return { kind: "open-hit", htmlFile: decision.htmlFile };

  const display = node?.html_file;
  if (display) {
    return { kind: "fallback-display", displayFile: display, requested: decision.htmlFile };
  }
  return { kind: "no-page", requested: decision.htmlFile, nodeGone: false };
}

/** 供上层拼 URL 用（与既有 `useLayoutState` 的模板一致）。 */
export function searchHitPageUrl(userId: string, nodeId: string, htmlFile: string): string {
  return rewriteLegacyApiUrlForMap(`/api/pages/${userId}/${nodeId}/${htmlFile}`);
}

export type { ContentSearchResult };
