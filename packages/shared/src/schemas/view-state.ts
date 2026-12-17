import { z } from "zod";
import { NoteScopeSchema } from "./notes.js";

// --- View-state schemas (跨端视图状态同步) ---
// 存储：{dataDir}/{userId}/view-state.json，详见 plan/tmp/2026-09-23-view-state-sync-design.md §4。
// version 预留为 1；新文件，不涉及既有数据格式 migrator。

/** 该会话最后看过的页面（只收录 page / wrongbook / note；help / preview 不记） */
export const LastPageSchema = z.object({
  /** 复用前端 Tab.id 规则：page-<ts> / wrongbook-<ts> */
  tabId: z.string(),
  title: z.string(),
  /** page 类型：相对路径 /api/pages/<user>/<node>/<file> */
  url: z.string().optional(),
  type: z.enum(["page", "wrongbook", "note"]),
  /** page：所属节点 */
  nodeId: z.string().optional(),
  /** page：文件名 */
  htmlFile: z.string().optional(),
  /** wrongbook：所属节点 */
  wrongbookNodeId: z.string().optional(),
  /** note：打开时冻结的明确作用域 */
  noteScope: NoteScopeSchema.optional(),
  /** note：所属节点 */
  noteNodeId: z.string().min(1).optional(),
  /** note：按 UID 验证笔记身份 */
  noteUid: z.string().uuid().optional(),
}).superRefine((value, context) => {
  if (value.type !== "note") return;
  if (!value.noteScope) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["noteScope"], message: "note lastPage requires noteScope" });
  }
  if (!value.noteNodeId) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["noteNodeId"], message: "note lastPage requires noteNodeId" });
  }
  if (!value.noteUid) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["noteUid"], message: "note lastPage requires noteUid" });
  }
});

export type LastPage = z.infer<typeof LastPageSchema>;

/** 单个会话的视图包（包级 LWW，updatedAt 由服务端落盘时生成） */
export const SessionViewSchema = z.object({
  /** 该会话的选点 */
  selectedNodeId: z.string().nullable(),
  /** 该会话最后看过的页面 */
  lastPage: LastPageSchema.nullable(),
  /** 保存时的 activeTab（"map" 或 lastPage.tabId） */
  activeTabId: z.string(),
  /** 服务端落盘时间 — ISO 8601 */
  updatedAt: z.string().datetime(),
  /** 最后写入的浏览器指纹（clientId，多端定位用） */
  updatedBy: z.string().optional(),
});

export type SessionView = z.infer<typeof SessionViewSchema>;

/** 用户级视图状态文件 */
export const ViewStateSchema = z.object({
  /** 数据格式版本，当前为 1 */
  version: z.literal(1).default(1),
  /** 全局地图展开/收缩（collapsed 节点 id 数组） */
  collapsedNodeIds: z.array(z.string()).default([]),
  /** 全局当前会话指针（chat-sessions/_index.json 的镜像，恢复用） */
  activeSessionId: z.string().optional(),
  /** 全局包的 LWW 时间戳 — ISO 8601，服务端生成 */
  globalUpdatedAt: z.string().datetime().optional(),
  /** 全局包最后写入的浏览器指纹（clientId，多端定位用） */
  globalUpdatedBy: z.string().optional(),
  /** 按会话分份的视图包 */
  bySession: z.record(z.string(), SessionViewSchema).default({}),
});

export type ViewState = z.infer<typeof ViewStateSchema>;

/** PUT /api/view-state/:userId 的 body（全可选 scope，未知键 strip） */
export const ViewStatePutBodySchema = z.object({
  /** 浏览器指纹（frontend 按 tab 生成，sessionStorage 存活期；只用于定位，不参与 LWW） */
  clientId: z.string().optional(),
  collapsedNodeIds: z.array(z.string()).optional(),
  activeSessionId: z.string().nullable().optional(),
  sessionView: z.object({
    sessionId: z.string().min(1),
    selectedNodeId: z.string().nullable(),
    lastPage: LastPageSchema.nullable(),
    activeTabId: z.string(),
  }).optional(),
});

export type ViewStatePutBody = z.infer<typeof ViewStatePutBodySchema>;
