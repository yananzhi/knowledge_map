# 重构记录

## 本轮（2026-12-25 第 1 轮）

**未做重构。** 本轮只做两处已确认 bug 的 TDD 修复（C-001、C-002），不满足“代码确实难维护且已有测试覆盖”的重构触发条件；不做纯风格改动。因此“重构后必须 smoke+pre-commit 全绿”的门禁条件在本轮未触发；两处 bug 修复仍按要求跑了构建与门禁，结果如下。

### 修复 C-001（local commit `d130abae`）

- 改动：`packages/backend/src/services/chat-service.ts`（`storeCompactionCheckpoint` 去掉对已失效 `expectedPrevious` 的拦截）+ `packages/backend/src/services/chat-service.test.ts`（回归测试）。
- 定向测试：`node --import tsx --test src/services/chat-service.test.ts src/services/chat-compaction.test.ts src/routes/chat-session-routes.test.ts`
  - 红：`data/logs/review/2026-12-25-compact-stale-red.log`（chat-service.test.ts 48 pass / 1 fail；`expected: true, actual: false`）
  - 绿：`data/logs/review/2026-12-25-compact-stale-green.log`（65/65 pass）
- 编译：`npm run build -w @knowledge-world/backend` exit 0 → `data/logs/review/2026-12-25-backend-build.log`
- 完整 smoke：**PASS（62.9s）** → `data/logs/review/2026-12-25-smoke-compact-fix.log`
  - shared PASS / backend:manifest PASS / frontend:manifest PASS / electron PASS / audit PASS / scripts PASS
- 完整 pre-commit：**FAIL（315.6s）** → `data/logs/review/2026-12-25-precommit-compact-fix.log`
  - shared PASS（1.5s）、frontend:precommit PASS（79.6s）、electron PASS、audit PASS、scripts PASS
  - backend:precommit FAIL（229.1s）：失败均与本轮改动无关（详见下）
  - `# tests 1569 # fail 3`（self-check-tool）、`# tests 1344 # fail 10`（map-tools-quiz-contract）、Debug Routes — process 1 项失败。

#### pre-commit 的 3 个失败来源（均为既有问题/环境，不是 C-001 引起）

1. `packages/backend/src/agents/sub-agent/self-check-tool.test.ts` — 3 failures：`vendor/ms-playwright` 不存在（Playwright 运行时缺失），自检工具按 fail-closed 输出“未执行”。单独运行同样失败：`data/logs/review/2026-12-25-individual-self-check.log`（3 pass / 3 fail）。属工作树环境缺少浏览器运行时；本轮不安装依赖。
2. `packages/backend/src/routes/debug-routes.test.ts` — `process info exposes browser availability (visual-review precondition)`：测试把合法 reason 写死为 `["playwright-missing","browser-launch-failed"]`，但实现合法联合是 `playwright-missing | browser-runtime-missing | browser-launch-failed`（`browser-availability.ts:31-34`），在运行时缺失环境返回 `browser-runtime-missing` 即失败。`git blame` 显示该断言来自初始导入 `966150f5`，不在本次 41 提交范围内；属**测试过期**，登记为 C-007，未在本轮修改。
3. `packages/backend/src/agents/tools/map-tools-quiz-contract.test.ts` — 9 failures：`beforeEach` 的 `initUser` 抛 `MAP_ISOLATED`，根因是上一测试触发的 `ensureUserInitialized` 事务在 staging payload 上遇到 `ENOENT`（测试清理目录与后台异步 profile/reconcile 事务竞态）。单独运行该文件同样 9/18 失败：`data/logs/review/2026-12-25-individual-quiz-contract.log`。与本轮 C-001/C-002 改动无调用关系；登记为 C-006，待下轮/协调者决定是否深入（可能涉及 `afterEach` 删除与后台任务的测试隔离）。
4. `git blame` 显示 `debug-routes` 断言与 `quiz-contract` 场景都来自初始导入或更早；C-001 只改 `ChatService.storeCompactionCheckpoint`，不会被这些文件引用到。

### 修复 C-002（local commit `b07a6491`）

- 改动：
  - `packages/frontend/src/components/ChatPanel/ChatPanel.tsx`：`addSelectionToInput` 达到 `SELECTION_CONTEXTS_MAX`（20）时拒绝并提示；`handleSendWithMessage` 合并 pending + “发送到会话”后再次校验，超限拒绝并提示（保留卡片）。
  - `packages/frontend/src/i18n/{zh-CN,zh-TW,en-US}.json`：新增 `selection.cardLimitReached`（三语一致）。
  - `packages/frontend/src/components/ChatPanel/ChatPanel.selection-context.test.tsx`：新增回归测试 `caps pending quote cards at SELECTION_CONTEXTS_MAX and refuses combined sends above the cap`。
  - `packages/frontend/src/i18n/i18n-selection-keys.test.ts`：KEYS 列表补新键。
- 定向测试：`npx vitest run src/components/ChatPanel/ChatPanel.selection-context.test.tsx src/i18n/i18n-selection-keys.test.ts`
  - 红：`data/logs/review/2026-12-25-selection-cap-red.log`（21 cards，预期 20；1 failed / 7 passed）
  - 绿：`data/logs/review/2026-12-25-selection-cap-green.log`（2 files，12/12 pass）
- 编译：`npm run build -w @knowledge-world/frontend` exit 0 → `data/logs/review/2026-12-25-frontend-build-selection-cap.log`
- 完整 smoke：**PASS（36.7s）** → `data/logs/review/2026-12-25-smoke-selection-cap.log`
- 未重跑 pre-commit：C-002 只改前端源码/i18n/前端测试，完整 smoke 已覆盖 frontend:manifest + 其余套件；完整 pre-commit 的失败原因与 C-002 无关（环境/既有问题，见上）。下轮如果环境补齐 `vendor/ms-playwright` 或修复 C-006/C-007，需重跑 pre-commit 复核。

### 门禁结论

- 两处修复各自有红→绿证据，且 C-001 通过 backend 构建、C-002 通过 frontend 构建，两条完整 smoke 均 PASS。
- 完整 `pre-commit` 在本工作树**当前无法全绿**：缺 `vendor/ms-playwright`（环境）+ 两个既有测试问题（C-006/C-007）。这不是本轮改动引入，已在 README 与 candidates 中明确登记；未用管道截断日志，完整输出见上述路径。

## 第 2 轮（2026-12-25，vendor/ms-playwright 就绪）

**仍无重构。** 本轮先清 pre-commit 阻塞（C-007、C-006），调查 C-008，随后 triage/核心复查 `1e147b71`、`1863b7cb`。未做纯风格改动。

### 修复 C-007（local commit `26380764`）

- 改动：`packages/backend/src/routes/debug-routes.test.ts`：reason 白名单改为 `Object.hasOwn(BROWSER_HINTS, reason)`（引用 `browser-availability.ts` 的完整联合），不再漏 `browser-runtime-missing`。
- 验证：`node --import tsx --test src/routes/debug-routes.test.ts` → 27/27 pass → `data/logs/review/2026-12-25-r2-debug-routes.log`。

### 修复 C-006（local commit `91b451ee`）

- 根因：`map-tools-quiz-contract.test.ts` 的 `afterEach` 在 fire-and-forget profile reconcile 完成前删除测试目录；后台 reconcile 的 `readFullMap` 在 compat 模式下发现 `map.json` 缺失会 `ensureUserInitialized` 起事务自动建图，与下一用例清理/初始化竞态 → staging ENOENT → map isolated。单独运行同样 9/18 失败，证明非并发干扰。
- 改动：`packages/backend/src/agents/tools/utils.ts` 跟踪所有 fire-and-forget reconcile promise，新增 `waitForPendingProfileReconciles()`；`map-tools-quiz-contract.test.ts` 的 `afterEach` 先等待再删目录。未改产品语义、未放宽断言、未跳过用例。
- 验证：修复前单独运行 9/18 fail（`2026-12-25-r2-quiz-contract-alone.log`）；修复后 18/18 pass（`2026-12-25-r2-quiz-contract-drain.log`）。

### 第 2 轮门禁

- backend build exit 0 → `data/logs/review/2026-12-25-r2-backend-build.log`
- 完整 smoke **PASS（37.0s）** → `data/logs/review/2026-12-25-r2-smoke.log`（shared/backend:manifest/frontend:manifest/electron/audit/scripts 全 PASS）
- 完整 pre-commit **PASS（293.7s）** → `data/logs/review/2026-12-25-r2-precommit.log`（shared/backend:precommit/frontend:precommit/electron/audit/scripts 全 PASS）
- 备注：两条完整门禁在 C-006/C-007 改动已落盘、尚未分别提交时运行；提交按“一修复一提交”拆分，提交后未改动代码。C-002 的前端改动与 C-001 的后端改动已包含在前一条提交与上轮门禁中。

### C-008（错题本毕业后再次答错）— 仅调查，未改代码

- 探索性测试（临时文件 `wrongbook-aggregation.explore.test.ts`，运行后删除）：预置 `status="cleared"`、`correct_count=3` 的“通分”条目，再聚合一次错误答案 → `wrong_count` 从 3 变 4，`status` 仍为 `cleared`（`data/logs/review/2026-12-25-r2-wrongbook-regraduation.log`，1/1 pass）。
- 结论：当前实现为累计口径；与 `wrongbook-aggregation.ts:104-105` 的“new wrong answer resets progress”注释/赋值以及用户手册“再错回薄弱”矛盾。涉及产品语义，按 lead 指示不猜测修复，方案与文档口径记录在 candidates C-008。

## 第 3 轮（2026-12-25，start tree clean after coordinator commits）

**无独立重构。** 本轮完成两项已确认问题的 TDD 修复（C-009、C-008 清理）并复查 `1863b7cb` / `1e147b71` 核心。C-011 两处死分支为纯代码异味，按“不硬做重构”未改。

### 修复 C-009（local commit `8d457127`）

- 问题：`ChatService.readSession` 的懒回填（legacy message id/status、map_id）在无锁状态下写盘；可控注入测试证明并发 `appendOrUpdateMessage` 追加的消息会被旧快照覆盖丢失。
- 改动：`chat-service.ts` 抽出 `loadSession`（只读解析 + flags）；公开 `readSession` 需回填时在 `withSessionMutationLock` 内重读并写回；5 个已持锁 mutation（storeCompactionCheckpoint / appendOrUpdateMessage / updateSessionTitle / setSessionModel / updateLastLlmRoute）改用 `loadSessionForMutation`，由各自事务持久化，避免重入锁。
- 红：`data/logs/review/2026-12-25-r3-c009-red.log`（chat-service.test.ts 50 tests：49 pass / 1 fail，断言 `a concurrently appended message must survive the lazy backfill`）。
- 绿：`data/logs/review/2026-12-25-r3-c009-green.log`（50/50）。

### C-008 收尾（local commit `fce2f738`；产品已拍板累计口径）

- 改动：`packages/backend/src/agents/wrongbook-aggregation.ts` 删除无效的 `existingEntry.status = "active"` 及 “resets progress” 注释，改为累计口径说明；`packages/backend/src/test-cases/67-wrongbook-aggregation/67-wrongbook-aggregation.test.ts` 新增 `cumulative graduation: a cleared entry stays cleared after a new wrong answer`。
- 定向测试：`67-wrongbook-aggregation.test.ts` 12/12 pass（`data/logs/review/2026-12-25-r3-wrongbook-cumulative.log`）。
- 行为：正常流程不变（已 cleared 条目在新错题后仍 cleared）；仅移除无效重算触发与误导注释。

### C-010 结论（not-bug，无代码改动）

- 临时测试（已移除）用 `planDiskNormalization(..., {upgradeFromV17:true})` 证明：重复边 `left.children=["x","x"]` → blocked `DUPLICATE_EDGE`；多父+陈旧 parent（left/right 含 x，x.parent="ghost"）→ blocked `MULTI_PARENT`。证据：`data/logs/review/2026-12-25-r3-c010-explore.log`。
- 结论：符合“校验通过后提交版本；迁移失败保留旧版本并以兼容模式启动”的设计，不丢数据；单父陈旧 parent 同样被 `PARENT_MISMATCH` 阻断。若非产品要求自动修复旧数据，不算 bug。

### 第 3 轮门禁

- backend build exit 0 → `data/logs/review/2026-12-25-r3-backend-build.log`
- 完整 pre-commit **PASS（278.7s）** → `data/logs/review/2026-12-25-r3-precommit.log`（shared/backend:precommit/frontend:precommit/electron/audit/scripts 全 PASS）
- 完整 smoke **PASS（41.8s）** → `data/logs/review/2026-12-25-r3-smoke.log`（shared/backend:manifest/frontend:manifest/electron/audit/scripts 全 PASS）
- 两条门禁在 C-009 与 C-008 改动同时在树内时运行；之后拆成 `8d457127` / `fce2f738` 两个提交，代码状态未再变化。
- 本轮无重构，故不存在“重构后门禁”单独项；两项修复均通过完整 smoke + pre-commit。
- 备注：`scripts/full.manifest.json` 把 `src/services/chat-service.test.ts` 与 `src/test-cases/67-wrongbook-aggregation/67-wrongbook-aggregation.test.ts` 归为 full-only，因此完整 `pre-commit`（mock − full-only）不会执行这两个文件；本轮新增的两条回归用例已用定向 `node --import tsx --test` 实跑并通过（`2026-12-25-r3-c009-green.log`、`2026-12-25-r3-wrongbook-cumulative.log`），并会在 `full` 套件中执行。若协调者希望它们进入 pre-commit，需要调整 `full.manifest.json`（本轮未改测试清单）。
