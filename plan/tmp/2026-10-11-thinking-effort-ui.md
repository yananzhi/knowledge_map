# 思考强度 UI 配置 —— 实现计划（2026-10-11）

> 基线：`origin/pre_release2.0` d6a00c90（tmp 树 kw_tmp 已对齐，工作树干净）。
> 实验依据：主树 `docs/llm时延实验/`（README + 实验1 + 实验2 + UI设计建议），本树直接读主树文件、不复制。

## 一、实测约束（SDK 层新发现，设计建议原文未覆盖）

1. **chat 下 `max` 要 SDK 3.0.125+ 才发得出去**：`@ai-sdk/openai` 3.0.63 的 chat
   `reasoningEffort` zod 是 `enum(none/minimal/low/medium/high/xhigh)`，传 `max`
   客户端抛 `InvalidArgumentError`；3.0.125 起 chat 也支持 `max`（本工程已升级，
   见 commit）。responses 下一直是 `z.string()`，`max` 可过。两模型天花板统一为
   `max`，`xhigh` 按原文建议先藏。
2. **responses 下未知模型会被 SDK 当非推理模型丢掉 `reasoningEffort`**：
   `reasoning:{effort}` 只在 `isReasoningModel` 时才拼（index.js:4930），而判定只认
   o1/o3/o4-mini/gpt-5 前缀。muse-spark 必须随带 `forceReasoning:true` 才能上 wire。
   副作用：`systemMessageMode` 默认翻成 `developer`（与线上行为不一致，实验用的 system），
   必须显式 pin 回 `systemMessageMode:"system"`。temperature/topP 会被 strip，
   但本工程 streamText 调用点不传这两项，无影响。
3. **chat 下 `reasoning_effort` 无条件透传**（index.js:731，不受 isReasoningModel 门控），
   deepseek 不需要 forceReasoning（加了反而触发 max_tokens→max_completion_tokens 改写，坏事）。
4. `max_tokens`/`max_output_tokens` 由 SDK 按端点自动映射（chat:709 / responses:4896），
   本工程只需继续传 `maxOutputTokens`，无需动。

## 二、Catalog（shared，两端共用）

新文件 `packages/shared/src/schemas/thinking.ts`，`schemas/index.ts` 导出：

- `ThinkingEffortLevel = off|minimal|low|medium|high|xhigh|max`（全集 enum，schema 稳定、catalog 演进）
- `CATALOG: deepseek-v4.1-flash → levels[off,minimal,low,medium,high,max] default=low`
- `CATALOG: muse-spark-1.3-contributor → levels[minimal,low,medium,high,max] default=omit`
- `getThinkingCapability(model)` 精确匹配，未知返回 undefined（扩展点：以后加前缀/探测）
- `off` 的 wire 值：deepseek → `none`；muse 无 off（gateway 对 none 400）

UI 档位 = wire 可发送档（诚实原则：UI 显示什么，线上就发什么，不做 max→xhigh 暗映射）。

## 三、Schema（`LLMConfigSchema` 加字段）

- `thinking_effort?: enum(7档)`，**无 zod default**（默认是模型相关的，见 catalog；与 visual_review_mode 的固定 default 不同，故 lazy migration 也不填固定值）。
- `superRefine` 模型感知校验：有值时 model 必须在 catalog 内且档位在该模型 levels 内，
  否则 400（PUT/POST/test-llm/list-models 全走 safeParse，自动生效）。
- 兼容：老配置缺席 → 解析通过，消费时按 catalog 默认 resolve。**不 bump CURRENT_DATA_VERSION**
  （对标 visual_review_mode：config.json 新可选字段只走 lazy，不 bump）。
- lazy 清洗（`upgradeSingleConfigData`）：`llms[*].thinking_effort` 非法字符串直接删掉，
  防止手改脏值把整份配置炸成 fallback（对标 visual_review_llm 清洗）。

## 四、Wire 映射（`createModel`，decorator 注入）

新文件 `packages/backend/src/services/llm/llm-thinking.ts` 纯函数
`buildOpenAIThinkingProviderOptions(llmConfig) → {openai:{...}} | undefined`：

- resolve：`config.thinking_effort ?? catalog.default`；`omit` → 不注入。
- deepseek/openai：`{reasoningEffort: off→none 其余原样}`（不带 forceReasoning）。
- muse/responses：`{reasoningEffort, forceReasoning:true, systemMessageMode:"system"}`。
- 未知模型/协议 → undefined（防御；正常路径保存时已拦）。
- `createModel` 把 thinking 注入与 `openai_store` 注入合并为一次 `injectProviderOptions`
  调用（decorator 语义补缺不抢权，调用点显式值优先）。

`thinking_mode/thinking_budget`（anthropic/google）原样不动。

## 五、透传（白名单全补）

- `subagent-llm-config.ts` 加 `thinking_effort`（`asThinkingEffort` 非法→undefined）。
- `config-service.ts#getEffectiveLLMConfig`、`chat-send-routes.ts#resolveEffectiveLlmConfig`、
  `orchestrator/resume.ts#toBackendLLMConfig`、后端导出路由 `routes/config.ts` 全补上。
- `backend LLMConfig` 接口（`llm.ts`）加字段（类型从 shared import）。
- 前端导出/导入/测试连通性 payload 同步带上。

## 六、前端（SettingsPanel 高级区）

- 新 state `thinkingEffort: "" | Level`（""=默认/缺席）。下拉仅在 `getThinkingCapability(model)` 命中时显示；
  选项 = "默认（low/省略…）" + 该模型 levels。
- 保存/测试：仅当模型命中 catalog 且选中非默认且档位合法时才发送；非法组合前端先拦（报错不发请求）。
- enterEdit/enterAdd/import/export/list 回显全接上。新增 i18n key（zh-CN/zh-TW/en-US）。

## 七、测试

- shared：`thinking.test.ts`（catalog 查询/默认值）+ `config.test.ts` 追加校验用例（muse+off 拒、deepseek+max 拒、未知模型+档 拒、缺席放行）。
- backend：`llm-thinking.test.ts`（纯函数矩阵：off→none、muse 三件套、omit→undefined、未知→undefined）；
  `subagent-llm-config.test.ts` 追加透传；migration pure 测试追加清洗；`llm.test.ts` 追加 decorator 合并（store+effort 同传）。
- frontend：`SettingsPanel.thinking-effort.test.tsx`（按模型过滤、payload 回显、非法拦截），对标 vision/openai-store 用例。
- 全量编译 shared→backend→frontend + smoke（Node v20.19.1）。

## 八、行为变更声明（写进 commit message）

存量 deepseek-v4.1-flash 配置无此字段 → 生效 catalog 默认 `low`（从无界思考变为有界）。
这是修 bug（实验1 R1），但改变了线上行为，需要用户知晓。muse 存量缺席 → omit，行为不变。
