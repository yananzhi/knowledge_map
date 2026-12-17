import { MAX_EVIDENCE_PER_LEAF } from "@knowledge-world/shared";
import type { ConceptOverride, EvidenceRef } from "@knowledge-world/shared";

/**
 * Profile 掌握度纯派生逻辑（v2.3 §4.2/§4.3/§4.4）。
 * 全部为纯函数、确定性、可单测——无 I/O、无外部状态。
 * 时间衰减由 evidence 窗口 + cap 天然裁剪，不做额外时间权重计算。
 */

/** 证据信号：mastered / learning / weak（EvidenceRef.signal 的三值） */
export type Signal = "mastered" | "learning" | "weak";
/** 掌握度含 unknown（= 未评估） */
export type MasteryValue = Signal | "unknown";

/**
 * 概念名匹配：精确相等 + 去掉首尾空白。MVP 不做归一化（02 §4.2）。
 */
export function conceptEquals(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/**
 * 近五次滚动窗口 → 证据信号（02 §4.2）。返回 null = 无历史，不产生证据点。
 *
 *   window 空            → null（无历史）
 *   latest == false      → weak（最新一次答错）
 *   latest == true & false≥2 → learning（近 5 次错 ≥2，最新答对也只是在巩固）
 *   latest == true & false<2 → mastered（近 5 次基本都对）
 *
 * 语义：近五次成绩覆盖「一次答对掩盖长期反复错」——
 * 4 次错后第 5 次答对 [F,F,F,F,T] → learning，不会直接判 mastered。
 */
export function deriveSignalFromRecentResults(window: readonly boolean[]): Signal | null {
  if (window.length === 0) return null;
  const latest = window[window.length - 1];
  if (latest === false) return "weak";
  const falseCount = window.reduce((n, v) => n + (v ? 0 : 1), 0);
  return falseCount >= 2 ? "learning" : "mastered";
}

/**
 * 派生掌握度（02 §4.3）。输入 evidence 窗口（按 at 升序），输出 mastery + lastAssessedAt。
 * 对存储顺序鲁棒：内部按 at 升序排序后再取最新两条。
 *
 *   evidence 空               → unknown (lastAssessedAt=null)
 *   latest.signal==weak        → weak
 *   latest.signal==learning    → learning
 *   latest.signal==mastered:
 *     prev==null               → mastered（唯一证据）
 *     prev.signal==weak        → learning（刚答对但之前错 → 巩固期）
 *     prev.signal==mastered    → mastered（连续正向）
 *     prev.signal==learning    → mastered（LLM 评估过 + 最近答对）
 *   lastAssessedAt = latest.at
 */
export function deriveMastery(evidence: readonly EvidenceRef[]): {
  mastery: MasteryValue;
  lastAssessedAt: string | null;
} {
  if (evidence.length === 0) return { mastery: "unknown", lastAssessedAt: null };
  const sorted = [...evidence].sort((a, b) => a.at.localeCompare(b.at));
  const latest = sorted[sorted.length - 1];
  const prev = sorted.length >= 2 ? sorted[sorted.length - 2] : null;

  let mastery: MasteryValue;
  if (latest.signal === "weak") {
    mastery = "weak";
  } else if (latest.signal === "learning") {
    mastery = "learning";
  } else {
    // latest.signal === "mastered"
    mastery = prev === null || prev.signal !== "weak" ? "mastered" : "learning";
  }
  return { mastery, lastAssessedAt: latest.at };
}

/**
 * override 是否已过期（02 §4.4）：`now >= set_at + ttl_seconds` 视为过期（>=）。
 */
export function isOverrideExpired(override: Pick<ConceptOverride, "set_at" | "ttl_seconds">, nowIso: string): boolean {
  const expiredAtMs = Date.parse(override.set_at) + override.ttl_seconds * 1000;
  return Date.parse(nowIso) >= expiredAtMs;
}

/**
 * override 应用（02 §4.4 弱覆盖）：
 *   override==null            → mastery=派生值，overridden=false
 *   有效期内（now < 到期）    → mastery=override.mastery，overridden=true（override 完胜）
 *   已过期                    → mastery=派生值，overridden=false（残留字段保留，由 UI 清理）
 */
export function applyOverride(
  derived: { mastery: MasteryValue; lastAssessedAt: string | null },
  override: ConceptOverride | null,
  nowIso: string,
): { mastery: MasteryValue; overridden: boolean; lastAssessedAt: string | null } {
  if (override === null || isOverrideExpired(override, nowIso)) {
    return { ...derived, overridden: false };
  }
  return { mastery: override.mastery, lastAssessedAt: derived.lastAssessedAt, overridden: true };
}

/**
 * 证据去重 + cap（02 §4.2/§4.5）：`source+source_label+at+signal` 相同视为同一条。
 *
 * 注意：去重键必须包含 signal——同一测验（相同 source_label + taken_at）的不同题目
 * 可能对同一概念产生不同信号（一题最新错→weak、另一题最新对→mastered），按 §4.2
 * 「每道含该 concept 且提交过的题一个点」两者都应保留；若键不含 signal，会把不同题
 * 目的证据折叠成一条，静默丢信号且导致二次 reconcile 结果漂移。
 * 返回按 at 降序（最新在前）的窗口，最多 MAX_EVIDENCE_PER_LEAF 条。
 */
export function dedupeAndCapEvidence(points: readonly EvidenceRef[]): EvidenceRef[] {
  const seen = new Map<string, EvidenceRef>();
  for (const ev of points) {
    const key = `${ev.source}|${ev.source_label}|${ev.at}|${ev.signal}`;
    if (!seen.has(key)) seen.set(key, ev);
  }
  return [...seen.values()]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, MAX_EVIDENCE_PER_LEAF);
}