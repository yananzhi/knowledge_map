# C-S3 实验报告：prebuild 收敛形状（通过，带 3 个必修）

> 日期：2026-09-10 ｜ 对应 `plan/tmp/2026-09-10-guided-skill-design.md` §1 C-S3 ｜ 方法：做实验（mock 零 token）
> 原型文件 `packages/backend/cs3-prebuild-converge.experiment.ts`（一次性，已删除，本报告为唯一留存）

## 1. 结论：不合流，双入口 + 共享 substrate，C4 修三缺口

`startBatchJob` 不能替代 `startPrebuildBatch`：前者是 planner 现场写 spec，后者是快照预置任务树
（`taskId = nodeId`）+ sidecar（slots/回填对照）+ plan 挂载——planner 写不出 slots，合流即丢回填。
反过来 Job 层操作（query/cancel/list/finalize 守卫/abort）已对同一 `TaskBatch` 文件形状生效，
收敛点在 substrate，不在入口。

## 2. 正面（已成立，无需修）

| 观测 | 结果 |
|---|---|
| 统一 query 读 prebuild 批次 | `running`，`total=2`（root + 1 page-gen），即真相 |
| 统一 cancel 中止 prebuild 批次 | `failed`，`cancelledTasks=2`；二次 cancel `alreadyTerminal` 幂等 |
| 同一 `runOrchestrator` 引擎/abort 通道 | 代码同源（`prebuild-runner.ts:63` 经 `resumeFrom`），在途 abort 免费继承 |

## 3. 缺口（实测取证，C4 必修）

| # | 现象 | 根因 | C4 修法 |
|---|---|---|---|
| G0 sidecar 命名空间污染 | `listBatches` 列出 phantom id `prebuild-probe1.prebuild`（实测复现） | `tasksDir` 下 `*.json` 全收，`*.prebuild.json` 未排除 | `listBatches`/scan 过滤 `*.prebuild.json`（单测锁定；followup 经 batchId 直读 sidecar，不受影响） |
| G1 cancel 后 plan 悬空 | 无 runner 时 cancel 落 `failed`，`plan.prebuild` 仍 `running`（实测复现） | 同步只活在 runner 尾巴（`prebuild-runner.ts:77`），外部 cancel 绕过它 | 新增确定性 reconciler（services 层，无 LLM）：终态落盘后若 sidecar 存在 → `setPrebuild` 同步；cancelBatchJob 与重启两处调用 |
| G2 重启不管回填 | batch 终态与 plan 状态分歧（实测 `failed/running`）；sidecar 完好但无人消费 | runner 是进程内 fire-and-forget；`resume.ts` 只续 orchestrator，不管 followup/`setPrebuild` | 重启扫描收敛：终态批次 + sidecar 存在 → 同步 `setPrebuild`；completed 任务的 slots 回填可 headless 重放（确定性文件映射，无 LLM，C4 内做） |

附带：scan 遇 sidecar 读失败 warn 跳过（不崩）；`list_batches` 工具侧静默跳过 phantom（用户不可见，G0 修后 warn 噪音一并消失）。
`followup.onDone` 在全 cancel 批次上的失败清单噪音（取消文案进失败上报）留 C4 决策（建议：纯取消 report 跳过上报）。

## 4. 探针状态更新

- [x] C-S1 通过（双 Skill 共存）
- [x] C-S2 通过（选路 20/20）
- [x] C-S3 通过（本报告：双入口 + substrate 共享，C4 修 G0/G1/G2）
- [x] C-S4 通过（shared 补分支，已合入）
