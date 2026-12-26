import fse from "fs-extra";
import { randomUUID } from "node:crypto";
import { atomicRename } from "./concurrency/atomic-rename.js";
import { runFileTransaction, type TxBuilder, type TransactionHooks } from "./concurrency/journal.js";
import path from "node:path";
import { streamText, stepCountIs, type StreamTextResult, type ToolSet } from "ai";
import { createModel, type LLMConfig, type LanguageModelV3 } from "./llm/llm.js";
import {
  type ChatMessage,
  type ChatSession,
  type ChatSessionIndex,
  type SessionMeta,
  type TitleSource,
  type ChatImage,
  type ChatImageMediaType,
  type SelectionContext,
  type CurrentContext,
  type ThinkingEffortLevel,
  ChatSessionSchema,
  ChatSessionIndexSchema,
  ChatMessageSchema,
  ChatCompactionSchema,
  type ChatCompaction,
} from "@knowledge-world/shared";
import { logWarn, logError } from "./logger.js";
import { homeMapIdForScope } from "./knowledge-maps/paths.js";
import { readImageBytes } from "./attachment-service.js";
import { LlmRawLogService, type LlmRawLogRecord } from "./llm/llm-raw-log-service.js";
import { hashAssembly, type AssemblyHash } from "../agents/assembly-hash.js";
import { formatSelectionContextForModel, formatSelectionInstructionForModel } from "../agents/selection-context-prompt.js";
import { formatCurrentContextForModel } from "../agents/current-context-prompt.js";
import { formatCompactionContext, isCompactionValid, projectCompactedHistory } from "./chat-compaction.js";
import { assessChatContextBudget, estimateToolSchemas } from "./chat-context-budget.js";
import { runAutomaticCompaction, type AutoCompactionTurn } from "./chat-auto-compaction.js";
import { withGitWorkspaceGate } from "./concurrency/git-workspace-gate.js";

const ARCHIVE_THRESHOLD = 100;
const CONTEXT_TRUNCATE_THRESHOLD = 80;
const CONTEXT_KEEP_COUNT = 60;

/**
 * In-memory per-user chat content revision counter, for frontend sync polling
 * (multi-page consistency — see plan/tmp/2026-08-13-chat-multi-page-consistency.md).
 * Mirrors MapService.mapRevisions semantics: bumped at logical boundaries
 * (every session file mutation), reset to 0 on backend restart (frontend caches
 * a value > 0 → sees mismatch → refreshes once — correct, data may have changed).
 * Module-level singleton so ALL ChatService instances share the counter.
 */
const chatRevisions = new Map<string, number>();

/** Serialize read-modify-write mutations across ChatService instances in this process. */
const sessionMutationTails = new Map<string, Promise<void>>();

async function withSessionMutationLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = sessionMutationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  sessionMutationTails.set(key, current);
  await previous;
  try {
    return await fn();
  } finally {
    if (sessionMutationTails.get(key) === current) sessionMutationTails.delete(key);
    release();
  }
}

/** Current chat revision for a user (default 0). In-memory only. */
export function getChatRevision(userId: string): number {
  return chatRevisions.get(userId) ?? 0;
}

/** Bump the chat revision for a user by 1 and return the new value. */
export function bumpChatRevision(userId: string): number {
  const next = (chatRevisions.get(userId) ?? 0) + 1;
  chatRevisions.set(userId, next);
  return next;
}

/** Clear all chat revisions (test isolation). */
export function resetChatRevisions(): void {
  chatRevisions.clear();
}

/** Checkpoints are optional acceleration data; corrupt metadata must not hide a session. */
function parseSessionForRead(raw: unknown): ChatSession {
  if (raw !== null && typeof raw === "object" && "compaction" in raw
    && !ChatCompactionSchema.optional().safeParse(raw.compaction).success) {
    const session = ChatSessionSchema.parse({ ...raw, compaction: undefined });
    logWarn("chat-service: ignoring corrupt compaction checkpoint", { sessionId: session.id });
    return session;
  }
  return ChatSessionSchema.parse(raw);
}

/** Message accepted by append APIs — id/status/tool_results are optional at the
 *  call site and filled by ChatMessageSchema.parse (id generated,
 *  status=complete, tool_results=[]). */
export type ChatMessageInput = Omit<ChatMessage, "id" | "status" | "tool_results" | "images"> &
  Partial<Pick<ChatMessage, "id" | "status" | "tool_results" | "images">>;

type SessionModelPatch = {
  llm_name?: string | null;
  selection?: ChatSession["llm_selection"] | null;
  thinking_effort?: ThinkingEffortLevel | null;
};

/** 单张发模型图片：落盘元信息 + 原始字节（AI SDK ImagePart 输入形态）。 */
export interface ChatTurnImage {
  meta: ChatImage;
  data: Uint8Array;
}

/** 发往 streamText 的消息：纯文本沿用 string；带图时升级为 parts 数组
 * （AI SDK v6 UserModelMessage.content 形态，各 provider adapter 自行翻译）。 */
export type ChatModelMessageContent =
  | string
  | Array<
      | { type: "text"; text: string }
      | { type: "image"; image: Uint8Array; mediaType: ChatImageMediaType }
    >;

export interface ChatModelMessage {
  role: "user" | "assistant";
  content: ChatModelMessageContent;
  ts: string;
}

/** 历史消息还原为发模型形态：有 images 元信息则读盘组 image part；
 *  附件缺失（被手动删除）→ 占位文本，不炸整轮。
 *  stripImages=true（目标模型 vision=false，P0-3 剥图）：图片一律不带，
 *  改在文本后追加忽略提示（历史图删不掉，只能剥离 + 告知模型）。 */
async function toModelMessage(
  dataDir: string,
  userId: string,
  m: {
    role: "user" | "assistant";
    content: string;
    ts: string;
    images?: ChatImage[];
    selection_context?: SelectionContext;
    selection_contexts?: SelectionContext[];
    current_context?: CurrentContext;
  },
  memImages?: Map<string, ChatTurnImage>,
  stripImages?: boolean,
): Promise<ChatModelMessage> {
  const refs = m.images ?? [];
  const selectionContexts = [
    ...(m.selection_context ? [m.selection_context] : []),
    ...(m.selection_contexts ?? []),
  ];
  const withSelection = (text: string): string => {
    const blocks: string[] = [];
    if (m.current_context) blocks.push(formatCurrentContextForModel(m.current_context));
    if (selectionContexts.length > 0) {
      const total = selectionContexts.length;
      blocks.push(selectionContexts.map((ctx, i) => {
        const index = i + 1;
        const quoteBlock = formatSelectionContextForModel(ctx, { index, total });
        const instruction = ctx.instruction?.trim();
        return instruction
          ? `${quoteBlock}\n\n${formatSelectionInstructionForModel(instruction, index)}`
          : quoteBlock;
      }).join("\n\n"));
    }
    return blocks.length > 0 ? `${blocks.join("\n\n")}\n\n${text}` : text;
  };
  if (refs.length === 0) {
    return { role: m.role, content: withSelection(m.content), ts: m.ts };
  }
  if (stripImages) {
    return {
      role: m.role,
      content: withSelection(`${m.content}\n[系统提示：当前模型不支持图片，已忽略 ${refs.length} 张历史图片，仅根据文字继续作答]`),
      ts: m.ts,
    };
  }
  const parts: Extract<ChatModelMessageContent, unknown[]> = [{ type: "text", text: withSelection(m.content) }];
  let missing = 0;
  for (const ref of refs) {
    const mem = memImages?.get(ref.id);
    const found = mem
      ? { data: mem.data, mediaType: mem.meta.mediaType }
      : await readImageBytes(dataDir, userId, ref.id);
    if (found && found.mediaType === ref.mediaType) {
      parts.push({ type: "image", image: found.data, mediaType: found.mediaType });
    } else {
      missing++;
    }
  }
  if (missing > 0) {
    (parts[0] as { type: "text"; text: string }).text +=
      `\n[系统提示：${missing} 张历史图片已丢失，仅根据文字继续作答]`;
  }
  return { role: m.role, content: parts, ts: m.ts };
}

/** 发模型文本量统计（数组 content 只计 text part）。 */
function modelContentChars(content: ChatModelMessageContent): number {
  if (typeof content === "string") return content.length;
  return content.reduce((sum, p) => sum + (p.type === "text" ? p.text.length : 0), 0);
}

/** True when a raw session JSON has messages missing id/status (legacy V<10
 *  format). Must inspect RAW data — ChatSessionSchema.parse already fills
 *  defaults, so parsed output can't reveal what was on disk. */
function hasLegacyMessages(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const messages = (raw as { messages?: unknown }).messages;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  return messages.some(
    (m) => typeof m !== "object" || m === null ||
      typeof (m as { id?: unknown }).id !== "string" ||
      typeof (m as { status?: unknown }).status !== "string",
  );
}

let sessionIdCounter = 0;

function generateSessionId(): string {
  const now = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const ms = pad(now.getMilliseconds(), 3);
  // Append a process-unique counter to guarantee uniqueness even when two
  // sessions are created within the same millisecond (common in tests that
  // create multiple sessions back-to-back).
  sessionIdCounter = (sessionIdCounter + 1) % 10000;
  return `s_${date}_${time}_${ms}_${String(sessionIdCounter).padStart(4, "0")}`;
}

/** Default maxOutputTokens when user doesn't configure max_tokens.
 *  Must be large enough for Agent multi-step tool calls (e.g. create_intro_page
 *  with long HTML content). 100k covers all reasonable Agent workflows. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 100000;

export class ChatService {
  private dataDir: string;
  private readonly transactionHooks?: TransactionHooks;

  constructor(dataDir: string, opts?: { transactionHooks?: TransactionHooks }) {
    this.dataDir = dataDir;
    this.transactionHooks = opts?.transactionHooks;
  }

  private userDir(userId: string): string {
    return path.join(this.dataDir, userId);
  }

  private sessionsDir(userId: string): string {
    return path.join(this.userDir(userId), "chat-sessions");
  }

  private archiveDir(userId: string): string {
    return path.join(this.sessionsDir(userId), "_archive");
  }

  private indexPath(userId: string): string {
    return path.join(this.sessionsDir(userId), "_index.json");
  }

  private sessionPath(userId: string, sessionId: string, archived = false): string {
    const dir = archived ? this.archiveDir(userId) : this.sessionsDir(userId);
    return path.join(dir, `${sessionId}.json`);
  }

  private sessionMutationKey(userId: string, sessionId: string): string {
    return `${path.resolve(this.sessionsDir(userId))}\u0000${sessionId}`;
  }

  private indexMutationKey(userId: string): string {
    return `${path.resolve(this.sessionsDir(userId))}\u0000_index`;
  }

  /** Lock order for multi-file session operations: session file lock → index lock. */
  private withIndexLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    return withSessionMutationLock(this.indexMutationKey(userId), fn);
  }

  /**
   * Multi-file session mutations (session JSON + _index.json, archive move,
   * delete) use the same journal/transaction semantics as map writes. There are
   * no map directories involved, so no map gate is acquired here.
   */
  private async runSessionTransaction<T>(
    label: string,
    prepare: (builder: TxBuilder) => Promise<T> | T,
    signal?: AbortSignal,
  ): Promise<T> {
    const result = await runFileTransaction({
      dataDir: this.dataDir,
      mapDirs: [],
      bumpRevision: false,
      label,
      hooks: this.transactionHooks,
      signal,
      prepare,
    });
    return result.value;
  }

  // --- Index operations ---

  async readIndex(userId: string): Promise<ChatSessionIndex> {
    try {
      const raw = await fse.readJson(this.indexPath(userId));
      return ChatSessionIndexSchema.parse(raw);
    } catch {
      return ChatSessionIndexSchema.parse({});
    }
  }

  async writeIndex(userId: string, index: ChatSessionIndex): Promise<void> {
    const parsed = ChatSessionIndexSchema.parse(index);
    await fse.ensureDir(this.sessionsDir(userId));
    const finalPath = this.indexPath(userId);
    const tmpPath = `${finalPath}.${randomUUID()}.tmp`;
    await fse.writeJson(tmpPath, parsed, { spaces: 2 });
    try {
      await atomicRename(tmpPath, finalPath);
    } finally {
      await fse.remove(tmpPath).catch(() => undefined);
    }
  }

  // --- Session CRUD ---

  async createSession(userId: string, opts?: { nodeId?: string; title?: string }): Promise<ChatSession> {
    const id = generateSessionId();
    const now = new Date().toISOString();
    // 会话—地图硬绑定：V1 下记录归属图（dirKey 即 mapId），V0 缺席。
    // 调用方传的 userId 恒为 scope 目录键（路由层已重写），此处直接取用。
    const homeMapId = homeMapIdForScope(this.dataDir, userId);
    const session: ChatSession = {
      id,
      node_id: opts?.nodeId,
      title: opts?.title,
      created_at: now,
      messages: [],
      ...(homeMapId ? { map_id: homeMapId } : {}),
    };

    return withSessionMutationLock(this.sessionMutationKey(userId, id), async () => {
      await this.withIndexLock(userId, async () => {
        await this.runSessionTransaction("chat-service:createSession", async (builder) => {
          await builder.mkdir(this.sessionsDir(userId));
          await builder.write(
            this.sessionPath(userId, id),
            JSON.stringify(ChatSessionSchema.parse(session), null, 2),
          );
          const index = await this.readIndex(userId);
          index.sessions.unshift({
            id,
            node_id: opts?.nodeId,
            title: opts?.title,
            created_at: now,
            updated_at: now,
            message_count: 0,
            archived: false,
          });
          index.active_session_id = id;
          await builder.write(
            this.indexPath(userId),
            JSON.stringify(ChatSessionIndexSchema.parse(index), null, 2),
          );
        });
      });

      return session;
    });
  }

  /** Parse a session file and report whether it needs a lazy backfill write. */
  private async loadSession(
    userId: string,
    sessionId: string,
  ): Promise<{
    readonly session: ChatSession;
    readonly archived: boolean;
    readonly needsBackfill: boolean;
    readonly needsMapBackfill: boolean;
  } | null> {
    let session: ChatSession | null = null;
    let archived = false;
    let needsBackfill = false;
    try {
      const raw = await fse.readJson(this.sessionPath(userId, sessionId));
      needsBackfill = hasLegacyMessages(raw);
      session = parseSessionForRead(raw);
    } catch {
      try {
        const raw = await fse.readJson(this.sessionPath(userId, sessionId, true));
        needsBackfill = hasLegacyMessages(raw);
        session = parseSessionForRead(raw);
        archived = true;
      } catch {
        return null;
      }
    }

    // 会话—地图硬绑定（V1）：归属与当前 scope 不符的错位文件视为不存在，
    // 同 ID 会话分属两图时互不可见；缺字段老文件懒回填归属。
    // V0 无地图概念，跳过（expectedMapId 为 null）。
    const expectedMapId = homeMapIdForScope(this.dataDir, userId);
    let needsMapBackfill = false;
    if (expectedMapId !== null) {
      if (session.map_id !== undefined && session.map_id !== expectedMapId) {
        logWarn("chat-service: refusing cross-map session read (treating as not-found)", {
          userId, sessionId: session.id, fileMapId: session.map_id, expectedMapId, archived,
        });
        return null;
      }
      if (session.map_id === undefined) {
        session.map_id = expectedMapId;
        needsMapBackfill = true;
      }
    }

    return { session, archived, needsBackfill, needsMapBackfill };
  }

  async readSession(userId: string, sessionId: string): Promise<ChatSession | null> {
    const loaded = await this.loadSession(userId, sessionId);
    if (!loaded) return null;
    if (!loaded.needsBackfill && !loaded.needsMapBackfill) return loaded.session;

    // Lazy backfill: legacy session files may have messages without id/status
    // (pre-V10 format) or be missing map_id. Persist the parsed result once so
    // later reads are stable. The re-read and write happen under the session
    // mutation lock so a concurrent append/title/compaction write is never
    // overwritten by this stale pre-backfill snapshot.
    return withSessionMutationLock(this.sessionMutationKey(userId, sessionId), async () => {
      const current = await this.loadSession(userId, sessionId);
      if (!current) return null;
      if (current.needsBackfill || current.needsMapBackfill) {
        try {
          await this.writeSessionFileAtomic(userId, current.session, current.archived);
          bumpChatRevision(userId);
          if (current.needsBackfill) {
            logWarn("chat-service: backfilled legacy messages with id/status", {
              userId, sessionId: current.session.id, messageCount: current.session.messages.length,
            });
          }
          if (current.needsMapBackfill) {
            logWarn("chat-service: backfilled missing session map_id", {
              userId, sessionId: current.session.id, map_id: current.session.map_id,
            });
          }
        } catch (err) {
          logWarn("chat-service: session backfill write failed (read continues)", {
            userId, sessionId: current.session.id, err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return current.session;
    });
  }

  /**
   * Read without the lazy-backfill write. Callers that already hold the session
   * mutation lock persist the parsed/backfilled fields in their own write.
   */
  private async loadSessionForMutation(userId: string, sessionId: string): Promise<ChatSession | null> {
    const loaded = await this.loadSession(userId, sessionId);
    return loaded?.session ?? null;
  }

  /** Atomically publish a checkpoint without replacing messages appended while its summary was generated. */
  async storeCompactionCheckpoint(
    userId: string,
    sessionId: string,
    checkpointInput: ChatCompaction,
    expectedPrevious: unknown,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const checkpoint = ChatCompactionSchema.parse(checkpointInput);
    signal?.throwIfAborted();
    const publish = () => this.runSessionTransaction("chat-service:store-compaction", async (builder) => {
      signal?.throwIfAborted();
      const current = await this.loadSessionForMutation(userId, sessionId);
      if (!current) return false;
      if (JSON.stringify(current.compaction ?? null) !== JSON.stringify(expectedPrevious ?? null)) return false;
      // A stale previous checkpoint (its covered messages were edited) is not a
      // concurrent change: the caller saw it, re-planned from full history and is
      // replacing it. Concurrency is guarded by the checkpoint equality check above
      // and by validating the new checkpoint's full covered-prefix fingerprint below.
      if (!isCompactionValid(current.messages, checkpoint)) return false;
      const coveredIndex = current.messages.findIndex((message) => message.id === checkpoint.covered_through_message_id);
      const sourceEndIndex = current.messages.findIndex((message) => message.id === checkpoint.source_message_ids.at(-1));
      if (coveredIndex < 0 || sourceEndIndex < 0 || sourceEndIndex > coveredIndex) return false;
      const sourceStartIndex = current.messages.findIndex((message) => message.id === checkpoint.source_message_ids[0]);
      if (sourceStartIndex < 0 || sourceStartIndex > sourceEndIndex) return false;
      if (JSON.stringify(current.messages.slice(sourceStartIndex, sourceEndIndex + 1).map((message) => message.id))
        !== JSON.stringify(checkpoint.source_message_ids)) return false;

      current.compaction = checkpoint;
      const index = await this.readIndex(userId);
      const meta = index.sessions.find((entry) => entry.id === sessionId);
      const archived = meta?.archived ?? false;
      await builder.write(
        this.sessionPath(userId, sessionId, archived),
        JSON.stringify(ChatSessionSchema.parse(current), null, 2),
      );
      return true;
    }, signal);
    const published = await withGitWorkspaceGate(this.userDir(userId), () =>
      withSessionMutationLock(this.sessionMutationKey(userId, sessionId), () =>
        this.withIndexLock(userId, publish),
      ), { signal },
    );
    if (published) bumpChatRevision(userId);
    return published;
  }

  /** Write a session file atomically (tmp + rename) so a concurrent GET can
   *  never read a half-written JSON — required once incremental streaming
   *  snapshots raise session write frequency. */
  private async writeSessionFileAtomic(userId: string, session: ChatSession, archived = false): Promise<void> {
    const dir = archived ? this.archiveDir(userId) : this.sessionsDir(userId);
    await fse.ensureDir(dir);
    const finalPath = this.sessionPath(userId, session.id, archived);
    const tmpPath = `${finalPath}.${randomUUID()}.tmp`;
    await fse.writeJson(tmpPath, ChatSessionSchema.parse(session), { spaces: 2 });
    // 2026-10-18 收口：原为裸 `fse.move(tmp, final, {overwrite})`——**没有重试**，Windows 上
    // 目标文件被并发读者/杀软持句柄时 rename 瞬时 EPERM 会直接把这次快照写失败（流式快照写入
    // 频率高，概率不低）。改用统一原子发布工具（限时预算 + 退避 + 抖动，见 concurrency/atomic-rename.ts）。
    try {
      await atomicRename(tmpPath, finalPath);
    } finally {
      await fse.remove(tmpPath).catch(() => undefined);
    }
  }

  async appendMessage(userId: string, sessionId: string, message: ChatMessageInput): Promise<ChatSession | null> {
    return this.appendOrUpdateMessage(userId, sessionId, message);
  }

  /** Append a message, or replace an existing one with the same id (idempotent
   *  by message id — position preserved). id/status are optional at the call
   *  site and filled by ChatMessageSchema.parse (id generated, status=complete).
   *  Every session file mutation bumps the chat revision so polling clients
   *  re-fetch (multi-page consistency). */
  async appendOrUpdateMessage(userId: string, sessionId: string, message: ChatMessageInput): Promise<ChatSession | null> {
    return withSessionMutationLock(this.sessionMutationKey(userId, sessionId), async () => {
      const session = await this.loadSessionForMutation(userId, sessionId);
      if (!session) return null;

      const parsed = ChatMessageSchema.parse(message);
      const idx = session.messages.findIndex((m) => m.id === parsed.id);
      if (idx >= 0) {
        session.messages[idx] = parsed;
      } else {
        session.messages.push(parsed);
      }

      // Update session file + index (+ optional auto-archive) atomically under
      // the index lock; the session lock is already held.
      await this.withIndexLock(userId, async () => {
        await this.runSessionTransaction("chat-service:appendMessage", async (builder) => {
          const index = await this.readIndex(userId);
          const meta = index.sessions.find((s) => s.id === sessionId);
          const content = JSON.stringify(ChatSessionSchema.parse(session), null, 2);
          const shouldArchive =
            session.messages.length >= ARCHIVE_THRESHOLD && !!meta && !meta.archived;
          const alreadyArchived = !!meta?.archived;
          if (shouldArchive || alreadyArchived) {
            await builder.mkdir(this.archiveDir(userId));
            await builder.write(this.sessionPath(userId, sessionId, true), content);
            if (!alreadyArchived) {
              await builder.delete(this.sessionPath(userId, sessionId, false));
            }
          } else {
            await builder.mkdir(this.sessionsDir(userId));
            await builder.write(this.sessionPath(userId, sessionId, false), content);
          }
          if (meta) {
            meta.message_count = session.messages.length;
            meta.updated_at = new Date().toISOString();
          }
          if (shouldArchive && meta) {
            meta.archived = true;
            if (index.active_session_id === sessionId) {
              const nextActive = index.sessions.find((s) => !s.archived);
              index.active_session_id = nextActive?.id;
            }
          }
          await builder.write(
            this.indexPath(userId),
            JSON.stringify(ChatSessionIndexSchema.parse(index), null, 2),
          );
        });
      });

      bumpChatRevision(userId);
      return session;
    });
  }

  async archiveSession(userId: string, sessionId: string): Promise<boolean> {
    return withSessionMutationLock(this.sessionMutationKey(userId, sessionId), async () => {
      return this.withIndexLock(userId, async () => {
        return this.archiveSessionUnlocked(userId, sessionId);
      });
    });
  }

  /** Caller holds the session lock and the index lock. */
  private async archiveSessionUnlocked(userId: string, sessionId: string): Promise<boolean> {
    const index = await this.readIndex(userId);
    const meta = index.sessions.find((s) => s.id === sessionId);
    if (!meta || meta.archived) return false;

    const src = this.sessionPath(userId, sessionId);
    const dst = this.sessionPath(userId, sessionId, true);
    if (!(await fse.pathExists(src))) {
      logWarn("chat-service: archiveSession — session file missing", { userId, sessionId });
      return false;
    }

    meta.archived = true;
    if (index.active_session_id === sessionId) {
      // Switch to the next non-archived session, or clear
      const nextActive = index.sessions.find((s) => !s.archived);
      index.active_session_id = nextActive?.id;
    }
    await this.runSessionTransaction("chat-service:archiveSession", async (builder) => {
      await builder.mkdir(this.archiveDir(userId));
      await builder.rename(src, dst);
      await builder.write(
        this.indexPath(userId),
        JSON.stringify(ChatSessionIndexSchema.parse(index), null, 2),
      );
    });
    bumpChatRevision(userId);
    return true;
  }

  async getActiveSession(userId: string): Promise<ChatSession | null> {
    const index = await this.readIndex(userId);
    if (!index.active_session_id) return null;
    return this.readSession(userId, index.active_session_id);
  }

  async setActiveSession(userId: string, sessionId: string): Promise<boolean> {
    return this.withIndexLock(userId, async () => {
      const index = await this.readIndex(userId);
      const meta = index.sessions.find((s) => s.id === sessionId && !s.archived);
      if (!meta) return false;
      index.active_session_id = sessionId;
      await this.writeIndex(userId, index);
      return true;
    });
  }

  async listSessions(userId: string): Promise<SessionMeta[]> {
    const index = await this.readIndex(userId);
    return index.sessions.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  async deleteSession(userId: string, sessionId: string): Promise<boolean> {
    return withSessionMutationLock(this.sessionMutationKey(userId, sessionId), async () => {
      return this.withIndexLock(userId, async () => {
        const index = await this.readIndex(userId);
        const meta = index.sessions.find((s) => s.id === sessionId);
        if (!meta) return false;

        // Remove from index
        index.sessions = index.sessions.filter((s) => s.id !== sessionId);
        // If this was the active session, pick next non-archived or clear
        if (index.active_session_id === sessionId) {
          const nextActive = index.sessions.find((s) => !s.archived);
          index.active_session_id = nextActive?.id;
        }

        // Session file(s) + index are deleted in one journal transaction.
        await this.runSessionTransaction("chat-service:deleteSession", async (builder) => {
          await builder.delete(this.sessionPath(userId, sessionId, false));
          await builder.delete(this.sessionPath(userId, sessionId, true));
          await builder.write(
            this.indexPath(userId),
            JSON.stringify(ChatSessionIndexSchema.parse(index), null, 2),
          );
        });

        // Raw log removal is best-effort after the committed deletion.
        try {
          const rawLogService = new LlmRawLogService(this.dataDir);
          await rawLogService.deleteLogFile(userId, sessionId, meta.title);
        } catch (err) {
          logWarn("chat-service: deleteSession — raw log delete failed after commit", {
            userId,
            sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        }

        bumpChatRevision(userId);
        logWarn("chat-service: deleted session", { userId, sessionId });
        return true;
      });
    });
  }

  async updateSessionTitle(userId: string, sessionId: string, title: string, source: TitleSource = "llm"): Promise<boolean> {
    return withSessionMutationLock(this.sessionMutationKey(userId, sessionId), async () => {
      return this.withIndexLock(userId, async () => {
    const index = await this.readIndex(userId);
    const meta = index.sessions.find((s) => s.id === sessionId);
    if (!meta) return false;

    // CRITICAL: Protect user-set titles from LLM overwrites
    if (source === "llm" && meta.title_source === "user") {
      logWarn("chat-service: LLM title write blocked — user-set title exists", {
        userId, sessionId, currentSource: meta.title_source,
      });
      return false;
    }

    const oldTitle = meta.title;
    meta.title = title;
    meta.title_source = source;

    // Also update the session file
    const session = await this.loadSessionForMutation(userId, sessionId);
    if (session) {
      const msgCountBeforeTitleUpdate = session.messages.length;
      session.title = title;
      session.title_source = source;
      const isArchived = meta.archived;
      await this.runSessionTransaction("chat-service:updateSessionTitle", async (builder) => {
        await builder.mkdir(isArchived ? this.archiveDir(userId) : this.sessionsDir(userId));
        await builder.write(
          this.sessionPath(userId, sessionId, isArchived),
          JSON.stringify(ChatSessionSchema.parse(session), null, 2),
        );
        await builder.write(
          this.indexPath(userId),
          JSON.stringify(ChatSessionIndexSchema.parse(index), null, 2),
        );
      });
    } else {
      await this.writeIndex(userId, index);
    }

    // Rename raw log file to match new title (best-effort after commit)
    try {
      const rawLogService = new LlmRawLogService(this.dataDir);
      await rawLogService.renameLogFile(userId, sessionId, oldTitle, title);
    } catch (err) {
      logWarn("chat-service: updateSessionTitle — raw log rename failed after commit", {
        userId,
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    bumpChatRevision(userId);
    return true;
      });
    });
  }

  /**
   * 设置会话级 LLM 覆盖（P0-2）。
   * @param patch.llm_name 覆盖的配置名；null = 清除（跟随全局）；undefined = 不动。
   * @param patch.thinking_effort 覆盖的档位；null = 清除；undefined = 不动。
   * @returns 更新后的会话；会话不存在/已归档返回 null。
   * 注意：配置名存在性 + 档位合法性由路由层校验（需 ConfigService），本方法只落盘。
   */
  async setSessionModel(
    userId: string,
    sessionId: string,
    request: SessionModelPatch | ((session: ChatSession) => SessionModelPatch),
  ): Promise<ChatSession | null> {
    return withSessionMutationLock(this.sessionMutationKey(userId, sessionId), async () => {
      const session = await this.loadSessionForMutation(userId, sessionId);
      if (!session) return null;
      return this.withIndexLock(userId, async () => {
        const index = await this.readIndex(userId);
        const meta = index.sessions.find((s) => s.id === sessionId && !s.archived);
        if (!meta) return null;
        const patch = typeof request === "function" ? request(session) : request;
        if (patch.llm_name !== undefined) {
          delete session.llm_selection;
          if (patch.llm_name === null) delete session.llm_name;
          else session.llm_name = patch.llm_name;
        }
        if (patch.selection !== undefined) {
          delete session.llm_name;
          if (patch.selection === null) delete session.llm_selection;
          else session.llm_selection = patch.selection;
          if (patch.thinking_effort === undefined) delete session.thinking_effort;
        }
        if (patch.thinking_effort !== undefined) {
          if (patch.thinking_effort === null) delete session.thinking_effort;
          else session.thinking_effort = patch.thinking_effort;
        }
        meta.updated_at = new Date().toISOString();
        await this.runSessionTransaction("chat-service:setSessionModel", async (builder) => {
          await builder.mkdir(meta.archived ? this.archiveDir(userId) : this.sessionsDir(userId));
          await builder.write(
            this.sessionPath(userId, sessionId, meta.archived),
            JSON.stringify(ChatSessionSchema.parse(session), null, 2),
          );
          await builder.write(
            this.indexPath(userId),
            JSON.stringify(ChatSessionIndexSchema.parse(index), null, 2),
          );
        });
        bumpChatRevision(userId);
        return session;
      });
    });
  }

  /**
   * 记录本轮生效路由（P0-3 切模型 notice 比对用）。无可见变化，不 bump revision。
   * @returns false = 会话不存在（已删/归档查询不到，主链路 fail-open 忽略）。
   */
  async updateLastLlmRoute(userId: string, sessionId: string, routeKey: string): Promise<boolean> {
    return withSessionMutationLock(this.sessionMutationKey(userId, sessionId), async () => {
      const session = await this.loadSessionForMutation(userId, sessionId);
      if (!session) return false;
      if (session.last_llm_route === routeKey) return true;
      session.last_llm_route = routeKey;
      await this.writeSessionFileAtomic(userId, session);
      return true;
    });
  }

  // --- Legacy compatibility ---

  /** @deprecated Use getActiveSession for multi-session */
  async readHistory(userId: string): Promise<ChatMessage[]> {
    const session = await this.getActiveSession(userId);
    if (session) return session.messages;

    // Fallback: try old chat-history.json
    try {
      const data = await fse.readJson(path.join(this.userDir(userId), "chat-history.json"));
      return data as ChatMessage[];
    } catch {
      return [];
    }
  }

  /** @deprecated Use createSession + appendMessage for multi-session */
  async saveHistory(userId: string, messages: ChatMessageInput[]): Promise<void> {
    const session = await this.getActiveSession(userId);
    if (session) {
      session.messages = messages.map((m) => ChatMessageSchema.parse(m));
      await this.writeSessionFileAtomic(userId, session);
      bumpChatRevision(userId);
    } else {
      await fse.ensureDir(this.userDir(userId));
      await fse.writeJson(path.join(this.userDir(userId), "chat-history.json"), messages, { spaces: 2 });
    }
  }

  async chatStream(
    userId: string,
    userMessage: string,
    llmConfig: LLMConfig,
    systemPrompt?: string,
    tools?: Record<string, any>,
    modelOverride?: LanguageModelV3,
    maxSteps?: number,
    prepareStep?: any,
    onStepFinish?: any,
    abortSignal?: AbortSignal,
    timeoutMs?: number,
    /**
     * C5-handoff 剪枝：发模型的 history 里剔除指定 id 的消息（run 内委托时 run1 的
     * 纯 handoff 收尾，防 run2 鹦鹉学舌零工具）。只影响发模型的 prompt，
     * updatedHistory（落盘）原样保留。缺省不过滤。
     */
    excludeMessageIds?: string[],
    /**
     * 本 turn 新附图片（落盘元信息 + 原始字节）。缺席/空即纯文本（旧行为零变化）。
     * 历史轮图片经消息自带的 images 元信息读盘还原，无需调用方重复传入。
     */
    images?: ChatTurnImage[],
    sessionId?: string,
    autoCompaction?: AutoCompactionTurn,
  ): Promise<{ result: StreamTextResult<ToolSet, any>; updatedHistory: ChatMessageInput[]; messages: ChatModelMessage[]; assemblyHash: AssemblyHash }> {
    const session = sessionId ? await this.readSession(userId, sessionId) : await this.getActiveSession(userId);
    const history = session?.messages ?? (sessionId ? [] : await this.readHistory(userId));
    const turnImages = images ?? [];

    // vision 门：显式关闭(false)的配置带图直接拒收（友好错走 agent-flow 错误通道）；
    // 缺席（老配置）放行——向后兼容，DEV 现有配置无需改动。
    if (turnImages.length > 0 && (llmConfig as { vision?: boolean }).vision === false) {
      throw new Error("当前模型未开启图片支持，请在设置中为该 LLM 配置打开「支持图片」(vision) 后再发送图片。");
    }

    // P0-3 剥图：目标模型 vision=false 时，历史图片剥离 + 占位告知（历史删不掉，不能像本轮图那样拒收）。
    // 本轮新图仍走上面的拒收（用户显式附图，必须明确告知而不是静默吞掉）。
    const stripHistoryImages = (llmConfig as { vision?: boolean }).vision === false;
    if (stripHistoryImages) {
      logWarn("chat-service: stripping history images for vision=false model", {
        model: (llmConfig as { model?: string }).model ?? "",
      });
    }

    const excluded = new Set(excludeMessageIds ?? []);
    // The route persisted this input before streaming. The live prompt below
    // carries it once; protect its stored copy from both compaction and replay.
    if (autoCompaction) excluded.add(autoCompaction.protectedMessageId);
    const persistedCurrent = autoCompaction
      ? history.find((message) => message.id === autoCompaction.protectedMessageId && message.role === "user")
      : undefined;
    const memImages = new Map(turnImages.map((t) => [t.meta.id, t]));
    const assemble = async (checkpoint: ChatCompaction | undefined, allowTruncation: boolean): Promise<ChatModelMessage[]> => {
      const projected = projectCompactedHistory(history, checkpoint);
      const truncate = allowTruncation && !projected.checkpointUsed && projected.messages.length > CONTEXT_TRUNCATE_THRESHOLD;
      const source = truncate ? projected.messages.slice(-CONTEXT_KEEP_COUNT) : projected.messages;
      const assembled: ChatModelMessage[] = [];
      for (const message of source.filter((item) => !excluded.has(item.id))) {
        assembled.push(await toModelMessage(this.dataDir, userId, message, memImages, stripHistoryImages));
      }
      if (projected.summary) assembled.unshift({ role: "user", content: formatCompactionContext(projected.summary), ts: new Date().toISOString() });
      assembled.push(await toModelMessage(this.dataDir, userId, {
        ...persistedCurrent,
        role: "user",
        content: userMessage,
        ts: new Date().toISOString(),
        images: turnImages.length > 0 ? turnImages.map((t) => t.meta) : persistedCurrent?.images,
      }, memImages));
      if (truncate) {
        assembled.unshift({ role: "user", content: "[系统提示：早期对话历史因长度限制被截断，你只看到最近的对话]", ts: new Date().toISOString() });
        logWarn("chat-service: context truncated", { originalLength: history.length, keptCount: CONTEXT_KEEP_COUNT });
      }
      return assembled;
    };
    const toolEstimate = await estimateToolSchemas(tools);
    const incompleteReasons = [...toolEstimate.incompleteReasons];
    if (turnImages.length > 0 || history.some((message) => (message.images?.length ?? 0) > 0)) {
      incompleteReasons.push("image-references-not-estimated");
    }
    const assess = (candidate: readonly ChatModelMessage[]) => assessChatContextBudget({
      systemPrompt: systemPrompt ?? "", messages: candidate, ...toolEstimate,
      incompleteReasons,
      contextWindowTokens: llmConfig.context_window_tokens,
      maxOutputTokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
    });
    // Automatic admission sees the whole effective history before the legacy
    // message-count truncation. Disabled/older callers retain their old behavior.
    let messages = await assemble(session?.compaction, !autoCompaction?.enabled);
    if (autoCompaction?.enabled && session) {
      const automatic = await runAutomaticCompaction({
        userId, session, turn: autoCompaction, config: llmConfig, modelOverride, signal: abortSignal,
        messages, assess, rebuild: (checkpoint) => assemble(checkpoint, false),
        publish: (checkpoint) => this.storeCompactionCheckpoint(userId, session.id, checkpoint, session.compaction, abortSignal),
      });
      messages = automatic === messages ? await assemble(session.compaction, true) : automatic;
      abortSignal?.throwIfAborted();
    }

    const model = createModel(llmConfig, modelOverride);

    const streamOptions: Record<string, unknown> = {
      model,
      system: systemPrompt,
      messages,
    };

    if (tools && Object.keys(tools).length > 0) {
      streamOptions.tools = tools;
      streamOptions.stopWhen = stepCountIs(maxSteps ?? 30);
    }

    if (prepareStep) streamOptions.prepareStep = prepareStep;
    if (onStepFinish) streamOptions.onStepFinish = onStepFinish;

    streamOptions.maxOutputTokens = llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;

    // Thinking mode control for Anthropic-protocol models
    if (llmConfig.protocol === "anthropic" && !modelOverride) {
      const thinkingMode = (llmConfig as any).thinking_mode ?? "auto";
      if (thinkingMode === "disabled") {
        streamOptions.providerOptions = { anthropic: { thinking: { type: "disabled" } } };
      } else if (thinkingMode === "enabled") {
        const budgetTokens = (llmConfig as any).thinking_budget ?? 10000;
        streamOptions.providerOptions = { anthropic: { thinking: { type: "enabled", budgetTokens } } };
      }
      // "auto" = no providerOptions → model default behavior
    }

    if (abortSignal) streamOptions.abortSignal = abortSignal;
    if (timeoutMs) streamOptions.timeout = { chunkMs: timeoutMs };

    logWarn("chat-service: chatStream params", {
      protocol: llmConfig.protocol,
      model: llmConfig.model,
      max_tokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
      hasTools: tools && Object.keys(tools).length > 0,
      maxSteps,
      historyLength: history.length,
      truncated: history.length > CONTEXT_TRUNCATE_THRESHOLD,
      messages_count: messages.length,
      final_baseURL: (streamOptions.model as any)?.baseURL ?? "unknown",
    });

    // Log total message content size sent to LLM (for budget diagnosis)
    const totalMessageChars = messages.reduce((sum, m) => sum + modelContentChars(m.content), 0);
    const systemPromptChars = systemPrompt?.length ?? 0;
    const budgetDiagnostic = assess(messages);
    logWarn("chat-service: chatStream context size", {
      total_message_chars: totalMessageChars,
      system_prompt_chars: systemPromptChars,
      combined_chars: totalMessageChars + systemPromptChars,
      estimated_input_tokens: Math.round((totalMessageChars + systemPromptChars) / 3.5),
      max_output_tokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
      messages_count: messages.length,
      budget_diagnostic: budgetDiagnostic,
    });

    // M1 assembly snapshot: pure in-memory hash of the exact bytes about to be
    // sent (streamOptions.system/messages/tools). Read-only: never written back
    // into streamOptions, so sent bytes are identical with or without this line.
    const assemblyHash = hashAssembly({
      system: streamOptions.system as string | undefined,
      tools: streamOptions.tools as Record<string, unknown> | undefined,
      messages: streamOptions.messages as ReadonlyArray<unknown>,
    });

    const result = streamText(streamOptions as any);

    const updatedHistory = [...history, {
      role: "user" as const,
      content: userMessage,
      ts: new Date().toISOString(),
      ...(turnImages.length > 0 ? { images: turnImages.map((t) => t.meta) } : {}),
    }];

    return { result, updatedHistory, messages, assemblyHash };
  }

  async generateSessionTitle(
    userId: string,
    sessionId: string,
    userMessage: string,
    assistantContent: string,
    llmConfig: LLMConfig,
    modelOverride?: LanguageModelV3,
    traceId?: string,
  ): Promise<string | null> {
    try {
      // Pre-check: don't waste LLM tokens if user already set a title
      const session = await this.readSession(userId, sessionId);
      if (session?.title_source === "user") {
        logWarn("chat-service: generateSessionTitle skipped — user-set title exists", {
          userId, sessionId,
        });
        return session.title ?? null;
      }
      const model = createModel(llmConfig, modelOverride);

      // For sessions with many messages, summarize the full conversation;
      // for first-exchange sessions, just use the current Q&A pair.
      const isLongConversation = session && session.messages.length > 4;
      const prompt = isLongConversation
        ? `以下是一个学习对话的完整历史。请根据全部内容，生成一个不超过20字的会话标题，概括对话的核心主题。只输出标题本身，不要加引号或其他格式。\n\n${session!.messages.slice(-20).map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content.slice(0, 150)}`).join("\n")}`
        : `根据以下对话内容，生成一个不超过20字的会话标题。只输出标题本身，不要加引号或其他格式。\n\n用户：${userMessage.slice(0, 200)}\n助手：${assistantContent.slice(0, 300)}`;

      // Use the user's configured max_tokens (or default) — reasoning models need
      // enough budget for both thinking and text output. Even for title generation,
      // reasoning models can consume hundreds of tokens on thinking before producing
      // the short title text.
      const maxOutputTokens = llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;

      const startTime = Date.now();
      const result = streamText({
        model,
        messages: [{ role: "user", content: prompt }],
        maxOutputTokens,
      });
      const text = await result.text;
      const durationMs = Date.now() - startTime;

      // Write raw log for title generation
      const rawLogService = new LlmRawLogService(this.dataDir);
      const sessionTitle = session?.title ?? null;
      await rawLogService.appendLog(userId, sessionId, sessionTitle, {
        traceId: traceId ?? "no-trace",
        sessionId,
        callType: "TITLE_GENERATION",
        request: {
          protocol: llmConfig.protocol,
          model: llmConfig.model,
          baseUrl: llmConfig.base_url,
          messages: [{ role: "user", content: prompt }],
          maxOutputTokens,
        },
        response: {
          // finishReason from streamText is a Promise<string> — must await it
          finishReason: String(await (result as any).finishReason ?? "unknown"),
          text: text,
          toolCalls: [],
          usage: (result as any).usage ? {
            inputTokens: (result as any).usage.inputTokens?.total,
            outputTokens: (result as any).usage.outputTokens?.total,
            totalTokens: (result as any).usage.totalTokens,
          } : undefined,
          durationMs,
        },
      });

      const title = text.trim().slice(0, 30);
      if (!title) return null;

      await this.updateSessionTitle(userId, sessionId, title, "llm");
      return title;
    } catch (err) {
      logError("chat-service: generateSessionTitle failed", {
        userId,
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /** @deprecated Use appendMessage for multi-session */
  async saveAssistantMessage(userId: string, history: ChatMessageInput[], content: string): Promise<void> {
    const updated: ChatMessageInput[] = [...history, { role: "assistant" as const, content, ts: new Date().toISOString() }];
    await this.saveHistory(userId, updated);
  }
}
