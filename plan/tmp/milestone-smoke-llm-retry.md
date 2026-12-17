# Milestone smoke 证据 — 统一 LLM 错误容忍模块 + planner-turn 吞异常 bug 修复

> dev-with-tdd-review Step 7 存档。日期 2026-07-31。
> 计划：`.claude_proxy/plans/llm-retry-and-planner-bug.md`
> 正交设计 + Step 5 review 结论：`plan/tmp/2026-07-31-llm-retry-module.md`

## 执行时间
- smoke：484.7s（Node v20.19.1）
- 基线（Step 1）：474.9s 全绿（含调试 agent 的 planner-turn/orchestrator 修复）

## per-suite 结果
```
shared                 PASS       948ms
backend                PASS       395.0s
frontend               PASS       87.8s
electron               PASS       867ms
audit                  PASS       69ms
TOTAL                  PASS       484.7s
```

## 本次改动两块

### 子任务 C：planner-turn 吞异常 + orchestrator 失败处理（调试子 agent TDD 修复）
- **Bug 1**（planner-turn.ts:180-198）：catch 块改 re-throw（原吞异常返回伪正常结果致批次卡死 planning）
- **Bug 2**（orchestrator.ts:446）：`!dispatchTriggered && !isResume` 抛错
- **延伸**（orchestrator.ts:559 catch）：补 `root.status="failed"` + return `failedBatch?.tasks ?? {}`
- 测试：planner-turn.test.ts +3 例（auth/429/review 失败 re-throw）、orchestrator.test.ts +2 例（planner 失败→batch failed、空规划→batch failed）

### 子任务 D：统一 LLM 错误容忍模块
- **llm-retry.ts**：扩展从"讯飞 10310 专用"到"通用 429/5xx/网络 + 讯飞专用"。新增 isRetryableGenericStatus（429/502/503/504）+ retryAfterMs（读 Retry-After header）+ fetch reject 重试 + AbortError 短路 + maxAttempts=0 透传
- **guard-config.ts + guard.config.ini**：`[agent_flow]` 段加 llm_retry_max_attempts(5)/llm_retry_backoff_ms(1000)/llm_retry_backoff_max_ms(16000)
- **llm.ts**：createModel 两处 createRetryingFetch 调用从 guardConfig 读重试参数传入
- 测试：llm-retry.test.ts 19 用例（讯飞专用 7 + 端到端 1 + 通用重试 11 含 AbortError 回归）

## Step 5 隔离子 agent Code Review（3 真 bug 已修 + 4 非bug 转回归 + 2 还需关注）

### 真 bug 已修
1. **AbortError 被当网络错误重试**：catch 加 AbortError 短路 re-throw + 回归用例
2. **fetch 层 + AI SDK maxRetries 叠加请求放大**：guard.config.ini 默认 maxAttempts 调回 5（恢复原讯飞预算，fetch 层够覆盖连续 503）
3. **端到端测试语义错误**：maxAttempts=5 后"fetch 层重试到第 4 次成功"注释真正成立

### 非 bug 转回归（4）
- retryAfterMs 边界、fetch reject 持续、header.get null、last=null 透传——全验证安全

### 还需关注（2，非阻塞）
1. 连通性测试（routes/config.ts test-llm）也重试，后续可考虑此处减 maxAttempts
2. AI SDK maxRetries=2 在 streamText 层（非 provider 工厂），彻底消除请求放大需 8 处 streamText 各加 maxRetries:0——记为已知限制（持续 503 才放大，非常态，maxAttempts=5 已大幅缓解）

## 改动文件清单

子任务 C（调试 agent）：
- packages/backend/src/agents/orchestrator/planner-turn.ts（re-throw）
- packages/backend/src/agents/orchestrator/orchestrator.ts（dispatchTriggered=false 抛错 + catch 补 root.status=failed）
- packages/backend/src/agents/orchestrator/planner-turn.test.ts（+3 例）
- packages/backend/src/agents/orchestrator/orchestrator.test.ts（+2 例）

子任务 D：
- packages/backend/src/services/llm/llm-retry.ts（通用重试 + AbortError 短路）
- packages/backend/src/agents/guard-config.ts（+3 字段）
- packages/backend/guard.config.ini（+3 配置项）
- packages/backend/src/services/llm/llm.ts（createModel 传重试参数）
- packages/backend/src/services/llm-retry.test.ts（+11 通用重试用例 + 翻转 2 旧用例 + AbortError 回归）

## 历史批次清理（可选，非代码）
batch-32510 / batch-81214 / batch-28042 三个没收敛的批次，手动改 `data/default/tasks/*.json` 的 status 为 "failed" 或删除文件。子任务 C 修复后新批次不再卡死。
