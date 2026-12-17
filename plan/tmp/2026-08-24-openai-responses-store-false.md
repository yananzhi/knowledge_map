# 2026-08-24 openai-responses 无状态模式（openai_store=false）

## Context

MUSE Spark 1.2 走 `openai-responses` 协议时,多轮工具调用第二轮 400:
`[invalid_request_error] No function call found for function call output with call_id '...'`。

根因:`@ai-sdk/openai@3.0.63` responses() 默认 `store: true`,第二轮组装 input 时把
assistant 的 function_call 替换为 `{type:"item_reference", id}`(index.mjs:2978),
无状态中转端点(opencode.ai/zen/go)解析不了 item_reference → 配对失败 → 400。

修复:允许 LLM 配置声明 `openai_store: false`,createModel 层注入
`providerOptions.openai.store = false`,SDK 改为发送完整 function_call 原文。

**方案选型**:在 createModel 唯一入口做薄装饰器包装,而非改 10+ 个 streamText 调用点。
依据 docs/架构/Google API的适配.md §1.1/§0.4——createModel 是唯一入口,
装饰器让主聊天/子agent/planner/guidance/test-llm 全部调用点自动生效。

## 改动清单

| 文件 | 改动 |
|---|---|
| `packages/shared/src/schemas/config.ts` | LLMConfigSchema 加 `openai_store: z.boolean().optional()` |
| `packages/shared/src/schemas/map.ts` | CURRENT_DATA_VERSION 11 → 12 |
| `packages/backend/src/services/data-migrators.ts` | 新增 migrateV11ToV12(版本号对齐,仿 V10→V11) + 注册 |
| `packages/backend/src/services/llm/provider-options-decorator.ts` | 新文件:LanguageModelV3 providerOptions 注入装饰器 |
| `packages/backend/src/services/llm/llm.ts` | 本地 LLMConfig 加字段;openai-responses 分支按需包装饰器 |
| `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` | state + 编辑回填 + handleSave payload + test-connectivity payload + checkbox UI(仅 responses 协议显示) |
| `packages/frontend/src/i18n/{zh-CN,zh-TW,en-US}.json` | settings.openaiStoreMode / settings.openaiStoreHint |

导入导出(.kw-llm.json)引用 LLMConfigSchema 自动携带,零改动(LLM_CONFIG_FILE_FORMAT_VERSION 不递增,可选字段向后兼容,沿 proxy_url 先例)。

## 正交维度

D1 协议 × 开关组合(createModel 分支)
- D1.1 openai-responses + openai_store=false → doStream/doGenerate 收到 store:false【核心】
- D1.2 openai-responses + 字段缺省 → 不注入(SDK 默认行为不变)
- D1.3 openai-responses + openai_store=true → 不注入(显式 true 等价 SDK 默认)
- D1.4 openai(chat) + openai_store=false → 不注入(chat 模式本次不处理)
- D1.5 anthropic/google + 任意 → 不注入

D2 注入合并语义(providerOptions 已存在时)
- D2.1 options.providerOptions === undefined → 创建 {openai:{store:false}}
- D2.2 已有其他协议 key(如 anthropic.thinking,runner T9 场景) → 合并保留已有 key
- D2.3 已有 openai.store(调用点显式设置) → 不覆盖已有值(补缺不抢权)

D3 方法与属性透传
- D3.1 doStream 注入且返回值原样透传
- D3.2 doGenerate 注入且返回值原样透传
- D3.3 modelId/provider/specificationVersion/supportedUrls 只读透传

D4 schema 校验(shared)
- D4.1 缺省 → undefined(旧配置兼容)
- D4.2 接受 true/false
- D4.3 拒绝非 boolean(string/number)
- D4.4 .kw-llm.json round-trip 携带该字段

D5 数据迁移
- D5.1 CURRENT_DATA_VERSION = 12(map.test.ts 旧断言 11 需更新)
- D5.2 V11→V12 migrator:map.json/node.json 戳章 _version=12,config 内容不动
- D5.3 旧 config.json(无字段)经 UserConfigSchema.parse 正常(zod 兼容)

D6 前端(SettingsPanel)
- D6.1 protocol=openai-responses 时显示开关;其他协议不显示
- D6.2 勾选保存 → openai_store=false 持久化;取消勾选保存 → 字段移除(PUT 全量替换语义)
- D6.3 编辑回填:cfg.openai_store===false → checked
- D6.4 测试连通性 payload 同步携带(保证测试路径=运行路径)

## 高风险类别覆盖映射

- 异常/错误路径:D4.3、PUT 400(zod 拒绝)
- 边界:D2.3 补缺不覆盖;D1.3 显式 true
- 状态转换:D6.2 勾↔取消字段增删
- 幂等:重复保存相同 payload 结果稳定(D6.2 隐含)
- 空/null/初始:D2.1 undefined、D4.1 缺省
- 时序/并发:无(装饰器无状态,每次调用独立注入)

## 测试用例清单(≈20)

shared config.test.ts:C1 缺省undefined / C2 接受bool / C3 拒绝非法 / C4 kw-llm round-trip
backend decorator(新 llm-decorator.test.ts 或并入 llm.test.ts):
  B1 D1.1核心注入(doStream) / B2 D1.2缺省不注入 / B3 D1.3显式true不注入
  B4 D1.4 chat协议不注入 / B5 D1.5 anthropic不注入 / B6 D2.1 undefined创建
  B7 D2.2 合并保留anthropic.thinking / B8 D2.3 已有store不覆盖
  B9 D3.2 doGenerate注入 / B10 D3.3属性透传 / B11 D3.1返回值透传
backend data-migrators.test.ts:M1 D5.2 V11→V12戳章 / M2 D5.3 旧config兼容 / M3 D5.1版本常量断言更新
frontend SettingsPanel:F1 D6.1条件渲染 / F2 D6.2保存payload / F3 D6.3编辑回填 / F4 D6.4连通性payload

## 验证步骤

1. shared 先编译:npm run build -w @knowledge-world/shared
2. 三包全量编译
3. node scripts/test.mjs smoke(含新增用例)
4. 手动验证:设置面板勾选无状态模式 → MUSE Responses 协议多轮工具调用走通(真实端到端)
