/**
 * store.ts — `_visual_review.json` 的生命周期（S3.5）。
 *
 * ## 谁写 / 谁读 / 何时失效 / 怎么清
 *
 * | 问题 | 答案 |
 * |---|---|
 * | **谁写** | `writeVisualReviewReport()` —— pipeline 每次跑完都写（**含跳过与降级**） |
 * | **谁读** | `readVisualReviewReport()`（本模块）。**S4 起真实消费方是 `hook.ts`**： 跳过/降级/结论全部会渲染进给用户的报告文本（`renderVisualReviewReport`）， 所以文件不是"只写不读" |
 * | **何时失效** | 节点页面重新生成时被覆盖（`updatedAt` 更新）；旧文件不需要单独清理 |
 * | **怎么清** | 随节点目录一起删（`nodes/{id}/` 被删/归档时自然带走），**不需要 GC** |
 *
 * ## 为什么"写跳过/降级状态"也是必须的
 * 用户看到"这个节点没被审核"时，必须能分清是**关了功能**、**自检没过**、
 * 还是**截图/模型失败**——否则无从下手。只写"审过了"的报告会让另外三种处境变成黑洞。
 *
 * ## ⚠️ E-6 的教训（§17.5）
 * `_validation.json` 的反面教材是"只写不读 + 不在 `DEFAULT_WORKSPACE_IGNORES` 里"，
 * 于是它成了测试眼里的**未声明污染**。本模块的对策：
 *  1. 提供 reader（不是只写）；
 *  2. 文件名登记进 `DEFAULT_WORKSPACE_IGNORES`（运行时产物，与 `traces/**` 同类）。
 */

import fse from "fs-extra";
import { atomicRename } from "../../../services/concurrency/atomic-rename.js";
import path from "node:path";
import { logWarn } from "../../../services/logger.js";
import type {
  VisualReviewOutcome,
  VisualReviewReport,
  VisualReviewResult,
} from "./types.js";

/** 报告文件名（节点目录内）。 */
export const VISUAL_REVIEW_REPORT_FILENAME = "_visual_review.json";

/** 节点目录：`{dataDir}/{userId}/nodes/{nodeId}`。 */
export function nodeDirOf(dataDir: string, userId: string, nodeId: string): string {
  return path.join(dataDir, userId, "nodes", nodeId);
}

/** 报告文件的绝对路径。 */
export function visualReviewReportPath(dataDir: string, userId: string, nodeId: string): string {
  return path.join(nodeDirOf(dataDir, userId, nodeId), VISUAL_REVIEW_REPORT_FILENAME);
}

/** 由 pipeline 结果构造可落盘的报告。 */
export function toReport(result: VisualReviewResult, now: Date = new Date()): VisualReviewReport {
  return {
    reportVersion: 1,
    nodeId: result.nodeId,
    status: statusForOutcome(result.outcome),
    outcome: result.outcome,
    findings: result.findings,
    fixedFindings: result.fixedFindings,
    fixRounds: result.fixRounds,
    notes: result.notes,
    ...(result.skipReason !== undefined ? { skipReason: result.skipReason } : {}),
    ...(result.degradeReason !== undefined ? { degradeReason: result.degradeReason } : {}),
    // ⚠️ 必须带上：降级报告里**最关键的原始错误摘要**就在这个字段，
    // 早先漏拷 ⇒ 盘上只剩 notes，`fix-failed`/`verify-failed` 的真因彻底丢失（审查发现）
    ...(result.degradeDetail !== undefined ? { degradeDetail: result.degradeDetail } : {}),
    updatedAt: now.toISOString(),
  };
}

/** outcome → status 的**唯一**映射（避免两者各写各的、写出自相矛盾的报告）。 */
export function statusForOutcome(outcome: VisualReviewOutcome): VisualReviewReport["status"] {
  if (outcome === "skipped") return "skipped";
  if (outcome === "degraded") return "degraded";
  return "reviewed";
}

/**
 * 写报告（**原子**：先写 tmp 再 rename）。
 *
 * 为什么必须原子：审核与页面生成可能并发（批量场景），
 * 直接 `writeJson` 是 truncate + 流式写，非原子——并发会写坏成 torn JSON
 * （`config-service.writeConfig` 已因同样的原因踩过坑）。
 *
 * @returns 写入成功与否；**失败不抛**（报告写不进去不该让审核结果失效）
 */
export async function writeVisualReviewReport(
  dataDir: string,
  userId: string,
  report: VisualReviewReport,
): Promise<boolean> {
  // 写之前也校验一次：status 与 outcome 是两个独立字段，绕过 toReport 直接构造
  // 能写出"status=reviewed + outcome=skipped"这种自相矛盾的报告（审查发现）。
  const bad = validateReportShape(report);
  if (bad !== null) {
    logWarn("visual-review: 拒绝写入结构不合法的 _visual_review.json", {
      userId,
      nodeId: report?.nodeId,
      bad,
    });
    return false;
  }

  const dir = nodeDirOf(dataDir, userId, report.nodeId);
  const target = path.join(dir, VISUAL_REVIEW_REPORT_FILENAME);
  // tmp 名必须带随机数：同进程同一毫秒的两次写会撞同一路径（审核与页面生成可能并发）
  const tmp = path.join(
    dir,
    `${VISUAL_REVIEW_REPORT_FILENAME}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  try {
    await fse.ensureDir(dir);
    await fse.writeJson(tmp, report, { spaces: 2 });
    // 2026-10-18 收口：原为手写 8×25ms 退避（EPERM/EBUSY/ENOTEMPTY/EACCES/EEXIST）。
    // 统一走 concurrency/atomic-rename.ts（1500ms 预算 + 抖动 + 到点大声抛），三种码已含在内。
    await atomicRename(tmp, target);
    return true;
  } catch (err) {
    logWarn("visual-review: 写 _visual_review.json 失败", {
      userId,
      nodeId: report.nodeId,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  } finally {
    await fse.remove(tmp).catch(() => undefined);
  }
}

/** 合法的 outcome 取值（**运行期**白名单，用于校验读到的盘上数据）。 */
const VALID_OUTCOMES: readonly string[] = ["pass", "fixed", "issues-remain", "skipped", "degraded"];
const VALID_STATUSES: readonly string[] = ["reviewed", "skipped", "degraded"];

/**
 * 读报告。
 *
 * @returns 文件不存在 / 损坏 / 结构不认识 → `null`（**不抛**）
 *
 * ⚠️ 校验必须做到**字段级**：只查三个顶层字段就 `as VisualReviewReport`
 * 会让盘上"status 是数字""findings 不是数组"这类损坏原样通过，
 * 下游一句 `report.findings.length` 就 TypeError（审查发现）。
 */
export async function readVisualReviewReport(
  dataDir: string,
  userId: string,
  nodeId: string,
): Promise<VisualReviewReport | null> {
  const p = visualReviewReportPath(dataDir, userId, nodeId);
  try {
    if (!(await fse.pathExists(p))) return null;
    const raw = (await fse.readJson(p)) as unknown;
    const bad = validateReportShape(raw);
    if (bad !== null) {
      logWarn("visual-review: _visual_review.json 结构不合法，按无报告处理", { userId, nodeId, bad });
      return null;
    }
    return raw as VisualReviewReport;
  } catch (err) {
    // 损坏的 JSON 不能让读者崩（页面照常打开，只是看不到审核报告）
    logWarn("visual-review: 读 _visual_review.json 失败", {
      userId,
      nodeId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 校验盘上报告的结构。合法返回 null，否则返回问题描述。 */
export function validateReportShape(raw: unknown): string | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "顶层不是对象";
  const o = raw as Record<string, unknown>;
  if (o.reportVersion !== 1) return `reportVersion 不认识（${String(o.reportVersion)}）`;
  if (typeof o.nodeId !== "string" || o.nodeId.length === 0) return "nodeId 缺失或非字符串";
  if (typeof o.outcome !== "string" || !VALID_OUTCOMES.includes(o.outcome)) {
    return `outcome 非法（${String(o.outcome)}）`;
  }
  if (typeof o.status !== "string" || !VALID_STATUSES.includes(o.status)) {
    return `status 非法（${String(o.status)}）`;
  }
  // status 必须与 outcome 自洽（两者独立存储，损坏时可能矛盾）
  if (o.status !== statusForOutcome(o.outcome as VisualReviewOutcome)) {
    return `status(${String(o.status)}) 与 outcome(${String(o.outcome)}) 不一致`;
  }
  if (!Array.isArray(o.findings)) return "findings 不是数组";
  if (!Array.isArray(o.fixedFindings)) return "fixedFindings 不是数组";
  if (!Array.isArray(o.notes)) return "notes 不是数组";
  if (typeof o.fixRounds !== "number" || !Number.isInteger(o.fixRounds) || o.fixRounds < 0) {
    return `fixRounds 非法（${String(o.fixRounds)}）`;
  }
  if (typeof o.updatedAt !== "string" || o.updatedAt.length === 0) return "updatedAt 缺失";
  return null;
}

/** 删报告（节点被删/需要强制重审时用）。返回是否真的删掉了。 */
export async function removeVisualReviewReport(
  dataDir: string,
  userId: string,
  nodeId: string,
): Promise<boolean> {
  const p = visualReviewReportPath(dataDir, userId, nodeId);
  try {
    if (!(await fse.pathExists(p))) return false;
    await fse.remove(p);
    return true;
  } catch (err) {
    logWarn("visual-review: 删 _visual_review.json 失败", {
      userId,
      nodeId,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
