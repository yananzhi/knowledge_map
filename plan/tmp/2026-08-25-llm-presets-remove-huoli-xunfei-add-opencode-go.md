# 2026-08-25 LLM 预设调整：移除火狸/讯飞，新增 OpenCode Go

## Context

新增 LLM 服务商的预设列表中，**火狸（huoli）和讯飞（xunfei）已停止服务**，需从
「添加配置」预设卡片、i18n 文案、内置手册中移除。同时新增 **OpenCode Go**
（opencode.ai 的 $10/月订阅制模型服务，dev 环境 `test-config.json` 已用其真实联调：
`protocol=openai, provider=opencode-go, model=ox-alpha-free, base_url=https://opencode.ai/zen/go/v1`）。

推广/引导购买链接（用户指定）：`https://opencode.ai/go?ref=YZTBRADXNY`

用户额外要求：在协议选择处说明——**选择协议前要查看所选模型需要的协议**
（OpenAI 兼容 / Chat Completions / OpenAI Responses / Anthropic），选错会导致连接失败。

## 改动清单

| # | 文件 | 改动 |
|---|---|---|
| 1 | `packages/frontend/src/data/llm-presets.ts` | 删 xunfei/huoli 预设 + PROVIDER_NAME_KEYS 对应项；新增 opencode-go 预设 |
| 2 | `packages/frontend/src/i18n/{zh-CN,zh-TW,en-US}.json` | 删 `llmPresets.xunfei/huoli`；增 `llmPresets.opencode-go`；增 `settings.protocolHint` |
| 3 | `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` | 协议下拉框下方加 protocolHint 提示行 |
| 4 | `packages/backend/src/services/llm/llm.ts` | PROVIDER_PRESETS 删 xunfei/huolilink，增 opencode-go（openai + openai-responses 两变体）|
| 5 | 手册 quick-start.html ×3 语言 | 示例表从讯飞改为 OpenCode Go；服务商列表删火狸/讯飞、增 OpenCode Go（referral 链接）|
| 6 | 手册 settings-guide.html ×3 语言 | 协议字段说明补全四种协议 + 「查服务商文档」提示；其他服务商列表同上；增 OpenCode Go 配置示例框 |
| 7 | `packages/backend/src/agents/manual-index-data.ts` | API Key 获取索引行同步更新 |
| 8 | `scripts/audit-packaged-app.mjs` | PRESET_PROVIDER_DOMAINS：删 xf-yun/huolilink 域名，增 opencode.ai |
| 9 | `packages/frontend/src/data/llm-presets.test.ts` | 新增断言：opencode-go 存在且带 referral 链接；huoli/xunfei 不存在 |

## 关键决策

- **PROVIDER_NAME_KEYS 直接删旧条目**：该表仅被自身测试消费，无运行时使用方；
  旧 provider 字符串仍是合法自由字符串，老用户已存配置不受影响。
- **保留 llm-retry.ts 的 XUNFEI_PROVIDERS 重试逻辑**：行为层兼容代码，删除会连带改
  llm-retry.test.ts 大量用例且对存量配置有行为影响 → 超出本次范围。
- **不动测试基建 fallback**（run-case.ts 默认 huolilink）：仅无 test-config 时兜底，
  dev 环境已有 opencode-go 配置，属测试基建独立事项。
- **新预设参数**：protocol=openai（与 dev 实测一致）、model=ox-alpha-free（限时免费）、
  base_url=https://opencode.ai/zen/go/v1、max_tokens=30000（≥4096 推理模型红线）。

## 验证步骤

1. `npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend && npm run build -w @knowledge-world/frontend`
2. `node scripts/test.mjs frontend`（llm-presets.test.ts + SettingsPanel 相关）
3. `node scripts/test.mjs smoke` 全绿
4. 隔离子 agent TDD Code Review
