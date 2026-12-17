# Responses API 无状态中转与配置白名单截断导致工具调用失败

> **文档状态：已修复**（2026-08-24）
> 涉及 MUSE Spark 1.2（`openai-responses` 协议，经 `opencode.ai/zen/go` 中转）在多轮工具调用场景下必现 400。修复包含装饰器注入 + 三处配置透传白名单补齐。

## 问题现象

MUSE Spark 1.2 配置为 `protocol: "openai-responses"`，经 `opencode.ai/zen/go` 中转：

- **测试连通性通过**（单轮无工具调用的纯文本请求返回 200，`finish_reason: stop`）。
- **首轮工具调用成功**（如 `create_node` / `search_nodes`），模型返回 `tool-call`，本地工具执行 `success`，`step_finish: tool-calls`。
- **第二轮（回灌 `function_call_output`）必失败**，`stream_part: error`：

```
AI_APICallError: Error from provider (Console Go): Upstream request failed:
[invalid_request_error] No function call found for function call output
with call_id 'call_01a03...'
```

- 对用户表现为：节点已创建（第一轮的副作用已落盘），但后续对话中断、学习规划卡住（`勾股定理` 规划只执行到 `create_node` 就报错）。
- **纯聊天可用**（不触发工具则无需第二轮，自然绕过）。
- **`openai-store` 开关已在 `config.json` 落盘**（`open go musespark12: { openai_store: false }` 已保存，`active_llm` 已指向它），但故障依旧。

**关键特征**：
- 工具任务 100% 复现，非工具任务 100% 正常 → 极易误判为“模型不支持工具调用”
- `Chat Completions` 协议（`protocol: "openai"`）偶发 500，与此问题正交（上游 MUSE 服务波动，非协议缺陷）

## 根因

两层叠加，单独看每一层都“看起来修好了”。

### 第一层：Vercel AI SDK 的 `store:true` 有状态优化与无状态中转不兼容

`@ai-sdk/openai@3.0.63` 的 `responses()` 默认 `store: true`（`index.mjs:4958`）：

```js
store: openaiOptions?.store ?? true
```

`store:true` 时，第二轮组装 `input` 时，`assistant` 的 `function_call` 不再发送原文，而是只发送轻量引用：

```js
// index.mjs:2978 — convertToOpenAIResponsesInput
if (store && id != null) {
  input.push({ type: "item_reference", id }); // 引用服务端存储
  break;
}
// 否则才发送完整 function_call
input.push({ type: "function_call", call_id, name, arguments, id });
```

`opencode.ai/zen/go` 是**无状态转发**（无服务端存储，或存储不跨实例），解析不了 `item_reference`，收到 `function_call_output` 时找不到配对的 `function_call` → 400。OpenAI 官方 API 支持有状态，但兼容中转层不支持，这是中转层的实现约束。

修复方向：对无状态中转传 `providerOptions: { openai: { store: false } }`，迫使 SDK 每轮回灌完整 `function_call` 原文。

### 第二层：配置透传链的白名单映射截断（本次真正难定位的点）

`openai_store` 字段已在 `shared` 层正确定义：

```ts
// packages/shared/src/schemas/config.ts
LLMConfigSchema: z.object({ ..., openai_store: z.boolean().optional() })
```

且 `createModel` 已有装饰器分支：

```ts
// packages/backend/src/services/llm/llm.ts
if (useResponsesApi && llmConfig.openai_store === false) {
  return injectProviderOptions(model, { openai: { store: false } });
}
```

但 `llmConfig` 在到达 `createModel` 之前，已在三处被**手写白名单对象**截断，`openai_store` 被静默丢弃：

| 位置 | 函数 | 现象 |
|---|---|---|
| `services/config-service.ts:45` | `getEffectiveLLMConfig(userId)` | 从 `UserConfig.llms[active]` 取值时手写返回对象，漏 `openai_store`/`proxy_url`/`thinking_*` |
| `routes/chat-send-routes.ts:403` | `resolveEffectiveLlmConfig(userId)` | 同样手写映射，仅抄 6 个字段，供 `AgentFlowInput.llmConfig` |
| `agents/orchestrator/resume.ts:43` | `toBackendLLMConfig(effective)` | 批次恢复路径的映射，同样漏 |

后果链：

```
config.json (含 openai_store:false) 
  → UserConfigSchema.parse (保留) 
  → getEffectiveLLMConfig 白名单 (丢弃) 
  → createModel 收到 openai_store: undefined 
  → 装饰器条件永不成立 
  → 仍发 item_reference → 400
```

而 `POST /api/config/test-llm` 的**测试连通性**路径直接用前端传来的 `payload` 调 `createModel`，**不经过白名单**，所以测试通过——进一步误导“配置已生效”。

### 为什么装饰器本身也有一个独立缺陷

`provider-options-decorator.ts` 初版用 `{ ...inner }` 展开真实 SDK 的 `LanguageModelV3` class 实例。SDK 实例的 `provider` 等字段在原型上（非自有可枚举），展开后丢失为 `undefined`，虽不直接导致本次 400，但会破坏 `provider` 遥测与后续 `satisfies` 类型校验。

## 排查方法论

### 如何识别两层叠加

1. **看 trace**：`t_*.jsonl` 中 `tool_call_end success` 后紧跟 `stream_part: error` + `No function call found for function call output`，说明第一轮成功、第二轮请求被服务端拒。

2. **看 `data/logs/backend.log` 的 `createModel` 日志**：
   - 测试连通性：`openaiStore:false, hasProxy:true, + injecting` 
   - 真实聊天：`openaiStore` 字段**缺失**（`JSON.stringify` 省略 `undefined`）→ 立即怀疑白名单截断。

3. **看 Vercel SDK 源码**：`node_modules/@ai-sdk/openai/dist/index.mjs` 搜 `item_reference` / `store`，确认默认 `true` 且第二轮分支。

4. **看 `config-service` / `chat-send-routes` / `resume` 的手写映射**：逐行核对 `shared` 的 `LLMConfig` 字段是否全量透传。

### 直接验证白名单是否生效

```bash
# 1. 查活动配置是否落盘
python -c "import json; d=json.load(open('packages/backend/data/default/config.json',encoding='utf-8')); print(d['active_llm'], d['llms'][d['active_llm']].get('openai_store'))"
# 预期：open go musespark12  false

# 2. 查服务层是否透传
node --import tsx -e "
import { ConfigService } from './packages/backend/src/services/config-service.ts';
const cs = new ConfigService('./packages/backend/data');
console.log(await cs.getEffectiveLLMConfig('default'));
"
# 修复前：{ ..., openai_store: undefined }；修复后：{ ..., openai_store: false }
```

### 为什么“已验证修复”又复现

用户按设置面板勾选“无状态模式”并保存后，`config.json` 确实写入 `openai_store:false`，且 `test-llm` 通过。但真实聊天仍走 `getEffectiveLLMConfig` 白名单路径，值被丢弃。**测试路径与生产路径不一致**是最大误导。

### 与历史教训的关联

`docs/难问题定位/推理模型思考耗尽output-token预算.md` 中，`max_tokens` 等字段也曾因白名单遗漏导致类似“改了配置不生效”——本次是同一类**配置透传截断**的延续。

## 修复方案

### 1. 配置层（`shared` + 数据版本）

```ts
// shared/src/schemas/config.ts
openai_store: z.boolean().optional() // 仅 openai-responses 消费，false=无状态

// shared/src/schemas/map.ts
CURRENT_DATA_VERSION 11 → 12, SUPPORTED_DATA_VERSIONS 加 12
```

### 2. 数据迁移（版本号对齐，无结构变化，仿 V10→V11）

```ts
// backend/src/services/migration/pure.ts
export function upgradeNodeV11toV12(raw) { return raw; }
nodeDataMigrators[11] = upgradeNodeV11toV12;

// backend/src/services/data-migrators.ts
async function migrateV11ToV12(userId, dataDir) {
  // map.json _version = 12; 递归戳 nodes/**/node.json _version = 12
}
migrators[11] = migrateV11ToV12;
```

### 3. 模型层（装饰器，唯一入口生效）

```ts
// backend/src/services/llm/provider-options-decorator.ts
export const KW_PROVIDER_OPTIONS_BRAND = "__kwProviderOptionsInjected";
export function injectProviderOptions(inner: LanguageModelV3, inject) {
  // 显式逐项透传（不用 ...inner，避免丢原型属性如 provider）
  const decorated = {
    specificationVersion: inner.specificationVersion,
    provider: inner.provider,
    modelId: inner.modelId,
    supportedUrls: inner.supportedUrls,
    doGenerate: (opts) => inner.doGenerate(withInjected(opts)),
    doStream:   (opts) => inner.doStream(withInjected(opts)),
  } satisfies LanguageModelV3;
  return Object.assign(decorated, { [KW_PROVIDER_OPTIONS_BRAND]: true });
  // withInjected 合并 providerOptions：补缺不覆盖、不 mutate 入参
}

// backend/src/services/llm/llm.ts
import { injectProviderOptions } from "./provider-options-decorator.js";
if (useResponsesApi && llmConfig.openai_store === false) {
  return injectProviderOptions(model, { openai: { store: false } });
}
```

**选型理由**：在 `createModel` 唯一入口包装，所有 `streamText` 调用点（主聊天/子 agent/planner/guidance/test-llm）自动生效，无需改 10+ 处调用点。参考 `docs/架构/Google API的适配.md` 的“方案 A”。

### 4. 服务层白名单补齐（本次核心遗漏）

```ts
// services/config-service.ts getEffectiveLLMConfig
return { ..., proxy_url: llm.proxy_url, thinking_mode: ..., thinking_budget: ..., openai_store: llm.openai_store };

// routes/chat-send-routes.ts resolveEffectiveLlmConfig
return { ..., openai_store: llmConfig.openai_store, proxy_url: ..., thinking_... };

// agents/orchestrator/resume.ts toBackendLLMConfig
return { ..., openai_store: effective.openai_store, ... };
```

### 5. 前端（设置面板）

- `SettingsPanel.tsx` 新增 `statelessMode` state（`checked = cfg.openai_store === false`），仅 `protocol === "openai-responses"` 时渲染 `data-testid="openai-store-checkbox"`。
- `enterEdit` 回填、`handleSave`/`handleTest` 的 `payload` 仅当 `statelessMode && protocol === "openai-responses"` 时写 `openai_store: false`（PUT 全量替换语义下不勾选即移除字段）。
- `handleProtocolChange` / `enterAddFromPreset` 显式重置，避免残留泄漏。
- `i18n/{zh-CN,zh-TW,en-US}.json` 加 `settings.openaiStoreMode` / `settings.openaiStoreHint`。

### 6. 附带修复（smoke 阻塞）

`LearningPlanPanel.tsx:132/154`  `setDetail(p)` → `setDetail(p ?? null)`，渲染守卫 `detail === null` → `detail == null`，防止 API 异常返回 `undefined` 时 `undefined !== null` 绕过守卫后读 `detail.status` 抛 `TypeError` 的 uncaught exception。

## 为什么这个问题难以发现

1. **不报错在第一轮**：首轮工具调用成功、工具执行成功、节点已落盘，用户看到“好像修好了”。错误只在第二轮回灌时出现，单轮纯文本对话完全无感。
2. **测试路径与生产路径分叉**：`test-llm` 直接用前端 payload 调 `createModel`（绕过白名单），必过；真实聊天走 `getEffectiveLLMConfig` 白名单，必丢。两条路径的 `createModel` 日志一对比才暴露，但日志中 `undefined` 字段被 `JSON.stringify` 省略，不仔细看会忽略。
3. **白名单是分散的手写映射**：三处映射各自手抄字段，新增 `openai_store` 时只改了 `shared` 和 `llm.ts`，漏改服务层。没有单一可信源（single source of truth），靠人肉同步。
4. **原型属性丢失的隐蔽性**：`{ ...inner }` 对 class 实例的 `provider` 丢失，`as LanguageModelV3` 断言掩盖了类型错误，需用真实 SDK 实例的运行时断言才能发现。
5. **多轮才暴露**：单工具任务要求两轮，`finish_reason: tool-calls` 看似正常，错误藏在下一轮的 `stream_part: error`，需同时看 `trace.jsonl` + `backend.log` + `llm-raw-log` 才能串联。

## 预防措施

1. **禁止手写白名单**：`getEffectiveLLMConfig` / `toBackendLLMConfig` 等透传函数应 `return { ...llm }` 或显式 `pick` 工具校验，或直接返回 `UserConfigSchema.parse` 后的对象，避免新增字段时漏抄。新增 `LLMConfig` 字段时必须 `grep -rn "protocol.*provider.*model"` 全仓核对透传点。

2. **配置字段的端到端测试**：新增可选字段时，在 `config.test.ts` 写 round-trip 用例（`.kw-llm.json` 导入导出）、在 `llm.test.ts` 写 `createModel` 接线用例（`openai_store:false` 时 brand 存在）、在 `config-service` 层写 `getEffectiveLLMConfig` 透传用例。

3. **装饰器用 `satisfies` 而非 `as`**：`provider-options-decorator.ts` 用 `satisfies LanguageModelV3` 让 TS 校验接口完整性，`Object.assign` 挂 brand 而非字面量内联，避免 excess property 误报。

4. **日志显式化**：`createModel` 日志已加 `openaiStore` 字段；后续新增 LLM 配置字段时，必须同步加到该日志，否则“丢弃”无法被观测。

5. **双路径一致性检查**：`test-llm` 与真实聊天的 `createModel` 入参应走同一解析路径，或测试用例显式覆盖两条路径。

## 相关文件

- `packages/shared/src/schemas/config.ts` — `LLMConfigSchema.openai_store`
- `packages/shared/src/schemas/map.ts` — `CURRENT_DATA_VERSION 12`
- `packages/backend/src/services/migration/pure.ts` / `packages/backend/src/services/data-migrators.ts` — V11→V12
- `packages/backend/src/services/llm/provider-options-decorator.ts` — `injectProviderOptions`
- `packages/backend/src/services/llm/llm.ts` — `createModel`  responses 分支
- `packages/backend/src/services/config-service.ts` — `getEffectiveLLMConfig`
- `packages/backend/src/routes/chat-send-routes.ts` — `resolveEffectiveLlmConfig`
- `packages/backend/src/agents/orchestrator/resume.ts` — `toBackendLLMConfig`
- `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` — 无状态开关
- `packages/frontend/src/components/LearningPlanPanel/LearningPlanPanel.tsx` — `?? null` 修复
- `docs/架构/Google API的适配.md` — 方案 A 选型依据
