# Google Gemini 原生接入适配 — 调研与设计

> 阅读提示:本文先用具体例子讲清楚基本概念,再逐步剖析 `@google/genai` 原生 SDK 接入本项目所需的
> 适配设计。每个抽象机制都配有「具体场景」。文末是精确文件索引。
>
> 状态:调研完成 + standalone PoC 验证通过(2026-08-20,真实 key + 本地 HTTP 代理 127.0.0.1:18889),
> 进入实施方案 A 阶段。

> **2026-12-25 现状补充**：本文是 2026-08 的 Google 接入调研/设计稿。当前实现与文中差异如下：
> - `LlmConnectionSchema.protocol` 已支持 `openai` / `openai-responses` / `anthropic` / `google` 四个值。
> - `config.json` 已改为连接式（`CURRENT_CONFIG_VERSION = 18`）：`llms` 的 value 是 `LlmConnectionSchema`，模型列表为 `models: LlmModel[]`，并有 `openai_store`、`vision`、模型级 `proxy_url`、`context_window_tokens` 等字段。
> - `.kw-llm.json` 连接导出当前 `_version = LLM_CONNECTION_FILE_FORMAT_VERSION = 3`（v2 连接级 proxy 由 `upgradeLlmConnectionFile` 升级导入）；旧单 LLM 导出 `LLMConfigFileSchema` 仍为 `_version = 1`。
> - `max_tokens` 上限已从 131072 放宽为安全整数上限；新增 models.dev 模型元数据尽力匹配（`packages/backend/src/services/model-metadata.ts`）。
> - 本文其余行号与实施步骤为历史设计快照，引用时以当前代码为准。

## 0. 基本概念定义(先把这些对应清楚)

### 0.1 最小单位:一次 LLM 交互

**一次 LLM 交互 = 客户端发一个 HTTP 请求,流式收回来一个响应流。**

本项目(以及 Vercel AI SDK)视角下,一次交互对应 `streamText()` 的一次调用,产出 `result.text` /
`result.usage` / `result.finishReason`。对 Gemini 原生视角,一次交互对应 `models.generateContentStream()`
的一次调用。

**具体场景**:用户问「北京的天气多少度?」,一次交互的请求体(截断)长这样:

```jsonc
// 发给 generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:streamGenerateContent
{
  "contents": [{ "role": "user", "parts": [{ "text": "北京的天气多少度?" }] }],
  "tools": [{ "functionDeclarations": [{ "name": "get_temperature", "parameters": { ... } }] }]
}
```

### 0.2 复合单位:一个 Agent Turn

**一个 Turn = 一次 LLM 交互 + 工具执行 + 结果回灌**,项目主循环里可能连续多轮(Turn 数不固定,
由 LLM 是否再发 tool call 决定)。

**具体场景**(PoC S3 实测):Turn 0 模型返回 functionCall,Turn 1 收到工具结果后输出最终答案。

```
Turn 0: 请求 → 流式返回 parts: [{ functionCall: {name:"get_temperature", args:{city:"北京"}}, thoughtSignature:"..." }, { text:"" }]
        执行工具 get_temperature → 得到 23.5°C
        回灌 functionResponse 进 contents
Turn 1: 请求 → 返回 text:"北京现在的温度是 23.5 摄氏度。"
        → 无 functionCall → 循环结束
```

### 0.3 易混关系:protocol 与 provider 与 SDK

本项目 config 里有两个字段,经常被混为一谈:

- **`protocol`**(`z.enum(["openai","anthropic"])`):决定用哪个**协议族/SDK**,只有两个合法值。
- **`provider`**(自由字符串:deepseek / xunfei / huolilink / volcengine...):决定 presets 里的
  `base_url` 和展示名,不决定协议解析。

**本项目里真实存在的错位**:huolilink 在 config 里 `provider: "huoli"` 但 `protocol: "anthropic"`
——它的中转端点兼容的是 Anthropic 协议。所以判断「用什么 SDK」永远看 `protocol`,不看 `provider`。

**结论**:加 Google 就是要让 `protocol` 多一个合法值 `"google"`,并让 `createModel()` 走到
`@google/genai` 的 SDK 分支。`provider` 字段不用动(仍可填 `"google"` 做展示)。

### 0.4 核心判据:改一行还是改全部?

**判据:新的 Google 支持能不能复用 `LanguageModelV3` 这个唯一抽象?**

- 能 → 10+ 个 `streamText` 调用点、mock、录制、日志、重试、并发信号量全部零改动 → **方案 A(推荐)**。
- 不能 → 每个调用点都要按 protocol 分叉,四套基建(日志/重试/mock/录制)全部失效 → 方案 C(不推荐)。

方案 A 的准确含义:**HTTP 传输层用谷歌官方 SDK 原生协议**,外层编排仍借 `streamText` 拿到基建。

---

## 1. 现状架构剖析:createModel 是唯一入口

### 1.1 createModel 工厂(packages/backend/src/services/llm/llm.ts:227)

```ts
export function createModel(llmConfig: LLMConfig, override?: LanguageModelV3): LanguageModelV3 {
  if (override) return override;                       // 测试注入孔
  if (llmConfig.protocol === "anthropic") {            // 分支 1: Anthropic
    return createAnthropic({ apiKey, baseURL, fetch: fetchChain }).provider(model);
  }
  return createOpenAI({ apiKey, baseURL, fetch: fetchChain }).chat(model);  // 分支 2: 其余全走 OpenAI 协议
}
```

fetch 链(`llm.ts:249-257` / `273-281`)由三层包装组成,所有协议共享:

```
globalThis.fetch
  └─► createLoggingFetch()        [llm-fetch] 日志 + LLM_FETCH_DUMP_DIR 大响应落盘 + turn 计时
        └─► createRetryingFetch() 429/502/503/504 + 讯飞 10310 专用重试
              └─► createConcurrencyLimitedFetch()  全局 Semaphore(默认串行)
```

### 1.2 调用点全景(全部消费 Vercel `streamText`)

| 调用点 | 位置 | 用途 |
|---|---|---|
| 主 Agent 循环 | `services/chat-service.ts:428,485` | chatStream:tools + stopWhen + thinking + maxOutputTokens |
| 会话标题 | `services/chat-service.ts:510,526` | 简单任务 |
| 引导词 | `agents/generate-chat-guidance.ts:236,247` | `experimental_thinking: disabled` |
| 节点引导词 | `agents/generate-node-guidance.ts:187,192` | 同上 |
| 学习计划拆解 | `agents/learning-planner.ts:332,347` | thinking |
| quiz 评估 | `agents/quiz-evaluate.ts:127,170` | thinking |
| guard 相关性检查 | `agents/guard.ts:243-256` | 动态 import + streamText |
| 子 Agent 循环 | `agents/sub-agent/runner.ts:256-265` | fullStream 分桶 + thinking |
| 编排 planner | `agents/orchestrator/planner-turn.ts:141` 等 | 批次模式 |
| 连通性测试 | `routes/config.ts:206,210` | test-llm |

**含义**:只要 `createModel()` 的 google 分支返回一个实现 `LanguageModelV3` 的对象,这张表**一行都不用改**。

### 1.3 配置数据模型(packages/shared/src/schemas/config.ts:3-20)

```ts
export const LLMConfigSchema = z.object({
  protocol: z.enum(["openai", "anthropic"]).default("openai"),  // ← 要扩
  provider: z.string().default("deepseek"),
  model: z.string().default("deepseek-chat"),
  api_key: z.string().optional(),
  base_url: z.string().default("https://api.deepseek.com"),
  max_tokens: z.number().int().min(1).max(131072).optional(),
  thinking_mode: z.enum(["auto", "enabled", "disabled"]).default("auto").optional(),
  thinking_budget: z.number().int().min(1).max(100000).optional(),
  // ← 新增 proxy_url?: z.string().optional()(对所有协议可选)
});
```

`llms` 是 `z.record(z.string(), LLMConfigSchema)`,**不是 discriminated union** —— 每个命名配置是
一个独立完整对象。所以给 `protocol` 加一个枚举值、给 schema 加一个可选字段,**不会破坏任何已有配置**。

---

## 2. 谷歌 SDK 关键事实(实测)

> 以下全部来自 2026-08-20 在 `@google/genai@2.18.0` + `gemini-3.5-flash` + 真实 key 的实测,
> 走本地 HTTP 代理 127.0.0.1:18889。

### 2.1 流式接口返回形状(SDK 2.18)

`models.generateContentStream()` **直接返回 async generator**,没有旧文档里的 `.stream` 包装。
每个 chunk 形如:

```jsonc
{
  "candidates": [{ "content": { "role": "model", "parts": [
    { "text": "1\n2\n3" },
    { "text": "", "thoughtSignature": "Ab4X...base64..." }   // 思考签名占位,免费 tier 不返回思考文本
  ]}}],
  "usageMetadata": { "promptTokenCount": 14, "candidatesTokenCount": 5, "thoughtsTokenCount": 119 }
}
```

**具体场景**(PoC S1):prompt「Count from 1 to 3」返回 2 个 chunk:
`chunk#1 parts=[{text:"1\n2\n3"}]`,`chunk#2 parts=[{text:"", thoughtSignature}]`。
`usageMetadata.thoughtsTokenCount=119` 说明模型确实思考了 119 个 token,但思考**内容**没有下放给客户端。

### 2.2 thinking 配置

```ts
config: { generationConfig: { thinkingConfig: { thinkingBudget: 1024, includeThoughts: true } } }
```

被 API 接受,但不影响免费 tier 的返回(思考文本仍不下发)。`thinking_mode` 的「enabled/disabled」
可映射为 `thinkingConfig` 的存在与否 + `includeThoughts` 布尔,而 `thinkingBudget` 映射
`thinking_budget`。

### 2.3 工具调用:thoughtSignature 是硬性要求 ⚠️

**这是整个适配里最大的坑,PoC 踩过、已解。**

第一版 S3 脚本回传 functionCall 时只传 `{name, args}`,直接 400:

```
ApiError: "Function call is missing a thought_signature in functionCall parts.
This is required for tools to work correctly..."
status: "INVALID_ARGUMENT"
```

原因:Gemini 3.x 思考型模型在工具调用时,流式 chunk 里的 functionCall 到达时是**一个 part 同时带
两个字段**:

```jsonc
{ "functionCall": { "name": "get_temperature", "args": { "city": "北京" } },
  "thoughtSignature": "Ab4X...base64..." }
```

**修复**:把模型的**原始 parts 对象**原样回灌进 contents 的 model 轮次(而不是只回灌 name/args):

```ts
contents.push({ role: "model", parts: modelParts });  // modelParts 含 functionCall + thoughtSignature
```

**对适配器的影响**:Vercel `streamText` 的多轮循环会把模型的 tool-call 以 `tool-call` part 交给
下一轮 `doStream`,此时 Gemini 的 thoughtSignature 已经被丢掉。适配器必须自己缓存
`toolCallId → thoughtSignature`,下一轮重建 Gemini contents 时按 id 回填。详见 §5.3。

### 2.4 错误与配额

- 错误统一是 `ApiError { status, message }`,429 配额错误带 `RetryInfo.retryDelay`。
- **免费 tier 配额:generate_content_free_tier_requests 每分钟 5 次**(实测撞到过,提示
  `limit: 5, model: gemini-3.5-flash`)。这意味着 `test-llm` 连点、orchestrator 并发派发、真实 LLM
  录制测试都可能撞配额 —— 适配器的重试与并发信号量(默认串行)正好兜住。

### 2.5 代理注入点

`@google/genai` 的经典 `generateContentStream` 内部直接调 **全局 fetch**(无 per-client fetch 注入孔,
`httpOptions` 只支持 baseUrl/headers/timeout)。因此代理只能用两种方式接:

- **全局 dispatcher**:`undici.setGlobalDispatcher(new ProxyAgent(url))` —— 全局副作用。
- **按 URL 主机名拦截的全局 fetch 包装**(推荐):把全局 fetch 包一层,只对
  `generativelanguage.googleapis.com`(或配置的 base_url 主机)走 `ProxyAgent`,其余原样透传。

本项目 OpenAI/Anthropic 走的是注入 fetch(不受全局 fetch 影响),`@google/genai` 是 backend 进程里
唯一直接吃全局 fetch 的 LLM 路径,所以按主机名拦截方案对项目内其他 fetch 零影响。

---

## 3. 适配器设计:LanguageModelV3 之上的 Gemini

### 3.1 总体结构

```
streamText({ model: googleModel })          ← 10+ 调用点不动
  └─► LanguageModelV3 适配器 (llm-google.ts)  ← 新文件
        ├─ doGenerate(): 聚合 generateContentStream → 单响应
        ├─ doStream():   流式映射 chunk → Vercel StreamPart[]
        │     ├─ part.text            → { type:"text-delta", text }
        │     ├─ part.functionCall    → { type:"tool-call", toolCall:{ id, name, input } }
        │     └─ part.thoughtSignature→ 缓存 (toolCallId → signature)
        ├─ 多轮重建: messages → Gemini contents(含 thoughtSignature 回填)
        ├─ thinkingConfig 映射(来自 thinking_mode / thinking_budget)
        ├─ 按 URL 拦截的代理 fetch 包装
        └─ 错误翻译: ApiError → AI SDK 兼容错误(携带 finishReason / status)
```

### 3.2 doStream 的数据流(以一个 Turn 为例)

```
t0           t1                  t2                    t3
请求发出     第1个chunk           中间chunk              最后一个chunk
 │            │                   │                     │
 ▼            ▼                   ▼                     ▼
HTTP ──►  {text-delta:"1"} ──► {text-delta:"2"} ──► {tool-call: get_temperature}
                                                        │
                                                        ▼
                                            Vercel 结束该轮,执行工具,进入下一轮 doStream
```

### 3.3 doGenerate

本项目约定一律 `streamText`,但 `LanguageModelV3` 要求 `doGenerate` 也要实现(Vercel 可能调用它)。
`doGenerate` 实现为:调 `generateContentStream` 然后把流聚合(sum text + 收集 tool calls + usage +
finishReason)成单响应。无特殊逻辑。

---

## 4. thinking 映射

| 用户配置 | Gemini 原生 | 说明 |
|---|---|---|
| `thinking_mode: "auto"`(默认) | 不设 thinkingConfig | 模型自行决定 |
| `thinking_mode: "enabled"` | `thinkingConfig: { includeThoughts: true }` + budget | 强制思考 |
| `thinking_mode: "disabled"` | `thinkingConfig: { includeThoughts: false }` | 简单任务禁用 |
| `thinking_budget` | `thinkingConfig.thinkingBudget` | 思考预算 |

**现状差异**:现有 `thinking_mode` 只在 `protocol === "anthropic"` 时被消费(`chat-service.ts:446-456`),
google 分支需要在适配器里独立实现这套映射。5 处代码写死的简单任务关闭逻辑
(`generate-chat-guidance.ts` / `generate-node-guidance.ts` / `learning-planner.ts` / `quiz-evaluate.ts` /
`sub-agent/runner.ts`)在适配器方案下**不用改** —— 它们发的是 `experimental_thinking` / thinking
providerOptions,需要适配器把它们翻译成 Gemini thinkingConfig。这一点在实现时要确认语义对齐。

---

## 5. 多轮工具循环:thoughtSignature 的缓存与回填

### 5.1 为什么必须回填

Gemini 3.x 思考型模型要求:模型发出的 functionCall 在后续请求中**必须携带 thoughtSignature 原样回来**,
否则 400。Vercel 的 `streamText` 自己管理多轮消息,它把模型 tool-call 转成 Vercel 的 `tool-call` part
(带 Vercel 自生成的 id),**不知道 Gemini 有 thoughtSignature 这回事**。

### 5.2 时序

```
Turn 0  doStream(input.messages=[user])
  │  Gemini 返回 chunk: part = { functionCall, thoughtSignature }
  │  适配器: toolCall.id = gen(uuid); 缓存 id → thoughtSignature
  │  输出 Vercel part: { type:"tool-call", toolCall:{ id, name:"get_temperature", input:{...} } }
  ▼
Vercel 执行工具,组装 input.messages += [assistant(toolCall), user(functionResult)]
  │  assistant 消息里的 toolCall.id = 刚才 gen 的 uuid
  ▼
Turn 1  doStream(input.messages=[..., assistant(toolCall:uuid), user(functionResult)])
  │  适配器重建 Gemini contents:
  │    assistant 消息 → contents.push({ role:"model", parts:[
  │       { functionCall:{name, args}, thoughtSignature: cache[id] }   ← 回填!
  │    ]})
  │    user(functionResult) → contents.push({ role:"user", parts:[{ functionResponse }] })
  ▼
Gemini 正常接受,输出最终 text
```

### 5.3 缓存生命周期

- 缓存随**单个适配器实例**或**单次对话上下文**存活(建议挂在一个 Map 上,key 为 Vercel toolCall id)。
- 消息重建时,assistant 消息里若含 tool-call 且 cache 命中 → 附 thoughtSignature;未命中 → 降级只发
  functionCall(可能触发 400,记日志即可,属异常路径)。
- 适配器实例生命周期要与 `createModel()` 每次调用对齐:每次 `createModel` 建一个新客户端,缓存挂在
  客户端实例上,多用户/多对话天然隔离。

---

## 6. 配置变更方案

### 6.1 schema(packages/shared/src/schemas/config.ts)

```ts
protocol: z.enum(["openai", "anthropic", "google"]).default("openai"),
// 新增可选字段(对所有协议生效,不止 google):
proxy_url: z.string().optional(),
```

`proxy_url` 是可选的通用代理字段 —— 意外收获:其他 provider(deepseek/xunfei...)也能通过它配代理,
走同一个按 URL 拦截的 fetch 包装。

### 6.2 前端(packages/frontend/src/)

- `data/llm-presets.ts`:LLMPreset 的 `config.protocol` 类型扩为 `"openai" | "anthropic" | "google"`,
  加一个 google 预设(gemini-3.5-flash,base_url 指向官方端点)。
- `components/SettingsPanel/SettingsPanel.tsx:56`:`protocol` state 类型扩为三值;表单加 proxy_url 输入。
- i18n:zh-CN / zh-TW / en-US 各加 google preset 文案。

### 6.3 「导入谷歌配置」零改动

`.kw-llm.json` 导入导出(`SettingsPanel.tsx:331-366`)包的是 `LLMConfigFileSchema`
(`shared/schemas/config.ts:28-33`),它引用 `LLMConfigSchema`。schema 扩字段后,导出的谷歌配置
自动能导入。不需要额外改导入逻辑。

### 6.4 数据兼容(必做)

`protocol` 枚举扩值属于 config.json 字段变更,按
`docs/数据schema设计/数据格式 兼容升级方案.md` 需要递增 `CURRENT_DATA_VERSION` 并写 migrator。
旧配置里没有 `"google"` 值,实际 migrator 大概率只需空转,但要走流程。

---

## 7. 打包与发布影响

- `@google/genai` 是纯 JS(依赖 google-auth-library / protobufjs / ws,约 17MB,无原生模块),
  esbuild 会把它内联进 `dist-bundle/backend.js`(**无需改 electron-builder extraResources 白名单**)。
- 代价:打包体积增加约几 MB;混淆耗时变长。
- `build-bundle.ts` 改动后必须跑 `node scripts/check-node-modules-consistency.mjs` 验证一致性。
- 双模式(desktop/server)共用 backend,改动自动双生效,但必须跑 `node scripts/test.mjs smoke`。

---

## 8. 测试方案

| 测试 | 文件 | 覆盖 |
|---|---|---|
| schema 单测 | `shared/schemas/config.test.ts` | protocol 扩值 + proxy_url |
| createModel 分支单测 | `backend/services/llm/llm.test.ts` | google 分支返回 LanguageModelV3 |
| 适配器单测 | 新增 `llm-google.test.ts`(mock fetch) | doStream 映射 / doGenerate / thinking / tool-call |
| thoughtSignature 回填单测 | 同上 | 多轮重建 + 缓存命中/未命中 |
| 代理单测 | 同上 | URL 拦截只对 google 主机走 ProxyAgent |
| 真实 LLM 用例 | `src/test-real/` 新增 + `recorded-responses.json` | 端到端(受免费配额限制,录制一次后 0 token 回放) |

**真实用例注意事项**:免费 tier 每分钟 5 次配额,录制期间连续调用要留间隔;录制后日常用
`test:real:only-cached` 回放。

---

## 末. 关键文件索引

| 文件 | 行 | 内容 |
|---|---|---|
| `packages/shared/src/schemas/config.ts` | 3-20 | LLMConfigSchema(protocol 枚举 / proxy_url 落点) |
| `packages/shared/src/schemas/config.ts` | 28-33 | LLMConfigFileSchema(.kw-llm.json 导入导出) |
| `packages/backend/src/services/llm/llm.ts` | 227 | createModel 工厂(google 分支落点) |
| `packages/backend/src/services/llm/llm.ts` | 30-185 | createLoggingFetch(fetch 链第一层) |
| `packages/backend/src/services/llm/llm.ts` | 203-225 | PROVIDER_PRESETS(google 预设落点) |
| `packages/backend/src/services/llm/llm-retry.ts` | 28 | XUNFEI_PROVIDERS(google 专用重试可仿照) |
| `packages/backend/src/routes/config.ts` | 180-256 | test-llm 连通性测试(自动受益) |
| `packages/backend/src/services/config-service.ts` | 45-83 | getEffectiveLLMConfig(展平 thinking_mode) |
| `packages/backend/src/services/chat-service.ts` | 446-456 | thinking_mode 消费(anthropic-only,google 需另接) |
| `packages/frontend/src/data/llm-presets.ts` | 27-99 | LLM_PRESETS / PROVIDER_NAME_KEYS |
| `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` | 56, 331-366 | protocol state / 配置导入导出 |
| `packages/backend/scripts/build-bundle.ts` | 168-197 | esbuild bundle(依赖内联,无需白名单改动) |
