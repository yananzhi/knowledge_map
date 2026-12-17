/**
 * review-log-service.ts — 新链路审核台账（P3）。
 *
 * 每用户一个 `{dataDir}/{userId}/review-logs/reviews.jsonl`，一次审核一行 JSON。
 * 只记新链路（generic + review-v2），老 `review` 类型不埋点（待废弃）。
 * 读侧容错：缺文件/坏行一律跳过，永不抛错给调用方（日志不能搞挂业务）。
 */

import fse from "fs-extra";
import path from "node:path";
import { logWarn } from "./logger.js";

export type ReviewVerdict = "passed" | "issues-fixed" | "issues-unfixed" | "failed" | "unknown";

export interface ReviewLedgerRecord {
  readonly ts: string;
  readonly traceId: string;
  readonly sessionId: string;
  readonly nodeId: string;
  readonly filename: string;
  readonly skill: string;
  readonly focus: string;
  readonly problem: string;
  readonly verdict: ReviewVerdict;
  readonly issuesFound: number;
  readonly editsApplied: number;
  readonly steps: number;
  readonly durationMs: number;
  readonly llmMs: number;
  readonly toolMs: number;
  readonly maxConnectMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly inputChars: number;
  readonly toolResultChars: number;
  readonly mode: string;
  readonly trigger: string;
  readonly model: string;
  readonly protocol: string;
  readonly rawLogRef: string;
  readonly traceRef: string;
}

export interface ReviewLedgerStats {
  readonly total: number;
  readonly byVerdict: Record<ReviewVerdict, number>;
  readonly durationP50: number;
  readonly durationP90: number;
  readonly durationMax: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
}

export const REVIEW_LOG_FILENAME = "reviews.jsonl";

/**
 * 由子代理报告文本判定 verdict（与 review_page passed 口径同源，见其 execute）。
 * - failed：运行失败（与文本无关）。
 * - passed：含"审核通过"且不含"审核发现问题"。
 * - issues-fixed / issues-unfixed：含"审核发现问题"，按"已修复 N 个（N≥1）"或
 *   editsApplied>0 区分。
 * - unknown：completed 但文本无标记（步数耗尽半截话，N3 要消灭的就是它——
 *   台账如实记录，供分布观察）。
 */
export function verdictOfReport(
  report: string,
  status: "completed" | "failed" | "needs-decomposition",
  editsApplied: number,
): ReviewVerdict {
  if (status === "failed") return "failed";
  const text = report ?? "";
  // 注意"审核发现 N 个问题"的 N 让"审核发现问题"不连续，判据用 /审核发现/。
  if (text.includes("审核通过") && !/审核发现/.test(text)) return "passed";
  if (/审核发现/.test(text)) {
    if (editsApplied > 0 || /已修复\s*[1-9]\d*\s*个/.test(text)) return "issues-fixed";
    return "issues-unfixed";
  }
  return "unknown";
}

/** 由报告文本提取"审核发现 N 个问题"的 N（无匹配 → 含标记记 1，否则 0）。 */
export function issuesFoundOfReport(report: string): number {
  const text = report ?? "";
  const m = text.match(/审核发现\s*(\d+)\s*个问题/);
  if (m) return Number.parseInt(m[1], 10);
  return text.includes("审核发现问题") ? 1 : 0;
}

export class ReviewLogService {
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private logPath(userId: string): string {
    return path.join(this.dataDir, userId, "review-logs", REVIEW_LOG_FILENAME);
  }

  /** 追加一行（写失败记 warn，不抛）。 */
  async appendReview(userId: string, record: ReviewLedgerRecord): Promise<void> {
    try {
      const p = this.logPath(userId);
      await fse.ensureDir(path.dirname(p));
      await fse.appendFile(p, `${JSON.stringify(record)}\n`, "utf-8");
    } catch (err) {
      logWarn("review-log-service: append failed (non-critical)", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 读最近 limit 行（文件缺失/坏行 → 跳过，永不抛）。 */
  async readRecent(userId: string, limit: number): Promise<ReviewLedgerRecord[]> {
    const rows = await this.readAll(userId);
    return rows.slice(Math.max(0, rows.length - Math.max(0, limit)));
  }

  /** 聚合统计（空表 → 零值，永不抛）。 */
  async stats(userId: string): Promise<ReviewLedgerStats> {
    const rows = await this.readAll(userId);
    const byVerdict: Record<ReviewVerdict, number> = {
      passed: 0, "issues-fixed": 0, "issues-unfixed": 0, failed: 0, unknown: 0,
    };
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    const durations: number[] = [];
    for (const r of rows) {
      byVerdict[r.verdict] = (byVerdict[r.verdict] ?? 0) + 1;
      totalInputTokens += r.inputTokens ?? 0;
      totalOutputTokens += r.outputTokens ?? 0;
      durations.push(r.durationMs);
    }
    durations.sort((a, b) => a - b);
    const pct = (p: number): number => {
      if (durations.length === 0) return 0;
      return durations[Math.min(durations.length - 1, Math.ceil(durations.length * p) - 1)];
    };
    return {
      total: rows.length,
      byVerdict,
      durationP50: pct(0.5),
      durationP90: pct(0.9),
      durationMax: durations.length > 0 ? durations[durations.length - 1] : 0,
      totalInputTokens,
      totalOutputTokens,
    };
  }

  private async readAll(userId: string): Promise<ReviewLedgerRecord[]> {
    const out: ReviewLedgerRecord[] = [];
    try {
      if (!(await fse.pathExists(this.logPath(userId)))) return out;
      const text = await fse.readFile(this.logPath(userId), "utf-8");
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const row = JSON.parse(trimmed) as ReviewLedgerRecord;
          if (typeof row.ts === "string" && typeof row.nodeId === "string") out.push(row);
        } catch {
          // 坏行跳过。
        }
      }
    } catch (err) {
      logWarn("review-log-service: read failed (non-critical)", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return out;
  }
}
