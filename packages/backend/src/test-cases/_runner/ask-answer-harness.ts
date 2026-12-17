/**
 * ask_user 测试自动应答器（模拟前端用户提交）。
 *
 * runCase 执行期间工具真实执行：ask_user 会挂起等待 POST /ask-response。
 * 本 harness 在后台轮询内存 pending 表，有挂起即按 pick 策略 resolve，
 * 让同一 turn 续跑，无需真人点卡片、无需等 120s 超时。
 */
import { ChatService } from "../../services/chat-service.js";
import {
  getPendingAskForSession,
  resolveAskResponse,
} from "../../agents/tools/ask-user-tool.js";

export interface AskPick {
  selected_options?: string[];
  free_text?: string;
  skipped?: boolean;
}

export interface AnsweredAsk {
  ask_id: string;
  question: string;
  answer: AskPick;
}

export function startAskAutoAnswer(
  dataDir: string,
  userId: string,
  pick: (ask: { ask_id: string; question: string; options: string[] }) => AskPick,
  intervalMs = 100,
): { stop: () => void; answered: AnsweredAsk[] } {
  const answered: AnsweredAsk[] = [];
  let stopped = false;
  const chatService = new ChatService(dataDir);
  const timer = setInterval(() => {
    if (stopped) return;
    void (async () => {
      try {
        const index = await chatService.readIndex(userId);
        const sessionId = index.active_session_id;
        if (!sessionId) return;
        const pending = getPendingAskForSession(userId, sessionId);
        if (!pending) return;
        if (answered.some((a) => a.ask_id === pending.ask_id)) return;
        const answer = pick(pending);
        const r = resolveAskResponse(userId, sessionId, pending.ask_id, answer);
        if (r === true) {
          answered.push({ ask_id: pending.ask_id, question: pending.question, answer });
        }
      } catch { /* 轮询 best-effort，忽略竞态 */ }
    })();
  }, intervalMs);
  // 注意：不得 unref 该轮询 timer。timeout_mode=none 的 ask_user 挂起时不设任何
  // ref 句柄（ask-user-tool 仅 short/默认档设 120s 超时 timer）；若 LLM 流已结束、
  // 只剩本轮询时，unref 会让事件循环排空，await 永远等不到下一次 tick
  // （ask-user-quiz-no-timeout 真实录制中实锤：第二个 ask 处戛然而止）。
  // stop() 在 finally 中负责 clearInterval，不会泄漏。
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    answered,
  };
}
