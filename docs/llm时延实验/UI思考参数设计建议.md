# UI 思考参数设计建议（基于实验 1~2，未实施）

## 核心结论先行

deepseek 与 muse-spark 是镜像模型，UI 不能用同一套语义：

- **deepseek-v4.1-flash**：默认思考、无上限 → UI 默认值必须是**约束档**（`low`），
  让用户显式往高调。
- **muse-spark-1.3-contributor**：默认基本不想 → UI 默认值是**省略**（不传），
  用户按需往 `max` 加深。

## 建议：分模型能力 catalog（抄 deepseek-harness 的做法）

harness 用"能力声明 + 按端点 compat"解决同一问题
（`reasoningEfforts` 词汇表、`thinkingFormat`、`maxTokensField`，未知开关直接拒绝）。
建议照抄三件套：

```ts
// 示意，非最终 schema
interface ThinkingCapability {
  levels: Array<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max">;
  offWire: "reasoning_effort:none" | "thinking:disabled" | "omit" | "unsupported";
  effortField: "reasoning_effort" | "reasoning.effort";
  capField: "max_tokens" | "max_output_tokens";
  defaultLevel: string; // 新配置的 UI 默认值
}
const CATALOG = {
  "deepseek-v4.1-flash": {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    offWire: "reasoning_effort:none", // 与 thinking:disabled 等价二选一，固定只发这一个
    effortField: "reasoning_effort",
    capField: "max_tokens",
    defaultLevel: "low", // 有界、3~6 秒；参照实验 2
  },
  "muse-spark-1.3-contributor": {
    levels: ["minimal", "low", "medium", "high", "xhigh", "max"], // 无 off
    offWire: "omit", // "关闭" = 不传（默认即近似关闭）
    effortField: "reasoning.effort",
    capField: "max_output_tokens",
    defaultLevel: "omit",
  },
};
```

## 线上规则（实测得来，写死）

1. **只发已知参数，未知的连 null 都不发**：muse 侧未知参数无论值什么一律 400；
   deepseek 侧乱写词汇也 400。未知档位要在 UI/保存时就拦掉，不要等网关 400。
2. **`effort` 与 `thinking` 互斥**：同传时 effort 胜出（已实证），UI 只暴露一个"思考强度"
   下拉，`thinking:{type}` 不再暴露（deepseek 的 off 固定走 `reasoning_effort:none`）。
3. **输出上限不许当"加速开关"用**：上限截断的是 thinking 自己（实验 1 capped 组：4096
   全被 thinking 吃光、`text=0`、`finish=length` 断轮）。上限只管"防账单爆炸"，不管速度。
4. responses 模型（muse-spark）：`reasoning.effort` + `max_output_tokens`，
   且该模型只走 `/responses`（chat 端点 400），协议由 catalog 锁死，不让用户选错。

## 配置 schema 草案（LLMConfig 新增，二选一）

- 方案 A（推荐）：`thinking_effort?: "off"|"minimal"|"low"|"medium"|"high"|"xhigh"|"max"`，
  缺席 = 用 catalog 默认；校验时按模型过滤非法档。
- 方案 B：沿用现有 `thinking_mode` 三态 + 新增 `thinking_effort` 档位。
  缺点：`enabled` + 档位语义重叠，不如 A 干净。

`thinking_budget`（现有字段）在 openai/responses 协议下**没有可映射的线上传输位**
（只在 google/anthropic 有映射），本次不纳入 UI；除非将来找到 deepseek/opencode 的
budget 字段（harness catalog 里有 `thinking_token_budget/thinking_budget/thinking_budget_tokens`
三种拼写，可作为下一次探测的候选）。

## 未决问题

1. deepseek 的 `none` vs `minimal`：都实测可用；`none` 保证 0 thinking，更符合"off"语义。建议 off→none。
2. `xhigh` 是否暴露：两模型都接受；建议先藏（max 已是天花板代表），有需求再开。
3. 其它模型：只做 small 输入"支持/不支持"探测（off/low/max 三个点），录入 catalog，不跑全矩阵。
4. 存量配置迁移：老配置无此字段 → 按 catalog 默认生效（deepseek=low 会**改变**现有行为：
   从无界思考变为有界——这是修 bug，但要在更新说明里写清楚）。
