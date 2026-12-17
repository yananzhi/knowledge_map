# Step A-Final — Flaky Cleanup Acceptance

- 时间：2026-08-27
- 分支：refactor/smoke-tests

## 验收标准

- backend 全量 ×N 轮 @ 高并发 0 失败
- frontend 全量 ×N 轮 @ 低并发 0 失败

## Backend 验收

| Round | Concurrency | Result | Duration |
|---|---|---|---|
| 1 | 4 | PASS | 396.3s |
| 2 | 4 | PASS | 385.7s |
| 3 | 4 | PASS | 386.0s |
| 4 | 4 | PASS | 386.1s |
| 5 | 4 | PASS | 386.6s |

**5 轮全 PASS，0 失败。**

## Frontend 验收

| Round | Concurrency | Result | Duration |
|---|---|---|---|
| 1 | 2 | PASS | 42.6s |
| 2 | 2 | PASS | 42.4s |
| 3 | 2 | PASS | 42.2s |
| 4 | 2 | PASS | 43.8s |
| 5 | 2 | PASS | 43.5s |

**5 轮全 PASS，0 失败。**

## 修复汇总

| 文件 | 修复类型 |
|---|---|
| `packages/backend/src/agents/test-context.ts` | globalThis 计数器（跨模块唯一） |
| `packages/backend/src/services/chat-service.ts` | session ID 追加计数器后缀 |
| `packages/backend/src/agents/orchestrator/orchestrator-concurrency.test.ts` | 并发测试断言改为顺序无关 |
| `packages/frontend/src/components/ChatPanel/ChatPanel.sync.test.tsx` | fake timer 小步进 + 微任务刷新 |

## 结论

Phase A（flaky 清洗）验收通过。进入 Phase B（smoke 提速）。
