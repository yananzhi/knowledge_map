# 长程任务 Skill 化·纵切计划（独立可验证）

> 日期：2026-09-08 ｜ 原则：每一切片独立可验证、可回滚；引导式保持开关不动；旧 `batch_mode` 全程双轨，最后才退役
> 前置证据：P0（两级循环）/ P1（Job 剥离 + 竞态根因）/ 选路 4/4，见同目录实验报告

## B0 通用地基（不碰业务行为）

- 做：`agents/runtime/` 骨架（两级循环：run 之间换 tools + 拼 system + 续历史）+ `agents/skills/` loader（读 manifest）+ `activate_skill` 工具（仅注册、可调、无实际 Skill 工具）。
- 验：现有 mock 全绿 + 新增 loader 单测（manifest 加载/缺失容错）+ `activate_skill` mock 调用断言。行为零变化。
- 回滚：删新增目录即回（未接线）。

## B1 start/query Job 化（P1 原型转正）

- 做：建批次上提（同步落盘 planning 行并返 `batchId`）+ 后台跑 `runOrchestrator(resumeFrom)` + `start_batch` / `query_batch` 两工具（读盘即真相）。
- 验：P1 实验转永久回归测试——fire 毫秒返回、门控期读盘 `running`、重启重读一致。旧 `batchMode` 路径测试全绿（双轨）。
- 回滚：新工具不注册即回。

## B2 cancel 与终态加固（P1 竞态必修）

- 做：`cancel_batch`（幂等，终态返回 already-terminal）+ `finalize_batch` 终态守卫（abort/已失败拒绝写 `completed`）+ 禁 `failed→completed` + root 终态化或统计排除。
- 验：abort 确定性测试（多次跑落盘恒 `failed`，消灭 flake）+ cancel 幂等测试 + 非法转移单测。
- 回滚：单 commit 回滚，不影响 B1。

## B3 主循环内 Skill 调用（长程收工，拆 B3a/B3b 两刀）

- **B3a（先行，不碰 agent-flow）**：batch Skill 定义（manifest+instructions）+ `createAgentTools` opt-in 接线（`skillBatch` 默认关，录制零影响）+ run1 级 mock 全链路（真 registry/真工具/真引擎，P0 形状）+ 20 条选路集（真 LLM，≥85%）。
- **B3b（随后，agent-flow 双 run 手术）**：run1 后检测激活 → run2 载 batch 工具 + 历史续跑；旧 `batchMode` 早返保留做 fallback；新老路径双跑结果一致；真实 LLM e2e + 录制。

- 验：B3a（定义内容断言 + run1 mock 全链路 + 选路集≥85%）；B3b（mock 两级循环经 `agent-flow` 与旧开关路径结果一致，双跑 diff）。
- 回滚：fallback 开关仍在，切回零成本。

## B4 旧开关退役（仅长程部分）

- 做：`batch_mode` 标记 deprecated（不断字段，先藏 UI 开关）→ 受影响录制一次重录 → smoke 全绿。
- 验：全量 smoke + 后端 mock；`guided_learning` 开关与字段纹丝不动。
- 回滚：恢复 UI 开关显示即回（字段未删）。

## 不在本计划内（引导式迁移时再做）

- 8 学习工具懒加载、`plans_summary` 策略、prebuild 与 orchestrator 收敛、58 个录制的全量重录（Phase 5）、`guided_learning` 退役。
