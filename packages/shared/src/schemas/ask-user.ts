import { z } from "zod";

/** ask_user 工具超时：2 分钟硬编码。超时后 LLM 自动选最优继续，不永久挂起。 */
export const ASK_USER_TIMEOUT_MS = 120_000;

export const ASK_USER_QUESTION_MAX = 500;
export const ASK_USER_OPTIONS_MAX = 6;
export const ASK_USER_OPTION_MAX = 80;
export const ASK_USER_PLACEHOLDER_MAX = 100;

export const AskUserOptionModeSchema = z.enum(["single", "multiple"]);
export type AskUserOptionMode = z.infer<typeof AskUserOptionModeSchema>;

/** 超时档：short=2分钟兜底（默认，老行为）；none=永不超时（考题/一道一做，LLM 自主选择）。 */
export const AskUserTimeoutModeSchema = z.enum(["short", "none"]);
export type AskUserTimeoutMode = z.infer<typeof AskUserTimeoutModeSchema>;

/** LLM 入参（含语义约束：options 非空 或 allow_free_text 为真至少其一）。 */
export const AskUserArgsSchema = z.object({
  question: z.string().min(1).max(ASK_USER_QUESTION_MAX),
  options: z.array(z.string().min(1).max(ASK_USER_OPTION_MAX)).max(ASK_USER_OPTIONS_MAX).optional(),
  allow_free_text: z.boolean().optional().default(false),
  option_mode: AskUserOptionModeSchema.optional().default("single"),
  placeholder: z.string().min(1).max(ASK_USER_PLACEHOLDER_MAX).optional(),
  required: z.boolean().optional().default(true),
  timeout_mode: AskUserTimeoutModeSchema.optional().default("short"),
}).refine(
  (v) => (v.options !== undefined && v.options.length > 0) || v.allow_free_text === true,
  { message: "options 与 allow_free_text 至少其一为真" },
);

export type AskUserArgs = z.infer<typeof AskUserArgsSchema>;

/** 用户提交的回答（工具结果 data 载荷）。 */
export const AskUserAnswerSchema = z.object({
  ask_id: z.string().min(1),
  selected_options: z.array(z.string()).default([]),
  free_text: z.string().default(""),
  timed_out: z.boolean().default(false),
  skipped: z.boolean().optional(),
});
export type AskUserAnswer = z.infer<typeof AskUserAnswerSchema>;

/** 前端卡片载荷：工具入参与寻址 id 的结构化组合（与 AskUserArgsSchema 同约束）。 */
export const AskUserPayloadSchema = z.object({
  ask_id: z.string().min(1),
  call_id: z.string().min(1),
  question: z.string().min(1).max(ASK_USER_QUESTION_MAX),
  options: z.array(z.string().min(1).max(ASK_USER_OPTION_MAX)).max(ASK_USER_OPTIONS_MAX).default([]),
  allow_free_text: z.boolean().default(false),
  option_mode: AskUserOptionModeSchema.default("single"),
  placeholder: z.string().min(1).max(ASK_USER_PLACEHOLDER_MAX).optional(),
  required: z.boolean().default(true),
  timeout_mode: AskUserTimeoutModeSchema.default("short"),
});
export type AskUserPayload = z.infer<typeof AskUserPayloadSchema>;
