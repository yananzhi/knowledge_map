import type { TaskBatch } from "@knowledge-world/shared";

/** 新交接图要求依赖存在且无环；旧批次保留原来的恢复语义。 */
export function validateHandoffTaskGraph(batch: TaskBatch): string | null {
  if (!Object.values(batch.tasks).some((task) => task.type === "main-agent")) return null;
  const visiting = new Set<string>();
  const visited = new Set<string>();
  for (const task of Object.values(batch.tasks)) {
    if (task.id !== batch.rootTaskId && task.type === "explore" && task.status === "pending" && !task.spec.inputs.nodeId) {
      return `探索任务 ${task.id} 缺少 inputs.nodeId，无法定位要读取的节点`;
    }
  }
  function visit(id: string): string | null {
    if (visiting.has(id)) return `任务依赖存在循环：${id}`;
    if (visited.has(id)) return null;
    const task = batch.tasks[id];
    if (!task) return `任务依赖不存在：${id}`;
    visiting.add(id);
    for (const dependency of task.spec.dependsOn ?? []) {
      const error = visit(dependency);
      if (error) return error;
    }
    visiting.delete(id);
    visited.add(id);
    return null;
  }
  for (const id of Object.keys(batch.tasks)) {
    const error = visit(id);
    if (error) return error;
  }
  return null;
}
