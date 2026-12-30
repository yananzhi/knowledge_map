import { z } from "zod";

// --- 笔记大纲折叠状态（后端进程内存，不落盘） ---
// 设计见 docs/UI功能设计/笔记编辑器大纲折叠与定位需求.md。
// 每个笔记按 userId + noteUid 隔离保存折叠节点 key 列表；默认全部展开。

/** 大纲节点 key（结构路径，如 "0"、"0.1"；虚拟占位同样使用其结构路径） */
export const NoteOutlineKeySchema = z.string().min(1).max(256);

/** GET /api/note-outline-state/:userId/:noteUid 返回体 */
export const NoteOutlineStateSchema = z.object({
  collapsedKeys: z.array(NoteOutlineKeySchema).max(5000).default([]),
});
export type NoteOutlineState = z.infer<typeof NoteOutlineStateSchema>;

/** PUT /api/note-outline-state/:userId/:noteUid 的 body */
export const NoteOutlineStatePutBodySchema = z.object({
  collapsedKeys: z.array(NoteOutlineKeySchema).max(5000),
});
export type NoteOutlineStatePutBody = z.infer<typeof NoteOutlineStatePutBodySchema>;

/** noteUid 校验（与 NoteIdentitySchema 保持一致） */
export const NoteOutlineNoteUidSchema = z.string().uuid();