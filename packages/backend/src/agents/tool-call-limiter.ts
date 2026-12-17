import { guardConfig } from "./guard-config.js";

/** Hard limit on total tool calls across all steps in a single agent flow.
 *  Prevents a malicious or confused LLM from exhausting resources by calling
 *  many tools per round (maxSteps only limits LLM round trips, not total
 *  tool calls). Value is loaded from guard.config.ini. */

export const MAX_TOOL_CALLS = guardConfig.agentFlow.maxToolCalls;

export class ToolCallLimiter {
  private count = 0;
  private readonly limit: number;

  constructor(limit?: number) {
    this.limit = limit ?? MAX_TOOL_CALLS;
  }

  /** Increment counter and check if the limit has been reached.
   *  Returns { allowed: true } if under limit, { allowed: false, reason } if at/over limit. */
  check(): { allowed: boolean; reason?: string } {
    this.count++;
    if (this.count > this.limit) {
      return {
        allowed: false,
        reason: `总工具调用次数已达上限（${this.limit}次），请停止调用工具并回复用户`,
      };
    }
    return { allowed: true };
  }

  /** Current call count (for logging / diagnostics). */
  get currentCount(): number {
    return this.count;
  }

  /** The configured limit. */
  get maxLimit(): number {
    return this.limit;
  }

  reset(): void {
    this.count = 0;
  }
}
