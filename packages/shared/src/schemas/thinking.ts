import { z } from "zod";

/**
 * 思考强度档位全集（2026-10 LLM 时延实验结论）。
 *
 * - 全集 enum 保持稳定，单个模型的可用档由下面的 CATALOG 收敛；
 *   新模型录入 catalog 时不需要改 schema。
 * - "off" 只有 deepseek 系支持（wire 值 `none`）；muse-spark 网关对 `none` 直接 400，
 *   它的"关闭"就是省略参数（默认即近似关闭）。
 * - "xhigh"：muse 先藏（`max` 当天花板代表，UI 更简洁）；deepseek 挂 `xhigh`
 *   当天花板——`@ai-sdk/openai` chat 的 reasoningEffort zod 到 `xhigh` 为止，
 *   `max` 客户端直接抛 InvalidArgumentError（3.0.125 实测仍如此，当初"放行"
 *   判断有误，见 llm-wire 根因）。
 * - UI 只展示 wire 可发送档（诚实原则，不做暗映射）。
 */
export const ThinkingEffortLevelSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type ThinkingEffortLevel = z.infer<typeof ThinkingEffortLevelSchema>;

/** UI/校验共用的档位全集（顺序即下拉展示顺序）。 */
export const THINKING_EFFORT_LEVELS: ReadonlyArray<ThinkingEffortLevel> = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export interface ThinkingCapability {
  /** 该模型 UI 可选 + 后端可发送的档位（顺序即展示顺序；chat 协议用这套）。 */
  readonly levels: ReadonlyArray<ThinkingEffortLevel>;
  /** responses 协议专用档位（缺席 = 与 levels 同）。目前只有 GPT 系有：
   *  chat 的 SDK 上限 xhigh，responses 可放出 max。deepseek 不填
   *  （responses 下行为未探，保守沿用 chat 档）；muse 不填
   *  （levels 本来就是 responses 档）。 */
  readonly responsesLevels?: ReadonlyArray<ThinkingEffortLevel>;
  /** 老配置缺席 thinking_effort 时的生效默认值；"omit" = 不发参数（走模型默认）。 */
  readonly defaultLevel: ThinkingEffortLevel | "omit";
  /** off 在 wire 上的值；muse 无 off，用不到该字段（填 "omit" 占位）。 */
  readonly offWire: "none" | "omit";
  /** 协议锁定提示：muse-spark 只走 /responses（chat 端点 400），UI 据此给警告。 */
  readonly requiresResponses?: boolean;
}

/**
 * 分模型思考能力 catalog（实测录入，未实测的模型不要加）。
 *
 * - deepseek-v4.1-flash（chat）：默认思考无上限 → 缺席默认 `low`（有界、3~6s）。
 *   存量行为变更见 commit message。
 * - muse-spark-1.3-contributor（responses）：默认基本不想 → 缺席默认 `omit`
 *   （不发参数，行为不变）。只走 /responses，协议由调用方保证。
 * - deepseek-v4-pro（chat，2026-12-10 opencode 网关实测，见
 *   plan/tmp/2026-12-10-probe-thinking-levels.result.json）：8 点全 200；
 *   trivial prompt 下 default 推理 32tk（无界形，同 flash）→ 缺席默认 `low`。
 * - gpt-6-luna / gpt-5.6-luna（chat，同次实测）：8 点全 200；
 *   default 推理 10tk/0tk（有界、按需思考）→ 缺席 `omit`（行为不变）。
 *   `max` 网关接受，但 `@ai-sdk/openai` chat 上限 `xhigh`（客户端抛错），
 *   故 chat 档（levels）一律不含 `max`；GPT 系另有 responses 档（responsesLevels，含 max）。
 *
 * - catalog key 永远不带 `provider/` 前缀；命中前先经 normalizeThinkingModelKey
 *   归一化（commandcode 等网关的模型 id 自带 `deepseek/`、`meta/` 前缀，
 *   DEV 现有配置就在用这些写法，不归一化则下拉/wire/校验三处全 miss）。
 *
 * 扩展：其它模型先做 small 输入支持探测（default + none/minimal/low/medium/
 * high/xhigh/max 八个点），确认后再录入。
 * gpt-6.2-sol / gpt-6.2-astra（同族推定暂录入，未直测）：三通道全断时用户急需。
 * 推定依据：OpenAI API Reference 通用词汇 + 两 siblings 八点全 200。default omit（不点不变）。
 * 某档 400 则用户报我修剪。huanvel key 落盘后直测确认，确认后删本段。
 * 待探测（2026-12-10 commandcode key 过期 401 未测到）：gpt-5.6-sol、
 * gpt-5.6-terra、gpt-6.1-sol、gpt-6.1-terra、
 * gpt-6-astra、gpt-6-sol、mistral-large-4（docs 称 low/medium/high 且拒 none，
 * 以实测为准）。key 恢复后跑 plan/tmp/2026-12-10-probe-thinking-levels.mjs
 * 补测，每模型 5 行（条目 + 单测断言）即可录入。
 */
const THINKING_CATALOG: Readonly<Record<string, ThinkingCapability>> = {
  "deepseek-v4.1-flash": {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    defaultLevel: "low",
    offWire: "none",
  },
  "deepseek-v4-pro": {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    defaultLevel: "low",
    offWire: "none",
  },
  "gpt-6-luna": {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    responsesLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "omit",
    offWire: "none",
  },
  "gpt-5.6-luna": {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    responsesLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "omit",
    offWire: "none",
  },
  "gpt-6.2-sol": {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    responsesLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "omit",
    offWire: "none",
  },
  "gpt-6.2-astra": {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    responsesLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "omit",
    offWire: "none",
  },
  "muse-spark-1.3-contributor": {
    levels: ["minimal", "low", "medium", "high", "max"],
    defaultLevel: "omit",
    offWire: "omit",
    requiresResponses: true,
  },
};

/**
 * 归一化模型名（去 `provider/` 前缀）。
 *
 * - `"deepseek/deepseek-v4.1-flash"` → `"deepseek-v4.1-flash"`；
 *   `"meta/muse-spark-1.3-contributor"` → `"muse-spark-1.3-contributor"`。
 * - 无 `/` 的名字原样返回（仅 trim）；大小写保持敏感。
 * - 末尾 `/`（如 `"deepseek/"`）归一化为空串 → 命中失败（undefined），不猜。
 */
export function normalizeThinkingModelKey(model: string): string {
  const trimmed = model.trim();
  const slash = trimmed.lastIndexOf("/");
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

/** 归一化后精确匹配模型名；未知模型返回 undefined（调用方隐藏 UI / wire 不注入）。 */
export function getThinkingCapability(model: string): ThinkingCapability | undefined {
  return THINKING_CATALOG[normalizeThinkingModelKey(model)];
}

/**
 * 该模型在该协议下的可用档位（顺序即展示顺序）。
 * protocol 缺席/非 responses = chat 档（`levels`）；responses 且条目声明了
 * `responsesLevels` = responses 档；未知模型 = 空数组（调用方隐藏 UI）。
 */
export function getThinkingLevels(model: string, protocol?: string): ReadonlyArray<ThinkingEffortLevel> {
  const cap = getThinkingCapability(model);
  if (!cap) return [];
  if (protocol === "openai-responses" && cap.responsesLevels) return cap.responsesLevels;
  return cap.levels;
}

/**
 * 该档位对该模型是否可发送（保存校验 + 前端拦截共用）。
 * protocol 缺席 = 按 chat 档判断（保守，老调用方行为不变）。
 */
export function isThinkingLevelAllowed(model: string, level: ThinkingEffortLevel, protocol?: string): boolean {
  return (getThinkingLevels(model, protocol) as ReadonlyArray<string>).includes(level);
}
