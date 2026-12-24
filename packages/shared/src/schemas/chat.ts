import { z } from "zod";
import { ThinkingEffortLevelSchema } from "./thinking.js";
import { LlmSelectionSchema } from "./config.js";
import { SelectionContextSchema } from "./selection-context.js";
import { CurrentContextSchema } from "./current-context.js";

export const ChatMessageStatus = z.enum(["complete", "streaming", "interrupted", "error"]);
export type ChatMessageStatus = z.infer<typeof ChatMessageStatus>;

let messageIdCounter = 0;

/** Generate a message id (same shape as session ids: m_ prefix).
 *  Includes a process-unique counter to guarantee uniqueness even when
 *  multiple messages are created within the same millisecond (e.g. when
 *  appending 100 messages in a tight loop, ms-precision timestamps can
 *  collide, causing appendOrUpdateMessage to replace rather than add). */
export function generateMessageId(): string {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const ms = pad(now.getMilliseconds(), 3);
  messageIdCounter = (messageIdCounter + 1) % 10000;
  return `m_${date}_${time}_${ms}_${String(messageIdCounter).padStart(4, "0")}`;
}

/** One persisted tool execution card (a frozen terminal snapshot of a
 *  tool_call_start/tool_call_end pair). Mirrors the frontend ToolResultItem
 *  minus the transient "loading" status — only success/error/rejected persist.
 *  `detail` is truncated at collection time (TOOL_RESULT_DETAIL_CAP in
 *  agent-flow) so session files stay small; the schema stays lenient (no max)
 *  so an overlong hand-edited value can never fail a whole-session parse. */
export const ChatNoteProposalRefSchema = z.object({
  proposalId: z.string().uuid(),
  kind: z.enum(["create", "change"]),
  changeCount: z.number().int().nonnegative(),
}).strict();
export type ChatNoteProposalRef = z.infer<typeof ChatNoteProposalRefSchema>;

export const ChatToolResultSchema = z.object({
  call_id: z.string().min(1),
  tool_name: z.string().min(1),
  display: z.string(),
  detail: z.string().optional(),
  link: z.string().optional(),
  status: z.enum(["success", "error", "rejected"]),
  rejection_reason: z.string().optional(),
  duration_ms: z.number().optional(),
  /** B方案：发起后台 batch 的工具卡片携带 batch_id，会话落盘即消息↔任务关联真相
   *  （`start_batch` 成功时随卡片落盘，供面板启动轮询；没有它 zod 会在读回时把该字段
   *  strip 掉，关联在重载后静默丢失）。
   *  Compat-extension（chat sessions 在版本化数据系统之外，不 bump 版本）：
   *  2026-09-24 batch_id persistence（仅 start_batch 成功时写，见 agent-flow
   *  toPersistedToolResult）。老会话无此字段 → optional，读盘不受影响。
   *  chat 会话不走 node/map/config/mastery 的版本化迁移体系，加可选字段无需递增数据版本。 */
  batch_id: z.string().optional(),
  /** 笔记建议的小型引用（只用于卡片定位；状态与正文另行读取建议接口）。 */
  noteProposal: ChatNoteProposalRefSchema.optional(),
});

export type ChatToolResult = z.infer<typeof ChatToolResultSchema>;

/** 聊天图片：只收光栅格式（与 AI SDK ImagePart mediaType 对齐）。 */
export const ChatImageMediaTypeSchema = z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export type ChatImageMediaType = z.infer<typeof ChatImageMediaTypeSchema>;

/** 单张图片上限 20MB（base64 体积约 27MB，走现有 JSON/SSE 通道可承受）。 */
export const CHAT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** 单条消息最多 8 张图。 */
export const CHAT_MESSAGE_MAX_IMAGES = 8;

/** 会话落盘的图片元信息（只存引用，永不存 base64；
 *  字节存 packages/backend/data/{userId}/attachments/，见 attachment-service）。
 *  Compat-extension（chat 会话在版本化数据系统之外，不 bump 版本）：
 *  2026-09-28 chat images（optional，默认 []，老会话读盘不受影响）。 */
export const ChatImageSchema = z.object({
  /** 内容寻址 id（att_<sha256hex前16>），对应附件文件名。 */
  id: z.string().min(1),
  mediaType: ChatImageMediaTypeSchema,
  /** 编码后字节数。 */
  bytes: z.number().int().min(1),
  /** 内在宽高（PNG 由 IHDR 解析；JPEG/WebP/GIF 缺席即未知）。 */
  width: z.number().int().min(1).optional(),
  height: z.number().int().min(1).optional(),
  /** 显示名（剥路径，仅展示）。 */
  name: z.string().optional(),
});

export type ChatImage = z.infer<typeof ChatImageSchema>;

/** 聊天发送请求携带的图片（base64 上传形态；后端准入后转 ChatImage 落盘）。 */
export const ChatImageUploadSchema = z.object({
  mediaType: ChatImageMediaTypeSchema,
  /** base64 编码的图片字节（允许 dataURL 前缀，后端兼容剥离）。 */
  data: z.string().min(1),
  name: z.string().optional(),
});

export type ChatImageUpload = z.infer<typeof ChatImageUploadSchema>;

/** 单条用户消息最多携带的划选引用卡片数。 */
export const SELECTION_CONTEXTS_MAX = 20;

export const ChatMessageSchema = z.object({
  /** Global-unique message id. Defaulted at parse time for legacy messages
   *  (lazy backfill persists it on next session write). */
  id: z.string().min(1).default(() => generateMessageId()),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  ts: z.string().datetime(),
  /** Terminal status: complete / streaming / interrupted / error.
   *  Legacy messages default to complete. */
  status: ChatMessageStatus.default("complete"),
  /** Turn id (trace_id) that produced this message — absent for legacy/user messages. */
  turn_id: z.string().optional(),
  /** Persisted tool execution cards for this turn (keeps tool cards visible
   *  after reload / session switch / multi-page align). Absent in legacy
   *  messages → defaults to []. Only terminal statuses are persisted
   *  ("loading" is streaming-transient and rejected by ChatToolResultSchema).
   *  Compat-extension registration (no CURRENT_DATA_VERSION bump — chat
   *  sessions are outside the versioned node/map/config/mastery system):
   *  2026-09-03 tool_results persistence. */
  tool_results: z.array(ChatToolResultSchema).default([]),
  /** 本消息携带的图片（用户消息；落盘只存元信息，字节见附件目录）。
   *  缺席/空即纯文本（老会话默认 []）。 */
  images: z.array(ChatImageSchema).default([]),
  /** 消息种类（compat-extension 2026-12-10 per-session 模型切换，不 bump 版本）：
   *  - 缺席 = 普通消息；
   *  - "model-switch" = 切模型 notice（role 恒为 user，内容形如
   *    "[model changed: ...]"；进 LLM 上下文，前端渲染为灰色分隔带而非气泡）。
   *  chat 会话在版本化数据系统之外，加可选字段无需递增数据版本。 */
  kind: z.enum(["model-switch"]).optional(),
  /** 本轮用户通过划选菜单引用的内容（选区文本 + 来源/位置）。
   *  optional：老会话/普通消息缺席即无引用；chat 会话在版本化数据系统之外，无需递增版本。 */
  selection_context: SelectionContextSchema.optional(),
  /** 一条消息可携带多张划选引用卡片（「填入到会话」多次累积后一次发送）。
   *  单卡片仍写入 selection_context 兼容旧数据；多卡片写入本字段。 */
  selection_contexts: z.array(SelectionContextSchema).max(SELECTION_CONTEXTS_MAX).optional(),
  /** 本轮发送时聊天输入区三槽（当前笔记 / 当前学习页面 / 当前考试）快照。
   *  optional：老会话/普通消息缺席即无；chat 会话不在版本化数据体系内，无需递增版本。 */
  current_context: CurrentContextSchema.optional(),
});

export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const IntentType = z.enum(["update_map", "learn_detail", "generate_page", "chat"]);

export const IntentSchema = z.object({
  type: IntentType,
  node_id: z.string().optional(),
  node_label: z.string().optional(),
  parent_id: z.string().optional(),
  page_title: z.string().optional(),
  detail: z.string().optional(),
});

export type Intent = z.infer<typeof IntentSchema>;

export const ChatRequestSchema = z.object({
  message: z.string().min(1),
  history: z.array(ChatMessageSchema).optional(),
  /** 随本消息发送的图片（base64 上传形态，最多 CHAT_MESSAGE_MAX_IMAGES 张）。 */
  images: z.array(ChatImageUploadSchema).max(CHAT_MESSAGE_MAX_IMAGES).optional(),
});

export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export const ChatResponseSchema = z.object({
  reply: z.string(),
  intent: IntentSchema.optional(),
  updated_nodes: z.array(z.string()).optional(),
});

export type ChatResponse = z.infer<typeof ChatResponseSchema>;

// --- Multi-session schemas ---

export const TitleSourceSchema = z.enum(["user", "llm"]);
export type TitleSource = z.infer<typeof TitleSourceSchema>;

export const SessionMetaSchema = z.object({
  id: z.string(),
  node_id: z.string().optional(),
  title: z.string().optional(),
  title_source: TitleSourceSchema.optional(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  message_count: z.number().int().min(0).default(0),
  archived: z.boolean().default(false),
});

export type SessionMeta = z.infer<typeof SessionMetaSchema>;

export const ChatSessionIndexSchema = z.object({
  _version: z.number().default(2),
  sessions: z.array(SessionMetaSchema).default([]),
  active_session_id: z.string().optional(),
});

export type ChatSessionIndex = z.infer<typeof ChatSessionIndexSchema>;

/** Durable model-context checkpoint. Raw session messages remain untouched. */
export const ChatCompactionSchema = z.object({
  version: z.literal(1),
  summary: z.string().min(1).max(20_000),
  covered_through_message_id: z.string().min(1),
  prefix_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  source_message_ids: z.array(z.string().min(1)).min(1),
  created_at: z.string().datetime(),
  model: z.string().min(1),
}).strict();

export type ChatCompaction = z.infer<typeof ChatCompactionSchema>;

export const ChatSessionSchema = z.object({
  id: z.string(),
  node_id: z.string().optional(),
  title: z.string().optional(),
  title_source: TitleSourceSchema.optional(),
  created_at: z.string().datetime(),
  messages: z.array(ChatMessageSchema).default([]),
  /** 会话级 LLM 覆盖（compat-extension 2026-12-10，不 bump 版本）：
   *  - llm_name 缺席 = 跟随全局 active_llm；指向已删配置 = 回退全局 + 前端黄条。
   *  - thinking_effort 缺席 = 用该配置自带的 thinking_effort（再缺席则 catalog 默认）；
   *    可独立于 llm_name 存在（只切档位不切模型时只存它）。
   *  chat 会话在版本化数据系统之外，加可选字段无需递增数据版本。 */
  llm_name: z.string().min(1).optional(),
  llm_selection: LlmSelectionSchema.optional(),
  thinking_effort: ThinkingEffortLevelSchema.optional(),
  /** 上轮实际生效的路由 key（`${protocol}://${归一化 model}`），供切模型 notice 比对。
   *  缺席 = 未知（老会话首轮不插 notice，避免误报）。 */
  last_llm_route: z.string().optional(),
  /** Summary checkpoint for older chat turns; never replaces messages. */
  compaction: ChatCompactionSchema.optional(),
  /** 归属知识地图（V1：创建时记录 dirKey；V0/老文件缺席）。
   *  会话不许跨图：readSession 发现归属与当前 scope 不符即视为不存在。
   *  chat 会话在版本化数据系统之外，加可选字段无需递增数据版本。 */
  map_id: z.string().min(1).optional(),
});

export type ChatSession = z.infer<typeof ChatSessionSchema>;

export interface ToolCallResult {
  tool_name: string;
  args: Record<string, unknown>;
  result: "success" | "error" | "rejected";
  display?: string;
  detail?: string;
  rejection_reason?: string;
  updated_nodes?: string[];
  data?: Record<string, unknown>;
  link?: string;
  duration_ms?: number;
}

// --- Chat guidance word schemas ---

export const ChatGuidanceWordSchema = z.object({
  text: z.string(),
  message: z.string(),
});

export type ChatGuidanceWord = z.infer<typeof ChatGuidanceWordSchema>;

/**
 * Fallback guidance words shown when LLM generation fails or times out.
 * These are hardcoded so the UI always has something to display.
 */
export const FALLBACK_GUIDANCE: ChatGuidanceWord[] = [
  { text: "这跟生活有啥关系？", message: "这个知识在现实生活中哪里用得到？给我举个例子" },
  { text: "跟我学过的有啥联系？", message: "这个跟我已经知道的什么知识有联系？" },
  { text: "给我出个有趣的题", message: "给我出一道跟这个有关的有趣题目" },
  { text: "再说简单点呗", message: "我还没太懂，用更简单的话再说一遍" },
];
