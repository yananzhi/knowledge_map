import type { LearningConceptEntry, LearningPlan } from "@knowledge-world/shared";

/**
 * 学习计划 → 待导出页面链接的收集（子任务 2 / 设计 §3.3）。
 *
 * 顺序口径（设计文档 §3.3「prereq → concepts DFS → concept.tasks → applications → extensions」
 * 的两种可能读法中取「分阶段」）：
 *   1. 前置条目           prerequisites[].node_id
 *   2. 概念（深度优先）   concepts 按 parent_id DFS 后的 node_id
 *   3. 概念任务           DFS 序各概念的 tasks[].node_id
 *   4. 综合应用           applications[].node_id
 *   5. 向外连接           extensions[].node_id
 * 若为交错读法（每个概念后紧跟其任务），「概念任务」不会独立成一个阶段名，故不取。
 * 该取舍由 share-plan-links.test.ts 的 S02 顺序断言钉死。
 *
 * 去重保序：同一 node 被多处引用时保留**首次出现位置**。
 * 跳过空值：`undefined` 与空串都不进结果（两者语义都是「该条目暂无页面」）。
 */

/**
 * 概念按 parent_id 深度优先排序（父前子后；同层保持数组原顺序）。
 *
 * 与前端面板 `orderConcepts` 同语义，但只回条目、不带缩进深度：
 * - `parent_id` 为 null/undefined 或指向不存在的 id（orphan）→ 当作根
 * - 成环漏网的节点（无根可达）→ 追加在末尾，不丢弃
 * - 重复 id → 只保留首个
 */
export function orderConceptsDfs(concepts: readonly LearningConceptEntry[]): LearningConceptEntry[] {
  const byId = new Map<string, LearningConceptEntry>();
  for (const c of concepts) {
    if (!byId.has(c.id)) byId.set(c.id, c);
  }

  const childrenOf = new Map<string | null, LearningConceptEntry[]>();
  for (const c of byId.values()) {
    const parentKey = c.parent_id != null && byId.has(c.parent_id) ? c.parent_id : null;
    const siblings = childrenOf.get(parentKey);
    if (siblings) siblings.push(c);
    else childrenOf.set(parentKey, [c]);
  }

  const out: LearningConceptEntry[] = [];
  const visited = new Set<string>();
  // 显式栈迭代 DFS（不用递归：极深 parent 链会 RangeError 爆栈）。
  // roots 逆序入栈 ⇒ 出栈仍按原顺序；每个节点的 children 逆序入栈 ⇒ 先序保持父→子树→下一兄弟。
  const stack: LearningConceptEntry[] = [...(childrenOf.get(null) ?? [])].reverse();
  while (stack.length > 0) {
    const entry = stack.pop()!;
    if (visited.has(entry.id)) continue;
    visited.add(entry.id);
    out.push(entry);
    const children = childrenOf.get(entry.id);
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
    }
  }

  // 成环等无根可达的漏网节点：按原序补在末尾（不丢，避免计划条目被静默吞掉）
  for (const entry of byId.values()) {
    if (visited.has(entry.id)) continue;
    visited.add(entry.id);
    out.push(entry);
  }
  return out;
}

/** 按「前置 → 概念深度优先 → 概念任务 → 应用 → 向外连接」收集计划内所有页面链接，去重保序。 */
export function collectPlanLinks(plan: LearningPlan): string[] {
  const orderedConcepts = orderConceptsDfs(plan.concepts);

  const links: string[] = [];
  const seen = new Set<string>();
  const push = (nodeId: string | undefined): void => {
    if (typeof nodeId !== "string" || nodeId.length === 0) return;
    if (seen.has(nodeId)) return;
    seen.add(nodeId);
    links.push(nodeId);
  };

  for (const prerequisite of plan.prerequisites) push(prerequisite.node_id);
  for (const concept of orderedConcepts) push(concept.node_id);
  for (const concept of orderedConcepts) {
    for (const task of concept.tasks) push(task.node_id);
  }
  for (const application of plan.applications) push(application.node_id);
  for (const extension of plan.extensions) push(extension.node_id);

  return links;
}

/**
 * 导入时容器子节点的排列顺序（设计 §3.4 / §1.3 口径）。
 *
 * = `collectPlanLinks` 的顺序（前置 → 概念深度优先 → 概念任务 → 应用 → 向外连接），
 * 过滤掉不在包内的链接；**包内存在但计划没链接到的节点追加在末尾**，按包内原序。
 *
 * 追加那一段对应设计 B07「多余目录照收」：宁可在容器里多挂一个页面，
 * 也不要静默吞掉用户包里的内容。B06「page_ids 多声明以实际为准」同理——
 * `available` 传的是包里**实际存在**的节点集合，声明多出来的 id 自然被过滤掉。
 */
export function buildContainerOrder(
  plan: LearningPlan,
  available: ReadonlySet<string>,
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of collectPlanLinks(plan)) {
    if (seen.has(id) || !available.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  // 包内剩余节点（计划没链接到的"多余目录"）按 available 的迭代序补在末尾
  for (const id of available) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}
