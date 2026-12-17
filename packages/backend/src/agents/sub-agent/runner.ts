/**
 * runner.ts — 通用 SubAgentRunner 核心循环（S2）。
 *
 * runSubAgentLoop 驱动任意注册的 SubAgentSpec 跑完一次子 agent 循环：
 * - 隔离上下文 streamText（只看 spec 的 systemPrompt + 自己 tool-result）
 * - stepCountIs(spec.maxSteps) 步数上限
 * - 子 trace span（childSpan+runSpan 包裹，ALS 自动带嵌套字段）
 * - raw-log 关联（带 traceId + callType）
 * - 计时归因（SubagentBreakdown 回调）
 *
 * 循环逐行照搬 review-animation-agent.ts 行 412-662（已生产验证的分桶计时
 * /raw-log/onTiming 模式），把 review 专属部分抽成 spec 回调：
 * buildSystemPrompt / buildTools / maxSteps / resultParser / callType / toolNameForTiming。
 *
 * S2 不套 wrapTool（对齐现状 explore/review 都没套，且 CoreTool vs AgentToolDef
 * 类型不匹配）。spec.maxToolCalls / loopBreakerConfig 预留，后续步套轻量版
 * wrapSubAgentTools 时用。
 */

import { streamText, stepCountIs } from "ai";
import { appendTraceLog, childSpan, rootSpan, generateTraceId } from "../trace.js";
import { runSpan } from "../trace-span-als.js";
import { extractCacheUsage } from "../usage-cache.js";
import { hashAssembly } from "../assembly-hash.js";
import { logWarn } from "../../services/logger.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { ReviewLogService, verdictOfReport, issuesFoundOfReport } from "../../services/review-log-service.js";
import { classifySkills, resolveSkillInstructions } from "../skills/subagent-activation/classifier.js";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../../services/chat-service.js";
import type { LlmRawLogService, LlmRawLogResponse, LlmRawLogPerStepTiming } from "../../services/llm/llm-raw-log-service.js";
import type { SubagentBreakdown, SubagentStepTiming } from "../../services/debug/turn-registry.js";
import type { CallType } from "../../services/llm/llm-raw-log-service.js";
import type { SubAgentSpec, SubAgentRunInput, SubAgentRunResult, SubAgentSystemExtras } from "./types.js";
import type { DownstreamSkillExtra } from "../skills/skill-snapshot.js";

/** SubAgentType → 默认 CallType 映射 */
function defaultCallType(type: SubAgentSpec["type"]): CallType {
  switch (type) {
    case "review": return "SUBAGENT_REVIEW";
    case "explore": return "SUBAGENT_EXPLORE";
    case "page-gen": return "SUBAGENT_PAGE_GEN";
    case "animation-gen": return "SUBAGENT_ANIMATION_GEN";
    default: return "SUBAGENT_GENERIC";
  }
}

/** 构造 user prompt（description + acceptanceCriteria + inputs.constraints） */
function buildUserPrompt(input: SubAgentRunInput): string {
  const lines: string[] = [input.description];
  if (input.acceptanceCriteria && input.acceptanceCriteria.length > 0) {
    lines.push("", "验收标准：");
    for (const c of input.acceptanceCriteria) lines.push(`- ${c}`);
  }
  const ins = input.inputs;
  const constraintLines: string[] = [];
  if (ins.nodeId) constraintLines.push(`目标节点：${ins.nodeId}`);
  if (ins.filename) constraintLines.push(`HTML 文件：${ins.filename}`);
  if (ins.constraints && Object.keys(ins.constraints).length > 0) {
    constraintLines.push(`参数：${JSON.stringify(ins.constraints)}`);
  }
  if (constraintLines.length > 0) {
    lines.push("", constraintLines.join("\n"));
  }
  return lines.join("\n");
}

/** thinkingMode → streamText 选项（只实现 disabled，对齐现有写法） */
function buildThinkingOptions(
  mode: SubAgentSpec["thinkingMode"],
  protocol: string | undefined,
): Record<string, unknown> {
  if (mode === "disabled") {
    // anthropic 协议用顶层 experimental_thinking（对齐 generate-chat-guidance.ts:257）
    if (protocol === "anthropic") {
      return { experimental_thinking: { type: "disabled" } };
    }
    // 其它协议用 providerOptions.anthropic.thinking（对齐 quiz-evaluate.ts:165）
    return { providerOptions: { anthropic: { thinking: { type: "disabled" } } } };
  }
  // enabled/undefined → 不设，用模型默认（与现状 review/explore 一致）
  return {};
}

/** usage → metrics.tokens */
/** usage 转 metrics（page-gen-spec 的真实上报 parser 复用，保持 token 口径一致）。 */
export function usageToMetrics(usage: unknown): { inputTokens?: number; outputTokens?: number } | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as { inputTokens?: number; outputTokens?: number };
  return { inputTokens: u.inputTokens, outputTokens: u.outputTokens };
}

/** 默认结果解析：finishReason 判 status */
function defaultResultParser(r: {
  text: string;
  usage: unknown;
  finishReason: string;
  input: SubAgentRunInput;
  spec: SubAgentSpec;
  stepCount: number;
  durationMs: number;
  maxSteps: number;
}): SubAgentRunResult {
  // step-count 触顶且允许嵌套 → 请求拆分；否则兜底 completed（避免误判 failed）
  const needsDecomp = r.finishReason === "step-count" && r.spec.allowNesting;
  const status: SubAgentRunResult["status"] = needsDecomp ? "needs-decomposition" : "completed";
  return {
    status,
    report: r.text || "(子代理无文本输出)",
    artifacts: {
      updatedNodeIds: r.input.inputs.nodeId ? [r.input.inputs.nodeId] : [],
      files: [],
    },
    metrics: {
      steps: r.stepCount,
      durationMs: r.durationMs,
      tokens: usageToMetrics(r.usage),
    },
    ...(needsDecomp ? {
      decompositionRequest: {
        reason: `reached maxSteps=${r.maxSteps}`,
        suggestedChildType: r.spec.type,
        suggestedChildSpec: {},
      },
    } : {}),
  };
}

/** P3: 工具结果输出的字符量（回灌上下文的量）。非字符串走 JSON 序列化度量，失败记 0。 */
function toolOutputChars(output: unknown): number {
  try {
    if (typeof output === "string") return output.length;
    if (output === null || output === undefined) return 0;
    return JSON.stringify(output)?.length ?? 0;
  } catch {
    return 0;
  }
}

/** 安全 await（usage/finishReason/text 可能 reject；AI SDK 返回 PromiseLike） */
async function safeAwait<T>(p: PromiseLike<T> | Promise<T> | T): Promise<T | undefined> {
  try {
    return await p;
  } catch {
    return undefined;
  }
}

/** 写 raw-log（失败不致命，只 logWarn） */
async function safeWriteRawLog(
  input: SubAgentRunInput,
  spec: SubAgentSpec,
  data: {
    systemPrompt: string;
    promptText: string;
    toolNames: string[];
    maxSteps: number;
    maxOutputTokens: number;
    finishReason: string;
    text: string;
    rawLogToolCalls: { toolName: string; toolCallId: string; input: unknown }[];
    usage: unknown;
    durationMs: number;
    perStepMs: SubagentStepTiming[];
  },
): Promise<void> {
  if (!input.rawLog) return;
  try {
    const mod = await import("../../services/llm/llm-raw-log-service.js");
    const RawLogService = mod.LlmRawLogService as unknown as new (dataDir: string) => LlmRawLogService;
    const rawLogService = new RawLogService(input.ctx.dataDir);
    const rawUsage = ((): NonNullable<LlmRawLogResponse["usage"]> | undefined => {
      if (!data.usage || typeof data.usage !== "object") return undefined;
      const u = data.usage as {
        inputTokens?: number; outputTokens?: number;
        totalTokens?: number; reasoningTokens?: number;
      };
      return {
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        totalTokens: u.totalTokens,
        ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : {}),
      };
    })();
    const perStepTiming: LlmRawLogPerStepTiming[] = data.perStepMs.map(p => ({
      step: p.step, llmMs: p.llmMs, toolMs: p.toolMs,
      connectMs: p.connectMs, recvMs: p.recvMs,
      toolResultChars: p.toolResultChars,
    }));
    const callType = spec.callType ?? defaultCallType(spec.type);
    await rawLogService.appendLog(
      input.ctx.userId,
      input.rawLog.sessionId,
      input.rawLog.sessionTitle ?? null,
      {
        traceId: input.rawLog.traceId ?? "no-trace",
        sessionId: input.rawLog.sessionId,
        callType,
        request: {
          protocol: input.llmConfigMeta?.protocol ?? "unknown",
          model: input.llmConfigMeta?.model ?? "unknown",
          baseUrl: input.llmConfigMeta?.baseUrl ?? "unknown",
          systemPrompt: data.systemPrompt,
          messages: [{ role: "user", content: data.promptText }],
          tools: data.toolNames,
          maxOutputTokens: data.maxOutputTokens,
          maxSteps: data.maxSteps,
        },
        response: {
          finishReason: data.finishReason,
          text: data.text,
          toolCalls: data.rawLogToolCalls,
          usage: rawUsage,
          durationMs: data.durationMs,
          perStepTiming,
        },
      },
    );
  } catch (err) {
    logWarn("sub-agent-runner: raw log write failed (non-critical)", {
      userId: input.ctx.userId, taskId: input.taskId, type: spec.type,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** P3 台账钩子：新链路审核跑完记一行 reviews.jsonl（fail-open）。 */
async function appendReviewLedger(
  input: SubAgentRunInput,
  data: {
    text: string;
    usage: unknown;
    finishReason: string;
    stepCount: number;
    durationMs: number;
    subagentLlmMs: number;
    subagentToolMs: number;
    perStepMs: SubagentStepTiming[];
    systemPrompt: string;
    promptText: string;
    parsedStatus: SubAgentRunResult["status"];
  },
): Promise<void> {
  try {
    if (input.type !== "generic") return;
    const constraints = input.inputs.constraints ?? {};
    if (constraints.skill !== "review-v2") return;

    const rt = input.runtime as { reviewState?: { editsApplied?: unknown } } | undefined;
    const editsApplied = typeof rt?.reviewState?.editsApplied === "number" ? rt.reviewState.editsApplied : 0;
    const toolResultChars = data.perStepMs.reduce((sum, p) => sum + (p.toolResultChars ?? 0), 0);
    const maxConnectMs = data.perStepMs.reduce((m, p) => Math.max(m, p.connectMs ?? 0), 0);
    const tokens = usageToMetrics(data.usage);
    const reasoningTokens = typeof data.usage === "object" && data.usage !== null
      ? (data.usage as { reasoningTokens?: unknown }).reasoningTokens
      : undefined;
    const str = (v: unknown, fallback: string): string => typeof v === "string" ? v : fallback;
    // raw-log 文件指针：sessionId-title.log（与 LlmRawLogService.makeFileName 同规则，
    // Lifecycle 内复用动态 import，避免顶层依赖 raw-log 模块）。
    let rawLogRef = "";
    if (input.rawLog) {
      try {
        const mod = await import("../../services/llm/llm-raw-log-service.js");
        const Svc = mod.LlmRawLogService as unknown as new (dataDir: string) => {
          makeFileName(sessionId: string, title?: string | null): string;
        };
        rawLogRef = `llm-raw-logs/${new Svc(input.ctx.dataDir).makeFileName(input.rawLog.sessionId, input.rawLog.sessionTitle ?? null)}`;
      } catch {
        rawLogRef = `llm-raw-logs/${input.rawLog.sessionId}.log`;
      }
    }

    await new ReviewLogService(input.ctx.dataDir).appendReview(input.ctx.userId, {
      ts: new Date().toISOString(),
      traceId: input.rawLog?.traceId ?? "no-trace",
      sessionId: input.rawLog?.sessionId ?? "",
      nodeId: input.inputs.nodeId ?? "",
      filename: input.inputs.filename ?? "",
      skill: "review-v2",
      focus: str(constraints.focus, "all"),
      problem: input.description.slice(0, 100),
      verdict: verdictOfReport(data.text, data.parsedStatus, editsApplied),
      issuesFound: issuesFoundOfReport(data.text),
      editsApplied,
      steps: data.stepCount,
      durationMs: data.durationMs,
      llmMs: data.subagentLlmMs,
      toolMs: data.subagentToolMs,
      maxConnectMs,
      ...(tokens?.inputTokens !== undefined ? { inputTokens: tokens.inputTokens } : {}),
      ...(tokens?.outputTokens !== undefined ? { outputTokens: tokens.outputTokens } : {}),
      ...(typeof reasoningTokens === "number" ? { reasoningTokens } : {}),
      inputChars: data.systemPrompt.length + data.promptText.length + toolResultChars,
      toolResultChars,
      mode: str(constraints.mode, "unknown"),
      trigger: str(constraints.trigger, "unknown"),
      model: input.llmConfigMeta?.model ?? "unknown",
      protocol: input.llmConfigMeta?.protocol ?? "unknown",
      rawLogRef,
      traceRef: `traces/agents/ag_${input.taskId}.jsonl`,
    });
  } catch (err) {
    logWarn("sub-agent-runner: review ledger write failed (non-critical)", {
      userId: input.ctx.userId, taskId: input.taskId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 通用子 agent 循环入口 */
export async function runSubAgentLoop(
  input: SubAgentRunInput,
  spec: SubAgentSpec,
): Promise<SubAgentRunResult> {
  const { ctx } = input;
  const startTime = Date.now();

  // 子 span：有父则 childSpan，无则自建 rootSpan
  const span = ctx.parentTraceCtx
    ? childSpan(ctx.parentTraceCtx, input.taskId)
    : rootSpan(generateTraceId(), input.taskId);

  // M7-T1：子 agent 文件路由（一个 agent 一个文件；agentId = ag_{taskId}）。
  // turn 未知不填（聚合期经 turn_trace_id 归位）。
  const agentId = `ag_${input.taskId}`;
  const tlog = (record: Record<string, unknown>): Promise<void> =>
    appendTraceLog(ctx.dataDir, ctx.userId, span.traceId, record, {
      agentId,
      kind: "subagent",
      sessionId: ctx.sessionId ?? null,
      parentAgentId: ctx.parentAgentId ?? null,
      taskId: input.taskId,
    });

  return runSpan(span, async () => {
    const maxSteps = typeof spec.maxSteps === "function" ? spec.maxSteps(input) : spec.maxSteps;
    // S10 B1：按 input.batchId 读快照（无 batchId/老批次/读失败 ⇒ 缺席，fail-open）。
    // 读盘在 system 组装前完成，主 run 内不再重读。
    let batchSnapshot: import("@knowledge-world/shared").SkillSnapshot | undefined;
    if (input.batchId) {
      try {
        batchSnapshot = (await new TaskBatchService(ctx.dataDir).readBatch(ctx.userId, input.batchId)).skillSnapshot;
      } catch (err) {
        logWarn("subagent-runner: 快照读取失败，按无快照继续", {
          userId: ctx.userId, batchId: input.batchId, taskId: input.taskId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // S13 生效快照：dispatch 子用 parentSkills 覆盖 B1 组装（常驻+继承来自父集合；
    // manifest 仍用 batch 冻结本，供子自己的 B2 分类）。顶层任务无 parentSkills ⇒ 等同 batch 快照。
    const effectiveSnapshot = batchSnapshot && input.parentSkills
      ? { ...batchSnapshot, always: input.parentSkills.always, inherited: [...input.parentSkills.inherited] }
      : batchSnapshot;
    // S13 B2：wantsClassifier 的 spec 跑分类（与子 agent 同模型 input.model）。
    // 失败 ⇒ 空（fail-open 只带 B1）。主 run system 此后冻结。
    let extraActivated: DownstreamSkillExtra[] = [];
    if (spec.wantsClassifier && effectiveSnapshot && effectiveSnapshot.manifest.length > 0) {
      try {
        const inheritedNames = effectiveSnapshot.inherited.map((i) => i.name);
        const names = await classifySkills({
          model: input.model,
          taskDescription: input.description,
          acceptanceCriteria: [...(input.acceptanceCriteria ?? [])],
          manifest: effectiveSnapshot.manifest,
          inheritedNames,
          ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
        });
        extraActivated = await resolveSkillInstructions({
          names,
          dataDir: ctx.dataDir,
          userId: ctx.userId,
          manifest: effectiveSnapshot.manifest,
          exclude: new Set(inheritedNames),
        });
      } catch (err) {
        logWarn("subagent-runner: B2 分类链失败，fail-open 只带 B1", {
          userId: ctx.userId, batchId: input.batchId, taskId: input.taskId,
          err: err instanceof Error ? err.message : String(err),
        });
        extraActivated = [];
      }
    }
    const extrasForSpec: SubAgentSystemExtras | undefined = effectiveSnapshot
      ? {
          skillSnapshot: effectiveSnapshot,
          ...(extraActivated.length > 0 ? { extraActivated } : {}),
        }
      : undefined;
    const systemPrompt = spec.buildSystemPrompt(
      input,
      ...(extrasForSpec ? [extrasForSpec] : []),
    );
    const tools = spec.buildTools(
      input,
      ...(extrasForSpec ? [extrasForSpec] : []),
    );
    const promptText = spec.buildUserPrompt ? spec.buildUserPrompt(input) : buildUserPrompt(input);
    const maxOutputTokens = input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

    await tlog({
      event: "subagent_start",
      task_id: input.taskId,
      type: spec.type,
      maxSteps,
    });
    // S13：快照激活落盘（仅 wantsClassifier 的 spec；B1/B2 空数组也记 = 可观测的"判过且无"）。
    // 事件名统一 pagegen_skill_activate（animation-gen 子也用它，task_type 区分）。
    if (extrasForSpec?.skillSnapshot && spec.wantsClassifier) {
      await tlog({
        event: "pagegen_skill_activate",
        task_id: input.taskId,
        task_type: spec.type,
        source: "B1",
        skills: extrasForSpec.skillSnapshot.inherited.map((i) => i.name),
        manifest_version: extrasForSpec.skillSnapshot.manifestVersion,
      });
      await tlog({
        event: "pagegen_skill_activate",
        task_id: input.taskId,
        task_type: spec.type,
        source: "B2",
        skills: extraActivated.map((e) => e.name),
        manifest_version: extrasForSpec.skillSnapshot.manifestVersion,
      });
    }

    // 计时桶初始化（同 review-animation-agent 400-410）
    let subagentLlmMs = 0;
    let subagentToolMs = 0;
    let stepCount = 0;
    const perStepMs: SubagentStepTiming[] = [];
    let phaseStart = startTime;
    let currentBucket: "llm" | "tool" | null = "llm";
    let stepLlmMs = 0;
    let stepToolMs = 0;
    // P3: 本步工具结果字符累计（回灌上下文的量；台账 + raw-log per-step 口径）。
    let stepToolResultChars = 0;
    let stepStartTime = startTime;
    let firstDeltaInStep: number | null = null;
    let stepConnectMs = 0;
    const rawLogToolCalls: { toolName: string; toolCallId: string; input: unknown }[] = [];
    let fullText = "";
    let usage: unknown;
    let finishReason = "unknown";
    let durationMs = 0;
    // finish-step 已收尾当前 step 的 perStepMs；final bucket 只在流中断于
    // LLM/tool 阶段中途（无 finish-step）时才 push 新 perStepMs，避免重复计数
    let finishedStepMidStream = false;

    try {
      const result = streamText({
        model: input.model,
        system: systemPrompt,
        prompt: promptText,
        tools,
        stopWhen: stepCountIs(maxSteps),
        maxOutputTokens,
        abortSignal: input.abortSignal,
        ...buildThinkingOptions(spec.thinkingMode, input.llmConfigMeta?.protocol),
      });

      // fullStream 分桶（同 review-animation-agent 432-541）
      for await (const part of result.fullStream) {
        const now = Date.now();
        const elapsed = now - phaseStart;
        switch (part.type) {
          case "reasoning-delta":
          case "text-delta":
          case "tool-input-delta": {
            if (currentBucket === "tool") {
              subagentToolMs += elapsed;
              stepToolMs += elapsed;
              currentBucket = "llm";
              phaseStart = now;
            }
            if (firstDeltaInStep === null) {
              firstDeltaInStep = now;
              stepConnectMs = now - stepStartTime;
            }
            if (part.type === "text-delta") {
              fullText += (part as { text: string }).text;
            }
            break;
          }
          case "tool-call": {
            if (currentBucket === "llm") {
              subagentLlmMs += elapsed;
              stepLlmMs += elapsed;
              currentBucket = "tool";
              phaseStart = now;
            }
            rawLogToolCalls.push({
              toolName: (part as { toolName: string }).toolName,
              toolCallId: (part as { toolCallId: string }).toolCallId,
              input: (part as { input: unknown }).input,
            });
            // trace 记一条 tool_call（shared-html-tools 内部不写 trace，runner 代写）
            await tlog({
              event: "tool_call",
              task_id: input.taskId,
              tool_name: (part as { toolName: string }).toolName,
              tool_call_id: (part as { toolCallId: string }).toolCallId,
            });
            break;
          }
          case "tool-result": {
            if (currentBucket === "tool") {
              subagentToolMs += elapsed;
              stepToolMs += elapsed;
              currentBucket = "llm";
              phaseStart = now;
            }
            // P3: 累计本步工具结果字符（回灌量）。output 形态不一，统一按字符串度量。
            stepToolResultChars += toolOutputChars((part as { output?: unknown }).output);
            break;
          }
          case "finish-step": {
            if (currentBucket === "llm") {
              subagentLlmMs += elapsed;
              stepLlmMs += elapsed;
            } else if (currentBucket === "tool") {
              subagentToolMs += elapsed;
              stepToolMs += elapsed;
            }
            const stepRecvMs = firstDeltaInStep === null
              ? 0
              : Math.max(0, stepLlmMs - stepConnectMs);
            perStepMs.push({
              step: stepCount,
              llmMs: stepLlmMs,
              toolMs: stepToolMs,
              connectMs: firstDeltaInStep === null ? stepLlmMs : stepConnectMs,
              recvMs: stepRecvMs,
              toolResultChars: stepToolResultChars,
            });
            stepLlmMs = 0;
            stepToolMs = 0;
            stepToolResultChars = 0;
            firstDeltaInStep = null;
            stepConnectMs = 0;
            stepCount++;
            phaseStart = now;
            stepStartTime = now;
            currentBucket = "llm";
            finishedStepMidStream = true;
            break;
          }
          case "error": {
            // AI SDK 把 model doStream 抛的错转成 error part（stream 仍正常结束）。
            // 这里主动抛出，让外层 catch 捕获并标 failed，否则错误被吞、误判 completed。
            const errPart = part as { error?: unknown };
            throw errPart.error instanceof Error
              ? errPart.error
              : new Error(`sub-agent stream error: ${String(errPart.error ?? "unknown")}`);
          }
          default:
            break;
        }
      }
      // 收尾 final bucket：把残余时间累加进总计（subagentLlmMs/subagentToolMs），
      // 但只在流中断于 LLM/tool 阶段中途（无 finish-step 收尾）时才 push 新 perStepMs，
      // 避免 finish-step 已计数后又因残余 delta 重复 push
      const finalElapsed = Date.now() - phaseStart;
      if (currentBucket === "llm") {
        subagentLlmMs += finalElapsed;
        stepLlmMs += finalElapsed;
      } else if (currentBucket === "tool") {
        subagentToolMs += finalElapsed;
        stepToolMs += finalElapsed;
      }
      if (!finishedStepMidStream && (stepLlmMs > 0 || stepToolMs > 0)) {
        const finalRecvMs = firstDeltaInStep === null
          ? 0
          : Math.max(0, stepLlmMs - stepConnectMs);
        perStepMs.push({
          step: stepCount,
          llmMs: stepLlmMs,
          toolMs: stepToolMs,
          connectMs: firstDeltaInStep === null ? stepLlmMs : stepConnectMs,
          recvMs: finalRecvMs,
          toolResultChars: stepToolResultChars,
        });
        stepCount++;
      }

      const text = fullText || (await safeAwait(result.text)) || "";
      usage = await safeAwait(result.usage);
      try {
        finishReason = String((await result.finishReason) ?? "unknown");
      } catch {
        finishReason = "unknown";
      }
      durationMs = Date.now() - startTime;

      // M7-T4：子 agent 收尾写 step_finish（与主流程同构字段，落自己 agent 文件）。
      // runner 是单次 streamText 跑完（per-step usage 不可得），一行记整 turn 总量
      // （step_number = 总步数；requests 语义 = step_finish 行数，由聚合侧统一）。
      if (usage) {
        const cacheReading = extractCacheUsage(usage);
        const subAssembly = hashAssembly({
          system: systemPrompt,
          tools: tools as unknown as Record<string, unknown>,
          messages: [{ role: "user", content: promptText }],
        });
        await tlog({
          event: "step_finish",
          task_id: input.taskId,
          step_number: stepCount,
          finish_reason: finishReason,
          usage_input: (usage as { inputTokens?: { total?: number } })?.inputTokens?.total
            ?? (usage as { inputTokens?: number })?.inputTokens,
          usage_output: (usage as { outputTokens?: { total?: number } })?.outputTokens?.total
            ?? (usage as { outputTokens?: number })?.outputTokens,
          usage_total: (usage as { totalTokens?: number })?.totalTokens,
          usage_raw_keys: typeof usage === "object" && usage !== null ? Object.keys(usage) : [],
          usage_inputTokens: JSON.parse(JSON.stringify(
            (usage as { inputTokens?: unknown })?.inputTokens ?? null)),
          usage_outputTokens: JSON.parse(JSON.stringify(
            (usage as { outputTokens?: unknown })?.outputTokens ?? null)),
          usage_cache_read: cacheReading.cacheRead,
          usage_input_total: cacheReading.inputTotal,
          usage_cache_source: cacheReading.source,
          assembly_system_hash: subAssembly.systemHash,
          assembly_tools_hash: subAssembly.toolsHash,
          assembly_prefix_hash: subAssembly.prefixHash,
        });
      }

      // raw-log
      await safeWriteRawLog(input, spec, {
        systemPrompt, promptText, toolNames: Object.keys(tools),
        maxSteps, maxOutputTokens, finishReason, text,
        rawLogToolCalls, usage, durationMs, perStepMs,
      });

      // onTiming
      const breakdown: SubagentBreakdown = {
        toolName: spec.toolNameForTiming ?? `subagent_${spec.type}`,
        subagentLlmMs, subagentToolMs, stepCount, perStepMs,
      };
      input.onTiming?.(breakdown);

      // result
      const parsed = spec.resultParser
        ? spec.resultParser({ text, usage, finishReason, rawLogToolCalls, input, spec, stepCount, durationMs })
        : defaultResultParser({ text, usage, finishReason, input, spec, stepCount, durationMs, maxSteps });

      await tlog({
        event: "subagent_end",
        task_id: input.taskId,
        status: parsed.status,
        steps: stepCount,
        durationMs,
      });

      // P3 台账：只记新链路（generic + review-v2），老 review 类型不埋点。
      // fail-open：记账失败只 warn，绝不影响子代理结果。
      await appendReviewLedger(input, {
        text, usage, finishReason, stepCount, durationMs,
        subagentLlmMs, subagentToolMs, perStepMs,
        systemPrompt, promptText, parsedStatus: parsed.status,
      });

      return parsed;
    } catch (err) {
      // partial timing（同 review 645-654）
      const breakdown: SubagentBreakdown = {
        toolName: spec.toolNameForTiming ?? `subagent_${spec.type}`,
        subagentLlmMs, subagentToolMs, stepCount, perStepMs,
      };
      input.onTiming?.(breakdown);
      const errMsg = err instanceof Error ? err.message : String(err);
      await tlog({
        event: "subagent_end",
        task_id: input.taskId,
        status: "failed",
        error: errMsg,
      });
      return {
        status: "failed",
        report: `子代理执行失败: ${errMsg}`,
        artifacts: { updatedNodeIds: [], files: [] },
        metrics: { steps: stepCount, durationMs: Date.now() - startTime },
      };
    }
  });
}
