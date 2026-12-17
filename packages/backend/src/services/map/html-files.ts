/** HTML file discovery helpers for a node's on-disk directory.
 *
 *  These are pure filesystem helpers (no MapService state) shared by MapService
 *  and the agent tools that read node HTML. Extracted from map-service so the
 *  helper has a stable, dependency-free home.
 */
import fse from "fs-extra";

/** Return the first .html file in the node directory, or null. */
export async function findHtmlFile(nodeDir: string): Promise<string | null> {
  try {
    const files = await fse.readdir(nodeDir);
    return files.find((f) => f.endsWith(".html")) ?? null;
  } catch {
    return null;
  }
}

/** Return all .html files in the node directory, sorted by name (deterministic order). */
export async function findHtmlFiles(nodeDir: string): Promise<string[]> {
  try {
    const files = await fse.readdir(nodeDir);
    return files.filter((f) => f.endsWith(".html")).sort();
  } catch {
    return [];
  }
}

/** Pure form of the primary-file rule — the single source of truth for
 *  "which page does the user see".
 *  Priority: {nodeId}.html > first alphabetically > null.
 *
 *  Kept pure (no fs) so the write-side rule (html-target.ts) and the guard can
 *  reuse it verbatim: 展示主文件既可能被"写规范名"抢走，也可能被"新文件名排序
 *  靠前"抢走，两侧必须用同一条规则判断。 */
export function pickPrimaryHtmlFile(files: readonly string[], nodeId: string): string | null {
  if (files.length === 0) return null;
  const defaultName = `${nodeId}.html`;
  if (files.includes(defaultName)) return defaultName;
  return files[0];
}

/** Return the "primary" HTML file for a node.
 *  Priority: {nodeId}.html > first alphabetically > null */
export async function findPrimaryHtmlFile(
  nodeDir: string, nodeId: string, htmlFilesList?: string[]
): Promise<string | null> {
  const files = htmlFilesList ?? await findHtmlFiles(nodeDir);
  return pickPrimaryHtmlFile(files, nodeId);
}

/** 节点上"显式绑定页面"这件事的最小视图（见 V14 的 `primary_html_file`）。 */
export interface BoundPrimaryView {
  primary_html_file?: string | null;
  _version?: number;
}

/** 「用户看到哪一页」的**唯一事实来源**（V14+）：
 *   ① `primary_html_file` 是有效绑定（非空且该文件确实在磁盘上）⇒ 用它；
 *   ② 绑定为空 / 失效 / 老版本无该字段 ⇒ 回落派生规则 `pickPrimaryHtmlFile`。
 *
 *  ⚠️ 失效绑定**不抛错**：否则"文件被删/导入丢了文件"会让用户打不开节点。
 *  调用方（`readFullMap`）负责对失效绑定与半迁移状态（`_version>=14 && 有页面 && 字段为 null`）记 `logWarn`。 */
export function pickBoundOrDerivedPrimary(
  node: BoundPrimaryView,
  files: readonly string[],
  nodeId: string,
): string | null {
  const bound = node.primary_html_file;
  if (typeof bound === "string" && bound.length > 0 && files.includes(bound)) return bound;
  return pickPrimaryHtmlFile(files, nodeId);
}

/** 绑定是否"存在但失效"（用于可搜索的告警，不参与判定）。 */
export function isBoundPrimaryStale(node: BoundPrimaryView, files: readonly string[]): boolean {
  const bound = node.primary_html_file;
  return typeof bound === "string" && bound.length > 0 && !files.includes(bound);
}
