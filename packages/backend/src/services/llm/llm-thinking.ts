import { getThinkingCapability, getThinkingLevels, type ThinkingEffortLevel } from "@knowledge-world/shared";

/**
 * openai 系思考强度 → providerOptions（2026-10 LLM 时延实验结论，纯函数可单测）。
 *
 * 输入：backend LLMConfig 的 protocol/model/thinking_effort。
 * 输出：要注入的 `{ openai: {...} }`，或 undefined（= 不注入，走模型默认）。
 *
 * 线上规则（实测得来）：
 * - 只发已知参数：未知模型/未知档位一律不注入（保存时 zod 已拦，这里是防御）。
 * - deepseek-v4.1-flash（chat）：`reasoningEffort` 直传，off→`none`。
 *   不带 forceReasoning（会触发 SDK 的 max_tokens→max_completion_tokens 改写，网关不认）。
 * - muse-spark-1.3-contributor（responses）：`reasoningEffort` + `forceReasoning:true`
 *   + `systemMessageMode:"system"` 三件套。缺 forceReasoning 时 SDK 把未知模型当
 *   非推理模型，直接丢掉 reasoningEffort（index.js:4930 门控）；forceReasoning 又会
 *   把 system 消息翻成 developer（实验用的是 system），所以必须显式 pin 回 system。
 * - 非 openai 系协议（anthropic/google）→ 不注入（它们走 thinking_mode 那套）。
 */
export function buildOpenAIThinkingProviderOptions(args: {
  protocol: string;
  model: string;
  thinking_effort?: ThinkingEffortLevel;
}): { openai: Record<string, unknown> } | undefined {
  if (args.protocol !== "openai" && args.protocol !== "openai-responses") {
    return undefined;
  }
  const cap = getThinkingCapability(args.model);
  if (!cap) {
    return undefined;
  }
  const effective: ThinkingEffortLevel | "omit" = args.thinking_effort ?? cap.defaultLevel;
  if (effective === "omit") {
    return undefined;
  }
  if (!(getThinkingLevels(args.model, args.protocol) as ReadonlyArray<string>).includes(effective)) {
    return undefined;
  }
  if (args.protocol === "openai-responses") {
    return {
      openai: {
        reasoningEffort: effective,
        forceReasoning: true,
        systemMessageMode: "system",
      },
    };
  }
  return {
    openai: {
      reasoningEffort: effective === "off" ? cap.offWire : effective,
    },
  };
}
