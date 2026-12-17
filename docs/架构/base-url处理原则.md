# Base URL 处理原则

> **文档状态：✅ 核心算法一致，文档偏简**（2026-06 审计）
>
> **未实现功能点**：前端SettingsPanel无"原样粘贴即可"提示文案；PROVIDER_PRESETS未暴露给前端
>
> **已过时设计点**：Anthropic /v1 追加文档暗示无条件追加，实际是条件追加(!endsWith("/v1"))；OpenAI未提及尾部斜杠归一化
>
> **代码超出文档**：PROVIDER_PRESETS(6家)/createLoggingFetch拦截器/连通性测试协议诊断/Electron base_url透传

用户填的 `base_url` 就是官方文档给的，原样复制粘贴即可。代码根据协议自动处理：

- **OpenAI 协议**：直接用，不做任何追加（各家格式不同：有的要 `/v1`，有的要 `/v2`，有的不要版本号）
- **Anthropic 协议**：自动追加 `/v1`（AI SDK 要求 baseURL + `/messages`，必须带 `/v1`）

| 官方文档 base_url | 协议 | 代码实际传给 SDK | SDK 拼出最终请求 |
|---|---|---|---|
| `https://api.deepseek.com` | openai | `https://api.deepseek.com` | `.../chat/completions` |
| `https://api.deepseek.com/anthropic` | anthropic | `.../anthropic/v1` | `.../anthropic/v1/messages` |
| `https://.../v2` | openai | `https://.../v2` | `.../v2/chat/completions` |
| `https://.../anthropic` | anthropic | `.../anthropic/v1` | `.../anthropic/v1/messages` |
| `https://www.huolilink.com` | anthropic | `.../www.huolilink.com/v1` | `.../v1/messages` |
| `https://ark.../api/coding/v3` | openai | `.../api/coding/v3` | `.../v3/chat/completions` |
| `https://ark.../api/coding` | anthropic | `.../api/coding/v1` | `.../api/coding/v1/messages` |

代码位置：`packages/backend/src/services/llm.ts` → `createModel()`
