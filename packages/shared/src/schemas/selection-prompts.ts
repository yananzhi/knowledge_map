import { z } from "zod";

/**
 * User-editable preset prompts shown in the text-selection menu.
 * Stored on the backend in the shared settings space so every device sees the
 * same list (see selection-prompts-service.ts).
 */

export const SELECTION_PROMPTS_MAX_COUNT = 20;
export const SELECTION_PROMPT_LABEL_MAX = 20;
export const SELECTION_PROMPT_TEXT_MAX = 500;

export const SelectionPromptSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "id must use letters, digits, _ or -"),
  label: z.string().trim().min(1).max(SELECTION_PROMPT_LABEL_MAX),
  prompt: z.string().trim().min(1).max(SELECTION_PROMPT_TEXT_MAX),
}).strict();
export type SelectionPrompt = z.infer<typeof SelectionPromptSchema>;

export const SelectionPromptsSchema = z.array(SelectionPromptSchema)
  .max(SELECTION_PROMPTS_MAX_COUNT)
  .refine(
    (prompts) => new Set(prompts.map((p) => p.id)).size === prompts.length,
    "selection prompt ids must be unique",
  )
  .refine(
    (prompts) => new Set(prompts.map((p) => p.label)).size === prompts.length,
    "selection prompt labels must be unique",
  );

export const SelectionPromptsFileSchema = z.object({
  version: z.literal(1),
  prompts: SelectionPromptsSchema,
}).strict();
export type SelectionPromptsFile = z.infer<typeof SelectionPromptsFileSchema>;

export const SelectionPromptsPutBodySchema = z.object({
  prompts: SelectionPromptsSchema,
}).strict();
export type SelectionPromptsPutBody = z.infer<typeof SelectionPromptsPutBodySchema>;

export const DEFAULT_SELECTION_PROMPTS: readonly SelectionPrompt[] = [
  {
    id: "explain-more",
    label: "再详细解释一下",
    prompt: "请更详细地解释以下内容，最好结合例子说明。",
  },
];

export function defaultSelectionPrompts(): SelectionPrompt[] {
  return DEFAULT_SELECTION_PROMPTS.map((item) => ({ ...item }));
}
