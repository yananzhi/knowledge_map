/**
 * batch-wake-parent.ts — M8 S-N2 通道 B：受控唤醒父 Agent。
 *
 * 触发条件（三条同时成立，否则返回 false → 调用方退化为 S-N1 回推）：
 *  1. batch 有失败任务（由 reportBatchTerminal 的 deps.wake 分支保证：failed.length > 0 才调）；
 *  2. 该 session `statusByUserSession === "idle"`；
 *  3. 5s 内抢到**共享** MapService 写锁（`app.mapService` 那一把经 DI 传进来；
 *     禁止 `new MapService()`——实例锁互不竞争，见 M8 §1.6/M8-D3）。
 *
 * R5 取舍：锁内 turn 一旦起跑，无论其成败都返回 true（turn 自己的消息已落会话，
 * 此时再回推会双报；宁可漏一次唤醒，不刷屏）。只有"没起跑"（无会话/非 idle/
 * 无 LLM 配置/抢锁超时/起跑前异常）才返回 false → 回推兜底。
 *
 * 合成 user 消息落盘（M8-D8 选项 A，零共享层改动）：wakePrompt 写成面向用户
 * 可读形态（"[系统] 后台批量任务…已结束…请先用 query_batch 核对…"），用户看到
 * 的是一句可解释的系统发言，而非凭空多出的"我说的话"。
 */
import { ConfigService } from "../../services/config-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { sessionTurnRegistry } from "../../services/concurrency/session-turn-registry.js";
import { activeTurnRegistry, type ActiveTurnRegistry } from "../../services/debug/active-turn-registry.js";
import { logWarn } from "../../services/logger.js";
import { sharedSettingsScopeFor } from "../../services/knowledge-maps/paths.js";
import type { AgentFlowInput } from "../agent-flow.js";
import { toBackendLLMConfig } from "./resume.js";
import type { MapService } from "../../services/map-service.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { BatchTerminalSummary } from "./batch-terminal-followup.js";

/** 唤醒抢锁超时（不排队；排队会拖到用户下一条消息之后，语义混乱）。 */
export const WAKE_LOCK_TIMEOUT_MS = 5_000;

export interface BatchWakeContext {
  readonly userId: string;
  readonly dataDir: string;
  /** 共享单例（`app.mapService`）。禁止传 `new MapService()`。 */
  readonly mapService: MapService;
  /** 缺省进程单例；测试注入。 */
  readonly registry?: ActiveTurnRegistry;
  /** 缺省 `new ConfigService(dataDir)`；测试注入。 */
  readonly configService?: ConfigService;
  /**
   * turn 执行器。缺省排干 `executeAgentFlow`（无 SSE 客户端，事件直接 drain；
   * 消息落盘由 agent-flow 自己 append）。测试注入 spy/fake。
   */
  readonly runFlow?: (input: AgentFlowInput) => Promise<void>;
  /** 测试注入唤醒 turn 的 LLM（`modelOverride` 惯例）；生产恒缺席。 */
  readonly modelOverride?: LanguageModelV3;
  readonly lockTimeoutMs?: number;
  readonly onWarn?: (message: string, ctx: Record<string, unknown>) => void;
}

async function defaultRunFlow(input: AgentFlowInput): Promise<void> {
  // 惰性 import：本模块经 background-batch 被 tools/index 间接引用，而 agent-flow 反向
  // 引用装配表/工具工厂 ⇒ 静态 import 会形成 agent-flow ⇄ batch-wake-parent 环。
  // 环本身可容忍，但它让"模块求值期读环内绑定"变成 TDZ 地雷（M9 已实测踩中一次）；
  // 调用期解析彻底消除该类风险（runFlow 只在唤醒时执行，非热路径）。
  const { executeAgentFlow } = await import("../agent-flow.js");
  for await (const _event of executeAgentFlow(input)) {
    // 无 SSE 客户端：事件直接 drain，消息落盘由 agent-flow 自己 append。
  }
}

/**
 * 构造终态唤醒函数（供 `reportBatchTerminal({ wake })` 注入）。
 * true = 已唤醒（调用方跳过回推，写 channel:"wake" marker）；
 * false = 未唤醒（调用方退化为回推）。永不抛错（fail-open 由调用方再兜一层）。
 */
export function buildBatchWakeFn(ctx: BatchWakeContext): (summary: BatchTerminalSummary) => Promise<boolean> {
  const warn = ctx.onWarn ?? logWarn;
  const registry = ctx.registry ?? activeTurnRegistry;
  const configService = ctx.configService ?? (() => {
    const shared = sharedSettingsScopeFor(ctx.dataDir, ctx.userId);
    return new ConfigService(shared.dataDir);
  })();
  const runFlow = ctx.runFlow ?? defaultRunFlow;
  const lockTimeoutMs = ctx.lockTimeoutMs ?? WAKE_LOCK_TIMEOUT_MS;

  return async (summary: BatchTerminalSummary): Promise<boolean> => {
    try {
      // 会话归属（读盘即真相，不信任调用方传入）。
      const batch = await new TaskBatchService(ctx.dataDir).readBatch(ctx.userId, summary.batchId);
      const sessionId = batch.parentSessionId;
      if (!sessionId) {
        warn("batch-wake-parent: 无会话可唤醒，退化为回推", { userId: ctx.userId, batchId: summary.batchId });
        return false;
      }
      // idle 判定（TOCTOU 由共享锁兜底：判定后用户发消息 → 抢锁排队超时 → 退化回推）。
      if (registry.statusByUserSession(ctx.userId, sessionId) !== "idle") {
        return false;
      }
      // LLM 配置（唤醒 turn 要跑 LLM；无 key 起不了 turn，直接退化）。
      let effective: Awaited<ReturnType<ConfigService["getEffectiveLLMConfig"]>>;
      try {
        effective = await configService.getEffectiveLLMConfig(
          sharedSettingsScopeFor(ctx.dataDir, ctx.userId).dirKey,
        );
      } catch (err) {
        warn("batch-wake-parent: LLM 配置读取失败，退化为回推", {
          userId: ctx.userId, batchId: summary.batchId,
          err: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
      if (!effective.api_key) {
        warn("batch-wake-parent: 用户未配置 LLM api_key，退化为回推", {
          userId: ctx.userId, batchId: summary.batchId,
        });
        return false;
      }
      // 占用同一物理会话占位（单次尝试，不排队；被占用则退化为回推）。
      const lease = sessionTurnRegistry.tryClaim(ctx.userId, sessionId);
      if (!lease) {
        return false;
      }
      try {
        await runWakeTurn();
        return true;
      } catch (err) {
        warn("batch-wake-parent: 唤醒路径异常，退化为回推", {
          userId: ctx.userId, batchId: summary.batchId,
          err: err instanceof Error ? err.message : String(err),
        });
        return false;
      } finally {
        lease.release();
      }

      async function runWakeTurn(): Promise<void> {
        // abort 归属：唤醒 turn 自己注册进 activeTurnRegistry ⇒ 用户点"停止"
        // 经 abortByUserSession 照样能中止它（与 chat-send-routes 同通道）。
        const controller = new AbortController();
        const entry = registry.register({ userId: ctx.userId, sessionId, controller });
        try {
          const input: AgentFlowInput = {
            userId: ctx.userId,
            userMessage: summary.wakePrompt,
            dataDir: ctx.dataDir,
            // 后端 LLMConfig → Record（AgentFlowInput.llmConfig 口径；细类型由下游收敛）。
            llmConfig: { ...toBackendLLMConfig(effective) },
            sessionId,
            skillBatch: true,
            mapService: ctx.mapService,
            abortSignal: controller.signal,
            ...(ctx.modelOverride ? { modelOverride: ctx.modelOverride } : {}),
          };
          await runFlow(input);
        } catch (err) {
          // R5：turn 起跑后的失败只记日志（其消息已落会话；再回推会双报）。
          warn("batch-wake-parent: 唤醒 turn 异常终止（不重报）", {
            userId: ctx.userId, batchId: summary.batchId, sessionId,
            err: err instanceof Error ? err.message : String(err),
          });
        } finally {
          entry.dispose();
        }
      }
    } catch (err) {
      warn("batch-wake-parent: 未预期异常，退化为回推", {
        userId: ctx.userId, batchId: summary.batchId,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  };
}
