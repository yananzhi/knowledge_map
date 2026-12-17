# B4 正交场景设计：旧开关退役（仅长程，零重录）

> 日期：2026-09-08 ｜ 范围：B4（生产 LLM  autonomously 决定；`batch_mode` 退为隐藏 fallback；`guided_learning` 纹丝不动）
> 改动：`routes/chat-send-routes.ts`（+skillBatch:true + 注释）、`test-cases/_runner/run-case.ts`
> （RunCaseOptions.skillBatch + 3 处透传 + hash 函数 flag）、`SettingsPanel.tsx`（藏 toggle）、
> `SettingsPanel.batch-mode.test.tsx`（改断言缺席）、shared config schema（deprecated 注释，不改字段）

## 设计决策（冻结）

1. 路由 `skillBatch: true` 常开（LLM 决定）；`batchMode=true` 仍早返旧分支（隐藏 fallback，B3b D6 已证互斥）。
   replay-routes 不动（回放保真）。
2. runner 加 opt-in `skillBatch`（默认关）：现有 58 录制 hash 零影响，无需重录；新 Skill 用例按需开。
   `computeCurrentPromptHash` 加 flag：开时工具集含 activate_skill（与运行时一致），关时与现状字节一致。
3. `batch_mode` 字段保留（不断字段、不迁移）：全量替换写必须继续带它（SettingsPanel 既有逻辑），UI 只藏 toggle。
   i18n 字符串保留（单复数/测试引用不断）。
4. 已知缺口（不做，记 Phase 5）：Skill 路径无 `batch_*` SSE 推送（run2 未接 onProgress→SSE 桥），
   进度面板仅旧分支可用；LLM 侧经 query_batch 轮询不受影响。

## 正交维度

| # | 维度 | 取值 | 说明 |
|---|---|---|---|
| D1 | 路由 | skillBatch 常开位 / batchMode=true 仍旧分支 | 接线轴 |
| D2 | runner | 缺省关 hash 不变（对拍既有录制 hash）/ 开 hash 变且与运行时一致 | 零重录轴 |
| D3 | UI | toggle 缺席 / guided 开关完好 / 全量写仍带 batch_mode 字段 | 退役轴 |
| D4 | schema | batch_mode 字段在，注释 deprecated | 契约轴 |
| D5 | 旧路径 | smoke 全绿（batchMode 用例 + 58 录制回放） | 回归轴 |
