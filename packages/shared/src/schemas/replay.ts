import { z } from "zod";

export const UserStepSchema = z.object({
  step_type: z.literal("user"),
  step_id: z.string(),
  trace_id: z.string(),
  pre_commit_hash: z.string().nullable(),
  post_commit_hash: z.string().nullable(),
  user_message: z.string(),
  selected_node_id: z.string().nullable(),
  llm_model: z.string(),
  timestamp: z.string().datetime(),
  tool_call_count: z.number().int(),
  updated_nodes: z.array(z.string()),
});
export type UserStep = z.infer<typeof UserStepSchema>;

export const DebugStepSchema = z.object({
  step_type: z.literal("debug"),
  step_id: z.string(),
  parent_user_step_id: z.string(),
  pre_commit_hash: z.string().nullable(),
  post_commit_hash: z.string().nullable(),
  tool_name: z.string(),
  tool_args: z.record(z.unknown()),
  tool_result: z.enum(["success", "error", "rejected"]),
  rejection_reason: z.string().optional(),
  timestamp: z.string().datetime(),
});
export type DebugStep = z.infer<typeof DebugStepSchema>;

export type ReplayStep = UserStep | DebugStep;
