import {
  NODE_ID_RE,
  resolveIdConflicts,
  sanitizeId,
  tryDeriveSemanticId,
} from "@knowledge-world/shared";
import type { LearningPlan } from "@knowledge-world/shared";

/**
 * 学习计划包导入的纯函数层（子任务 1 / 设计 §3.4）。
 *
 * 全部无副作用、无 IO —— 便于单测把边界钉死，也便于预览与写入共用同一套判定
 * （预览与写入必须给出一致的编号与计数，否则「预览只是展示」会退化成「预览在骗人」）。
 */

/** 容器节点标题截断长度（设计 §2.4：`goal_concept` 30 字截断 + `…`）。 */
const CONTAINER_LABEL_MAX = 30;

/**
 * 容器节点标题：用所学知识节点名（`goal_concept`），超长截断加省略号。
 * 空 `goal_concept` 回落到 `goal`；两者皆空时给一个固定占位（导入不该因为名字空而失败）。
 */
export function containerLabel(plan: Pick<LearningPlan, "goal_concept" | "goal">): string {
  const raw = (plan.goal_concept || plan.goal || "").trim();
  if (raw.length === 0) return "学习计划";
  return raw.length > CONTAINER_LABEL_MAX ? `${raw.slice(0, CONTAINER_LABEL_MAX)}…` : raw;
}

/**
 * 容器节点编号：优先从概念名派生语义 id（英文/拼音概念名会得到可读 id），
 * 中文/emoji 等 sanitize 后为空的，回退到 `plan-{计划编号前8}`；仍不合法再用固定前缀兜底。
 * 冲突由 `resolveIdConflicts` 加 `-n2` 后缀解决。
 *
 * `existingIds` 只读；调用方负责在拿到结果后自行占位（避免容器与页面互撞）。
 */
export function deriveContainerId(
  goalConcept: string,
  planId: string,
  existingIds: ReadonlySet<string>,
): string {
  const semantic = tryDeriveSemanticId(goalConcept, existingIds as Set<string>);
  if (semantic) return semantic;

  const fromPlan = sanitizeId(`plan-${planId.slice(0, 8)}`);
  const candidate = NODE_ID_RE.test(fromPlan) ? fromPlan : "plan-container";
  return resolveIdConflicts([candidate], existingIds as Set<string>).get(candidate) ?? candidate;
}

/** 计划链接改写结果：改写后的计划 + 变纯文本的条目数。 */
export interface RewrittenPlanLinks {
  plan: LearningPlan;
  /** `node_id` 原本有值、但目标不在本次导入范围内 ⇒ 被置为 `undefined` 的条目数 */
  deadLinks: number;
}

/**
 * 把计划里 5 处 `node_id` 按 `idMap` 重写到新编号（设计 §2.4）。
 *
 * 包外条目（`idMap` 里没有）置 `undefined` 并计入 `deadLinks` —— 计划因此变纯文本，
 * 读时 `resolvePlanLinks` 仍会尝试按概念名重新解析，不会把用户卡死。
 * 纯计划包（`idMap` 为空）走同一条路径：所有链接都变纯文本，这是设计 F03 的预期语义。
 *
 * 计数口径为“被置空的**条目数**”（非去重链接数），与导出 `collectPlanLinks` 的去重
 * 集合口径不同，特此声明；预览与导入用同一 `idMap` 计算故一致。
 * 空值（`undefined` 与空串，语义都是“该条目暂无页面”）直接返回不计数。
 */
export function rewritePlanLinks(
  plan: LearningPlan,
  idMap: ReadonlyMap<string, string>,
): RewrittenPlanLinks {
  let deadLinks = 0;

  const remap = (nodeId: string | undefined): string | undefined => {
    if (nodeId === undefined || nodeId === "") return undefined;
    const mapped = idMap.get(nodeId);
    if (mapped !== undefined) return mapped;
    deadLinks++;
    return undefined;
  };

  const remapped: LearningPlan = {
    ...plan,
    prerequisites: plan.prerequisites.map((p) => ({ ...p, node_id: remap(p.node_id) })),
    concepts: plan.concepts.map((c) => ({
      ...c,
      node_id: remap(c.node_id),
      tasks: c.tasks.map((t) => ({ ...t, node_id: remap(t.node_id) })),
    })),
    applications: plan.applications.map((a) => ({ ...a, node_id: remap(a.node_id) })),
    extensions: plan.extensions.map((e) => ({ ...e, node_id: remap(e.node_id) })),
  };

  return { plan: remapped, deadLinks };
}
