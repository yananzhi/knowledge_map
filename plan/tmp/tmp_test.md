# 测试决策项 — 2026-07-04

## 背景
旬飞要求：火狸（huolilink）GLM-5.1 已失效，把 real LLM 测试配置换成讯飞星火 astron-code-latest；晚上跑全部测试，跑不过的修复，需要决策的写本文件。

## 配置变更（已完成）
- `packages/backend/src/test-cases/test-config.json`：`real_llm` 从 `"env_default"`（读 .env 的 huolilink GLM-5.1）改为内联讯飞配置
- 映射：protocol=anthropic, provider=xunfei, model=astron-code-latest, base_url=`https://maas-coding-api.cn-huabei-1.xf-yun.com/anthropic`, api_key=冒号 token
- `createModel` 在 anthropic 协议下自动追加 `/v1` → `.../anthropic/v1/messages`，与 `PROVIDER_PRESETS.xunfei` 一致
- 验证：连通性测试 PASS（say hi，14.6s，finishReason=stop）；02-create-fraction-node force-real 跑通（完整 agent flow + guidance，7.5 分钟）

## 已修复的 smoke 失败（不需要决策）

### 1. backend cross-func git 操作超时
- 文件：`cross-func-r1-r3-r4-real-env-no-crash.test.ts`、`cross-func-r5-real-env-edit-mode-abort.test.ts`
- 根因：`GitStateService.restoreSnapshot` 对 ~680 文件逐个 `git.show([commit:file])`，每次 spawn 一个 git 进程。Windows spawn 开销大，~170s，超过测试 120s 超时。（Linux CI 快，所以 b2e78f6 标记 [test-all:passed] 但 Windows 本地 timeout）
- 修复（治标）：git 操作超时 120000 → 300000
- 状态：✅ 验证通过。r1-r3-r4（R3 revertToCommit 150s）+ r5（回退 143s/149s）全过，均 <300s。EBUSY 是之前 120s timeout 残留的文件锁，清理 `data-test/real-env-tmp-*` 后重跑即过

### 2. frontend login 测试超时
- 文件：`DeploymentModeContext.test.tsx` + 新增 `vitest-setup.ts` + `vitest.config.ts`
- 根因 A：jsdom 不实现 `Element.scrollIntoView`，ChatPanel.tsx:458 调用抛 TypeError，触发 ErrorBoundary
- 根因 B：vitest 并发跑 38 个测试文件时 CPU 争抢，login 测试渲染整个 App（Layout+KnowledgeMap+ChatPanel）偏重，单独跑 2s、全量跑 5s+ 超时
- 修复：新增 `vitest-setup.ts` mock `scrollIntoView`（治本，对所有测试有益）+ login 测试 timeout 5s→20s
- 状态：✅ frontend 全量 38 文件 560 测试全过

## 需要旬飞决策

### 决策 1：effortLevel / SMALL_FAST_MODEL 等 Claude Code 字段不支持
你给的配置是 Claude Code settings 格式，含：
- `effortLevel: "xhigh"` — Claude Code 推理强度，ai-sdk `streamText` 无对应参数
- `ANTHROPIC_SMALL_FAST_MODEL: "astron-code-latest"` — Claude Code 小任务用小模型
- `API_TIMEOUT_MS: 600000` — Claude Code 超时
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: 1` — Claude Code 专用

我们测试框架的 `LLMConfig` 只支持 `protocol/provider/model/api_key/base_url`，上述字段已忽略。当前处理：主流程默认启用思考，简单任务（guidance/quiz）已禁用思考（`experimental_thinking: disabled`）。
- 是否需要支持这些字段？如需，要改 `LLMConfig` schema + `createModel` 传参 + agent-flow 简单任务用小模型。

### 决策 2：restoreSnapshot 性能治本
`restoreSnapshot` 逐文件 `git.show` 在 Windows 慢（见已修复 #1）。治标是调超时。
- 治本方案：用 `git checkout <commit> -- .` 一次性恢复（1 次 spawn 替代 680 次），但会改 index，影响 `isDirty` 语义，需充分测试
- 影响：生产环境回退大地图也慢（用户实际使用会卡 170s+）
- 是否现在优化？还是保留治标（300s 超时）？

### 决策 3：real 全量测试时长（已跑完，43 分钟，无需决策）
- 实际 35 个 case 有录制回放（快），40 个无录制调真实 LLM，总 43 分钟
- 比 02 force-real 单 case 7.5 分钟的线性估算（9 小时）快很多，因为多数 case 有录制
- 可接受，无需决策

### 决策 4：API 超时配置
讯飞响应偏慢。`API_TIMEOUT_MS: 600000`（10min）未支持。agent-flow 长流程可能接近超时。
- 是否需要在 `LLMConfig` 加超时字段并接入 streamText 的 abortSignal/timeout？

## real 全量测试进度（已启动）
- 命令：`node scripts/test.mjs all`（smoke + real mixed-cache-test）
- 启动方式：nohup 后台（PID 8612），跨 session 持久
- 日志：`data/logs/test-all.log`
- 预期时长：~5-7 小时（实际有 35 个录制，回放快；40 个无录制调真实 LLM ~7.5min 各）
- 检查进度：`tail -80 data/logs/test-all.log`
- 流程：smoke 先跑（~15min，含 cross-func 300s 超时）→ real（~9h）
- 跑完后补充失败用例与修复情况到本文件

### 当前进度（截至 18:28）
- smoke 完成（分块验证全过：shared/backend/frontend/electron）
- real 全量跑完（43 分钟）：02-83 除 72 外全过，零失败
- 72 失败根因：`case.json` JSON 语法错误（3bdeeea 提交的 postMessage `"*"` 没转义，导致 HTML 字符串提前结束）。已修复（转义 2 处未转义引号），单独跑 72 通过（155s，真实 LLM）
- **real 全量逻辑全绿**（72 修复后）
- 完整 smoke 全绿确认（shared/backend/frontend/electron PASS，575s）
- **所有测试全绿** ✅

### 如何检查 real 结果（明早自查）
- 进度：`grep -E "^✔ [0-9]+.*\(real\)|^✖ [0-9]+" data/logs/test-all.log | tail -20`
- 失败：`grep -E "^  ✖ |^✖ |FAIL " data/logs/test-all.log | grep -viE "mock|FALLBACK|malformed|invalid_tool|tool_error|guardUpdate|JSON parsing"`
- 汇总：`tail -40 data/logs/test-all.log`（进程结束后有 test.mjs 汇总表）
- 进程是否存活：`tasklist | grep -ic node`（>0 表示还在跑）

### 已知风险（real 全量可能失败的点）
1. **硬编码 node_id 断言**：有录制的 35 个 case 回放（不调 LLM，不受模型影响）。40 个无录制 case 调真实 LLM，可能遇到硬编码 node_id 断言不匹配（新模型生成不同 id）。
2. **新模型行为差异**：astron-code-latest 工具调用序列、HTML 生成可能与 GLM-5.1 不同，导致模糊断言失败。
3. **超时**：讯飞响应慢（14s/次），长流程 case 可能接近超时。
4. **mixed-cache-test 写录制**：pass 的 case 会写 recorded-responses.json（gitignore），fail 的不写。下次跑可回放。
