import { jsonSchema } from "ai";
import { z } from "zod";
import type { ToolContext } from "../../tools/context.js";
import type { AgentToolDef } from "../../tools/types.js";

const argsSchema = z.object({ parent_id: z.string().min(1), child_ids: z.array(z.string().min(1)) });

/** 通过 MapService 的完整排列校验与写锁修改顺序，不增删子节点。 */
export function makePhysicsOrderTools(ctx: ToolContext): Record<string, AgentToolDef> {
  return {
    reorder_physics_children: {
      description: "调整一个物理精讲知识点下已有子节点的学习顺序。先读取该父节点，然后传入全部现有子节点 ID 的完整顺序；不得遗漏其他子节点或添加不存在的节点。只调整顺序，不增删或移动节点。",
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          parent_id: { type: "string" as const },
          child_ids: { type: "array" as const, items: { type: "string" as const } },
        },
        required: ["parent_id", "child_ids"],
      }),
      mapDirty: true,
      execute: async (rawArgs) => {
        const parsed = argsSchema.safeParse(rawArgs);
        if (!parsed.success) return { success: false, result: "error", display: "请提供父节点和完整子节点 ID 数组。" };
        try {
          await ctx.mapService.reorderChildren(ctx.userId, parsed.data.parent_id, parsed.data.child_ids);
          return { success: true, result: "success", display: "已调整子节点学习顺序。", updated_nodes: [parsed.data.parent_id] };
        } catch (err) {
          return { success: false, result: "error", display: `调整子节点顺序失败：${err instanceof Error ? err.message : String(err)}。请重新读取父节点后重试。` };
        }
      },
    },
  };
}
