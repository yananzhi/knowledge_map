/**
 * Profile tools — 画像可操作对象读写工具（G1+G2）。
 *
 * `get_profile` 按需读取画像 L1/L2/L3，复用 `ProfileService.getProfile({depth, scope})`
 * 的既有投影逻辑（depth=1 空树 / depth=2 去 evidence / depth=3 聚焦子树含 evidence）。
 * 与 `buildAgentContext` 已注入的 L1 摘要互补：默认上下文已含 L1，无需重复查；需
 * 细节再按 depth=2/3 调本工具。
 * 写工具 `update_student_profile` / `set_concept_mastery` / `clear_concept_mastery`
 * 薄包裹 `ProfileService` 已有能力（G2），按需调用而非每轮必调。
 */

import { jsonSchema } from "ai";
import type { ToolContext } from "./context.js";
import type { AgentToolDef, ToolResult } from "./types.js";

function normalizeDepth(raw: unknown): 1 | 2 | 3 {
  if (raw === 2 || raw === 3 || raw === 1) return raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t === "2" || t === "2.0") return 2;
    if (t === "3" || t === "3.0") return 3;
    if (t === "1" || t === "1.0") return 1;
    // allow numeric strings like " 2 " already handled; fallback to Number parse for tolerance
    const n = Number(t);
    if (n === 1 || n === 2 || n === 3) return n as 1 | 2 | 3;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && Number.isInteger(raw) && (raw === 1 || raw === 2 || raw === 3)) {
    return raw as 1 | 2 | 3;
  }
  return 1;
}

function truncateForDisplay(s: string, max = 50): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function safeArgsOf(rawArgs: unknown): Record<string, unknown> {
  return rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>)
    : {};
}

function hasValidPathSegments(pathArg: string): boolean {
  const segs = pathArg.split(".").map((s) => s.trim()).filter((s) => s.length > 0);
  return segs.length > 0;
}

function parseTtlSeconds(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t) return undefined;
    const n = Number(t);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function filterStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const v of raw as unknown[]) {
    if (typeof v !== "string") continue;
    const t = v.trim();
    if (t) out.push(t);
  }
  return out;
}

function containsTopicRecursive(nodes: Array<Record<string, unknown>>, target: string): boolean {
  for (const n of nodes) {
    if (n.name === target) return true;
    const children = n.children as Array<Record<string, unknown>> | undefined;
    if (children && children.length > 0 && containsTopicRecursive(children, target)) return true;
  }
  return false;
}

export function makeProfileTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const { userId, profileService } = ctx;

  return {
    // ========================================================================
    // get_profile — 按需读画像（G1）
    // ========================================================================
    get_profile: {
      description:
        "按需读取学习画像：depth=1 返回学生信息+学科统计（最小 token，默认上下文已含 L1，无需重复查）；depth=2 返回学科下主题名+掌握度徽标（去 evidence）；depth=3 需同时传 subject，聚焦单学科/主题的完整 evidence/override/source 详情（命中则单树展开，未命中回退 depth=2 形状）。subject/topic 未命中不报错，返回过滤后结果。",
      readOnly: true,
      silent: true,
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          depth: {
            anyOf: [{ type: "number" as const }, { type: "string" as const }],
            description: "投影深度：1=L1（默认） 2=L2 3=L3需 subject",
          },
          subject: { type: "string" as const, description: "学科名（depth=3 聚焦时必传）" },
          topic: { type: "string" as const, description: "主题名（depth=3 可选，命中则单树展开）" },
        },
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        if (!profileService) {
          return { success: false, result: "error", display: "画像服务不可用" };
        }
        const safeArgs = safeArgsOf(rawArgs);
        const depth = normalizeDepth(safeArgs.depth);
        const subjectRaw = safeArgs.subject;
        const topicRaw = safeArgs.topic;
        const subject = typeof subjectRaw === "string" ? subjectRaw.trim() : undefined;
        const topic = typeof topicRaw === "string" ? topicRaw.trim() : undefined;
        // subject 空串视为未传
        const scope =
          subject && subject.length > 0
            ? { subject, ...(topic && topic.length > 0 ? { topic } : {}) }
            : undefined;
        // effectiveDepth: depth=3 without subject/topic degrades to L2 in service layer (projectProfile returns L2 when topic missing)
        const effectiveDepth = depth === 3 && (!scope?.subject || !scope?.topic) ? 2 : depth;
        try {
          const profile = await profileService.getProfile(userId, { depth: effectiveDepth, scope });
          // Detect topic-miss fallback: depth=3 with topic but service returned depth2 shape (no evidence)
          let topicMissFallback = false;
          if (depth === 3 && scope?.subject && scope?.topic) {
            const subj = (profile.subjects as unknown as Array<Record<string, unknown>>)?.find(
              (s) => s.name === scope.subject,
            ) as Record<string, unknown> | undefined;
            const tree = subj?.knowledge_tree as Array<Record<string, unknown>> | undefined;
            if (tree) {
              // Use recursive search: topic may be nested under children, not just top-level
              const found = containsTopicRecursive(tree, scope.topic);
              if (!found) topicMissFallback = true;
            }
          }
          const subjectDisplay = subject ? truncateForDisplay(subject) : "—";
          const topicDisplay = topic ? truncateForDisplay(topic) : "—";
          const display =
            effectiveDepth === 1
              ? `画像 L1：${(profile.subjects ?? []).length} 学科`
              : effectiveDepth === 2
                ? depth === 3 && !scope?.subject
                  ? `画像 L2：${(profile.subjects ?? []).length} 学科，主题含 mastery（depth=3 未传 subject 已回退 L2）`
                  : topicMissFallback
                    ? `画像 L2：${(profile.subjects ?? []).length} 学科，主题含 mastery（topic="${topicDisplay}" 未命中回退 L2）`
                    : `画像 L2：${(profile.subjects ?? []).length} 学科，主题含 mastery`
                : topicMissFallback
                  ? `画像 L2：${(profile.subjects ?? []).length} 学科，主题含 mastery（topic="${topicDisplay}" 未命中回退 L2）`
                  : `画像 L3：subject=${subjectDisplay} topic=${topicDisplay}`;
          return {
            success: true,
            result: "success",
            display,
            data: { profile, depth: effectiveDepth, scope: scope ?? null },
          };
        } catch (err) {
          return {
            success: false,
            result: "error",
            display: `读取画像失败: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    },

    // ========================================================================
    // update_student_profile — 更新 L1 学生信息（G2）
    // ========================================================================
    update_student_profile: {
      description:
        "更新学生画像 L1（level/grade/preferred_difficulty/self_description/effective_explanations/struggle_topics/common_mistakes 任意组合）。每完成一次有实质进展的教学/练习/测验/对话后，评估学生年级/偏好/自我描述/卡点是否需更新，有则调，无进展不调；不要每轮都调，也不要重复写入同一结论。空 patch 不写盘。",
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          level: { type: "string" as const, enum: ["primary", "middle", "high", "college", "general"], description: "学段" },
          grade: { type: "string" as const, description: "年级，如 四年级/初二" },
          preferred_difficulty: { type: "string" as const, enum: ["easy", "medium", "hard"], description: "偏好难度" },
          self_description: { type: "string" as const, description: "自我描述 ≤500 字" },
          effective_explanations: { type: "array" as const, items: { type: "string" as const }, description: "有效解释方式" },
          struggle_topics: { type: "array" as const, items: { type: "string" as const }, description: "卡点主题" },
          common_mistakes: { type: "array" as const, items: { type: "string" as const }, description: "常犯错误类型" },
        },
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        if (!profileService) {
          return { success: false, result: "error", display: "画像服务不可用" };
        }
        const safeArgs = safeArgsOf(rawArgs);
        const patch: Record<string, unknown> = {};
        if (typeof safeArgs.level === "string" && safeArgs.level.trim()) patch.level = safeArgs.level.trim();
        if (typeof safeArgs.grade === "string") {
          const t = safeArgs.grade.trim();
          if (t) patch.grade = t;
        }
        if (typeof safeArgs.preferred_difficulty === "string" && safeArgs.preferred_difficulty.trim()) {
          patch.preferred_difficulty = safeArgs.preferred_difficulty.trim();
        }
        if (typeof safeArgs.self_description === "string") {
          const t = safeArgs.self_description.trim();
          if (t) patch.self_description = t;
        }
        {
          const arr = filterStringArray(safeArgs.effective_explanations);
          if (arr !== undefined && arr.length > 0) patch.effective_explanations = arr;
        }
        {
          const arr = filterStringArray(safeArgs.struggle_topics);
          if (arr !== undefined && arr.length > 0) patch.struggle_topics = arr;
        }
        {
          const arr = filterStringArray(safeArgs.common_mistakes);
          if (arr !== undefined && arr.length > 0) patch.common_mistakes = arr;
        }
        try {
          const profile = await profileService.patchStudent(userId, patch as never);
          const hasContent = Object.keys(patch).length > 0;
          return {
            success: true,
            result: "success",
            display: hasContent ? `学生画像已更新：${Object.keys(patch).join("、")}` : "学生画像无变更（空 patch）",
            data: { profile },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { success: false, result: "error", display: `更新学生画像失败: ${msg}` };
        }
      },
    },

    // ========================================================================
    // set_concept_mastery — 弱覆盖 L3 掌握度（G2）
    // ========================================================================
    set_concept_mastery: {
      description:
        "设置知识点掌握度覆盖（弱覆盖，默认 30 天有效）：subject+path（如 数学.分数.通分）+ mastery(mastered/learning/weak) 必填，reason 一句话证据可选，ttlSeconds 自定义有效期可选。用户说“我已会 X”可直接标记 mastered；教学后发现薄弱可标记 weak。每有实质进展评估是否需调，无进展不调。",
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          subject: { type: "string" as const, description: "学科名" },
          path: { type: "string" as const, description: "叶子路径，点分，如 分数.通分" },
          mastery: { type: "string" as const, enum: ["mastered", "learning", "weak"], description: "目标掌握度" },
          reason: { type: "string" as const, description: "一句话证据/原因" },
          ttlSeconds: { type: "number" as const, description: "有效期秒数，缺省 30 天" },
        },
        required: ["subject", "path", "mastery"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        if (!profileService) {
          return { success: false, result: "error", display: "画像服务不可用" };
        }
        const safeArgs = safeArgsOf(rawArgs);
        const subject = typeof safeArgs.subject === "string" ? safeArgs.subject.trim() : "";
        const pathArg = typeof safeArgs.path === "string" ? safeArgs.path.trim() : "";
        const mastery = typeof safeArgs.mastery === "string" ? safeArgs.mastery.trim() : "";
        if (!subject) return { success: false, result: "error", display: "缺少必要参数：subject" };
        if (!pathArg || !hasValidPathSegments(pathArg)) return { success: false, result: "error", display: "缺少必要参数：path" };
        if (!["mastered", "learning", "weak"].includes(mastery)) {
          return { success: false, result: "error", display: `无效 mastery: ${mastery}（仅 mastered/learning/weak）` };
        }
        const reasonRaw = typeof safeArgs.reason === "string" ? safeArgs.reason.trim() : undefined;
        const reason = reasonRaw && reasonRaw.length > 0 ? reasonRaw : undefined;
        const ttlSeconds = parseTtlSeconds(safeArgs.ttlSeconds);
        if (ttlSeconds !== undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)) {
          return { success: false, result: "error", display: `无效 ttlSeconds: ${String(safeArgs.ttlSeconds)}（需为正数）` };
        }
        try {
          const profile = await profileService.setOverride(userId, {
            subject,
            path: pathArg,
            mastery: mastery as "mastered" | "learning" | "weak",
            ...(reason ? { reason } : {}),
            ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          });
          return {
            success: true,
            result: "success",
            display: `已标记 ${subject}.${pathArg}=${mastery}${reason ? `（${truncateForDisplay(reason, 60)}）` : ""}`,
            data: { profile, subject, path: pathArg, mastery },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("override target not found")) {
            return { success: false, result: "error", display: `未找到画像叶子：${subject} / ${pathArg}` };
          }
          if (msg.includes("illegal override mastery")) {
            return { success: false, result: "error", display: msg };
          }
          return { success: false, result: "error", display: `设置掌握度失败: ${msg}` };
        }
      },
    },

    // ========================================================================
    // clear_concept_mastery — 清除覆盖回派生（G2）
    // ========================================================================
    clear_concept_mastery: {
      description:
        "清除知识点掌握度覆盖，回退到证据派生值：subject+path 必填。用于覆盖过期或误标的回退。",
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          subject: { type: "string" as const, description: "学科名" },
          path: { type: "string" as const, description: "叶子路径，点分" },
        },
        required: ["subject", "path"],
      }),
      execute: async (rawArgs): Promise<ToolResult> => {
        if (!profileService) {
          return { success: false, result: "error", display: "画像服务不可用" };
        }
        const safeArgs = safeArgsOf(rawArgs);
        const subject = typeof safeArgs.subject === "string" ? safeArgs.subject.trim() : "";
        const pathArg = typeof safeArgs.path === "string" ? safeArgs.path.trim() : "";
        if (!subject) return { success: false, result: "error", display: "缺少必要参数：subject" };
        if (!pathArg || !hasValidPathSegments(pathArg)) return { success: false, result: "error", display: "缺少必要参数：path" };
        try {
          const profile = await profileService.clearOverride(userId, { subject, path: pathArg });
          return {
            success: true,
            result: "success",
            display: `已清除覆盖 ${subject}.${pathArg}，回退派生值`,
            data: { profile, subject, path: pathArg },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("override target not found")) {
            return { success: false, result: "error", display: `未找到画像叶子：${subject} / ${pathArg}` };
          }
          return { success: false, result: "error", display: `清除覆盖失败: ${msg}` };
        }
      },
    },
  };
}
