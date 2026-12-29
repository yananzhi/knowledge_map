/**
 * ask_user — 结构化向用户提问（对标 Claude Code AskUserQuestion）。
 *
 * LLM 调用后 execute 挂起（await 内存 Promise），前端由 tool_call_start
 * 渲染 AskUserCard，用户经 POST /ask-response 提交后唤醒，同 turn 续跑。
 * pendingAskMap 仅内存，不落盘；backend 重启后旧 ask 自然走超时分支。
 */

import { jsonSchema } from "ai";
import {
  generateMessageId,
  ASK_USER_TIMEOUT_MS,
  AskUserArgsSchema,
  type AskUserAnswer,
} from "@knowledge-world/shared";
import type { ToolContext } from "./context.js";
import type { ToolResult, AgentToolDef } from "./types.js";
import { isWholeNoteRewriteConfirmedByAskUser } from "./note-rewrite-intent.js";

export const ASK_USER_TOOL_NAME = "ask_user";

/** 允许测试注入短超时（默认 ASK_USER_TIMEOUT_MS）。 */
export interface AskUserToolOptions {
  timeoutMs?: number;
}

interface PendingAsk {
  resolve: (answer: AskUserAnswer) => void;
  reject: (err: Error) => void;
  /** short 档的超时 timer；none 档为 null（永不超时，abort 照常走 reject）。 */
  timer: ReturnType<typeof setTimeout> | null;
  payload: {
    ask_id: string;
    question: string;
    options: string[];
    allow_free_text: boolean;
    option_mode: "single" | "multiple";
    placeholder?: string;
    required: boolean;
    timeout_mode: "short" | "none";
  };
  userId: string;
  sessionId: string;
}

/** 进程内挂起表。key=`${userId}:${sessionId}:${askId}`。 */
const pendingAskMap = new Map<string, PendingAsk>();

export function pendingAskKey(userId: string, sessionId: string, askId: string): string {
  return `${userId}:${sessionId}:${askId}`;
}

/** 测试/路由用：当前挂起数。 */
export function pendingAskCount(): number {
  return pendingAskMap.size;
}

/** 测试隔离：清空挂起表（含 timer 清理）。挂起的 execute 以 reject 结算，
 * 避免调用方永久悬挂并持有 ToolExecutionQueue。 */
export function _clearPendingAsks(): void {
  for (const p of pendingAskMap.values()) {
    if (p.timer !== null) clearTimeout(p.timer);
    p.reject(new Error("ask_user cleared"));
  }
  pendingAskMap.clear();
}

/** 路由层唤醒：成功返回 true；不存在（含已处理/重复提交）返回 "not-found"。 */
export function resolveAskResponse(
  userId: string,
  sessionId: string,
  askId: string,
  answer: { selected_options?: string[]; free_text?: string; skipped?: boolean },
): true | "not-found" {
  const key = pendingAskKey(userId, sessionId, askId);
  const pending = pendingAskMap.get(key);
  if (!pending) return "not-found";
  pendingAskMap.delete(key);
  if (pending.timer !== null) clearTimeout(pending.timer);
  // 后校验：required 项空提交视为路由层 400（此处防御性兜底）。
  pending.resolve({
    ask_id: askId,
    selected_options: answer.selected_options ?? [],
    free_text: answer.free_text ?? "",
    timed_out: false,
    ...(answer.skipped === true ? { skipped: true as const } : {}),
  });
  return true;
}

/** 刷新恢复：取该 session 当前挂起的 ask（含 call 寻址，payload 由工具侧补 call_id）。 */
export function getPendingAskForSession(
  userId: string,
  sessionId: string,
): (PendingAsk["payload"] & { ask_id: string }) | null {
  const prefix = `${userId}:${sessionId}:`;
  for (const [key, p] of pendingAskMap) {
    if (key.startsWith(prefix)) {
      return { ...p.payload, ask_id: p.payload.ask_id };
    }
  }
  return null;
}

/** 供路由层在 abort 时批量取消某 session 的挂起（Stop/切编辑模式）。 */
export function rejectPendingAsksForSession(userId: string, sessionId: string, reason: string): number {
  const prefix = `${userId}:${sessionId}:`;
  let n = 0;
  for (const [key, p] of [...pendingAskMap]) {
    if (key.startsWith(prefix)) {
      pendingAskMap.delete(key);
      if (p.timer !== null) clearTimeout(p.timer);
      p.reject(new Error(reason));
      n++;
    }
  }
  return n;
}

export function makeAskUserTools(ctx: ToolContext, opts?: AskUserToolOptions): Record<string, AgentToolDef> {
  const timeoutMs = opts?.timeoutMs ?? ASK_USER_TIMEOUT_MS;
  /** short 档分钟数（描述文案与常量同源，改 ASK_USER_TIMEOUT_MS 自动同步）。 */
  const timeoutMinutes = ASK_USER_TIMEOUT_MS / 60_000;
  const sessionId = ctx.rawLog?.sessionId ?? "";

  return {
    [ASK_USER_TOOL_NAME]: {
      description: [
        "需要用户做选择、确认风险操作、或缺少关键信息无法继续时，必须调用 ask_user，禁止在正文里列选项让人打字回复。",
        "question 简洁明确，options 给 2-6 项互斥完备的选项，必要时 allow_free_text 让用户补充。",
        "硬要求：options 与 allow_free_text 至少其一为真——只给 question、不给选项也不开自由文本的调用会被直接拒绝（用户会看到一个点不了提交的空卡片）。开放问题必须开 allow_free_text。",
        "不要用 ask_user 问已有答案的问题；不要一次问多个独立主题（拆成多次调用）。",
        "question 与 options 可含 LaTeX（用 $...$ / $$...$$）。",
        `timeout_mode 由你按任务自主决定：short（默认，${timeoutMinutes} 分钟无应答按 timed_out:true 自动继续）；none（永不超时，一直等用户作答，出题/练习/需用户思考时用）。`,
        "当工具结果含 timed_out:true，表示用户超时未答，你应基于上下文自动选择最优项继续推理，并在回复中说明选择及原因。",
      ].join(" "),
      inputSchema: jsonSchema({
        type: "object" as const,
        properties: {
          question: { type: "string" as const, description: "提问标题，1-500 字符" },
          options: { type: "array" as const, items: { type: "string" as const }, description: "选项列表，0-6 项，每项 1-80 字符；与 allow_free_text 至少其一为真" },
          allow_free_text: { type: "boolean" as const, description: "是否显示自由文本输入框（Other），默认 false" },
          option_mode: { type: "string" as const, enum: ["single", "multiple"], description: "单选或多选，默认 single" },
          placeholder: { type: "string" as const, description: "自由文本框占位，1-100 字符" },
          required: { type: "boolean" as const, description: "是否必答，默认 true；false 时用户可跳过" },
          timeout_mode: { type: "string" as const, enum: ["short", "none"], description: `超时档：short=${timeoutMinutes}分钟无应答自动继续（默认）；none=永不超时一直等用户，考题/需思考场景用` },
        },
        required: ["question"],
        additionalProperties: false,
      }),
      readOnly: true,
      silent: false,
      mapDirty: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = AskUserArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            result: "error",
            display: `ask_user 参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          };
        }
        if (!sessionId) {
          return { success: false, result: "error", display: "ask_user 需要会话上下文，当前无 sessionId" };
        }
        // 已 abort 的 signal 不再挂起：直接抛错，避免等到超时才以 timed_out 续跑。
        if (ctx.abortSignal?.aborted) {
          throw new Error("ask_user aborted");
        }
        const args = parsed.data;
        const askId = generateMessageId();
        const options = args.options ?? [];

        const answer = await new Promise<AskUserAnswer>((resolve, reject) => {
          const key = pendingAskKey(ctx.userId, sessionId, askId);
          const onAbort = (): void => {
            if (!pendingAskMap.has(key)) return;
            const p = pendingAskMap.get(key);
            if (p) {
              pendingAskMap.delete(key);
              if (p.timer !== null) clearTimeout(p.timer);
              p.reject(new Error("ask_user aborted"));
            }
          };
          // none 档永不超时：不设 timer（abort/回答照常结算）；short 档走 timeoutMs。
          const timer =
            args.timeout_mode === "none"
              ? null
              : setTimeout(() => {
                  if (!pendingAskMap.has(key)) return;
                  pendingAskMap.delete(key);
                  ctx.abortSignal?.removeEventListener("abort", onAbort);
                  resolve({ ask_id: askId, selected_options: [], free_text: "", timed_out: true });
                }, timeoutMs);
          // 包裹 resolve/reject：结算时摘除 abort 监听，避免长复用 signal 上的监听泄漏。
          const wrappedResolve = (a: AskUserAnswer): void => {
            ctx.abortSignal?.removeEventListener("abort", onAbort);
            resolve(a);
          };
          const wrappedReject = (e: Error): void => {
            ctx.abortSignal?.removeEventListener("abort", onAbort);
            reject(e);
          };
          pendingAskMap.set(pendingAskKey(ctx.userId, sessionId, askId), {
            resolve: wrappedResolve,
            reject: wrappedReject,
            timer,
            payload: {
              ask_id: askId,
              question: args.question,
              options,
              allow_free_text: args.allow_free_text,
              option_mode: args.option_mode,
              ...(args.placeholder ? { placeholder: args.placeholder } : {}),
              required: args.required,
              timeout_mode: args.timeout_mode,
            },
            userId: ctx.userId,
            sessionId,
          });
          ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });
        }).catch((err: unknown) => ({ __aborted: true, err }) as unknown as AskUserAnswer);

        if ((answer as unknown as { __aborted?: boolean }).__aborted === true) {
          throw (answer as unknown as { err: Error }).err;
        }
        const a = answer as AskUserAnswer;
        // 用户通过 AskUser 明确确认“整篇重写并覆盖当前笔记”时，为本轮 note 工具授予 rewrite 权限。
        // 只认用户实际回答（而非模型在工具参数里的自述）；授权不跨越本轮或其它会话。
        if (
          !a.timed_out
          && ctx.noteTools?.target?.kind === "existing"
          && !ctx.noteTools.target.readOnly
          && isWholeNoteRewriteConfirmedByAskUser(args.question, a)
        ) {
          ctx.noteTools.readState.rewriteApprovedByUser = true;
        }
        if (a.timed_out) {
          return {
            success: true,
            result: "success",
            display: "等待用户回答超时，LLM 将自动选择最优项继续",
            data: { ask_id: a.ask_id, selected_options: [], free_text: "", timed_out: true },
          };
        }
        const picked = a.selected_options.length > 0 ? `已选：${a.selected_options.join("、")}` : "";
        const text = a.free_text ? `补充：${a.free_text}` : "";
        const skipped = (a as AskUserAnswer & { skipped?: boolean }).skipped === true;
        const summary = skipped ? "用户跳过了提问" : ["用户已回答", picked, text].filter(Boolean).join("；");
        return {
          success: true,
          result: "success",
          display: summary,
          data: {
            ask_id: a.ask_id,
            selected_options: a.selected_options,
            free_text: a.free_text,
            timed_out: false,
            ...(skipped ? { skipped: true } : {}),
          },
        };
      },
      toModelOutput: async ({ output }: { output: ToolResult }): Promise<{ type: "text"; value: string }> => {
        const data = (output.data ?? {}) as Partial<AskUserAnswer>;
        if (data.timed_out) {
          return {
            type: "text",
            value: "用户超时未回答（timed_out:true）。请基于上下文自动选择最优项继续推理，并在回复中说明你的选择及原因，不要重复提问。",
          };
        }
        const parts: string[] = [];
        if (data.selected_options && data.selected_options.length > 0) {
          parts.push(`用户选择：${data.selected_options.join("、")}`);
        }
        if (data.free_text) {
          parts.push(`用户补充：${data.free_text}`);
        }
        if ((data as { skipped?: boolean }).skipped === true) {
          parts.push("用户跳过了提问，请按默认假设继续。");
        }
        return { type: "text", value: parts.length > 0 ? parts.join("；") : "用户已提交空回答，请按默认假设继续。" };
      },
    },
  };
}
