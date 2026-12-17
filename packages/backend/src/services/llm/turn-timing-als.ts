import { AsyncLocalStorage } from "node:async_hooks";
import type { TurnTimingAlsStore } from "../../agents/turn-timing-types.js";

/**
 * 模块级 AsyncLocalStorage：让 [llm-fetch] 拦截器（llm.ts createLoggingFetch）
 * 在拿到 LLM 首响应头时，把 durationMs 回传给当前 turn 的 agent-flow，
 * 用于记录 StepTimingBreakdown.llm_connect_ms —— 而不需要改 createModel /
 * chatStream / createLoggingFetch 任何函数签名。
 *
 * agent-flow 在调用 chatService.chatStream 前，用 turnTimingAls.run(store, fn)
 * 包裹，store 里带 onLlmConnect 回调 + currentStep 号。fetch 拦截器通过
 * turnTimingAls.getStore() 取出 store 并回调。
 *
 * 降级：若 AI SDK streamText 跨 await 丢失 async context（store 为 undefined），
 * llm_connect_ms 留 null —— 不影响核心的 llm_stream_receive_ms（主循环度量，
 * 不依赖 ALS）。
 */
export const turnTimingAls = new AsyncLocalStorage<TurnTimingAlsStore>();
