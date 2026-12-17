import crypto from "node:crypto";
import { guardConfig } from "./guard-config.js";

export const LOOP_BREAKER_CONFIG = {
  maxConsecutiveSameTool: guardConfig.loopBreaker.maxConsecutiveSameTool,
  maxIdenticalCalls: guardConfig.loopBreaker.maxIdenticalCalls,
  resetOnDifferentTool: true,
};

export type LoopBreakerConfig = typeof LOOP_BREAKER_CONFIG;

function argsHash(args: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 16);
}

export class LoopBreaker {
  private config: LoopBreakerConfig;
  private consecutiveCalls: Map<string, number> = new Map();
  private identicalCalls: Map<string, number> = new Map();
  private lastToolName: string | null = null;

  constructor(config?: Partial<LoopBreakerConfig>) {
    this.config = { ...LOOP_BREAKER_CONFIG, ...config };
  }

  check(
    toolName: string,
    args: Record<string, unknown>
  ): { allowed: boolean; reason?: string } {
    const key = `${toolName}:${argsHash(args)}`;

    // Update counters BEFORE checking (so first call = count 1)
    const newIdenticalCount = (this.identicalCalls.get(key) ?? 0) + 1;
    this.identicalCalls.set(key, newIdenticalCount);

    // Check identical calls (same tool + same args)
    if (newIdenticalCount > this.config.maxIdenticalCalls) {
      return {
        allowed: false,
        reason: `重复操作被拦截：你已经对同一个目标执行了相同操作`,
      };
    }

    // Check consecutive same tool
    if (this.config.resetOnDifferentTool && toolName !== this.lastToolName) {
      this.consecutiveCalls.clear();
    }

    const consecutiveCount = (this.consecutiveCalls.get(toolName) ?? 0) + 1;
    this.consecutiveCalls.set(toolName, consecutiveCount);
    this.lastToolName = toolName;

    if (consecutiveCount > this.config.maxConsecutiveSameTool) {
      return {
        allowed: false,
        reason: `循环断路器拦截：连续调用 ${toolName} 过多，请先回复用户`,
      };
    }

    return { allowed: true };
  }

  reset(): void {
    this.consecutiveCalls.clear();
    this.identicalCalls.clear();
    this.lastToolName = null;
  }
}
