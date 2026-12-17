# 2026-08-20 — LLM 配置页「获取可用 Model 列表」

## Context

用户需求：LLM 配置页（Google 或其他协议）填好 Base URL 后，Model 输入框旁加一个「获取可用 Model 列表」按钮。获取成功后 Model 变为可选下拉框 + 仍可手动输入。

现状：
- `SettingsPanel.tsx` 的 LLM 编辑表单已有 Model / Base URL / API Key / Proxy URL 字段与「测试连通性」按钮（走 `POST /api/config/test-llm/:userId`）。
- LLM 协议三种：`openai`（Vercel OpenAI 兼容）、`anthropic`（Vercel Anthropic 兼容）、`google`（自研 Gemini 适配器）。
- 前端双模式都走 HTTP（`HttpTransport`），新增后端路由两端自动生效，无需 IPC channel。

## 后端 API 设计

`POST /api/config/list-models/:userId`
- body = `LLMConfigSchema.SafeParse`（`protocol/provider/model/api_key/base_url/max_tokens/proxy_url`）+ `use_config_name`（无 key 时复用 test-llm 的取 key 逻辑）
- 返回 `{ ok: true, models: string[] }` 或 `{ ok: false, error: string }`
- 实现：新文件 `packages/backend/src/services/llm/list-models.ts`，导出 `listAvailableModels(config, deps?)` 纯函数（注入 fetch 便于 mock）

### 各协议端点格式

| protocol | URL | 认证 | 响应结构 |
|---|---|---|---|
| openai | `{base_url}/models` | `Authorization: Bearer {key}` | `{ data: [{ id }] }` |
| anthropic | `{base_url}/v1/models`（base_url 无 /v1 时自动补） | `x-api-key: {key}` + `anthropic-version: 2023-06-01` | `{ data: [{ id }] }` |
| google | `{base_url}/v1beta/models`（base_url 无 /v1beta 时自动补） | `x-goog-api-key: {key}` 或 `?key=` | `{ models: [{ name: "models/xxx" }] }` |

- base_url 统一去尾斜杠。
- google 需识别中转 base_url（含路径前缀）。列表请求路径 = `{base_url}/v1beta/models`。
- 代理：proxy_url 存在时对目标 host 走 undici `ProxyAgent` dispatcher（复用 proxy-fetch 的 `buildGoogleFetchRouter` 思路，但直接注入 fetch 即可，不修改全局 fetch）。

## 正交维度

1. **协议**：openai / anthropic / google → 端点路径、认证头、响应解析全不同（3 分支）。
2. **base_url 形态**：尾斜杠、已含 /v1（anthropic 不重复补）、已含 /v1beta（google）、中转路径前缀、空值。
3. **认证**：显式 api_key / 无 key + use_config_name 取存储 key / 都无、use_config_name 指向不存在 → 错误路径。
4. **代理**：proxy_url 有（路由到代理）/ 无（直连）。
5. **响应解析容错**：标准成功、错误对象提取 message、非 JSON、空 data/models 数组、字段缺失。
6. **网络/HTTP 错误**：非 2xx（401/403/404/5xx）、连接失败、超时。
7. **前端交互**：Base URL 空时禁用按钮；点击 loading / 成功填充可编辑下拉 / 失败显示错误但允许手填；编辑模式无 key 时传 configName；刷新可重新获取。
8. **双模式一致性**：HTTP + Electron（前端共用 HTTP，无需 IPC 改动）。

## 测试用例规划（维度覆盖）

后端 `list-models.test.ts`（纯函数 + 路由）：
- 协议三分支各 ≥1 成功路径：openai/anthropic/google 正确端点 + 认证头 + 解析
- base_url 尾斜杠、anthropic 自动补 /v1、google 自动补 /v1beta、已含 /v1 不重复
- google 中转 base_url 带路径前缀
- 无 key + use_config_name 取存储 key；use_config_name 不存在 → 400
- api_key 缺失（无 use_config_name）→ 400
- 错误对象提取 message；非 JSON → 解析失败错误；空列表 → 成功空数组
- 非 2xx（401/500）→ 结构化错误
- proxy_url 存在时注入 dispatcher 的 fetch 被调用；无 proxy 直连 fetch 不带 dispatcher
- 路由层：200 结构、400 校验失败、redact log（不含明文 key）

前端：
- api/config.ts 新函数 `apiListLlmModels`：正確构造请求、成功/失败分支
- SettingsPanel 表单：按钮禁用逻辑（无 base_url）、成功填下拉（datalist/combobox 可手输）、失败显示错误可继续手填、loading 态

## 关键文件

- 新增 `packages/backend/src/services/llm/list-models.ts` + `list-models.test.ts`
- 修改 `packages/backend/src/routes/config.ts`（新路由 + redactBody 复用）
- 修改 `packages/frontend/src/services/api/config.ts`（`apiListLlmModels`）
- 修改 `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`（按钮 + model 下拉）
- 修改三份 i18n JSON（按钮/loading/错误文案）

## 验证

- `node scripts/test.mjs backend`（新测试 + 全量回归）
- `node scripts/test.mjs smoke`（双模式全绿）
- ⚠️ 真实验证需代理环境跑 gemini list，属可选 step；mock 覆盖端点构造即可