/**
 * run-critic.ts — 视觉评审的**独立** LLM 调用（S2.2）。
 *
 * ## 两条不可违反的地基
 * 1. **截图走 user message，不走 tool result**（主设计 §4 协议矩阵）：
 *    四种协议里只有 2 种支持 tool result 带图，另 2 种会**静默把 base64 变成文本**
 *    （`openai` 走 `JSON.stringify`、`google` 落 `error` 分支）。user message 4/4 全通，
 *    且这条路径已被"聊天发图"在生产验证过。
 * 2. **独立上下文、用完即弃**（§5.3 零污染）：本函数**不碰** `ChatService`、
 *    不写会话、不落任何消息。图片只出现在这一次请求的局部 messages 里。
 *
 * ## 为什么不用 generateObject
 * 项目支持 4 种协议（含自研 Google 适配器），结构化输出模式各家支持度参差。
 * 用 `generateText` + 稳健 JSON 提取（`parse-findings.ts`）更可靠。
 */

import { generateText } from "ai";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { LLMConfig } from "../../../services/llm/llm.js";
import { logInfo, logWarn } from "../../../services/logger.js";
import {
  CRITIC_UNAVAILABLE_HINTS,
  isBreakerOpen,
  isVisionCapabilityError,
  openBreaker,
} from "./critic-llm.js";
import { parseFindings } from "./parse-findings.js";
import type { BuiltCriticPrompt } from "./prompt.js";
import type { CriticResult } from "./types.js";

/** 推理模型的输出预算下限（项目规范：低于此值思考阶段可能吃光预算 → 空响应）。 */
export const MIN_CRITIC_MAX_OUTPUT_TOKENS = 16_384;

export type RunCriticFailureReason = "vision-capability" | "call-failed" | "breaker-open";

export type RunCriticOutcome =
  | { readonly ok: true; readonly result: CriticResult }
  | {
      readonly ok: false;
      readonly reason: RunCriticFailureReason;
      /** 原始错误摘要（进日志）。 */
      readonly detail: string;
      /** 面向用户的说明（仅在能力缺失时给）。 */
      readonly hint?: string;
    };

export interface RunCriticInput {
  readonly model: LanguageModelV3;
  readonly prompt: BuiltCriticPrompt;
  /** 该模型的配置（用于熔断键与预算）。 */
  readonly llmConfig: LLMConfig;
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
}

/**
 * 跑一次视觉评审。
 *
 * @returns 成功时给出 `CriticResult`；失败时给出**类型化原因**，**不抛**（除取消外）
 * @throws 若 `abortSignal` 已取消（取消必须传播，不能被吞成"调用失败"）
 */
export async function runCritic(input: RunCriticInput): Promise<RunCriticOutcome> {
  const { model, prompt, llmConfig, abortSignal } = input;
  abortSignal?.throwIfAborted();

  // ⚠️ **熔断检查放在这里，不推给调用方**（审查修复 A1）。
  // 若靠调用方记得先查，一旦漏了就退化成"只写不读"——每份页面都重复发起
  // 注定失败（图片已附加、请求已出站）的视觉调用。放在本函数内则**不可能被忘记**。
  if (isBreakerOpen(llmConfig)) {
    return {
      ok: false,
      reason: "breaker-open",
      detail: `breaker open for ${llmConfig.provider}::${llmConfig.model}`,
      hint: CRITIC_UNAVAILABLE_HINTS["breaker-open"],
    };
  }

  // 推理模型下限：低于下限时思考阶段可能耗尽预算 → text 为空 → 解析失败。
  //
  // ⚠️ 下限从 4096 提到 **16384**（真机事故驱动，不是拍脑袋）：
  // DEV 实测（2026-10-06 20:06）配置 `deepseek4.1` 的 `max_tokens` **留空** ⇒ 实际只给 4096，
  // 结果是 `textLen: 0` —— 模型**一个字都没返回**，思考阶段把预算全吃光了。
  // 那次审核因此 `degraded / critic-unparsable`，**等于完全没审**，而用户毫无察觉。
  //
  // 视觉审核要**同时看多张图**（整页 + 拼图，常 7~8 张），思考量远高于普通文本任务；
  // 项目规范给的 4096 通用下限对"多图推理"不够。`max_tokens` 是**上限不是预留**，
  // 调大不会让正常请求多花钱，只会给长思考留出空间。
  //
  // `max_tokens` 可能是 NaN（手改配置），`Math.max(16384, NaN)` 仍是 NaN，必须兜住。
  const configured = input.maxOutputTokens ?? llmConfig.max_tokens;
  const safeConfigured = typeof configured === "number" && Number.isFinite(configured) ? configured : 0;
  const modelCap = llmConfig.max_tokens;
  const defaultBudget = Math.max(MIN_CRITIC_MAX_OUTPUT_TOKENS, safeConfigured);
  const maxOutputTokens = typeof modelCap === "number" && Number.isFinite(modelCap) && modelCap > 0
    ? Math.min(modelCap, defaultBudget)
    : defaultBudget;

  // 图片与文本同处一条 user message；**文本在前**（文本锚点先于字节，DSH 原则 1）
  const content = [
    { type: "text" as const, text: prompt.userText },
    ...prompt.images.map((img) => ({
      type: "image" as const,
      image: new Uint8Array(img.data),
      mediaType: img.mediaType,
    })),
  ];

  try {
    // 成功路径也要留痕（#1）：失败才记 ⇒ 成功时 raw-log 里看不到这次调用，
    // 下次再遇到"报告写了但不知道模型说了什么"就无从查起。
    const startedAt = Date.now();
    const res = await generateText({
      model,
      system: prompt.system,
      messages: [{ role: "user", content }],
      maxOutputTokens,
      ...(abortSignal ? { abortSignal } : {}),
    });
    const durationMs = Date.now() - startedAt;

    const result = parseFindings(res.text);
    // 解析失败要**服务端留痕**（项目规范：每个错误都必须可搜索）。
    // 模型被截断/输出跑偏是真实高频事件，只放返回值里、调用方不落 trace 就查不到。
    //
    // ⚠️ **空输出要单独说清**：真机事故里 `textLen: 0` 被笼统记成"无法解析为 JSON"，
    // 掩盖了"模型一个字都没返回"这个关键事实 —— 那是**推理预算被思考耗尽**的特征，
    // 与"输出跑偏/被截断"是完全不同的病因、不同的修法。不能混为一谈。
    const emptyOutput = res.text.trim().length === 0;
    if (emptyOutput) {
      logWarn("visual-review: critic **返回空内容**（推理预算可能被思考耗尽，见 maxOutputTokens）", {
        provider: llmConfig.provider,
        model: llmConfig.model,
        maxOutputTokens,
        inputTokens: res.usage?.inputTokens,
        outputTokens: res.usage?.outputTokens,
      });
    } else if (result.verdict === "error") {
      logWarn("visual-review: critic 输出无法解析为 findings", {
        provider: llmConfig.provider,
        model: llmConfig.model,
        textLen: res.text.length,
        textHead: res.text.slice(0, 200),
        notes: result.notes,
      });
    }
    const inputTokens = res.usage?.inputTokens;
    const outputTokens = res.usage?.outputTokens;
    // 成功路径留痕（#1）：模型/结论/图片数/用量/耗时，一行就能回答
    // "critic 到底调了没、看了几张图、判了什么"。
    // 注意只记**元数据**：findings 全文进报告文件，不进日志（避免大 JSON 刷屏）。
    logInfo("visual-review: critic 评审完成", {
      provider: llmConfig.provider,
      model: llmConfig.model,
      verdict: result.verdict,
      findings: result.findings.length,
      images: prompt.images.length,
      maxOutputTokens,
      durationMs,
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    });
    return {
      ok: true,
      result: {
        ...result,
        notes: [
          ...prompt.notes,
          ...(emptyOutput
            ? [
                `模型返回空内容（maxOutputTokens=${maxOutputTokens}，输出 ${res.usage?.outputTokens ?? "?"} tokens）` +
                  "——推理预算很可能被思考阶段耗尽，建议调大该模型的 max_tokens",
              ]
            : result.notes),
        ],
        ...(inputTokens !== undefined || outputTokens !== undefined
          ? {
              usage: {
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
              },
            }
          : {}),
      },
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);

    // 取消必须原样传播。判据用**名字**（真正的 AbortError），而不是"signal 是否 aborted"——
    // 后者会把"取消之后抛出的**非取消**错误"也当成取消（审查修复 A6）。
    if (err instanceof Error && err.name === "AbortError") {
      throw err;
    }
    if (abortSignal?.aborted === true) {
      // signal 已取消但不认识这个错误：留痕后再抛（不静默吞，也不误报成 call-failed）
      logWarn("visual-review: critic 调用在取消后抛出非 AbortError，按取消处理并原样抛出", {
        provider: llmConfig.provider,
        model: llmConfig.model,
        errName: err instanceof Error ? err.name : typeof err,
        detail,
      });
      throw err;
    }

    if (isVisionCapabilityError(err)) {
      // 能力缺失 → 打开熔断（信念：本进程内该模型不会突然支持图片）
      openBreaker(llmConfig);
      logWarn("visual-review: critic 调用因能力缺失失败，已熔断", {
        provider: llmConfig.provider,
        model: llmConfig.model,
        detail,
      });
      return {
        ok: false,
        reason: "vision-capability",
        detail,
        hint: "该模型似不支持图片输入，视觉审核已跳过；请改用支持图片的模型。",
      };
    }

    // 瞬时故障（网络/超时/5xx）**不熔断**——熔断它们会让一次抖动永久废掉功能
    logWarn("visual-review: critic 调用失败（非能力缺失，不熔断）", {
      provider: llmConfig.provider,
      model: llmConfig.model,
      detail,
    });
    return { ok: false, reason: "call-failed", detail };
  }
}
