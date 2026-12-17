# STATE — 断点续作指针

> 新会话恢复方法：读 `PLAN.md` 总览 → 读本文件定位断点 → 读最近 1~2 份 log。
> 本文件每步结束必须更新。

## 当前状态

- **阶段**：任务完成 ✅
- **已完成步骤**：S0.1 ~ S0.3、A1 ~ A-Final、B1 ~ B6
- **下一步**：无（任务已完成，等待合并到 dev）

## 任务摘要

### Phase A: Flaky 清洗
- 检测：backend 10 轮 @ 4 并发，frontend 10 轮 @ 2 forks
- 发现并修复 5 个 flaky 测试：
  1. `test-context.ts` — `createTestDir()` 模块级计数器在 `node --test` 多文件同进程时重置，改用 `globalThis`
  2. `chat-service.ts` — `generateSessionId()` 毫秒精度同毫秒碰撞，追加进程级计数器
  3. `orchestrator-concurrency.test.ts` — T8 断言假设 task-i 必拿 response-i（并发下非确定性），改为验证 5 个 report 互不相同
  4. `ChatPanel.sync.test.tsx` — fake timer + waitFor 在 2 forks 下不可靠，改为小步进推进 + 微任务刷新
  5. `chat.ts` (shared) — `generateMessageId()` 毫秒精度在快速追加 100 条消息时碰撞，追加计数器
- 验收：backend 5 轮 @ 4 并发全 PASS，frontend 5 轮 @ 2 forks 全 PASS

### Phase B: Smoke 提速至 60s 内
- 串行计时：232 个测试文件 × 3 轮，输出 `artifacts/timing.csv`
- 贪心装箱：阈值 1500ms，backend 134 文件 + frontend 27 文件入 Smoke 圈
- Runner 改造：
  - `run-tests.ts` 新增 `--scope manifest` / `--scope mock-slow`，含防假绿三规则
  - `test.mjs` 新增 `smoke` / `smoke-slow` / `pre-commit` / `backend:manifest` / `frontend:manifest` 等 target
- 文档同步：`CLAUDE.md` 更新三套件关系和命令表
- 验收：smoke 5 连发 wall time ∈ [49.9, 50.7]s，全 PASS；合集恒等式验证通过；mutation 测试通过

## 关键数据

| 指标 | 值 |
|---|---|
| Smoke wall time | ~50s（原 ~90s，提速 44%） |
| Backend Smoke 文件数 | 134 / 165 |
| Frontend Smoke 文件数 | 27 / 67 |
| 并发数 | 2（backend `--test-concurrency=2`，frontend `--poolOptions.forks=2`） |
| Pre-Commit = Smoke ∪ Smoke Slow | 全量 232 个 mock 测试文件 |

## 基准环境参数

| 参数 | 值 |
|---|---|
| Node 版本 | v20.19.1 ✓ |
| npm 版本 | 10.8.2 |
| OS | Ubuntu 22.04.5 LTS (Linux 6.6.95+bck2-generic x86_64) |
| CPU 核数 | 4（`os.availableParallelism()`） |
| 起始 commit | f23ee514b0755d45a0a9aa0f7d77a93329d874d6 |
| 工作分支 | refactor/smoke-tests |

## 交付物清单

- `scripts/flaky-detect.mjs` — flaky 检测脚本
- `scripts/measure-test-times.mjs` — 串行计时脚本
- `scripts/smoke.manifest.json` — Smoke 圈清单
- `scripts/test.mjs` — 改造后的统一测试 runner
- `packages/backend/scripts/run-tests.ts` — 新增 manifest/mock-slow scope
- `packages/backend/src/agents/test-context.ts` — globalThis 计数器修复
- `packages/backend/src/services/chat-service.ts` — session ID 计数器
- `packages/shared/src/schemas/chat.ts` — message ID 计数器
- `packages/backend/src/agents/orchestrator/orchestrator-concurrency.test.ts` — 并发断言修复
- `packages/frontend/src/components/ChatPanel/ChatPanel.sync.test.tsx` — fake timer 修复
- `CLAUDE.md` — 三套件文档同步
- `plan/tmp/2026-08-25-flaky-cleanup-and-smoke-under-60s/logs/` — 全部步骤日志
- `plan/tmp/2026-08-25-flaky-cleanup-and-smoke-under-60s/artifacts/` — 检测数据、计时 CSV、manifest
