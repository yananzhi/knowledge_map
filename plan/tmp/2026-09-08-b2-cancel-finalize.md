# B2 正交场景设计：cancel + 终态加固

> 日期：2026-09-08 ｜ 范围：只做 B2（`长程Skill纵切计划.md`），P1 竞态必修落地
> 改动：`orchestration-tools.ts`（finalize守卫+root终态）、`task-batch-service.ts`（scanForResume 跳过 failed）、
> 新增：`background-batch.ts`（+cancelBatchJob）、`batch-job-tools.ts`（+cancel_batch）

## 设计决策（冻结）

1. finalize 允许集：`{running, reviewing}`；`planning/completed/failed/interrupted` 一律拒绝（禁 `failed→completed`，
   堵 P1 finalize-vs-abort 后写先至；planning 拒绝防空规划误收尾）。abort signaled 直接拒绝（compare-and-swap 第一道）。
2. finalize 成功时 root 任务同步终态为 completed（catch 失败路径已标 root failed，对称；修复 P1 附带发现的 root 恒 running）。
3. cancel 语义：batch→`failed` + 所有非终态任务→`failed`（report 记“用户取消”），临界区内一次写完；终态批次 cancel 幂等返 `{alreadyTerminal:true}`。
4. cancel 落 `failed` 而非新状态：不碰 `TaskBatch` schema（无版本 bump、无 migrator）；代价是靠第 5 条保证 cancel 不复活。
5. `scanForResume` 跳过 `failed` 批次（与 completed 同理）：终态不再复活。现有“failed/interrupted 节点不重派”测试的 batch 状态非终态，不受影响；
   这是 bug 修复（failed 经 review turn 复活为 completed），非行为倒退。
6. `cancel_batch` 工具：`{batch_id}`，缺失→error；metadata：readOnly:false、silent:false、mapDirty:false。

## 正交维度

| # | 维度 | 取值 | 说明 |
|---|---|---|---|
| D1 | finalize守卫 | reviewing成功+root终态 / failed拒绝 / completed拒绝 / planning拒绝 / abort拒绝 | 非法转移禁令轴 |
| D2 | cancel引擎 | 运行中cancel→failed+任务全failed / 终态幂等 / 缺失抛错 / 重启不复活（scan跳过） | cancel轴 |
| D3 | scan加固 | failed批次跳过 / completed仍跳过 / 运行中仍返回 | 回归轴 |
| D4 | cancel工具 | 合法成功 / 终态成功already_terminal / 未知id错 / 空id错 | 工具轴 |
| D5 | 旧路径 | abort内存failed+落盘failed确定（P1 flake 消灭验证，多次跑） | 确定性轴 |
