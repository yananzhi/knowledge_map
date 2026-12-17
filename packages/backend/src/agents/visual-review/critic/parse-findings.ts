/**
 * parse-findings.ts — 把模型输出解析成 findings 契约（S2.3）。
 *
 * **全部是纯函数**，所以契约用例零依赖、极快（S2 的用例大多落在这里）。
 *
 * 为什么必须容错而不是"解析失败就抛"：模型输出天然不可控——
 * 会带 ```json 围栏、会前后加解释、会被 maxOutputTokens 截断。
 * 解析失败必须变成**可见的降级**（`verdict: "error"` + notes + 保留原文），
 * 而不是把异常抛给调用方、让整轮页面生成失败。
 *
 * ## 为什么不复用 `agents/llm-text-utils.ts` 的 `extractJSONObject`（审查 A13）
 * 那份实现是**本模块的真子集**，且有本模块已修掉的缺陷：
 * 它从**第一个** `{` 起做括号计数（`llm-text-utils.ts:60` 起），因此
 * "散文里先出现 `{示例}` 再跟真 JSON"会被劫持、返回杂物对象 → 最终判成 **pass**
 * （缺陷放行）。本模块改为：收集**全部**平衡候选 → 优先取"像契约"的那个 →
 * 对不闭合的起点**逐个重试**。复用它等于把该缺陷引回来。
 * 若将来要统一，应先把本模块的提取逻辑上移为共享实现，而不是反向替换。
 */

import type { CriticResult, CriticVerdict, FindingKind, FindingSeverity, VisualFinding } from "./types.js";

const SEVERITIES: readonly FindingSeverity[] = ["high", "medium", "low"];
const KINDS: readonly FindingKind[] = ["layout", "geometry", "label", "animation", "missing", "other"];

export const DEFAULT_SEVERITY_FALLBACK: FindingSeverity = "medium";
export const DEFAULT_KIND_FALLBACK: FindingKind = "other";
/** findings 条数上限（防模型刷屏把下游修爆）。 */
export const MAX_FINDINGS = 20;
/** 单条 finding 文本字段长度上限（防模型把整页 HTML 粘进 observed）。 */
export const MAX_FINDING_TEXT = 600;
/** frameIndex 合理上界（防幻觉出 999999999 让下游越界）。 */
export const MAX_FRAME_INDEX = 1000;

/** 扫描**全部**括号平衡的 `{...}` 片段（感知字符串与转义）。截断的尾部不计入。 */
export function scanBalancedObjects(text: string, limit = 8): string[] {
  const found: string[] = [];
  let searchFrom = 0;
  while (searchFrom < text.length && found.length < limit) {
    const start = text.indexOf("{", searchFrom);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end < 0) {
      // ⚠️ 从这个 `{` 起不闭合时**不能直接放弃**：它后面可能还有**独立**的平衡对象
      // （典型：未闭合的 `{占位` 后面跟着真正的 JSON）。从下一个 `{` 重试。
      // 旧实现在这里 break，会把后面的真 JSON 一起吞掉（审查修复 A3）。
      searchFrom = start + 1;
      continue;
    }
    found.push(text.slice(start, end + 1));
    searchFrom = end + 1;
  }
  return found;
}

/** 兼容旧名单数形式（测试与外部调用方用）。 */
export function scanBalancedObject(text: string): string | null {
  return scanBalancedObjects(text, 1)[0] ?? null;
}

/** 该对象是否"像我们的 findings 契约"（有 verdict 或 findings 键）。 */
function looksLikeContract(v: unknown): boolean {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return "verdict" in o || "findings" in o;
}

/**
 * 从自由文本里提取 findings JSON 对象。
 *
 * ⚠️ **不能只看第一个 `{`**：模型常在 JSON 前写解释，解释里可能含 `{`（示例、LaTeX `\{`）。
 * 旧实现从第一个 `{` 起步，遇到"`说明{示例} 结果：{真正的 JSON}`"会返回**杂物对象**
 * → 无 verdict/findings → 被判 **pass**（缺陷放行）。
 *
 * 现在的策略：
 *  1. 收集**所有**括号平衡候选（含 ```json 围栏内的）
 *  2. **优先**返回"像 findings 契约"（有 verdict/findings 键）的那个
 *  3. 退而求其次返回第一个能 parse 的对象（由 verdict 归一决定是否为 error）
 */
export function extractJsonObject(text: string): unknown | null {
  const fence = /```(?:json|JSON)?\s*([\s\S]*?)```/.exec(text);
  const candidates: string[] = [];
  if (fence?.[1]) candidates.push(fence[1].trim());
  candidates.push(...scanBalancedObjects(text));

  const parsed: unknown[] = [];
  for (const candidate of candidates) {
    try {
      const v: unknown = JSON.parse(candidate.trim());
      if (v !== null && typeof v === "object" && !Array.isArray(v)) parsed.push(v);
    } catch {
      // 试下一个候选
    }
  }
  if (parsed.length === 0) return null;
  return parsed.find(looksLikeContract) ?? parsed[0];
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

/** 文本字段：trim + 折叠换行 + 截断（超长时留可见的省略标记）。 */
function asBoundedText(v: unknown, notes: string[], field: string, index: number): string | null {
  const s = asNonEmptyString(v);
  if (s === null) return null;
  const collapsed = s.replace(/\s*\n+\s*/g, " ");
  if (collapsed.length > MAX_FINDING_TEXT) {
    notes.push(
      `findings[${index}].${field} 超长（${collapsed.length} 字符），已截断到 ${MAX_FINDING_TEXT}`,
    );
    return collapsed.slice(0, MAX_FINDING_TEXT) + "…";
  }
  return collapsed;
}

/** 安全地把任意值渲染成 note 里的短文本（对象/超长串不能把 notes 撑爆）。 */
function describeValue(v: unknown, maxLen = 60): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "[数组]";
  if (typeof v === "object") return "[对象]";
  const s = typeof v === "string" ? v : String(v);
  return s.length > maxLen ? s.slice(0, maxLen) + "…" : s;
}

/**
 * 归一单条 finding。缺必填（observed/expected/suggestion）时返回 null（丢弃该条）。
 */
export function normalizeFinding(raw: unknown, index: number, notes: string[]): VisualFinding | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    notes.push(`findings[${index}] 不是对象，已丢弃`);
    return null;
  }
  const o = raw as Record<string, unknown>;

  const target = asBoundedText(o.target, notes, "target", index) ?? "__fullpage__";
  const observed = asBoundedText(o.observed, notes, "observed", index);
  const expected = asBoundedText(o.expected, notes, "expected", index);
  const suggestion = asBoundedText(o.suggestion, notes, "suggestion", index);

  const missing = [
    observed === null ? "observed" : null,
    expected === null ? "expected" : null,
    suggestion === null ? "suggestion" : null,
  ].filter((x): x is string => x !== null);
  if (missing.length > 0) {
    // 缺这三个字段的 finding 对 S3 的修复者没有用（不知道看到什么/该怎样/怎么改）
    notes.push(`findings[${index}] 缺必填字段 [${missing.join(", ")}]，已丢弃`);
    return null;
  }

  const severityRaw = o.severity;
  const severity = SEVERITIES.includes(severityRaw as FindingSeverity)
    ? (severityRaw as FindingSeverity)
    : DEFAULT_SEVERITY_FALLBACK;
  if (severity !== severityRaw) {
    notes.push(`findings[${index}].severity 非法（${describeValue(severityRaw)}），回落为 ${severity}`);
  }

  const kindRaw = o.kind;
  const kind = KINDS.includes(kindRaw as FindingKind) ? (kindRaw as FindingKind) : DEFAULT_KIND_FALLBACK;
  if (kind !== kindRaw) {
    notes.push(`findings[${index}].kind 非法（${describeValue(kindRaw)}），回落为 ${kind}`);
  }

  const intentClause = asBoundedText(o.intentClause, notes, "intentClause", index);
  const frameIndexRaw = o.frameIndex;
  const frameIndex =
    typeof frameIndexRaw === "number" &&
    Number.isInteger(frameIndexRaw) &&
    frameIndexRaw >= 0 &&
    frameIndexRaw <= MAX_FRAME_INDEX
      ? frameIndexRaw
      : undefined;
  if (frameIndexRaw !== undefined && frameIndex === undefined) {
    notes.push(`findings[${index}].frameIndex 非法（${String(frameIndexRaw)}），已丢弃`);
  }

  return {
    target,
    severity,
    kind,
    ...(intentClause !== null ? { intentClause } : {}),
    observed: observed as string,
    expected: expected as string,
    suggestion: suggestion as string,
    ...(frameIndex !== undefined ? { frameIndex } : {}),
  };
}

/**
 * 把一段原始 JSON 解析为 `CriticResult`。
 *
 * 归一规则（每条都对应模型的一种常见输出缺陷）：
 *  · 解析不出对象 / 被截断 / 非 JSON 文本 → `verdict: "error"`，**保留原文**
 *  · `verdict` 非法 → 按"有没有 findings"推断
 *  · `verdict: "issues"` 但 findings 为空（自相矛盾）→ 降级为 `pass`（不凭空造问题）
 *  · `verdict: "pass"` 但 findings 非空（自相矛盾）→ 降级为 `issues`（有具体问题就以问题为准）
 */
export function parseFindings(rawText: string): CriticResult {
  const notes: string[] = [];
  const parsed = extractJsonObject(rawText);

  if (parsed === null) {
    return {
      verdict: "error",
      findings: [],
      rawText,
      notes: ["未能从模型输出中解析出 JSON 对象（可能被截断或非 JSON 文本）"],
    };
  }

  const o = parsed as Record<string, unknown>;

  // ⚠️ **结构不像契约 ⇒ error，绝不 pass**（审查修复 A4）。
  // verdict 是下游"要不要去修"的开关；把"根本解析不出我们的结构"判成 pass
  // 等于**缺陷放行**，而且 notes 长得像正常降级，人工也难发现。
  // `{}` / `{"foo":1}` / `{"error":"看不懂"}` 都属于这一类。
  const verdictRaw = o.verdict;
  const hasVerdictKey = verdictRaw === "pass" || verdictRaw === "issues" || verdictRaw === "error";
  const hasFindingsArray = Array.isArray(o.findings);
  if (!hasVerdictKey && !hasFindingsArray) {
    return {
      verdict: "error",
      findings: [],
      rawText,
      notes: [
        ...notes,
        `解析出的对象缺少 verdict 与 findings（键：${Object.keys(o).slice(0, 8).join(", ") || "无"}），` +
          `结构不像审核结果，判为 error 而非 pass`,
      ],
    };
  }

  const findingsRaw = o.findings;
  const findings: VisualFinding[] = [];
  if (Array.isArray(findingsRaw)) {
    // 逐条解析并把 notes **按条目收集**，这样截断后只保留窗口内条目的 notes——
    // 否则会出现"提示某条被丢弃，但结果里查无此条"的不自洽（审查修复 A16）。
    const perFinding = findingsRaw.map((f, i) => {
      const local: string[] = [];
      const finding = normalizeFinding(f, i, local);
      return { finding, local };
    });
    const kept = perFinding.slice(0, MAX_FINDINGS);
    const droppedCount = perFinding.length - kept.length;
    for (const k of kept) {
      if (k.finding !== null) findings.push(k.finding);
      notes.push(...k.local);
    }
    if (droppedCount > 0) {
      notes.push(
        `findings 超过上限 ${MAX_FINDINGS}，已截断 ${droppedCount} 条（被截断条目的解析问题不再逐条列出）`,
      );
    }
  } else if (findingsRaw !== undefined) {
    notes.push("findings 不是数组，视为空");
  } else {
    notes.push("findings 缺失，视为空");
  }

  let verdict: CriticVerdict;
  if (hasVerdictKey) {
    verdict = verdictRaw as CriticVerdict;
  } else {
    verdict = findings.length > 0 ? "issues" : "pass";
    notes.push(
      `verdict 缺失或非法（${describeValue(verdictRaw)}），按 findings 数量推断为 ${verdict}`,
    );
  }

  // 归一自相矛盾：以"有没有具体问题"为准
  if (verdict === "issues" && findings.length === 0) {
    notes.push("verdict=issues 但 findings 为空，已降级为 pass（不凭空造问题）");
    verdict = "pass";
  } else if (verdict === "pass" && findings.length > 0) {
    notes.push("verdict=pass 但存在 findings，已上调为 issues（有具体问题以问题为准）");
    verdict = "issues";
  }

  const summary = asNonEmptyString(o.summary);
  if (summary !== null) notes.push(`模型小结：${summary}`);

  return { verdict, findings, rawText, notes };
}
