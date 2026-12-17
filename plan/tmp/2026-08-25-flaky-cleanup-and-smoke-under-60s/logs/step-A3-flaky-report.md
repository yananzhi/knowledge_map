# Step A3 — Flaky Detection Report

- 时间：2026-08-27
- 分支：refactor/smoke-tests
- 检测环境：Linux x86_64, Node v20.19.1, 4 CPU cores

## 检测参数

| Suite | Rounds | Concurrency | 单轮耗时 |
|---|---|---|---|
| backend | 10 | 4 (--test-concurrency) | ~386s |
| frontend | 10 | 2 (--poolOptions.forks) | ~43s |

## 初检结果（10 轮）

### Backend

| Round | Result | Failed Files |
|---|---|---|
| 1 | PASS | — |
| 2 | PASS | — |
| 3 | **FAIL** | `src/agents/agent-flow.test.ts`, `src/services/chat-service-session-isolation.test.ts` |
| 4 | PASS | — |
| 5 | PASS | — |
| 6 | PASS | — |
| 7 | PASS | — |
| 8 | PASS | — |
| 9 | PASS | — |
| 10 | **FAIL** | `src/agents/agent-flow.test.ts`, `src/services/chat-service-session-isolation.test.ts` |

**根因分析**：`createTestDir()` 使用模块级计数器 `testDirCounter`，在 `node --test` 同进程加载多个测试文件时，每个模块重新从 0 计数，导致不同测试文件生成相同的 `data-test-agent-flow-{pid}-{n}` 目录。并发 4 时两个文件的测试数据互相污染。

### Frontend

| Round | Result | Failed Files |
|---|---|---|
| 1-7 | PASS | — |
| 8 | **FAIL** | `src/components/ChatPanel/ChatPanel.sync.test.tsx` |
| 9-10 | PASS | — |

**根因分析**：`ChatPanel.sync.test.tsx` 的 "re-pulls the active session when chat revision changes" 测试使用 fake timers，但 `vi.advanceTimersByTimeAsync(3000)` 无法可靠地刷新 poll → fetch → onStale → alignWithServer → fetch → setState 的完整异步链。在 2 forks 并发时事件循环被另一个测试文件占用，导致 waitFor 超时。

## 修复

详见 `logs/step-A4-fixes.md`。

## 修复后验证

- Backend: 3 轮 @ concurrency=4 → 全 PASS（~386s/轮）
- Frontend: 5 轮 @ 2 forks → 全 PASS（~43s/轮）
