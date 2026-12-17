# 2026-08-20-openai-responses-protocol

## Context（为什么改）

用户要用 Muse Spark 1.2 Contributor 模型，端点为 `https://opencode.ai/zen/go/v1/responses`（OpenAI Responses API）。
当前 `openai` 协议走 Chat Completions（`provider.chat()` → `/chat/completions`），无法打到 `/responses`。
需要新增 `openai-responses` 协议，让 `createModel` 走 `@ai-sdk/openai` 的 `provider.responses()`（其内部 path 固定为 `/responses`）。

**Base URL 结论**：用户填 `https://opencode.ai/zen/go/v1`（不带 `/responses` 后缀），SDK 自动拼成 `/v1/responses`。
若用户误填了带后缀的完整地址，createModel 与 list-models 需防御性剥掉尾部 `/responses`（对齐 anthropic 剥/加 `/v1` 的处理方式）。

## 正交维度

| 维度 | 取值 | 说明 |
|---|---|---|
| D1 协议枚举 | 新增 `openai-responses` | schema 允许新值；旧三值不回归 |
| D2 模型构建 | openai-responses | `provider.responses()`（区别于 openai 的 `chat()`） |
| D2a base_url 形态 | 无后缀 / 带 `/responses` / 带尾部斜杠 / 带路径前缀 | 剥尾部 `/responses`+`/`，其余原样 |
| D3 模型列表端点 | openai-responses | `GET {base}/models`，Bearer 认证（与 openai 同构） |
| D4 响应解析 | openai-responses | `data[].id`（与 openai 同构） |
| D5 前端协议下拉 | 四个选项 | openai / openai-responses / anthropic / google |
| D6 协议切换 | 切换 openai-responses 需重置 model 列表 | 复用现有 resetModelList |
| D7 错误提示 | test-llm 路由的协议提示分支 | openai-responses 走 openai 分支的提示需确认不会被误触发 |

## 关键实现点

- `packages/shared/src/schemas/config.ts:4`：`z.enum(["openai", "anthropic", "google", "openai-responses"])`
- `packages/backend/src/services/llm/llm.ts`：openai-responses 分支，先剥尾部 `/responses`（含尾部斜杠），再 `createOpenAI(...)` + `provider.responses(model)`
- `packages/backend/src/services/llm/list-models.ts`：buildListModelsRequest 处理 openai-responses → 同 openai；parseModelsBody 同 openai
- `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`：协议类型 union 加 `openai-responses`，下拉加选项，Base URL placeholder 提示
- `packages/frontend/src/i18n/{zh-CN,en-US,zh-TW}.json`：新增 openaiResponses 协议名文案
- `packages/frontend/src/data/llm-presets.ts` + `llm-presets.test.ts`：protocol 类型 union 拓宽

## 验证步骤

- 单测：schema 解析接受/拒绝；createModel 用 mock fetch 验证 URL 拼装（带/不带后缀）；list-models 端点构造与解析
- 前端：协议下拉含新选项；切换协议重置下拉
- `node scripts/test.mjs smoke` 全绿