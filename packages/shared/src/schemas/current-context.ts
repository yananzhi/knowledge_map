import { z } from "zod";

/**
 * 当前界面上下文（聊天输入区三槽：当前笔记 / 当前学习页面 / 当前考试）。
 *
 * 只携带定位指针（标题 + ID），不携带正文 / HTML；服务端按真实请求作用域重新校验并补全。
 */

const IdText = z.string().trim().min(1).max(120);
const TitleText = z.string().trim().min(1).max(200);
const RevisionText = z.string().trim().min(1).max(200);
const NodeTypeText = z.string().trim().min(1).max(60);

/** 相对 HTML 文件名（主页面或 viz/xxx.html）：禁止绝对路径、反斜杠、.. 与 NUL。 */
export const CurrentContextHtmlFileSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.includes("..") &&
      !value.includes("\0") &&
      !value.includes("?") &&
      !value.includes("#"),
    "htmlFile must be a safe relative file name",
  );

export const CurrentContextNoteSchema = z.object({
  nodeId: IdText,
  noteUid: z.string().uuid(),
  revision: RevisionText.optional(),
  title: TitleText,
  readOnly: z.boolean().optional(),
}).strict();
export type CurrentContextNote = z.infer<typeof CurrentContextNoteSchema>;

export const CurrentContextPageSchema = z.object({
  nodeId: IdText,
  htmlFile: CurrentContextHtmlFileSchema,
  title: TitleText,
  nodeType: NodeTypeText.optional(),
}).strict();
export type CurrentContextPage = z.infer<typeof CurrentContextPageSchema>;

export const CurrentContextExamSchema = CurrentContextPageSchema;
export type CurrentContextExam = z.infer<typeof CurrentContextExamSchema>;

export const CurrentContextSchema = z.object({
  note: CurrentContextNoteSchema.nullable().optional(),
  page: CurrentContextPageSchema.nullable().optional(),
  exam: CurrentContextExamSchema.nullable().optional(),
}).strict();
export type CurrentContext = z.infer<typeof CurrentContextSchema>;

/** 归一化后的服务端上下文：三个键恒在，空槽为 null。 */
export interface CurrentUiContext {
  note: CurrentContextNote | null;
  page: CurrentContextPage | null;
  exam: CurrentContextExam | null;
}
