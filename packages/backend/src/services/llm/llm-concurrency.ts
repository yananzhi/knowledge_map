/**
 * LLM 并发限制器：限制同时进行的 LLM HTTP 请求数。
 *
 * 为什么需要：toolQueue（tool-queue.ts）串行化了 tool execute（concurrency=1），
 * 但 LLM 交互本身（主 agent streamText + title generation fire-and-forget +
 * guidance + 子代理 streamText + plan_intro + quiz-evaluate + guard relevance
 * check）可能同时调 LLM API。方舟等 LLM API 不支持大并行，多请求同时会排队
 * /报错（rate limit / 首字节延迟）。
 *
 * 实现：在 createModel 的 fetch 链最外层包装 semaphore，所有 LLM HTTP 请求经
 * 此限制。配置 max_parallel_llm_calls（guard.config.ini [agent_flow]，默认 1
 * = 所有 LLM 调用串行）。mock 测试用 modelOverride 绕过 createModel，不受限。
 */
import { guardConfig } from "../../agents/guard-config.js";

type FetchFunction = typeof globalThis.fetch;

/** 简单的异步 semaphore：限制同时执行的 runExclusive 数量。 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly max: number;

  constructor(max: number) {
    if (max < 1) throw new Error(`Semaphore max must be >= 1, got ${max}`);
    this.max = max;
  }

  /** 当前正在执行的请求数（诊断用）。 */
  get activeCount(): number {
    return this.active;
  }

  /** 配置的最大并发数。 */
  get maxConcurrency(): number {
    return this.max;
  }

  /** 排队执行 fn，保证同时不超过 max 个在跑。 */
  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

// ---------------------------------------------------------------------------
// 全局限制器（per process，懒初始化）
// ---------------------------------------------------------------------------

let globalLlmLimiter: Semaphore | null = null;

/** 获取全局 LLM 并发限制器（首次调用时按 guardConfig 初始化）。 */
export function getLlmLimiter(): Semaphore {
  if (!globalLlmLimiter) {
    globalLlmLimiter = new Semaphore(guardConfig.agentFlow.maxParallelLlmCalls);
  }
  return globalLlmLimiter;
}

/** 重置全局限制器（仅测试用：改配置后强制重建）。 */
export function resetLlmLimiterForTesting(): void {
  globalLlmLimiter = null;
}

// ---------------------------------------------------------------------------
// fetch wrapper
// ---------------------------------------------------------------------------

/** 包装 fetch：每个请求经 semaphore 排队，限制同时进行的 LLM HTTP 请求数。 */
export function createConcurrencyLimitedFetch(
  inner: FetchFunction,
  limiter: Semaphore,
): FetchFunction {
  return async (input, init) => {
    return limiter.runExclusive(() => inner(input, init));
  };
}
