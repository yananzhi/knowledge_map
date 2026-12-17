# Milestone smoke 证据 — 长程进度面板下沉 + 设置页长程开关

> dev-with-tdd-review Step 7 存档。日期 2026-07-31。
> 计划：`.claude_proxy/plans/merry-sniffing-wilkes.md`
> 正交设计 + Step 5 review 结论：`plan/tmp/2026-07-31-batch-panel-inline-and-settings-switch.md`

## 执行时间
- smoke：473.0s（Node v20.19.1）
- 基线（Step 1）：482.1s 全绿

## per-suite 结果
```
--------------------------------------------
                       Status     Duration
--------------------------------------------
shared                 PASS       892ms
backend                PASS       390.4s
frontend               PASS       80.8s
electron               PASS       802ms
audit                  PASS       62ms
--------------------------------------------
TOTAL                  PASS       473.0s
--------------------------------------------
```

## frontend vitest 明细（含本次新增 + review 子 agent TDD 用例）
- 48 文件 630 passed / 2 skipped（88s）
- 新增测试文件：
  - `ChatPanel.batch-inline.test.tsx`（7 用例：钉顶渲染 / unmount 恢复 / prop 删除）
  - `ChatPanel.session-clear.test.tsx`（2 用例，review Bug 1 回归：切换会话清钉顶）
  - `SettingsPanel.batch-mode.test.tsx`（8 用例：开关开/关/选中态/旧 config 兼容/重置 bug 修复 × 3）
- 前端全量跑 5 次全绿（review agent 修了 flaky：activeSessionIdRef 竞态）

## Step 5 隔离子 agent Code Review（13 怀疑点）

### 真 bug 已修（2）
1. **切换会话后 batchProgress 钉顶残留**：loadSession/handleNewSession/handleDeleteSession 三处漏清 batchProgress/batchProgressRef → 补清。回归测试 session-clear.test.tsx。
2. **activeSessionIdRef 同步竞态导致 batch 事件偶发丢弃**：useEffect 同步 ref 有时序窗口，onBatchProgress 的 isStillStreamingSession() 偶发返回 false 丢事件。修复：所有 setActiveSessionId 点同步 activeSessionIdRef.current。这是改动前就存在的 flaky，本次下沉放大影响，一并修。

### 非 bug 转回归用例（2）
- 旧 config 完全无 content_gen 字段 → `?.` + `??` 兜底正确（加回归用例）。
- handleSetBatchMode 快速连点闭包陈旧 → 用参数 mode 非 state，不受影响（验证未留用例，价值低）。

### 文档漂移已修（1）
- BatchProgressPanel.tsx 顶部注释更新（原"Layout 持有"已不成立）。

### 还需关注（不修，已知限制）
- 批次进行中 desktop/mobile 切换 remount 丢钉顶进度（SSE 期间断连，polling 不重建 batch state）。总结消息已落 session。详见 memory batch-remount-progress-loss.md。

## 改动文件清单

修改（12）：
- packages/frontend/src/components/ChatPanel/ChatPanel.tsx（下沉 + Bug1/Bug2 修复）
- packages/frontend/src/components/BatchProgressPanel/BatchProgressPanel.tsx（注释修正）
- packages/frontend/src/components/Layout/types.ts（删 batchProgress 字段）
- packages/frontend/src/components/Layout/useLayoutState.ts（删 batchProgress state）
- packages/frontend/src/components/Layout/DesktopLayout.tsx（删挂载 + prop）
- packages/frontend/src/components/Layout/MobileLayout.tsx（删挂载 + prop）
- packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx（batchMode 开关 + 补传字段）
- packages/frontend/src/services/api/config.ts（apiUpdateContentGen 加 batch_mode?/self_check_mode?）
- packages/frontend/src/i18n/zh-CN.json（batchMode key）
- packages/frontend/src/i18n/zh-TW.json（batchMode key）
- packages/frontend/src/i18n/en-US.json（batchMode key）

新增测试（3）：
- packages/frontend/src/components/ChatPanel/ChatPanel.batch-inline.test.tsx
- packages/frontend/src/components/ChatPanel/ChatPanel.session-clear.test.tsx
- packages/frontend/src/components/SettingsPanel/SettingsPanel.batch-mode.test.tsx

后端零改动（batch_mode schema 已就绪，resolveBatchMode 已在读）。

## e2e 额外阶段
UI 可见变化，按计划跑 `node scripts/test.mjs e2e`。结果：
- **batch-progress.spec.ts（本任务直接相关）通过** ✅ — 选择器 `[data-testid="batch-progress-panel"]` 不依赖布局位置，面板从地图上方挪到 ChatPanel 内部 testid 不变，断言全部命中。
- 另有 6 个 e2e 失败（focus-node-expand-btn / insert-node-flows / insert-node-rename ×3 / mobile-guidance-word），**经干净 dev 基线对比确认是基线就存在的失败**（stash 本任务改动后跑这 4 个 spec 仍 FAIL），与本任务无关。这些依赖 KnowledgeMap 的 insert/双击/guidance-icon，本任务未触碰。commit `1254e6b` 历史也显示 e2e 有已知 flaky。
- 结论：本任务 e2e 验证通过（相关 spec 全绿，失败项为基线既有）。
