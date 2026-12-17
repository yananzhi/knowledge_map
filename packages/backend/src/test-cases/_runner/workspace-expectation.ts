/**
 * P1-7：workspace 终态声明（声明式终态，收紧 real 断言）。
 *
 * 动因：real 用例过去靠"树搜索兜底存在性"（找到个 html 就算过），未声明的
 * 副作用（多建文件、换显示页、残留 _validation.json 等）全漏过。本模块做
 * harness 式 workspace 快照比对：存在 + 不存在 + 关键文件 byte-identical，
 * 未声明的文件即红。
 *
 * 作用域说明：
 * - 比对根 = runCase 写盘的用户目录（getUserDir(result)），递归枚举全部文件
 *   （相对路径、posix 分隔、排序）。
 * - 天然挥发的文件（会话/trace/日志/运行快照/配置）由 DEFAULT_IGNORES 排除，
 *   不在声明里也不算红——要的就是"业务终态干净"，不是"运行时无痕"。
 * - `identical` 只适用于确定性文件（node.json/mastery.json/map.json 等无时间戳
 *   文件；profile.json/sessions 一律不进 identical）。
 * - LLM 自由度：节点 id/文件名可能是模型现编的（real 真机），用 presentGlobs
 *   做结构性声明（如 nodes 下某节点的 node.json）；回放下则与精确路径等价。
 *   spec 本身与模式无关——同一份声明在回放与真机下都应成立（模糊不断言具体文案）。
 *
 * 纯 I/O + 纯比较：keyless 可测（ temp 目录搭终态即可，不需 LLM）。
 */
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";

export interface WorkspaceExpectation {
  /** 必须存在的精确相对路径。 */
  present?: readonly string[];
  /** 每个 glob 至少命中一个文件（`*` 不跨 `/`，`**` 跨目录）。 */
  presentGlobs?: readonly string[];
  /** 必须不存在的精确相对路径。 */
  absent?: readonly string[];
  /** 必须零命中的 glob。 */
  absentGlobs?: readonly string[];
  /** 相对路径 → 期望 UTF-8 全文（byte-identical）。 */
  identical?: Readonly<Record<string, string>>;
  /** 追加到默认忽略之外的 glob（从 extras 检测中豁免）。 */
  ignoreGlobs?: readonly string[];
}

/**
 * 默认忽略：运行时挥发物（会话/trace/日志/快照）与机密/配置。
 * 注意 config.json 含真实 api_key——永不对其做 identical，只能 ignore。
 */
export const DEFAULT_WORKSPACE_IGNORES: readonly string[] = [
  "config.json",
  "profile.json",
  "run-result.json",
  "chat-sessions/**",
  "sessions/**",
  "traces/**",
  "raw-logs/**",
  "llm-raw-logs/**",
  // 视觉审核报告（每个节点目录一份）。与 traces/** 同为**运行时产物**：
  // 由 pipeline 在审核后写入，随节点目录一起删，不参与业务终态断言。
  // ⚠️ 必须在这里登记——`_validation.json` 的教训（§17.5 E-6）正是
  // "只写不读 + 未登记 ⇒ 被测试当成未声明污染"，每个 real 用例都要额外声明它。
  "**/_visual_review.json",
  "**/.DS_Store",
];

export async function listWorkspaceFiles(userDir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    const entries = await fse.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), relPath);
      else if (e.isFile()) out.push(relPath);
    }
  }
  await walk(userDir, "");
  return out.sort();
}

/** 极简 glob：只支持 `*`（不跨 /）与 `**`（跨目录），其余按字面匹配。 */
export function globToRegExp(glob: string): RegExp {
  const parts = glob.split("**").map((chunk) =>
    chunk.split("*").map((s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("[^/]*"),
  );
  return new RegExp(`^${parts.join(".*")}$`);
}

/** 首个不同行（1-based），全等返回 -1。 */
function firstDiffLine(a: string, b: string): number {
  const al = a.split("\n");
  const bl = b.split("\n");
  const n = Math.max(al.length, bl.length);
  for (let i = 0; i < n; i++) {
    if (al[i] !== bl[i]) return i + 1;
  }
  return -1;
}

export async function assertFinalWorkspace(
  userDir: string,
  spec: WorkspaceExpectation,
): Promise<void> {
  const actual = await listWorkspaceFiles(userDir);
  const actualSet = new Set(actual);
  const problems: string[] = [];
  const present = spec.present ?? [];
  const identical = spec.identical ?? {};
  const ignores = [...DEFAULT_WORKSPACE_IGNORES, ...(spec.ignoreGlobs ?? [])];
  const ignored = (p: string): boolean => ignores.some((g) => globToRegExp(g).test(p));

  for (const p of present) {
    if (!actualSet.has(p)) problems.push(`missing: ${p}`);
  }
  for (const g of spec.presentGlobs ?? []) {
    const re = globToRegExp(g);
    if (!actual.some((f) => re.test(f))) problems.push(`glob matched nothing: ${g}`);
  }
  for (const p of spec.absent ?? []) {
    if (actualSet.has(p)) problems.push(`must be absent: ${p}`);
  }
  for (const g of spec.absentGlobs ?? []) {
    const re = globToRegExp(g);
    const hit = actual.filter((f) => re.test(f));
    if (hit.length > 0) problems.push(`must be absent (${g}): ${hit.slice(0, 5).join(",")}`);
  }
  for (const [p, expected] of Object.entries(identical)) {
    if (!actualSet.has(p)) {
      problems.push(`missing (identical): ${p}`);
      continue;
    }
    const real = await fse.readFile(path.join(userDir, ...p.split("/")), "utf-8");
    if (real !== expected) {
      problems.push(`content differs: ${p} (first diff L${firstDiffLine(expected, real)})`);
    }
  }
  const covered = (p: string): boolean =>
    present.includes(p) ||
    Object.prototype.hasOwnProperty.call(identical, p) ||
    ignored(p) ||
    (spec.presentGlobs ?? []).some((g) => globToRegExp(g).test(p));
  const extras = actual.filter((f) => !covered(f));
  if (extras.length > 0) {
    problems.push(`undeclared files (${extras.length}): ${extras.slice(0, 20).join(",")}`);
  }

  assert.ok(
    problems.length === 0,
    `workspace mismatch in ${userDir}:\n- ${problems.join("\n- ")}`,
  );
}
