# 正交场景设计：统一 LLM 错误容忍模块

> dev-with-tdd-review Step 2 产物。日期 2026-07-31。
> 关联计划：`.claude_proxy/plans/llm-retry-and-planner-bug.md` 子任务 D

## 任务

扩展 `createRetryingFetch`（llm-retry.ts）从"讯飞 10310 专用"到"通用 429/5xx/网络重试 + 讯飞专用保留"，配置从环境变量提升到 guard.config.ini。

## 正交维度

| 轴 | 取值 |
|---|---|
| F1 错误类型 | 429(读Retry-After) / 503 / 502 / 504 / 网络瞬断(fetch reject) / 401 / 403 / 400 / 2xx成功 / 讯飞10310(200+body) |
| F2 provider | 讯飞 / deepseek / openai / anthropic / 任意（通用重试不限定 provider）|
| F3 配置 | maxAttempts(默认3) / backoffMs(默认1000) / backoffMaxMs(默认16000) / maxAttempts=0不重试 |
| F4 Retry-After | 429 带 Retry-After header（按它退避）/ 429 不带（指数退避）/ 非429 不读 |
| F5 abort | 退避期间 abort 取消重试 / 请求中 abort |
| F6 讯飞专用 | 10310 仍重试（HTTP 200+body 形态，通用重试看 status 抓不到）|
| F7 配置来源 | guard.config.ini 读取 / 环境变量 fallback / opts 参数显式传 |

## 独立路径（每路径≥1 用例）

1. **F1×F2 通用429重试**：非讯飞 provider（deepseek）429 → 重试到成功（现有测试"非讯飞不重试"要翻转）
2. **F1 503重试**：任意 provider 503（非讯飞、非10310）→ 重试
3. **F1 401不重试**：authorization failed → 不重试直接透传（本次 bug 的触发错误，不可重试）
4. **F1 403不重试**：forbidden → 不重试
5. **F1 400不重试**：bad request → 不重试
6. **F1×F4 Retry-After**：429 + Retry-After: 5 → 按 5s 退避（不是指数）
7. **F1 网络瞬断**：fetch reject（网络错误）→ 重试
8. **F3 maxAttempts=0**：不重试，直接透传
9. **F5 abort**：退避期间 abort → AbortError，停止重试
10. **F6 讯飞10310仍生效**：讯飞 200+body 10310 → 重试（通用重试看 status=200 抓不到，靠专用逻辑）
11. **F7 配置从guard.config.ini读**：guardConfig.agentFlow.llmRetryMaxAttempts 传给 createRetryingFetch
12. **F1 2xx成功不重试**：200 SSE → 不重试，body 不被消费（流式保留）

## 高风险边界

- **可重试 vs 不可重试分界**：429/502/503/504/网络 = 可重试；401/403/400/4xx其他 = 不可重试
- **Retry-After 优先**：429 带 Retry-After 时按它退避，覆盖指数退避
- **讯飞专用保留**：200+body 10310 形态通用重试抓不到（status=200），专用逻辑必须保留
- **预算耗尽透传**：重试 maxAttempts 次仍失败 → 透传最后响应，不吞错
- **SSE body 不消费**：成功响应（text/event-stream）重试层不能读 body
- **abort 响应**：退避 sleep 期间 abort 立即 reject

## Step 5 隔离子 agent Code Review 结论（3 真 bug + 4 非bug 转回归 + 2 还需关注）

### 真 bug 已修（3）
1. **AbortError 被当网络错误重试**（llm-retry.ts:144-156）：catch 分支加 `if (err.name==="AbortError") throw err` 短路。回归用例"AbortError 立即 re-throw 不重试"。
2. **fetch 层 + AI SDK maxRetries 叠加请求放大**（llm.ts/guard.config.ini）：guard.config.ini 默认 maxAttempts 从 3 调回 5（恢复原讯飞预算，fetch 层够覆盖连续 503，减少 AI SDK maxRetries=2 兜底叠加）。AI SDK 的 maxRetries 在 streamText 层（非 provider 工厂），8 处调用点分散，彻底消除需各加 maxRetries:0——记为已知限制（持续 503 才放大，非常态）。
3. **端到端测试语义错误**（llm-retry.test.ts:211-248）：maxAttempts=3 时"fetch 层重试到第 4 次成功"靠 AI SDK 兜底；maxAttempts=5 后注释真正成立。

### 非 bug 转回归（4）
- retryAfterMs 边界（空/负/Infinity/date）、fetch reject 持续、header.get null、last=null 透传——全验证安全。

### 还需关注（2，非阻塞）
1. **连通性测试也重试**：routes/config.ts test-llm 用 createModel，503 会重试 5 次+AI SDK 才返回失败，测试连接希望快速反馈。后续可考虑此处减 maxAttempts。
2. **循环依赖**：已确认 guard-config.ts 不 import llm.ts，无循环。

### 验证
- llm-retry.test.ts：19 用例全绿（讯飞专用 7 + 端到端 1 + 通用重试 11 含 AbortError 回归）
- guard-config.test.ts：10/10
- backend 编译通过
