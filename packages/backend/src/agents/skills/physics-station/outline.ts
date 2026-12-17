import { z } from "zod";

const PHYSICS_NODE_ID_RE = /^[a-z]+(-[a-z]+)*$/;

export const PHYSICS_GROUPS_INPUT_SCHEMA = {
  type: "object" as const,
  description: "按计划知识点 id 索引的所属板块；同一板块使用相同的 id 和 label。",
  additionalProperties: {
    type: "object" as const,
    properties: { id: { type: "string" as const }, label: { type: "string" as const } },
    required: ["id", "label"],
  },
};
const physicsGroupsSchema = z.record(z.string().min(1), z.object({
  id: z.string().regex(PHYSICS_NODE_ID_RE), label: z.string().trim().min(1),
}));
export type PhysicsGroups = z.infer<typeof physicsGroupsSchema>;
export function validatePhysicsGroups(input: unknown): { success: true; groups: PhysicsGroups } | { success: false; errors: string[] } {
  const result = physicsGroupsSchema.safeParse(input);
  return result.success ? { success: true, groups: result.data } : { success: false, errors: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`) };
}

export const PHYSICS_OUTLINES_INPUT_SCHEMA = {
  type: "object" as const,
  description: "按学习计划概念 id 索引的物理精讲纲要；每个知识点必须拆成至少两个有明确目标和内容范围的子节点，数组顺序即学习顺序。",
  additionalProperties: {
    type: "object" as const,
    properties: {
      concept: { type: "string" as const },
      children: {
        type: "array" as const,
        minItems: 2,
        items: {
          type: "object" as const,
          properties: {
            id: { type: "string" as const, description: "全局唯一英文 node-id，仅小写字母及连字符" },
            title: { type: "string" as const },
            objective: { type: "string" as const },
            scope: { type: "string" as const },
          },
          required: ["id", "title", "objective", "scope"],
        },
      },
    },
    required: ["concept", "children"],
  },
};

const requiredText = z.string().trim().min(1);
const outlineSchema = z.object({
  concept: requiredText,
  children: z.array(z.object({
    id: requiredText.regex(PHYSICS_NODE_ID_RE),
    title: requiredText,
    objective: requiredText,
    scope: requiredText,
  })).min(2),
}).superRefine((outline, ctx) => {
  const ids = new Set<string>();
  for (const [index, child] of outline.children.entries()) {
    if (ids.has(child.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["children", index, "id"], message: "子节点 ID 重复" });
    }
    ids.add(child.id);
  }
});

export type PhysicsOutline = z.infer<typeof outlineSchema>;
export type PhysicsOutlineValidation =
  | { success: true; outline: PhysicsOutline }
  | { success: false; errors: string[] };

/** 校验结构和顺序的基本条件；教学内容质量仍需模型与人工审阅。 */
export function validatePhysicsOutline(input: unknown): PhysicsOutlineValidation {
  const result = outlineSchema.safeParse(input);
  return result.success
    ? { success: true, outline: result.data }
    : { success: false, errors: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`) };
}

export function validatePhysicsOutlines(input: unknown): { success: true; outlines: Record<string, PhysicsOutline> } | { success: false; errors: string[] } {
  const result = z.record(z.string().min(1), outlineSchema).safeParse(input);
  return result.success
    ? { success: true, outlines: result.data }
    : { success: false, errors: result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`) };
}
