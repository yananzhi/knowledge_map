/**
 * critic-llm.ts — 解析"用哪个 LLM 做视觉审核" + 能力门（fail-closed）+ 首败熔断。
 *
 * ## 为什么单独指定 critic LLM（决策 B3）
 * critic 是一次**独立**的视觉调用，与主 Agent 的模型解耦：主 LLM 常见配置
 * `deepseek-chat` 不支持图片，但这不影响视觉审核用一个专门的视觉模型。
 *
 * ## 能力门为什么是 fail-closed（决策 D-5）
 * `vision` 字段三态：`true` / `false` / **缺席（老配置）= 未知**。
 * 视觉审核是**自动触发**的，若把"未知"当放行，就会在**每一份老配置**上尝试视觉调用
 * 并在 provider 侧反复失败——而失败发生在图片已经附加、消息已经落盘之后。
 * 所以：**只有 `vision === true` 才跑**（DSH 原则 2：宁可误拒，不可误放）。
 *
 * ## 熔断为什么必须区分错误类型
 * 只有"模型不支持图片/modality"这类**能力缺失**才熔断。
 * 网络抖动/超时/5xx 是**瞬时故障**，把它们也熔断会让一次抖动永久废掉功能。
 */

import type { LLMConfig } from "../../../services/llm/llm.js";

/** 候选来源：用户配置里的 LLM 表 + content_gen 段。 */
export interface CriticLlmSource {
  readonly llms: Readonly<Record<string, LLMConfig>> | undefined;
  readonly visualReviewLlm: string | undefined;
}

export type CriticLlmUnavailableReason =
  | "mode-off"
  | "no-llm-configured"
  | "named-llm-not-found"
  | "no-vision-capable-llm"
  | "named-llm-lacks-vision"
  | "missing-api-key"
  | "breaker-open";

/** 面向用户的中文说明（含**具体修复动作**）。 */
export const CRITIC_UNAVAILABLE_HINTS: Readonly<Record<CriticLlmUnavailableReason, string>> = {
  "mode-off": "视觉审核已关闭（visual_review_mode = off）。",
  "no-llm-configured": "尚未配置任何 LLM，视觉审核不可用。",
  "named-llm-not-found":
    "配置里指定的视觉审核模型不存在（可能已被重命名或删除）。修复：把 config.json 里 content_gen.visual_review_llm 改成一个存在的配置名，或清空它让系统自动挑选支持图片的模型。",
  "no-vision-capable-llm":
    "没有声明支持图片的模型，视觉审核不可用。修复：到设置页为某个支持图片的模型勾选「支持图片输入」（vision）。",
  "named-llm-lacks-vision":
    "指定的视觉审核模型未声明支持图片。修复：换一个勾了「支持图片输入」的模型，或去勾选该模型。",
  "missing-api-key": "该模型没有配置 API Key，视觉审核不可用。",
  "breaker-open":
    "该模型此前因「不支持图片」失败过，本次进程内已跳过视觉审核（避免反复失败）。重启后会自动重试。",
};

export type CriticLlmResolution =
  | { readonly ok: true; readonly name: string; readonly config: LLMConfig }
  | { readonly ok: false; readonly reason: CriticLlmUnavailableReason; readonly hint: string };

/** 判断某个 LLM 配置是否**正面声明**了图片能力。 */
export function declaresVision(config: LLMConfig | undefined): boolean {
  return config?.vision === true;
}

/** 判断某个 LLM 配置是否可用于视觉调用（能力 + key 齐备）。 */
export function isUsableForVision(config: LLMConfig | undefined): boolean {
  // key 必须 trim 后非空：`"   "` 会让请求带空白 key 出站 → 401，
  // 而 401 既不是能力错误也不是瞬时错误 → 永不熔断、每页重试（审查修复 A9）
  return declaresVision(config) && typeof config?.api_key === "string" && config.api_key.trim().length > 0;
}

/**
 * 纯函数：解析出用于视觉审核的 LLM。
 *
 * 顺序：
 *  1. `visual_review_mode === "off"` → 直接不可用（调用方通常已在更外层拦住，这里兜底）
 *  2. 显式指定 `visual_review_llm` → 必须存在、必须 `vision === true`、必须有 key（**不回落自动挑**：
 *     用户点名了就用他点的，悄悄换模型比报错更坏）
 *  3. 未指定 → 在 `vision === true` 且有 key 的候选中**按名字排序取首个**（确定性，不依赖对象键序）
 */
export function resolveCriticLlm(
  source: CriticLlmSource,
  mode: "off" | "auto" | "always" | undefined = "auto",
): CriticLlmResolution {
  if (mode === "off") {
    return { ok: false, reason: "mode-off", hint: CRITIC_UNAVAILABLE_HINTS["mode-off"] };
  }

  const llms = source.llms ?? {};
  const names = Object.keys(llms);
  if (names.length === 0) {
    return {
      ok: false,
      reason: "no-llm-configured",
      hint: CRITIC_UNAVAILABLE_HINTS["no-llm-configured"],
    };
  }

  const named = source.visualReviewLlm;
  // 空串与全空白视为"未指定"（与自动挑选分支的语义保持一致）——
  // 否则会出现"存了空名 → 自动挑中了空名配置"这种同值两义（审查修复 A7）
  if (named !== undefined && named.trim().length > 0) {
    const name = named.trim();
    const config = llms[name];
    if (config === undefined) {
      return {
        ok: false,
        reason: "named-llm-not-found",
        hint: CRITIC_UNAVAILABLE_HINTS["named-llm-not-found"],
      };
    }
    if (!declaresVision(config)) {
      return {
        ok: false,
        reason: "named-llm-lacks-vision",
        hint: CRITIC_UNAVAILABLE_HINTS["named-llm-lacks-vision"],
      };
    }
    if (!isUsableForVision(config)) {
      return { ok: false, reason: "missing-api-key", hint: CRITIC_UNAVAILABLE_HINTS["missing-api-key"] };
    }
    return { ok: true, name, config };
  }

  // 自动挑选：排序保证确定性（对象键序不可依赖）。
  // 注：`sort()` 是 UTF-16 码位序，对非 ASCII 名字"确定但反直觉"——可接受，
  // 因为这里要的是**可复现**而非"人类直觉顺序"。
  const sorted = [...names].filter((n) => n.trim().length > 0).sort();
  for (const name of sorted) {
    const config = llms[name];
    if (isUsableForVision(config)) return { ok: true, name, config };
  }
  // 区分"一个都没声明 vision"与"声明了但没 key"，便于给出正确修复动作
  const anyDeclares = sorted.some((n) => declaresVision(llms[n]));
  return anyDeclares
    ? { ok: false, reason: "missing-api-key", hint: CRITIC_UNAVAILABLE_HINTS["missing-api-key"] }
    : {
        ok: false,
        reason: "no-vision-capable-llm",
        hint: CRITIC_UNAVAILABLE_HINTS["no-vision-capable-llm"],
      };
}

// ---------------------------------------------------------------------------
// 首败熔断
// ---------------------------------------------------------------------------

/** 熔断键：同一 provider+model 才互相影响（换模型应当重试）。 */
export function breakerKey(config: LLMConfig): string {
  return `${config.provider ?? ""}::${config.model ?? ""}`;
}

const openBreakers = new Set<string>();
/** 已因能力缺失失败过的 (provider, model)。 */
export function isBreakerOpen(config: LLMConfig): boolean {
  return openBreakers.has(breakerKey(config));
}

/** 打开熔断（仅在**确认是能力缺失**时调用）。 */
export function openBreaker(config: LLMConfig): void {
  openBreakers.add(breakerKey(config));
}

/** 清空熔断状态（**仅供测试**；生产语义是"进程内不再重试"）。 */
export function resetCriticBreaker(): void {
  openBreakers.clear();
}

/**
 * 判断一个错误是否属于"模型不支持图片"这类**能力缺失**（应当熔断）。
 *
 * ⚠️ 两个词表都必须**收窄**——它们决定的是"进程内永久禁用 + 提示用户换模型"，
 * 误判代价很高（审查修复 A2 的双向误判教训）：
 *
 *  · **过宽**（把可恢复错误当能力缺失）：裸 `"vision"` 会命中
 *    "insufficient balance for vision model"、"vision 通道限流"；
 *    裸 `"500"`/`"429"` 会命中 "gpt-500-preview"、"token 1500 exceeded"。
 *    ⇒ 只用**具体短语**，不用单词。
 *  · **过窄**（永不熔断、每页重试）：只写 `not support image` 会漏掉
 *    `image is not supported`、`text-only`、`only text input`、中文"仅支持文本输入"。
 *    ⇒ 补词序变体与中文。
 *  · 瞬时词表必须含**中文**（网关/代理常回中文错误）。
 */
export function isVisionCapabilityError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();

  // 瞬时信号优先：含这些就**不**熔断（宁可暂时不熔断，也不要把抖动变成永久禁用）
  const transient = [
    "timeout",
    "timed out",
    "econnreset",
    "econnrefused",
    "etimedout",
    "enotfound",
    "eai_again",
    "socket hang up",
    "fetch failed",
    "network",
    "rate limit",
    "too many requests",
    "service unavailable",
    "bad gateway",
    "gateway timeout",
    "overloaded",
    "insufficient balance",
    "quota",
    "超时",
    "限流",
    "过载",
    "连接重置",
    "余额不足",
    "配额",
  ];
  if (transient.some((t) => msg.includes(t))) return false;

  // 能力缺失信号：只用**具体短语**（单词太容易误命中）
  const capabilityPhrases = [
    "does not support image",
    "doesn't support image",
    "do not support image",
    "not support image",
    "image is not supported",
    "images are not supported",
    "image input is not supported",
    "unsupported image",
    "support image input",
    "input_modalities",
    "inputmodalities",
    "modality",
    "text-only",
    "text only model",
    "only text input",
    "only supports text",
    "仅支持文本",
    "不支持图片",
    "不支持图像",
    "不支持多模态",
    "无法处理图片",
  ];
  return capabilityPhrases.some((s) => msg.includes(s));
}
