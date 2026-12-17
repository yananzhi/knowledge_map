# 批次节点操作能力缺口

## 现象与根因

生产批次能生成页面，但无法在同一个后台依赖图内完成删除、移动和创建引用。页面子 Agent 只拥有页面生成工具，generic 子 Agent 的工具集只读；主聊天 Agent 虽有地图管理工具，却不在后台批次中执行。planner 将这类操作下派给 generic 后，即使修正 skill 名称也无法完成，反复重试只会增加无效任务。

另外，主 Agent 发起 `start_batch` 时可能只把页面生成摘要传给 planner，遗漏用户原始请求中的移动、引用或删除要求；多个主 Agent 任务还会并发共享同一父会话，造成回放/真实运行时序不一致。

回放 113 时还复现出并行页面交付的竞态：两个 page-gen 子 Agent 各自创建 `MapService` 实例，而写锁原先是实例级的。它们同时读改同一个父节点的 `children`，后写入会覆盖先写入，留下节点文件但地图树索引缺失；后续 `move_node` 因而报“新父节点不存在”。

## 修复

- `start_batch` 持久化本轮完整用户请求，并将它作为 planner 的权威范围；模型摘要只补充背景。
- batch skill 明确允许 planner 在同一 DAG 编排页面任务与 `main-agent` 单工具交接任务，用 `dependsOn` 表达交付顺序。
- 编排器串行执行共享同一父会话的主 Agent 任务，同时允许独立页面任务并行。
- 录制/回放按后台 task ID 隔离子 Agent 与主 Agent 响应序列；旧角色级录制仍可读取。
- 现有防线已在 `dispatch_child` 写入任务树前校验 generic skill 与工具白名单；恢复旧批次时会把未知能力归为 `capability_missing`，本次专项测试确认这些能力缺失场景能收敛且不会重试膨胀。
- page-gen 嵌套派发复用常规 batch 派发的同一必填字段与 node-id 校验（`parentId`、`nodeId`），缺失或非法时不落任务树；避免 `dispatch_child` 接受一个常规 Orchestrator 会判失败的规格。
- 每个 `main-agent` 任务只允许执行规格中声明的一个工具，并核对工具回执；planner 可继续把后续页面或节点操作放进 DAG，无需依赖固定批次收尾脚本。
- Review 遇到 `failureCode=capability_missing` 时，`retry_task` 在代码层拒绝原规格重试并保留失败报告；planner 提示要求将失败留给支持该能力的执行路径，或在总结中向用户说明。
- 批次终态消息与唤醒提示会将 `capability_missing` 的任务描述和失败首行列为「需要主 Agent 处理的动作」，并明确不可按原规格重试，避免把能力缺失误报为普通可重试失败。
- debug 批次摘要现在显示主 Agent handoff 的 state 与 reason，便于定位等待用户确认、失败或不确定状态。
- `MapService` 按规范化后的 `dataDir` 共享 `WriteLock`，使同一进程内不同子 Agent 创建的服务实例也能串行修改同一用户地图；补充跨实例并发 `addNode` 回归测试，并调整锁快照测试按用户定位条目。

未修改持久化数据 schema。

## 验收

开发环境使用 Node v20.19.1。

- 真实模型 113：Node v20.19.1 下用 OpenCode Go `force-real-and-record` 通过；真实 planner 并行交付两页，在同一 DAG 中完成移动、建引用、删除，Review 最终将批次置为 completed。断言核对了三个 main-agent 任务的回执、依赖顺序及最终地图/HTML 文件状态。录制缓存随后以 `only-cached` 回放通过。
- 离线回放 113：首次复现了并行建页后节点文件存在、地图索引缺失；跨实例共享写锁修复后，`TEST_REAL_MODE=only-cached` 两次完整通过。
- 真实模型 110 主 Agent handoff 回归：OpenCode Go `force-real-and-record` 通过，并将后台模型回合按 task ID 录制；随后 `only-cached` 回放通过，验证 `read-source`、两个 page-gen、`delete-obsolete`、`verify-source` 的任务链可重放。
- 完成审计复跑：当前工作树下以 Node v20.19.1 对 110 与 113 两个 `src/test-real` 用例运行 `TEST_REAL_MODE=only-cached`，2 项通过、0 失败；113 的最终批次 completed，地图/页面状态断言通过。
- orchestrator 全部测试：292 通过，0 失败，覆盖失败重试、取消/中止、重启恢复、等待用户确认及终态收敛。
- `dispatch_child` / generic 专项测试：29 通过，0 失败。
- 后端 mock/录制 case：112 通过，0 失败。
- 后端 TypeScript `tsc --noEmit`：通过。
- `capability_missing` 重试单测：先在旧逻辑上失败（合法 `review-v2` spec 仍可重试），修复后通过；Review 集成验证拒绝重试后有限收敛、任务数不变且原 failureCode/报告保留。
- page-gen `dispatch_child` 必填字段测试：先在旧逻辑上失败（空 inputs 仍创建并执行 child），增加共享 page-gen 输入校验后通过；`dispatch-child-tool` + `dispatch-child-e2e` 合计 23 项通过。
- page-gen 父节点与 ID 边界：补充 `"null"` 伪父节点和非法 node ID 测试；两者均拒绝派发且任务树不变，覆盖 `dispatch_child` 与普通 batch 共用的校验边界。
- 终态报告补强：先新增失败测试确认能力缺失动作未被列出；修复后终态摘要覆盖待处理动作、能力缺失原因、唤醒提示传递，且不显示普通可重试指引。`batch-terminal-followup.test.ts` 24 项通过。
- debug batch 路由测试：先因 handoff 字段缺失失败，补充 state/reason 摘要后通过。
- mock DAG 集成：两页后依赖排序移动、创建引用、删除旧页；断言无 generic 伪任务、操作顺序正确、任务数固定。
- Review 改派集成：拒绝重试 capability_missing 后新建一个受支持的 main-agent 操作，原失败状态/报告保留，替代操作只执行一次并收敛。
- Orchestrator + debug route 定向回归：320 项通过，0 失败。
- MapService 跨实例并发写、地图锁快照和 WriteLock abort 专项：52 项通过，0 失败。
- 后端 `tsc --noEmit`：通过。
- 完整 `node scripts/test.mjs smoke`（Node v20.19.1）：shared、backend manifest（875 项）、frontend manifest（517 项）、Electron、audit、scripts 全部 PASS；总耗时 272.5 秒。

## 结论与边界

当前实现覆盖页面任务与 `main-agent` 节点操作任务在同一依赖图中的编排。真实 LLM 113 用例验证建页、移动、创建引用、删除和最终地图状态；真实运行观察到 planner Review 可能另加修复/核验任务并进入 `needs_user`，因此该用例在核心请求任务完成后给 Review 一个有限收敛窗口，具体终态/挂起分支由 mock 集成用例覆盖。110 用例验证既有交接路径。能力缺失任务不再按原规格重试。通用链路指 planner 可在 DAG 中编排已注册的执行器；主 Agent 交接仍限于单个经白名单与回执验证的地图工具，不代表任意 Agent 间可无约束地互调。

