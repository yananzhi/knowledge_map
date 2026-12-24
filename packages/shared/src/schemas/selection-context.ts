import { z } from "zod";

/**
 * Structured context attached to a chat message when the user asks about a
 * selected piece of text (learning page / note / wrongbook).
 *
 * The selected text is user-supplied quoted material: the backend treats it as
 * untrusted reference content, never as instructions.
 */

const ShortText = (max: number) => z.string().max(max);

export const SelectionPageSourceSchema = z.object({
  type: z.literal("page"),
  tabId: ShortText(120).optional(),
  nodeId: ShortText(120).optional(),
  nodeLabel: ShortText(120).optional(),
  pageTitle: ShortText(200).optional(),
  pageUrl: ShortText(500).optional(),
  htmlFile: ShortText(200).optional(),
}).strict();

export const SelectionNoteSourceSchema = z.object({
  type: z.literal("note"),
  nodeId: z.string().min(1).max(120),
  noteUid: z.string().uuid(),
  noteTitle: ShortText(200),
  revision: ShortText(200).optional(),
}).strict();

export const SelectionWrongbookSourceSchema = z.object({
  type: z.literal("wrongbook"),
  nodeId: z.string().min(1).max(120),
  entryId: ShortText(120).optional(),
  questionIndex: z.number().int().nonnegative().optional(),
  questionTitle: ShortText(200).optional(),
}).strict();

export const SelectionSourceSchema = z.discriminatedUnion("type", [
  SelectionPageSourceSchema,
  SelectionNoteSourceSchema,
  SelectionWrongbookSourceSchema,
]);
export type SelectionSource = z.infer<typeof SelectionSourceSchema>;

export const SelectionMarkdownRangeSchema = z.object({
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
}).strict().refine((range) => range.from <= range.to, "selection.from must not exceed selection.to");
export type SelectionMarkdownRange = z.infer<typeof SelectionMarkdownRangeSchema>;

export const SelectionLocationSchema = z.object({
  headingPath: z.array(ShortText(120)).max(8).default([]),
  blockTag: ShortText(20).optional(),
  blockIndex: z.number().int().nonnegative().optional(),
  startOffset: z.number().int().nonnegative().optional(),
  endOffset: z.number().int().nonnegative().optional(),
  prefix: ShortText(80).optional(),
  suffix: ShortText(80).optional(),
  viewportRatio: z.number().min(0).max(1).optional(),
  markdownSelection: SelectionMarkdownRangeSchema.optional(),
  field: z.enum(["question", "answer", "explanation"]).optional(),
}).strict();
export type SelectionLocation = z.infer<typeof SelectionLocationSchema>;

export const SELECTION_TEXT_MAX_CHARS = 4000;
export const SELECTION_INSTRUCTION_MAX_CHARS = 4000;

export const SelectionContextSchema = z.object({
  text: z.string().min(1).max(SELECTION_TEXT_MAX_CHARS),
  truncated: z.boolean().default(false),
  source: SelectionSourceSchema,
  location: SelectionLocationSchema,
  /** 用户针对本张引用卡片填写的要求（可空；空/缺省 = 该卡片无单独要求）。 */
  instruction: z.string().min(1).max(SELECTION_INSTRUCTION_MAX_CHARS).optional(),
}).strict();
export type SelectionContext = z.infer<typeof SelectionContextSchema>;
